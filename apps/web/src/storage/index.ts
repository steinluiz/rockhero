import { normalizeChart, normalizeLegacyNotes } from "@gh/charts";
import type { Chart, Difficulty, ReplayOffsets } from "@gh/engine";
import { SONGS } from "../../../song-catalog.ts";
import { DEFAULT_LOCALE, type Locale } from "../i18n/index.ts";
import {
  DEFAULT_BINDINGS,
  type KeyBindings,
  normalizeBindings,
} from "../input/bindings.ts";

export type StoragePort = Pick<Storage, "getItem" | "setItem">;

export interface Settings {
  songId: string;
  difficulty: Difficulty;
  source: "official" | "imported" | "recorded";
  offsets: Record<string, number>;
  customUrl: string;
  mpName: string;
  /** This browser's secret leaderboard id; the server keeps only its hash. */
  playerToken: string;
  volume: number;
  muted: boolean;
  audioLatencyMs: number;
  inputLatencyMs: number;
  visualOffsetMs: number;
  calibrated: boolean;
  /** How hard the neck punches on a hit. */
  hitShake: HitShake;
  /** Interface language. */
  language: Locale;
  /** Rebindable keys (KeyboardEvent.code per action). */
  keys: KeyBindings;
}

export const HIT_SHAKES = ["off", "weak", "medium", "strong"] as const;
export type HitShake = (typeof HIT_SHAKES)[number];
/** Punch multiplier for each level; "medium" is the original strength. */
export const HIT_SHAKE_SCALE: Record<HitShake, number> = {
  off: 0,
  weak: 0.5,
  medium: 1,
  strong: 2,
};

export const DEFAULT_SETTINGS: Readonly<Settings> = {
  songId: SONGS[0]?.id ?? "",
  difficulty: "medium",
  source: "official",
  offsets: {},
  customUrl: "",
  mpName: "",
  playerToken: "",
  volume: 40,
  muted: false,
  audioLatencyMs: 0,
  inputLatencyMs: 0,
  visualOffsetMs: 0,
  calibrated: false,
  hitShake: "medium",
  language: DEFAULT_LOCALE,
  keys: DEFAULT_BINDINGS,
};

export function browserStorage(
  kind: "localStorage" | "sessionStorage",
): StoragePort | undefined {
  try {
    return globalThis[kind];
  } catch {
    return undefined;
  }
}

export function offsetsFor(
  settings: Settings,
  song: { id: string; offsetMs: number },
  adjustable: boolean,
): ReplayOffsets {
  return {
    chart: adjustable
      ? (settings.offsets[song.id] ?? song.offsetMs)
      : song.offsetMs,
    audio: settings.audioLatencyMs,
    input: settings.inputLatencyMs,
    visual: settings.visualOffsetMs,
  };
}

export function isOffsetAdjustable(songId: string, search: string): boolean {
  return songId === "custom" || new URLSearchParams(search).has("dev");
}

const VERSION = 1;
const PREFIX = `gh:v${VERSION}:`;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const PLAYER_TOKEN = /^[0-9a-f-]{36}$/;

export class GameStorage {
  private readonly storage: StoragePort | undefined;
  private readonly inMemory = new Map<string, string>();

  constructor(
    storage: StoragePort | undefined = browserStorage("localStorage"),
  ) {
    this.storage = storage;
  }

  loadSettings(): Settings {
    const current = this.readVersioned("settings");
    const legacy = current === undefined ? this.read("settings") : undefined;
    const data = current ?? legacy;
    const settings = {
      ...DEFAULT_SETTINGS,
      offsets: {},
      ...(isRecord(data) ? data : {}),
    };
    settings.keys = normalizeBindings(settings.keys);
    const fresh = !PLAYER_TOKEN.test(String(settings.playerToken));
    if (fresh) settings.playerToken = crypto.randomUUID();
    if (fresh || (current === undefined && isRecord(legacy)))
      this.saveSettings(settings);
    return settings;
  }

  saveSettings(settings: Settings): void {
    this.write("settings", settings);
  }

  loadRecorded(videoId: string, difficulty: Difficulty): Chart | null {
    const key = `chart:${videoId}:${difficulty}`;
    const current = this.readVersioned(key);
    if (isRecord(current) && Array.isArray(current.notes)) {
      try {
        return normalizeChart(current as unknown as Chart);
      } catch {
        // A corrupt saved chart can still fall back to the original recording.
      }
    }
    const legacy = this.read(key);
    if (!Array.isArray(legacy)) return null;
    const chart = normalizeChart({ notes: normalizeLegacyNotes(legacy) });
    this.saveRecorded(videoId, difficulty, chart);
    return chart;
  }

  saveRecorded(videoId: string, difficulty: Difficulty, chart: Chart): void {
    this.write(`chart:${videoId}:${difficulty}`, chart);
  }

  private read(key: string): unknown {
    try {
      const value = this.inMemory.get(key) ?? this.storage?.getItem(key);
      return value == null ? undefined : JSON.parse(value);
    } catch {
      return undefined;
    }
  }

  private readVersioned(key: string): unknown {
    const data = this.read(PREFIX + key);
    return isRecord(data) && data.version === VERSION ? data.value : undefined;
  }

  private write(key: string, value: unknown): void {
    const namespaced = PREFIX + key;
    const text = JSON.stringify({ version: VERSION, value });
    try {
      if (this.storage) {
        this.storage.setItem(namespaced, text);
        this.inMemory.delete(namespaced);
        return;
      }
    } catch {
      // Continue with the same settings for the lifetime of this instance.
    }
    this.inMemory.set(namespaced, text);
  }
}
