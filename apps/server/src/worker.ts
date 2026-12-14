/**
 * Cloudflare Workers entry. Workers Assets serves the built site; `/ws` goes
 * to one Durable Object that runs the same hub as the Bun server, so every
 * session and room lives in a single in-memory instance, as it does locally.
 * The catalog admin needs a filesystem, ffmpeg and yt-dlp, so it stays local.
 */
import { MAX_MESSAGE_BYTES, matchRunsSchema } from "@gh/protocol";
import { serverBusy } from "../../server-messages.ts";
import { SONGS } from "../../song-catalog.ts";
import { createLeaderboardApi, recordRuns } from "./leaderboard/api.ts";
import { LeaderboardStore } from "./leaderboard/store.ts";
import { loadCatalogSong, type RoomSong } from "./rooms/catalog.ts";
import {
  createHub,
  DEFAULT_LIMITS,
  type HubSocket,
  newConnection,
} from "./transport/hub.ts";

// Minimal Workers runtime types, so the repo needs no extra type package.
interface CfWebSocket extends WebSocket {
  accept(): void;
}
declare const WebSocketPair: {
  new (): { 0: CfWebSocket; 1: CfWebSocket };
};
interface Fetcher {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
}
interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): Fetcher;
}
interface Env {
  readonly ASSETS: Fetcher;
  readonly LOBBY: DurableObjectNamespace;
  readonly LEADERBOARD: DurableObjectNamespace;
}
interface DurableObjectState {
  readonly storage: {
    readonly sql: {
      exec(
        query: string,
        ...params: (string | number | null)[]
      ): { toArray(): unknown[] };
    };
  };
}

const maxSockets = DEFAULT_LIMITS.maxSessions * 2 + 8;
const encoder = new TextEncoder();

class WorkerSocket implements HubSocket {
  readonly data = newConnection();
  readonly topics = new Set<string>();
  readonly ws: CfWebSocket;
  readonly #onClosed: (socket: WorkerSocket) => void;
  #closed = false;

  constructor(ws: CfWebSocket, onClosed: (socket: WorkerSocket) => void) {
    this.ws = ws;
    this.#onClosed = onClosed;
  }

  get readyState(): number {
    return this.#closed ? 3 : this.ws.readyState;
  }

  send(text: string): void {
    try {
      this.ws.send(text);
    } catch {
      this.closed();
    }
  }

  close(code?: number, reason?: string): void {
    try {
      this.ws.close(code, reason);
    } catch {
      // Workers accepts fewer close codes than Bun; fall back to a normal close.
      try {
        this.ws.close(1000, reason);
      } catch {}
    }
    // Bun reports server-initiated closes asynchronously; match that.
    queueMicrotask(() => this.closed());
  }

  subscribe(topic: string): void {
    this.topics.add(topic);
  }

  unsubscribe(topic: string): void {
    this.topics.delete(topic);
  }

  closed(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#onClosed(this);
  }
}

/**
 * Charts load the first time a song is needed, then stay cached. Loading the
 * whole catalog up front would exceed the Workers subrequest limit.
 */
function catalogLoader(env: Env) {
  const songs = new Map<string, Promise<RoomSong>>();
  return (id: string): Promise<RoomSong | undefined> => {
    const entry = SONGS.find((song) => song.id === id);
    if (!entry) return Promise.resolve(undefined);
    let song = songs.get(id);
    if (!song) {
      song = loadCatalogSong(entry, async (path) => {
        const response = await env.ASSETS.fetch(
          new URL(path, "https://assets.invalid"),
        );
        if (!response.ok) throw new Error(`${path}: ${response.status}`);
        return response.arrayBuffer();
      });
      songs.set(id, song);
      // Retry on the next request if this load failed.
      song.catch(() => songs.delete(id));
    }
    return song;
  };
}

export class Lobby {
  readonly #sockets = new Set<WorkerSocket>();
  readonly #hub: ReturnType<typeof createHub>;
  readonly #loadSong: (id: string) => Promise<RoomSong | undefined>;

  constructor(_state: unknown, env: Env) {
    this.#loadSong = catalogLoader(env);
    this.#hub = createHub({
      limits: DEFAULT_LIMITS,
      loadSong: (id) => this.#loadSong(id),
      publish: (topic, text) => {
        for (const socket of this.#sockets)
          if (socket.topics.has(topic)) socket.send(text);
      },
      // The scores live in the Leaderboard object; only this one reaches its
      // match path, which the public fetch below never routes to.
      onMatchRuns: (runs) => {
        leaderboard(env)
          .fetch(MATCH_RUNS_URL, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(runs),
          })
          .then((response) => {
            if (!response.ok) throw new Error(`status ${response.status}`);
          })
          .catch((error) => console.error("match runs not recorded", error));
      },
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response(null, { status: 426 });
    if (this.#sockets.size >= maxSockets)
      return new Response(serverBusy, { status: 503 });
    const hub = this.#hub;
    const pair = new WebSocketPair();
    const ws = pair[1];
    ws.accept();
    const socket = new WorkerSocket(ws, (closed) => {
      this.#sockets.delete(closed);
      hub.close(closed);
    });
    this.#sockets.add(socket);
    ws.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      if (encoder.encode(event.data).byteLength > MAX_MESSAGE_BYTES) {
        socket.close(1009, "message too big");
        return;
      }
      hub.message(socket, event.data);
    });
    ws.addEventListener("close", () => socket.closed());
    ws.addEventListener("error", () => socket.closed());
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
    } as ResponseInit);
  }
}

/** Where the Lobby posts a match's runs; outside /api, so clients can't. */
const MATCH_RUNS_URL = "https://leaderboard.internal/match-runs";
const leaderboard = (env: Env) =>
  env.LEADERBOARD.get(env.LEADERBOARD.idFromName("global"));

/** One instance holds every score in its SQLite storage. */
export class Leaderboard {
  readonly #store: LeaderboardStore;
  readonly #api: ReturnType<typeof createLeaderboardApi>;

  constructor(state: DurableObjectState, env: Env) {
    const { sql } = state.storage;
    this.#store = new LeaderboardStore({
      run: (query, ...params) => {
        sql.exec(query, ...params).toArray();
      },
      all<T>(query: string, ...params: (string | number | null)[]) {
        return sql.exec(query, ...params).toArray() as T[];
      },
    });
    this.#api = createLeaderboardApi({
      store: this.#store,
      loadSong: catalogLoader(env),
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.url === MATCH_RUNS_URL) {
      const runs = matchRunsSchema.safeParse(await request.json());
      if (!runs.success) return new Response(null, { status: 400 });
      await recordRuns(this.#store, runs.data, Date.now());
      return new Response(null, { status: 204 });
    }
    return (await this.#api(request)) ?? new Response(null, { status: 404 });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/healthz") return new Response("ok");
    if (pathname === "/ws")
      return env.LOBBY.get(env.LOBBY.idFromName("lobby")).fetch(request);
    if (pathname.startsWith("/api/leaderboard"))
      return leaderboard(env).fetch(request);
    if (pathname.startsWith("/api/"))
      return new Response(null, { status: 404 });
    return env.ASSETS.fetch(request);
  },
};
