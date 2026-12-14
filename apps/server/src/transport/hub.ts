import { ENGINE_VERSION } from "@gh/engine";
import {
  type ClientMessage,
  decodeClientFrame,
  INCOMPATIBLE_VERSION_CLOSE_CODE,
  MAX_MESSAGE_BYTES,
  type MatchRun,
  PROTOCOL_VERSION,
  ROOM_CODE_ALPHABET,
  type ServerMessage,
} from "@gh/protocol";
import {
  chartLimit,
  missingChart,
  notInMatch,
  queueLimit,
  reloadPage,
  roomLimit,
  roomNotFound,
  serverBusy,
} from "../../../server-messages.ts";
import { matchRuns } from "../leaderboard/api.ts";
import {
  type Room,
  type RoomAction,
  RoomActor,
  type RoomEffect,
  SEAT_HOLD_MS,
} from "../rooms/actor.ts";
import {
  customChartBytes,
  prepareCustomSong,
  type RoomSong,
} from "../rooms/catalog.ts";
import { MatchScoring } from "../scoring/match.ts";

export interface Connection {
  session: Session | null;
  pending: boolean;
  queuedBytes: number;
  queue: { raw: string; bytes: number }[];
}

/**
 * The slice of a server WebSocket the hub needs. Bun's ServerWebSocket fits it
 * as is; the Workers entry wraps its sockets to match.
 */
export interface HubSocket {
  readonly data: Connection;
  readonly readyState: number;
  readonly isPaused?: boolean;
  send(text: string): unknown;
  close(code?: number, reason?: string): void;
  subscribe(topic: string): void;
  unsubscribe(topic: string): void;
  pause?(): unknown;
  resume?(): unknown;
}

type Timer = ReturnType<typeof setTimeout>;

interface Session {
  readonly id: string;
  readonly token: string;
  name: string;
  /** The leaderboard token the client sent, if any. */
  player: string | undefined;
  socket: HubSocket | null;
  room: RoomEntry | null;
  expiry: Timer | null;
}

interface RoomEntry {
  room: Room;
  readonly timers: Map<string, Timer>;
  scoring: MatchScoring | null;
  customBytes: number;
}

export interface ServerLimits {
  maxSessions: number;
  maxRooms: number;
  maxCustomChartBytes: number;
  maxQueuedMessages: number;
  maxQueuedBytes: number;
}

export const DEFAULT_LIMITS: ServerLimits = {
  maxSessions: 256,
  maxRooms: 64,
  maxCustomChartBytes: 64 * 1024 * 1024,
  maxQueuedMessages: 32,
  maxQueuedBytes: 2 * MAX_MESSAGE_BYTES,
};

export interface HubOptions {
  readonly limits: ServerLimits;
  /** Finds a catalog song by id; may load its charts on demand. */
  readonly loadSong: (
    id: string,
  ) => RoomSong | undefined | Promise<RoomSong | undefined>;
  /** Sends one text frame to every socket subscribed to the topic. */
  readonly publish: (topic: string, text: string) => void;
  /** Receives a finished match's runs that count on the leaderboard. */
  readonly onMatchRuns?: (runs: MatchRun[]) => void;
}

const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).byteLength;

function encodeRoomCode(rooms: ReadonlyMap<string, RoomEntry>): string {
  let code: string;
  do {
    const letters = crypto.getRandomValues(new Uint8Array(4));
    code = Array.from(letters, (letter) =>
      ROOM_CODE_ALPHABET.charAt(letter % ROOM_CODE_ALPHABET.length),
    ).join("");
  } while (rooms.has(code));
  return code;
}

function send(socket: HubSocket | null, message: ServerMessage): void {
  if (socket?.readyState !== 1) return;
  let text = JSON.stringify(message);
  if (
    message.type === "resume" &&
    message.match &&
    byteLength(text) > MAX_MESSAGE_BYTES
  ) {
    // When the chart and resume metadata cannot share a frame, deliver match metadata first.
    const { match, ...resume } = message;
    socket.send(
      JSON.stringify({
        ...match,
        type: "load",
        protocolVersion: PROTOCOL_VERSION,
      }),
    );
    text = JSON.stringify(resume);
  }
  socket.send(text);
}

function sendError(socket: HubSocket, message: string): void {
  send(socket, { type: "error", protocolVersion: PROTOCOL_VERSION, message });
}

export function newConnection(): Connection {
  return { session: null, pending: false, queuedBytes: 0, queue: [] };
}

/** Sessions, rooms and matches for one server process, independent of the runtime. */
export function createHub({
  limits,
  loadSong,
  publish: emit,
  onMatchRuns,
}: HubOptions) {
  const maxRooms = Math.min(limits.maxRooms, ROOM_CODE_ALPHABET.length ** 4);
  const rooms = new Map<string, RoomEntry>();
  const sessions = new Map<string, Session>();
  const tokens = new Map<string, Session>();
  let nextId = 1;
  let retainedCustomBytes = 0;
  let pendingCustomBytes = 0;

  function setCustomBytes(entry: RoomEntry, bytes: number): void {
    retainedCustomBytes += bytes - entry.customBytes;
    entry.customBytes = bytes;
  }

  function forget(session: Session): void {
    if (session.expiry !== null) clearTimeout(session.expiry);
    sessions.delete(session.id);
    tokens.delete(session.token);
  }

  function seatExpired(session: Session): void {
    if (!session.room && !session.socket) forget(session);
  }

  function publish(entry: RoomEntry, message: ServerMessage): void {
    emit(entry.room.code, JSON.stringify(message));
  }

  function dispatch(
    entry: RoomEntry,
    action: RoomAction,
    now = performance.now(),
  ): void {
    const { room, effects } = RoomActor.reduce(entry.room, action, now);
    if (room) entry.room = room;
    for (const effect of effects) apply(entry, effect);
    if (room === null) {
      for (const timer of entry.timers.values()) clearTimeout(timer);
      rooms.delete(entry.room.code);
      setCustomBytes(entry, 0);
    }
  }

  function apply(entry: RoomEntry, effect: RoomEffect): void {
    switch (effect.type) {
      case "send":
        if (effect.reason)
          console.warn(
            `[room ${entry.room.code}] inputs rejected for player ${effect.id}: ${effect.reason}`,
          );
        send(sessions.get(effect.id)?.socket ?? null, effect.message);
        break;
      case "broadcast":
        publish(entry, effect.message);
        break;
      case "timer": {
        clearTimeout(entry.timers.get(effect.key));
        const timer = setTimeout(() => {
          entry.timers.delete(effect.key);
          dispatch(entry, effect.action);
        }, effect.delay);
        entry.timers.set(effect.key, timer);
        break;
      }
      case "cancelTimer":
        clearTimeout(entry.timers.get(effect.key));
        entry.timers.delete(effect.key);
        break;
      case "dropSeat": {
        const session = sessions.get(effect.id);
        if (session) {
          session.socket?.unsubscribe(entry.room.code);
          session.room = null;
          seatExpired(session);
        }
        entry.scoring?.remove(effect.id);
        break;
      }
      case "initEngines":
        entry.scoring = new MatchScoring(
          effect.chart,
          effect.difficulty,
          effect.ids,
        );
        break;
      case "clearEngines":
        entry.scoring = null;
        break;
      case "recordResults": {
        const runs = matchRuns(entry.room, (id) => sessions.get(id)?.player);
        if (runs.length) onMatchRuns?.(runs);
        break;
      }
      case "score": {
        const stats = entry.scoring?.update(
          effect.id,
          effect.events,
          effect.through,
        );
        if (stats)
          dispatch(entry, {
            type: "scored",
            id: effect.id,
            stats,
            final: effect.final,
          });
        break;
      }
      case "projectScores":
        publish(entry, {
          type: "scores",
          protocolVersion: PROTOCOL_VERSION,
          players: effect.players.map(({ through, ...player }) => {
            const projection = player.finished
              ? undefined
              : entry.scoring?.project(player.id, through);
            return { ...player, ...projection };
          }),
        });
        break;
    }
  }

  function leave(session: Session): void {
    if (session.room) dispatch(session.room, { type: "leave", id: session.id });
  }

  function welcome(
    socket: HubSocket,
    message: Extract<ClientMessage, { type: "hello" }>,
  ): void {
    const current = socket.data.session;
    const previous =
      current ?? (message.token ? tokens.get(message.token) : undefined);
    if (!previous && sessions.size >= limits.maxSessions) {
      sendError(socket, serverBusy);
      socket.close(1013, serverBusy);
      return;
    }
    const id = previous?.id ?? String(nextId++);
    const name = message.name.replace(/\s+/g, " ").trim() || `Jogador ${id}`;
    const session = previous ?? {
      id,
      name,
      token: crypto.randomUUID(),
      player: message.player,
      socket,
      room: null,
      expiry: null,
    };
    if (session.expiry !== null) clearTimeout(session.expiry);
    session.expiry = null;
    const replaced = session.socket;
    session.socket = socket;
    session.name = name;
    session.player = message.player ?? session.player;
    socket.data.session = session;
    sessions.set(id, session);
    tokens.set(session.token, session);
    if (replaced && replaced !== socket) {
      if (session.room) replaced.unsubscribe(session.room.room.code);
      replaced.close(4001);
    }
    send(socket, {
      type: "welcome",
      protocolVersion: PROTOCOL_VERSION,
      engineVersion: ENGINE_VERSION,
      id,
      token: session.token,
    });
    if (session.room) {
      socket.subscribe(session.room.room.code);
      dispatch(session.room, {
        type: current ? "rename" : "connect",
        id,
        name,
      });
    } else if (previous && !current)
      send(socket, { type: "left", protocolVersion: PROTOCOL_VERSION });
  }

  function receive(
    socket: HubSocket,
    message: ClientMessage,
  ): void | Promise<void> {
    if (socket.readyState !== 1) return;
    if (message.type === "hello") {
      if (message.engineVersion !== ENGINE_VERSION) {
        sendError(socket, reloadPage);
        socket.close(INCOMPATIBLE_VERSION_CLOSE_CODE, reloadPage);
      } else {
        welcome(socket, message);
      }
      return;
    }
    if (message.type === "ping") {
      const receivedAt = performance.now();
      send(socket, {
        type: "pong",
        protocolVersion: PROTOCOL_VERSION,
        t: message.t,
        receivedAt,
        server: performance.now(),
      });
      return;
    }

    const session = socket.data.session;
    if (!session || session.socket !== socket) return;
    const { id, name } = session;
    const room = session.room;
    switch (message.type) {
      case "create": {
        if (rooms.size >= maxRooms && room?.room.players.length !== 1)
          return sendError(socket, roomLimit);
        leave(session);
        const code = encodeRoomCode(rooms);
        const created = RoomActor.create(code, id, name);
        const entry: RoomEntry = {
          room: created,
          timers: new Map(),
          scoring: null,
          customBytes: 0,
        };
        rooms.set(code, entry);
        session.room = entry;
        socket.subscribe(code);
        publish(entry, {
          type: "room",
          protocolVersion: PROTOCOL_VERSION,
          room: RoomActor.snapshot(created),
        });
        break;
      }
      case "join": {
        const target = rooms.get(message.code);
        if (!target) return sendError(socket, roomNotFound);
        const error = RoomActor.joinError(target.room, id);
        if (error) return sendError(socket, error);
        if (target !== room) leave(session);
        session.room = target;
        socket.subscribe(message.code);
        dispatch(target, { type: "join", id, name });
        break;
      }
      case "leave":
        leave(session);
        send(socket, { type: "left", protocolVersion: PROTOCOL_VERSION });
        break;
      case "setSong": {
        if (
          !room ||
          room.room.hostId !== id ||
          room.room.state === "loading" ||
          room.room.state === "playing"
        )
          return;
        const select = (song: RoomSong | undefined, bytes: number) => {
          if (
            socket.readyState !== 1 ||
            session.socket !== socket ||
            session.room !== room ||
            room.room.hostId !== id ||
            (room.room.state !== "lobby" && room.room.state !== "results")
          )
            return;
          if (!song) sendError(socket, missingChart);
          else {
            dispatch(room, {
              type: "command",
              id,
              message: { type: "setSong", song },
            });
            setCustomBytes(room, bytes);
          }
        };
        if ("catalogId" in message) {
          const song = loadSong(message.catalogId);
          if (!(song instanceof Promise)) select(song, 0);
          else return song.then((loaded) => select(loaded, 0));
        } else {
          const bytes = customChartBytes(message.chart);
          if (bytes === null) return sendError(socket, missingChart);
          const reservation = Math.max(0, bytes - room.customBytes);
          if (
            retainedCustomBytes + pendingCustomBytes + reservation >
            limits.maxCustomChartBytes
          )
            return sendError(socket, chartLimit);
          pendingCustomBytes += reservation;
          return prepareCustomSong(message.chart)
            .then((song) => select(song, bytes))
            .finally(() => {
              pendingCustomBytes -= reservation;
            });
        }
        break;
      }
      default:
        if (room) dispatch(room, { type: "command", id, message });
        else if (message.type === "inputs")
          rejectUnseatedInputs(socket, message.seq);
    }
  }

  function rejectUnseatedInputs(socket: HubSocket, seq: number): void {
    send(socket, {
      type: "inputsRejected",
      protocolVersion: PROTOCOL_VERSION,
      seq,
      expectedSeq: 0,
      retryAfterMs: null,
      message: notInMatch,
    });
  }

  function receiveFrame(socket: HubSocket, raw: string): void | Promise<void> {
    const frame = decodeClientFrame(raw);
    if (!frame) return;
    if (frame.kind === "message") return receive(socket, frame.message);
    if (frame.kind === "invalidInputs") {
      const session = socket.data.session;
      if (session?.room && session.socket === socket)
        dispatch(session.room, {
          type: "invalidInputs",
          id: session.id,
          seq: frame.seq,
        });
      else rejectUnseatedInputs(socket, frame.seq);
      return;
    }
    // Older clients also validate the version of the error envelope.
    socket.send(
      JSON.stringify({
        type: "error",
        protocolVersion: frame.version,
        message: reloadPage,
      }),
    );
    socket.close(INCOMPATIBLE_VERSION_CLOSE_CODE, reloadPage);
  }

  function drain(socket: HubSocket): void {
    const data = socket.data;
    if (data.pending) return;
    while (socket.readyState === 1 && data.queue.length) {
      const work = data.queue.shift();
      if (!work) break;
      const pending = receiveFrame(socket, work.raw);
      if (pending) {
        data.pending = true;
        if (!socket.isPaused) socket.pause?.();
        void pending
          .catch(() => sendError(socket, missingChart))
          .finally(() => {
            data.pending = false;
            data.queuedBytes -= work.bytes;
            drain(socket);
          });
        return;
      }
      data.queuedBytes -= work.bytes;
    }
    if (socket.isPaused) socket.resume?.();
  }

  function message(socket: HubSocket, raw: string): void {
    if (socket.readyState !== 1) return;
    const { data } = socket;
    const bytes = byteLength(raw);
    if (
      data.queue.length + Number(data.pending) >= limits.maxQueuedMessages ||
      data.queuedBytes + bytes > limits.maxQueuedBytes
    ) {
      sendError(socket, queueLimit);
      socket.close(1013, queueLimit);
      return;
    }
    data.queue.push({ raw, bytes });
    data.queuedBytes += bytes;
    drain(socket);
  }

  function close(socket: HubSocket): void {
    const { data } = socket;
    for (const { bytes } of data.queue) data.queuedBytes -= bytes;
    data.queue.length = 0;
    const session = data.session;
    if (!session || session.socket !== socket) return;
    session.socket = null;
    if (session.room)
      dispatch(session.room, { type: "disconnect", id: session.id });
    else session.expiry = setTimeout(() => seatExpired(session), SEAT_HOLD_MS);
  }

  function stop(): void {
    for (const session of sessions.values()) session.socket = null;
    for (const entry of rooms.values())
      for (const timer of entry.timers.values()) clearTimeout(timer);
    for (const session of sessions.values()) forget(session);
    rooms.clear();
  }

  return { message, close, stop };
}
