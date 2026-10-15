/**
 * Display effects (docs/ALGORITHM.md §10): a post pass over the composed output that makes the frame
 * look like it is shown on a display: bloom, scanlines, CRT curvature and phosphor persistence.
 * DOM-free and normative; the GPU passes (gl/display.ts) take their constants and kernels from here,
 * and the CPU fallback engine and the unit tests run the reference below.
 *
 * Every size is in frame px, the grid's own raster at scale 1 (cols·cellW × rows·cellH), or in text
 * rows, never in screen px, so the preview at any zoom and every export scale show the same picture.
 * Light is processed in linear sRGB with premultiplied alpha.
 *
 * Public API
 *   EffectSettings, effectSettings(params, animated)  the sliders resolved to the pass's constants
 *   effectsActive(settings)              whether the pass runs at all (with every effect off it does not)
 *   SCANLINES_PER_ROW, scanline(y0, y1, period, strength)   box-filtered scanline factor
 *   FrameSize, warp, unwarp, warpBounds, screenDistance, vignette   curvature: output → source position
 *                                        and back, what an output rectangle reads, the rounded screen
 *                                        edge and the vignette
 *   afterglowDecay(dtMs, tauMs)          persistence: exp(−Δt / τ)
 *   AfterglowClock                       which frames a persistence history holds (both engines)
 *   bloomShare(brightness), BLOOM_THRESHOLD, BLOOM_KNEE   how much of a pixel's light glows
 *   bloomLevels(w, h), DOWNSAMPLE_KERNEL, UPSAMPLE_EVEN, UPSAMPLE_ODD, bloomNorm(levels, spread)
 *   srgbToLinear(c), linearToSrgb(l), AFTERGLOW_ROUNDING
 *   CPU reference: foldAfterglow, bloomCpu, displayCpu
 */
import type { RenderParams } from './types';
import type { Rgb } from './color';

// ------------------------------------------------------------------------------------------------
// Settings

/** Scanlines per text row: they align with the rows at any line height. */
export const SCANLINES_PER_ROW = 3;
/** Darkening between the beams at scanlines = 1. */
const SCANLINE_DEPTH = 0.75;
/** Glow gain at bloom = 1. */
const BLOOM_GAIN = 1.2;
/** Weight of each wider bloom level at radius 0 and 1. */
const SPREAD = [0.15, 0.7] as const;
/**
 * Light above the paper glows in full only above this brightness (linear, its brightest channel),
 * through a soft knee this wide, so bright glyphs glow while dim ones and a page dense with faint
 * glyphs stay crisp.
 */
export const BLOOM_THRESHOLD = 0.2;
export const BLOOM_KNEE = 0.15;
/** Barrel distortion k at curvature = 1. */
const CURVE_MAX = 0.24;
/** Corner radius as a share of the half diagonal, at a trace of curvature and at 1. */
const CORNER = [0.012, 0.045] as const;
/** Vignette exponent at curvature = 1. */
const VIGNETTE_MAX = 0.32;

export interface EffectSettings {
  /** Glow gain (0 = off) and the weight of each wider bloom level (bloom radius). */
  glow: number;
  spread: number;
  /** Darkening between scanlines (0 = off). */
  scanlines: number;
  /** Barrel distortion k (0 = off); corner radius as a share of the half diagonal; vignette exponent. */
  curve: number;
  corner: number;
  vignette: number;
  /** Afterglow time constant in ms (0 = off; always off for stills). */
  persistence: number;
}

export function effectSettings(params: Pick<RenderParams, 'bloom' | 'bloomRadius' | 'scanlines' | 'curvature' | 'persistence'>, animated: boolean): EffectSettings {
  const c = params.curvature;
  return {
    glow: BLOOM_GAIN * params.bloom,
    spread: SPREAD[0] + (SPREAD[1] - SPREAD[0]) * params.bloomRadius,
    scanlines: SCANLINE_DEPTH * params.scanlines,
    curve: CURVE_MAX * c,
    corner: c > 0 ? CORNER[0] + (CORNER[1] - CORNER[0]) * c : 0,
    vignette: VIGNETTE_MAX * c,
    persistence: animated ? params.persistence : 0,
  };
}

/** With every effect off the pass is skipped and every output is exactly what it is without effects. */
export function effectsActive(s: EffectSettings): boolean {
  return s.glow > 0 || s.scanlines > 0 || s.curve > 0 || s.persistence > 0;
}

// ------------------------------------------------------------------------------------------------
// Scanlines

/**
 * Mean over [y0, y1] (frame px) of the scanline factor 1 − strength·(1 + cos 2πy/P)/2: a beam in the
 * middle of every period P, the darkest gap on its edges, so with P = cellH / SCANLINES_PER_ROW the
 * gaps fall on the row boundaries. Box-filtered exactly (mean of the cosine: cos(ω·mid)·sinc), so an
 * output pixel of any size shows the true average and minified previews never alias.
 */
export function scanline(y0: number, y1: number, period: number, strength: number): number {
  const w = (2 * Math.PI) / period;
  const mid = (y0 + y1) / 2;
  const a = (w * (y1 - y0)) / 2;
  const sinc = a < 1e-4 ? 1 - (a * a) / 6 : Math.sin(a) / a;
  const phase = mid - period * Math.floor(mid / period);
  return 1 - strength * 0.5 * (1 + Math.cos(w * phase) * sinc);
}

// ------------------------------------------------------------------------------------------------
// Curvature

export interface FrameSize {
  width: number;
  height: number;
}

/**
 * Barrel distortion: the source position (frame px) an output position shows. With d the offset
 * from the centre in half diagonals, x is pushed out by k·d_y² and y by k·d_x² (Lottes' CRT warp in
 * isotropic units), so the screen touches the frame at the middle of each edge, its corners bend
 * inward and a wide frame bows more along its long edges, as a curved tube face does.
 */
export function warp(x: number, y: number, frame: FrameSize, k: number): [number, number] {
  const cx = frame.width / 2;
  const cy = frame.height / 2;
  const r = Math.hypot(cx, cy);
  const dx = (x - cx) / r;
  const dy = (y - cy) / r;
  return [cx + dx * (1 + k * dy * dy) * r, cy + dy * (1 + k * dx * dx) * r];
}

/** The output position that shows source position (x, y): warp's inverse (a contraction; converges in a few steps). */
export function unwarp(x: number, y: number, frame: FrameSize, k: number): [number, number] {
  const cx = frame.width / 2;
  const cy = frame.height / 2;
  const r = Math.hypot(cx, cy);
  const sx = (x - cx) / r;
  const sy = (y - cy) / r;
  let dx = sx;
  let dy = sy;
  for (let i = 0; i < 24; i++) {
    const nx = sx / (1 + k * dy * dy);
    const ny = sy / (1 + k * dx * dx);
    const done = Math.abs(nx - dx) < 1e-12 && Math.abs(ny - dy) < 1e-12;
    dx = nx;
    dy = ny;
    if (done) break;
  }
  return [cx + dx * r, cy + dy * r];
}

/**
 * Bounding box [x0, y0, x1, y1] (frame px) of the source positions the output rectangle shows. Along
 * an edge one coordinate of the warp is linear and the other is extreme at the frame's centre line,
 * so the corners and the edges' crossings of those lines bound it exactly.
 */
export function warpBounds(x0: number, y0: number, x1: number, y1: number, frame: FrameSize, k: number): [number, number, number, number] {
  if (k === 0) return [x0, y0, x1, y1];
  const cx = frame.width / 2;
  const cy = frame.height / 2;
  const points: [number, number][] = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]];
  if (cx > x0 && cx < x1) points.push([cx, y0], [cx, y1]);
  if (cy > y0 && cy < y1) points.push([x0, cy], [x1, cy]);
  const box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    const [qx, qy] = warp(x, y, frame, k);
    box[0] = Math.min(box[0], qx);
    box[1] = Math.min(box[1], qy);
    box[2] = Math.max(box[2], qx);
    box[3] = Math.max(box[3], qy);
  }
  return box;
}

/** Signed distance (frame px, negative inside) from a source position to the frame rectangle with rounded corners. */
export function screenDistance(x: number, y: number, frame: FrameSize, radius: number): number {
  const hx = frame.width / 2;
  const hy = frame.height / 2;
  const ax = Math.abs(x - hx) - (hx - radius);
  const ay = Math.abs(y - hy) - (hy - radius);
  return Math.hypot(Math.max(ax, 0), Math.max(ay, 0)) + Math.min(Math.max(ax, ay), 0) - radius;
}

/** Brightness falloff towards the screen edges: (16·u·v·(1−u)·(1−v))^exponent, 1 in the centre. */
export function vignette(x: number, y: number, frame: FrameSize, exponent: number): number {
  const u = Math.min(1, Math.max(0, x / frame.width));
  const v = Math.min(1, Math.max(0, y / frame.height));
  return Math.pow(16 * u * (1 - u) * v * (1 - v), exponent);
}

// ------------------------------------------------------------------------------------------------
// Persistence

/** Share of the previous frames' light left after dtMs: exp(−Δt / τ), so the trail looks the same at any frame rate. */
export function afterglowDecay(dtMs: number, tauMs: number): number {
  return tauMs > 0 && dtMs > 0 ? Math.exp(-dtMs / tauMs) : 0;
}

/**
 * The afterglow history is stored as 8-bit sRGB-encoded premultiplied colour, rounded down (with this
 * slack for float error), so a decaying trail always steps down to nothing instead of sticking at a
 * low value that rounds back up every frame.
 */
export const AFTERGLOW_ROUNDING = 0.02;

/**
 * Which frames an afterglow history holds: the frame on show and the one before it. Both engines
 * keep their two history buffers in step with it.
 */
export class AfterglowClock {
  hasCurrent = false;
  hasPrevious = false;
  private time: number | null = null;
  private previousTime: number | null = null;
  private serial = -1;

  /**
   * Brings the clock to the frame on show: `serial` changes with every frame set, `time` is its media
   * time in seconds. A later frame makes the current one the previous one (`advanced`: the caller
   * swaps its buffers); the same moment again (a re-render, or a recorder and the preview setting the
   * same frame) keeps the previous frame; anything else (no time, a jump back) starts afresh. Returns
   * how much of the previous frame's light is left (0: none to show).
   */
  step(serial: number, time: number | undefined, tauMs: number): { advanced: boolean; decay: number } {
    let advanced = false;
    const t = time ?? null;
    if (serial !== this.serial) {
      if (this.hasCurrent && t !== null && this.time !== null && t > this.time) {
        advanced = true;
        this.previousTime = this.time;
        this.hasPrevious = true;
      } else if (!(this.hasCurrent && t !== null && t === this.time)) {
        this.hasPrevious = false;
      }
      this.serial = serial;
      this.time = t;
    }
    this.hasCurrent = true;
    return { advanced, decay: this.hasPrevious ? afterglowDecay((this.time! - this.previousTime!) * 1000, tauMs) : 0 };
  }

  /** The frame on show keeps no afterglow of earlier ones (playback paused); returns whether it had one. */
  clear(): boolean {
    const had = this.hasPrevious;
    this.hasPrevious = false;
    return had;
  }

  /** Forget every frame (seek, new media, new settings). */
  reset(): void {
    this.hasCurrent = false;
    this.hasPrevious = false;
    this.time = null;
    this.previousTime = null;
    this.serial = -1;
  }
}

// ------------------------------------------------------------------------------------------------
// Bloom

/** Levels of the mip chain, from half the frame size down; each level is about twice as wide a glow. */
const BLOOM_LEVELS = 6;

/** Sizes of bloom levels 1..N (level 0 is the frame): each half the previous, rounded up. */
export function bloomLevels(width: number, height: number): FrameSize[] {
  const out: FrameSize[] = [];
  let w = width;
  let h = height;
  while (out.length < BLOOM_LEVELS && w >= 4 && h >= 4) {
    w = Math.ceil(w / 2);
    h = Math.ceil(h / 2);
    out.push({ width: w, height: h });
  }
  return out;
}

/**
 * Downsample filter (Jimenez's 13 taps, as in LearnOpenGL's physically based bloom) written out as
 * the 6 × 6 texel weights it applies: target texel i reads source texels 2i − 2 … 2i + 3 per axis
 * (row-major, edges clamped). Thirteen 2 × 2 box averages, weighted 1/8 at the centre and the four
 * inner diagonals, 1/16 on the axes and 1/32 at the outer corners, so a bright texel cannot flicker
 * between levels as it moves.
 */
export const DOWNSAMPLE_KERNEL: Float32Array = (() => {
  const boxes: [number, number, number][] = [[0, 0, 0.125]];
  for (const sx of [-2, 2]) for (const sy of [-2, 2]) boxes.push([sx, sy, 0.03125]);
  for (const [sx, sy] of [[0, -2], [0, 2], [-2, 0], [2, 0]]) boxes.push([sx, sy, 0.0625]);
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) boxes.push([sx, sy, 0.125]);
  const k = new Float32Array(36);
  // A tap at offset o covers source texels o and o + 1 (relative to 2i) on each axis.
  for (const [ox, oy, w] of boxes) {
    for (let y = oy; y <= oy + 1; y++) for (let x = ox; x <= ox + 1; x++) k[(y + 2) * 6 + (x + 2)] += w / 4;
  }
  return k;
})();

/**
 * Upsample filter: a 3 × 3 tent over the coarser level, sampled bilinearly at the finer texel's
 * centre, per axis 4 coarse texels. Even fine texels 2j read j − 2 … j + 1, odd ones j − 1 … j + 2.
 */
export const UPSAMPLE_EVEN = [1 / 16, 5 / 16, 7 / 16, 3 / 16] as const;
export const UPSAMPLE_ODD = [3 / 16, 7 / 16, 5 / 16, 1 / 16] as const;

/** The share of a pixel's light above the paper that glows, from its brightest channel (BLOOM_THRESHOLD). */
export function bloomShare(brightness: number): number {
  const knee = Math.min(2 * BLOOM_KNEE, Math.max(0, brightness - BLOOM_THRESHOLD + BLOOM_KNEE));
  return Math.max((knee * knee) / (4 * BLOOM_KNEE), brightness - BLOOM_THRESHOLD) / Math.max(brightness, 1e-4);
}

/** U₁ = D₁ + s·(D₂ + s·(…)): a flat glow source comes out multiplied by this sum, which the display pass divides out. */
export function bloomNorm(levels: number, spread: number): number {
  let n = 0;
  for (let k = levels - 1; k >= 0; k--) n = 1 + spread * n;
  return n;
}

// ------------------------------------------------------------------------------------------------
// sRGB

export function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function linearToSrgb(l: number): number {
  return l <= 0.0031308 ? 12.92 * l : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
}

// ------------------------------------------------------------------------------------------------
// CPU reference

/** Straight-alpha sRGB RGBA8 pixels, top row first (an engine raster). */
export interface Rgba8Image {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
}

/** Bloom level 1 (the glow the display pass reads): linear RGBA, alpha unused, and the chain's norm. */
export interface BloomImage {
  width: number;
  height: number;
  data: Float32Array;
  norm: number;
}

const SRGB8 = Float32Array.from({ length: 256 }, (_, i) => srgbToLinear(i / 255));

/** Afterglow history entry from premultiplied linear colour (see AFTERGLOW_ROUNDING). */
function encodeAfterglow(c: number): number {
  return Math.floor(Math.min(1, Math.max(0, c)) * 255 + AFTERGLOW_ROUNDING);
}

/**
 * Persistence history for the frame on show: max(frame, decay · previous) per channel, premultiplied
 * linear, stored like AFTERGLOW_ROUNDING says. `image` is the frame at scale 1; `prev` the history of
 * the frame before it (null for the first frame after a reset).
 */
export function foldAfterglow(image: Rgba8Image, prev: Uint8Array | null, decay: number): Uint8Array {
  const n = image.width * image.height;
  const out = new Uint8Array(n * 4);
  const src = image.data;
  for (let i = 0; i < n * 4; i += 4) {
    const a = src[i + 3] / 255;
    for (let c = 0; c < 4; c++) {
      let v = c < 3 ? SRGB8[src[i + c]] * a : a;
      if (prev && decay > 0) v = Math.max(v, decay * (c < 3 ? SRGB8[prev[i + c]] : prev[i + c] / 255));
      out[i + c] = encodeAfterglow(c < 3 ? linearToSrgb(v) : v);
    }
  }
  return out;
}

/**
 * The bloom chain of a frame (scale 1): the light each pixel has above the paper (all of it on a
 * transparent background), downsampled level by level with DOWNSAMPLE_KERNEL and added back up with
 * the upsample tent, each wider level weighted by `spread`. `source` is the frame itself, or the
 * afterglow history when persistence is on (its encoding: premultiplied). Null when the frame is too
 * small for a level.
 */
export function bloomCpu(source: Rgba8Image, encoding: 'straight' | 'afterglow', paper: Rgb | null, spread: number): BloomImage | null {
  const levels = bloomLevels(source.width, source.height);
  if (levels.length === 0) return null;
  const pl = paper ? paper.map((v) => SRGB8[v]) : [0, 0, 0];
  const n = source.width * source.height;
  const glow = new Float32Array(n * 4);
  for (let i = 0; i < n * 4; i += 4) {
    const a = encoding === 'straight' ? source.data[i + 3] / 255 : 1;
    for (let c = 0; c < 3; c++) glow[i + c] = Math.max(SRGB8[source.data[i + c]] * a - pl[c], 0);
    const share = bloomShare(Math.max(glow[i], glow[i + 1], glow[i + 2]));
    for (let c = 0; c < 3; c++) glow[i + c] *= share;
  }
  const down: Float32Array[] = [];
  let prev = glow;
  let pw = source.width;
  let ph = source.height;
  for (const level of levels) {
    const out = new Float32Array(level.width * level.height * 4);
    for (let y = 0; y < level.height; y++) {
      for (let x = 0; x < level.width; x++) {
        const o = (y * level.width + x) * 4;
        for (let ky = 0; ky < 6; ky++) {
          const sy = Math.min(ph - 1, Math.max(0, 2 * y + ky - 2));
          for (let kx = 0; kx < 6; kx++) {
            const sx = Math.min(pw - 1, Math.max(0, 2 * x + kx - 2));
            const w = DOWNSAMPLE_KERNEL[ky * 6 + kx];
            const s = (sy * pw + sx) * 4;
            out[o] += w * prev[s];
            out[o + 1] += w * prev[s + 1];
            out[o + 2] += w * prev[s + 2];
          }
        }
      }
    }
    down.push(out);
    prev = out;
    pw = level.width;
    ph = level.height;
  }
  let up = down[down.length - 1];
  for (let i = levels.length - 2; i >= 0; i--) {
    const { width, height } = levels[i];
    const coarse = levels[i + 1];
    const out = new Float32Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      const wy = y & 1 ? UPSAMPLE_ODD : UPSAMPLE_EVEN;
      const y0 = (y >> 1) - 2 + (y & 1);
      for (let x = 0; x < width; x++) {
        const wx = x & 1 ? UPSAMPLE_ODD : UPSAMPLE_EVEN;
        const x0 = (x >> 1) - 2 + (x & 1);
        const o = (y * width + x) * 4;
        let r = 0;
        let g = 0;
        let b = 0;
        for (let j = 0; j < 4; j++) {
          const cy = Math.min(coarse.height - 1, Math.max(0, y0 + j));
          for (let i2 = 0; i2 < 4; i2++) {
            const cx = Math.min(coarse.width - 1, Math.max(0, x0 + i2));
            const w = wx[i2] * wy[j];
            const s = (cy * coarse.width + cx) * 4;
            r += w * up[s];
            g += w * up[s + 1];
            b += w * up[s + 2];
          }
        }
        out[o] = down[i][o] + spread * r;
        out[o + 1] = down[i][o + 1] + spread * g;
        out[o + 2] = down[i][o + 2] + spread * b;
      }
    }
    up = out;
  }
  return { width: levels[0].width, height: levels[0].height, data: up, norm: bloomNorm(levels.length, spread) };
}

type Texel = (x: number, y: number, out: number[]) => void;

const tap = [0, 0, 0, 0];

/** Bilinear sample at a texel coordinate (texel centres on integers, edges clamped), as the GPU computes it. */
function bilinear(get: Texel, width: number, height: number, tx: number, ty: number, out: number[]): void {
  const x0 = Math.floor(tx);
  const y0 = Math.floor(ty);
  const fx = tx - x0;
  const fy = ty - y0;
  const xa = Math.min(width - 1, Math.max(0, x0));
  const xb = Math.min(width - 1, Math.max(0, x0 + 1));
  const ya = Math.min(height - 1, Math.max(0, y0));
  const yb = Math.min(height - 1, Math.max(0, y0 + 1));
  get(xa, ya, tap);
  for (let c = 0; c < 4; c++) out[c] = (1 - fx) * (1 - fy) * tap[c];
  get(xb, ya, tap);
  for (let c = 0; c < 4; c++) out[c] += fx * (1 - fy) * tap[c];
  get(xa, yb, tap);
  for (let c = 0; c < 4; c++) out[c] += (1 - fx) * fy * tap[c];
  get(xb, yb, tap);
  for (let c = 0; c < 4; c++) out[c] += fx * fy * tap[c];
}

export interface DisplayInput {
  /** The composed frame at the output scale (frame only, no margin), straight sRGB. */
  image: Rgba8Image;
  /** Output px per frame px. */
  scale: number;
  /** The frame at scale 1 and its text row height (cellH), in frame px. */
  frame: FrameSize & { rowHeight: number };
  settings: EffectSettings;
  paper: Rgb;
  transparent: boolean;
  /** The previous frame's afterglow history (scale 1) and how much of it is left, or null. */
  afterglow: { data: Uint8Array; decay: number } | null;
  bloom: BloomImage | null;
}

/**
 * The display pass for every pixel of `image` (§10): curvature picks the source position (outside
 * the rounded screen is paper), then the afterglow, scanlines, glow and vignette apply in linear
 * light. Returns straight sRGB RGBA8 like an engine raster.
 */
export function displayCpu(input: DisplayInput): Uint8ClampedArray<ArrayBuffer> {
  const { image, scale, frame, settings: s, afterglow, bloom } = input;
  const { width, height } = image;
  const out = new Uint8ClampedArray(width * height * 4);
  const period = frame.rowHeight / SCANLINES_PER_ROW;
  const radius = s.corner * Math.hypot(frame.width / 2, frame.height / 2);
  const paper = input.transparent ? [0, 0, 0, 0] : [SRGB8[input.paper[0]], SRGB8[input.paper[1]], SRGB8[input.paper[2]], 1];
  const glow = bloom && s.glow > 0 ? s.glow / bloom.norm : 0;
  const pixel: Texel = (x, y, t) => {
    const i = (y * width + x) * 4;
    const a = image.data[i + 3] / 255;
    t[0] = SRGB8[image.data[i]] * a;
    t[1] = SRGB8[image.data[i + 1]] * a;
    t[2] = SRGB8[image.data[i + 2]] * a;
    t[3] = a;
  };
  const history: Texel = (x, y, t) => {
    const i = (y * frame.width + x) * 4;
    for (let c = 0; c < 3; c++) t[c] = SRGB8[afterglow!.data[i + c]];
    t[3] = afterglow!.data[i + 3] / 255;
  };
  const glowAt: Texel = (x, y, t) => {
    const i = (y * bloom!.width + x) * 4;
    t[0] = bloom!.data[i];
    t[1] = bloom!.data[i + 1];
    t[2] = bloom!.data[i + 2];
    t[3] = 0;
  };
  const c = [0, 0, 0, 0];
  const t = [0, 0, 0, 0];
  const h = 0.5 / scale;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const px = (x + 0.5) / scale;
      const py = (y + 0.5) / scale;
      const [qx, qy] = s.curve > 0 ? warp(px, py, frame, s.curve) : [px, py];
      const mask = s.curve > 0 ? Math.min(1, Math.max(0, 0.5 - screenDistance(qx, qy, frame, radius) * scale)) : 1;
      c.fill(0);
      if (mask > 0) {
        if (s.curve > 0) bilinear(pixel, width, height, qx * scale - 0.5, qy * scale - 0.5, c);
        else pixel(x, y, c);
        if (afterglow && afterglow.decay > 0) {
          bilinear(history, frame.width, frame.height, qx - 0.5, qy - 0.5, t);
          for (let k = 0; k < 4; k++) c[k] = Math.max(c[k], afterglow.decay * t[k]);
        }
        if (s.scanlines > 0) {
          const f = scanline(qy - h, qy + h, period, s.scanlines);
          for (let k = 0; k < 3; k++) c[k] *= f;
        }
        if (glow > 0) {
          bilinear(glowAt, bloom!.width, bloom!.height, qx / 2 - 0.5, qy / 2 - 0.5, t);
          for (let k = 0; k < 3; k++) c[k] += glow * t[k];
          c[3] = Math.min(1, Math.max(c[3], c[0], c[1], c[2]));
        }
        if (s.curve > 0) {
          const v = vignette(qx, qy, frame, s.vignette);
          for (let k = 0; k < 3; k++) c[k] *= v;
        }
      }
      for (let k = 0; k < 4; k++) c[k] = paper[k] + (c[k] - paper[k]) * mask;
      const o = (y * width + x) * 4;
      const a = Math.min(1, Math.max(0, c[3]));
      for (let k = 0; k < 3; k++) out[o + k] = a > 0 ? Math.round(linearToSrgb(Math.min(1, Math.max(0, c[k] / a))) * 255) : 0;
      out[o + 3] = Math.round(a * 255);
    }
  }
  return out;
}
