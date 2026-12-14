import { MAX_MESSAGE_BYTES } from "@gh/protocol";
import { serverBusy } from "../../../server-messages.ts";
import { createLeaderboardApi, recordRuns } from "../leaderboard/api.ts";
import { openBunSql } from "../leaderboard/bun-sql.ts";
import { LeaderboardStore } from "../leaderboard/store.ts";
import { loadCatalog, loadCatalogSong } from "../rooms/catalog.ts";
import { createAdmin } from "./admin.ts";
import {
  type Connection,
  createHub,
  DEFAULT_LIMITS,
  newConnection,
  type ServerLimits,
} from "./hub.ts";
import { serveStatic } from "./static.ts";

export interface ServerOptions {
  readonly port?: number;
  readonly hostname?: string;
  readonly webDist?: URL;
  readonly catalogAssets?: URL;
  readonly limits?: Partial<ServerLimits>;
  /**
   * Token for the catalog admin API. Defaults to GH_ADMIN_TOKEN or a random
   * one when running from source; a built server has no catalog to edit.
   */
  readonly adminToken?: string | null;
  /**
   * SQLite file for the leaderboard, or ":memory:". Defaults to
   * GH_LEADERBOARD_DB or apps/server/data/leaderboard.sqlite.
   */
  readonly leaderboardDb?: string;
  /** Minimum time between one player's runs; tests that finish fast lower it. */
  readonly leaderboardSubmitIntervalMs?: number;
}

// The source file lives one level deeper than the bundled entry point.
const fromSource = import.meta.url.endsWith("/transport/server.ts");
const appRoot = new URL(fromSource ? "../../" : "../", import.meta.url);
const webDistPath = new URL("../web/dist/", appRoot);
const publicPath = new URL("../web/public/", appRoot);

function readLimit(key: string, fallback: number): number {
  const limit = Number(Bun.env[key]);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : fallback;
}

export async function startServer(options: ServerOptions = {}) {
  const limits: ServerLimits = {
    maxSessions: readLimit("GH_MAX_SESSIONS", DEFAULT_LIMITS.maxSessions),
    maxRooms: readLimit("GH_MAX_ROOMS", DEFAULT_LIMITS.maxRooms),
    maxCustomChartBytes: readLimit(
      "GH_MAX_CUSTOM_CHART_BYTES",
      DEFAULT_LIMITS.maxCustomChartBytes,
    ),
    maxQueuedMessages: readLimit(
      "GH_MAX_SOCKET_QUEUE_MESSAGES",
      DEFAULT_LIMITS.maxQueuedMessages,
    ),
    maxQueuedBytes: readLimit(
      "GH_MAX_SOCKET_QUEUE_BYTES",
      DEFAULT_LIMITS.maxQueuedBytes,
    ),
    ...options.limits,
  };
  // Keep room for resumed connections when the session budget is full.
  const maxSockets = limits.maxSessions * 2 + 8;
  const webDist = options.webDist ?? webDistPath;
  const catalogAssets =
    options.catalogAssets ?? (fromSource ? publicPath : webDist);
  const readAsset = (path: string) =>
    Bun.file(new URL(path.slice(1), catalogAssets)).arrayBuffer();
  const catalog = await loadCatalog(readAsset);
  const adminToken =
    options.adminToken !== undefined
      ? options.adminToken
      : fromSource
        ? Bun.env.GH_ADMIN_TOKEN || crypto.randomUUID()
        : null;
  const admin = createAdmin({
    token: adminToken,
    paths: {
      catalog: Bun.fileURLToPath(new URL("../song-catalog.ts", appRoot)),
      publicSongs: Bun.fileURLToPath(new URL("songs/", publicPath)),
    },
    // New rooms can pick the song right away, without a restart.
    async onSaved(entry) {
      catalog.set(entry.id, await loadCatalogSong(entry, readAsset));
    },
  });
  const scores = new LeaderboardStore(
    openBunSql(
      options.leaderboardDb ??
        (Bun.env.GH_LEADERBOARD_DB ||
          Bun.fileURLToPath(new URL("data/leaderboard.sqlite", appRoot))),
    ),
  );
  const leaderboard = createLeaderboardApi({
    store: scores,
    loadSong: async (id) => catalog.get(id),
    ...(options.leaderboardSubmitIntervalMs !== undefined
      ? { submitIntervalMs: options.leaderboardSubmitIntervalMs }
      : {}),
  });
  const hub = createHub({
    limits,
    loadSong: (id) => catalog.get(id),
    publish: (topic, text) => server.publish(topic, text),
    onMatchRuns: (runs) => {
      recordRuns(scores, runs, Date.now()).catch((error) =>
        console.error("match runs not recorded", error),
      );
    },
  });

  const server = Bun.serve<Connection>({
    port: options.port ?? Number(Bun.env.PORT ?? 8080),
    ...(options.hostname ? { hostname: options.hostname } : {}),
    async fetch(request, server) {
      const { pathname } = new URL(request.url);
      if (pathname === "/healthz") return new Response("ok");
      if (pathname.startsWith("/api/admin/"))
        return (await admin(request)) ?? new Response(null, { status: 404 });
      if (pathname.startsWith("/api/leaderboard"))
        return (
          (await leaderboard(request)) ?? new Response(null, { status: 404 })
        );
      if (pathname === "/ws") {
        if (server.pendingWebSockets >= maxSockets)
          return new Response(serverBusy, { status: 503 });
        if (server.upgrade(request, { data: newConnection() })) return;
        return new Response(null, { status: 426 });
      }
      return serveStatic(request, webDist);
    },
    websocket: {
      maxPayloadLength: MAX_MESSAGE_BYTES,
      // One legal resume can send a full custom chart plus several replay chunks.
      backpressureLimit: 3 * MAX_MESSAGE_BYTES,
      closeOnBackpressureLimit: true,
      sendPings: true,
      message(socket, raw) {
        if (typeof raw === "string") hub.message(socket, raw);
      },
      close(socket) {
        hub.close(socket);
      },
    },
  });

  async function stop(): Promise<void> {
    hub.stop();
    await server.stop(true);
  }

  return { server, stop, adminToken };
}
