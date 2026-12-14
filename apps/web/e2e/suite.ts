import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  DIFFICULTIES,
  parseChartAsset,
  parseChartFile,
  parseMidiFile,
} from "@gh/charts";
import type { Browser, Page } from "playwright";
import { SONGS } from "../../song-catalog.ts";
import { en } from "../src/i18n/en.ts";
import { ptBR } from "../src/i18n/pt-BR.ts";
import { stubYouTube } from "./youtube.ts";

const screenshots = new URL(
  "../../../docs/research/ui-screenshots/",
  import.meta.url,
);
const { ui } = en;
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const phase = (page: Page, name: string) =>
  page
    .locator(`#sessionState[data-phase="${name}"]`)
    .waitFor({ state: "attached" });
const shot = async (page: Page, name: string) => {
  if (Bun.argv.includes("--screenshots"))
    await page.screenshot({
      animations: "disabled",
      // fileURLToPath, not .pathname: on Windows that yields "/C:/…".
      path: fileURLToPath(new URL(`${name}.png`, screenshots)),
    });
};
const codes = ["KeyA", "KeyS", "KeyJ", "KeyK", "KeyL"];
const viewport = { width: 1320, height: 800 };
export async function runSuite(browser: Browser, base: string) {
  const errors: string[] = [];
  async function newPage(deviceScaleFactor = 1) {
    const context = await browser.newContext({ viewport, deviceScaleFactor });
    await context.addInitScript(() =>
      window.addEventListener("gh:fake-play", (event) => {
        document.documentElement.dataset.mediaOrigin = String(
          (event as CustomEvent<number>).detail,
        );
      }),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(18000);
    page.setDefaultNavigationTimeout(60000);
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (m) => {
      if (m.type() === "error" || /Multiplayer score mismatch/.test(m.text()))
        errors.push(m.text());
    });
    return page;
  }
  async function done(page: Page) {
    await page.context().close();
    assert.deepEqual(errors, []);
  }
  const url = `${base}/?audio=fake`;
  async function softwarePlay() {
    const page = await newPage(2);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`${url}&graphics=software&perf`);
    await page.locator("#play:enabled").waitFor();
    // The menu opens on a random song: ↓ moves to the next one in the setlist.
    const order = await page
      .locator("#songList button")
      .evaluateAll((buttons) =>
        buttons.map((button) => button.getAttribute("data-song")),
      );
    const opening = await page
      .locator("#songList .active")
      .getAttribute("data-song");
    await page.keyboard.press("ArrowDown");
    assert.equal(
      await page.locator("#songList .active").getAttribute("data-song"),
      order[(order.indexOf(opening) + 1) % order.length],
    );
    await page.keyboard.press("ArrowUp");
    assert.equal(
      await page.locator("#songList .active").getAttribute("data-song"),
      opening,
    );
    await page.keyboard.press("ArrowLeft");
    assert.equal(
      await page.locator("#difficulties .active").getAttribute("data-diff"),
      "easy",
    );
    // Arrows do nothing while a dialog is open (catalog songs have no
    // "Song options", so use Settings).
    await page.locator("#settingsButton").click();
    await page.keyboard.press("ArrowRight");
    // The page opens in English; Portuguese is one click away and sticks.
    assert.equal(await page.locator("html").getAttribute("lang"), "en");
    await page.locator("#language").selectOption("pt-BR");
    assert.equal(await page.locator("html").getAttribute("lang"), "pt-BR");
    await page.getByRole("heading", { name: ptBR.ui.settings }).waitFor();
    await page.getByText(ptBR.ui.language, { exact: true }).waitFor();
    await page.locator("#language").selectOption("en");
    await page.getByText(ui.language, { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.locator("dialog[open]").waitFor({ state: "detached" });
    await page.keyboard.press("ArrowRight");
    assert.equal(
      await page.locator("#difficulties .active").getAttribute("data-diff"),
      "medium",
    );
    await page.locator("#play:enabled").waitFor();
    await page.keyboard.press("Enter");
    await phase(page, "playing");
    assert.equal(
      await page.locator("#highway").getAttribute("data-backend"),
      "canvas",
    );
    assert.equal(await page.locator(".gpu-warning, .controls").count(), 0);
    assert(
      await page.locator("canvas.backdrop").evaluate((element) => {
        const canvas = element as HTMLCanvasElement;
        const context = canvas.getContext("2d");
        if (!context || canvas.width !== canvas.clientWidth) return false;
        const center = context.getImageData(
          canvas.width / 2,
          canvas.height / 2,
          1,
          1,
        );
        return (center.data[3] ?? 0) > 240;
      }),
    );
    assert(
      await page
        .locator("#highway")
        .evaluate(
          (element) =>
            (element as HTMLCanvasElement).width === element.clientWidth,
        ),
    );
    await page.locator("#volume").focus();
    await page.keyboard.press("a");
    await page.waitForFunction(
      () => window.palcoPerf?.summary().judgmentMs.count === 1,
    );
    await page.keyboard.press("Escape");
    await page.locator("#pause .controls").waitFor();
    await page.keyboard.press("Escape");
    await phase(page, "countdown");
    await done(page);
  }
  async function solo() {
    const page = await newPage();
    const epoch = new Date("2025-01-01T00:00:00Z");
    await page.clock.install({ time: epoch });
    await page.goto(url);
    await page.locator("#play:enabled").waitFor();
    // The setlist groups the catalog by artist, A to Z, with the custom song last.
    const collator = new Intl.Collator("pt-BR", { sensitivity: "base" });
    assert.deepEqual(await page.locator("#songList b").allTextContents(), [
      ...[...SONGS]
        .sort(
          (a, b) =>
            collator.compare(a.artist, b.artist) ||
            collator.compare(a.title, b.title),
        )
        .map((s) => s.title),
      ui.custom,
    ]);
    // Every visit opens on a catalog song, never the custom one.
    const opening = await page.locator(".track-title h1").textContent();
    assert(SONGS.some((s) => s.title === opening));
    assert.equal(
      await page
        .locator("#songList img")
        .evaluateAll((images) =>
          images.every((img) => (img as HTMLImageElement).naturalWidth > 0),
        ),
      true,
    );
    assert.equal(await page.locator("#offset").count(), 0);
    await shot(page, "menu");
    await page.clock.pauseAt(new Date(epoch.getTime() + 60000));
    for (const song of SONGS) {
      // The clock drives the real game loop, DOM input, SongClock, renderer and results.
      await page
        .locator(`#songList [data-song="${song.id}"]`)
        .dispatchEvent("click");
      await page
        .locator('#difficulties [data-diff="easy"]')
        .dispatchEvent("click");
      await page.locator("#play:enabled").waitFor();
      const chart = parseChartAsset(
        song.chart,
        await Bun.file(
          new URL(`../public${song.chart}`, import.meta.url),
        ).arrayBuffer(),
      ).charts.easy;
      assert(chart);
      await page.locator("#play").dispatchEvent("click");
      await page.locator("#menu").waitFor({ state: "detached" });
      await page.clock.runFor(64);
      await page.clock.fastForward(3100);
      await page.clock.runFor(320);
      await phase(page, "playing");
      if (song === SONGS[0]) {
        await page.locator("#volume").focus();
        await page.keyboard.press("Escape");
        await page.clock.runFor(270);
        await page.locator("#pause").waitFor();
        await page.clock.fastForward(1000);
        await button(page, ui.resume).focus();
        await page.keyboard.press("Space");
        await page.clock.fastForward(3100);
        await page.clock.runFor(320);
        await phase(page, "playing");
      }
      const origin = await page.evaluate(() =>
        Number(document.documentElement.dataset.mediaOrigin),
      );
      let now = await page.evaluate(() => performance.now());
      const events = chart.notes
        .flatMap((n) => [
          { t: n.t, lane: n.lane, down: true },
          { t: n.t + Math.max(1, n.len), lane: n.lane, down: false },
        ])
        .sort((a, b) => a.t - b.t || Number(a.down) - Number(b.down));
      let captured = false;
      let powered = false;
      for (const event of events) {
        // Uploads that run slow or fast map chart time through videoRate.
        const at = Math.round(
          origin + song.offsetMs + event.t * (song.videoRate ?? 1),
        );
        if (at > now) {
          await page.clock.fastForward(at - now);
          now = at;
        }
        await page.evaluate(
          ({ type, code }) => {
            // Native Chromium event.timeStamp uses its real clock even when Playwright virtualizes performance.now().
            const e = new KeyboardEvent(type, {
              code,
              bubbles: true,
              cancelable: true,
            });
            Object.defineProperty(e, "timeStamp", { value: performance.now() });
            window.dispatchEvent(e);
          },
          {
            type: event.down ? "keydown" : "keyup",
            code: codes[event.lane] ?? "",
          },
        );
        if (!captured && song === SONGS[0] && event.t > 78900) {
          await shot(page, "playing");
          assert.equal(
            await page.locator("#sessionState").getAttribute("data-power"),
            "ready",
          );
          await page.locator("#volume").evaluate((slider) => {
            const space = new KeyboardEvent("keydown", {
              code: "Space",
              bubbles: true,
              cancelable: true,
            });
            Object.defineProperty(space, "timeStamp", {
              value: performance.now(),
            });
            slider.dispatchEvent(space);
          });
          captured = true;
        } else if (captured && !powered && event.t > 81000) {
          assert.equal(
            await page.locator("#sessionState").getAttribute("data-power"),
            "active",
          );
          await shot(page, "power");
          powered = true;
        }
      }
      await page.clock.fastForward(4000);
      await page.locator("#results").waitFor();
      const stats = await page.locator("#results .stats b").allTextContents();
      const hits = Number(stats[2]),
        misses = Number(stats[3]);
      assert.equal(hits + misses, chart.notes.length);
      assert(
        Number(stats[0]?.replace("%", "")) >= 95 &&
          hits >= 0.95 * chart.notes.length,
        JSON.stringify({ song: song.id, stats }),
      );
      assert(
        Number(
          (
            (await page.locator("#results .big").textContent()) ?? ""
          ).replaceAll(/[.,]/g, ""),
        ) >=
          hits * 50,
      );
      if (song === SONGS[0]) {
        // The first run asks for a name; the server replays it and ranks it.
        const post = page.locator("#results .run-post");
        await post.locator("input").fill("E2E");
        await post.locator('button[type="submit"]').click();
        await post.locator(".rank").waitFor();
        assert.equal(
          await post.locator(".rank span").textContent(),
          ui.leaderboard.rank(1, 1),
        );
        await shot(page, "results");
      }
      console.log(song.title, stats.join(" / "));
      await button(page, ui.menu).dispatchEvent("click");
    }
    // The home's right column ranks the picked song; switch it to every song.
    await page
      .locator(`#lbScope button:has-text("${ui.leaderboard.overall}")`)
      .click();
    await page.locator("#lbList li.you").waitFor();
    assert.equal(
      await page.locator("#lbList li.you .name b").textContent(),
      "E2E",
    );
    await shot(page, "leaderboard");
    await done(page);
  }

  async function recording() {
    const page = await newPage();
    await page.addInitScript(() => {
      if (localStorage.getItem("settings")) return;
      localStorage.setItem(
        "settings",
        JSON.stringify({
          songId: "custom",
          difficulty: "easy",
          source: "recorded",
          offsets: { custom: 230 },
          customUrl: "gGdGFtwCNBE",
          volume: 65,
        }),
      );
      localStorage.setItem(
        "chart:gGdGFtwCNBE:easy",
        JSON.stringify([
          { t: 1, lane: 1, len: 0 },
          { t: 2, lane: 2, len: 0.4 },
        ]),
      );
    });
    await page.goto(url);
    // A visit opens on a random catalog song; the saved custom song is a click away.
    await page.locator('#songList [data-song="custom"]').click();
    await page
      .locator('#sources [data-source="recorded"].active')
      .waitFor({ state: "attached" });
    assert.match(
      (await page.locator("#sourceHint").textContent()) ?? "",
      /2 notes/,
    );
    assert.equal(await page.locator("#volume").inputValue(), "65");
    assert.equal(await page.locator("#offset").inputValue(), "230");
    assert(
      await page.evaluate(() =>
        localStorage.getItem("gh:v1:chart:gGdGFtwCNBE:easy"),
      ),
    );
    await button(page, ui.muted).click();
    assert.equal(await page.locator("#volume").inputValue(), "0");
    await page.keyboard.press("m");
    assert.equal(await page.locator("#volume").inputValue(), "65");
    await page.locator("#options").click();
    await button(page, ui.record).click();
    await phase(page, "playing");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("PageUp");
    await page.evaluate(() => {
      const field = document.body.appendChild(document.createElement("input"));
      field.id = "typing";
      field.focus();
    });
    await page.keyboard.type("ask");
    assert.equal(await page.locator("#typing").inputValue(), "ask");
    await page.locator("#typing").evaluate((el) => el.remove());
    await button(page, ui.muted).focus();
    await page.keyboard.press("a");
    await page.keyboard.down("s");
    await page.waitForTimeout(380);
    await page.keyboard.up("s");
    await page.keyboard.press("Escape");
    await button(page, ui.quit).click();
    await page.getByText(ui.saved, { exact: true }).waitFor();
    assert.equal(
      (await page.locator("#results .big").textContent()) ?? "",
      "2 notes",
    );
    await button(page, ui.menu).click();
    const downloading = page.waitForEvent("download");
    await page.locator("#options").click();
    await button(page, ui.export).click();
    const download = await downloading;
    const path = await download.path();
    assert(path);
    const file = await Bun.file(path).text();
    const data = JSON.parse(file);
    assert.equal(data.offsetMs, 490);
    assert(data.notes[1].len >= 0.25);
    await page.locator("#importFile").setInputFiles({
      name: download.suggestedFilename(),
      mimeType: "application/json",
      buffer: Buffer.from(file),
    });
    await page
      .locator("#sourceHint")
      .filter({ hasText: "Imported chart · 2 notes" })
      .waitFor();
    await button(page, ui.calibrate).click();
    await button(page, ui.tap).focus();
    await page.keyboard.press("Space");
    await page.getByText(/^1 beat · /).waitFor();
    await button(page, ui.tapVisual).focus();
    await page.keyboard.press("Space");
    assert.equal(await page.getByText(/beats? · .* ms spread/).count(), 0);
    for (let i = 0; i < 9; i++) {
      await page.evaluate((i) => {
        for (const [type, ts] of [
          ["keydown", i * 600 + 100],
          ["keyup", i * 600 + 100 + (((i % 3) + 1) * 1000) / 60],
        ] as const) {
          const key = new KeyboardEvent(type, { code: "Space", bubbles: true });
          Object.defineProperty(key, "timeStamp", { value: ts });
          window.dispatchEvent(key);
        }
      }, i);
      await page.waitForTimeout(30);
    }
    await page.getByText(ui.coarse).waitFor();
    await page.locator("#calibration input").fill("28");
    await button(page, ui.save).click();
    assert.equal(
      await page.evaluate(
        () =>
          JSON.parse(localStorage.getItem("gh:v1:settings") ?? "{}").value
            .visualOffsetMs,
      ),
      28,
    );
    // Reload with ?dev and use the same import field for the two authoring formats.
    await page.goto(`${url}&dev`);
    await page.locator('#songList [data-song="mr-brightside"]').click();
    assert.equal(
      await page.locator("#offsetField b").textContent(),
      "-1336 ms",
    );
    // Catalog songs only play their official chart: chart tools are for the custom song.
    assert.equal(await page.locator("#options").count(), 0);
    await page.locator('#songList [data-song="custom"]').click();
    for (const extension of ["mid", "midi", "chart"]) {
      const fixture =
        extension === "chart"
          ? "../../../tests/fixtures/sample.chart"
          : "../public/songs/mr-brightside/notes.mid";
      const file = await Bun.file(
        new URL(fixture, import.meta.url),
      ).arrayBuffer();
      await page.locator("#options").click();
      await page.locator("#importFile").setInputFiles({
        name: `test.${extension}`,
        mimeType: "application/octet-stream",
        buffer: Buffer.from(file),
      });
      await page
        .locator('#sources [data-source="imported"].active')
        .waitFor({ state: "attached" });
      const parsed =
        extension === "chart"
          ? parseChartFile(new TextDecoder().decode(file))
          : parseMidiFile(file);
      const available = DIFFICULTIES.filter(({ id }) => parsed.charts[id]);
      // Two files can import the same difficulties, so wait for the text
      // rather than for a change.
      await page
        .locator("#status", {
          hasText: ui.imported(available.map(({ label }) => label)),
        })
        .waitFor();
      const selected = await page
        .locator("#difficulties .active")
        .getAttribute("data-diff");
      const count = available.find(({ id }) => id === selected);
      assert(count);
      assert.equal(
        await page.locator("#sourceHint").textContent(),
        `${ui.from.imported} · ${ui.notes(parsed.charts[count.id]?.notes.length ?? 0)}`,
      );
    }
    await done(page);
    console.log(
      "Legacy storage, record/export/import, volume, offsets and calibration passed",
    );
  }
  async function multiplayer() {
    const host = await newPage(0.75);
    const guest = await newPage(0.75);
    const notes = [1, 2, 3, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27].map(
      (t, i) => ({ t, lane: i % 5, len: 0 }),
    );
    for (const page of [host, guest]) {
      await page.context().addInitScript(
        ({ notes, codes }) => {
          const fill = CanvasRenderingContext2D.prototype.fillText;
          CanvasRenderingContext2D.prototype.fillText = function (
            text,
            ...args
          ) {
            if (
              /^[0-9.]+$/.test(text) &&
              Number(text.replaceAll(".", "")) >= 50
            )
              document.documentElement.dataset.rasterizedScore = text;
            return fill.call(this, text, ...args);
          };
          let origin = 0,
            next = notes.length;
          window.addEventListener("gh:fake-play", (event) => {
            origin = (event as CustomEvent<number>).detail;
            const position = performance.now() - origin;
            next = notes.findIndex((n) => n.t * 1000 >= position);
            if (next < 0) next = notes.length;
          });
          // Deliver due DOM events before rendering the next frame, with the time they occurred.
          // On a software GPU, a frame can block the main thread longer than the judgement window.
          const request = window.requestAnimationFrame.bind(window);
          window.requestAnimationFrame = (callback) =>
            request((ts) => {
              if (
                document
                  .querySelector("#sessionState")
                  ?.getAttribute("data-phase") === "playing"
              ) {
                for (
                  let note = notes[next];
                  note && origin + note.t * 1000 <= ts;
                  note = notes[++next]
                ) {
                  const code = codes[note.lane];
                  if (!code) continue;
                  for (const type of ["keydown", "keyup"]) {
                    const event = new KeyboardEvent(type, {
                      code,
                      bubbles: true,
                      cancelable: true,
                    });
                    Object.defineProperty(event, "timeStamp", {
                      value: origin + note.t * 1000,
                    });
                    window.dispatchEvent(event);
                  }
                }
              }
              callback(ts);
            });
        },
        { notes, codes },
      );
    }
    await host.goto(url);
    await host.locator('#songList [data-song="custom"]').click();
    await host.locator("#videoUrl").fill("gGdGFtwCNBE");
    await host.locator("#importFile").setInputFiles({
      name: "room.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ difficulty: "easy", notes })),
    });
    await host
      .locator("#sourceHint")
      .filter({ hasText: "Imported chart · 13 notes" })
      .waitFor();
    await button(host, ui.multiplayer).click();
    await host.getByLabel(ui.name, { exact: true }).fill("Lia");
    const hostSocket = host.waitForEvent("websocket", (ws) =>
      ws.url().endsWith("/ws"),
    );
    await button(host, ui.create).click();
    await host.locator(".roomcode").waitFor();
    const code = (await host.locator(".roomcode").textContent()) ?? "";
    assert.match(code, /^[A-HJ-NP-Z]{4}$/);
    await host
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"]);
    await button(host, ui.copy).click();
    await button(host, ui.copied).waitFor();
    assert.equal(
      await host.evaluate(() => navigator.clipboard.readText()),
      `${base}/?room=${code}`,
    );
    // Links shared before the rename used ?sala=, and still work.
    await guest.goto(`${url}&sala=${code}`);
    assert.equal(await guest.getByLabel(ui.code).inputValue(), code);
    await guest.getByLabel(ui.name, { exact: true }).fill("Beto");
    await button(guest, ui.enter).click();
    await host.locator('.songpick [data-song="custom"]').click();
    await host.locator('#mpDiffs [data-diff="easy"]').click();
    await guest.locator('#mpDiffs [data-diff="easy"].active').waitFor();
    // Only the host chooses: the guest sees the same song and difficulty, locked.
    assert(await guest.locator('#mpDiffs [data-diff="hard"]').isDisabled());
    assert.equal(await guest.locator(".songpick").count(), 0);
    assert(await button(host, ui.start).isDisabled());
    await button(guest, ui.ready).click();
    await host.getByText(ui.allReady).waitFor();
    await shot(host, "multiplayer-room");
    // Two software-rendered WebGL contexts share the CI runner's GPU process.
    await Promise.all(
      [host, guest].map((p) => p.setViewportSize({ width: 980, height: 500 })),
    );
    const resumeMessages: unknown[] = [];
    const official = new Map<string, number>();
    guest.on("websocket", (ws) =>
      ws.on("framereceived", ({ payload }) => {
        if (typeof payload !== "string" || !payload.startsWith("{")) return;
        const msg = JSON.parse(payload);
        if (msg.type === "resume") resumeMessages.push(msg);
        if (msg.type === "results")
          for (const p of msg.players) official.set(p.name, p.stats.score);
      }),
    );
    // Lose the second input batch before reloading. The resumed client must resend its unacked suffix.
    await guest.evaluate(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string" && data.startsWith("{")) {
          const message = JSON.parse(data);
          if (message.type === "inputs" && message.seq >= 1) {
            document.documentElement.dataset.lostBatch = JSON.stringify(
              message.events,
            );
            return;
          }
        }
        send.call(this, data);
      };
    });
    await button(host, ui.start).click();
    await Promise.all([phase(host, "playing"), phase(guest, "playing")]);
    await guest.waitForFunction(
      () =>
        Number(
          document.querySelector("#sessionState")?.getAttribute("data-score"),
        ) >= 100,
    );
    await guest.waitForFunction(
      () => !!document.documentElement.dataset.lostBatch,
    );
    const beforeReload = Number(
      await guest.locator("#sessionState").getAttribute("data-score"),
    );
    const lostBatch = await guest.evaluate(
      () => document.documentElement.dataset.lostBatch,
    );
    const replayed = guest
      .waitForEvent("websocket", {
        predicate: (ws) => ws.url().endsWith("/ws"),
      })
      .then((ws) =>
        ws.waitForEvent("framesent", {
          predicate: ({ payload }) => {
            if (!String(payload).startsWith("{")) return false;
            const message = JSON.parse(String(payload));
            return (
              message.type === "inputs" &&
              isDeepStrictEqual(message.events, JSON.parse(lostBatch ?? "null"))
            );
          },
        }),
      );
    await guest.reload();
    await phase(guest, "playing");
    await replayed;
    assert(resumeMessages.length >= 1, "Guest did not receive resume");
    await Promise.all(
      [host, guest].map((p) =>
        p.waitForFunction(
          () => document.querySelector("#mpResults .hint")?.textContent === "",
          {},
          { timeout: 30000 },
        ),
      ),
    );
    for (const [page, name] of [
      [host, "Lia"],
      [guest, "Beto"],
    ] as const) {
      const local = Number(
        await page
          .locator("#mpResults .panel")
          .getAttribute("data-local-score"),
      );
      assert(
        local > (page === guest ? beforeReload : 0),
        JSON.stringify({
          name,
          local,
          official: Object.fromEntries(official),
          ranking: await page.locator(".ranking").textContent(),
        }),
      );
      assert.equal(official.get(name), local);
      assert.equal(
        await page.locator("html").getAttribute("data-rasterized-score"),
        null,
        "Score changes must reuse the numeric atlas",
      );
      assert.equal(await page.locator(".ranking li").count(), 2);
      assert.equal(
        await page.locator(".ranking .you .score").textContent(),
        local.toLocaleString("en-US"),
      );
    }
    console.log(
      "Multiplayer scores after guest reload",
      Object.fromEntries(official),
    );
    await button(host, ui.backRoom).click();
    await guest.locator("#mpRoom").waitFor();
    await button(guest, ui.ready).click();
    await button(host, ui.start).click();
    await Promise.all([phase(host, "playing"), phase(guest, "playing")]);
    host.once("dialog", (dialog) => dialog.accept());
    await host.keyboard.press("Escape");
    await button(host, ui.backRoom).click();
    await button(host, ui.solo).click();
    await host.locator("#play").click();
    await phase(host, "playing");
    const hostResults = (await hostSocket).waitForEvent("framereceived", {
      predicate: ({ payload }) =>
        String(payload).startsWith("{") &&
        JSON.parse(String(payload)).type === "results",
    });
    guest.once("dialog", (dialog) => dialog.accept());
    await guest.keyboard.press("Escape");
    await guest.waitForFunction(
      () => document.querySelector("#mpResults .hint")?.textContent === "",
    );
    await hostResults;
    await host.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    await host.keyboard.press("Escape");
    await host.locator("#pause").waitFor();
    await button(host, ui.quit).click();
    await button(host, ui.multiplayer).click();
    assert.equal(await host.locator(".ranking li").count(), 2);
    assert.deepEqual(await host.locator(".ranking small").allTextContents(), [
      ui.left,
      ui.left,
    ]);
    await button(host, ui.backRoom).click();
    await guest.locator("#mpRoom").waitFor();
    await button(guest, ui.leave).click();
    await guest.locator("#mpJoin").waitFor();
    await button(host, ui.leave).click();
    await host.locator("#mpJoin").waitFor();
    await shot(host, "multiplayer-join");
    await done(guest);
    await done(host);
  }
  async function rendererFallback() {
    for (const unsupported of [false, true]) {
      const page = await newPage();
      await page.addInitScript((unsupported) => {
        Object.defineProperty(navigator, "gpu", { value: undefined });
        HTMLCanvasElement.prototype.getContext = new Proxy(
          HTMLCanvasElement.prototype.getContext,
          {
            apply(target, canvas, args) {
              if (unsupported && args[0] === "webgl") return null;
              if (canvas.id === "highway") {
                if (unsupported) return null;
                if (args[0].includes("webgl")) {
                  const gl = Reflect.apply(target, canvas, args);
                  if (gl) {
                    canvas.addEventListener(
                      "webglcontextlost",
                      () => {
                        document.documentElement.dataset.released = "true";
                      },
                      { once: true },
                    );
                    document.documentElement.dataset.acquired = "true";
                    gl.getContextAttributes = () => {
                      throw new Error("Failed after WebGL acquisition");
                    };
                  }
                  return gl;
                }
              }
              return Reflect.apply(target, canvas, args);
            },
          },
        );
      }, unsupported);
      const epoch = new Date("2025-01-01");
      await page.clock.install({ time: epoch });
      await page.goto(`${url}&graphics=gpu`);
      if (unsupported) {
        await button(page, ui.controls).click();
        const warning = page.getByRole("alert").filter({ hasText: ui.gpuOff });
        await warning.getByRole("button", { name: ui.dismissWarning }).click();
        await warning.waitFor({ state: "detached" });
        await page.reload();
        await page
          .getByRole("alert")
          .filter({ hasText: en.highwayUnsupported })
          .waitFor();
        await button(page, ui.controls).click();
        assert.equal(await warning.count(), 0);
      } else {
        await page.locator("#play:enabled").waitFor();
        assert(
          await page
            .locator("#highway")
            .evaluate(
              (canvas) => !!(canvas as HTMLCanvasElement).getContext("2d"),
            ),
        );
        assert.equal(
          await page.locator("html").getAttribute("data-acquired"),
          "true",
        );
        await page.waitForFunction(
          () => document.documentElement.dataset.released === "true",
        );
        await page.locator('#songList [data-song="custom"]').click();
        await page.locator("#videoUrl").fill("gGdGFtwCNBE");
        await page.locator("#importFile").setInputFiles({
          name: "sustain.json",
          mimeType: "application/json",
          buffer: Buffer.from(
            JSON.stringify({
              difficulty: "easy",
              notes: [{ t: 1, lane: 0, len: 1 }],
            }),
          ),
        });
        await page.locator("#play:enabled").waitFor();
        await page.clock.pauseAt(new Date(epoch.getTime() + 60000));
        await page.locator("#play").dispatchEvent("click");
        await page.clock.runFor(64);
        await page.clock.fastForward(3100);
        await page.clock.runFor(128);
        const remaining = await page.evaluate(
          () =>
            1000 -
            performance.now() +
            Number(document.documentElement.dataset.mediaOrigin),
        );
        await page.clock.fastForward(remaining);
        // Inspect the green ribbon halfway between its projected endpoints.
        const green = await page.locator("canvas#highway").evaluate((el) => {
          const c = el as HTMLCanvasElement;
          const h = c.height,
            w = c.width;
          const ctx = c.getContext("2d");
          if (!ctx) throw Error("Canvas renderer missing");
          const scale = 0.75;
          const x = w / 2 - 0.8 * Math.min(w * 0.3, h * 0.42) * scale;
          const y = h * 0.86 - ((h * 0.8) / (1 - 1 / 3.4)) * (1 - scale);
          return Array.from(ctx.getImageData(x, y, 1, 1).data);
        });
        assert(
          (green[1] ?? 0) > 160 && (green[1] ?? 0) > (green[0] ?? 255) + 60,
          JSON.stringify(green),
        );
        for (const [type, advance] of [
          ["keydown", 1000],
          ["keyup", 4000],
        ] as const) {
          await page.evaluate((type) => {
            const e = new KeyboardEvent(type, { code: "KeyA", bubbles: true });
            Object.defineProperty(e, "timeStamp", { value: performance.now() });
            window.dispatchEvent(e);
          }, type);
          await page.clock.runFor(32);
          if (type === "keydown") await shot(page, "sustain");
          await page.clock.fastForward(advance - 32);
        }
        await page.locator("#results").waitFor();
        assert.equal(
          await page.locator("#results .stats b").nth(2).textContent(),
          "1",
        );
        assert(Number(await page.locator("#results .big").textContent()) > 50);
      }
      await done(page);
    }
    console.log(
      "WebGL unavailable: Canvas fallback and unsupported-renderer error passed",
    );
  }
  async function mobilePlayer() {
    for (const width of [320, 390]) {
      const page = await newPage();
      await page.setViewportSize({ width, height: 844 });
      await stubYouTube(page);
      await page.addInitScript(() => {
        // CDP changes devicePixelRatio but headless Chromium does not send the
        // display-change notification. Deliver it to the registered query.
        const addListener = HTMLCanvasElement.prototype.addEventListener;
        HTMLCanvasElement.prototype.addEventListener = function (
          type: string,
          listener: EventListenerOrEventListenerObject,
          options?: boolean | AddEventListenerOptions,
        ) {
          if (type === "click" && this.id === "highway") {
            const data = document.documentElement.dataset;
            data.sessionCount = String(Number(data.sessionCount ?? 0) + 1);
          }
          return addListener.call(this, type, listener, options);
        };
        const match = window.matchMedia.bind(window);
        window.matchMedia = (query) => {
          const list = match(query);
          if (query.startsWith("(resolution:"))
            window.addEventListener(
              "test:dpr",
              () => list.dispatchEvent(new Event("change")),
              { once: true },
            );
          return list;
        };
        const get = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = new Proxy(get, {
          apply(target, canvas, args) {
            if (canvas.id === "highway" && args[0] === "webgl2") {
              const d = document.documentElement.dataset;
              d.rendererCount = String(Number(d.rendererCount ?? 0) + 1);
            }
            return Reflect.apply(target, canvas, args);
          },
        });
      });
      await page.goto(`${base}/?graphics=gpu`);
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await page.locator("#play").click();
      await phase(page, "playing");
      const iframe = page.locator("iframe#yt");
      const box = await iframe.boundingBox();
      assert(await iframe.isVisible());
      assert(
        box &&
          box.width >= 200 &&
          box.height >= 200 &&
          box.y + box.height > 0 &&
          box.y < 844,
        JSON.stringify(box),
      );
      assert.equal(
        await page.locator("html").getAttribute("data-player-count"),
        "1",
      );
      assert.equal(
        await page.locator("html").getAttribute("data-renderer-count"),
        "1",
      );
      assert.equal(
        await page.locator("html").getAttribute("data-session-count"),
        "1",
      );
      const cdp = await page.context().newCDPSession(page);
      for (const ratio of [2, 1]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width,
          height: 844,
          deviceScaleFactor: ratio,
          mobile: false,
        });
        await page.evaluate(() => window.dispatchEvent(new Event("test:dpr")));
        await page.waitForFunction((ratio) => {
          const c = document.querySelector<HTMLCanvasElement>("#highway");
          return c && c.width === Math.round(c.clientWidth * ratio);
        }, ratio);
      }
      await done(page);
    }
  }
  async function selectionAndPreview() {
    const page = await newPage();
    await stubYouTube(page, true);
    await page.goto(base);
    await page.locator("iframe#yt").waitFor();
    await page.locator('#difficulties [data-diff="expert"]').click();
    await page.locator("#play").click();
    await page.locator('#difficulties [data-diff="easy"]').click();
    await page.evaluate(() => window.dispatchEvent(new Event("test:ready")));
    // Let the pending promise and its React commit complete.
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    assert(await page.locator("#menu").isVisible());
    // The menu opens on a random song; the results must name that one.
    const playing = await page
      .locator("#songList .active")
      .getAttribute("data-song");
    const title = SONGS.find((song) => song.id === playing)?.title;
    // Not Toxicity or Mr. Brightside: the video errors below target those,
    // and must not belong to the solo song.
    const other = playing === "scar-tissue" ? "lovers-rock" : "scar-tissue";
    await page.locator("#play").click();
    await phase(page, "playing");
    await page.evaluate(async (other) => {
      // Another settings consumer can update the selection during play.
      const moduleUrl = "/src/ui/library.ts";
      const { updateSettings } = await import(moduleUrl);
      updateSettings({ difficulty: "expert", songId: other });
      window.dispatchEvent(new Event("test:video-end"));
    }, other);
    await page.locator("#results").waitFor();
    assert.equal(
      await page.locator("#results h2").textContent(),
      `${title} · ${ui.difficulties.easy}`,
    );
    await button(page, ui.menu).click();
    await button(page, ui.multiplayer).click();
    await page.getByLabel(ui.name, { exact: true }).fill("Lia");
    await button(page, ui.create).click();
    await page.evaluate(() => {
      document.documentElement.dataset.rejectCue = "gGdGFtwCNBE";
    });
    // A new room seeds a random song; move off it so the next pick is a change.
    await page.locator(".songpick button.active").waitFor();
    await page.locator('.songpick [data-song="toxicity"]').click();
    await page.getByText(ui.inviteOthers).waitFor();
    await page.locator('.songpick [data-song="mr-brightside"]').click();
    await page
      .locator("#mpStatus.error")
      .filter({ hasText: "Failed to load the video." })
      .waitFor();
    assert(await button(page, ui.start).isDisabled());
    await page.locator('.songpick [data-song="toxicity"]').click();
    await page.getByText(ui.inviteOthers).waitFor();
    await page.evaluate(() =>
      window.dispatchEvent(new Event("test:video-error")),
    );
    await page.locator("#mpStatus.error").waitFor();
    assert(await button(page, ui.start).isDisabled());
    await button(page, ui.solo).click();
    assert.equal(await page.locator("#status").textContent(), "");
    await page.evaluate(() =>
      window.dispatchEvent(
        new CustomEvent("test:video-error", { detail: "4K9yi0jdm4M" }),
      ),
    );
    assert.equal(await page.locator("#status").textContent(), "");
    await page.locator("#play").click();
    await phase(page, "playing");
    await page.evaluate(() =>
      window.dispatchEvent(
        new CustomEvent("test:video-error", { detail: "4K9yi0jdm4M" }),
      ),
    );
    await page.keyboard.press("Escape");
    await page.locator("#pause").waitFor();
    await done(page);
  }
  await softwarePlay();
  await selectionAndPreview();
  await mobilePlayer();
  await recording();
  await multiplayer();
  await rendererFallback();
  await solo();
}
