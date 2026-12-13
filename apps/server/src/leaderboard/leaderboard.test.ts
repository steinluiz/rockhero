import { expect, test } from "bun:test";
import { chartId, normalizeChart } from "@gh/charts";
import type { Input } from "@gh/engine";
import type { Leaderboard, RunResult } from "@gh/protocol";
import type { RoomSong } from "../rooms/catalog.ts";
import { createLeaderboardApi } from "./api.ts";
import { openBunSql } from "./bun-sql.ts";
import { LeaderboardStore, weekOf } from "./store.ts";

const chart = normalizeChart({
  notes: [
    { t: 1000, lane: 0, len: 0 },
    { t: 1500, lane: 1, len: 0 },
    { t: 2000, lane: 2, len: 0 },
    { t: 2500, lane: 3, len: 0 },
  ],
});
const id = await chartId(chart);
const song: RoomSong = {
  song: {
    id: "song",
    title: "Song",
    artist: "Band",
    videoId: "aaaaaaaaaaa",
    offsetMs: 0,
    custom: false,
  },
  charts: { expert: { chart, chartId: id } },
};

const MONDAY = Date.UTC(2026, 11, 7, 0, 0);
const DAY = 86_400_000;
const tokens = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
];

/** Taps the first `hits` notes on time. */
function taps(hits: number): Input[] {
  return chart.notes.slice(0, hits).flatMap(({ t, lane }) => [
    { t, lane, kind: "down" as const },
    { t: t + 50, lane, kind: "up" as const },
  ]);
}

function setup() {
  let now = MONDAY + 2 * DAY;
  const api = createLeaderboardApi({
    store: new LeaderboardStore(openBunSql(":memory:")),
    loadSong: async (songId) => (songId === "song" ? song : undefined),
    now: () => now,
  });
  async function submit(player: number, hits: number, extra = {}) {
    const response = await api(
      new Request("http://x/api/leaderboard/runs", {
        method: "POST",
        body: JSON.stringify({
          player: tokens[player],
          name: `P${player}`,
          songId: "song",
          difficulty: "expert",
          chartId: id,
          inputs: taps(hits),
          ...extra,
        }),
      }),
    );
    return { status: response?.status, body: await response?.json() };
  }
  async function board(query: string): Promise<Leaderboard> {
    const response = await api(
      new Request(`http://x/api/leaderboard?${query}`),
    );
    return response?.json();
  }
  return {
    submit,
    board,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("weeks start on Monday, UTC", () => {
  expect(weekOf(Date.UTC(2026, 11, 13, 23, 59))).toBe("2026-12-07");
  expect(weekOf(Date.UTC(2026, 11, 14, 0, 0))).toBe("2026-12-14");
  expect(weekOf(Date.UTC(2027, 0, 1))).toBe("2026-12-28");
});

test("the server scores the replay itself and keeps each player's best", async () => {
  const { submit, board, advance } = setup();
  const first = await submit(0, 2);
  expect(first.status).toBe(200);
  const run = first.body as RunResult;
  expect(run.score).toBeGreaterThan(0);
  expect(run.best).toEqual({ week: true, all: true });
  expect(run.rank).toEqual({ week: 1, all: 1 });

  advance(20_000);
  const better = (await submit(1, 4)).body as RunResult;
  expect(better.score).toBeGreaterThan(run.score);
  expect(better.rank).toEqual({ week: 1, all: 1 });

  advance(20_000);
  // A worse run does not replace the best one.
  const worse = (await submit(1, 1)).body as RunResult;
  expect(worse.best).toEqual({ week: false, all: false });
  expect(worse.rank.all).toBe(1);

  const songBoard = await board("period=all&song=song&difficulty=expert");
  expect(songBoard.entries.map((e) => [e.rank, e.name, e.score])).toEqual([
    [1, "P1", better.score],
    [2, "P0", run.score],
  ]);
  expect(songBoard.entries[0]?.accuracy).toBe(1);
  expect(songBoard.entries[0]?.maxCombo).toBe(4);
  expect(songBoard.entries[0]?.player).toBe(better.player);

  const overall = await board("period=all");
  expect(overall.entries.map((e) => [e.name, e.score, e.runs])).toEqual([
    ["P1", better.score, 1],
    ["P0", run.score, 1],
  ]);
});

test("the weekly board starts empty each Monday; all time keeps going", async () => {
  const { submit, board, advance } = setup();
  const old = (await submit(0, 4)).body as RunResult;
  advance(7 * DAY);
  const week = await board("period=week&song=song&difficulty=expert");
  expect(week.week).toBe("2026-12-14");
  expect(week.entries).toEqual([]);
  const fresh = (await submit(1, 2)).body as RunResult;
  expect(fresh.best).toEqual({ week: true, all: true });
  expect(fresh.rank).toEqual({ week: 1, all: 2 });
  const all = await board("period=all&song=song&difficulty=expert");
  expect(all.entries.map((e) => e.score)).toEqual([old.score, fresh.score]);
});

test("rejects forged, stale and unknown runs", async () => {
  const { submit, advance } = setup();
  // Claimed scores are not part of a run.
  expect((await submit(0, 4, { score: 999_999 })).status).toBe(400);
  expect((await submit(0, 4, { chartId: "0".repeat(64) })).status).toBe(409);
  expect((await submit(0, 4, { songId: "custom" })).status).toBe(404);
  expect((await submit(0, 4, { difficulty: "easy" })).status).toBe(404);
  expect((await submit(0, 0)).status).toBe(422);
  expect((await submit(0, 0, { inputs: [...taps(4)].reverse() })).status).toBe(
    400,
  );
  expect((await submit(0, 4, { name: " " })).status).toBe(400);
  expect((await submit(0, 4)).status).toBe(200);
  // One run per player every few seconds.
  expect((await submit(0, 4)).status).toBe(429);
  advance(10_000);
  expect((await submit(0, 4)).status).toBe(200);
});
