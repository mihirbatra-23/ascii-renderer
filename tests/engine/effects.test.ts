import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMS } from '../../src/engine/types';
import { affectsAnalysis } from '../../src/engine/gl/params';
import {
  AfterglowClock,
  afterglowDecay,
  bloomCpu,
  bloomLevels,
  bloomNorm,
  bloomShare,
  displayCpu,
  DOWNSAMPLE_KERNEL,
  effectSettings,
  effectsActive,
  foldAfterglow,
  linearToSrgb,
  scanline,
  SCANLINES_PER_ROW,
  screenDistance,
  srgbToLinear,
  unwarp,
  UPSAMPLE_EVEN,
  UPSAMPLE_ODD,
  vignette,
  warp,
  warpBounds,
  type DisplayInput,
  type EffectSettings,
  type Rgba8Image,
} from '../../src/engine/effects';

const OFF: EffectSettings = effectSettings(DEFAULT_PARAMS, true);
const FRAME = { width: 160, height: 96, rowHeight: 16 };
const PAPER: [number, number, number] = [11, 11, 12];

/** A frame of paper with an optional bright rectangle (straight sRGB RGBA8). */
function frame(width: number, height: number, paper = PAPER, rect?: { x: number; y: number; w: number; h: number; rgb: [number, number, number] }, alpha = 255): Rgba8Image {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inside = rect && x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
      data.set([...(inside ? rect.rgb : paper), alpha], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

function display(image: Rgba8Image, settings: Partial<EffectSettings>, extra: Partial<DisplayInput> = {}): Uint8ClampedArray {
  return displayCpu({ image, scale: image.width / FRAME.width, frame: FRAME, settings: { ...OFF, ...settings }, paper: PAPER, transparent: false, afterglow: null, bloom: null, ...extra });
}

const lum = (d: ArrayLike<number>, i: number) => srgbToLinear(d[i] / 255) * 0.2126 + srgbToLinear(d[i + 1] / 255) * 0.7152 + srgbToLinear(d[i + 2] / 255) * 0.0722;

describe('§10 display effects: settings', () => {
  it('are all off by default, and the pass is skipped then', () => {
    expect(effectsActive(OFF)).toBe(false);
    expect(effectsActive(effectSettings({ ...DEFAULT_PARAMS, bloom: 0.01 }, false))).toBe(true);
    // Persistence is a motion effect: a still has no previous frames.
    expect(effectsActive(effectSettings({ ...DEFAULT_PARAMS, persistence: 200 }, false))).toBe(false);
    expect(effectsActive(effectSettings({ ...DEFAULT_PARAMS, persistence: 200 }, true))).toBe(true);
  });

  it('never re-run the analysis', () => {
    for (const key of ['bloom', 'bloomRadius', 'scanlines', 'curvature', 'persistence'] as const) {
      expect(affectsAnalysis(DEFAULT_PARAMS, { ...DEFAULT_PARAMS, [key]: 0.4 }), key).toBe(false);
    }
  });

  it('round-trip sRGB exactly, so a pass that changes nothing returns the frame byte for byte', () => {
    for (let v = 0; v <= 255; v++) expect(Math.round(linearToSrgb(srgbToLinear(v / 255)) * 255)).toBe(v);
    const opaque = frame(FRAME.width, FRAME.height, PAPER, { x: 10, y: 10, w: 30, h: 20, rgb: [230, 228, 223] });
    expect(display(opaque, {})).toEqual(opaque.data);
    const translucent = frame(FRAME.width, FRAME.height, [200, 120, 40], undefined, 77);
    expect(displayCpu({ image: translucent, scale: 1, frame: FRAME, settings: OFF, paper: PAPER, transparent: true, afterglow: null, bloom: null })).toEqual(translucent.data);
  });
});

describe('§10 scanlines', () => {
  const period = FRAME.rowHeight / SCANLINES_PER_ROW;

  it('darken the row boundaries most and leave the beam centres untouched', () => {
    expect(scanline(0, 0, period, 0.6)).toBeCloseTo(0.4, 10);
    expect(scanline(period / 2, period / 2, period, 0.6)).toBeCloseTo(1, 10);
    expect(scanline(FRAME.rowHeight * 3, FRAME.rowHeight * 3, period, 0.6)).toBeCloseTo(0.4, 6);
  });

  it('are box-filtered exactly over the pixel footprint', () => {
    const numeric = (y0: number, y1: number) => {
      let s = 0;
      const n = 4000;
      for (let i = 0; i < n; i++) s += scanline(y0 + ((i + 0.5) * (y1 - y0)) / n, y0 + ((i + 0.5) * (y1 - y0)) / n, period, 0.5);
      return s / n;
    };
    for (const [y0, y1] of [[0, 1], [3.2, 4.1], [10, 10.25], [7, 9.5]]) expect(scanline(y0, y1, period, 0.5)).toBeCloseTo(numeric(y0, y1), 5);
    // A footprint of whole periods (a minified preview) sees the mean darkening.
    expect(scanline(1, 1 + 2 * period, period, 0.5)).toBeCloseTo(0.75, 10);
  });

  it('keep the same pattern in frame px at every scale', () => {
    const image1 = frame(FRAME.width, FRAME.height, [200, 200, 200]);
    const image4 = frame(FRAME.width * 4, FRAME.height * 4, [200, 200, 200]);
    const one = display(image1, { scanlines: 0.5 });
    const four = display(image4, { scanlines: 0.5 });
    // Each scale-1 pixel is the mean of the 4 × 4 block it becomes at 4× (in linear light).
    for (const y of [0, 2, 5, 9]) {
      let mean = 0;
      for (let k = 0; k < 4; k++) mean += lum(four, (4 * y + k) * FRAME.width * 16);
      expect(lum(one, y * FRAME.width * 4)).toBeCloseTo(mean / 4, 2);
    }
  });
});

describe('§10 curvature', () => {
  const k = effectSettings({ ...DEFAULT_PARAMS, curvature: 1 }, false).curve;

  it('keeps the centre and the middle of each edge, and bends the corners in', () => {
    expect(warp(80, 48, FRAME, k)).toEqual([80, 48]);
    const [lx, ly] = warp(0, 48, FRAME, k);
    expect(lx).toBeCloseTo(0, 10);
    expect(ly).toBeCloseTo(48, 10);
    const [tx, ty] = warp(80, 0, FRAME, k);
    expect(tx).toBeCloseTo(80, 10);
    expect(ty).toBeCloseTo(0, 10);
    // The output corner shows a point outside the frame: the screen's corners are rounded off.
    const [cx, cy] = warp(0, 0, FRAME, k);
    expect(cx).toBeLessThan(0);
    expect(cy).toBeLessThan(0);
    expect(warp(31.5, 70.25, FRAME, 0)).toEqual([31.5, 70.25]);
  });

  it('is undone by unwarp everywhere on the frame', () => {
    for (let y = -4; y <= FRAME.height + 4; y += 7.3) {
      for (let x = -4; x <= FRAME.width + 4; x += 9.1) {
        const [qx, qy] = warp(x, y, FRAME, k);
        const [px, py] = unwarp(qx, qy, FRAME, k);
        expect(px).toBeCloseTo(x, 8);
        expect(py).toBeCloseTo(y, 8);
      }
    }
  });

  it('bounds exactly what an output rectangle reads (export tiles and the preview region)', () => {
    for (const [x0, y0, x1, y1] of [[0, 0, 160, 96], [10, 5, 60, 40], [70, 30, 150, 90], [0, 60, 30, 96]]) {
      const [bx0, by0, bx1, by1] = warpBounds(x0, y0, x1, y1, FRAME, k);
      let min = [Infinity, Infinity];
      let max = [-Infinity, -Infinity];
      for (let j = 0; j <= 40; j++) {
        for (let i = 0; i <= 40; i++) {
          const [qx, qy] = warp(x0 + ((x1 - x0) * i) / 40, y0 + ((y1 - y0) * j) / 40, FRAME, k);
          min = [Math.min(min[0], qx), Math.min(min[1], qy)];
          max = [Math.max(max[0], qx), Math.max(max[1], qy)];
        }
      }
      expect(bx0).toBeCloseTo(min[0], 6);
      expect(by0).toBeCloseTo(min[1], 6);
      expect(bx1).toBeCloseTo(max[0], 6);
      expect(by1).toBeCloseTo(max[1], 6);
    }
    expect(warpBounds(3, 4, 50, 60, FRAME, 0)).toEqual([3, 4, 50, 60]);
  });

  it('fills what lies outside the rounded screen with paper, and darkens towards the edges', () => {
    const s = effectSettings({ ...DEFAULT_PARAMS, curvature: 1 }, false);
    const out = display(frame(FRAME.width, FRAME.height, PAPER, { x: 0, y: 0, w: 160, h: 96, rgb: [240, 240, 240] }), s);
    expect([...out.slice(0, 4)]).toEqual([...PAPER, 255]);
    const centre = ((48 * FRAME.width) + 80) * 4;
    expect(out[centre]).toBe(240);
    expect(out[(48 * FRAME.width + 2) * 4]).toBeLessThan(out[(48 * FRAME.width + 40) * 4]);
    expect(screenDistance(80, 48, FRAME, 4)).toBeLessThan(0);
    expect(screenDistance(-1, 48, FRAME, 4)).toBeCloseTo(1, 10);
    expect(vignette(80, 48, FRAME, 0.3)).toBeCloseTo(1, 10);
    expect(vignette(8, 48, FRAME, 0.3)).toBeLessThan(vignette(40, 48, FRAME, 0.3));
  });
});

describe('§10 bloom', () => {
  it('uses filters that keep a flat glow flat', () => {
    expect(DOWNSAMPLE_KERNEL.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 7);
    for (let y = 0; y < 6; y++) for (let x = 0; x < 6; x++) expect(DOWNSAMPLE_KERNEL[y * 6 + x]).toBeCloseTo(DOWNSAMPLE_KERNEL[(5 - y) * 6 + (5 - x)], 9);
    expect(UPSAMPLE_EVEN.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
    expect(UPSAMPLE_ODD.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
    expect(bloomLevels(1280, 720).map((l) => `${l.width}x${l.height}`)).toEqual(['640x360', '320x180', '160x90', '80x45', '40x23', '20x12']);
    expect(bloomNorm(3, 0.5)).toBeCloseTo(1.75, 12);
    const flat = bloomCpu(frame(64, 48, [0, 0, 0], undefined), 'straight', [0, 0, 0], 0.7);
    expect(flat).not.toBeNull();
    const grey = bloomCpu(frame(64, 48, [128, 128, 128]), 'straight', [0, 0, 0], 0.7)!;
    const level = srgbToLinear(128 / 255);
    for (let i = 0; i < grey.data.length; i += 4) expect(grey.data[i] / grey.norm).toBeCloseTo(level * bloomShare(level), 4);
  });

  it('lets bright light glow in full and dim light hardly at all, through a soft knee', () => {
    expect(bloomShare(0)).toBe(0);
    expect(bloomShare(0.04)).toBe(0);
    expect(bloomShare(0.1)).toBeGreaterThan(0);
    expect(bloomShare(0.1)).toBeLessThan(0.1);
    expect(bloomShare(1)).toBeCloseTo(0.8, 10);
    for (let b = 0.01; b < 1; b += 0.01) expect(bloomShare(b + 0.01) * (b + 0.01)).toBeGreaterThanOrEqual(bloomShare(b) * b);
  });

  it('spreads only the light above the paper, symmetrically, fading with distance', () => {
    const lit = frame(160, 96, PAPER, { x: 78, y: 46, w: 4, h: 4, rgb: [255, 255, 255] });
    const b = bloomCpu(lit, 'straight', PAPER, 0.7)!;
    const at = (x: number, y: number) => b.data[(y * b.width + x) * 4] / b.norm;
    expect(at(40, 24)).toBeGreaterThan(at(44, 24));
    expect(at(44, 24)).toBeGreaterThan(at(50, 24));
    expect(at(36, 24)).toBeCloseTo(at(43, 24), 6);
    // Dark ink on light paper has no light of its own to spread.
    const ink = bloomCpu(frame(160, 96, [240, 238, 232], { x: 70, y: 40, w: 20, h: 10, rgb: [20, 20, 20] }), 'straight', [240, 238, 232], 0.7)!;
    expect(Math.max(...ink.data)).toBe(0);
  });

  it('reaches further with a larger radius', () => {
    const lit = frame(160, 96, PAPER, { x: 78, y: 46, w: 4, h: 4, rgb: [255, 255, 255] });
    const tight = bloomCpu(lit, 'straight', PAPER, effectSettings({ ...DEFAULT_PARAMS, bloomRadius: 0 }, false).spread)!;
    const wide = bloomCpu(lit, 'straight', PAPER, effectSettings({ ...DEFAULT_PARAMS, bloomRadius: 1 }, false).spread)!;
    const far = (b: typeof tight) => b.data[(24 * b.width + 60) * 4] / b.norm;
    expect(far(wide)).toBeGreaterThan(far(tight) * 2);
  });

  it('brightens the paper around a bright glyph in its own colour', () => {
    const lit = frame(160, 96, PAPER, { x: 76, y: 44, w: 8, h: 8, rgb: [255, 140, 40] });
    const s = effectSettings({ ...DEFAULT_PARAMS, bloom: 0.6 }, false);
    const out = display(lit, s, { bloom: bloomCpu(lit, 'straight', PAPER, s.spread) });
    const near = (48 * 160 + 88) * 4;
    expect(out[near]).toBeGreaterThan(PAPER[0] + 10);
    expect(out[near]).toBeGreaterThan(out[near + 1]);
    expect(out[near + 1]).toBeGreaterThan(out[near + 2]);
  });
});

describe('§10 persistence', () => {
  it('decays by time, so a trail looks the same at any frame rate', () => {
    expect(afterglowDecay(100, 100)).toBeCloseTo(Math.exp(-1), 12);
    expect(afterglowDecay(100, 0)).toBe(0);
    expect(afterglowDecay(0, 100)).toBe(0);
    const at30 = afterglowDecay(1000 / 30, 150) ** 30;
    const at60 = afterglowDecay(1000 / 60, 150) ** 60;
    expect(at30).toBeCloseTo(at60, 12);
    expect(at30).toBeCloseTo(afterglowDecay(1000, 150), 12);
  });

  it('follows the frames in time: a later frame advances, the same moment keeps, a jump back or a pause starts again', () => {
    const clock = new AfterglowClock();
    expect(clock.step(1, 0, 100)).toEqual({ advanced: false, decay: 0 });
    expect(clock.step(2, 0.04, 100)).toEqual({ advanced: true, decay: afterglowDecay(40, 100) });
    // Re-rendered (new settings) or set again by a recorder: the same previous frame, not another step.
    expect(clock.step(2, 0.04, 100)).toEqual({ advanced: false, decay: afterglowDecay(40, 100) });
    expect(clock.step(3, 0.04, 100)).toEqual({ advanced: false, decay: afterglowDecay(40, 100) });
    // A jump back (loop, seek) or a frame without a time starts afresh.
    expect(clock.step(4, 0.02, 100)).toEqual({ advanced: false, decay: 0 });
    expect(clock.step(5, 0.06, 100).advanced).toBe(true);
    expect(clock.step(6, undefined, 100)).toEqual({ advanced: false, decay: 0 });
    // Paused: the frame on show loses its afterglow; playing on builds it again.
    clock.step(7, 1, 100);
    clock.step(8, 1.04, 100);
    expect(clock.clear()).toBe(true);
    expect(clock.step(8, 1.04, 100).decay).toBe(0);
    const resumed = clock.step(9, 1.08, 100);
    expect(resumed.advanced).toBe(true);
    expect(resumed.decay).toBeCloseTo(afterglowDecay(40, 100), 12);
    clock.reset();
    expect(clock.step(10, 1.12, 100)).toEqual({ advanced: false, decay: 0 });
  });

  it('keeps the brighter of the frame and the decayed afterglow, and decays to nothing', () => {
    const lit = frame(16, 16, [0, 0, 0], { x: 4, y: 4, w: 4, h: 4, rgb: [255, 255, 255] });
    const dark = frame(16, 16, [0, 0, 0]);
    let history = foldAfterglow(lit, null, 0);
    const decay = afterglowDecay(1000 / 30, 100);
    history = foldAfterglow(dark, history, decay);
    const i = (5 * 16 + 5) * 4;
    expect(history[i] / 255).toBeCloseTo(linearToSrgb(decay), 2);
    // The new frame wins where it is brighter.
    expect(foldAfterglow(lit, history, decay)[i]).toBe(255);
    for (let n = 0; n < 60; n++) history = foldAfterglow(dark, history, decay);
    expect(Math.max(...history.filter((_, k) => k % 4 !== 3))).toBe(0);
  });

  it('shows the previous frame faded under the current one', () => {
    const lit = frame(FRAME.width, FRAME.height, [0, 0, 0], { x: 20, y: 20, w: 10, h: 10, rgb: [255, 255, 255] });
    const dark = frame(FRAME.width, FRAME.height, [0, 0, 0]);
    const decay = afterglowDecay(40, 100);
    const out = displayCpu({ image: dark, scale: 1, frame: FRAME, settings: { ...OFF, persistence: 100 }, paper: [0, 0, 0], transparent: false, afterglow: { data: foldAfterglow(lit, null, 0), decay }, bloom: null });
    expect(out[(25 * FRAME.width + 25) * 4] / 255).toBeCloseTo(linearToSrgb(decay), 2);
    expect(out[(5 * FRAME.width + 5) * 4]).toBe(0);
  });
});
