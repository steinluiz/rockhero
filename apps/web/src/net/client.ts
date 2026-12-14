import { ENGINE_VERSION, type Input } from "@gh/engine";
import {
  type ClientMessage,
  decodeServerMessage,
  INCOMPATIBLE_VERSION_CLOSE_CODE,
  type InputsMessage,
  isVersionError,
  MAX_INPUT_BATCH_EVENTS,
  MAX_MESSAGE_BYTES,
  MAX_REPLAY_EVENTS,
  PROTOCOL_VERSION,
  type ResumeMessage,
  type RoomState,
  type ServerMessage,
  type WelcomeMessage,
} from "@gh/protocol";
import { reloadPage, roomNotFound } from "../../../server-messages.ts";
import { connectionFailed, nameRequired } from "../i18n/index.ts";
import { browserStorage, type StoragePort } from "../storage/index.ts";
import { savePendingMatch, takePendingMatch } from "../storage/match.ts";
import { ClockSync } from "./clock-sync.ts";
import { normalizeRoomCode } from "./invite.ts";

type ClientPayload<T = ClientMessage> = T extends ClientMessage
  ? Omit<T, "protocolVersion">
  : never;
export type RoomCommand = Exclude<
  ClientPayload,
  { type: "hello" | "inputs" | "ping" | "finished" | "loaded" }
>;
export type NetEvents = {
  [K in ServerMessage["type"]]: K extends "resume"
    ? ResumeMessage & { readonly ackedInputs: readonly Input[] }
    : Extract<ServerMessage, { type: K }>;
} & {
  disconnect: CloseEvent;
};
export interface NetClientOptions {
  readonly name: string;
  /** The leaderboard token; matches on catalog songs count on its boards. */
  readonly player?: string;
  readonly url?: string;
  readonly tokenStorage?: StoragePort;
  readonly now?: () => number;
  readonly timeOrigin?: number;
  readonly openSocket?: (url: string) => WebSocket;
}

interface BufferedBatch {
  readonly message: InputsMessage;
  sent: boolean;
}

interface ConnectAttempt {
  readonly promise: Promise<WelcomeMessage>;
  readonly resolve: (message: WelcomeMessage) => void;
  readonly reject: (error: Error) => void;
}

const TOKEN_KEY = "gh:session-token";
const FLUSH_MS = 100;
const LOBBY_PING_MS = 2000;
const PLAY_PING_MS = 10_000;
const INITIAL_PINGS = 8;
const INITIAL_PING_MS = 120;
const MAX_RECONNECT_MS = 5000;

function defaultUrl(): string {
  const ws = location.protocol === "https:" ? "wss:" : "ws:";
  return `${ws}//${location.host}/ws`;
}

export class NetClient {
  readonly clock: ClockSync;
  private readonly url: string;
  private readonly tokenStorage: StoragePort | undefined;
  private readonly now: () => number;
  private readonly openSocket: (url: string) => WebSocket;
  private readonly listeners = new EventTarget();
  private readonly pending: Input[] = [];
  private readonly batches: BufferedBatch[] = [];
  private socket: WebSocket | null = null;
  private attempt: ConnectAttempt | null = null;
  private welcome: WelcomeMessage | null = null;
  private token: string | null = null;
  private ready = false;
  private active = false;
  private incompatible = false;
  private name: string;
  private readonly player: string | undefined;
  private roomState: RoomState | null = null;
  private startAt: number | null = null;
  private awaitingResume = false;
  private splitLoad: Extract<ServerMessage, { type: "load" }> | null = null;
  private resumeInputs: Input[] = [];
  private nextSeq = 0;
  private retryInputsAt = 0;
  private inputsTerminal = false;
  private loadedPending = false;
  private finishPending: {
    quit: boolean;
    quitAt?: number;
    sent: boolean;
    retryAt: number;
  } | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = 250;
  private bootstrapPings = 0;

  constructor(options: NetClientOptions) {
    this.name = options.name;
    this.player = options.player;
    this.url = options.url ?? defaultUrl();
    this.now = options.now ?? (() => performance.now());
    this.clock = new ClockSync(options.timeOrigin);
    this.openSocket = options.openSocket ?? ((url) => new WebSocket(url));
    this.tokenStorage =
      options.tokenStorage ?? browserStorage("sessionStorage");
    try {
      this.token = this.tokenStorage?.getItem(TOKEN_KEY) ?? null;
    } catch {
      // The live connection can still resume from its in-memory token.
    }
  }

  get id(): string | null {
    return this.welcome?.id ?? null;
  }

  get sessionToken(): string | null {
    return this.token;
  }

  get room(): RoomState | null {
    return this.roomState;
  }

  on<K extends keyof NetEvents>(
    type: K,
    listener: (event: NetEvents[K]) => void,
  ): () => void {
    const handle = (event: Event) =>
      listener((event as CustomEvent<NetEvents[K]>).detail);
    this.listeners.addEventListener(type, handle);
    return () => this.listeners.removeEventListener(type, handle);
  }

  private emit<K extends keyof NetEvents>(type: K, event: NetEvents[K]): void {
    this.listeners.dispatchEvent(new CustomEvent(type, { detail: event }));
  }

  connect(): Promise<WelcomeMessage> {
    if (this.incompatible) return Promise.reject(new Error(reloadPage));
    if (!this.cleanName()) return Promise.reject(new Error(nameRequired));
    if (this.ready && this.welcome) return Promise.resolve(this.welcome);
    if (this.attempt) return this.attempt.promise;
    let resolveAttempt!: ConnectAttempt["resolve"];
    let rejectAttempt!: ConnectAttempt["reject"];
    const promise = new Promise<WelcomeMessage>((resolve, reject) => {
      resolveAttempt = resolve;
      rejectAttempt = reject;
    });
    this.attempt = { promise, resolve: resolveAttempt, reject: rejectAttempt };
    this.active = true;
    if (!this.socket && this.retryTimer === null) this.open();
    return promise;
  }

  setName(name: string): void {
    this.name = name;
    if (this.ready && this.cleanName()) this.hello();
  }

  private cleanName(): string {
    return this.name.replace(/\s+/g, " ").trim().slice(0, 20);
  }

  close(): void {
    this.active = false;
    this.ready = false;
    this.clearTimers();
    this.attempt?.reject(new Error(connectionFailed));
    this.attempt = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  join(code: string): boolean {
    const normalized = normalizeRoomCode(code);
    if (!normalized) {
      this.emit("error", {
        type: "error",
        protocolVersion: PROTOCOL_VERSION,
        message: roomNotFound,
      });
      return false;
    }
    return this.send({ type: "join", code: normalized });
  }

  send(message: RoomCommand): boolean {
    return this.ready && this.write(message);
  }

  markLoaded(): void {
    this.loadedPending = true;
    this.flush();
  }

  queueInput(input: Input): void {
    if (!this.finishPending && !this.inputsTerminal) this.pending.push(input);
  }

  pendingInputs(): readonly Input[] {
    return [
      ...this.batches.flatMap(({ message }) => message.events),
      ...this.pending,
    ];
  }

  finish(quit = false, quitAt?: number): void {
    if (this.inputsTerminal) return;
    this.finishPending ??= {
      quit,
      ...(quitAt !== undefined ? { quitAt } : {}),
      sent: false,
      retryAt: 0,
    };
    this.flush();
  }

  serverToPerf(serverTime: number): number {
    return this.clock.serverToPerf(serverTime);
  }

  private write(message: ClientPayload): boolean {
    if (
      this.socket?.readyState !== 1 ||
      this.socket.bufferedAmount > MAX_MESSAGE_BYTES
    )
      return false;
    this.socket.send(
      JSON.stringify({ ...message, protocolVersion: PROTOCOL_VERSION }),
    );
    return true;
  }

  private hello(): void {
    this.write({
      type: "hello",
      name: this.cleanName(),
      engineVersion: ENGINE_VERSION,
      ...(this.token ? { token: this.token } : {}),
      ...(this.player ? { player: this.player } : {}),
    });
  }

  private open(): void {
    let socket: WebSocket;
    try {
      socket = this.openSocket(this.url);
    } catch {
      this.scheduleReconnect();
      this.attempt?.reject(new Error(connectionFailed));
      this.attempt = null;
      return;
    }
    this.socket = socket;
    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      this.hello();
      this.bootstrapPings = INITIAL_PINGS;
      this.ping();
      this.flushTimer = setInterval(() => this.flush(), FLUSH_MS);
    });
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket || typeof event.data !== "string") return;
      const message = decodeServerMessage(event.data);
      if (message) this.receive(message);
      else if (isVersionError(event.data, reloadPage)) this.failVersion();
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      if (event.code === INCOMPATIBLE_VERSION_CLOSE_CODE) {
        this.failVersion();
        return;
      }
      this.socket = null;
      this.ready = false;
      this.splitLoad = null;
      this.resumeInputs = [];
      this.clearTimers();
      this.attempt?.reject(new Error(connectionFailed));
      this.attempt = null;
      this.emit("disconnect", event);
      if (event.code === 4001) this.active = false;
      if (this.active) this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.active) this.open();
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_MS);
  }

  private clearTimers(): void {
    if (this.flushTimer !== null) clearInterval(this.flushTimer);
    if (this.pingTimer !== null) clearTimeout(this.pingTimer);
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.flushTimer = this.pingTimer = this.retryTimer = null;
  }

  private ping(): void {
    this.write({ type: "ping", t: this.clock.pingTime(this.now()) });
    this.bootstrapPings = Math.max(0, this.bootstrapPings - 1);
    const interval = this.bootstrapPings
      ? INITIAL_PING_MS
      : this.roomState?.state === "playing"
        ? PLAY_PING_MS
        : LOBBY_PING_MS;
    this.pingTimer = setTimeout(() => this.ping(), interval);
  }

  private updateRoom(room: RoomState | null): void {
    const changedPingRate =
      (room?.state === "playing") !== (this.roomState?.state === "playing");
    this.roomState = room;
    if (
      changedPingRate &&
      this.pingTimer !== null &&
      this.bootstrapPings === 0
    ) {
      clearTimeout(this.pingTimer);
      this.ping();
    }
  }

  private ack(seq: number | null): void {
    if (seq === null) return;
    while (this.batches[0] && this.batches[0].message.seq <= seq)
      this.batches.shift();
    this.nextSeq = Math.max(this.nextSeq, seq + 1);
  }

  private resetMatch(): void {
    this.pending.length = this.batches.length = 0;
    this.loadedPending = false;
    this.finishPending = null;
    this.inputsTerminal = false;
    this.retryInputsAt = 0;
    this.nextSeq = 0;
    this.startAt = null;
  }

  private batchPending(): void {
    while (this.pending.length) {
      const events = this.pending.splice(0, MAX_INPUT_BATCH_EVENTS);
      this.batches.push({
        message: {
          type: "inputs",
          protocolVersion: PROTOCOL_VERSION,
          seq: this.nextSeq++,
          events,
        },
        sent: false,
      });
    }
  }

  checkpoint(): void {
    if (!this.token || !this.roomState || this.startAt === null) return;
    this.batchPending();
    savePendingMatch(this.tokenStorage, {
      token: this.token,
      room: this.roomState.code,
      startAt: this.startAt,
      batches: this.batches.map((batch) => batch.message),
      quit: this.finishPending?.quit ?? null,
      ...(this.finishPending?.quitAt !== undefined
        ? { quitAt: this.finishPending.quitAt }
        : {}),
    });
  }

  private flush(): void {
    if (!this.ready || this.awaitingResume) return;
    if (this.loadedPending && this.write({ type: "loaded" }))
      this.loadedPending = false;
    if (this.roomState?.state === "playing" && !this.inputsTerminal) {
      // Only one batch is in flight at a time. Cutting a new batch on every
      // tick would send one tick of input per round trip, so on a high-latency
      // link the backlog grows until the server rejects it as too old.
      if (!this.batches.length) this.batchPending();
      const batch = this.batches[0];
      if (batch) {
        if (!batch.sent && this.now() >= this.retryInputsAt)
          batch.sent = this.write(batch.message);
        return;
      }
    }
    const finish = this.finishPending;
    if (
      finish &&
      !finish.sent &&
      this.now() >= finish.retryAt &&
      (this.roomState?.state === "playing" ||
        (this.roomState?.state === "loading" && finish.quit))
    ) {
      finish.sent = this.write({
        type: "finished",
        lastSeq: this.nextSeq ? this.nextSeq - 1 : null,
        quit: finish.quit,
        ...(finish.quitAt !== undefined ? { quitAt: finish.quitAt } : {}),
      });
    }
  }

  private receive(message: ServerMessage): void {
    switch (message.type) {
      case "welcome": {
        if (message.engineVersion !== ENGINE_VERSION) {
          this.failVersion();
          return;
        }
        if (!this.ready) {
          this.awaitingResume = this.token === message.token;
          if (!this.awaitingResume) {
            if (this.token) this.clock.clear();
            this.roomState = null;
            this.resetMatch();
          }
        }
        this.token = message.token;
        this.welcome = message;
        this.ready = true;
        this.reconnectDelay = 250;
        try {
          this.tokenStorage?.setItem(TOKEN_KEY, message.token);
        } catch {
          // The token remains available to this instance.
        }
        this.attempt?.resolve(message);
        this.attempt = null;
        this.emit("welcome", message);
        return;
      }
      case "pong":
        this.clock.record(message, this.now());
        this.emit("pong", message);
        return;
      case "ack":
        this.ack(message.seq);
        this.emit("ack", message);
        this.flush();
        return;
      case "inputsRejected": {
        if (message.retryAfterMs === null) {
          this.inputsTerminal = true;
          this.batches.length = this.pending.length = 0;
          this.finishPending = null;
        } else {
          const batch = this.batches[0];
          if (batch?.message.seq === message.seq) {
            batch.sent = false;
            this.retryInputsAt = this.now() + message.retryAfterMs;
          }
        }
        this.emit("inputsRejected", message);
        return;
      }
      case "finishDeferred":
        if (this.finishPending) {
          this.finishPending.sent = false;
          this.finishPending.retryAt = this.now() + message.retryAfterMs;
        }
        this.emit("finishDeferred", message);
        return;
      case "resumeInputs": {
        if (!this.awaitingResume) return;
        const previous = this.resumeInputs.at(-1)?.t ?? -Infinity;
        if (
          this.resumeInputs.length !== message.offset ||
          message.offset + message.events.length > MAX_REPLAY_EVENTS ||
          (message.events[0]?.t ?? Infinity) < previous
        ) {
          this.socket?.close();
          return;
        }
        this.resumeInputs.push(...message.events);
        return;
      }
      case "resume": {
        const ackedInputs = this.resumeInputs;
        this.resumeInputs = [];
        if (ackedInputs.length !== message.inputCount) {
          this.socket?.close();
          return;
        }
        this.awaitingResume = false;
        if (this.startAt !== null && this.startAt !== message.startAt)
          this.resetMatch();
        this.updateRoom(message.room);
        this.startAt = message.startAt;
        const checkpoint = takePendingMatch(
          this.tokenStorage,
          this.token,
          message.room.code,
          message.startAt,
        );
        if (checkpoint && !this.batches.length && !this.pending.length) {
          for (const batch of checkpoint.batches) {
            this.batches.push({ message: batch, sent: false });
            this.nextSeq = Math.max(this.nextSeq, batch.seq + 1);
          }
          if (checkpoint.quit !== null)
            this.finishPending = {
              quit: checkpoint.quit,
              ...(checkpoint.quitAt !== undefined
                ? { quitAt: checkpoint.quitAt }
                : {}),
              sent: false,
              retryAt: 0,
            };
        }
        this.ack(message.lastAckSeq);
        const self = message.room.players.find(({ id }) => id === this.id);
        if (self?.finished) {
          this.inputsTerminal = true;
          this.batches.length = this.pending.length = 0;
          this.finishPending = null;
        }
        this.retryInputsAt = 0;
        for (const batch of this.batches) batch.sent = false;
        if (this.finishPending) this.finishPending.sent = false;
        const split = this.splitLoad;
        this.splitLoad = null;
        if (split) {
          const { type: _type, protocolVersion: _version, ...match } = split;
          message = { ...message, match };
        }
        this.emit("resume", { ...message, ackedInputs });
        this.flush();
        return;
      }
      case "room":
        if (
          message.room.state === "lobby" ||
          (this.roomState && this.roomState.code !== message.room.code)
        )
          this.resetMatch();
        this.awaitingResume = false;
        this.updateRoom(message.room);
        if (
          message.room.players.some(
            ({ id, finished }) => id === this.id && finished,
          )
        ) {
          this.inputsTerminal = true;
          this.batches.length = this.pending.length = 0;
          this.finishPending = null;
        }
        this.emit("room", message);
        return;
      case "load":
        if (this.awaitingResume) {
          this.splitLoad = message;
          return;
        }
        this.resetMatch();
        this.emit("load", message);
        return;
      case "go":
        this.startAt = message.startAt;
        this.emit("go", message);
        return;
      case "scores":
        this.emit("scores", message);
        return;
      case "results":
        this.emit("results", message);
        return;
      case "error":
        if (!this.ready && message.message === reloadPage) {
          this.failVersion();
          return;
        }
        this.emit("error", message);
        return;
      case "left":
        this.updateRoom(null);
        this.resetMatch();
        this.emit("left", message);
        return;
    }
  }

  private failVersion(): void {
    if (this.incompatible) return;
    this.incompatible = true;
    this.attempt?.reject(new Error(reloadPage));
    this.attempt = null;
    this.close();
    this.emit("error", {
      type: "error",
      protocolVersion: PROTOCOL_VERSION,
      message: reloadPage,
    });
  }
}
