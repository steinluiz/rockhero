import {
  Container,
  Graphics,
  Sprite,
  Text,
  Texture,
  TilingSprite,
} from "pixi.js";
import type { Art } from "./art.ts";
import { Counter, HUD_FONT, numericAtlas } from "./counter.ts";
import { itemAt, lowerBound, POWER, type Projection } from "./layout.ts";
import type { HighwayFrame, HudText } from "./types.ts";

// No-break spaces keep the gaps between counter words and digits.
export const DEFAULT_HUD_TEXT: HudText = {
  points: "Score",
  combo: "COMBO\u00a0",
  recording: "RECORDING\u00a0·\u00a0",
  recordedNotes: "\u00a0notes",
  recordHelp:
    "Press the keys to the rhythm of the guitar. Hold for a long note. Esc to finish.",
  ad: "(if an ad shows up, the countdown starts after it)",
  retry: "Stuck? Click the highway to start the video.",
  powerActive: "ACTIVE!",
  powerReady: "SPACE",
  waitingPlayers: "Waiting for the other players…",
  loadingVideo: "Loading the video…",
  quit: " (left)",
  digitGroup: ",",
};

const poster = "Anton, Oswald, sans-serif";
// Scripts the marker face lacks (Cyrillic, Japanese) fall back to the UI faces.
const marker = '"Permanent Marker", Oswald, system-ui, sans-serif';
const multiplierFrame = [0, 0, 1, 2, 3, 0, 4, 0, 5];
function setText(label: Text, value: string) {
  if (label.text !== value) label.text = value;
}
function label(
  group: Container,
  text: string,
  x: number,
  y: number,
  size: number,
  weight: "400" | "500" | "600" | "700" | "800" = "600",
  anchor = 0.5,
  fontFamily = HUD_FONT,
) {
  const value = group.addChild(
    new Text({
      text,
      resolution: 2,
      style: {
        fontFamily,
        fontSize: size,
        fontWeight: weight,
        fill: 0xffffff,
      },
    }),
  );
  value.anchor.set(anchor, 0.5);
  value.position.set(x, y);
  return value;
}
function rect(
  group: Container,
  x: number,
  y: number,
  w: number,
  h: number,
  tint: number,
  alpha = 1,
) {
  const r = group.addChild(new Sprite(Texture.WHITE));
  r.position.set(x, y);
  r.setSize(w, h);
  r.tint = tint;
  r.alpha = alpha;
  return r;
}
class PowerRail extends Container {
  private readonly rim = rect(this, -6, 0, 12, 1, 0x897984, 0.6);
  private readonly bed = rect(this, -5, 0, 10, 1, 0x0b0910);
  private readonly fill: Sprite;
  private readonly spark: Sprite;
  private readonly bolt: Sprite;
  private readonly ticks: Sprite[];
  private length = 1;

  constructor(art: Art) {
    super();
    this.rim.anchor.y = this.bed.anchor.y = 1;
    this.fill = this.addChild(new Sprite(art.energy));
    this.fill.anchor.set(0.5, 1);
    this.ticks = Array.from({ length: 5 }, (_, index) => {
      const half = index === 2 ? 10 : 6;
      return rect(this, -half, 0, half * 2, index === 2 ? 3 : 2, 0xcecbcb);
    });
    this.spark = this.addChild(new Sprite(art.glow));
    this.spark.anchor.set(0.5);
    this.spark.tint = POWER;
    this.bolt = this.addChild(new Sprite(art.bolt));
    this.bolt.anchor.set(0.5);
    this.bolt.y = 25;
  }
  place(g: Projection, side: number, scale: number) {
    const run = -side * g.halfW * 0.4 * 1.026;
    const rise = g.strikeY - g.y(0.6);
    this.rotation = Math.atan2(run, rise);
    this.scale.set(scale);
    this.position.set(
      g.x(1, side * 1.026) + side * (8 + 4 * scale),
      g.strikeY - 18 * scale,
    );
    this.length = Math.hypot(run, rise) / scale;
    this.rim.height = this.bed.height = this.length;
    this.ticks.forEach((tick, index) => {
      tick.y = (-this.length * index) / 4;
    });
    this.bolt.rotation = -this.rotation;
    this.bolt.x = side * 9;
  }
  charge(power: number, active: boolean, flash: number) {
    this.fill.height = this.length * power;
    this.fill.visible = this.spark.visible = power > 0;
    this.spark.y = -this.fill.height;
    this.spark.setSize(42 + flash * 64, 18 + flash * 52);
    this.spark.alpha = 0.65 + flash * 0.35;
    this.bolt.tint = active ? 0xffffff : power >= 0.5 ? POWER : 0x918892;
    this.bolt.scale.set(0.74 + flash * 0.33);
    for (let index = 0; index < this.ticks.length; index++) {
      const tick = itemAt(this.ticks, index);
      tick.tint = power > 0 && power >= index / 4 ? 0xebffff : 0x94868a;
    }
  }
}
export class Hud {
  readonly layer = new Container({ isRenderGroup: true });
  private readonly play = this.layer.addChild(new Container());
  private readonly points = this.play.addChild(new Container());
  private readonly score = this.points.addChild(
    new Counter(60, "400", "", "", true, "center", undefined, poster),
  );
  private readonly chain = this.play.addChild(new Container());
  private readonly combo = this.chain.addChild(
    new Counter(
      24,
      "400",
      DEFAULT_HUD_TEXT.combo,
      "",
      false,
      "center",
      undefined,
      poster,
    ),
  );
  private readonly multipliers;
  private readonly mult;
  private lastMultiplier = 1;
  private promotedAt = -Infinity;
  private readonly rails;
  private readonly prompt = label(this.play, "", 0, 0, 25, "400", 0.5, poster);
  private readonly track = rect(this.play, 0, 0, 1, 3, 0xffffff, 0.08);
  private readonly progress;
  private readonly record = this.layer.addChild(new Container());
  private readonly count = this.record.addChild(
    new Counter(
      18,
      "700",
      DEFAULT_HUD_TEXT.recording,
      DEFAULT_HUD_TEXT.recordedNotes,
      false,
      "left",
    ),
  );
  private readonly info = label(this.layer, "", 0, 0, 13);
  private readonly boardAtlas = numericAtlas(13, "600");
  private readonly board = Array.from({ length: 8 }, (_, i) => {
    const row = this.layer.addChild(new Container());
    const name = label(row, "", 0, 75 + i * 42, 14, "600", 1);
    const score = row.addChild(
      new Counter(13, "600", "", "", true, "right", this.boardAtlas),
    );
    score.y = 92 + i * 42;
    score.alpha = 0.5;
    return { row, name, score, lastName: "", status: "" };
  });
  private readonly countdownTextures;
  private readonly countdown;
  private readonly waiting;
  private readonly ad;
  private readonly retry;
  private readonly pointsLabel;
  private readonly recordHelp;
  // Null until the first setText(), so the host's words always apply once.
  private text: HudText | null = null;
  private get words(): HudText {
    return this.text ?? DEFAULT_HUD_TEXT;
  }

  private downbeatAt = -Infinity;
  private section = "";
  private offset: number | null = null;
  private width = 1;
  constructor(art: Art) {
    this.layer.once("destroyed", () => this.boardAtlas.destroy());
    this.progress = this.play.addChild(
      new TilingSprite({ texture: art.progress, width: 1, height: 3 }),
    );
    this.points.rotation = -0.058;
    this.score.skew.x = 0.11;
    this.score.tint = 0xfff9e9;
    this.pointsLabel = label(
      this.points,
      DEFAULT_HUD_TEXT.points,
      0,
      -51,
      24,
      "400",
      0.5,
      marker,
    );
    this.pointsLabel.tint = 0xffd343;
    const underline = this.points.addChild(new Sprite(art.streak));
    underline.anchor.set(0.5);
    underline.y = 43;
    this.multipliers = art.multipliers;
    this.mult = this.chain.addChild(new Sprite(itemAt(this.multipliers, 0)));
    this.mult.anchor.set(0.5);
    this.chain.rotation = -0.045;
    this.combo.position.set(-5, 62);
    this.combo.skew.x = 0.1;
    this.rails = [-1, 1].map((side) => ({
      side,
      rail: this.play.addChild(new PowerRail(art)),
    }));
    this.prompt.skew.x = 0.12;
    this.prompt.tint = POWER;
    this.count.position.set(44, 36);
    this.record.addChild(new Graphics().circle(28, 36, 7).fill(0xef4444));
    this.recordHelp = label(
      this.record,
      DEFAULT_HUD_TEXT.recordHelp,
      20,
      61,
      13,
      "500",
      0,
    );
    this.recordHelp.alpha = 0.6;
    this.info.alpha = 0.45;
    this.countdownTextures = art.countdown;
    this.countdown = this.layer.addChild(new Sprite(itemAt(art.countdown, 3)));
    this.countdown.anchor.set(0.5);
    this.waiting = label(this.layer, "", 0, 0, 18);
    this.waiting.alpha = 0.85;
    this.ad = label(this.layer, DEFAULT_HUD_TEXT.ad, 0, 0, 13, "500");
    this.ad.alpha = 0.5;
    this.retry = label(this.layer, DEFAULT_HUD_TEXT.retry, 0, 0, 14);
    this.retry.tint = 0xfb923c;
  }
  setText(text: HudText) {
    if (text === this.text) return;
    this.text = text;
    setText(this.pointsLabel, text.points);
    setText(this.recordHelp, text.recordHelp);
    setText(this.ad, text.ad);
    setText(this.retry, text.retry);
    this.combo.setAffixes(text.combo, "");
    this.count.setAffixes(text.recording, text.recordedNotes);
    this.score.setSeparator(text.digitGroup);
    for (const row of this.board) row.score.setSeparator(text.digitGroup);
    // Scoreboard names carry the "left" suffix; rebuild them on the next draw.
    for (const row of this.board) row.lastName = "";
  }
  resize(w: number, h: number, g: Projection) {
    this.width = w;
    const compact = w < 660;
    const baseline = h * (compact ? 0.32 : 0.66);
    const room = Math.max(
      1,
      g.cx - g.halfW * (compact ? 0.57 : 0.86) - (compact ? 5 : 28),
    );
    const scale = Math.min(1.35, room / (compact ? 258 : 280), h / 660);
    const inset = Math.min(220 * scale, room * 0.51);
    this.points.scale.set(scale);
    this.points.position.set(room - inset, baseline);
    this.chain.scale.set(Math.min(1.3, scale * 1.12));
    this.chain.position.set(w - room + inset, baseline - 16 * scale);
    const railScale = Math.min(1.3, w / 750, h / 710);
    for (const { rail, side } of this.rails) rail.place(g, side, railScale);
    this.prompt.position.set(
      compact ? w - 56 * railScale : g.x(1, 1.026) + 10 + railScale * 92,
      g.strikeY + (compact ? 54 : 9) * railScale,
    );
    this.prompt.scale.set(railScale);
    this.info.position.set(w / 2, 18);
    this.countdown.position.set(w / 2, h * 0.42);

    this.waiting.position.set(w / 2, h * 0.45 - 6);
    this.ad.position.set(w / 2, h * 0.45 + 19);
    this.retry.position.set(w / 2, h * 0.45 + 49);
    for (const entry of this.board) {
      entry.row.x = w - 12;
      const rowScale = Math.min(1, w / 850, h / (compact ? 1550 : 850));
      entry.row.y = -45 * rowScale;
      entry.row.scale.set(rowScale);
    }
    this.record.scale.set(Math.min(1, w / 430));
    this.track.width = w;
    this.progress.tileScale.x = w / this.progress.texture.width;
  }
  draw(f: HighwayFrame, flash: number, reducedMotion: boolean) {
    const s = f.stats;
    this.play.visible = f.mode === "play";
    this.record.visible = !this.play.visible;
    if (this.play.visible) {
      this.progress.width = this.width * Math.max(0, Math.min(1, f.progress));
      const points = s.score;
      this.score.setValue(points);
      this.score.scale.set(
        points < 1000000 ? 1 : points < 10000000 ? 0.9 : 0.73,
      );
      if (s.multiplier !== this.lastMultiplier) {
        this.promotedAt =
          s.multiplier > this.lastMultiplier ? f.nowMs : -Infinity;
        this.lastMultiplier = s.multiplier;
        this.mult.texture = itemAt(
          this.multipliers,
          multiplierFrame[s.multiplier] ?? 0,
        );
      }
      const kick = reducedMotion
        ? 0
        : Math.max(0, 1 - (f.nowMs - this.promotedAt) / 260);
      this.mult.scale.set(
        (s.multiplier === 1 ? 0.73 : 0.92) + 0.18 * kick * kick,
      );
      this.combo.y = s.multiplier === 1 ? 48 : 59;
      this.combo.setValue(s.combo);
      this.combo.tint = s.powerActive ? POWER : 0xfff9e9;
      const power = Math.max(0, Math.min(1, s.power));
      for (const { rail } of this.rails)
        rail.charge(power, s.powerActive, reducedMotion ? 0 : flash);
      this.prompt.visible = s.powerActive || power >= 0.5;
      setText(
        this.prompt,
        s.powerActive ? this.words.powerActive : this.words.powerReady,
      );
      this.prompt.alpha =
        reducedMotion || s.powerActive
          ? 1
          : 0.86 + 0.14 * Math.sin(f.nowMs / 170);
    } else this.count.setValue(f.recordedCount);
    let index = lowerBound(f.sections, f.songTimeMs);
    while (index < f.sections.length && f.sections[index]?.t === f.songTimeMs)
      index++;
    const section = f.sections[index - 1]?.name ?? "";
    if (this.section !== section || this.offset !== f.offsetLabelMs) {
      this.section = section;
      this.offset = f.offsetLabelMs;
      this.info.text =
        this.offset === null
          ? section
          : `${section}${section ? " · " : ""}offset ${Math.round(this.offset)} ms`;
    }
    for (let i = 0; i < this.board.length; i++) {
      const row = itemAt(this.board, i),
        entry = f.scoreboard?.[i];
      row.row.visible = !!entry;
      if (!entry) continue;
      const status = entry.quit ? this.words.quit : entry.finished ? " ✓" : "";
      if (
        row.lastName !== entry.name ||
        row.status !== status ||
        !row.name.text
      ) {
        row.lastName = entry.name;
        row.status = status;
        row.name.text = `${i + 1}. ${entry.name}${status}`;
      }
      const weight = entry.you ? "700" : "500";
      if (row.name.style.fontWeight !== weight)
        row.name.style.fontWeight = weight;
      row.name.tint = entry.you ? 0xfb923c : 0xffffff;
      row.name.alpha = entry.you ? 1 : 0.75;
      row.score.setValue(entry.score);
    }
    const ready =
      f.phase === "ready" ||
      (f.phase === "countdown" && f.countdownRemainingMs > 3000);
    const loading =
      !ready &&
      f.phase !== "countdown" &&
      (f.phase === "loading" || (f.waiting === true && f.phase !== "starting"));
    this.waiting.visible = ready || loading;
    if (this.waiting.visible)
      setText(
        this.waiting,
        ready ? this.words.waitingPlayers : this.words.loadingVideo,
      );
    this.ad.visible = loading;
    this.retry.visible =
      (f.phase === "loading" || f.waiting === true) &&
      f.loadingElapsedMs > 6000;
    const remaining = f.countdownRemainingMs;
    // The session enters starting/playing on the zero beat. Keep the final
    // word visible briefly while that transition takes place.
    if (f.phase === "countdown") this.downbeatAt = f.nowMs + remaining;
    const sinceDownbeat = f.nowMs - this.downbeatAt;
    const downbeat =
      (f.phase === "starting" || f.phase === "playing") &&
      sinceDownbeat >= 0 &&
      sinceDownbeat < 250;
    this.countdown.visible = (f.phase === "countdown" && !ready) || downbeat;
    if (this.countdown.visible) {
      const seconds = downbeat ? 0 : Math.max(0, remaining) / 1000;
      const pulse = reducedMotion
        ? 1
        : downbeat
          ? 1 - sinceDownbeat / 250
          : seconds % 1;
      this.countdown.texture = itemAt(
        this.countdownTextures,
        Math.ceil(seconds),
      );
      this.countdown.scale.set(
        Math.min(this.width / 480, (100 + 50 * pulse) / 140),
      );
      this.countdown.alpha = 0.7 + 0.3 * pulse;
    }
  }
}
