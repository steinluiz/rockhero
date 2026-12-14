// /api/leaderboard: GET reads a song's board, POST /api/leaderboard/runs submits a run.
// The server never trusts a client's score: it replays the run's inputs
// through the engine against its own copy of the chart.
import { Engine } from "@gh/engine";
import {
  difficultySchema,
  leaderboardPeriodSchema,
  MAX_RUN_BYTES,
  type MatchRun,
  matchRunSchema,
  type RunResult,
  runSubmissionSchema,
} from "@gh/protocol";
import type { Room } from "../rooms/actor.ts";
import type { RoomSong } from "../rooms/catalog.ts";
import { type LeaderboardStore, playerId, publicTag } from "./store.ts";

export interface LeaderboardApi {
  readonly store: LeaderboardStore;
  /** Catalog songs only: custom charts never reach a leaderboard. */
  readonly loadSong: (id: string) => Promise<RoomSong | undefined>;
  readonly now?: () => number;
  /** One run per player in this window; a song lasts longer than this. */
  readonly submitIntervalMs?: number;
}

const SUBMIT_INTERVAL_MS = 10_000;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
const fail = (status: number, error: string) => json({ error }, status);

export function createLeaderboardApi({
  store,
  loadSong,
  now = Date.now,
  submitIntervalMs = SUBMIT_INTERVAL_MS,
}: LeaderboardApi) {
  const lastSubmit = new Map<string, number>();

  async function submit(request: Request): Promise<Response> {
    const length = Number(request.headers.get("content-length") ?? 0);
    if (length > MAX_RUN_BYTES) return fail(413, "run too big");
    const text = await request.text();
    if (text.length > MAX_RUN_BYTES) return fail(413, "run too big");
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return fail(400, "invalid json");
    }
    const parsed = runSubmissionSchema.safeParse(body);
    if (!parsed.success) return fail(400, "invalid run");
    const run = parsed.data;
    const id = await playerId(run.player);
    const at = now();
    const last = lastSubmit.get(id);
    if (last !== undefined && at - last < submitIntervalMs)
      return fail(429, "too many runs");
    const song = await loadSong(run.songId).catch(() => undefined);
    const prepared = song?.charts[run.difficulty];
    if (!song || song.song.custom || !prepared)
      return fail(404, "unknown song");
    if (prepared.chartId !== run.chartId) return fail(409, "chart changed");
    let previous = -Infinity;
    for (const input of run.inputs) {
      if (input.t < previous) return fail(400, "inputs out of order");
      previous = input.t;
    }
    const engine = new Engine(prepared.chart, { difficulty: run.difficulty });
    engine.processUpTo(engine.endTime, run.inputs);
    const stats = engine.stats;
    if (stats.score <= 0 || stats.hits === 0) return fail(422, "no score");
    lastSubmit.set(id, at);
    for (const [key, time] of lastSubmit)
      if (at - time >= submitIntervalMs) lastSubmit.delete(key);
    const saved = store.submit({
      player: id,
      name: run.name,
      songId: run.songId,
      difficulty: run.difficulty,
      score: stats.score,
      accuracy: stats.accuracy,
      maxCombo: stats.maxCombo,
      at,
    });
    return json({
      score: stats.score,
      player: publicTag(id),
      ...saved,
    } satisfies RunResult);
  }

  function read(url: URL): Response {
    const period = leaderboardPeriodSchema.safeParse(
      url.searchParams.get("period") ?? "week",
    );
    if (!period.success) return fail(400, "invalid period");
    const songId = url.searchParams.get("song");
    if (!songId) return fail(400, "missing song");
    const difficulty = difficultySchema.safeParse(
      url.searchParams.get("difficulty"),
    );
    if (!difficulty.success) return fail(400, "invalid difficulty");
    return json(
      store.board({
        period: period.data,
        now: now(),
        song: { id: songId, difficulty: difficulty.data },
      }),
    );
  }

  /** Answers a leaderboard request, or returns null for any other path. */
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    if (url.pathname === "/api/leaderboard") {
      if (request.method !== "GET") return fail(405, "method not allowed");
      return read(url);
    }
    if (url.pathname === "/api/leaderboard/runs") {
      if (request.method !== "POST") return fail(405, "method not allowed");
      return submit(request);
    }
    return null;
  };
}

/**
 * The runs of a finished match that count on the leaderboard: catalog songs
 * only, players who sent a leaderboard token, played to the end and scored.
 */
export function matchRuns(
  room: Room,
  playerOf: (id: string) => string | undefined,
): MatchRun[] {
  const { song, difficulty } = room;
  // A room falls back to another chart when the song lacks its difficulty;
  // that score belongs on no board.
  if (!song || song.song.custom || !song.charts[difficulty]) return [];
  return room.players.flatMap(({ id, name, stats, quit }) => {
    if (quit || !stats || stats.hits === 0) return [];
    const run = matchRunSchema.safeParse({
      player: playerOf(id),
      name: name.trim().slice(0, 20),
      songId: song.song.id,
      difficulty,
      score: stats.score,
      accuracy: stats.accuracy,
      maxCombo: stats.maxCombo,
    });
    return run.success ? [run.data] : [];
  });
}

/** Saves runs the server scored itself, such as a match's. */
export async function recordRuns(
  store: LeaderboardStore,
  runs: readonly MatchRun[],
  at: number,
): Promise<void> {
  for (const { player, ...run } of runs)
    store.submit({ ...run, player: await playerId(player), at });
}
