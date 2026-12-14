import type { Chart, Difficulty, Input } from "@gh/engine";
import { z } from "zod";

export const MAX_MESSAGE_BYTES = 5 * 1024 * 1024;
export const MAX_CUSTOM_CHART_NOTES = 50_000;
export const MAX_SONG_TIME_MS = 24 * 60 * 60 * 1000;

export const difficultySchema = z.enum([
  "easy",
  "medium",
  "hard",
  "expert",
]) satisfies z.ZodType<Difficulty>;
export const laneSchema = z.literal([0, 1, 2, 3, 4]);
export const songTimeSchema = z
  .number()
  .min(-MAX_SONG_TIME_MS)
  .max(MAX_SONG_TIME_MS);
export const chartIdSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const inputSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal(["down", "up"]),
    t: songTimeSchema,
    lane: laneSchema,
  }),
  z.strictObject({ kind: z.literal("power"), t: songTimeSchema }),
]) satisfies z.ZodType<Input>;

const noteSchema = z
  .strictObject({
    t: songTimeSchema,
    lane: laneSchema,
    len: z.number().min(0).max(MAX_SONG_TIME_MS),
  })
  .refine(
    ({ t, len }) => t + len <= MAX_SONG_TIME_MS,
    "Note ends outside the chart bounds",
  );
const beatSchema = z.strictObject({ t: songTimeSchema, bar: z.boolean() });
const starPhraseSchema = z
  .strictObject({ t0: songTimeSchema, t1: songTimeSchema })
  .refine(({ t0, t1 }) => t0 <= t1, "Star phrase ends before it starts");
const tempoSchema = z.strictObject({
  t: songTimeSchema,
  bpm: z.number().positive(),
});
const sectionSchema = z.strictObject({
  t: songTimeSchema,
  name: z.string().min(1).max(120),
});

function ordered<T>(
  items: readonly T[],
  compare: (a: T, b: T) => number,
): boolean {
  let previous: T | undefined;
  for (const item of items) {
    if (previous !== undefined && compare(previous, item) > 0) return false;
    previous = item;
  }
  return true;
}

const byTime = (a: { t: number }, b: { t: number }) => a.t - b.t;

export const chartSchema = z
  .strictObject({
    notes: z.array(noteSchema).min(1).max(MAX_CUSTOM_CHART_NOTES).readonly(),
    beats: z.array(beatSchema).max(50_000).readonly(),
    starPhrases: z.array(starPhraseSchema).max(10_000).readonly(),
    tempoMap: z.array(tempoSchema).max(10_000).readonly(),
    sections: z.array(sectionSchema).max(1000).readonly(),
  })
  .refine(
    ({ notes, beats, starPhrases, tempoMap, sections }) =>
      ordered(notes, (a, b) => byTime(a, b) || a.lane - b.lane) &&
      ordered(beats, byTime) &&
      ordered(starPhrases, (a, b) => a.t1 - b.t0) &&
      ordered(tempoMap, byTime) &&
      ordered(sections, byTime),
    "Chart events must be in time order and star phrases must not overlap",
  ) satisfies z.ZodType<Chart>;

export const chartSetSchema = z
  .partialRecord(difficultySchema, chartSchema)
  .refine(
    (charts) => Object.keys(charts).length > 0,
    "At least one difficulty is required",
  );

export type WireChart = z.infer<typeof chartSchema>;
export type WireChartSet = z.infer<typeof chartSetSchema>;
