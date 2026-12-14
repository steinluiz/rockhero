// HTTP shapes of the leaderboard. A run is a replay: the server plays its
// inputs back through the engine and keeps the score it computes itself.
import { z } from "zod";
import { chartIdSchema, difficultySchema, inputSchema } from "./chart.ts";

/** Inputs in one run; a long expert song with sustains stays well under it. */
export const MAX_RUN_INPUTS = 40_000;
export const MAX_RUN_BYTES = 2 * 1024 * 1024;
export const LEADERBOARD_SIZE = 50;

export const leaderboardPeriodSchema = z.enum(["week", "all"]);
export type LeaderboardPeriod = z.infer<typeof leaderboardPeriodSchema>;

/** A secret each browser keeps; the server only stores its hash. */
export const playerTokenSchema = z.string().regex(/^[0-9a-f-]{36}$/);
export const playerNameSchema = z.string().trim().min(1).max(20);

export const runSubmissionSchema = z.strictObject({
  player: playerTokenSchema,
  name: playerNameSchema,
  songId: z.string().min(1).max(128),
  difficulty: difficultySchema,
  chartId: chartIdSchema,
  inputs: z.array(inputSchema).max(MAX_RUN_INPUTS),
});
export type RunSubmission = z.infer<typeof runSubmissionSchema>;

/**
 * A multiplayer run, scored by the server during the match. It travels only
 * between the server's own parts, never from a client.
 */
export const matchRunSchema = z.strictObject({
  player: playerTokenSchema,
  name: playerNameSchema,
  songId: z.string().min(1).max(128),
  difficulty: difficultySchema,
  score: z.int().positive(),
  accuracy: z.number().min(0).max(1),
  maxCombo: z.int().nonnegative(),
});
export type MatchRun = z.infer<typeof matchRunSchema>;
export const matchRunsSchema = z.array(matchRunSchema).max(64);

export interface LeaderboardEntry {
  readonly rank: number;
  /** A short public tag of the player, to find yourself in the list. */
  readonly player: string;
  readonly name: string;
  readonly score: number;
  /** Accuracy and max combo of the best run. */
  readonly accuracy: number;
  readonly maxCombo: number;
}

export interface Leaderboard {
  readonly period: LeaderboardPeriod;
  /** First day of the week (Monday, UTC), as YYYY-MM-DD. */
  readonly week: string;
  readonly entries: readonly LeaderboardEntry[];
}

export interface RunResult {
  readonly score: number;
  readonly player: string;
  /** Whether this run beat the player's earlier best. */
  readonly best: { readonly week: boolean; readonly all: boolean };
  /** Positions of the player's best on this song and difficulty. */
  readonly rank: { readonly week: number; readonly all: number };
}
