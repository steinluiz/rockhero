import { DIFFICULTIES } from "@gh/charts";
import type { Difficulty } from "@gh/engine";

/** The legacy match falls back to the last available difficulty. */
export function selectDifficulty<T>(
  charts: Readonly<Partial<Record<Difficulty, T>>>,
  difficulty: Difficulty,
): T | undefined {
  if (charts[difficulty] !== undefined) return charts[difficulty];
  for (const { id } of [...DIFFICULTIES].reverse()) {
    if (charts[id] !== undefined) return charts[id];
  }
}

const LEVELS = DIFFICULTIES.map(({ id }) => id);

/** The closest level a song charts to the one asked for; ties go easier. */
export function nearestDifficulty(
  available: readonly Difficulty[],
  wanted: Difficulty,
): Difficulty {
  const at = LEVELS.indexOf(wanted);
  const distance = (level: Difficulty) => Math.abs(LEVELS.indexOf(level) - at);
  return (
    [...available].sort(
      (a, b) =>
        distance(a) - distance(b) || LEVELS.indexOf(a) - LEVELS.indexOf(b),
    )[0] ?? wanted
  );
}
