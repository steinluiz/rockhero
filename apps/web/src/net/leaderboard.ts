import { chartId } from "@gh/charts";
import type { Chart, Difficulty, Input } from "@gh/engine";
import type {
  Leaderboard,
  LeaderboardPeriod,
  RunResult,
  RunSubmission,
} from "@gh/protocol";

export class LeaderboardError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      error?: string;
    } | null;
    throw new LeaderboardError(
      response.status,
      body?.error ?? response.statusText,
    );
  }
  return response.json() as Promise<T>;
}

export async function submitRun(run: {
  player: string;
  name: string;
  songId: string;
  difficulty: Difficulty;
  chart: Chart;
  inputs: readonly Input[];
}): Promise<RunResult> {
  const body: RunSubmission = {
    player: run.player,
    name: run.name,
    songId: run.songId,
    difficulty: run.difficulty,
    chartId: await chartId(run.chart),
    inputs: [...run.inputs],
  };
  return request("/api/leaderboard/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function fetchLeaderboard(
  period: LeaderboardPeriod,
  song?: { id: string; difficulty: Difficulty },
): Promise<Leaderboard> {
  const query = new URLSearchParams({ period });
  if (song) {
    query.set("song", song.id);
    query.set("difficulty", song.difficulty);
  }
  return request(`/api/leaderboard?${query}`);
}

/** The public tag the server shows for this browser's player. */
export async function playerTag(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`rock-hero-player:${token}`),
  );
  return [...new Uint8Array(digest)]
    .slice(0, 6)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
