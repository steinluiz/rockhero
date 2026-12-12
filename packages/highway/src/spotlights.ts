import { Container, Graphics, Sprite, Texture } from "pixi.js";
import { depthScale, itemAt, type Projection } from "./layout.ts";
import { HighwayUnsupportedError } from "./renderer.ts";

/** Combo thresholds: each one switches on more lights. */
export const SPOTLIGHT_LEVELS = [
  { combo: 200, lights: [0, 1, 2, 3], speed: 2.1, alternate: false },
  { combo: 100, lights: [0, 3], speed: 1, alternate: false },
  // One side light at a time, swapping left and right every sweep.
  { combo: 50, lights: [0, 3], speed: 1, alternate: true },
] as const;

/**
 * Stage rigs: where each light hangs (fraction of the width), its gel, and its
 * rest angle. The beam hangs from its top, so a negative tilt aims it right.
 */
const RIGS = [
  { x: 0.1, tilt: -0.32, color: 0xff4fd8, phase: 0 },
  { x: 0.36, tilt: -0.12, color: 0x4fd8ff, phase: 2.1 },
  { x: 0.64, tilt: 0.12, color: 0xffb347, phase: 4.2 },
  { x: 0.9, tilt: 0.32, color: 0xb98cff, phase: 1.3 },
] as const;

const SWING = 0.38; // radians either side of the rest angle
const RATE = 0.0011; // radians of phase per ms at speed 1
const ALPHA = 0.42;
const FADE_MS = 450;

/** Which lights are on, and how fast they sweep, for a combo. */
export function spotlightLevel(combo: number) {
  return SPOTLIGHT_LEVELS.find((level) => combo >= level.combo) ?? null;
}

/** Soft cone, narrow at the lamp (top) and wide and faint at the far end. */
function beamTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 512;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new HighwayUnsupportedError();
  ctx.globalCompositeOperation = "lighter";
  // Stacked cones of falling width blur the edges the same in every browser.
  const layers = 10;
  for (let k = 0; k < layers; k++) {
    const spread = 1 - k / layers;
    const fade = ctx.createLinearGradient(0, 0, 0, canvas.height);
    fade.addColorStop(0, "rgba(255,255,255,0.16)");
    fade.addColorStop(0.55, "rgba(255,255,255,0.06)");
    fade.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = fade;
    ctx.beginPath();
    ctx.moveTo(64 - 5 * spread, 0);
    ctx.lineTo(64 + 5 * spread, 0);
    ctx.lineTo(64 + 63 * spread, canvas.height);
    ctx.lineTo(64 - 63 * spread, canvas.height);
    ctx.fill();
  }
  return Texture.from(canvas);
}

/** How far past the outer rail (in px) the beams stay dark, for its glow. */
const RAIL_CLEARANCE = 12;

/**
 * Stage spotlights that sweep the backdrop while the combo is high. They never
 * light the neck: `mask` is the screen minus the neck's outline, and belongs in
 * the neck's container so it follows the neck when a hit punches it. It is one
 * polygon notched up from below rather than a rect with a `cut()` hole: neither
 * the GPU stencil nor Canvas2D clip honours that hole, so the beams lit the neck.
 */
export class Spotlights {
  readonly layer = new Container();
  readonly mask = new Graphics();
  private readonly texture = beamTexture();
  private readonly beams: Sprite[];
  private readonly glows: number[] = RIGS.map(() => 0);
  private width = 1;
  private height = 1;
  private phase = 0;
  private last = -Infinity;

  constructor() {
    this.beams = RIGS.map((rig) => {
      const beam = this.layer.addChild(new Sprite(this.texture));
      beam.anchor.set(0.5, 0);
      beam.tint = rig.color;
      beam.blendMode = "add";
      beam.visible = false;
      return beam;
    });
    this.layer.mask = this.mask;
  }

  resize(w: number, h: number, g: Projection) {
    this.width = w;
    this.height = h;
    // The neck's sides are straight lines from its far end to past the bottom
    // of the screen; extend them to well below it. depthScale flips sign at
    // z = -1/2.4, so stay above that or the outline turns inside out.
    const far = depthScale(1),
      near = depthScale(-0.3);
    const top = g.y(far) - RAIL_CLEARANCE,
      bottom = g.y(near);
    const halfTop = g.halfW * far * 1.026 + RAIL_CLEARANCE,
      halfBottom = g.halfW * near * 1.026 + RAIL_CLEARANCE;
    this.mask
      .clear()
      .poly([
        -w,
        -h,
        w * 2,
        -h,
        w * 2,
        bottom,
        g.cx + halfBottom,
        bottom,
        g.cx + halfTop,
        top,
        g.cx - halfTop,
        top,
        g.cx - halfBottom,
        bottom,
        -w,
        bottom,
      ])
      .fill(0xffffff);
  }

  draw(nowMs: number, combo: number, idle: boolean, still: boolean) {
    const elapsed = Math.min(100, Math.max(0, nowMs - this.last));
    this.last = nowMs;
    const level = idle ? null : spotlightLevel(combo);
    if (!still) this.phase += elapsed * RATE * (level?.speed ?? 1);
    let lit: readonly number[] = level?.lights ?? [];
    if (level?.alternate) {
      const sweep = Math.floor(this.phase / (Math.PI * 2));
      lit = [itemAt(lit, sweep % lit.length)];
    }
    const step = elapsed / FADE_MS;
    for (const [i, rig] of RIGS.entries()) {
      const beam = itemAt(this.beams, i);
      const on = lit.includes(i);
      const glow = Math.min(
        1,
        Math.max(0, itemAt(this.glows, i) + (on ? step : -step)),
      );
      this.glows[i] = glow;
      beam.visible = glow > 0;
      if (!beam.visible) continue;
      const length = this.height * 1.2;
      beam.setSize(length * 0.55, length);
      beam.position.set(this.width * rig.x, -this.height * 0.04);
      beam.rotation = rig.tilt + SWING * Math.sin(this.phase + rig.phase);
      beam.alpha = ALPHA * glow;
    }
  }

  /** The layer and mask go with the stage; only the texture is ours. */
  destroy() {
    this.texture.destroy(true);
  }
}
