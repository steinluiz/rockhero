import {
  DIFFICULTIES,
  type ParsedCharts,
  parseChartFile,
  parseJsonChart,
  parseMidiFile,
} from "@gh/charts";
import type { Chart, Difficulty } from "@gh/engine";
import { useEffect, useState, useSyncExternalStore } from "react";
import { nearestDifficulty } from "../../../chart-selection.ts";
import { type CatalogSong, SONGS } from "../../../song-catalog.ts";
import { parseVideoId } from "../audio/index.ts";
import { errorText, setLocale, ui } from "../i18n/index.ts";
import { GameStorage, type Settings } from "../storage/index.ts";

const storage = new GameStorage();
let settings = storage.loadSettings();
// Every visit opens on a random catalog song, never the custom one, and not
// the one from last time when there is a choice.
{
  const choices = SONGS.filter(
    (s) => s.id !== settings.songId || SONGS.length === 1,
  );
  settings.songId =
    choices[Math.floor(Math.random() * choices.length)]?.id ?? "";
  storage.saveSettings(settings);
  setLocale(settings.language);
}
const listeners = new Set<() => void>();
export const getSettings = () => settings;
export function updateSettings(patch: Partial<Settings>) {
  settings = { ...settings, ...patch };
  storage.saveSettings(settings);
  if (patch.language) setLocale(settings.language);
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const useSettings = () => useSyncExternalStore(subscribe, getSettings);
export const changeOffset = (id: string, value: number) =>
  updateSettings({ offsets: { ...settings.offsets, [id]: value } });
export const diffLabel = (id: Difficulty) => ui.difficulties[id] ?? id;

export interface MenuSong extends Omit<Partial<CatalogSong>, "videoId"> {
  id: string;
  title: string;
  artist: string;
  videoId: string | null;
  offsetMs: number;
}
export function selectedSong(s: Settings): MenuSong {
  return (
    SONGS.find((song) => song.id === s.songId) ?? {
      id: "custom",
      title: ui.custom,
      artist: ui.customArtist,
      videoId: parseVideoId(s.customUrl),
      offsetMs: 0,
    }
  );
}

const catalog = new Map<string, Promise<ParsedCharts>>();
export function loadOfficial(song: MenuSong) {
  let pending = catalog.get(song.id);
  if (!pending && song.chart) {
    const path = song.chart;
    pending = fetch(path)
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return path.endsWith(".mid")
          ? parseMidiFile(await response.arrayBuffer())
          : parseChartFile(await response.text());
      })
      .catch((error) => {
        catalog.delete(song.id);
        throw error;
      });
    catalog.set(song.id, pending);
  }
  return pending;
}
export const readChart = async (file: File) => {
  if (/\.midi?$/i.test(file.name))
    return parseMidiFile(await file.arrayBuffer());
  const text = await file.text();
  return /\.json$/i.test(file.name)
    ? parseJsonChart(text)
    : parseChartFile(text);
};

const LEVELS = DIFFICULTIES.map(({ id }) => id);

export function useLibrary(s: Settings) {
  const song = selectedSong(s);
  const [official, setOfficial] = useState<{
    id: string;
    data?: ParsedCharts;
    error?: string;
  } | null>(null);
  const [imports, setImports] = useState<Record<string, ParsedCharts>>({});
  const [recordings, setRecordings] = useState<Record<string, Chart>>({});
  useEffect(() => {
    let current = true;
    const selected = SONGS.find((item) => item.id === s.songId);
    if (!selected) return;
    loadOfficial(selected)?.then(
      (data) => {
        if (current) setOfficial({ id: selected.id, data });
      },
      (error) => {
        if (current) setOfficial({ id: selected.id, error: errorText(error) });
      },
    );
    return () => {
      current = false;
    };
  }, [s.songId]);
  const loaded = official?.id === song.id ? official : null;
  // Some catalog songs only chart a few levels. They play the closest one;
  // the saved preference stays for the songs that have it.
  const parsed = song.id === "custom" ? undefined : loaded?.data?.charts;
  const available = parsed
    ? LEVELS.filter((level) => parsed[level]?.notes.length)
    : null;
  const difficulty =
    available?.length && !available.includes(s.difficulty)
      ? nearestDifficulty(available, s.difficulty)
      : s.difficulty;
  function recording(videoId: string, diff: Difficulty) {
    return (
      recordings[`${videoId}:${diff}`] ?? storage.loadRecorded(videoId, diff)
    );
  }
  const recorded = song.videoId ? recording(song.videoId, difficulty) : null;
  const charts = {
    official: loaded?.data?.charts[difficulty],
    imported: imports[song.id]?.charts[difficulty],
    recorded,
  };
  // Catalog songs always play their official chart; only the custom song
  // offers recorded and imported ones.
  const source =
    song.id !== "custom"
      ? "official"
      : charts[s.source]
        ? s.source
        : ((["imported", "recorded"] as const).find((id) => charts[id]) ??
          s.source);
  return {
    song,
    /** The level this song plays: the saved one, or its closest. */
    difficulty,
    /** The levels this catalog song charts; null until it loads, and for custom. */
    available,
    charts,
    source,
    chart: charts[source],
    loaded,
    addImport: (id: string, data: ParsedCharts) =>
      setImports((prev) => ({ ...prev, [id]: data })),
    saveRecorded: (video: string, diff: Difficulty, notes: Chart["notes"]) => {
      const chart: Chart = {
        notes,
        beats: [],
        starPhrases: [],
        tempoMap: [],
        sections: [],
      };
      storage.saveRecorded(video, diff, chart);
      setRecordings((prev) => ({ ...prev, [`${video}:${diff}`]: chart }));
    },
    customUpload() {
      const videoId = parseVideoId(s.customUrl);
      if (!videoId) return null;
      const charts: ParsedCharts["charts"] = {};
      for (const { id } of DIFFICULTIES) {
        const chart = imports.custom?.charts[id] ?? recording(videoId, id);
        if (chart?.notes.length) charts[id] = chart;
      }
      return Object.keys(charts).length
        ? {
            title: ui.custom,
            artist: ui.youtubeArtist,
            videoId,
            offsetMs: s.offsets.custom ?? 0,
            charts,
          }
        : null;
    },
  };
}

export type Library = ReturnType<typeof useLibrary>;
