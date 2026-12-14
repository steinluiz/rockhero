import {
  type Chart,
  COUNTDOWN_MS,
  type Difficulty,
  ENGINE_VERSION,
  type Input,
  SONG_END_GRACE_MS,
  type Stats,
} from "@gh/engine";
import {
  type ClientMessage,
  MAX_PLAYERS,
  MAX_REPLAY_EVENTS,
  MAX_RESUME_CHUNK_EVENTS,
  MAX_SONG_TIME_MS,
  type Match,
  type Player,
  type PlayerResult,
  type PlayerScore,
  PROTOCOL_VERSION,
  type RoomState,
  type ServerMessage,
} from "@gh/protocol";
import { selectDifficulty } from "../../../chart-selection.ts";
import {
  inputsRejected,
  inputsRetry,
  kicked,
  matchAlreadyStarted,
  missingChart,
  roomFull,
  waitingForPlayers,
} from "../../../server-messages.ts";
import type { RoomSong } from "./catalog.ts";

export const LOAD_TIMEOUT_MS = 25_000;
export const START_DELAY_MS = 4_000;
export const SCORE_INTERVAL_MS = 250;
export const SEAT_HOLD_MS = 60_000;
export const MATCH_FINISH_ALLOWANCE_MS = LOAD_TIMEOUT_MS + SEAT_HOLD_MS;
export const INPUT_HISTORY_TOLERANCE_MS = 30_000;
export const RESUME_CATCH_UP_MS = 5000;
export const INPUT_LEAD_TOLERANCE_MS = 3_000;
export const INPUT_BURST = 128;

const SCORE_PROJECTION_ALLOWANCE_MS = 500;
const INPUTS_PER_MS = 0.2;

interface InputBatch {
  readonly seq: number;
  readonly events: readonly Input[];
  readonly total: number;
  readonly credit: number;
  readonly previous: InputBatch | null;
}

interface Seat extends Player {
  readonly batch: InputBatch | null;
  readonly stats: Stats | null;
  readonly quit: boolean;
  readonly watermark: number;
  readonly catchUp: { readonly until: number; readonly from: number } | null;
}

interface ActiveMatch {
  readonly wire: Match;
  readonly endTime: number;
}

export interface Room {
  readonly code: string;
  readonly hostId: string;
  readonly state: RoomState["state"];
  readonly difficulty: Difficulty;
  readonly song: RoomSong | null;
  readonly players: readonly Seat[];
  readonly match: ActiveMatch | null;
  readonly startAt: number | null;
}

type RoomCommand =
  | Extract<
      ClientMessage,
      {
        type:
          | "setDifficulty"
          | "ready"
          | "start"
          | "loaded"
          | "inputs"
          | "finished"
          | "backToLobby"
          | "kick";
      }
    >
  | { readonly type: "setSong"; readonly song: RoomSong };

export type RoomAction =
  | {
      readonly type: "join" | "connect" | "rename";
      readonly id: string;
      readonly name: string;
    }
  | { readonly type: "leave" | "disconnect"; readonly id: string }
  | {
      readonly type: "command";
      readonly id: string;
      readonly message: RoomCommand;
    }
  | { readonly type: "loadTimeout" | "scoreTick" | "matchDeadline" }
  | {
      readonly type: "invalidInputs";
      readonly id: string;
      readonly seq: number;
    }
  | {
      readonly type: "seatTimeout";
      readonly id: string;
      readonly since: number;
    }
  | {
      readonly type: "scored";
      readonly id: string;
      readonly stats: Stats;
      readonly final: boolean;
    };

type Outgoing<T = ServerMessage> = T extends ServerMessage
  ? Omit<T, "protocolVersion">
  : never;

export type RoomEffect =
  | {
      readonly type: "send";
      readonly id: string;
      readonly message: ServerMessage;
      readonly reason?: string;
    }
  | { readonly type: "broadcast"; readonly message: ServerMessage }
  | {
      readonly type: "timer";
      readonly key: string;
      readonly delay: number;
      readonly action: RoomAction;
    }
  | { readonly type: "cancelTimer"; readonly key: string }
  | { readonly type: "dropSeat"; readonly id: string }
  | {
      readonly type: "initEngines";
      readonly chart: Chart;
      readonly difficulty: Difficulty;
      readonly ids: readonly string[];
    }
  | {
      readonly type: "score";
      readonly id: string;
      readonly events: readonly Input[];
      readonly through: number;
      readonly final: boolean;
    }
  | {
      readonly type: "projectScores";
      readonly players: readonly (PlayerScore & { readonly through: number })[];
    }
  | { readonly type: "clearEngines" }
  /** The match is over: its final scores may go on the leaderboard. */
  | { readonly type: "recordResults" };

export interface RoomTransition {
  readonly room: Room | null;
  readonly effects: readonly RoomEffect[];
}

function send(id: string, message: Outgoing): RoomEffect {
  return {
    type: "send",
    id,
    message: { ...message, protocolVersion: PROTOCOL_VERSION },
  };
}

function broadcast(message: Outgoing): RoomEffect {
  return {
    type: "broadcast",
    message: { ...message, protocolVersion: PROTOCOL_VERSION },
  };
}

function resetSeat(
  player: Pick<Seat, "id" | "name" | "presence" | "ready">,
): Seat {
  return {
    ...player,
    loaded: false,
    finished: false,
    batch: null,
    stats: null,
    quit: false,
    watermark: -Infinity,
    catchUp: null,
  };
}

function replaceSeat(room: Room, player: Seat): Room {
  return {
    ...room,
    players: room.players.map((seat) =>
      seat.id === player.id ? player : seat,
    ),
  };
}

function publishRoom(room: Room, effects: RoomEffect[] = []): RoomTransition {
  return {
    room,
    effects: [
      ...effects,
      broadcast({ type: "room", room: RoomActor.snapshot(room) }),
    ],
  };
}

function results(room: Room): PlayerResult[] {
  return room.players.flatMap(({ id, name, stats, quit }) =>
    stats ? [{ id, name, stats, quit }] : [],
  );
}

function progress(room: Room, now: number): RoomTransition {
  if (
    room.state === "loading" &&
    room.players.every(({ loaded, finished }) => loaded || finished)
  )
    return go(room, now);
  if (
    room.state === "playing" &&
    room.players.every(({ finished, stats }) => finished && stats !== null)
  ) {
    const next = {
      ...room,
      state: "results",
      match: null,
      players: room.players.map((player) => ({ ...player, batch: null })),
    } as const;
    return publishRoom(next, [
      { type: "cancelTimer", key: "scores" },
      { type: "cancelTimer", key: "deadline" },
      { type: "clearEngines" },
      { type: "recordResults" },
      broadcast({ type: "results", players: results(next) }),
    ]);
  }
  return publishRoom(room);
}

function go(room: Room, now: number): RoomTransition {
  const { match } = room;
  if (!match) return { room, effects: [] };
  const next = {
    ...room,
    state: "playing",
    startAt: now + START_DELAY_MS,
  } as const;
  const effects: RoomEffect[] = [
    { type: "cancelTimer", key: "load" },
    broadcast({ type: "go", startAt: next.startAt }),
    {
      type: "timer",
      key: "scores",
      delay: SCORE_INTERVAL_MS,
      action: { type: "scoreTick" },
    },
    {
      type: "timer",
      key: "deadline",
      delay:
        Math.max(0, START_DELAY_MS + match.wire.song.offsetMs + match.endTime) +
        MATCH_FINISH_ALLOWANCE_MS,
      action: { type: "matchDeadline" },
    },
  ];
  if (room.players.every(({ finished }) => finished)) {
    const completed = progress(next, now);
    return {
      room: completed.room,
      effects: [...effects, ...completed.effects],
    };
  }
  return publishRoom(next, effects);
}

function elapsedSongTime(room: Room, match: ActiveMatch, now: number): number {
  return room.startAt === null
    ? -COUNTDOWN_MS - match.wire.song.offsetMs
    : now - room.startAt - match.wire.song.offsetMs;
}

function lastInputTime(player: Seat, match: ActiveMatch): number {
  return (
    player.batch?.events.at(-1)?.t ?? -COUNTDOWN_MS - match.wire.song.offsetMs
  );
}

function finalizeSeat(
  room: Room,
  player: Seat,
  through: number,
  quit: boolean,
  effects: RoomEffect[] = [],
): RoomTransition {
  return {
    room: replaceSeat(room, { ...player, finished: true, quit }),
    effects: [
      ...effects,
      {
        type: "score",
        id: player.id,
        events: [],
        through,
        final: true,
      },
    ],
  };
}

function rejectInputs(
  room: Room,
  player: Seat,
  seq: number,
  retryAfterMs: number | null,
  reason?: string,
): RoomTransition {
  const response: RoomEffect = {
    ...send(player.id, {
      type: "inputsRejected",
      seq,
      expectedSeq: (player.batch?.seq ?? -1) + 1,
      retryAfterMs,
      message: retryAfterMs === null ? inputsRejected : inputsRetry,
    }),
    ...(retryAfterMs === null && reason ? { reason } : {}),
  };
  if (
    retryAfterMs === null &&
    (room.state === "playing" || room.state === "loading") &&
    room.match &&
    !player.finished
  )
    return finalizeSeat(room, player, lastInputTime(player, room.match), true, [
      response,
    ]);
  return { room, effects: [response] };
}

function scoreInputs(
  room: Room,
  player: Seat,
  message: Extract<ClientMessage, { type: "inputs" }>,
  now: number,
): RoomTransition {
  if (room.state === "loading")
    return rejectInputs(room, player, message.seq, 250);
  if (room.state !== "playing" || !room.match || room.startAt === null)
    return rejectInputs(
      room,
      player,
      message.seq,
      null,
      `not-playing state=${room.state}`,
    );
  const last = player.batch;
  if (last && message.seq <= last.seq)
    return { room, effects: [send(player.id, { type: "ack", seq: last.seq })] };
  if (player.finished || message.seq !== (last?.seq ?? -1) + 1)
    return rejectInputs(
      room,
      player,
      message.seq,
      null,
      `bad-seq finished=${player.finished} seq=${message.seq} expected=${(last?.seq ?? -1) + 1}`,
    );

  const offset = room.match.wire.song.offsetMs;
  const minTime = -COUNTDOWN_MS - offset - INPUT_HISTORY_TOLERANCE_MS;
  const elapsed = elapsedSongTime(room, room.match, now);
  const maxTime = Math.min(
    room.match.endTime,
    MAX_SONG_TIME_MS,
    elapsed + INPUT_LEAD_TOLERANCE_MS,
  );
  const historyStart =
    player.catchUp && now <= player.catchUp.until
      ? player.catchUp.from
      : Math.max(player.watermark, elapsed) - INPUT_HISTORY_TOLERANCE_MS;
  const total = (last?.total ?? 0) + message.events.length;
  if (total > MAX_REPLAY_EVENTS)
    return rejectInputs(
      room,
      player,
      message.seq,
      null,
      `max-events total=${total}`,
    );
  let previousTime = last?.events.at(-1)?.t ?? minTime;
  let credit = last?.credit ?? INPUT_BURST;
  for (const { t } of message.events) {
    if (t < previousTime)
      return rejectInputs(
        room,
        player,
        message.seq,
        null,
        `non-monotonic t=${t} prev=${previousTime}`,
      );
    if (t < historyStart)
      return rejectInputs(
        room,
        player,
        message.seq,
        null,
        `behind-history t=${t} historyStart=${Math.round(historyStart)} elapsed=${Math.round(elapsed)}`,
      );
    if (t > maxTime)
      return rejectInputs(
        room,
        player,
        message.seq,
        null,
        `ahead-of-time t=${t} maxTime=${Math.round(maxTime)} elapsed=${Math.round(elapsed)} endTime=${room.match.endTime}`,
      );
    credit =
      Math.min(INPUT_BURST, credit + (t - previousTime) * INPUTS_PER_MS) - 1;
    if (credit < 0)
      return rejectInputs(
        room,
        player,
        message.seq,
        null,
        `rate-limit t=${t} batch=${message.events.length}`,
      );
    previousTime = t;
  }
  if (previousTime > elapsed)
    return rejectInputs(room, player, message.seq, previousTime - elapsed);

  return {
    room: replaceSeat(room, {
      ...player,
      watermark: Math.max(player.watermark, elapsed),
      batch: {
        seq: message.seq,
        events: message.events,
        credit,
        total,
        previous: last,
      },
    }),
    effects: [
      {
        type: "score",
        id: player.id,
        events: message.events,
        through: previousTime,
        final: false,
      },
      send(player.id, { type: "ack", seq: message.seq }),
    ],
  };
}

function start(room: Room, id: string): RoomTransition {
  if (!room.song) return { room, effects: [] };
  const waiting = room.players.filter((p) => p.id !== id && !p.ready);
  if (waiting.length)
    return {
      room,
      effects: [
        send(id, {
          type: "error",
          message: waitingForPlayers(waiting.map((p) => p.name)),
        }),
      ],
    };
  const { song, charts } = room.song;
  const selected = selectDifficulty(charts, room.difficulty);
  if (!selected)
    return {
      room,
      effects: [send(id, { type: "error", message: missingChart })],
    };

  const { chart, chartId } = selected;
  const wire: Match = {
    song,
    chartId,
    rules: { difficulty: room.difficulty },
    engineVersion: ENGINE_VERSION,
    ...(song.custom ? { chart } : {}),
  };
  const endTime =
    chart.notes.reduce((end, note) => Math.max(end, note.t + note.len), 0) +
    SONG_END_GRACE_MS;
  return publishRoom(
    {
      ...room,
      state: "loading",
      startAt: null,
      match: { wire, endTime },
      players: room.players.map(resetSeat),
    },
    [
      {
        type: "initEngines",
        chart,
        difficulty: room.difficulty,
        ids: room.players.map(({ id }) => id),
      },
      broadcast({ ...wire, type: "load" }),
      {
        type: "timer",
        key: "load",
        delay: LOAD_TIMEOUT_MS,
        action: { type: "loadTimeout" },
      },
    ],
  );
}

/** Drop a seat; the room closes with its last seat and passes on its host. */
function removeSeat(room: Room, id: string, now: number): RoomTransition {
  const players = room.players.filter((seat) => seat.id !== id);
  const first = players[0];
  const effects: RoomEffect[] = [
    { type: "cancelTimer", key: id },
    { type: "dropSeat", id },
  ];
  if (!first) return { room: null, effects };
  const next = progress(
    {
      ...room,
      hostId: room.hostId === id ? first.id : room.hostId,
      players,
    },
    now,
  );
  return { room: next.room, effects: [...effects, ...next.effects] };
}

function command(
  room: Room,
  player: Seat,
  message: RoomCommand,
  now: number,
): RoomTransition {
  const open = room.state === "lobby" || room.state === "results";
  const host = room.hostId === player.id;
  switch (message.type) {
    case "setSong":
    case "setDifficulty":
      if (host && open)
        return publishRoom({
          ...room,
          ...(message.type === "setSong"
            ? { song: message.song }
            : { difficulty: message.diff }),
          players: room.players.map((seat) => ({ ...seat, ready: false })),
        });
      break;
    case "ready":
      return publishRoom(
        replaceSeat(room, { ...player, ready: message.ready }),
      );
    case "start":
      if (host && open) return start(room, player.id);
      break;
    case "loaded":
      if (room.state === "loading" || room.state === "playing")
        return progress(replaceSeat(room, { ...player, loaded: true }), now);
      break;
    case "inputs":
      return scoreInputs(room, player, message, now);
    case "finished":
      if (
        room.match &&
        !player.finished &&
        (room.state === "playing" || (room.state === "loading" && message.quit))
      ) {
        const { match } = room;
        if (message.lastSeq !== (player.batch?.seq ?? null))
          return {
            room,
            effects: [
              send(player.id, {
                type: "finishDeferred",
                retryAfterMs: SCORE_INTERVAL_MS,
              }),
            ],
          };
        const quit = message.quit ?? false;
        const elapsed = elapsedSongTime(room, match, now);
        const last = lastInputTime(player, match);
        const through = quit ? (message.quitAt ?? last) : match.endTime;
        if (
          quit &&
          (through <
            (player.batch?.events.at(-1)?.t ??
              last - INPUT_LEAD_TOLERANCE_MS) ||
            through > match.endTime ||
            through > elapsed + INPUT_LEAD_TOLERANCE_MS)
        )
          return finalizeSeat(room, player, Math.min(last, elapsed), true);
        if (through > elapsed)
          return {
            room,
            effects: [
              send(player.id, {
                type: "finishDeferred",
                retryAfterMs: through - elapsed,
              }),
            ],
          };
        return finalizeSeat(room, player, through, quit);
      }
      break;
    case "kick":
      if (
        host &&
        message.id !== player.id &&
        room.players.some((seat) => seat.id === message.id)
      ) {
        const next = removeSeat(room, message.id, now);
        return {
          room: next.room,
          effects: [
            send(message.id, { type: "left" }),
            send(message.id, { type: "error", message: kicked }),
            ...next.effects,
          ],
        };
      }
      break;
    case "backToLobby":
      if (host && room.state === "results")
        return publishRoom(
          {
            ...room,
            state: "lobby",
            startAt: null,
            match: null,
            players: room.players.map((seat) =>
              resetSeat({ ...seat, ready: false }),
            ),
          },
          [{ type: "clearEngines" }],
        );
      break;
  }
  return { room, effects: [] };
}

/** A pure room reducer. The caller supplies time and executes the returned effects. */
export const RoomActor = {
  create(code: string, id: string, name: string): Room {
    return {
      code,
      hostId: id,
      state: "lobby",
      difficulty: "medium",
      song: null,
      match: null,
      startAt: null,
      players: [
        resetSeat({ id, name, presence: { kind: "connected" }, ready: false }),
      ],
    };
  },

  snapshot(room: Room): RoomState {
    return {
      code: room.code,
      hostId: room.hostId,
      state: room.state,
      difficulty: room.difficulty,
      song: room.song?.song ?? null,
      players: room.players.map(
        ({ id, name, presence, ready, loaded, finished }) => ({
          id,
          name,
          presence,
          ready,
          loaded,
          finished,
        }),
      ),
    };
  },

  joinError(room: Room, id: string): string | undefined {
    if (room.players.some((player) => player.id === id)) return undefined;
    if (room.state !== "lobby" && room.state !== "results")
      return matchAlreadyStarted;
    if (room.players.length >= MAX_PLAYERS) return roomFull;
  },

  reduce(room: Room, action: RoomAction, now: number): RoomTransition {
    if (action.type === "loadTimeout" && room.state === "loading")
      return go(room, now);
    if (
      action.type === "matchDeadline" &&
      room.state === "playing" &&
      room.match
    ) {
      const { match } = room;
      const effects: RoomEffect[] = [];
      let next = room;
      for (const player of room.players) {
        if (player.finished) continue;
        const final = finalizeSeat(
          next,
          player,
          lastInputTime(player, match),
          true,
        );
        if (final.room) next = final.room;
        effects.push(...final.effects);
      }
      return { room: next, effects };
    }
    if (action.type === "scoreTick" && room.state === "playing" && room.match) {
      const elapsed = elapsedSongTime(room, room.match, now);
      const cutoff = Math.min(elapsed, room.match.endTime);
      const players = room.players.map((player) =>
        player.presence.kind === "connected" && !player.finished
          ? { ...player, watermark: Math.max(player.watermark, elapsed) }
          : player,
      );
      return {
        room: { ...room, players },
        effects: [
          {
            type: "projectScores",
            players: players.map(
              ({ id, name, stats, finished, quit, watermark }) => ({
                id,
                name,
                score: stats?.score ?? 0,
                combo: stats?.combo ?? 0,
                accuracy: stats?.accuracy ?? 0,
                finished,
                quit,
                through: Math.min(
                  cutoff,
                  watermark + SCORE_PROJECTION_ALLOWANCE_MS,
                ),
              }),
            ),
          },
          {
            type: "timer",
            key: "scores",
            delay: SCORE_INTERVAL_MS,
            action: { type: "scoreTick" },
          },
        ],
      };
    }
    if (!("id" in action)) return { room, effects: [] };
    const { id } = action;
    const player = room.players.find((seat) => seat.id === id);
    if (action.type === "join") {
      const error = RoomActor.joinError(room, id);
      if (error)
        return { room, effects: [send(id, { type: "error", message: error })] };
      const next = player
        ? room
        : {
            ...room,
            players: [
              ...room.players,
              resetSeat({
                id,
                name: action.name,
                presence: { kind: "connected" },
                ready: false,
              }),
            ],
          };
      return publishRoom(
        next,
        next.state === "results"
          ? [send(id, { type: "results", players: results(next) })]
          : [],
      );
    }
    if (!player) return { room, effects: [] };

    switch (action.type) {
      case "rename":
        return publishRoom(replaceSeat(room, { ...player, name: action.name }));
      case "connect": {
        const catchUp =
          room.state === "playing" &&
          room.match &&
          player.presence.kind === "disconnected"
            ? {
                until: now + RESUME_CATCH_UP_MS,
                from:
                  elapsedSongTime(room, room.match, player.presence.since) -
                  INPUT_HISTORY_TOLERANCE_MS,
              }
            : null;
        const next = replaceSeat(room, {
          ...player,
          name: action.name,
          presence: { kind: "connected" },
          catchUp,
          watermark: room.match
            ? Math.max(player.watermark, elapsedSongTime(room, room.match, now))
            : player.watermark,
        });
        const batches: (readonly Input[])[] = [];
        for (let batch = player.batch; batch; batch = batch.previous)
          batches.push(batch.events);
        const replay = batches.reverse().flat();
        const chunks: RoomEffect[] = [];
        for (
          let offset = 0;
          offset < replay.length;
          offset += MAX_RESUME_CHUNK_EVENTS
        )
          chunks.push(
            send(id, {
              type: "resumeInputs",
              offset,
              events: replay.slice(offset, offset + MAX_RESUME_CHUNK_EVENTS),
            }),
          );
        return publishRoom(next, [
          { type: "cancelTimer", key: id },
          ...chunks,
          send(id, {
            type: "resume",
            room: RoomActor.snapshot(next),
            startAt: next.startAt,
            lastAckSeq: player.batch?.seq ?? null,
            inputCount: replay.length,
            ...(next.match ? { match: next.match.wire } : {}),
          }),
          ...(next.state === "results"
            ? [send(id, { type: "results", players: results(next) })]
            : []),
        ]);
      }
      case "disconnect":
        return publishRoom(
          replaceSeat(room, {
            ...player,
            presence: { kind: "disconnected", since: now },
          }),
          [
            {
              type: "timer",
              key: id,
              delay: SEAT_HOLD_MS,
              action: { type: "seatTimeout", id, since: now },
            },
          ],
        );
      case "seatTimeout":
      case "leave": {
        if (
          action.type === "seatTimeout" &&
          (player.presence.kind !== "disconnected" ||
            player.presence.since !== action.since)
        )
          break;
        return removeSeat(room, id, now);
      }
      case "command":
        if (player.presence.kind === "connected")
          return command(room, player, action.message, now);
        break;
      case "invalidInputs":
        if (player.presence.kind === "connected")
          return rejectInputs(room, player, action.seq, null, "invalid-schema");
        break;
      case "scored": {
        const next = replaceSeat(room, { ...player, stats: action.stats });
        return action.final ? progress(next, now) : { room: next, effects: [] };
      }
    }
    return { room, effects: [] };
  },
};
