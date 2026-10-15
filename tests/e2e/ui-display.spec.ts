import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { appImport, trackAppModules } from './appModules';

/**
 * The Display section (display effects, ALGORITHM §10) in the real app: where it sits and what it
 * shows for stills and clips, the phone sheet, undo and reset, settings links, the Export panel's
 * note for character formats, a PNG download that is the engine's picture with the effects, and the
 * cursor probe under curvature.
 */

const IMAGE = `{ name: 'torus.png', kind: 'image', width: 1280, height: 720, fileSize: 412000, formatLabel: 'PNG' }`;
const VIDEO = `{ name: 'loop.mp4', kind: 'video', width: 1280, height: 720, fileSize: 2800000, formatLabel: 'H.264', durationSec: 4, fps: 24, frameCount: 96 }`;
const EFFECTS = '({ bloom: params.bloom, bloomRadius: params.bloomRadius, scanlines: params.scanlines, curvature: params.curvature, persistence: params.persistence })';

const withStore = (page: Page, js: string) => page.evaluate(`${appImport('/src/state/store.ts')}.then(({ useStore: s }) => { ${js} })`);
/** A store value by path ('params.bloom'), or an expression over `params` in parentheses. */
const read = <T,>(page: Page, path: string) =>
  page.evaluate(`${appImport('/src/state/store.ts')}.then((m) => { const params = m.useStore.getState().params; return ${path.startsWith('(') || path.startsWith('[') ? path : `m.useStore.getState().${path}`}; })`) as Promise<T>;

const dock = (page: Page) => page.locator('aside.dock');
const section = (page: Page, name: string) => dock(page).getByRole('region', { name });

/** The dock with media put in the store directly (the section depends on nothing else). */
async function openEditor(page: Page, info = IMAGE) {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await withStore(page, `s.getState().setMedia({ status: 'ready', info: ${info} })`);
  await expect(page.locator('.dock .dh h2')).toHaveText('Adjust');
}

/** The torus sample through the controller, analysed and drawn. */
async function openTorus(page: Page) {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.getByRole('heading', { level: 1 }).waitFor();
  await page.evaluate(`${appImport('/src/app/controller.ts')}.then((c) => c.openSample('/samples/torus.png', 'torus.png'))`);
  await page.waitForFunction(`${appImport('/src/state/store.ts')}.then(({ useStore }) => useStore.getState().media.status === 'ready' && useStore.getState().stats.cols > 0)`, null, {
    timeout: 30_000,
  });
  await page.locator('.app').waitFor();
}

const payload = (p: Record<string, unknown>) => Buffer.from(JSON.stringify({ v: 1, p })).toString('base64url');

test.beforeEach(({ page }) => trackAppModules(page));

test.describe('desktop dock', () => {
  test('Display sits between Color and Advanced with every effect Off; Persistence is for clips only', async ({ page }) => {
    await openEditor(page);
    const titles = await dock(page)
      .locator('.db > section')
      .evaluateAll((sections) => sections.map((s) => s.querySelector('.sh h3, .disc-h .t')?.textContent ?? ''));
    const color = titles.indexOf('Color');
    expect(titles.slice(color, color + 3)).toEqual(['Color', 'Display', 'Advanced']);
    const display = section(page, 'Display');
    for (const name of ['Bloom', 'Scanlines', 'Curvature']) await expect(display.getByLabel(`${name} value`)).toHaveValue('Off');
    await expect(display.getByRole('slider', { name: 'Radius' })).toBeDisabled();
    await expect(display.getByRole('slider', { name: 'Persistence' })).toHaveCount(0);

    await withStore(page, `s.getState().setMedia({ status: 'ready', info: ${VIDEO} })`);
    await expect(display.getByRole('slider', { name: 'Persistence' })).toBeVisible();
    await expect(display.getByLabel('Persistence value')).toHaveValue('Off');
  });

  test('each change is one undo entry, Radius follows Bloom, and the section resets', async ({ page }) => {
    await openEditor(page, VIDEO);
    const display = section(page, 'Display');
    await display.getByRole('slider', { name: 'Bloom' }).focus();
    await page.keyboard.press('Shift+ArrowRight');
    await expect(display.getByLabel('Bloom value')).toHaveValue('0.10');
    await expect(display.getByRole('slider', { name: 'Radius' })).toBeEnabled();
    await expect.poll(() => read<number>(page, 'history.past.length')).toBe(1);

    const field = display.getByLabel('Persistence value');
    await field.fill('120');
    await field.press('Enter');
    expect(await read<number>(page, 'params.persistence')).toBe(120);
    expect(await read<number>(page, 'history.past.length')).toBe(2);
    await field.blur();
    await page.keyboard.press('ControlOrMeta+z');
    expect(await read(page, '[params.bloom, params.persistence]')).toEqual([0.1, 0]);

    await withStore(page, `s.getState().setParams({ curvature: 0.5, bloomRadius: 0.9, contrast: 1.4 })`);
    await display.getByRole('button', { name: 'Reset effects' }).click();
    expect(await read(page, EFFECTS)).toEqual({ bloom: 0, bloomRadius: 0.5, scanlines: 0, curvature: 0, persistence: 0 });
    expect(await read<number>(page, 'params.contrast')).toBe(1.4);
    await expect(display.getByRole('slider', { name: 'Radius' })).toBeDisabled();
  });

  test('tooltips say what each effect does, with the range of its slider', async ({ page }) => {
    await openEditor(page, VIDEO);
    const display = section(page, 'Display');
    const tip = page.locator('.tip.note');
    await display.locator('.has-tip', { hasText: 'Scanlines' }).hover();
    await expect(tip.locator('p')).toHaveText('Darkens fine horizontal lines across the image, three to each row of text.');
    await expect(tip.locator('.tm')).toHaveText(/0\.00\s*to\s*1\.00/);
    await page.keyboard.press('Escape');
    await display.locator('.has-tip', { hasText: 'Persistence' }).hover();
    await expect(tip.locator('.tm')).toHaveText(/0\s*ms\s*to\s*500\s*ms/);
  });

  test('Reset all and the CRT terminal preset treat the effects like any other setting', async ({ page }) => {
    await openEditor(page, VIDEO);
    await dock(page).getByRole('button', { name: 'Presets' }).click();
    await page.getByRole('menuitem', { name: /CRT terminal/ }).click();
    const crt = await read<Record<string, number>>(page, EFFECTS);
    expect(Object.values(crt).every((v) => v > 0)).toBe(true);
    await expect(section(page, 'Display').getByLabel('Persistence value')).toHaveValue('120 ms');
    await dock(page).getByRole('button', { name: 'Reset all' }).click();
    expect(await read(page, EFFECTS)).toEqual({ bloom: 0, bloomRadius: 0.5, scanlines: 0, curvature: 0, persistence: 0 });
    await page.locator('.toast').filter({ hasText: 'Settings reset' }).getByRole('button', { name: 'Undo' }).click();
    expect(await read(page, EFFECTS)).toEqual(crt);
  });
});

test.describe('phone sheet', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('Display is in the Color tab, with the rest of the look', async ({ page }) => {
    await openEditor(page, VIDEO);
    const tabs = dock(page).getByRole('tablist', { name: 'Adjust panel' });
    await expect(section(page, 'Display')).toBeHidden();
    await tabs.getByRole('tab', { name: 'Color' }).click();
    await expect(section(page, 'Display')).toBeVisible();
    await expect(section(page, 'Display').getByRole('slider', { name: 'Persistence' })).toBeVisible();
    expect(await page.evaluate(() => document.scrollingElement!.scrollWidth)).toBeLessThanOrEqual(390);
  });
});

test('settings links carry the display effects, and links made before them open with the effects off', async ({ page }) => {
  const effects = { bloom: 0.35, bloomRadius: 0.7, scanlines: 0.45, curvature: 0.3, persistence: 140 };
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.goto(`/#s=${payload(effects)}`);
  await page.getByRole('heading', { level: 1 }).waitFor();
  expect(await read(page, EFFECTS)).toEqual(effects);

  // The link the app makes from these settings brings them back in a fresh tab.
  const link = await page.evaluate(`${appImport('/src/app/permalink.ts')}.then(async (m) => m.settingsLink((await ${appImport('/src/state/store.ts')}).useStore.getState().params))`);
  await page.evaluate(() => localStorage.clear());
  await page.goto('about:blank');
  await page.goto(String(link));
  await page.getByRole('heading', { level: 1 }).waitFor();
  expect(await read(page, EFFECTS)).toEqual(effects);

  await page.evaluate(() => localStorage.clear());
  await page.goto('about:blank');
  await page.goto(`/#s=${payload({ contrast: 1.3 })}`);
  await page.getByRole('heading', { level: 1 }).waitFor();
  expect(await read(page, '[params.contrast, params.bloom, params.scanlines, params.curvature, params.persistence]')).toEqual([1.3, 0, 0, 0, 0]);
});

test('the Export panel says SVG, TXT and HTML keep characters, only while an effect is on', async ({ page }) => {
  await openTorus(page);
  await page.keyboard.press('ControlOrMeta+e');
  const panel = page.getByRole('complementary', { name: 'Export' });
  const note = panel.getByText(/keeps the characters rather than pixels/);
  await panel.getByRole('radio', { name: /^SVG/ }).click();
  await expect(note).toHaveCount(0);
  await withStore(page, `s.getState().setParams({ bloom: 0.4 })`);
  await expect(note).toHaveText('SVG keeps the characters rather than pixels, so the display effects show only in PNG.');
  await panel.getByRole('radio', { name: /^HTML/ }).click();
  await expect(note).toHaveText(/^HTML keeps the characters rather than pixels/);
  await panel.getByRole('radio', { name: /^PNG/ }).click();
  await expect(note).toHaveCount(0);
  // Persistence alone changes nothing in a still, so it needs no note.
  await withStore(page, `s.getState().setParams({ bloom: 0, persistence: 200 })`);
  await panel.getByRole('radio', { name: /^TXT/ }).click();
  await expect(note).toHaveCount(0);
});

test('the PNG download is the engine’s picture with the effects, pixel for pixel', async ({ page }) => {
  await openTorus(page);
  await withStore(page, `s.getState().setParams({ bloom: 0.5, scanlines: 0.5, curvature: 0.5 })`);
  await page.keyboard.press('ControlOrMeta+e');
  const panel = page.getByRole('complementary', { name: 'Export' });
  await panel.getByRole('radio', { name: /^2×/ }).click();
  const [download] = await Promise.all([page.waitForEvent('download'), panel.getByRole('button', { name: /^Download PNG/ }).click()]);
  const result = await page.evaluate(async (png) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(bitmap, 0, 0);
    const file = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const { runtime } = await __appImport('/src/app/runtime.ts');
    const engine = runtime.get().engine;
    const raster = await engine.readRaster({ scale: 2, transparentBackground: false });
    let differing = 0;
    for (let i = 0; i < file.length; i++) if (file[i] !== raster.data[i]) differing++;
    // The effects are really in it: the same export without them differs.
    const { useStore } = await __appImport('/src/state/store.ts');
    useStore.getState().setParams({ bloom: 0, scanlines: 0, curvature: 0 });
    await new Promise((r) => setTimeout(r, 300));
    const flat = await engine.readRaster({ scale: 2, transparentBackground: false });
    let changed = 0;
    for (let i = 0; i < file.length; i++) if (file[i] !== flat.data[i]) changed++;
    return { size: [bitmap.width, bitmap.height], raster: [raster.width, raster.height], differing, changed: changed / file.length };
  }, readFileSync(await download.path()).toString('base64'));
  expect(result.size).toEqual(result.raster);
  expect(result.differing).toBe(0);
  expect(result.changed).toBeGreaterThan(0.2);
});

test('under curvature the probe names the cell the screen shows there, and none outside the screen', async ({ page }) => {
  await openTorus(page);
  await withStore(page, `s.getState().setParams({ curvature: 1 })`);
  await page.waitForFunction(`${appImport('/src/app/engineHost.ts')}.then((m) => (m.getStageLayout()?.curve?.k ?? 0) > 0)`);
  const frame = (await page.locator('.frm').boundingBox())!;
  const { cols, rows } = await read<{ cols: number; rows: number }>(page, 'stats');
  // Near the top-left corner, where the barrel shows cells further out than the flat grid has there.
  const at = { x: (12.5 / 160) * frame.width, y: (6.5 / 45) * frame.height };
  await page.mouse.move(frame.x + at.x, frame.y + at.y);
  await expect.poll(() => read(page, 'view.probe')).not.toBeNull();
  const expected = await page.evaluate(
    async ({ at, frame, cols, rows }) => {
      const { warp, effectSettings } = await __appImport('/src/engine/effects.ts');
      const { DEFAULT_PARAMS } = await __appImport('/src/engine/types.ts');
      const k = effectSettings({ ...DEFAULT_PARAMS, curvature: 1 }, false).curve;
      const [qx, qy] = warp(at.x, at.y, frame, k);
      return [Math.floor((qx / frame.width) * cols), Math.floor((qy / frame.height) * rows)];
    },
    { at, frame: { width: frame.width, height: frame.height }, cols, rows },
  );
  const flat = [Math.floor((at.x / frame.width) * cols), Math.floor((at.y / frame.height) * rows)];
  expect(expected).not.toEqual(flat);
  const probe = (await read<{ col: number; row: number }>(page, 'view.probe'))!;
  expect([probe.col, probe.row]).toEqual(expected);
  await expect(page.locator('.tag')).toContainText(`C${String(expected[0]).padStart(3, '0')}`);
  // The outline is drawn around the bent cell, under the pointer.
  const outline = (await page.locator('.probe').boundingBox())!;
  expect(frame.x + at.x).toBeGreaterThanOrEqual(outline.x - 1);
  expect(frame.x + at.x).toBeLessThanOrEqual(outline.x + outline.width + 1);
  expect(frame.y + at.y).toBeGreaterThanOrEqual(outline.y - 1);
  expect(frame.y + at.y).toBeLessThanOrEqual(outline.y + outline.height + 1);
  // The very corner of the frame is outside the rounded screen: no cell there.
  await page.mouse.move(frame.x + 2, frame.y + 2);
  await expect.poll(() => read(page, 'view.probe')).toBeNull();
});
