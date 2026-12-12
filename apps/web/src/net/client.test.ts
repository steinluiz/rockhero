import { expect, test } from "bun:test";
import { ENGINE_VERSION, type Input } from "@gh/engine";
import {
  type ClientMessage,
  MAX_RESUME_CHUNK_EVENTS,
  PROTOCOL_VERSION,
  type RoomState,
  type ServerMessage,
} from "@gh/protocol";
import { inputsRejected } from "../../../server-messages.ts";
import { NetClient } from "./client.ts";

const version = { protocolVersion: PROTOCOL_VERSION } as const;
const room = {
  code: "ABCD",
  hostId: "1",
  state: "playing",
  difficulty: "expert",
  song: null,
  players: [
    {
      id: "1",
      name: "Lia",
      presence: { kind: "connected" },
      ready: true,
      loaded: true,
      finished: false,
    },
  ],
} satisfies RoomState;

async function connect(token?: string) {
  const wire = new EventTarget();
  const sent: ClientMessage[] = [];
  let now = 0;
  const socket = Object.assign(wire, {
    readyState: 1,
    bufferedAmount: 0,
    send(data: string) {
      sent.push(JSON.parse(data));
    },
    close() {},
  });
  const client = new NetClient({
    name: "Lia",
    url: "ws://localhost/ws",
    timeOrigin: 0,
    now: () => now,
    openSocket: () => socket as unknown as WebSocket,
    tokenStorage: {
      getItem: (key) => (key === "gh:session-token" ? (token ?? null) : null),
      setItem() {},
    },
  });
  function deliver(message: ServerMessage) {
    wire.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(message) }),
    );
  }
  const ready = client.connect();
  wire.dispatchEvent(new Event("open"));
  deliver({
    ...version,
    type: "welcome",
    id: "1",
    token: "session",
    engineVersion: ENGINE_VERSION,
  });
  await ready;
  return {
    client,
    deliver,
    sent,
    time: (value: number) => {
      now = value;
    },
  };
}

test("inputs queued while a batch awaits its ack go out together in the next batch", async () => {
  const { client, deliver, sent } = await connect();
  try {
    deliver({ ...version, type: "room", room });
    const inputs = (seq: number) =>
      sent.filter(
        (message): message is Extract<ClientMessage, { type: "inputs" }> =>
          message.type === "inputs" && message.seq === seq,
      );
    client.queueInput({ t: 10, kind: "down", lane: 0 });
    client.markLoaded();
    expect(inputs(0)).toHaveLength(1);
    // Each flush tick while seq 0 is in flight must not cut its own batch,
    // or the backlog grows by one tick per round trip.
    client.queueInput({ t: 20, kind: "down", lane: 1 });
    client.markLoaded();
    client.queueInput({ t: 30, kind: "down", lane: 2 });
    client.markLoaded();
    deliver({ ...version, type: "ack", seq: 0 });
    expect(inputs(1)).toHaveLength(1);
    expect(inputs(1)[0]?.events.map(({ t }) => t)).toEqual([20, 30]);
    expect(inputs(2)).toHaveLength(0);
  } finally {
    client.close();
  }
});

test("the client keeps a retryable batch in order and abandons a terminal batch", async () => {
  const { client, deliver, sent, time } = await connect();
  try {
    deliver({ ...version, type: "room", room });
    client.queueInput({ t: 10, kind: "down", lane: 0 });
    client.finish(true, 400);
    const first = sent.find(({ type }) => type === "inputs");
    if (!first) throw new Error("Missing first batch");
    expect(first).toMatchObject({ seq: 0 });
    expect(sent.some(({ type }) => type === "finished")).toBe(false);
    deliver({
      ...version,
      type: "inputsRejected",
      seq: 0,
      expectedSeq: 0,
      retryAfterMs: 200,
      message: "Try again.",
    });
    time(199);
    client.finish();
    expect(sent.filter(({ type }) => type === "inputs")).toHaveLength(1);
    time(200);
    client.finish();
    expect(sent.filter(({ type }) => type === "inputs")).toEqual([
      first,
      first,
    ]);
    deliver({
      ...version,
      type: "inputsRejected",
      seq: 0,
      expectedSeq: 0,
      retryAfterMs: null,
      message: inputsRejected,
    });
    client.finish();
    expect(client.pendingInputs()).toEqual([]);
    expect(sent.some(({ type }) => type === "finished")).toBe(false);
  } finally {
    client.close();
  }
});

test("the client assembles consecutive resume chunks before publishing or sending input", async () => {
  const { client, deliver, sent } = await connect("session");
  try {
    const events: Input[] = Array.from(
      { length: MAX_RESUME_CHUNK_EVENTS + 1 },
      (_, t) => ({ kind: "power", t }),
    );
    let restored: readonly Input[] | undefined;
    client.on("resume", ({ ackedInputs }) => {
      restored = ackedInputs;
    });
    deliver({
      ...version,
      type: "resumeInputs",
      offset: 0,
      events: events.slice(0, MAX_RESUME_CHUNK_EVENTS),
    });
    client.queueInput({ kind: "power", t: MAX_RESUME_CHUNK_EVENTS + 1 });
    client.finish(true, 3500);
    expect(restored).toBeUndefined();
    expect(sent.some(({ type }) => type === "inputs")).toBe(false);
    deliver({
      ...version,
      type: "resumeInputs",
      offset: MAX_RESUME_CHUNK_EVENTS,
      events: events.slice(MAX_RESUME_CHUNK_EVENTS),
    });
    deliver({
      ...version,
      type: "resume",
      room,
      startAt: 4000,
      lastAckSeq: 16,
      inputCount: events.length,
    });
    expect(restored).toEqual(events);
    expect(sent.find(({ type }) => type === "inputs")).toMatchObject({
      seq: 17,
    });
    deliver({ ...version, type: "ack", seq: 17 });
    expect(sent.find(({ type }) => type === "finished")).toMatchObject({
      lastSeq: 17,
      quit: true,
      quitAt: 3500,
    });
  } finally {
    client.close();
  }
});
