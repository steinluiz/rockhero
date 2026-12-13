import { expect, test } from "bun:test";
import { chartId, normalizeChart } from "@gh/charts";
import { ENGINE_VERSION, Engine, type Input } from "@gh/engine";
import {
  decodeServerMessage,
  isVersionError,
  PROTOCOL_VERSION,
  type ServerMessage,
} from "@gh/protocol";
import { kicked, reloadPage } from "../../../server-messages.ts";
import { SONGS } from "../../../song-catalog.ts";
import { NetClient, type NetEvents } from "../../../web/src/net/client.ts";
import { startServer } from "./server.ts";

function next<K extends ServerMessage["type"]>(
  client: NetClient,
  type: K,
  predicate: (message: NetEvents[K]) => boolean = () => true,
): Promise<NetEvents[K]> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      unsubscribe();
      reject(new Error(`Timed out waiting for ${type}`));
    }, 10_000);
    const unsubscribe = client.on(type, (message) => {
      if (!predicate(message)) return;
      clearTimeout(timeout);
      unsubscribe();
      resolve(message);
    });
  });
}

test("Bun server runs a full match and replays buffered input after reconnect", async () => {
  const { server, stop } = await startServer({
    leaderboardDb: ":memory:",
    port: 0,
    hostname: "127.0.0.1",
  });
  const url = new URL("/ws", server.url);
  url.protocol = "ws:";
  const host = new NetClient({ url: url.href, name: "Lia" });
  let dropGuestBatch = false;
  const guest = new NetClient({
    url: url.href,
    name: "Rui",
    openSocket: (address) => {
      const socket = new WebSocket(address);
      const send = socket.send.bind(socket);
      socket.send = (data) => {
        if (
          dropGuestBatch &&
          typeof data === "string" &&
          JSON.parse(data).type === "inputs"
        ) {
          dropGuestBatch = false;
          socket.close();
        } else send(data);
      };
      return socket;
    },
  });
  try {
    expect(await (await fetch(new URL("/healthz", server.url))).text()).toBe(
      "ok",
    );
    const [a, b] = await Promise.all([host.connect(), guest.connect()]);
    const created = next(host, "room");
    host.send({ type: "create" });
    const { room: lobby } = await created;
    expect(lobby.code).toMatch(/^[A-HJ-NP-Z]{4}$/);
    const joined = next(host, "room", ({ room }) => room.players.length === 2);
    guest.join(lobby.code.toLowerCase());
    await joined;

    const chart = normalizeChart({
      notes: [
        { t: 100, lane: 0, len: 400 },
        { t: 650, lane: 1, len: 0 },
        { t: 980, lane: 2, len: 150 },
        { t: 1550, lane: 3, len: 0 },
      ],
    });
    const selected = next(
      guest,
      "room",
      ({ room }) => room.song?.custom === true,
    );
    host.send({
      type: "setSong",
      chart: {
        title: "Teste",
        artist: "",
        videoId: "abcdefghijk",
        offsetMs: 0,
        charts: { medium: chart },
      },
    });
    await selected;
    const ready = next(host, "room", ({ room }) =>
      room.players.some((player) => player.id === b.id && player.ready),
    );
    guest.send({ type: "ready", ready: true });
    await ready;
    const bothLoaded = Promise.all([next(host, "load"), next(guest, "load")]);
    host.send({ type: "start" });
    const loads = await bothLoaded;
    expect(loads[0].chartId).toBe(await chartId(chart));
    expect(loads[1].chart).toEqual(chart);
    const bothStarted = Promise.all([next(host, "go"), next(guest, "go")]);
    host.markLoaded();
    guest.markLoaded();
    const [hostStart, guestStart] = await bothStarted;
    expect(hostStart.startAt).toBe(guestStart.startAt);
    const start = host.serverToPerf(hostStart.startAt);
    expect(start - performance.now()).toBeGreaterThan(3700);
    const at = (songTime: number) =>
      Bun.sleep(Math.max(0, start + songTime - performance.now()));
    const hostEngine = new Engine(chart, { difficulty: "medium" });
    const guestEngine = new Engine(chart, { difficulty: "medium" });

    const h = (input: Input) => host.queueInput(hostEngine.queue(input));
    const g = (input: Input) => guest.queueInput(guestEngine.queue(input));
    await at(100);
    const guestFirstAck = next(guest, "ack", ({ seq }) => seq === 0);
    const first = { kind: "down", lane: 0, t: 100 } as const;
    h(first);
    g(first);
    await guestFirstAck;
    await next(host, "scores", ({ players }) =>
      players.some(({ id, score }) => id === a.id && score > 50),
    );
    const reconnect = next(guest, "resume");
    const disconnected = next(host, "room", ({ room }) =>
      room.players.some(
        (player) =>
          player.id === b.id && player.presence.kind === "disconnected",
      ),
    );
    const resent = next(guest, "ack", ({ seq }) => seq === 1);
    const release = { kind: "up", lane: 0, t: 505 } as const;
    dropGuestBatch = true;
    g(release);
    await disconnected;
    const resumed = await reconnect;
    await resent;
    expect(
      resumed.room.players.find(({ id }) => id === b.id)?.presence.kind,
    ).toBe("connected");
    expect(resumed.lastAckSeq).toBe(0);
    expect(resumed.ackedInputs).toEqual([first]);
    expect(guest.id).toBe(b.id);
    expect(guest.sessionToken).toBe(b.token);
    guestEngine.processUpTo(400, [...resumed.ackedInputs, release]);

    await at(650);
    h(release);
    h({ kind: "down", lane: 1, t: 650 });
    g({ kind: "down", lane: 1, t: 650 });
    const scoreUpdate = next(host, "scores", ({ players }) =>
      players.some(({ score }) => score >= 100),
    );
    await at(980);
    h({ kind: "up", lane: 1, t: 680 });
    g({ kind: "up", lane: 1, t: 680 });
    h({ kind: "down", lane: 2, t: 980 });
    await scoreUpdate;
    await at(1550);
    h({ kind: "up", lane: 2, t: 1130 });
    h({ kind: "down", lane: 3, t: 1550 });
    g({ kind: "down", lane: 3, t: 1550 });

    const finished = Promise.all([
      next(host, "results"),
      next(guest, "results"),
    ]);
    await at(hostEngine.endTime);
    hostEngine.update(hostEngine.endTime);
    guestEngine.update(guestEngine.endTime);
    host.finish();
    guest.finish();
    const [hostResults, guestResults] = await finished;
    expect(hostResults).toEqual(guestResults);
    expect(hostResults.players).toEqual([
      { id: a.id, name: "Lia", stats: hostEngine.stats, quit: false },
      { id: b.id, name: "Rui", stats: guestEngine.stats, quit: false },
    ]);
    const reset = next(guest, "room", ({ room }) => room.state === "lobby");
    host.send({ type: "backToLobby" });
    expect(
      (await reset).room.players.every(
        ({ ready, finished }) => !ready && !finished,
      ),
    ).toBe(true);
  } finally {
    host.close();
    guest.close();
    await stop();
  }
}, 15_000);

test("drops invalid messages and rejects incompatible protocol or engine versions in English", async () => {
  const { server, stop } = await startServer({
    leaderboardDb: ":memory:",
    port: 0,
    hostname: "127.0.0.1",
  });
  const url = new URL("/ws", server.url);
  url.protocol = "ws:";
  try {
    for (const versions of [
      { protocolVersion: PROTOCOL_VERSION + 1, engineVersion: ENGINE_VERSION },
      { protocolVersion: PROTOCOL_VERSION, engineVersion: "incompatible" },
    ]) {
      const socket = new WebSocket(url);
      const response = await new Promise<string>((resolve, reject) => {
        socket.addEventListener(
          "error",
          () => reject(new Error("Socket error")),
          { once: true },
        );
        socket.addEventListener(
          "message",
          ({ data }) => resolve(String(data)),
          { once: true },
        );
        socket.addEventListener(
          "open",
          () => {
            socket.send("{");
            socket.send(
              JSON.stringify({
                type: "create",
                protocolVersion: PROTOCOL_VERSION,
                unexpected: true,
              }),
            );
            socket.send(
              JSON.stringify({ type: "hello", name: "Lia", ...versions }),
            );
          },
          { once: true },
        );
      });
      expect(isVersionError(response, reloadPage)).toBe(true);
      expect(JSON.parse(response).protocolVersion).toBe(
        versions.protocolVersion,
      );
      socket.close();
    }
  } finally {
    await stop();
  }
});

test("server caps sessions, rooms and the retained chart budget across connections", async () => {
  const chart = normalizeChart({ notes: [{ t: 100, lane: 0, len: 0 }] });
  const { server, stop } = await startServer({
    leaderboardDb: ":memory:",
    port: 0,
    hostname: "127.0.0.1",
    limits: {
      maxSessions: 3,
      maxRooms: 2,
      maxCustomChartBytes: Buffer.byteLength(JSON.stringify(chart)),
    },
  });
  const url = new URL("/ws", server.url);
  url.protocol = "ws:";
  const clients = ["Lia", "Rui", "Ali", "Bia"].map(
    (name) => new NetClient({ url: url.href, name }),
  );
  const [host, guest, third, overflow] = clients;
  if (!host || !guest || !third || !overflow)
    throw new Error("Missing clients");
  try {
    await Promise.all([host.connect(), guest.connect(), third.connect()]);
    const busy = next(overflow, "error");
    const connection = overflow.connect();
    void connection.catch(() => {});
    expect((await busy).message).toContain("busy");
    await expect(connection).rejects.toThrow();

    for (const client of [host, guest]) {
      const created = next(client, "room");
      client.send({ type: "create" });
      await created;
    }
    const rooms = next(third, "error");
    third.send({ type: "create" });
    expect((await rooms).message).toContain("room limit");

    const upload = {
      title: "Teste",
      artist: "",
      videoId: "abcdefghijk",
      offsetMs: 0,
      charts: { medium: chart },
    };
    const selected = next(
      host,
      "room",
      ({ room }) => room.song?.custom === true,
    );
    host.send({ type: "setSong", chart: upload });
    await selected;
    const charts = next(guest, "error");
    guest.send({ type: "setSong", chart: upload });
    expect((await charts).message).toContain("custom chart limit");
    const catalog = SONGS[0];
    if (!catalog) throw new Error("Missing catalog");
    const replaced = next(
      host,
      "room",
      ({ room }) => room.song?.custom === false,
    );
    host.send({ type: "setSong", catalogId: catalog.id });
    await replaced;
    const released = next(
      guest,
      "room",
      ({ room }) => room.song?.custom === true,
    );
    guest.send({ type: "setSong", chart: upload });
    await released;
  } finally {
    for (const client of clients) client.close();
    await stop();
  }
});

test("server rejects oversized queued socket work before decoding", async () => {
  const { server, stop } = await startServer({
    leaderboardDb: ":memory:",
    port: 0,
    hostname: "127.0.0.1",
    limits: { maxQueuedBytes: 512 },
  });
  const url = new URL("/ws", server.url);
  url.protocol = "ws:";
  const socket = new WebSocket(url);
  try {
    const received = new Promise<ServerMessage | null>((resolve) => {
      socket.addEventListener(
        "message",
        ({ data }) => resolve(decodeServerMessage(String(data))),
        { once: true },
      );
    });
    await new Promise<void>((resolve) =>
      socket.addEventListener("open", () => resolve(), { once: true }),
    );
    socket.send(" ".repeat(513));
    expect(await received).toMatchObject({
      type: "error",
      message: expect.stringContaining("Too many messages"),
    });
  } finally {
    socket.close();
    await stop();
  }
});

test("a previous protocol error tells the client to reload without reconnecting", async () => {
  let connections = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, server) {
      if (server.upgrade(request)) return;
      return new Response(null, { status: 426 });
    },
    websocket: {
      open(socket) {
        connections++;
        socket.send(
          JSON.stringify({
            type: "error",
            protocolVersion: PROTOCOL_VERSION - 1,
            message: reloadPage,
          }),
        );
        socket.close(1002);
      },
      message() {},
    },
  });
  const url = new URL("/ws", server.url);
  url.protocol = "ws:";
  const client = new NetClient({ url: url.href, name: "Lia" });
  try {
    const error = next(client, "error");
    await expect(client.connect()).rejects.toThrow("reload the page");
    expect((await error).message).toBe(reloadPage);
    await Bun.sleep(350);
    expect(connections).toBe(1);
    await expect(client.connect()).rejects.toThrow("reload the page");
  } finally {
    client.close();
    await server.stop(true);
  }
});

test("the host kicks a guest, who leaves the room and can no longer act in it", async () => {
  const { server, stop } = await startServer({
    leaderboardDb: ":memory:",
    port: 0,
    hostname: "127.0.0.1",
  });
  const url = new URL("/ws", server.url);
  url.protocol = "ws:";
  const host = new NetClient({ url: url.href, name: "Lia" });
  const guest = new NetClient({ url: url.href, name: "Rui" });
  try {
    const [, b] = await Promise.all([host.connect(), guest.connect()]);
    const created = next(host, "room");
    host.send({ type: "create" });
    const { room } = await created;
    const joined = next(host, "room", ({ room }) => room.players.length === 2);
    guest.join(room.code);
    await joined;

    const left = next(guest, "left");
    const told = next(guest, "error");
    const dropped = next(host, "room", ({ room }) => room.players.length === 1);
    host.send({ type: "kick", id: b.id });
    await Promise.all([left, dropped]);
    expect((await told).message).toBe(kicked);
    expect(guest.room).toBeNull();

    // The guest no longer hears the room.
    let heard = false;
    const off = guest.on("room", () => {
      heard = true;
    });
    const changed = next(
      host,
      "room",
      ({ room }) => room.difficulty === "easy",
    );
    host.send({ type: "setDifficulty", diff: "easy" });
    await changed;
    off();
    expect(heard).toBe(false);
  } finally {
    host.close();
    guest.close();
    await stop();
  }
});
