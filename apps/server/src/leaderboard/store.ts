// Best scores per player, song and difficulty, all time and per week. The SQL
// runs on Bun's SQLite locally and on a Durable Object's SQLite in Workers.
import {
  LEADERBOARD_SIZE,
  type Leaderboard,
  type LeaderboardEntry,
  type LeaderboardPeriod,
} from "@gh/protocol";

type Value = string | number | null;
export interface Sql {
  run(query: string, ...params: Value[]): void;
  all<T>(query: string, ...params: Value[]): T[];
}

/** Weeks start on Monday, 00:00 UTC. */
export function weekOf(ms: number): string {
  const day = new Date(ms);
  day.setUTCHours(0, 0, 0, 0);
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

/** Weekly rows older than this many weeks are dropped. */
const KEEP_WEEKS = 8;

export interface Run {
  readonly player: string;
  readonly name: string;
  readonly songId: string;
  readonly difficulty: string;
  readonly score: number;
  readonly accuracy: number;
  readonly maxCombo: number;
  readonly at: number;
}

export interface Board {
  readonly period: LeaderboardPeriod;
  readonly now: number;
  /** A song board; without it, each player's bests summed over every song. */
  readonly song?: { readonly id: string; readonly difficulty: string };
}

interface Row {
  player: string;
  name: string;
  score: number;
  accuracy: number | null;
  max_combo: number | null;
  runs: number | null;
}

export class LeaderboardStore {
  readonly #sql: Sql;

  constructor(sql: Sql) {
    this.#sql = sql;
    for (const statement of [
      `CREATE TABLE IF NOT EXISTS players (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, updated INTEGER NOT NULL)`,
      // week is '' for the all-time best.
      `CREATE TABLE IF NOT EXISTS bests (
        week TEXT NOT NULL, player TEXT NOT NULL, song TEXT NOT NULL,
        difficulty TEXT NOT NULL, score INTEGER NOT NULL,
        accuracy REAL NOT NULL, max_combo INTEGER NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (week, song, difficulty, player))`,
      `CREATE INDEX IF NOT EXISTS bests_board
        ON bests (week, song, difficulty, score DESC, at)`,
      `CREATE INDEX IF NOT EXISTS bests_player ON bests (week, player)`,
    ])
      sql.run(statement);
  }

  /** Saves a run where it beats the player's best, and returns where it stands. */
  submit(run: Run) {
    const week = weekOf(run.at);
    this.#sql.run(
      `INSERT INTO players (id, name, updated) VALUES (?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, updated = excluded.updated`,
      run.player,
      run.name,
      run.at,
    );
    const best = { week: this.#keep(week, run), all: this.#keep("", run) };
    const cutoff = weekOf(run.at - KEEP_WEEKS * 7 * 86_400_000);
    this.#sql.run(`DELETE FROM bests WHERE week <> '' AND week < ?`, cutoff);
    return {
      best,
      rank: {
        week: this.#rank(week, run),
        all: this.#rank("", run),
      },
    };
  }

  board({ period, now, song }: Board): Leaderboard {
    const week = weekOf(now);
    const key = period === "week" ? week : "";
    const rows = song
      ? this.#sql.all<Row>(
          `SELECT b.player, p.name, b.score, b.accuracy, b.max_combo, NULL AS runs
           FROM bests b JOIN players p ON p.id = b.player
           WHERE b.week = ? AND b.song = ? AND b.difficulty = ?
           ORDER BY b.score DESC, b.at ASC LIMIT ?`,
          key,
          song.id,
          song.difficulty,
          LEADERBOARD_SIZE,
        )
      : this.#sql.all<Row>(
          `SELECT b.player, p.name, SUM(b.score) AS score, NULL AS accuracy,
             NULL AS max_combo, COUNT(*) AS runs
           FROM bests b JOIN players p ON p.id = b.player
           WHERE b.week = ?
           GROUP BY b.player
           ORDER BY score DESC, MIN(b.at) ASC LIMIT ?`,
          key,
          LEADERBOARD_SIZE,
        );
    return {
      period,
      week,
      entries: rows.map(
        (row, index): LeaderboardEntry => ({
          rank: index + 1,
          player: publicTag(row.player),
          name: row.name,
          score: row.score,
          ...(row.accuracy === null ? {} : { accuracy: row.accuracy }),
          ...(row.max_combo === null ? {} : { maxCombo: row.max_combo }),
          ...(row.runs === null ? {} : { runs: row.runs }),
        }),
      ),
    };
  }

  #keep(week: string, run: Run): boolean {
    const [previous] = this.#sql.all<{ score: number }>(
      `SELECT score FROM bests
       WHERE week = ? AND song = ? AND difficulty = ? AND player = ?`,
      week,
      run.songId,
      run.difficulty,
      run.player,
    );
    if (previous && previous.score >= run.score) return false;
    this.#sql.run(
      `INSERT OR REPLACE INTO bests
         (week, player, song, difficulty, score, accuracy, max_combo, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      week,
      run.player,
      run.songId,
      run.difficulty,
      run.score,
      run.accuracy,
      run.maxCombo,
      run.at,
    );
    return true;
  }

  /** 1 + how many players hold a better best; ties go to whoever got there first. */
  #rank(week: string, run: Run): number {
    const [row] = this.#sql.all<{ ahead: number }>(
      `SELECT COUNT(*) AS ahead FROM bests o
       JOIN bests me ON me.week = o.week AND me.song = o.song
         AND me.difficulty = o.difficulty AND me.player = ?
       WHERE o.week = ? AND o.song = ? AND o.difficulty = ? AND o.player <> me.player
         AND (o.score > me.score OR (o.score = me.score AND o.at < me.at))`,
      run.player,
      week,
      run.songId,
      run.difficulty,
    );
    return (row?.ahead ?? 0) + 1;
  }
}

/** The player id is a SHA-256 hex; a prefix is enough to tell players apart. */
export function publicTag(player: string): string {
  return player.slice(0, 12);
}

export async function playerId(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`rock-hero-player:${token}`),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
