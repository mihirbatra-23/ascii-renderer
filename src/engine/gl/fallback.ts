/**
 * AsciiEngine without WebGL2: the CPU reference analysis (src/engine/cpu.ts) and the Canvas2D
 * raster (src/engine/rasterCpu.ts), with display effects from the CPU reference (effects.ts).
 * Slower (tens of ms per frame, more with effects) but produces the same grid and the same exact
 * export sizes.
 *
 * Public API
 *   CpuEngine   implements RendererEngine (backend 'cpu')
 */
import type { CellProbe, GridSnapshot, RasterOptions, RasterPixels, RenderParams, RenderStats, Viewport } from '../types';
import { analyzeCpu, createHistory, toSnapshot, type CpuHistory, type CpuImage } from '../cpu';
import { rasterSize } from '../geometry';
import { renderRasterCpu } from '../rasterCpu';
import { parseHexColor } from '../color';
import {
  AfterglowClock,
  bloomCpu,
  displayCpu,
  effectSettings,
  effectsActive,
  foldAfterglow,
  type BloomImage,
  type EffectSettings,
  type Rgba8Image,
} from '../effects';
import { browserCanvasFactory } from '../canvas';
import type { CanvasFactory } from '../atlas';
import { checkRaster, EngineBase } from './base';
import { createRasterCanvas, frameRgba } from './frame';
import { layoutView } from './view';

/**
 * Larger sources are downscaled before analysis to bound memory; the grid is still computed from
 * the full source size (as on the GPU and in the UI), and the analysis resamples to it.
 */
const MAX_SOURCE_EDGE = 4096;
/** Safe 2D-canvas edge across browsers. */
const MAX_CANVAS_EDGE = 16384;
/** Preview rasters are drawn at an integer scale ≥ the zoom, up to this (2 with display effects, which cost per pixel). */
const MAX_PREVIEW_SCALE = 4;
const MAX_EFFECTS_PREVIEW_SCALE = 2;

type RasterCanvas = HTMLCanvasElement | OffscreenCanvas;

/** What the display pass reads besides the picture (§10): the afterglow it shows and the bloom. */
interface EffectInputs {
  afterglow: { data: Uint8Array; decay: number } | null;
  bloom: BloomImage | null;
}

export class CpuEngine extends EngineBase {
  readonly backend = 'cpu' as const;
  readonly canvas: HTMLCanvasElement;
  readonly maxRasterSize = MAX_CANVAS_EDGE;
  private readonly ctx: CanvasRenderingContext2D;
  private image: CpuImage | null = null;
  private current: GridSnapshot | null = null;
  private history: CpuHistory | null = null;
  private preview: { scale: number; transparent: boolean; effects: string; canvas: RasterCanvas } | null = null;
  /** The preview's display inputs, for the analysed grid they were made from. */
  private previewEffects: { snapshot: GridSnapshot; key: string; inputs: EffectInputs } | null = null;
  /** Persistence: the afterglow of the frame on show and of the one before it (scale 1, the afterglow encoding). */
  private readonly clock = new AfterglowClock();
  private afterglow: { current: Uint8Array | null; previous: Uint8Array | null; width: number; height: number; transparent: boolean } | null = null;
  /** Counts setSource calls: each is a new frame for the afterglow. */
  private frameSerial = 0;
  /** The compare view's ramp render (and its own §8 history), while shown. */
  private compare: { snapshot: GridSnapshot | null; preview: { transparent: boolean; canvas: RasterCanvas } | null; history: CpuHistory | null } | null = null;
  /** readRaster draws into this canvas, reused while the size stays the same. */
  private readCanvas: ReturnType<typeof createRasterCanvas> | null = null;
  private lastMs = 0;

  constructor() {
    super();
    this.canvas = document.createElement('canvas');
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas context unavailable');
    this.ctx = ctx;
  }

  protected glyphsChanged(): void {
    this.analysisChanged(true);
  }

  protected sourceChanged(): void {
    this.image = null;
    this.frameSerial++;
  }

  protected analysisChanged(resetHistory: boolean): void {
    this.current = null;
    this.preview = null;
    this.previewEffects = null;
    if (this.compare) {
      this.compare.snapshot = null;
      this.compare.preview = null;
    }
    if (resetHistory) {
      this.history = null;
      if (this.compare) this.compare.history = null;
      this.clock.reset();
    }
  }

  clearAfterglow(): void {
    if (!this.clock.clear()) return;
    this.preview = null;
    this.previewEffects = null;
  }

  protected sourceReleased(): void {
    this.image = null;
    this.compare = null;
    this.readCanvas = null;
    this.afterglow = null;
    this.clock.reset();
    this.canvas.width = 1;
    this.canvas.height = 1;
  }

  /** The grid of `params` over the current source (the render, or the compare view's ramp). */
  private analyseWith(params: RenderParams, history: CpuHistory | null): GridSnapshot | null {
    if (!this.glyphs || !this.info || !this.source) return null;
    this.image ??= frameRgba(this.source, MAX_SOURCE_EDGE);
    if (this.image.width === 0 || this.image.height === 0) return null;
    const { geometry, glyphSet, taps } = this.glyphs.setup;
    const result = analyzeCpu(this.image, params, this.levels, geometry, glyphSet, taps, {
      history: this.info.animated && history ? history : undefined,
      grid: this.getGrid(),
    });
    return toSnapshot(result, glyphSet, params, geometry);
  }

  private analyse(): GridSnapshot | null {
    if (this.current && this.params) {
      // A compose-only change (colour mode, dots, display effects) keeps the grid; only its params are new.
      const params = this.params;
      if ((Object.keys(params) as (keyof RenderParams)[]).some((k) => this.current!.params[k] !== params[k])) {
        this.current = { ...this.current, params: { ...params } };
        this.preview = null;
      }
      return this.current;
    }
    if (!this.params) return null;
    this.history ??= createHistory();
    this.current = this.analyseWith({ ...this.params }, this.history);
    return this.current;
  }

  private analyseCompare(): GridSnapshot | null {
    if (!this.params) return null;
    this.compare ??= { snapshot: null, preview: null, history: null };
    this.compare.history ??= createHistory();
    this.compare.snapshot ??= this.analyseWith({ ...this.params, mode: 'ramp', edges: false }, this.compare.history);
    return this.compare.snapshot;
  }

  render(viewport: Viewport): RenderStats {
    const t0 = performance.now();
    const grid = this.getGrid();
    if (!this.glyphs || grid.cols === 0) return { ...grid, ms: 0 };
    const { geometry } = this.glyphs.setup;
    const gridW = grid.cols * geometry.cellW;
    const gridH = grid.rows * geometry.cellH;
    const layout = layoutView(viewport, gridW, gridH);
    const { canvas, ctx } = this;
    if (canvas.width !== layout.width) canvas.width = layout.width;
    if (canvas.height !== layout.height) canvas.height = layout.height;
    canvas.style.width = `${viewport.width}px`;
    canvas.style.height = `${viewport.height}px`;
    ctx.clearRect(0, 0, layout.width, layout.height);
    const snapshot = this.analyse();
    if (!snapshot) return { ...grid, ms: (this.lastMs = performance.now() - t0) };

    const settings = layout.split === Infinity ? null : this.effectsOf(snapshot.params);
    const maxScale = settings ? MAX_EFFECTS_PREVIEW_SCALE : MAX_PREVIEW_SCALE;
    let scale = layout.exact && layout.zoom <= maxScale ? layout.zoom : Math.min(maxScale, Math.max(1, Math.ceil(layout.zoom)));
    if (Math.max(gridW, gridH) * scale > MAX_CANVAS_EDGE) scale = 1;
    const transparent = viewport.transparentBackground ?? false;
    const raster = (s: GridSnapshot) => renderRasterCpu(s, { scale, margin: 0, transparentBackground: transparent }, browserCanvasFactory).canvas as RasterCanvas;
    const effects = settings ? JSON.stringify(settings) : '';
    if (this.preview?.scale !== scale || this.preview.transparent !== transparent || this.preview.effects !== effects) {
      const canvas = raster(snapshot);
      if (settings) this.applyEffects(canvas, snapshot, scale, settings, transparent, this.previewInputs(snapshot, settings, transparent));
      this.preview = { scale, transparent, effects, canvas };
    }
    const w = gridW * layout.zoom;
    const h = gridH * layout.zoom;
    ctx.imageSmoothingEnabled = !layout.exact || layout.zoom !== scale;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.preview.canvas, layout.originX, layout.originY, w, h);
    if (layout.split !== null && this.source) {
      const rampSide = viewport.compareWith === 'ramp' && !viewport.showSource ? this.analyseCompare() : null;
      ctx.save();
      ctx.beginPath();
      ctx.rect(layout.originX, layout.originY, Math.max(0, Math.min(w, layout.split - layout.originX)), h);
      ctx.clip();
      if (rampSide && this.compare) {
        if (this.compare.preview?.transparent !== transparent) this.compare.preview = { transparent, canvas: raster(rampSide) };
        ctx.clearRect(layout.originX, layout.originY, w, h);
        ctx.drawImage(this.compare.preview.canvas, layout.originX, layout.originY, w, h);
      } else {
        ctx.clearRect(layout.originX, layout.originY, w, h);
        if (!transparent) {
          ctx.fillStyle = snapshot.params.paper;
          ctx.fillRect(layout.originX, layout.originY, w, h);
        }
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(this.source, layout.originX, layout.originY, w, h);
      }
      ctx.restore();
    }
    this.lastMs = performance.now() - t0;
    return { ...grid, ms: this.lastMs };
  }

  /** The display effects `params` turn on for this source (persistence only for GIF / video), or null. */
  private effectsOf(params: RenderParams): EffectSettings | null {
    const settings = effectSettings(params, this.info?.animated ?? false);
    return effectsActive(settings) ? settings : null;
  }

  /** The grid drawn at `scale` (no margin) as straight RGBA. */
  private frameRgba(snapshot: GridSnapshot, scale: number, transparent: boolean): Rgba8Image {
    const { canvas, ctx } = renderRasterCpu(snapshot, { scale, margin: 0, transparentBackground: transparent }, (w, h) => createRasterCanvas(w, h));
    const { width, height } = canvas as RasterCanvas;
    return { width, height, data: (ctx as CanvasRenderingContext2D).getImageData(0, 0, width, height).data };
  }

  /**
   * The display inputs of `snapshot` (§10): with `history` (the preview, an export's sequence) the
   * frame is folded into the afterglow and the previous frames' afterglow is shown; the bloom chain
   * is built from the frame, or from the afterglow while persistence is on.
   */
  private effectInputs(snapshot: GridSnapshot, settings: EffectSettings, transparent: boolean, history: boolean): EffectInputs {
    const frame = this.frameRgba(snapshot, 1, transparent);
    const paper = transparent ? null : parseHexColor(snapshot.params.paper);
    let afterglow: EffectInputs['afterglow'] = null;
    let source = frame;
    let encoding: 'straight' | 'afterglow' = 'straight';
    if (settings.persistence > 0 && history) {
      const a = this.afterglow;
      if (!a || a.width !== frame.width || a.height !== frame.height || a.transparent !== transparent) {
        this.clock.reset();
        this.afterglow = { current: null, previous: null, width: frame.width, height: frame.height, transparent };
      }
      const track = this.afterglow!;
      const { advanced, decay } = this.clock.step(this.frameSerial, this.info?.time, settings.persistence);
      if (advanced) track.previous = track.current;
      const previous = decay > 0 ? track.previous : null;
      track.current = foldAfterglow(frame, previous, decay);
      if (previous) afterglow = { data: previous, decay };
      source = { width: frame.width, height: frame.height, data: track.current };
      encoding = 'afterglow';
    }
    return { afterglow, bloom: settings.glow > 0 ? bloomCpu(source, encoding, paper, settings.spread) : null };
  }

  /** The preview's display inputs, remade for a new grid or new compose settings only. */
  private previewInputs(snapshot: GridSnapshot, settings: EffectSettings, transparent: boolean): EffectInputs {
    const { bloom, scanlines: _s, curvature: _c, ...rest } = snapshot.params;
    const key = JSON.stringify([transparent, bloom > 0, rest]);
    if (this.previewEffects?.snapshot !== snapshot || this.previewEffects.key !== key) {
      if (settings.persistence === 0) this.clock.reset();
      this.previewEffects = { snapshot, key, inputs: this.effectInputs(snapshot, settings, transparent, true) };
    }
    return this.previewEffects.inputs;
  }

  /** The display pass over `canvas`, the grid drawn at `scale` with no margin, in place. */
  private applyEffects(canvas: RasterCanvas, snapshot: GridSnapshot, scale: number, settings: EffectSettings, transparent: boolean, inputs: EffectInputs): void {
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
    const image = { width: canvas.width, height: canvas.height, data: ctx.getImageData(0, 0, canvas.width, canvas.height).data };
    const { geometry } = snapshot;
    const frame = { width: snapshot.cols * geometry.cellW, height: snapshot.rows * geometry.cellH, rowHeight: geometry.cellH };
    const out = displayCpu({ image, scale, frame, settings, paper: parseHexColor(snapshot.params.paper), transparent, ...inputs });
    ctx.putImageData(new ImageData(out, canvas.width, canvas.height), 0, 0);
  }

  getTimings(): { gpuMs: number | null; cpuMs: number } {
    return { gpuMs: null, cpuMs: this.lastMs };
  }

  async warmup(): Promise<void> {
    // Nothing to compile.
  }

  snapshot(): GridSnapshot {
    this.requireReady();
    const snapshot = this.analyse();
    if (!snapshot) throw new Error('The source has no pixels yet (is the video loaded?).');
    return snapshot;
  }

  /** The analysis is computed on the CPU anyway, so the cell is read straight from the grid. */
  probe(col: number, row: number): CellProbe | null {
    const s = this.current;
    if (!s || !Number.isInteger(col) || !Number.isInteger(row) || col < 0 || row < 0 || col >= s.cols || row >= s.rows) return null;
    const i = row * s.cols + col;
    return { col, row, char: s.chars[i], tone: s.tone[i] };
  }

  private checkedRaster(options: RasterOptions, factory: CanvasFactory): RasterCanvas {
    const { glyphs } = this.requireReady();
    const size = rasterSize(this.getGrid(), glyphs.setup.geometry, { scale: options.scale, margin: options.margin ?? 0 });
    checkRaster(options, size, this.maxRasterSize);
    const snapshot = this.snapshot();
    const settings = this.effectsOf(snapshot.params);
    if (!settings) return renderRasterCpu(snapshot, options, factory).canvas as RasterCanvas;
    // Display effects: the grid without the margin through the display pass, then onto the paper.
    const transparent = options.transparentBackground;
    const inputs = this.effectInputs(snapshot, settings, transparent, options.sequence ?? false);
    const grid = renderRasterCpu(snapshot, { scale: options.scale, margin: 0, transparentBackground: transparent }, (w, h) => createRasterCanvas(w, h)).canvas as RasterCanvas;
    this.applyEffects(grid, snapshot, options.scale, settings, transparent, inputs);
    const { canvas, ctx } = factory(size.width, size.height);
    ctx.clearRect(0, 0, size.width, size.height);
    if (!transparent) {
      ctx.fillStyle = snapshot.params.paper;
      ctx.fillRect(0, 0, size.width, size.height);
    }
    const m = (options.margin ?? 0) * options.scale;
    (ctx as CanvasRenderingContext2D).clearRect(m, m, grid.width, grid.height);
    (ctx as CanvasRenderingContext2D).drawImage(grid, m, m);
    return canvas as RasterCanvas;
  }

  renderRaster(options: RasterOptions): RasterCanvas {
    return this.checkedRaster(options, browserCanvasFactory);
  }

  async readRaster(options: RasterOptions): Promise<RasterPixels> {
    // One canvas, reused for every frame of the same size (motion exports), instead of one per call.
    const reuse: CanvasFactory = (width, height) => {
      const c = this.readCanvas;
      if (c && c.canvas.width === width && c.canvas.height === height) return c;
      this.readCanvas = createRasterCanvas(width, height);
      return this.readCanvas;
    };
    const canvas = this.checkedRaster(options, reuse);
    const { width, height } = canvas;
    const ctx = this.readCanvas!.ctx;
    return { width, height, data: ctx.getImageData(0, 0, width, height).data };
  }

  dispose(): void {
    this.image = null;
    this.current = null;
    this.preview = null;
    this.previewEffects = null;
    this.afterglow = null;
    this.compare = null;
    this.readCanvas = null;
    this.source = null;
  }
}
