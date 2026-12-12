import type { Input, Stats } from "@gh/engine";
import { z } from "zod";
import {
  chartIdSchema,
  chartSchema,
  chartSetSchema,
  difficultySchema,
  laneSchema,
  MAX_MESSAGE_BYTES,
  songTimeSchema,
} from "./chart.ts";

export {
  chartIdSchema,
  chartSchema,
  chartSetSchema,
  difficultySchema,
  laneSchema,
  MAX_CUSTOM_CHART_NOTES,
  MAX_MESSAGE_BYTES,
  MAX_SONG_TIME_MS,
  songTimeSchema,
  type WireChart,
  type WireChartSet,
} from "./chart.ts";

export const PROTOCOL_VERSION = 2;
export const INCOMPATIBLE_VERSION_CLOSE_CODE = 4002;
export const MAX_PLAYERS = 8;
export const MAX_INPUT_BATCH_EVENTS = 128;
export const MAX_REPLAY_EVENTS = 131_072;
export const MAX_RESUME_CHUNK_EVENTS = 2048;
export const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ";

const protocolVersion = z.literal(PROTOCOL_VERSION);
const engineVersion = z.string().min(1).max(64);
const boundedId = z.string().min(1).max(64);
const token = z.string().min(1).max(256);
const name = z.string().trim().min(1).max(20);
const videoId = z.string().regex(/^[\w-]{11}$/);
const roomCode = z.string().regex(/^[A-HJ-NP-Z]{4}$/);
const offsetMs = z.number().min(-30_000).max(30_000);
const serverTime = z.number().nonnegative();
const count = z.int().nonnegative();
const accuracy = z.number().min(0).max(1);
const sequence = z.int().nonnegative();

export const inputSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal(["down", "up"]),
    t: songTimeSchema,
    lane: laneSchema,
  }),
  z.strictObject({ kind: z.literal("power"), t: songTimeSchema }),
]) satisfies z.ZodType<Input>;

function orderedInputs(inputs: Input[]): boolean {
  let previous = -Infinity;
  for (const { t } of inputs) {
    if (t < previous) return false;
    previous = t;
  }
  return true;
}

export const statsSchema = z.strictObject({
  score: count,
  combo: count,
  maxCombo: count,
  hits: count,
  misses: count,
  accuracy,
  total: count,
  multiplier: z.number().refine((value) => [1, 2, 3, 4, 6, 8].includes(value)),
  power: z.number().min(0).max(1),
  powerActive: z.boolean(),
  powerActivations: count,
  phrasesCompleted: count,
  phrasesFailed: count,
}) satisfies z.ZodType<Stats>;

export const songSchema = z.strictObject({
  id: boundedId,
  title: z.string().min(1).max(80),
  artist: z.string().max(80),
  cover: z.string().max(200).optional(),
  videoId,
  offsetMs,
  custom: z.boolean(),
});

export const customChartUploadSchema = z.strictObject({
  title: z.string().min(1).max(80),
  artist: z.string().max(80),
  videoId,
  offsetMs,
  charts: chartSetSchema,
});

export const playerSchema = z.strictObject({
  id: boundedId,
  name,
  presence: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("connected") }),
    z.strictObject({ kind: z.literal("disconnected"), since: serverTime }),
  ]),
  ready: z.boolean(),
  loaded: z.boolean(),
  finished: z.boolean(),
});

export const roomStateSchema = z.strictObject({
  code: roomCode,
  hostId: boundedId,
  state: z.enum(["lobby", "loading", "playing", "results"]),
  difficulty: difficultySchema,
  song: songSchema.nullable(),
  players: z.array(playerSchema).min(1).max(MAX_PLAYERS),
});

export const matchRulesSchema = z.strictObject({
  difficulty: difficultySchema,
});
const matchFields = {
  song: songSchema,
  chartId: chartIdSchema,
  rules: matchRulesSchema,
  engineVersion,
  chart: chartSchema.optional(),
};
export const matchSchema = z
  .strictObject(matchFields)
  .refine(
    ({ song, chart }) => song.custom === (chart !== undefined),
    "A custom song must include its chart",
  );

function message<const Type extends string, const Shape extends z.ZodRawShape>(
  type: Type,
  shape: Shape,
) {
  return z.strictObject({ ...shape, type: z.literal(type), protocolVersion });
}

const helloFields = { name, engineVersion, token: token.optional() };
/** Read handshake versions so callers can send a reload error for an incompatible peer. */
export const helloHandshakeSchema = z.strictObject({
  ...helloFields,
  type: z.literal("hello"),
  protocolVersion: z.int().positive(),
});

export const helloSchema = message("hello", helloFields);
export const welcomeSchema = message("welcome", {
  id: boundedId,
  token,
  engineVersion,
});
export const createSchema = message("create", {});
export const joinSchema = message("join", { code: roomCode });
export const leaveSchema = message("leave", {});
export const kickSchema = message("kick", { id: boundedId });
export const setSongSchema = z.union([
  message("setSong", { catalogId: boundedId }),
  message("setSong", { chart: customChartUploadSchema }),
]);
export const setDifficultySchema = message("setDifficulty", {
  diff: difficultySchema,
});
export const readySchema = message("ready", { ready: z.boolean() });
export const startSchema = message("start", {});
export const loadSchema = message("load", matchFields).refine(
  ({ song, chart }) => song.custom === (chart !== undefined),
  "A custom song must include its chart",
);
export const loadedSchema = message("loaded", {});
export const goSchema = message("go", { startAt: serverTime });
export const pingSchema = message("ping", { t: serverTime });
export const pongSchema = message("pong", {
  t: serverTime,
  receivedAt: serverTime,
  server: serverTime,
}).refine(
  ({ receivedAt, server }) => receivedAt <= server,
  "Pong precedes its receipt",
);
export const inputsSchema = message("inputs", {
  seq: sequence,
  events: z
    .array(inputSchema)
    .min(1)
    .max(MAX_INPUT_BATCH_EVENTS)
    .refine(orderedInputs, "Inputs must be in time order"),
});
export const ackSchema = message("ack", { seq: sequence });
export const inputsRejectedSchema = message("inputsRejected", {
  seq: sequence,
  expectedSeq: sequence,
  retryAfterMs: z.number().nonnegative().nullable(),
  message: z.string().min(1).max(500),
});
export const playerScoreSchema = z.strictObject({
  id: boundedId,
  name,
  score: count,
  combo: count,
  accuracy,
  finished: z.boolean(),
  quit: z.boolean(),
});
export const scoresSchema = message("scores", {
  players: z.array(playerScoreSchema).max(MAX_PLAYERS),
});
export const finishedSchema = message("finished", {
  lastSeq: sequence.nullable(),
  quit: z.boolean().optional(),
  quitAt: songTimeSchema.optional(),
}).refine(({ quit, quitAt }) => quitAt === undefined || quit === true);
export const finishDeferredSchema = message("finishDeferred", {
  retryAfterMs: z.number().nonnegative(),
});
export const playerResultSchema = z.strictObject({
  id: boundedId,
  name,
  stats: statsSchema,
  quit: z.boolean(),
});
export const resultsSchema = message("results", {
  players: z
    .array(z.unknown())
    .max(MAX_PLAYERS)
    .transform((entries) =>
      entries.flatMap((entry) => {
        const parsed = playerResultSchema.safeParse(entry);
        return parsed.success ? [parsed.data] : [];
      }),
    ),
  replayIds: z.record(boundedId, boundedId).optional(),
});
export const backToLobbySchema = message("backToLobby", {});
export const resumeSchema = message("resume", {
  room: roomStateSchema,
  startAt: serverTime.nullable(),
  lastAckSeq: sequence.nullable(),
  inputCount: count.max(MAX_REPLAY_EVENTS),
  match: matchSchema.optional(),
});
export const resumeInputsSchema = message("resumeInputs", {
  offset: sequence.max(MAX_REPLAY_EVENTS),
  events: z
    .array(inputSchema)
    .min(1)
    .max(MAX_RESUME_CHUNK_EVENTS)
    .refine(orderedInputs, "Inputs must be in time order"),
});
export const errorSchema = message("error", {
  message: z.string().min(1).max(500),
});
export const leftSchema = message("left", {});
export const roomSchema = message("room", { room: roomStateSchema });

export const clientMessageSchema = z.union([
  z.discriminatedUnion("type", [
    helloSchema,
    createSchema,
    joinSchema,
    leaveSchema,
    kickSchema,
    setDifficultySchema,
    readySchema,
    startSchema,
    loadedSchema,
    pingSchema,
    inputsSchema,
    finishedSchema,
    backToLobbySchema,
  ]),
  setSongSchema,
]);

export const serverMessageSchema = z.discriminatedUnion("type", [
  welcomeSchema,
  loadSchema,
  goSchema,
  pongSchema,
  ackSchema,
  inputsRejectedSchema,
  finishDeferredSchema,
  scoresSchema,
  resultsSchema,
  resumeSchema,
  resumeInputsSchema,
  errorSchema,
  leftSchema,
  roomSchema,
]);

export const messageSchema = z.union([
  clientMessageSchema,
  serverMessageSchema,
]);

export type HelloMessage = z.infer<typeof helloSchema>;
export type WelcomeMessage = z.infer<typeof welcomeSchema>;
export type CreateMessage = z.infer<typeof createSchema>;
export type JoinMessage = z.infer<typeof joinSchema>;
export type LeaveMessage = z.infer<typeof leaveSchema>;
export type SetSongMessage = z.infer<typeof setSongSchema>;
export type SetDifficultyMessage = z.infer<typeof setDifficultySchema>;
export type ReadyMessage = z.infer<typeof readySchema>;
export type StartMessage = z.infer<typeof startSchema>;
export type LoadMessage = z.infer<typeof loadSchema>;
export type LoadedMessage = z.infer<typeof loadedSchema>;
export type GoMessage = z.infer<typeof goSchema>;
export type PingMessage = z.infer<typeof pingSchema>;
export type PongMessage = z.infer<typeof pongSchema>;
export type InputsMessage = z.infer<typeof inputsSchema>;
export type AckMessage = z.infer<typeof ackSchema>;
export type ScoresMessage = z.infer<typeof scoresSchema>;
export type FinishedMessage = z.infer<typeof finishedSchema>;
export type ResultsMessage = z.infer<typeof resultsSchema>;
export type BackToLobbyMessage = z.infer<typeof backToLobbySchema>;
export type ResumeMessage = z.infer<typeof resumeSchema>;
export type ErrorMessage = z.infer<typeof errorSchema>;
export type LeftMessage = z.infer<typeof leftSchema>;
export type RoomMessage = z.infer<typeof roomSchema>;
export type ClientMessage = z.infer<typeof clientMessageSchema>;
export type ServerMessage = z.infer<typeof serverMessageSchema>;
export type Message = z.infer<typeof messageSchema>;
export type Player = z.infer<typeof playerSchema>;
export type PlayerScore = z.infer<typeof playerScoreSchema>;
export type PlayerResult = z.infer<typeof playerResultSchema>;
export type RoomState = z.infer<typeof roomStateSchema>;
export type Song = z.infer<typeof songSchema>;
export type CustomChartUpload = z.infer<typeof customChartUploadSchema>;
export type Match = z.infer<typeof matchSchema>;
export type MatchRules = z.infer<typeof matchRulesSchema>;

function readJson(text: string): unknown {
  if (
    text.length > MAX_MESSAGE_BYTES ||
    new TextEncoder().encode(text).byteLength > MAX_MESSAGE_BYTES
  )
    return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function decode<T>(text: string, schema: z.ZodType<T>): T | null {
  const parsed = schema.safeParse(readJson(text));
  return parsed.success ? parsed.data : null;
}

export function decodeClientMessage(text: string): ClientMessage | null {
  return decode(text, clientMessageSchema);
}

export function decodeServerMessage(text: string): ServerMessage | null {
  return decode(text, serverMessageSchema);
}

const batchHeader = z.object({
  type: z.literal("inputs"),
  seq: sequence,
  protocolVersion,
});
const versionError = z.strictObject({
  type: z.literal("error"),
  protocolVersion: z.int().positive(),
  message: z.string().min(1).max(500),
});

export function decodeClientFrame(text: string) {
  const json = readJson(text);
  const message = clientMessageSchema.safeParse(json);
  if (message.success)
    return { kind: "message", message: message.data } as const;
  const batch = batchHeader.safeParse(json);
  if (batch.success)
    return { kind: "invalidInputs", seq: batch.data.seq } as const;
  const hello = helloHandshakeSchema.safeParse(json);
  if (hello.success && hello.data.protocolVersion !== PROTOCOL_VERSION)
    return {
      kind: "incompatible",
      version: hello.data.protocolVersion,
    } as const;
  return null;
}

export function isVersionError(text: string, message: string): boolean {
  if (text.length > 2048) return false;
  const parsed = versionError.safeParse(readJson(text));
  return parsed.success && parsed.data.message === message;
}
