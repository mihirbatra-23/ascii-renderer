import { expect, test, type Page } from '@playwright/test';
import type { RenderParams } from '../../src/engine/types';

/**
 * Display effects (docs/ALGORITHM.md §10) in real Chrome, through dev/engine.html and
 * dev/integration.html:
 *   - the GPU display pass = the CPU reference (effects.ts) fed the GPU's own pictures, within
 *     rounding, at 1× and 2×, transparent and with a margin; the CPU fallback applies them too
 *   - preview = export pixel for pixel at whole zooms, the minified preview = the 1× export
 *     box-filtered, the Source side of a split untouched
 *   - tiled exports compose the same pixels with any tile layout (no seams)
 *   - persistence over a clip: GPU = CPU frame by frame, at two frame rates
 *   - the cost of a clip frame with every effect on, against the same frame without them
 *   - PNG, GIF, MP4 and WebM files carry the effects; a sequence starts fresh at its first frame
 */

let pageErrors: string[] = [];

async function openEngine(page: Page): Promise<void> {
  pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') pageErrors.push(m.text());
  });
  await page.goto('/dev/engine.html');
  await page.evaluate(() => window.engineHarness.ready);
  await page.evaluate(() => window.engineHarness.loadFixture('torus_450.png'));
}

test.afterEach(() => expect(pageErrors, 'page errors').toEqual([]));

const ALL: Partial<RenderParams> = { bloom: 0.5, scanlines: 0.5, curvature: 0.5 };
const VARIANTS: [string, Partial<RenderParams>][] = [
  ['bloom', { bloom: 0.7, bloomRadius: 0.8 }],
  ['scanlines', { scanlines: 0.6 }],
  ['curvature', { curvature: 0.8 }],
  ['all', ALL],
  ['all, light paper, source colour', { ...ALL, colorMode: 'source', paper: '#f2efe8', ink: '#111111' }],
];

test('the GPU display pass = the CPU reference fed the GPU’s own pictures', async ({ page }) => {
  test.setTimeout(240_000);
  await openEngine(page);
  for (const [name, patch] of VARIANTS) {
    for (const [scale, transparent, margin] of [[1, false, 0], [2, false, 0], [2, true, 3]] as const) {
      const r = await page.evaluate(({ p, s, t, m }) => window.engineHarness.effectsCheck(p, s, t, m), { p: patch, s: scale, t: transparent, m: margin });
      const label = `${name} ×${scale}${transparent ? ' transparent' : ''}${margin ? ` margin ${margin}` : ''}`;
      console.log(label, JSON.stringify(r));
      expect(r.changed, `${label}: the effects change the picture`).toBeGreaterThan(r.pixels * 0.01);
      expect(r.maxDiff, `${label}: largest difference`).toBeLessThanOrEqual(2);
      expect(r.within1, `${label}: channels within ±1`).toBeGreaterThanOrEqual(0.999);
    }
  }
});

test('the CPU fallback applies the effects at the exact size, close to the GPU', async ({ page }) => {
  await openEngine(page);
  for (const [name, patch] of VARIANTS.slice(0, 4)) {
    const r = await page.evaluate((p) => window.engineHarness.cpuEffectsCheck(p, 2), patch);
    console.log(`cpu fallback ${name}`, JSON.stringify(r));
    expect(r.size).toEqual(r.expected);
    expect(r.changed).toBeGreaterThan(0);
    // Their glyph rasterisers differ (Canvas2D vs the atlas), so this is a mean, not a bound per pixel.
    expect(r.meanDiffVsGpu).toBeLessThan(1);
  }
});

test('with effects the preview is the export: whole zooms pixel for pixel, minified as the 1× export, split leaves the source alone', async ({ page }) => {
  await openEngine(page);
  for (const [z, transparent] of [[1, false], [2, false], [3, false], [1, true]] as const) {
    const r = await page.evaluate(
      async ({ z, t, p }) => {
        await window.engineHarness.setParams(p);
        return window.engineHarness.previewVsExport(z, t);
      },
      { z, t: transparent, p: { ...ALL, persistence: 0 } },
    );
    const label = `zoom ${z}${transparent ? ' transparent' : ''}`;
    expect(r.exact, label).toBe(true);
    expect(r.differing, `${label}: preview pixels ≠ export pixels`).toBe(0);
  }
  const m = await page.evaluate(() => window.engineHarness.minifiedCheck());
  console.log('minified with effects', JSON.stringify(m));
  expect(m.maxDiff, 'preview at 0.5 = 2 × 2 box filter of the 1× export with effects').toBeLessThanOrEqual(1);
  const split = await page.evaluate((p) => window.engineHarness.effectsSplitCheck(p), ALL);
  expect(split.leftDiffering, 'left of the split: the source as without effects').toBe(0);
  expect(split.rightDiffering, 'right of the split: the render with effects').toBe(0);
  // Turning the effects off again gives back the exact pixels of before.
  const off = await page.evaluate(async (p) => {
    const h = window.engineHarness;
    await h.setParams({ bloom: 0, scanlines: 0, curvature: 0 });
    const before = await h.engine.readRaster({ scale: 2, transparentBackground: false });
    await h.setParams(p);
    await h.engine.readRaster({ scale: 2, transparentBackground: false });
    h.render();
    await h.setParams({ bloom: 0, scanlines: 0, curvature: 0 });
    const after = await h.engine.readRaster({ scale: 2, transparentBackground: false });
    let differing = 0;
    for (let i = 0; i < before.data.length; i++) if (before.data[i] !== after.data[i]) differing++;
    return differing;
  }, ALL);
  expect(off, 'effects off again = the picture without them').toBe(0);
});

test('a tiled 4× export has no seams: any tile layout gives the same pixels', async ({ page }) => {
  test.setTimeout(240_000);
  await openEngine(page);
  for (const margin of [0, 2]) {
    const r = await page.evaluate(
      async ({ p, m }) => {
        await window.engineHarness.setParams(p);
        return window.engineHarness.tileSeamCheck(4, m);
      },
      { p: { ...ALL, bloomRadius: 1, curvature: 1, columns: 160 }, m: margin },
    );
    console.log('tile seams', JSON.stringify(r));
    expect(r.tilesPerRow[0], 'the default layout has several tiles per row').toBeGreaterThan(1);
    expect(r.differing, `margin ${margin}: 997 px tiles and one tile vs the default tiles`).toEqual([0, 0]);
  }
});

test('persistence over a moving clip: GPU = CPU, fading by time at 30 and 60 fps', async ({ page }) => {
  await openEngine(page);
  for (const fps of [30, 60]) {
    const r = await page.evaluate((f) => window.engineHarness.afterglowCheck({ persistence: 150, bloom: 0.4, scanlines: 0.3 }, 6, f, 2), fps);
    console.log(`afterglow ${fps} fps`, JSON.stringify(r));
    expect(r.maxDiff, `${fps} fps: GPU vs CPU`).toBeLessThanOrEqual(2);
    expect(r.within1).toBeGreaterThanOrEqual(0.999);
    expect(r.trail, `${fps} fps: the square leaves a trail`).toBeGreaterThan(40);
  }
});

test('performance: every effect on keeps a 200 × 110 clip frame real-time (GPU-synchronised)', async ({ page }) => {
  await openEngine(page);
  const info = await page.evaluate(() => window.engineHarness.gpuInfo());
  await page.evaluate(async () => {
    await window.engineHarness.loadPerfSource();
    await window.engineHarness.setParams({ columns: 200 });
    await window.engineHarness.engine.warmup();
  });
  const vp = { width: 1440, height: 900, devicePixelRatio: 2, zoom: 'fit' as const, panX: 0, panY: 0, compare: null, showSource: false };
  const cost: Record<string, number> = {};
  for (const [name, patch] of [
    ['off', { bloom: 0, scanlines: 0, curvature: 0, persistence: 0 }],
    ['all on', { ...ALL, persistence: 150 }],
  ] as const) {
    const r = await page.evaluate(({ p, v }) => window.engineHarness.effectsProfile(p, v, 30), { p: patch, v: vp });
    console.log(
      `effects perf | ${name.padEnd(6)} ${r.cols}x${r.rows} canvas ${r.canvas.join('x')}: analysis ${r.analysisMs.toFixed(2)} ms + compose ${r.composeMs.toFixed(2)} ms = ${r.totalMs.toFixed(2)} ms (p95 ${r.p95TotalMs.toFixed(2)}) on ${info.renderer}`,
    );
    expect(r.cols * 1000 + r.rows).toBe(200 * 1000 + 110);
    cost[name] = r.totalMs;
  }
  // Upload, analysis, compose and the display pass of a 2880 × 1800 canvas, well within a 60 Hz frame.
  if (!/swiftshader/i.test(info.renderer)) expect(cost['all on'], 'every effect on').toBeLessThanOrEqual(12);
});

test('PNG, GIF, MP4 and WebM carry the effects; a sequence starts fresh and is deterministic', async ({ page }) => {
  test.setTimeout(240_000);
  pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.goto('/dev/integration.html');
  await page.waitForFunction(() => !!window.integrationHarness);
  const r = await page.evaluate(() => window.integrationHarness.effects());
  console.log('effects in files', JSON.stringify({ ...r, gif: { ...r.gif, laterMeanDiff: r.gif.laterMeanDiff.slice(0, 4) } }));
  expect(r.png.size).toEqual(r.png.rasterSize);
  expect(r.png.differsFromRaster, 'the PNG is the engine’s raster with the effects').toBe(0);
  expect(r.png.meanDiffVsPlain).toBeGreaterThan(2);
  expect(r.gif.firstFrameDiffers, 'persistence: the first GIF frame has no afterglow').toBe(0);
  expect(Math.max(...r.gif.laterMeanDiff), 'later GIF frames carry the afterglow').toBeGreaterThan(0.1);
  expect(r.gif.deterministic, 'two GIFs with persistence are the same file').toBe(true);
  expect(r.gif.effectsMeanDiff).toBeGreaterThan(1);
  for (const format of ['mp4', 'webm'] as const) {
    const v = r.video[format];
    expect(v.effectsMeanDiff, `${format}: decoded frames show the effects`).toBeGreaterThan(5);
    expect(v.persistenceFirst, `${format}: the first frame has no afterglow`).toBeLessThan(0.5);
    expect(v.persistenceLater, `${format}: later frames carry it`).toBeGreaterThan(1);
  }
});
