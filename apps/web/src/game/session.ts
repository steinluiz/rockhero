import { exportJsonChart } from "@gh/charts";
import {
  type Chart,
  COUNTDOWN_MS,
  type Difficulty,
  Engine,
  type Input,
  type Lane,
  type Note,
  RECORD_SUSTAIN_THRESHOLD_MS,
  type ReplayOffsets,
  type Stats,
} from "@gh/engine";
import type {
  Highway,
  HighwayFrame,
  HighwayPhase,
  ScoreboardEntry,
} from "@gh/highway";
import type { AudioSource } from "../audio/source.ts";
import type { GameplayProbe } from "../dev/performance.ts";
import type { KeyBindings } from "../input/bindings.ts";
import { GamepadAdapter } from "../input/gamepad.ts";
import { KeyboardAdapter } from "../input/keyboard.ts";
import { SongClock } from "./song-clock.ts";

const LOAD_RETRY_MS = 1000;
/** A mid-song buffering stall this long gets a seek to kick the stream. */
const STALL_RESEEK_MS = 4000;
/** A stall this long reloads the video, for players that went black. */
const STALL_RELOAD_MS = 10000;
const LATE_START_MS = 200;
const SNAPSHOT_INTERVAL_MS = 250;
export const TIMING_CENTER_MS = 35;
const LANES = [0, 1, 2, 3, 4] as const;
const EMPTY_CHART: Chart = {
  notes: [],
  beats: [],
  starPhrases: [],
  tempoMap: [],
  sections: [],
};
const NO_GAMEPADS: readonly Gamepad[] = [];

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type GameMode = HighwayFrame["mode"];

export interface FrameScheduler {
  now(): number;
  request(callback: FrameRequestCallback): number;
  cancel(handle: number): void;
}

const browserFrames: FrameScheduler = {
  now: () => performance.now(),
  request: (callback) => requestAnimationFrame(callback),
  cancel: (handle) => cancelAnimationFrame(handle),
};

export interface GameSessionOptions {
  readonly probe?: GameplayProbe;
  readonly audio: AudioSource;
  readonly highway: Highway;
  readonly canvas?: HTMLCanvasElement;
  readonly keyboardTarget?: EventTarget;
  readonly frames?: FrameScheduler;
  readonly gamepads?: () => ArrayLike<Gamepad | null>;
  readonly clock?: SongClock;
  /** Read on every key event, so a rebind applies right away. */
  readonly bindings?: () => KeyBindings;
  /** Called once per frame that had at least one empty press. */
  readonly onOverstrum?: () => void;
  /** Called once per frame in which a star phrase was completed. */
  readonly onPhraseComplete?: () => void;
}

export interface MultiplayerGameHooks {
  readonly onReady: () => void;
  readonly onInput: (input: Input) => void;
  /** Return false to keep playing after Esc. */
  readonly onQuit?: () => boolean;
  readonly scoreboard?: (stats: Stats) => readonly ScoreboardEntry[] | null;
}

export interface StartGameOptions {
  readonly mode: GameMode;
  readonly chart?: Chart;
  readonly difficulty?: Difficulty;
  readonly offsets?: Partial<ReplayOffsets>;
  readonly lookaheadMs?: number;
  readonly adjustableOffset?: boolean;
  readonly videoId?: string;
  /** Video ms per chart ms; see the song catalog. Defaults to 1. */
  readonly videoRate?: number;
  readonly onEnd?: (result: GameResult) => void;
  readonly onPause?: () => void;
  readonly onOffsetChange?: (offsetMs: number) => void;
  readonly multiplayer?: MultiplayerGameHooks;
}

export interface GameResult {
  readonly mode: GameMode;
  readonly stats: Stats;
  readonly recorded: readonly Note[];
  /** A solo play run's inputs as the engine judged them: its replay. */
  readonly inputs: readonly Input[];
  readonly quit: boolean;
  readonly quitAt: number | null;
  /** How early (<0) or late (>0) hits landed, after the current input offset. */
  readonly timing: HitTiming | null;
}

export interface HitTiming {
  readonly count: number;
  readonly early: number;
  readonly late: number;
  readonly medianMs: number;
  readonly meanMs: number;
}

export function summarizeTiming(deltas: readonly number[]): HitTiming | null {
  if (!deltas.length) return null;
  const sorted = [...deltas].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median =
    sorted.length % 2
      ? (sorted[mid] ?? 0)
      : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
  let early = 0;
  let late = 0;
  for (const delta of sorted) {
    if (delta < -TIMING_CENTER_MS) early++;
    if (delta > TIMING_CENTER_MS) late++;
  }
  return { count: sorted.length, medianMs: median, meanMs: mean, early, late };
}

export interface GameSnapshot {
  readonly phase: HighwayPhase;
  readonly mode: GameMode;
  readonly stats: Stats;
  readonly recordedCount: number;
}

export interface RestoreGameOptions {
  readonly startAt: number;
  readonly ackedInputs: readonly Input[];
  readonly pendingInputs?: readonly Input[];
}

export class GameSession {
  private readonly probe: GameplayProbe | undefined;
  readonly clock: SongClock;
  private readonly audio: AudioSource;
  private readonly highway: Highway;
  private readonly canvas: HTMLCanvasElement | undefined;
  private readonly keyboardTarget: EventTarget | undefined;
  private readonly frames: FrameScheduler;
  private readonly pads: () => ArrayLike<Gamepad | null>;
  private readonly onOverstrum: (() => void) | undefined;
  private readonly onPhraseComplete: (() => void) | undefined;
  private readonly keyboard: KeyboardAdapter;
  private readonly gamepad: GamepadAdapter;
  private readonly frameState: Mutable<HighwayFrame>;
  private readonly physical = [0, 0, 0, 0, 0];
  private readonly held = [false, false, false, false, false];
  private readonly recordStarts: (number | null)[] = [
    null,
    null,
    null,
    null,
    null,
  ];
  private readonly queued: Input[] = [];
  private readonly subscribers = new Set<() => void>();
  private engine = new Engine(EMPTY_CHART);
  private settings: StartGameOptions = { mode: "play" };
  private offsets: ReplayOffsets = { chart: 0, audio: 0, input: 0, visual: 0 };
  private phaseValue: HighwayPhase = "idle";
  private phaseBeforePause: HighwayPhase = "idle";
  private chart: Chart = EMPTY_CHART;
  private recorded: Note[] = [];
  private runInputs: Input[] = [];
  private readonly hitDeltas: number[] = [];
  private snapshot: GameSnapshot;
  private lastSnapshot = -Infinity;
  private handle: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private destroyed = false;
  private loadingSince = 0;
  /** When the current mid-song stall began, or null while the video plays. */
  private stallSince: number | null = null;
  private lastPlayAttempt = 0;
  private countdownEnd = 0;
  private pendingStart: number | null = null;
  private pendingRestore: RestoreGameOptions | null = null;
  private waiting = true;

  constructor(options: GameSessionOptions) {
    this.probe = options.probe;
    this.audio = options.audio;
    this.highway = options.highway;
    this.canvas = options.canvas;
    this.keyboardTarget =
      options.keyboardTarget ??
      (typeof window === "undefined" ? undefined : window);
    this.frames = options.frames ?? browserFrames;
    this.pads =
      options.gamepads ??
      (() => globalThis.navigator?.getGamepads?.() ?? NO_GAMEPADS);
    this.clock = options.clock ?? new SongClock();
    this.onOverstrum = options.onOverstrum;
    this.onPhraseComplete = options.onPhraseComplete;
    this.keyboard = new KeyboardAdapter(
      this.mapInputTime,
      (input, timestamp) => this.receive(input, 1, timestamp),
      options.bindings,
    );
    this.gamepad = new GamepadAdapter(this.mapInputTime, (input, timestamp) =>
      this.receive(input, 2, timestamp),
    );
    this.frameState = {
      nowMs: 0,
      songTimeMs: 0,
      lookaheadMs: 1200,
      phase: "idle",
      mode: "play",
      notes: [],
      phrases: [],
      beats: [],
      sections: [],
      heldLanes: this.held,
      stats: this.engine.liveStats,
      progress: 0,
      countdownRemainingMs: 0,
      loadingElapsedMs: 0,
      offsetLabelMs: null,
      recordedCount: 0,
      scoreboard: null,
    };
    this.snapshot = {
      phase: this.phase,
      mode: "play",
      stats: this.engine.stats,
      recordedCount: 0,
    };
    this.canvas?.addEventListener("click", this.retryLoading);
    if (this.canvas && typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver((entries) => {
        const size = entries[0]?.contentRect;
        if (size) this.resize(size.width, size.height);
      });
      this.resizeObserver.observe(this.canvas);
    }
    this.requestFrame();
  }

  get phase(): HighwayPhase {
    return this.phaseValue;
  }

  get stats(): Stats {
    return this.engine.stats;
  }

  readonly getSnapshot = (): GameSnapshot => this.snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  };

  resize(width: number, height: number): void {
    this.highway.resize(width, height);
    this.requestFrame();
  }

  private requestFrame(): void {
    if (!this.destroyed && this.handle === null)
      this.handle = this.frames.request(this.frame);
  }

  private publish(now: number): void {
    this.lastSnapshot = now;
    this.snapshot = {
      phase: this.phase,
      mode: this.settings.mode,
      stats: this.engine.stats,
      recordedCount: this.recorded.length,
    };
    for (const subscriber of this.subscribers) subscriber();
  }

  /** Start after the caller has loaded the AudioSource. */
  start(options: StartGameOptions): void {
    if (this.destroyed) return;
    if (this.phase !== "idle" && this.phase !== "ended") this.stop();
    this.settings = options;
    this.chart =
      options.mode === "record"
        ? { ...(options.chart ?? EMPTY_CHART), notes: [], starPhrases: [] }
        : (options.chart ?? EMPTY_CHART);
    this.offsets = {
      chart: 0,
      audio: 0,
      input: 0,
      visual: 0,
      ...options.offsets,
    };
    this.clock.configureOffsets(this.offsets);
    this.clock.setVideoRate(options.videoRate ?? 1);
    this.engine = new Engine(this.chart, {
      difficulty: options.difficulty ?? "expert",
      offsets: this.offsets,
    });
    this.recorded = [];
    this.runInputs = [];
    this.hitDeltas.length = 0;
    this.recordStarts.fill(null);
    this.queued.length = 0;
    this.lastInputTime = -Infinity;
    this.lastQueuedTime = -Infinity;
    this.engaged.fill(false);
    this.pendingStart = null;
    this.pendingRestore = null;
    this.clearHeld();
    if (this.keyboardTarget) {
      this.keyboard.attach(this.keyboardTarget);
      this.keyboardTarget.addEventListener("keydown", this.control);
    }
    this.beginWarmup(this.frames.now());
    this.requestFrame();
  }

  private beginWarmup(now: number): void {
    this.phaseValue = "loading";
    this.loadingSince = this.lastPlayAttempt = now;
    this.stallSince = null;
    this.waiting = true;
    this.clock.reset(now, -COUNTDOWN_MS);
    this.audio.warmUp();
  }

  readonly retryLoading = (): void => {
    const now = this.frames.now();
    if (this.phase === "loading") this.audio.setMuted(true);
    else if (this.phase === "starting") {
      const position =
        this.pendingStart === null
          ? this.clock.map(now)
          : now - this.pendingStart;
      this.audio.seek(Math.max(0, position));
    } else {
      if (this.phase === "playing" && this.waiting) this.recoverStall(now);
      return;
    }
    this.lastPlayAttempt = now;
    this.audio.play();
  };

  /** Restart a video that stopped mid-song, where the song should be now. */
  private recoverStall(now: number): void {
    const position = Math.max(
      0,
      this.settings.multiplayer && this.pendingStart !== null
        ? now - this.pendingStart
        : this.clock.map(now),
    );
    this.lastPlayAttempt = now;
    if (
      this.audio.reload &&
      this.stallSince !== null &&
      now - this.stallSince >= STALL_RELOAD_MS
    )
      this.audio.reload(position);
    else {
      this.audio.seek(position);
      this.audio.play();
    }
  }

  private beginCountdown(end: number, leadIn: boolean): void {
    this.phaseValue = "countdown";
    this.countdownEnd = end;
    this.waiting = !leadIn || this.settings.mode === "record";
    if (leadIn) this.clock.countIn(end, COUNTDOWN_MS);
  }

  /** Schedule a server start converted to the local performance.now() timeline. */
  startAt(perfMs: number): void {
    if (this.pendingStart === perfMs) return;
    this.pendingStart = perfMs;
    if (this.phase === "ready" || this.phase === "countdown")
      this.beginMatchCountdown(this.frames.now());
  }

  private beginMatchCountdown(now: number): void {
    if (this.pendingStart !== null && now >= this.pendingStart - COUNTDOWN_MS) {
      this.beginCountdown(this.pendingStart, true);
    }
  }

  /** Rebuild from the server-acked prefix and this client's buffered suffix, then seek. */
  restore(options: RestoreGameOptions): void {
    if (
      !this.settings.multiplayer ||
      this.phase === "idle" ||
      this.phase === "ended"
    )
      return;
    if (this.phase === "loading") {
      this.pendingRestore = options;
      return;
    }
    this.applyRestore(options, this.frames.now());
  }

  private applyRestore(options: RestoreGameOptions, now: number): void {
    const sourceTime = Math.max(-COUNTDOWN_MS, now - options.startAt);
    const preStart = sourceTime < 0;
    this.pendingStart = options.startAt;
    const newInputs: Input[] = [];
    this.drainInputs(newInputs);
    this.audio.pause();
    this.audio.seek(Math.max(0, sourceTime));
    this.clock.reset(now, sourceTime);
    const inputs = [
      ...options.ackedInputs,
      ...(options.pendingInputs ?? []),
      ...newInputs,
    ];
    const through = Math.min(this.engine.endTime, this.clock.inputTime(now));
    this.engine.processUpTo(through, inputs);
    this.lastInputTime = inputs.at(-1)?.t ?? -Infinity;
    this.lastQueuedTime = this.lastInputTime;
    for (const lane of LANES)
      this.engaged[lane] = this.engine.heldLanes[lane] ?? false;
    if (preStart) {
      this.phaseValue = "ready";
      this.beginMatchCountdown(now);
    } else {
      this.phaseValue = "starting";
      this.waiting = true;
      this.lastPlayAttempt = now;
      this.audio.play();
    }
  }

  /** Preserve inputs delivered since the last frame before the document goes away. */
  checkpointInputs(): void {
    if (
      !this.settings.multiplayer ||
      this.phase === "idle" ||
      this.phase === "ended"
    )
      return;
    this.drainInputs();
    this.releaseHeld(this.frames.now());
    this.drainInputs();
  }

  pause(): void {
    if (
      this.settings.multiplayer ||
      this.phase === "idle" ||
      this.phase === "paused" ||
      this.phase === "ended"
    )
      return;
    const now = this.frames.now();
    this.phaseBeforePause = this.phase;
    this.releaseHeld(now);
    this.drainInputs();
    this.updateEngine(
      Math.min(this.clock.inputTime(now), this.engine.endTime),
      now,
    );
    this.clock.pause(now);
    this.waiting = true;
    this.audio.pause();
    this.audio.setMuted(false);
    this.phaseValue = "paused";
    this.publish(now);
    this.settings.onPause?.();
  }

  resume(): void {
    if (this.phase !== "paused") return;
    this.clearHeld();
    const now = this.frames.now();
    if (this.phaseBeforePause === "loading") this.beginWarmup(now);
    else this.beginCountdown(now + COUNTDOWN_MS, false);
    this.publish(now);
    this.requestFrame();
  }

  stop(): void {
    this.pendingRestore = null;
    this.queued.length = 0;
    this.lastQueuedTime = -Infinity;
    this.audio.pause();
    this.audio.setMuted(false);
    this.keyboard.detach();
    this.keyboardTarget?.removeEventListener("keydown", this.control);
    this.clearHeld();
    this.phaseValue = "idle";
    this.waiting = true;
    this.requestFrame();
  }

  finish(): void {
    this.complete(false);
  }

  exportRecording(): string {
    return exportJsonChart(
      {
        notes: [...this.recorded].sort((a, b) => a.t - b.t || a.lane - b.lane),
      },
      {
        difficulty: this.settings.difficulty ?? "expert",
        offsetMs: this.offsets.chart,
        ...(this.settings.videoId ? { videoId: this.settings.videoId } : {}),
      },
    );
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.handle !== null) this.frames.cancel(this.handle);
    this.stop();
    this.canvas?.removeEventListener("click", this.retryLoading);
    this.resizeObserver?.disconnect();
    this.subscribers.clear();
    this.audio.destroy();
    this.highway.destroy();
  }

  private complete(quit: boolean): void {
    if (this.phase === "idle" || this.phase === "ended") return;
    const now = this.frames.now();
    this.drainInputs();
    let quitAt: number | null = null;
    if (this.settings.mode === "record") {
      for (const lane of LANES) this.finishNote(lane, null);
      this.recorded.sort((a, b) => a.t - b.t || a.lane - b.lane);
    } else {
      const current = this.clock.songTime(now);
      // A multiplayer natural finish uses the same canonical cutoff as the server.
      const through = quit
        ? Math.max(
            this.engine.time,
            this.lastInputTime,
            Math.min(this.clock.inputTime(now), this.engine.endTime),
          )
        : this.settings.multiplayer
          ? this.engine.endTime
          : Math.min(current, this.engine.endTime);
      if (quit) quitAt = through;
      this.updateEngine(Math.max(this.engine.time, through), now);
    }
    const result = {
      mode: this.settings.mode,
      stats: this.engine.stats,
      recorded: this.recorded,
      inputs: this.runInputs,
      quit,
      quitAt,
      timing:
        this.settings.mode === "play" ? summarizeTiming(this.hitDeltas) : null,
    };
    this.stop();
    this.phaseValue = "ended";
    this.settings.onEnd?.(result);
  }

  private lastInputTime = -Infinity;
  private lastQueuedTime = -Infinity;

  private readonly mapInputTime = (timestamp: number): number => {
    if (
      this.phase === "playing" &&
      this.clock.stalled(timestamp) &&
      this.clock.stalled(this.frames.now())
    ) {
      const sample = this.audio.sampleTime();
      if (sample) {
        this.clock.sample(sample);
        this.waiting = this.clock.stalled(sample.perf);
      }
    }
    return this.clock.inputTime(timestamp);
  };

  private receive(input: Input, device: number, timestamp: number): void {
    if (
      this.phase === "idle" ||
      this.phase === "paused" ||
      this.phase === "ended"
    )
      return;
    const accepting =
      !this.waiting &&
      !this.clock.stalled(Math.min(timestamp, this.frames.now()));
    if (input.kind !== "power") {
      const old = this.physical[input.lane] ?? 0;
      const next = input.kind === "down" ? old | device : old & ~device;
      this.physical[input.lane] = next;
      this.held[input.lane] = next !== 0;
      if ((old === 0) === (next === 0)) return;
      if (input.kind === "down") {
        if (this.phase === "playing")
          this.probe?.press(
            input.lane,
            timestamp,
            this.settings.mode === "play" && accepting,
          );
        this.highway.pressLane(input.lane, this.frames.now());
      }
    }
    if (this.settings.mode === "record" && input.kind === "power") return;
    if (accepting || input.kind === "up") {
      this.queued.push(input);
    }
  }

  private readonly engaged = [false, false, false, false, false];

  private clearHeld(): void {
    this.physical.fill(0);
    this.held.fill(false);
    this.keyboard.reset();
    this.gamepad.reset();
  }

  private releaseHeld(now: number): void {
    const t = this.clock.inputTime(now);
    for (const lane of LANES) {
      if (this.held[lane] || this.engaged[lane])
        this.queued.push({ kind: "up", lane, t });
    }
    this.clearHeld();
  }

  private readonly control = (event: Event): void => {
    const key = event as KeyboardEvent;
    if (
      !(
        key.code === "Escape" &&
        (key.target as Element | null)?.matches?.('input[type="range"]')
      ) &&
      (key.target as Element | null)?.matches?.(
        "input, textarea, select, [contenteditable=true]",
      )
    )
      return;
    if (key.code === "Escape") {
      key.preventDefault();
      if (key.repeat) return;
      if (this.settings.multiplayer) {
        if (this.settings.multiplayer.onQuit?.() !== false) this.complete(true);
      } else if (this.phase === "paused") this.resume();
      else this.pause();
      return;
    }
    const step = OFFSET_KEYS[key.code];
    if (step === undefined) return;
    key.preventDefault();
    if (
      !this.settings.adjustableOffset ||
      this.settings.multiplayer ||
      this.phase === "paused"
    )
      return;
    this.offsets = {
      ...this.offsets,
      chart: Math.round(this.offsets.chart + step),
    };
    this.clock.configureOffsets(this.offsets);
    this.settings.onOffsetChange?.(this.offsets.chart);
  };

  private finishNote(lane: Lane, release: number | null): void {
    const t = this.recordStarts[lane];
    if (t == null) return;
    const duration = release === null ? 0 : release - t;
    this.recorded.push({
      t,
      lane,
      len: duration > RECORD_SUSTAIN_THRESHOLD_MS ? duration : 0,
    });
    this.recordStarts[lane] = null;
  }

  private drainInputs(collected?: Input[]): void {
    if (!this.queued.length) return;
    for (let index = 1; index < this.queued.length; index++) {
      const previous = this.queued[index - 1];
      const current = this.queued[index];
      if (previous && current && previous.t > current.t) {
        this.queued.sort(byTime);
        break;
      }
    }
    for (const input of this.queued) {
      if (this.settings.mode === "record") {
        if (input.kind === "down") this.recordStarts[input.lane] = input.t;
        if (input.kind === "up") this.finishNote(input.lane, input.t);
      } else if (input.t <= this.engine.endTime) {
        if (input.kind !== "power") {
          if (input.kind === "up" && !this.engaged[input.lane]) continue;
          this.engaged[input.lane] = input.kind === "down";
        }
        const effective = this.engine.queue(input);
        if (!this.settings.multiplayer) this.runInputs.push(effective);
        if (effective.t > this.lastQueuedTime)
          this.lastQueuedTime = effective.t;
        if (this.settings.multiplayer) {
          collected?.push(effective);
          this.lastInputTime = effective.t;
          this.settings.multiplayer.onInput(effective);
        }
      }
    }
    this.queued.length = 0;
  }

  private tick(now: number): void {
    if (
      this.phase === "idle" ||
      this.phase === "paused" ||
      this.phase === "ended"
    )
      return;
    const audioState = this.audio.state();
    if (this.phase === "loading") {
      if (audioState === "playing") {
        this.audio.pause();
        this.audio.seek(0);
        this.audio.setMuted(false);
        if (this.settings.multiplayer) {
          this.phaseValue = "ready";
          this.settings.multiplayer.onReady();
          if (this.pendingRestore) {
            const restore = this.pendingRestore;
            this.pendingRestore = null;
            this.applyRestore(restore, now);
          } else if (this.phaseValue === "ready") {
            this.beginMatchCountdown(now);
          }
        } else this.beginCountdown(now + COUNTDOWN_MS, true);
      } else if (
        audioState !== "buffering" &&
        now - this.lastPlayAttempt >= LOAD_RETRY_MS
      )
        this.retryLoading();
    } else if (this.phase === "ready") {
      this.beginMatchCountdown(now);
    } else if (this.phase === "countdown" && now >= this.countdownEnd) {
      this.clock.pause(this.countdownEnd);
      this.phaseValue = "starting";
      this.waiting = true;
      const late = now - this.countdownEnd;
      if (this.settings.multiplayer && late > LATE_START_MS)
        this.audio.seek(late);
      this.lastPlayAttempt = now;
      this.audio.play();
    } else if (this.phase === "starting" || this.phase === "playing") {
      if (audioState === "ended") {
        this.complete(false);
        return;
      }
      const sample = audioState === "playing" ? this.audio.sampleTime() : null;
      if (sample) {
        this.clock.sample(sample);
        this.phaseValue = "playing";
        this.waiting = this.clock.stalled(now);
      } else if (!this.waiting) {
        this.clock.pause(now);
        this.waiting = true;
      }
      if (
        this.phase === "starting" &&
        audioState !== "buffering" &&
        now - this.lastPlayAttempt >= LOAD_RETRY_MS
      )
        this.retryLoading();
      if (this.phase === "playing" && this.waiting) {
        this.stallSince ??= now;
        // Paused or unloaded players get play() again quickly; a stream stuck
        // buffering (or "playing" with a frozen clock) gets a slower re-seek.
        const stuck = audioState !== "buffering" && audioState !== "playing";
        const since = Math.max(this.stallSince, this.lastPlayAttempt);
        if (now - since >= (stuck ? LOAD_RETRY_MS : STALL_RESEEK_MS))
          this.recoverStall(now);
      } else this.stallSince = null;
    }

    this.gamepad.poll(this.pads(), now);
    this.drainInputs();
    if (this.settings.mode === "play" && !this.waiting) {
      const songTime = this.clock.songTime(now);
      const inputNow = Math.max(now, this.frames.now());
      const judgeTime = Math.max(
        this.clock.inputTime(now),
        Math.min(this.lastQueuedTime, this.clock.inputTime(inputNow)),
      );
      this.updateEngine(Math.min(judgeTime, this.engine.endTime), now);
      if (this.phase === "playing" && songTime >= this.engine.endTime)
        this.complete(false);
    }
  }

  private updateEngine(t: number, now: number): void {
    if (t < this.engine.time) return;
    const events = this.engine.update(t);
    if (!events.length) return;
    let overstrum = false;
    for (const event of events) {
      this.probe?.judge(event);
      if (event.type === "overstrum") overstrum = true;
      if (event.type !== "hit") continue;
      const note = this.engine.notes[event.noteIndex];
      if (note) this.hitDeltas.push(event.t - note.t);
    }
    this.highway.pushEvents(events, now);
    if (overstrum) this.onOverstrum?.();
    if (events.some((e) => e.type === "phraseComplete"))
      this.onPhraseComplete?.();
  }

  private readonly frame = (timestamp: number): void => {
    const start = this.probe ? this.frames.now() : 0;
    this.handle = null;
    this.tick(timestamp);
    if (this.destroyed) return;
    const frame = this.frameState;
    const showChart = this.phase !== "idle" && this.phase !== "ended";
    frame.nowMs = timestamp;
    frame.phase = this.phase;
    frame.waiting = this.phase === "playing" && this.waiting;
    frame.mode = this.settings.mode;
    frame.songTimeMs = this.clock.renderTime(timestamp);
    frame.lookaheadMs = this.settings.lookaheadMs ?? 1200;
    frame.notes = showChart ? this.engine.notes : EMPTY_NOTES;
    frame.phrases = showChart ? this.engine.phrases : EMPTY_PHRASES;
    frame.beats = showChart ? this.chart.beats : EMPTY_CHART.beats;
    frame.sections = showChart ? this.chart.sections : EMPTY_CHART.sections;
    frame.stats = this.engine.liveStats;
    frame.progress = this.engine.lastNoteEnd
      ? Math.max(0, Math.min(1, frame.songTimeMs / this.engine.lastNoteEnd))
      : 0;
    frame.countdownRemainingMs = Math.min(
      COUNTDOWN_MS,
      this.countdownEnd - timestamp,
    );
    frame.loadingElapsedMs =
      this.phase === "loading"
        ? timestamp - this.loadingSince
        : frame.waiting && this.stallSince !== null
          ? timestamp - this.stallSince
          : 0;
    frame.offsetLabelMs =
      showChart && this.settings.adjustableOffset && !this.settings.multiplayer
        ? this.offsets.chart
        : null;
    frame.recordedCount = this.recorded.length;
    frame.scoreboard = showChart
      ? (this.settings.multiplayer?.scoreboard?.(frame.stats) ?? null)
      : null;
    const renderStart = this.probe ? this.frames.now() : 0;
    this.highway.render(frame);
    if (this.phase === "playing" && !this.waiting)
      this.probe?.frame(start, renderStart);
    else this.probe?.interrupt();
    if (
      this.snapshot.phase !== this.phase ||
      timestamp - this.lastSnapshot >= SNAPSHOT_INTERVAL_MS
    )
      this.publish(timestamp);
    if (showChart && this.phase !== "paused") this.requestFrame();
  };
}

const OFFSET_KEYS: Readonly<Record<string, number>> = {
  ArrowUp: 10,
  ArrowDown: -10,
  PageUp: 250,
  PageDown: -250,
};
const EMPTY_NOTES: HighwayFrame["notes"] = [];
const EMPTY_PHRASES: HighwayFrame["phrases"] = [];
const byTime = (a: Input, b: Input) => a.t - b.t;
