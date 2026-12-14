import { describe, expect, test } from "bun:test";
import { normalizeChart } from "@gh/charts";
import { Engine, type Input } from "@gh/engine";
import {
  decodeServerMessage,
  MAX_INPUT_BATCH_EVENTS,
  MAX_RESUME_CHUNK_EVENTS,
  PROTOCOL_VERSION,
} from "@gh/protocol";
import {
  kicked as kickedMessage,
  matchAlreadyStarted,
  roomFull,
} from "../../../server-messages.ts";
import { MatchScoring } from "../scoring/match.ts";
import {
  INPUT_BURST,
  INPUT_HISTORY_TOLERANCE_MS,
  INPUT_LEAD_TOLERANCE_MS,
  LOAD_TIMEOUT_MS,
  MATCH_FINISH_ALLOWANCE_MS,
  RESUME_CATCH_UP_MS,
  type Room,
  type RoomAction,
  RoomActor,
  SEAT_HOLD_MS,
  START_DELAY_MS,
} from "./actor.ts";

const version = { protocolVersion: PROTOCOL_VERSION } as const;
const host = "1";
const guest = "2";
const chart = normalizeChart({ notes: [{ t: 100, lane: 0, len: 200 }] });

function reduce(room: Room, action: RoomAction, now = 100) {
  const result = RoomActor.reduce(room, action, now);
  if (!result.room) throw new Error("Missing room");
  return { room: result.room, effects: result.effects };
}

function command(
  room: Room,
  id: string,
  message: Extract<RoomAction, { type: "command" }>["message"],
  now?: number,
) {
  return reduce(room, { type: "command", id, message }, now);
}

function createLobby(selectedChart = chart): Room {
  const first = RoomActor.create("ABCD", host, "Lia");
  const { room } = reduce(first, { type: "join", id: guest, name: "Rui" });
  return command(room, host, {
    type: "setSong",
    song: {
      song: {
        id: "custom",
        title: "Teste",
        artist: "",
        videoId: "abcdefghijk",
        offsetMs: 0,
        custom: true,
      },
      charts: { expert: { chart: selectedChart, chartId: "0".repeat(64) } },
    },
  }).room;
}

function startMatch(selectedChart = chart) {
  const ready = command(createLobby(selectedChart), guest, {
    ...version,
    type: "ready",
    ready: true,
  }).room;
  const loading = command(ready, host, { ...version, type: "start" }).room;
  const playing = reduce(loading, { type: "loadTimeout" });
  if (playing.room.startAt === null) throw new Error("Missing start");
  return { ...playing, startAt: playing.room.startAt };
}

function inputs(seq: number, ...events: Input[]) {
  return { ...version, type: "inputs" as const, seq, events };
}

describe("RoomActor", () => {
  test("preserves host authority, the readiness error and both start barriers", () => {
    const lobby = createLobby();
    expect(
      command(lobby, guest, {
        ...version,
        type: "setDifficulty",
        diff: "expert",
      }).room,
    ).toBe(lobby);
    expect(command(lobby, guest, { ...version, type: "start" }).room).toBe(
      lobby,
    );
    expect(
      command(lobby, host, { ...version, type: "start" }).effects,
    ).toContainEqual({
      type: "send",
      id: host,
      message: { ...version, type: "error", message: "Waiting for: Rui." },
    });
    const ready = command(lobby, guest, {
      ...version,
      type: "ready",
      ready: true,
    }).room;
    const loading = command(ready, host, { ...version, type: "start" });
    expect(lobby.state).toBe("lobby");
    expect(lobby.players[1]?.ready).toBe(false);
    expect(loading.room.state).toBe("loading");
    expect(loading.effects).toContainEqual({
      type: "timer",
      key: "load",
      delay: LOAD_TIMEOUT_MS,
      action: { type: "loadTimeout" },
    });
    expect(RoomActor.joinError(loading.room, "3")).toBe(matchAlreadyStarted);
    const oneLoaded = command(loading.room, host, {
      ...version,
      type: "loaded",
    }).room;
    expect(oneLoaded.state).toBe("loading");
    expect(
      command(oneLoaded, guest, { ...version, type: "loaded" }, 500).room
        .startAt,
    ).toBe(500 + START_DELAY_MS);
    expect(
      reduce(oneLoaded, { type: "loadTimeout" }, LOAD_TIMEOUT_MS).room.startAt,
    ).toBe(LOAD_TIMEOUT_MS + START_DELAY_MS);
  });

  test("holds a disconnected seat, resumes its identity and migrates an expired host", () => {
    const lobby = createLobby();
    const disconnected = reduce(lobby, { type: "disconnect", id: host }, 200);
    const expiry = { type: "seatTimeout", id: host, since: 200 } as const;
    expect(disconnected.effects).toContainEqual({
      type: "timer",
      key: host,
      delay: SEAT_HOLD_MS,
      action: expiry,
    });
    expect(disconnected.room.hostId).toBe(host);
    expect(disconnected.room.players[0]?.presence).toEqual({
      kind: "disconnected",
      since: 200,
    });
    const resumed = reduce(
      disconnected.room,
      { type: "connect", id: host, name: "Lia" },
      500,
    ).room;
    expect(reduce(resumed, expiry, 60_200).room).toBe(resumed);
    const expired = reduce(disconnected.room, expiry, 60_200).room;
    expect(expired.hostId).toBe(guest);
    expect(expired.players).toHaveLength(1);
    expect(
      RoomActor.reduce(expired, { type: "leave", id: guest }, 60_201).room,
    ).toBeNull();
  });

  test("reserves eight seats and rejects ahead-of-time, unordered and implausibly fast inputs", () => {
    let lobby = createLobby();
    for (let id = 3; id <= 8; id++)
      lobby = reduce(lobby, {
        type: "join",
        id: String(id),
        name: "Jogador",
      }).room;
    expect(RoomActor.joinError(lobby, "9")).toBe(roomFull);
    lobby = createLobby();
    lobby = command(lobby, guest, {
      ...version,
      type: "ready",
      ready: true,
    }).room;
    const loading = command(lobby, host, { ...version, type: "start" }).room;
    const playing = reduce(loading, { type: "loadTimeout" }).room;
    const start = playing.startAt ?? 0;
    const down = { kind: "down", t: 100, lane: 0 } as const;
    const first = inputs(0, down);
    for (const transition of [
      command(playing, host, { ...first, seq: 1 }, start + 100),
      command(playing, host, first, start - INPUT_LEAD_TOLERANCE_MS - 100),
      command(
        playing,
        host,
        {
          ...first,
          events: Array.from({ length: INPUT_BURST + 1 }, () => down),
        },
        start + 100,
      ),
    ]) {
      expect(transition.room.players[0]).toMatchObject({
        finished: true,
        quit: true,
      });
      expect(transition.effects[0]).toMatchObject({
        type: "send",
        message: { type: "inputsRejected", retryAfterMs: null },
      });
    }
    const accepted = reduce(
      playing,
      { type: "command", id: host, message: { ...first, events: [down] } },
      start + 100,
    );
    expect(accepted.effects.map(({ type }) => type)).toEqual(["score", "send"]);
    expect(
      command(
        accepted.room,
        host,
        { ...first, events: [down] },
        start + 100,
      ).effects.map(({ type }) => type),
    ).toEqual(["send"]);
    expect(
      command(
        accepted.room,
        host,
        { ...first, seq: 1, events: [{ ...down, t: 99 }] },
        start + 100,
      ).effects,
    ).toContainEqual({
      type: "score",
      id: host,
      through: 100,
      events: [],
      final: true,
    });
  });
});

test("retryable inputs preserve the seat and terminal rejection still reaches results", () => {
  const { room, startAt } = startMatch();
  const down = { kind: "down", t: 100, lane: 0 } as const;
  const batch = inputs(0, down);
  const early = command(room, host, batch, startAt);
  expect(early.room).toBe(room);
  expect(early.effects[0]).toMatchObject({
    type: "send",
    message: {
      type: "inputsRejected",
      seq: 0,
      expectedSeq: 0,
      retryAfterMs: 100,
    },
  });
  const accepted = command(room, host, batch, startAt + 100);
  expect(accepted.effects[1]).toMatchObject({
    type: "send",
    message: { type: "ack", seq: 0 },
  });
  const rejected = reduce(
    accepted.room,
    { type: "invalidInputs", id: host, seq: 1 },
    startAt + 100,
  );
  expect(rejected.effects[1]).toMatchObject({
    type: "score",
    through: 100,
    final: true,
  });
  const endTime = new Engine(chart).endTime;
  const guestFinished = command(
    rejected.room,
    guest,
    { ...version, type: "finished", lastSeq: null },
    startAt + endTime,
  );
  const hostEngine = new Engine(chart);
  hostEngine.processUpTo(100, [down]);
  const guestEngine = new Engine(chart);
  guestEngine.update(endTime);
  const hostScored = reduce(guestFinished.room, {
    type: "scored",
    id: host,
    stats: hostEngine.stats,
    final: true,
  });
  const complete = reduce(hostScored.room, {
    type: "scored",
    id: guest,
    stats: guestEngine.stats,
    final: true,
  });
  expect(complete.room.state).toBe("results");
  // The hub reads the finished room to rank it.
  expect(complete.effects).toContainEqual({ type: "recordResults" });
  expect(
    complete.effects.find(
      (effect) =>
        effect.type === "broadcast" && effect.message.type === "results",
    ),
  ).toMatchObject({
    message: {
      players: [
        { id: host, quit: true },
        { id: guest, quit: false },
      ],
    },
  });
});

test("a 33,000-note replay resumes in bounded ordered wire chunks", () => {
  const noteCount = 33_000;
  const selected = normalizeChart({
    notes: Array.from({ length: noteCount }, (_, index) => ({
      t: index * 50,
      lane: 0,
      len: 0,
    })),
  });
  const match = startMatch(selected);
  let room = match.room;
  const replay: Input[] = [];
  for (const { t } of selected.notes)
    replay.push(
      { kind: "down", t, lane: 0 },
      { kind: "up", t: t + 25, lane: 0 },
    );
  let seq = 0;
  for (
    let offset = 0;
    offset < replay.length;
    offset += MAX_INPUT_BATCH_EVENTS
  ) {
    const batch = replay.slice(offset, offset + MAX_INPUT_BATCH_EVENTS);
    const now = match.startAt + (batch.at(-1)?.t ?? 0);
    room = command(room, host, inputs(seq++, ...batch), now).room;
  }
  const now = match.startAt + noteCount * 50;
  room = reduce(room, { type: "disconnect", id: host }, now).room;
  const resumed = reduce(
    room,
    { type: "connect", id: host, name: "Lia" },
    now + 150,
  );
  const collected: Input[] = [];
  for (const effect of resumed.effects) {
    if (effect.type !== "send") continue;
    const message = decodeServerMessage(JSON.stringify(effect.message));
    if (message?.type === "resumeInputs") {
      expect(message.offset).toBe(collected.length);
      expect(message.events.length).toBeLessThanOrEqual(
        MAX_RESUME_CHUNK_EVENTS,
      );
      collected.push(...message.events);
    } else if (message?.type === "resume") {
      expect(message.lastAckSeq).toBe(seq - 1);
      expect(message.inputCount).toBe(replay.length);
    }
  }
  expect(collected).toEqual(replay);
});

test("natural finish waits for elapsed chart time and the deadline finalizes silent players", () => {
  const { room, startAt, effects } = startMatch();
  const endTime = new Engine(chart).endTime;
  const down = command(
    room,
    host,
    inputs(0, { t: 100, kind: "down", lane: 0 }),
    startAt + 100,
  );
  const finish = { ...version, type: "finished" as const, lastSeq: 0 };
  for (const t of [100, endTime - 100]) {
    const early = command(down.room, host, finish, startAt + t);
    expect(early.room.players[0]?.finished).toBe(false);
    expect(early.effects).toMatchObject([
      {
        type: "send",
        message: { type: "finishDeferred", retryAfterMs: endTime - t },
      },
    ]);
  }
  const natural = command(down.room, host, finish, startAt + endTime);
  expect(natural.effects).toMatchObject([
    { type: "score", final: true, through: endTime },
  ]);
  expect(effects).toContainEqual({
    type: "timer",
    key: "deadline",
    delay: START_DELAY_MS + endTime + MATCH_FINISH_ALLOWANCE_MS,
    action: { type: "matchDeadline" },
  });
  const deadline = reduce(
    down.room,
    { type: "matchDeadline" },
    startAt + endTime + MATCH_FINISH_ALLOWANCE_MS,
  );
  expect(
    deadline.room.players.every(({ finished, quit }) => finished && quit),
  ).toBe(true);
  expect(deadline.effects).toMatchObject([
    { type: "score", id: host, final: true, through: 100 },
    { type: "score", id: guest, final: true },
  ]);
});

test("a resume permits buffered history only from the disconnect window and only briefly", () => {
  const { room, startAt } = startMatch(
    normalizeChart({ notes: [{ t: 100, lane: 0, len: 90_000 }] }),
  );
  const stale = inputs(0, { t: 100, kind: "down", lane: 0 });
  const tick = reduce(
    room,
    { type: "scoreTick" },
    startAt + INPUT_HISTORY_TOLERANCE_MS + 200,
  ).room;
  const staleAt = startAt + INPUT_HISTORY_TOLERANCE_MS + 7_000;
  expect(command(tick, host, stale, staleAt).room.players[0]?.quit).toBe(true);

  const disconnected = reduce(
    room,
    { type: "disconnect", id: host },
    startAt + 500,
  ).room;
  const resumed = reduce(
    disconnected,
    { type: "connect", id: host, name: "Lia" },
    staleAt,
  ).room;
  expect(command(resumed, host, stale, staleAt + 1).effects[1]).toMatchObject({
    type: "send",
    message: { type: "ack", seq: 0 },
  });
  expect(
    command(resumed, host, stale, staleAt + 1 + RESUME_CATCH_UP_MS).room
      .players[0]?.quit,
  ).toBe(true);
  const tooOld = inputs(0, { t: -3000, kind: "power" });
  const laterDisconnect = reduce(
    room,
    { type: "disconnect", id: host },
    startAt + INPUT_HISTORY_TOLERANCE_MS - 1000,
  ).room;
  const laterResume = reduce(
    laterDisconnect,
    { type: "connect", id: host, name: "Lia" },
    staleAt,
  ).room;
  expect(
    command(laterResume, host, tooOld, staleAt + 1).room.players[0]?.quit,
  ).toBe(true);
});

test("tolerates YouTube buffering, clock lead drift and dense chord bursts mid-match", () => {
  const { room, startAt } = startMatch(
    normalizeChart({ notes: [{ t: 100, lane: 0, len: 90_000 }] }),
  );
  // 15 s behind wall clock (e.g. YouTube ad or mid-song buffering) stays accepted.
  const buffered = command(
    room,
    host,
    inputs(0, { t: 1000, kind: "down", lane: 0 }),
    startAt + 16_000,
  );
  expect(buffered.room.players[0]?.quit).toBe(false);
  expect(buffered.effects[1]).toMatchObject({
    type: "send",
    message: { type: "ack", seq: 0 },
  });

  // 2 s ahead of server clock is deferred for retry instead of killing the player.
  const ahead = command(
    buffered.room,
    host,
    inputs(1, { t: 18_500, kind: "up", lane: 0 }),
    startAt + 16_500,
  );
  expect(ahead.room.players[0]?.quit).toBe(false);
  expect(ahead.effects[0]).toMatchObject({
    type: "send",
    message: { type: "inputsRejected", retryAfterMs: 2000 },
  });

  // 80 dense chord events over 200 ms stay accepted.
  const burst = Array.from({ length: 80 }, (_, index) => ({
    kind: (index % 2 === 0 ? "down" : "up") as "down" | "up",
    t: 18_600 + index * 2.5,
    lane: (index % 5) as 0 | 1 | 2 | 3 | 4,
  }));
  const dense = command(
    buffered.room,
    host,
    inputs(1, ...burst),
    startAt + 20_000,
  );
  expect(dense.room.players[0]?.quit).toBe(false);
  expect(dense.effects[1]).toMatchObject({
    type: "send",
    message: { type: "ack", seq: 1 },
  });
});

test("quit uses the elapsed client cutoff, retaining intervening sustain points and misses", () => {
  const selected = normalizeChart({
    notes: [
      { t: 100, lane: 0, len: 1000 },
      { t: 300, lane: 1, len: 0 },
    ],
  });
  const { room, startAt } = startMatch(selected);
  const down = { t: 100, kind: "down", lane: 0 } as const;
  const accepted = command(room, host, inputs(0, down), startAt + 120);
  const quit = {
    ...version,
    type: "finished" as const,
    quit: true,
    lastSeq: 0,
    quitAt: 550,
  };
  expect(
    command(accepted.room, host, quit, startAt + 500).effects[0],
  ).toMatchObject({
    type: "send",
    message: { type: "finishDeferred", retryAfterMs: 50 },
  });
  const finished = command(accepted.room, host, quit, startAt + 550);
  const effect = finished.effects[0];
  if (effect?.type !== "score") throw new Error("Missing final score");
  expect(effect.through).toBe(550);
  const scoring = new MatchScoring(selected, "expert", [host]);
  scoring.update(host, [down], 100);
  expect(scoring.update(host, effect.events, effect.through)).toMatchObject({
    score: 64,
    misses: 1,
  });
});

test("only the host can kick, and the kicked player is told and dropped", () => {
  const lobby = createLobby();
  const ignored = command(lobby, guest, { ...version, type: "kick", id: host });
  expect(ignored.room.players.map(({ id }) => id)).toEqual([host, guest]);
  expect(ignored.effects).toEqual([]);
  const self = command(lobby, host, { ...version, type: "kick", id: host });
  expect(self.room.players.map(({ id }) => id)).toEqual([host, guest]);

  const kicked = command(lobby, host, { ...version, type: "kick", id: guest });
  expect(kicked.room.players.map(({ id }) => id)).toEqual([host]);
  expect(kicked.room.hostId).toBe(host);
  expect(kicked.effects).toEqual(
    expect.arrayContaining([
      { type: "send", id: guest, message: { ...version, type: "left" } },
      {
        type: "send",
        id: guest,
        message: { ...version, type: "error", message: kickedMessage },
      },
      { type: "dropSeat", id: guest },
    ]),
  );
});

test("kicking a player mid-match lets the rest of the room finish", () => {
  const { room } = startMatch();
  const kicked = command(room, host, { ...version, type: "kick", id: guest });
  expect(kicked.room.players.map(({ id }) => id)).toEqual([host]);
  expect(kicked.room.state).toBe("playing");
});
