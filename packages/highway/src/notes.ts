import { Container, MeshSimple, Sprite, Texture } from "pixi.js";
import type { Art } from "./art.ts";
import { CanvasRibbon } from "./canvas-ribbon.ts";
import type { Effects } from "./effects.ts";
import {
  COLORS,
  DisplayPool,
  depthScale,
  itemAt,
  laneX,
  lowerBound,
  POWER,
  type Projection,
  visibleGem,
  windowCapacity,
} from "./layout.ts";
import type { HighwayFrame } from "./types.ts";

const trailColumns = 12;

class TrailMesh extends MeshSimple {
  readonly corners = new Float32Array(8);

  constructor(texture: Texture) {
    const uvs = new Float32Array((trailColumns + 1) * 4);
    const indices = new Uint32Array(trailColumns * 6);
    for (let column = 0; column <= trailColumns; column++) {
      const ratio = column / trailColumns;
      uvs.set([ratio, 0, ratio, 1], column * 4);
      const first = column * 2;
      if (column < trailColumns)
        indices.set(
          [first, first + 2, first + 1, first + 1, first + 2, first + 3],
          column * 6,
        );
    }
    super({ texture, vertices: new Float32Array(uvs.length), uvs, indices });
    this.onRender = null;
  }

  project() {
    const positions = this.vertices;
    const farLeft = itemAt(this.corners, 0),
      nearLeft = itemAt(this.corners, 6);
    const farWidth = itemAt(this.corners, 2) - farLeft,
      nearWidth = itemAt(this.corners, 4) - nearLeft;
    for (let column = 0; column <= trailColumns; column++) {
      const ratio = column / trailColumns;
      positions[column * 4] = farLeft + farWidth * ratio;
      positions[column * 4 + 1] = itemAt(this.corners, 1);
      positions[column * 4 + 2] = nearLeft + nearWidth * ratio;
      positions[column * 4 + 3] = itemAt(this.corners, 5);
    }
    this.geometry.getBuffer("aPosition").update();
  }
}

export class Notes {
  readonly beatsLayer = new Container();
  readonly layer = new Container();
  readonly tails = new Container();
  private readonly heads = this.layer.addChild(new Container());
  private readonly shadows = this.beatsLayer.addChild(new Container());
  private readonly beats = new DisplayPool(() => {
    const line = this.beatsLayer.addChild(new Sprite(Texture.WHITE));
    line.anchor.y = 0.5;
    return line;
  });
  private readonly fretShadows = new DisplayPool(() => {
    const shadow = this.shadows.addChild(new Sprite(Texture.WHITE));
    shadow.tint = 0;
    shadow.anchor.y = 0.5;
    return shadow;
  });
  private readonly markers;
  private barCount = new Uint32Array(0);
  private previousBar = new Float64Array(0);
  private readonly ribbons;
  private readonly gems;
  private notes: HighwayFrame["notes"] | null = null;
  private beatMap: HighwayFrame["beats"] | null = null;
  private speed = 0;
  private ends = new Float64Array(0);
  private overlap = 0;
  private readonly g: Projection;
  private readonly art: Art;
  constructor(g: Projection, art: Art, canvas: boolean) {
    this.markers = new DisplayPool(() => {
      const marker = this.beatsLayer.addChild(new Sprite(art.dot));
      marker.anchor.set(0.5);
      marker.tint = 0xfaf5eb;
      return marker;
    });
    this.ribbons = new DisplayPool(() => {
      if (canvas) return this.tails.addChild(new CanvasRibbon({}));
      return this.tails.addChild(new TrailMesh(itemAt(art.trails, 0)));
    });
    this.g = g;
    this.art = art;
    this.gems = new DisplayPool(() => {
      const view = this.heads.addChild(new Container());
      const halo = view.addChild(new Sprite(art.glow));
      halo.tint = POWER;
      halo.anchor.set(0.5);
      halo.blendMode = "add";
      const head = view.addChild(new Sprite(art.gems[0]));
      head.anchor.set(0.5);
      return Object.assign(view, { halo, head });
    });
  }
  // The contract hands us live NoteStates with immutable chart timings. Size
  // the pools when the chart/speed changes, then reuse them through all seeks.
  private prepare(f: HighwayFrame) {
    const changed = this.notes !== f.notes;
    if (changed) {
      this.notes = f.notes;
      this.ends = new Float64Array(f.notes.length);
      const releases: number[] = [];
      let end = -Infinity;
      for (let i = 0; i < f.notes.length; i++) {
        const n = itemAt(f.notes, i);
        if (n.len > 0) releases.push(n.t + n.len);
        this.ends[i] = end = Math.max(end, n.t + n.len);
      }
      releases.sort((a, b) => a - b);
      let active = 0,
        expired = 0;
      this.overlap = 0;
      for (const n of f.notes) {
        while (expired < releases.length && itemAt(releases, expired) < n.t) {
          active--;
          expired++;
        }
        if (n.len > 0) active++;
        this.overlap = Math.max(this.overlap, active);
      }
    }
    if (changed || this.speed !== f.lookaheadMs) {
      const capacity = windowCapacity(f.notes, f.lookaheadMs * 1.12 + 0.001);
      this.gems.reserve(capacity);
      this.ribbons.reserve(Math.min(f.notes.length, capacity + this.overlap));
    }
    const beatsChanged = this.beatMap !== f.beats;
    if (beatsChanged) {
      this.beatMap = f.beats;
      this.barCount = new Uint32Array(f.beats.length);
      this.previousBar = new Float64Array(f.beats.length);
      let bar = 0,
        previous = -Infinity;
      for (let i = 0; i < f.beats.length; i++) {
        const beat = itemAt(f.beats, i);
        if (!beat.bar) continue;
        this.barCount[i] = ++bar;
        this.previousBar[i] = previous;
        previous = beat.t;
      }
    }
    if (beatsChanged || this.speed !== f.lookaheadMs) {
      const capacity = windowCapacity(f.beats, f.lookaheadMs * 1.05 + 0.001);
      this.beats.reserve(capacity);
      this.fretShadows.reserve(capacity);
      // +2: the double inlay of the first bar beyond the window.
      this.markers.reserve(capacity * 2 + 2);
    }
    this.speed = f.lookaheadMs;
  }

  /** Fret inlay for the bar line at beat `i`, centred in the bar it closes. */
  private drawInlay(i: number, t: number, time: number, speed: number) {
    const bar = itemAt(this.barCount, i);
    if (bar % 2 !== 0) return;
    const mid = ((itemAt(this.previousBar, i) + t) / 2 - time) / speed;
    if (mid <= -0.05 || mid > 1) return;
    const g = this.g,
      scale = depthScale(mid),
      double = bar % 8 === 0,
      radius = g.halfW * 0.045 * scale,
      alpha = 0.3 * Math.min(1, (1 - mid) * 4);
    for (let j = 0; j < (double ? 2 : 1); j++) {
      const marker = this.markers.take();
      marker.position.set(g.x(scale, double ? j * 0.4 - 0.2 : 0), g.y(scale));
      marker.setSize(radius * 2, radius);
      marker.alpha = alpha;
    }
  }

  draw(f: HighwayFrame, effects: Effects) {
    this.prepare(f);
    const g = this.g,
      time = f.songTimeMs,
      speed = Math.max(0.001, f.lookaheadMs);
    for (
      let i = lowerBound(f.beats, time - speed * 0.05);
      i < f.beats.length;
      i++
    ) {
      const b = itemAt(f.beats, i),
        z = (b.t - time) / speed;
      if (z > 1) {
        // A fret inlay sits halfway between two bar lines, so it reaches the
        // horizon before the bar line that owns it. Draw the first bar line's
        // inlay beyond the window too, or it pops in mid-highway.
        if (!b.bar) continue;
        this.drawInlay(i, b.t, time, speed);
        break;
      }
      const s = depthScale(z),
        line = this.beats.take();
      line.position.set(g.x(s, -1), g.y(s));
      const width = 2 * g.halfW * s;
      const fade = Math.min(1, (1 - z) * 4);
      line.setSize(width, b.bar ? 2.2 * s + 0.5 : 1);
      line.tint = b.bar ? 0xe4e4e7 : 0xffdcbe;
      line.alpha = (b.bar ? 0.62 : 0.2) * fade;
      if (!b.bar) continue;
      const shadow = this.fretShadows.take();
      shadow.position.set(line.x, line.y + 1.5 * s);
      shadow.setSize(width, 3 * s + 1);
      shadow.alpha = fade * 0.5;
      this.drawInlay(i, b.t, time, speed);
    }
    this.beats.finish();
    this.fretShadows.finish();
    this.markers.finish();
    if (f.mode === "play") {
      // Prefix maximum end times keep long sustains visible past any number
      // of newer notes. Binary search works after seeks in either direction.
      let lo = 0,
        hi = this.ends.length;
      while (lo < hi) {
        const m = (lo + hi) >>> 1;
        if (itemAt(this.ends, m) < time) lo = m + 1;
        else hi = m;
      }
      const first = lowerBound(f.notes, time - 0.12 * speed);
      let end = first;
      while (end < f.notes.length && itemAt(f.notes, end).t <= time + speed)
        end++;
      for (let i = lo; i < end; i++) {
        const n = itemAt(f.notes, i);
        if (
          n.len <= 0 ||
          n.t + n.len < time ||
          n.status === "missed" ||
          (n.status === "hit" && !n.held)
        )
          continue;
        const near = n.held ? 1 : depthScale(Math.max(0, (n.t - time) / speed));
        const far = depthScale(Math.min(1, (n.t + n.len - time) / speed));
        const tail = this.ribbons.take(),
          v = tail instanceof TrailMesh ? tail.corners : tail.vertices,
          x = laneX(n.lane);
        const width = n.held ? 0.073 : 0.049;
        v[0] = g.x(far, x - width);
        v[1] = g.y(far);
        v[2] = g.x(far, x + width);
        v[3] = v[1];
        v[4] = g.x(near, x + width);
        v[5] = g.y(near);
        v[6] = g.x(near, x - width);
        v[7] = v[5];
        // Under power the tail turns blue along with its gem.
        const power = f.stats.powerActive;
        if (tail instanceof TrailMesh) {
          tail.texture = itemAt(
            this.art.trails,
            (power ? COLORS.length : n.lane) + (n.held ? COLORS.length + 1 : 0),
          );
          tail.project();
        } else {
          tail.tint = power ? POWER : COLORS[n.lane];
          tail.held = n.held;
        }
        tail.alpha =
          n.held && !effects.reducedMotion
            ? 0.94 + 0.06 * Math.sin(f.nowMs / 39)
            : 1;
        if (n.held) effects.sustain(n.lane, f);
      }
      const pulse = effects.reducedMotion
        ? 0.5
        : 0.5 + 0.5 * Math.sin(f.nowMs / 120);
      for (let i = end - 1; i >= first; i--) {
        const n = itemAt(f.notes, i),
          z = (n.t - time) / speed;
        if (!visibleGem(n, z)) continue;
        const s = depthScale(z),
          r = g.halfW * 0.143 * s;
        const star =
          n.status !== "missed" &&
          n.starPhrase !== null &&
          !f.phrases[n.starPhrase]?.failed;
        const view = this.gems.take();
        view.alpha =
          z < 0 ? Math.max(0, 1 + z * 44) : Math.min(1, (1 - z) * 12);
        view.position.set(g.x(s, laneX(n.lane)), g.y(s));
        // While power is active every note turns the same bright blue.
        const power = f.stats.powerActive && n.status !== "missed";
        view.head.texture = power
          ? this.art.powerGem
          : star
            ? itemAt(this.art.stars, n.lane)
            : itemAt(this.art.gems, n.status === "missed" ? 5 : n.lane);
        view.head.scale.set(r / 48);
        view.halo.visible = star || power;
        if (star || power) {
          view.halo.setSize(r * (3.4 + pulse), r * (2.5 + pulse));
          view.halo.alpha = 0.5 + 0.3 * pulse;
        }
      }
    }
    this.ribbons.finish();
    this.gems.finish();
  }
}
