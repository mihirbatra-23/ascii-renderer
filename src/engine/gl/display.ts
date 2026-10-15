/**
 * Display effects on the GPU (docs/ALGORITHM.md §10): every target the post pass needs besides the
 * picture itself, and the passes that fill them. The renderer composes the picture (into a scratch
 * region for the display pass, and at scale 1 for bloom and persistence); this module turns that into
 * what a display shows.
 *
 * Public API
 *   EffectState        one picture's inputs at scale 1: the composed frame (RGBA8, straight sRGB) and
 *                      the bloom chain (RGBA16F). The preview keeps one; every export takes its own from
 *                      a pool, so the preview drawing between an export's batches cannot change it
 *   EffectFrame        what the display pass reads for one picture
 *   GpuEffects
 *     preview, releasePreview()        the preview's EffectState, and freeing it once no effect is on
 *     acquire() / release(state)       an export's EffectState
 *     frameTarget(state, w, h)         the state's scale-1 frame target
 *     advance(frame, serial, time, tauMs, transparent)  persistence: brings the afterglow track to the
 *                                      frame on show and folds the frame into it → the afterglow to show
 *     trackVersion                     changes whenever the track does (the preview revalidates on it)
 *     clearAfterglow(), resetAfterglow()
 *     copyAfterglow(state, previous)   an export's own copy of the afterglow it shows
 *     bloom(state, source, input, paper, spread)  the bloom chain → level 1 and its norm
 *     scratch(w, h)                    RGBA8 target for the composed output a display pass resamples
 *     display(draw)                    the display pass into the bound framebuffer and viewport
 *     trim(), dispose()
 */
import { afterglowDecay, bloomLevels, bloomNorm, srgbToLinear, type EffectSettings } from '../effects';
import { createFramebuffer, createTexture, TEX, type GL, type TextureFormat } from './gl';
import type { GpuResources } from './resources';

interface Target {
  texture: WebGLTexture;
  fbo: WebGLFramebuffer;
  width: number;
  height: number;
}

/** A scratch larger than this is freed after an export instead of kept. */
const KEEP_SCRATCH_BYTES = 16 << 20;
/** Export states kept for reuse (a motion export reads one frame at a time). */
const KEEP_EXPORT_STATES = 1;

export class EffectState {
  frame: Target | null = null;
  /** Bloom levels 1..N: their downsamples, and the upsampled sums for levels 1..N − 1. */
  down: Target[] = [];
  up: Target[] = [];
  /** An export's copy of the afterglow it shows (the track moves on while later batches compose). */
  afterglow: Target | null = null;
  /** The preview's: what its inputs were made from, so a view-only redraw reuses them. */
  key = '';
  trackVersion = -1;
  inUse = false;
}

export interface EffectFrame {
  settings: EffectSettings;
  /** The frame at scale 1 (cols·cellW × rows·cellH) and its text row height, frame px. */
  width: number;
  height: number;
  rowHeight: number;
  /** sRGB 0..255. */
  paper: readonly [number, number, number];
  transparent: boolean;
  /** The composed frame at scale 1 (the minified preview's display input). */
  image: WebGLTexture;
  afterglow: { texture: WebGLTexture; decay: number } | null;
  bloom: { texture: WebGLTexture; norm: number } | null;
}

/** One display pass: where its picture is and where it draws (output px, like a ComposeTarget). */
export interface DisplayDraw {
  frame: EffectFrame;
  /** The composed output it resamples; texel (0, 0) is output px (regionX, regionY), `size` texels valid. */
  image: WebGLTexture;
  regionX: number;
  regionY: number;
  imageWidth: number;
  imageHeight: number;
  originX: number;
  originY: number;
  zoom: number;
  /** A whole zoom with a whole-px origin (exports, the exact preview). */
  exact: boolean;
  fragX: number;
  fragY: number;
  flipY: boolean;
  outsideClear: boolean;
  premultiply: boolean;
}

export class GpuEffects {
  readonly preview = new EffectState();
  private readonly pool: EffectState[] = [];
  private scratchTarget: Target | null = null;
  /** The persistence track: two afterglow buffers (RGBA8, the afterglow encoding). */
  private track: [Target, Target] | null = null;
  private current = 0;
  private hasCurrent = false;
  private hasPrevious = false;
  private time: number | null = null;
  private previousTime: number | null = null;
  private serial = -1;
  private transparent = false;
  trackVersion = 0;

  constructor(
    private readonly gl: GL,
    private readonly gpu: GpuResources,
  ) {}

  acquire(): EffectState {
    const state = this.pool.find((s) => !s.inUse) ?? new EffectState();
    if (!this.pool.includes(state)) this.pool.push(state);
    state.inUse = true;
    return state;
  }

  /** The preview's targets, freed while no effect is on. */
  releasePreview(): void {
    if (!this.preview.frame) return;
    this.deleteState(this.preview);
    this.preview.key = '';
  }

  release(state: EffectState): void {
    state.inUse = false;
    // Beyond the few kept for reuse, a state another export needed at the same time is freed.
    const idle = this.pool.filter((s) => !s.inUse);
    for (const s of idle.slice(KEEP_EXPORT_STATES)) {
      this.deleteState(s);
      this.pool.splice(this.pool.indexOf(s), 1);
    }
  }

  frameTarget(state: EffectState, width: number, height: number): Target {
    state.frame = this.sized(state.frame, width, height, TEX.RGBA8);
    return state.frame;
  }

  // ---------------------------------------------------------------------------------------------
  // Persistence

  /**
   * Brings the track to the frame on show and folds `frame` into it: a new frame later in time
   * (`serial` changed, `time` in seconds ahead of the last) moves the last one into the previous
   * slot; the same moment re-rendered (new settings, a recorder and the preview setting the same
   * frame) folds again against the same previous frame; anything else starts a fresh afterglow.
   * Returns the previous frame's afterglow and how much of it is left, or null.
   */
  advance(frame: Target, serial: number, time: number | undefined, tauMs: number, transparent: boolean): { previous: Target; decay: number } | null {
    const { gl } = this;
    const sized = this.track?.[0].width === frame.width && this.track[0].height === frame.height;
    if (!sized || transparent !== this.transparent) {
      if (!sized) this.deleteTrack();
      this.track ??= [this.target(frame.width, frame.height, TEX.RGBA8), this.target(frame.width, frame.height, TEX.RGBA8)];
      this.resetAfterglow();
      this.transparent = transparent;
    }
    const t = time ?? null;
    if (serial !== this.serial) {
      if (this.hasCurrent && t !== null && this.time !== null && t > this.time) {
        this.current = 1 - this.current;
        this.previousTime = this.time;
        this.hasPrevious = true;
      } else if (!(this.hasCurrent && t !== null && t === this.time)) {
        this.hasPrevious = false;
      }
      this.serial = serial;
      this.time = t;
    }
    const decay = this.hasPrevious ? afterglowDecay((this.time! - this.previousTime!) * 1000, tauMs) : 0;
    const track = this.track!;
    const previous = track[1 - this.current];
    gl.bindFramebuffer(gl.FRAMEBUFFER, track[this.current].fbo);
    gl.viewport(0, 0, frame.width, frame.height);
    gl.bindVertexArray(this.gpu.vao);
    gl.disable(gl.BLEND);
    this.gpu.program('fx-fold').use().texture('uFrame', 0, frame.texture).texture('uPrev', 1, previous.texture).float('uDecay', decay);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.hasCurrent = true;
    this.trackVersion++;
    return decay > 0 ? { previous, decay } : null;
  }

  /** The afterglow buffer folded last (the bloom source while persistence is on). */
  get afterglow(): Target | null {
    return this.track && this.hasCurrent ? this.track[this.current] : null;
  }

  /** The frame on show keeps no afterglow of earlier ones (playback paused); later frames build it again. */
  clearAfterglow(): void {
    if (!this.hasPrevious) return;
    this.hasPrevious = false;
    this.trackVersion++;
  }

  /** Forget every frame (seek, new media, new settings). */
  resetAfterglow(): void {
    this.hasCurrent = false;
    this.hasPrevious = false;
    this.time = null;
    this.previousTime = null;
    this.serial = -1;
    this.trackVersion++;
  }

  /** An export's own copy of `previous`, so the track may move on while its later batches compose. */
  copyAfterglow(state: EffectState, previous: Target): Target {
    const { gl } = this;
    state.afterglow = this.sized(state.afterglow, previous.width, previous.height, TEX.RGBA8);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, previous.fbo);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, state.afterglow.fbo);
    gl.blitFramebuffer(0, 0, previous.width, previous.height, 0, 0, previous.width, previous.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    return state.afterglow;
  }

  // ---------------------------------------------------------------------------------------------
  // Bloom

  /**
   * The bloom chain of `source` (scale 1): `input` 0 is the composed frame, 1 the afterglow. Only the
   * light above `paper` (sRGB 0..255; null on a transparent background) glows. Returns level 1, which
   * the display pass reads, and the norm that makes a flat glow come out at its own level.
   */
  bloom(state: EffectState, source: Target, input: 0 | 1, paper: readonly [number, number, number] | null, spread: number): { texture: WebGLTexture; norm: number } | null {
    const { gl } = this;
    const levels = bloomLevels(source.width, source.height);
    if (levels.length === 0) return null;
    state.down = this.chain(state.down, levels);
    state.up = this.chain(state.up, levels.slice(0, -1));
    const p = paper ? [srgbToLinear(paper[0] / 255), srgbToLinear(paper[1] / 255), srgbToLinear(paper[2] / 255)] : [0, 0, 0];
    gl.bindVertexArray(this.gpu.vao);
    gl.disable(gl.BLEND);
    let src = source.texture;
    levels.forEach((level, i) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, state.down[i].fbo);
      gl.viewport(0, 0, level.width, level.height);
      this.gpu
        .program('fx-down')
        .use()
        .texture('uSrc', 0, src)
        .int('uInput', i === 0 ? input : 2)
        .vec3('uPaper', [p[0], p[1], p[2]]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      src = state.down[i].texture;
    });
    let coarse = state.down[levels.length - 1].texture;
    for (let i = levels.length - 2; i >= 0; i--) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, state.up[i].fbo);
      gl.viewport(0, 0, levels[i].width, levels[i].height);
      this.gpu.program('fx-up').use().texture('uFine', 0, state.down[i].texture).texture('uCoarse', 1, coarse).float('uSpread', spread);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      coarse = state.up[i].texture;
    }
    return { texture: coarse, norm: bloomNorm(levels.length, spread) };
  }

  private chain(targets: Target[], sizes: readonly { width: number; height: number }[]): Target[] {
    const same = targets.length === sizes.length && targets.every((t, i) => t.width === sizes[i].width && t.height === sizes[i].height);
    if (same) return targets;
    for (const t of targets) this.deleteTarget(t);
    return sizes.map((s) => this.target(s.width, s.height, TEX.RGBA16F));
  }

  // ---------------------------------------------------------------------------------------------
  // The display pass

  /** RGBA8 target of at least w × h (grow-only; trim() frees a large one). */
  scratch(width: number, height: number): Target {
    const s = this.scratchTarget;
    if (s && s.width >= width && s.height >= height) return s;
    if (s) this.deleteTarget(s);
    this.scratchTarget = this.target(Math.max(width, s?.width ?? 0), Math.max(height, s?.height ?? 0), TEX.RGBA8);
    return this.scratchTarget;
  }

  display(d: DisplayDraw): void {
    const { gl } = this;
    const { frame } = d;
    const s = frame.settings;
    const originX = Math.floor(d.originX);
    const originY = Math.floor(d.originY);
    const radius = s.corner * Math.hypot(frame.width / 2, frame.height / 2);
    gl.bindVertexArray(this.gpu.vao);
    gl.disable(gl.BLEND);
    this.gpu
      .program('fx-display')
      .use()
      .texture('uImage', 0, d.image)
      .ivec2('uRegion', d.regionX, d.regionY)
      .ivec2('uImageSize', d.imageWidth, d.imageHeight)
      .ivec2('uOriginInt', originX, originY)
      .vec2('uOriginFrac', d.originX - originX, d.originY - originY)
      .ivec2('uImageOffset', originX - d.regionX, originY - d.regionY)
      .texture('uAfterglow', 1, frame.afterglow?.texture ?? frame.image)
      .float('uDecay', frame.afterglow?.decay ?? 0)
      .texture('uBloom', 2, frame.bloom?.texture ?? frame.image)
      .float('uGlow', frame.bloom && s.glow > 0 ? s.glow / frame.bloom.norm : 0)
      .vec2('uFrame', frame.width, frame.height)
      .float('uRowHeight', frame.rowHeight)
      .float('uScanlines', s.scanlines)
      .float('uCurve', s.curve)
      .float('uCorner', radius)
      .float('uVignette', s.vignette)
      .float('uZoom', d.zoom)
      .int('uExact', d.exact)
      .ivec2('uFramePx', Math.round(frame.width * d.zoom), Math.round(frame.height * d.zoom))
      .vec2('uFragOffset', d.fragX, d.fragY)
      .int('uFlipY', d.flipY)
      .int('uOutsideClear', d.outsideClear)
      .int('uTransparent', frame.transparent)
      .int('uPremultiply', d.premultiply)
      .vec3('uPaper', [frame.paper[0], frame.paper[1], frame.paper[2]]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // ---------------------------------------------------------------------------------------------
  // Memory

  /** After an export: a large scratch is freed rather than kept. */
  trim(): void {
    const s = this.scratchTarget;
    if (s && s.width * s.height * 4 > KEEP_SCRATCH_BYTES) {
      this.deleteTarget(s);
      this.scratchTarget = null;
    }
  }

  /** Frees every target (the source was released, or the engine disposed); the next use reallocates. */
  dispose(): void {
    this.deleteState(this.preview);
    this.preview.key = '';
    for (const s of this.pool) this.deleteState(s);
    this.pool.length = 0;
    if (this.scratchTarget) this.deleteTarget(this.scratchTarget);
    this.scratchTarget = null;
    this.deleteTrack();
    this.resetAfterglow();
  }

  private deleteTrack(): void {
    for (const t of this.track ?? []) this.deleteTarget(t);
    this.track = null;
  }

  private deleteState(s: EffectState): void {
    for (const t of [s.frame, s.afterglow, ...s.down, ...s.up]) if (t) this.deleteTarget(t);
    s.frame = null;
    s.afterglow = null;
    s.down = [];
    s.up = [];
  }

  private sized(existing: Target | null, width: number, height: number, format: TextureFormat): Target {
    if (existing && existing.width === width && existing.height === height) return existing;
    if (existing) this.deleteTarget(existing);
    return this.target(width, height, format);
  }

  private target(width: number, height: number, format: TextureFormat): Target {
    const texture = createTexture(this.gl, width, height, format);
    return { texture, fbo: createFramebuffer(this.gl, [texture]), width, height };
  }

  private deleteTarget(t: Target): void {
    this.gl.deleteFramebuffer(t.fbo);
    this.gl.deleteTexture(t.texture);
  }
}
