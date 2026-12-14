import { expect, test } from "bun:test";
import { chartId, normalizeChart, parseJsonChart } from "@gh/charts";
import {
  ENGINE_VERSION,
  Engine,
  type EngineEvent,
  type Stats,
} from "@gh/engine";
import type { Highway, HighwayFrame } from "@gh/highway";
import {
  PROTOCOL_VERSION,
  type RoomState,
  type ServerMessage,
} from "@gh/protocol";
import type { AudioSource, AudioState } from "../audio/source.ts";
import { NetClient } from "../net/client.ts";
import { bindMultiplayerGame } from "../net/match.ts";
import {
  type FrameScheduler,
  type GameResult,
  GameSession,
} from "./session.ts";

class FakeFrames implements FrameScheduler {
  time = 0;
  private nextHandle = 0;
  private readonly callbacks = new Map<number, FrameRequestCallback>();

  now = () => this.time;

  request(callback: FrameRequestCallback): number {
    this.callbacks.set(++this.nextHandle, callback);
    return this.nextHandle;
  }

  cancel(handle: number): void {
    this.callbacks.delete(handle);
  }

  step(perfMs: number, callbackTimestamp = perfMs): void {
    this.time = perfMs;
    const queued = [...this.callbacks.values()];
    this.callbacks.clear();
    for (const callback of queued) callback(callbackTimestamp);
  }
}

class FakeAudio implements AudioSource {
  readonly events = new EventTarget();
  readonly calls: (string | number)[] = [];
  audioState: AudioState = "cued";
  sourceTime = 0;
  private readonly frames: FakeFrames;

  constructor(frames: FakeFrames) {
    this.frames = frames;
  }

  async load(): Promise<void> {}
  warmUp(): void {
    this.setMuted(true);
    this.seek(0);
    this.play();
  }
  play(): void {
    this.calls.push("play");
  }
  pause(): void {
    this.calls.push("pause");
    this.audioState = "paused";
  }
  seek(time: number): void {
    this.calls.push(time);
  }
  reload(time: number): void {
    this.calls.push(`reload:${time}`);
  }
  state(): AudioState {
    return this.audioState;
  }
  sampleTime() {
    return { perf: this.frames.time, sourceTime: this.sourceTime, rate: 1 };
  }
  setVolume(): void {}
  setMuted(muted: boolean): void {
    this.calls.push(muted ? "mute" : "unmute");
  }
  destroy(): void {}
}

function testSession(options?: { onOverstrum?: () => void }) {
  const frames = new FakeFrames();
  const audio = new FakeAudio(frames);
  const keys = new EventTarget();
  const canvas = new EventTarget();
  const renders: HighwayFrame[] = [];
  const events: EngineEvent[] = [];
  const presses: number[] = [];
  const highway: Highway = {
    resize() {},
    render: (frame) => {
      renders.push({ ...frame });
    },
    pressLane: (lane) => {
      presses.push(lane);
    },
    pushEvents: (batch) => {
      events.push(...batch);
    },
    destroy() {},
  };
  const game = new GameSession({
    audio,
    highway,
    frames,
    keyboardTarget: keys,
    canvas: canvas as HTMLCanvasElement,
    ...(options?.onOverstrum ? { onOverstrum: options.onOverstrum } : {}),
  });
  const key = (type: "keydown" | "keyup", code: string, time: number) => {
    const event = new Event(type, { cancelable: true });
    Object.defineProperties(event, {
      code: { value: code },
      timeStamp: { value: time },
    });
    keys.dispatchEvent(event);
  };
  return { frames, audio, game, canvas, renders, events, presses, key };
}

const CHART = normalizeChart({ notes: [{ t: 120, len: 1000, lane: 0 }] });

test("static screens sleep, resize wakes once and phase changes bypass the stats throttle", () => {
  const { frames, audio, game, renders, key } = testSession();
  frames.step(0);
  frames.step(16);
  expect(renders).toHaveLength(1);
  game.resize(800, 600);
  frames.step(32);
  frames.step(48);
  expect(renders).toHaveLength(2);
  game.start({ mode: "play", chart: CHART });
  audio.audioState = "playing";
  frames.step(64);
  expect(game.getSnapshot().phase).toBe("countdown");
  key("keydown", "Escape", 65);
  expect(game.getSnapshot().phase).toBe("paused");
  frames.step(80);
  frames.step(96);
  expect(renders).toHaveLength(4);
  key("keydown", "Escape", 97);
  expect(game.getSnapshot().phase).toBe("countdown");
  frames.step(112);
  expect(renders.at(-1)?.phase).toBe("countdown");
  game.destroy();
});

test("a short chord between slow frames refreshes moving audio before judging both taps", () => {
  const { frames, audio, game, key, presses, events } = testSession();
  game.start({
    mode: "play",
    chart: normalizeChart({
      notes: [
        { t: 800, lane: 0, len: 100 },
        { t: 800, lane: 1, len: 0 },
      ],
    }),
  });
  audio.audioState = "playing";
  frames.step(0);
  frames.step(3000);
  audio.audioState = "playing";
  audio.sourceTime = 10;
  frames.step(3010);
  frames.time = 3804;
  audio.sourceTime = 804;
  key("keydown", "KeyS", 3802);
  key("keydown", "KeyA", 3800);
  key("keyup", "KeyS", 3803);
  key("keyup", "KeyA", 3804);
  expect(presses).toEqual([1, 0]);
  expect(events).toHaveLength(0);
  audio.sourceTime = 870;
  frames.step(3870);
  expect(events.map((event) => event.t)).toEqual([800, 802]);
  expect(game.stats.hits).toBe(2);
  expect(game.stats.score).toBe(100);
  game.destroy();
});

test("warms up, retries play, moves notes during count-in, freezes on resume and ends at chart cutoff", () => {
  const { frames, audio, game, canvas, renders, events, presses, key } =
    testSession();
  const ended: GameResult[] = [];
  game.start({
    mode: "play",
    chart: CHART,
    onEnd: (result) => ended.push(result),
  });
  expect(audio.calls).toEqual(["mute", 0, "play"]);
  frames.step(999);
  expect(audio.calls).toHaveLength(3);
  frames.step(1000);
  expect(audio.calls.slice(-2)).toEqual(["mute", "play"]);
  canvas.dispatchEvent(new Event("click"));
  expect(audio.calls.slice(-2)).toEqual(["mute", "play"]);
  audio.audioState = "buffering";
  frames.step(2100);
  expect(audio.calls).toHaveLength(7);
  audio.audioState = "playing";
  frames.step(2200);
  expect(audio.calls.slice(-3)).toEqual(["pause", 0, "unmute"]);
  expect(game.phase).toBe("countdown");
  expect(renders.at(-1)?.songTimeMs).toBe(-3000);
  frames.step(3200);
  expect(renders.at(-1)?.songTimeMs).toBe(-2000);
  expect(renders.at(-1)?.countdownRemainingMs).toBe(2000);
  frames.step(5200);
  expect(game.phase).toBe("starting");
  audio.audioState = "playing";
  audio.sourceTime = 20;
  frames.step(5220);
  key("keydown", "KeyA", 5320);
  audio.sourceTime = 160;
  frames.step(5360);
  expect(events).toContainEqual({ type: "hit", t: 120, noteIndex: 0, lane: 0 });
  expect(presses).toEqual([0]);
  key("keydown", "Escape", 5360);
  expect(game.phase).toBe("paused");
  const frozen = game.clock.map(5360);
  frames.step(6300);
  game.resume();
  frames.step(9000);
  expect(game.phase).toBe("countdown");
  expect(renders.at(-1)?.songTimeMs).toBe(frozen);
  frames.step(9300);
  audio.audioState = "playing";
  audio.sourceTime = frozen;
  frames.step(9316);
  audio.sourceTime = 3621;
  frames.step(13000);
  expect(game.phase).toBe("ended");
  expect(ended[0]?.stats.hits).toBe(1);
  expect(ended[0]?.timing).toEqual({
    count: 1,
    medianMs: 0,
    meanMs: 0,
    early: 0,
    late: 0,
  });
  game.destroy();
});

test("uses the legacy recording threshold and exports an importable chart with offset changes", () => {
  const { frames, audio, game, key, renders } = testSession();
  const offsets: number[] = [];
  game.start({
    mode: "record",
    difficulty: "medium",
    videoId: "abcdefghijk",
    adjustableOffset: true,
    onOffsetChange: (offset) => offsets.push(offset),
  });
  audio.audioState = "playing";
  frames.step(1);
  frames.step(3001);
  audio.audioState = "playing";
  audio.sourceTime = 1;
  frames.step(3002);
  key("keydown", "ArrowUp", 3020);
  key("keydown", "PageDown", 3030);
  key("keydown", "Digit1", 3101);
  key("keyup", "Digit1", 3351);
  key("keydown", "Digit2", 3401);
  audio.sourceTime = 500;
  frames.step(3501);
  key("keyup", "Digit2", 3652);
  audio.sourceTime = 700;
  frames.step(3701);
  expect(offsets).toEqual([10, -240]);
  expect(renders.at(-1)?.recordedCount).toBe(2);
  expect(renders.at(-1)?.offsetLabelMs).toBe(-240);
  audio.audioState = "ended";
  frames.step(3710);
  expect(game.phase).toBe("ended");
  const parsed = parseJsonChart(game.exportRecording());
  expect(parsed.videoId).toBe("abcdefghijk");
  expect(parsed.offsetMs).toBe(-240);
  expect(parsed.charts.medium?.notes).toEqual([
    { t: 340, lane: 0, len: 0 },
    { t: 640, lane: 1, len: 251 },
  ]);
  game.destroy();
});

test("seeks after a late multiplayer warmup, restores the replay and quits with Esc", () => {
  const { frames, audio, game, key } = testSession();
  const ended: GameResult[] = [];
  let ready = 0;
  game.start({
    mode: "play",
    chart: CHART,
    multiplayer: {
      onReady: () => {
        ready++;
      },
      onInput() {},
    },
    onEnd: (result) => ended.push(result),
  });
  game.startAt(3500);
  audio.audioState = "playing";
  frames.step(3800);
  expect(ready).toBe(1);
  expect(game.phase).toBe("countdown");
  frames.step(3801);
  expect(audio.calls.slice(-2)).toEqual([301, "play"]);
  audio.audioState = "playing";
  audio.sourceTime = 320;
  frames.step(3820);
  game.restore({
    startAt: 3500,
    ackedInputs: [{ kind: "down", lane: 0, t: 120 }],
  });
  expect(game.stats.hits).toBe(1);
  expect(audio.calls.slice(-3)).toEqual(["pause", 320, "play"]);
  key("keydown", "Escape", 3820);
  expect(game.phase).toBe("ended");
  expect(ended[0]?.quit).toBe(true);
  expect(ended[0]?.quitAt).toBe(320);
  expect(ended[0]?.stats.score).toBe(56);
  game.destroy();
});

test("a stale PLAYING sample freezes judgment until the audio position changes", () => {
  const { frames, audio, game, renders, key } = testSession();
  game.start({
    mode: "play",
    chart: normalizeChart({
      notes: [{ t: 850, lane: 0, len: 0 }],
    }),
  });
  audio.audioState = "playing";
  frames.step(0);
  frames.step(3000);
  audio.audioState = "playing";
  frames.step(3001);
  frames.step(3600);
  expect(renders.at(-1)).toMatchObject({ waiting: true, songTimeMs: 500 });
  key("keydown", "KeyA", 3600);
  key("keyup", "KeyA", 3601);
  frames.step(4000);
  expect(renders.at(-1)).toMatchObject({ waiting: true, songTimeMs: 500 });
  expect(game.stats.misses).toBe(0);
  audio.sourceTime = 850;
  frames.step(4100);
  expect(renders.at(-1)).toMatchObject({ waiting: false, songTimeMs: 850 });
  key("keydown", "KeyA", 4100);
  frames.step(4101);
  expect(game.stats.hits).toBe(1);
  game.destroy();
});

test("blocked countdown playback retries and the canvas seeks to the shared start position", () => {
  const { frames, audio, game, canvas } = testSession();
  game.start({
    mode: "play",
    chart: CHART,
    multiplayer: { onReady() {}, onInput() {} },
  });
  game.startAt(3500);
  audio.audioState = "playing";
  frames.step(600);
  frames.step(3500);
  expect(game.phase).toBe("starting");
  frames.step(4500);
  expect(audio.calls.slice(-2)).toEqual([1000, "play"]);
  frames.step(4700);
  canvas.dispatchEvent(new Event("click"));
  expect(audio.calls.slice(-2)).toEqual([1200, "play"]);
  audio.sourceTime = 1216;
  audio.audioState = "playing";
  frames.step(4716);
  expect(game.phase).toBe("playing");
  game.destroy();
});

test("negative calibration judges hits on the same timeline on frames and restore", () => {
  const { frames, audio, game, key, events } = testSession();
  game.start({
    mode: "play",
    chart: CHART,
    offsets: { input: -150 },
    multiplayer: { onReady() {}, onInput() {} },
  });
  game.startAt(3100);
  audio.audioState = "playing";
  frames.step(200);
  key("keydown", "KeyA", 3045);
  frames.step(3045);
  expect(events).toContainEqual({ type: "hit", t: 95, noteIndex: 0, lane: 0 });
  game.restore({
    startAt: 3100,
    ackedInputs: [{ kind: "down", t: 95, lane: 0 }],
  });
  expect(game.stats.hits).toBe(1);
  game.destroy();
});

test("checkpoint drains pending countdown presses and releases held lanes", () => {
  const { frames, audio, game, key } = testSession();
  const inputs: unknown[] = [];
  game.start({
    mode: "play",
    chart: CHART,
    multiplayer: { onReady() {}, onInput: (input) => inputs.push(input) },
  });
  game.startAt(3100);
  audio.audioState = "playing";
  frames.step(200);
  frames.step(3000);
  key("keydown", "KeyA", 3000);
  game.checkpointInputs();
  expect(inputs).toEqual([
    { kind: "down", lane: 0, t: -100 },
    { kind: "up", lane: 0, t: -100 },
  ]);
  game.destroy();
});

test("late multiplayer results, lobby and resume leave a subsequent Solo session running", async () => {
  const { audio, frames, game } = testSession();
  const wire = new EventTarget();
  const socket = Object.assign(wire, {
    readyState: 1,
    bufferedAmount: 0,
    send() {},
    close() {},
  });
  const client = new NetClient({
    name: "Lia",
    url: "ws://localhost/ws",
    openSocket: () => socket as unknown as WebSocket,
  });
  const version = { protocolVersion: PROTOCOL_VERSION } as const;
  const deliver = (message: ServerMessage) =>
    wire.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(message) }),
    );
  const match = {
    song: {
      id: "custom",
      title: "Teste",
      artist: "",
      videoId: "abcdefghijk",
      offsetMs: 0,
      custom: true,
    },
    chartId: await chartId(CHART),
    chart: CHART,
    rules: { difficulty: "expert" as const },
    engineVersion: ENGINE_VERSION,
  };
  const room = {
    code: "ABCD",
    hostId: "1",
    state: "playing",
    difficulty: "expert",
    song: match.song,
    players: [
      {
        id: "1",
        name: "Lia",
        presence: { kind: "connected" },
        ready: true,
        loaded: true,
        finished: false,
      },
    ],
  } satisfies RoomState;
  const { promise: loaded, resolve: onLoaded } = Promise.withResolvers<void>();
  const release = bindMultiplayerGame({
    client,
    game,
    async loadAudio() {
      onLoaded();
    },
  });
  try {
    const connected = client.connect();
    wire.dispatchEvent(new Event("open"));
    deliver({
      ...version,
      type: "welcome",
      id: "1",
      token: "session",
      engineVersion: ENGINE_VERSION,
    });
    await connected;
    deliver({ ...version, type: "room", room });
    deliver({ ...version, type: "load", ...match });
    deliver({ ...version, type: "go", startAt: 3500 });
    await loaded;
    await Promise.resolve();
    expect(game.phase).toBe("loading");
    game.finish();
    expect(game.phase).toBe("ended");
    game.start({ mode: "play", chart: CHART });
    audio.audioState = "playing";
    frames.step(500);
    expect(game.phase).toBe("countdown");
    deliver({ ...version, type: "results", players: [] });
    deliver({ ...version, type: "room", room: { ...room, state: "lobby" } });
    deliver({
      ...version,
      type: "resume",
      room,
      match,
      startAt: 3500,
      lastAckSeq: null,
      inputCount: 0,
    });
    await Bun.sleep(20);
    expect(game.phase).toBe("countdown");
    frames.step(1000);
    expect(game.phase).toBe("countdown");
  } finally {
    release();
    client.close();
    game.destroy();
  }
});

test("judges post-vsync keypresses on the current frame instead of deferring a frame", () => {
  const { frames, audio, game, renders, events, key } = testSession();
  game.start({
    mode: "play",
    chart: normalizeChart({ notes: [{ t: 1000, len: 0, lane: 0 }] }),
  });
  audio.audioState = "playing";
  frames.step(0);
  frames.step(3000);
  audio.audioState = "playing";
  audio.sourceTime = 500;
  frames.step(3500);
  // Real browsers pass the vsync timestamp (3996) to rAF while performance.now()
  // is slightly later (4004) and a keydown arrived at 4000 in between.
  audio.sourceTime = 1004;
  key("keydown", "KeyA", 4000);
  frames.step(4004, 3996);
  expect(events).toContainEqual({
    type: "hit",
    t: 1000,
    noteIndex: 0,
    lane: 0,
  });
  expect(renders.at(-1)?.notes[0]?.status).toBe("hit");
  game.destroy();
});

test("handles dense consecutive same-lane and alternating streams without drops", () => {
  const notes = [
    // 116 ms same-lane stream (Toxicity expert pace)
    { t: 1000, len: 0, lane: 0 as const },
    { t: 1116, len: 0, lane: 0 as const },
    { t: 1232, len: 0, lane: 0 as const },
    { t: 1348, len: 0, lane: 0 as const },
    { t: 1464, len: 0, lane: 0 as const },
    // 83 ms alternating stream (Scar Tissue expert pace)
    { t: 1600, len: 0, lane: 1 as const },
    { t: 1683, len: 0, lane: 2 as const },
    { t: 1766, len: 0, lane: 3 as const },
    { t: 1849, len: 0, lane: 4 as const },
  ];
  const codes = ["KeyA", "KeyS", "KeyJ", "KeyK", "KeyL"] as const;
  const { frames, audio, game, events, key } = testSession();
  const ended: GameResult[] = [];
  game.start({
    mode: "play",
    chart: normalizeChart({ notes }),
    onEnd: (result) => ended.push(result),
  });
  audio.audioState = "playing";
  frames.step(0);
  frames.step(3000);
  audio.audioState = "playing";
  audio.sourceTime = 500;
  frames.step(3500);

  let nextNote = 0;
  const dt = 1000 / 60;
  for (let t = 516; t <= 4600; t += dt) {
    while (nextNote < notes.length && (notes[nextNote]?.t ?? Infinity) <= t) {
      const note = notes[nextNote++];
      if (!note) break;
      const code = codes[note.lane];
      if (!code) continue;
      // Press 10 ms late (still inside window) and release 40 ms later.
      const pressPerf = 3000 + note.t + 10;
      key("keydown", code, pressPerf);
      key("keyup", code, pressPerf + 40);
    }
    audio.sourceTime = t;
    frames.step(3000 + t);
  }
  const hits = events.filter((event) => event.type === "hit");
  expect(hits).toHaveLength(notes.length);
  expect(ended[0]?.stats.hits).toBe(notes.length);
  expect(ended[0]?.stats.misses).toBe(0);
  expect(ended[0]?.timing?.count).toBe(notes.length);
  expect(ended[0]?.timing?.medianMs).toBeCloseTo(10, 0);
  // The run's inputs are its replay: the leaderboard server scores them alone.
  const replay = new Engine(normalizeChart({ notes }), {
    difficulty: "expert",
  });
  replay.processUpTo(replay.endTime, ended[0]?.inputs ?? []);
  expect(ended[0]?.inputs).toHaveLength(notes.length * 2);
  expect(replay.stats).toEqual(ended[0]?.stats as Stats);
  game.destroy();
});

test("onOverstrum fires once per frame on empty presses, not on missed notes or restore", () => {
  let overstrums = 0;
  const { frames, audio, game, key } = testSession({
    onOverstrum: () => {
      overstrums++;
    },
  });
  const chart = normalizeChart({
    notes: [
      { t: 1000, len: 0, lane: 0 },
      { t: 2500, len: 0, lane: 0 },
    ],
  });
  game.start({
    mode: "play",
    chart,
    multiplayer: { onReady() {}, onInput() {} },
  });
  audio.audioState = "playing";
  frames.step(0);
  game.startAt(3000);
  frames.step(3000);
  audio.audioState = "playing";
  audio.sourceTime = 500;
  frames.step(3500);

  // Two empty presses in the same frame fire onOverstrum once.
  key("keydown", "KeyS", 3510);
  key("keydown", "KeyL", 3512);
  audio.sourceTime = 516;
  frames.step(3516);
  expect(overstrums).toBe(1);

  // Letting the first note scroll past unplayed does not trigger onOverstrum.
  audio.sourceTime = 1300;
  frames.step(4300);
  expect(overstrums).toBe(1);

  // Restoring a replay containing empty presses does not burst onOverstrum.
  game.restore({
    startAt: 3000,
    ackedInputs: [
      { t: 510, kind: "down", lane: 1 },
      { t: 512, kind: "down", lane: 4 },
    ],
  });
  expect(overstrums).toBe(1);
  game.destroy();
});

test("a video that stops mid-song is played again, re-seeked, then reloaded", () => {
  const { frames, audio, game, canvas, renders } = testSession();
  game.start({
    mode: "play",
    chart: normalizeChart({ notes: [{ t: 60000, lane: 0, len: 0 }] }),
  });
  audio.audioState = "playing";
  frames.step(0);
  frames.step(3000);
  audio.audioState = "playing";
  audio.sourceTime = 10;
  frames.step(3010);
  audio.sourceTime = 1000;
  frames.step(4000);
  expect(game.phase).toBe("playing");

  // The player pauses itself: play() comes back within a second, at the song position.
  audio.audioState = "paused";
  audio.calls.length = 0;
  frames.step(4016);
  expect(renders.at(-1)?.waiting).toBe(true);
  frames.step(5000);
  expect(audio.calls).toEqual([]);
  frames.step(5016);
  expect(audio.calls).toEqual([1016, "play"]);

  // Stuck buffering: a slower re-seek, then a reload once the stall is long.
  audio.audioState = "buffering";
  audio.calls.length = 0;
  frames.step(9000);
  expect(audio.calls).toEqual([]);
  frames.step(9016);
  expect(audio.calls).toEqual([1016, "play"]);
  frames.step(13016);
  expect(audio.calls.slice(-2)).toEqual([1016, "play"]);
  frames.step(17016);
  expect(audio.calls.at(-1)).toBe("reload:1016");
  expect(renders.at(-1)?.loadingElapsedMs).toBe(13000);

  // A click retries right away.
  canvas.dispatchEvent(new Event("click"));
  expect(audio.calls.at(-1)).toBe("reload:1016");
  expect(audio.calls).toHaveLength(6);

  // Once the video moves again the stall is over.
  audio.audioState = "playing";
  audio.sourceTime = 1100;
  frames.step(17100);
  expect(renders.at(-1)?.waiting).toBe(false);
  expect(renders.at(-1)?.loadingElapsedMs).toBe(0);
  game.destroy();
});
