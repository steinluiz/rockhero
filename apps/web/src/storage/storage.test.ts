import { expect, test } from "bun:test";
import { DEFAULT_SETTINGS, GameStorage } from "./index.ts";

test("migrates settings and original seconds-based recordings without overwriting legacy keys", () => {
  const originalSettings = JSON.stringify({
    songId: "custom",
    offsets: { custom: -1101 },
    volume: 35,
    customUrl: "https://youtu.be/abcdefghijk",
    mpName: "Bia",
    extensionKey: "keep me",
  });
  const originalChart = JSON.stringify([
    { t: 2, lane: 0, len: 0.26 },
    { t: 1, lane: 1 },
  ]);
  const data = new Map([
    ["settings", originalSettings],
    ["chart:abcdefghijk:medium", originalChart],
  ]);
  const port = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
  const store = new GameStorage(port);
  expect(store.loadSettings()).toMatchObject({
    ...DEFAULT_SETTINGS,
    songId: "custom",
    offsets: { custom: -1101 },
    volume: 35,
    customUrl: "https://youtu.be/abcdefghijk",
    mpName: "Bia",
    playerToken: expect.stringMatching(/^[0-9a-f-]{36}$/),
    extensionKey: "keep me",
  });
  expect(store.loadRecorded("abcdefghijk", "medium")?.notes).toEqual([
    { t: 1000, lane: 1, len: 0 },
    { t: 2000, lane: 0, len: 260 },
  ]);
  expect(data.get("settings")).toBe(originalSettings);
  expect(data.get("chart:abcdefghijk:medium")).toBe(originalChart);
  data.delete("settings");
  data.delete("chart:abcdefghijk:medium");
  const next = new GameStorage(port);
  expect(next.loadSettings().songId).toBe("custom");
  expect(next.loadRecorded("abcdefghijk", "medium")).toEqual(
    store.loadRecorded("abcdefghijk", "medium"),
  );
});

test("keeps settings in memory when the browser denies storage access", () => {
  const store = new GameStorage({
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
  });
  const { playerToken } = store.loadSettings();
  expect(store.loadSettings()).toEqual({ ...DEFAULT_SETTINGS, playerToken });
  // The leaderboard id is made once, then kept.
  expect(playerToken).toMatch(/^[0-9a-f-]{36}$/);
  store.saveSettings({ ...store.loadSettings(), volume: 15 });
  expect(store.loadSettings().volume).toBe(15);
});
