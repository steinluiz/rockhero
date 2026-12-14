import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Sql } from "./store.ts";

/** Opens a SQLite file (or ":memory:") for the leaderboard store. */
export function openBunSql(path: string): Sql {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  return {
    run: (query, ...params) => {
      db.query(query).run(...params);
    },
    all<T>(query: string, ...params: (string | number | null)[]) {
      return db.query(query).all(...params) as T[];
    },
  };
}
