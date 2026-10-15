/**
 * GLSL ES 3.00 sources of the display-effect passes (docs/ALGORITHM.md §10). Kernels and constants
 * come from src/engine/effects.ts, so the GPU computes what the CPU reference computes; every
 * resample is written out with texelFetch (no hardware filtering), which keeps the preview and the
 * export of the same pixel identical and the CPU reference within float rounding.
 *
 *   fx-fold     persistence: max(frame, decay · previous afterglow), stored in the afterglow encoding
 *   fx-down     one bloom level from the one above (the first reads the frame or the afterglow and
 *               keeps only the light above the paper)
 *   fx-up       bloom level i: its downsample plus spread × the tent-upsampled level i + 1
 *   fx-display  the display pass: curvature, afterglow, scanlines, glow, vignette and the screen edge
 */
import { AFTERGLOW_ROUNDING, BLOOM_KNEE, BLOOM_THRESHOLD, DOWNSAMPLE_KERNEL, SCANLINES_PER_ROW, UPSAMPLE_EVEN, UPSAMPLE_ODD } from '../effects';

const glf = (v: number): string => {
  const s = String(v);
  return /[.e]/.test(s) ? s : `${s}.0`;
};
const list = (values: ArrayLike<number>) => Array.from(values, (v) => glf(Math.fround(v))).join(', ');

const HEADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`;

const COLOR = `
float toLinear(float c) {
  return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4);
}

vec3 toLinear(vec3 c) {
  return vec3(toLinear(c.r), toLinear(c.g), toLinear(c.b));
}

float toSrgb(float l) {
  return l <= 0.0031308 ? 12.92 * l : 1.055 * pow(l, 1.0 / 2.4) - 0.055;
}

vec3 toSrgb(vec3 l) {
  return vec3(toSrgb(l.r), toSrgb(l.g), toSrgb(l.b));
}

/** A straight sRGB texel (the composed frame) as premultiplied linear light. */
vec4 frameLight(vec4 t) {
  return vec4(toLinear(t.rgb) * t.a, t.a);
}

/** An afterglow texel (sRGB-encoded premultiplied colour) as premultiplied linear light. */
vec4 afterglowLight(vec4 t) {
  return vec4(toLinear(t.rgb), t.a);
}
`;

const FOLD_FS = `${HEADER}${COLOR}
uniform sampler2D uFrame;
uniform sampler2D uPrev;
uniform float uDecay;

out vec4 oColor;

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 c = frameLight(texelFetch(uFrame, p, 0));
  if (uDecay > 0.0) c = max(c, uDecay * afterglowLight(texelFetch(uPrev, p, 0)));
  // Rounded down, so a decaying trail always steps down to nothing.
  oColor = floor(clamp(vec4(toSrgb(c.rgb), c.a), 0.0, 1.0) * 255.0 + ${glf(AFTERGLOW_ROUNDING)}) / 255.0;
}
`;

const DOWN_FS = `${HEADER}${COLOR}
uniform sampler2D uSrc;
/** 0: the composed frame (straight sRGB), 1: the afterglow, 2: a bloom level. */
uniform int uInput;
/** The paper in linear light (black on a transparent background): only light above it glows. */
uniform vec3 uPaper;

out vec4 oColor;

const float K[36] = float[36](${list(DOWNSAMPLE_KERNEL)});

/** effects.ts bloomCpu: the light above the paper, the part of it that glows (bloomShare). */
vec3 glowOf(vec4 t) {
  if (uInput == 2) return t.rgb;
  vec3 c = uInput == 0 ? toLinear(t.rgb) * t.a : toLinear(t.rgb);
  vec3 x = max(c - uPaper, vec3(0.0));
  float br = max(max(x.r, x.g), x.b);
  float knee = clamp(br - ${glf(BLOOM_THRESHOLD - BLOOM_KNEE)}, 0.0, ${glf(2 * BLOOM_KNEE)});
  return x * (max(knee * knee / ${glf(4 * BLOOM_KNEE)}, br - ${glf(BLOOM_THRESHOLD)}) / max(br, 1e-4));
}

void main() {
  ivec2 base = ivec2(gl_FragCoord.xy) * 2 - 2;
  ivec2 last = textureSize(uSrc, 0) - 1;
  vec3 sum = vec3(0.0);
  for (int y = 0; y < 6; y++) {
    for (int x = 0; x < 6; x++) {
      sum += K[y * 6 + x] * glowOf(texelFetch(uSrc, clamp(base + ivec2(x, y), ivec2(0), last), 0));
    }
  }
  oColor = vec4(sum, 0.0);
}
`;

const UP_FS = `${HEADER}
uniform sampler2D uFine;
uniform sampler2D uCoarse;
uniform float uSpread;

out vec4 oColor;

const float EVEN[4] = float[4](${list(UPSAMPLE_EVEN)});
const float ODD[4] = float[4](${list(UPSAMPLE_ODD)});

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 odd = p & 1;
  ivec2 first = (p >> 1) - 2 + odd;
  ivec2 last = textureSize(uCoarse, 0) - 1;
  vec3 sum = vec3(0.0);
  for (int j = 0; j < 4; j++) {
    float wy = odd.y == 1 ? ODD[j] : EVEN[j];
    for (int i = 0; i < 4; i++) {
      float wx = odd.x == 1 ? ODD[i] : EVEN[i];
      sum += wx * wy * texelFetch(uCoarse, clamp(first + ivec2(i, j), ivec2(0), last), 0).rgb;
    }
  }
  oColor = vec4(texelFetch(uFine, p, 0).rgb + uSpread * sum, 0.0);
}
`;

const DISPLAY_FS = `${HEADER}${COLOR}
/** The composed frame (straight sRGB) over a region of the output: texel (0, 0) is output px uRegion. */
uniform sampler2D uImage;
uniform ivec2 uRegion;
uniform ivec2 uImageSize;
/**
 * The frame's origin in output px, split into whole px and fraction: frame positions are computed
 * from the whole-px offset of the pixel to it, so the preview and an export compute the same position
 * for the same frame pixel however the compiler rearranges the arithmetic.
 */
uniform ivec2 uOriginInt;
uniform vec2 uOriginFrac;
/** Whole px from the frame origin to uRegion. */
uniform ivec2 uImageOffset;
/** The previous frame's afterglow (scale 1) and what is left of it; 0: none. */
uniform sampler2D uAfterglow;
uniform float uDecay;
/** Bloom level 1 and gain / norm; 0: no glow. */
uniform sampler2D uBloom;
uniform float uGlow;
uniform vec2 uFrame;
uniform float uRowHeight;
uniform float uScanlines;
uniform float uCurve;
uniform float uCorner;
uniform float uVignette;
uniform float uZoom;
/** A whole number of output px per frame px: the frame covers whole pixels, uFramePx of them. */
uniform bool uExact;
uniform ivec2 uFramePx;
uniform vec2 uFragOffset;
uniform bool uFlipY;
uniform bool uOutsideClear;
uniform bool uTransparent;
uniform bool uPremultiply;
uniform vec3 uPaper;

out vec4 oColor;

const float TAU = 6.283185307179586;

/** Share of [a0, a1] inside [b0, b1]: exactly 1 inside, whatever the rounding of a0 and a1. */
float coverage1(float a0, float a1, float b0, float b1) {
  return max(0.0, min(a1, b1) - max(a0, b0)) / (a1 - a0);
}

/** effects.ts warp: the source position an output position shows. */
vec2 warp(vec2 p) {
  vec2 c = uFrame * 0.5;
  float r = length(c);
  vec2 d = (p - c) / r;
  return c + d * (1.0 + uCurve * d.yx * d.yx) * r;
}

/** effects.ts screenDistance. */
float screenDistance(vec2 q) {
  vec2 h = uFrame * 0.5;
  vec2 a = abs(q - h) - (h - uCorner);
  return length(max(a, 0.0)) + min(max(a.x, a.y), 0.0) - uCorner;
}

/** effects.ts vignette. */
float vignette(vec2 q) {
  vec2 u = clamp(q / uFrame, 0.0, 1.0);
  return pow(16.0 * u.x * (1.0 - u.x) * u.y * (1.0 - u.y), uVignette);
}

/** effects.ts scanline: the factor's mean over [y0, y1]. */
float scanline(float y0, float y1) {
  float period = uRowHeight / ${glf(SCANLINES_PER_ROW)};
  float w = TAU / period;
  float mid = (y0 + y1) * 0.5;
  float a = w * (y1 - y0) * 0.5;
  float sinc = a < 1e-4 ? 1.0 - a * a / 6.0 : sin(a) / a;
  float phase = mid - period * floor(mid / period);
  return 1.0 - uScanlines * 0.5 * (1.0 + cos(w * phase) * sinc);
}

vec4 imageTexel(ivec2 t) {
  return frameLight(texelFetch(uImage, clamp(t, ivec2(0), uImageSize - 1), 0));
}

vec4 afterglowTexel(ivec2 t) {
  return afterglowLight(texelFetch(uAfterglow, clamp(t, ivec2(0), textureSize(uAfterglow, 0) - 1), 0));
}

vec4 bloomTexel(ivec2 t) {
  return texelFetch(uBloom, clamp(t, ivec2(0), textureSize(uBloom, 0) - 1), 0);
}

/** Bilinear weights of the four texels around texel coordinate t (centres on integers). */
vec4 weights(vec2 t, out ivec2 i) {
  vec2 f0 = floor(t);
  vec2 f = t - f0;
  i = ivec2(f0);
  return vec4((1.0 - f.x) * (1.0 - f.y), f.x * (1.0 - f.y), (1.0 - f.x) * f.y, f.x * f.y);
}

/** The composed frame at source position q (frame px), resampled from the output px around it. */
vec4 imageAt(vec2 q) {
  ivec2 i;
  vec4 w = weights(q * uZoom - 0.5 + uOriginFrac, i);
  i += uImageOffset;
  return w.x * imageTexel(i) + w.y * imageTexel(i + ivec2(1, 0)) + w.z * imageTexel(i + ivec2(0, 1)) + w.w * imageTexel(i + ivec2(1, 1));
}

vec4 afterglowAt(vec2 q) {
  ivec2 i;
  vec4 w = weights(q - 0.5, i);
  return w.x * afterglowTexel(i) + w.y * afterglowTexel(i + ivec2(1, 0)) + w.z * afterglowTexel(i + ivec2(0, 1)) + w.w * afterglowTexel(i + ivec2(1, 1));
}

vec3 bloomAt(vec2 q) {
  ivec2 i;
  vec4 w = weights(q * 0.5 - 0.5, i);
  return (w.x * bloomTexel(i) + w.y * bloomTexel(i + ivec2(1, 0)) + w.z * bloomTexel(i + ivec2(0, 1)) + w.w * bloomTexel(i + ivec2(1, 1))).rgb;
}

void main() {
  vec2 P = vec2(gl_FragCoord.x + uFragOffset.x, uFlipY ? uFragOffset.y - gl_FragCoord.y : gl_FragCoord.y + uFragOffset.y);
  ivec2 Pi = ivec2(floor(P));
  ivec2 k = Pi - uOriginInt;
  vec2 p = (vec2(k) + 0.5 - uOriginFrac) / uZoom;
  float h = 0.5 / uZoom;
  // At whole zooms coverage is decided on whole pixels, so the preview and an export agree exactly.
  float cover = uExact
    ? (all(greaterThanEqual(k, ivec2(0))) && all(lessThan(k, uFramePx)) ? 1.0 : 0.0)
    : coverage1(p.x - h, p.x + h, 0.0, uFrame.x) * coverage1(p.y - h, p.y + h, 0.0, uFrame.y);
  vec4 paper = uTransparent ? vec4(0.0) : vec4(toLinear(uPaper / 255.0), 1.0);
  vec4 outside = uOutsideClear ? vec4(0.0) : paper;
  vec4 c = vec4(0.0);
  float mask = 0.0;
  if (cover > 0.0) {
    vec2 q = uCurve > 0.0 ? warp(p) : p;
    mask = uCurve > 0.0 ? clamp(0.5 - screenDistance(q) * uZoom, 0.0, 1.0) : 1.0;
    if (mask > 0.0) {
      c = uCurve > 0.0 ? imageAt(q) : imageTexel(Pi - uRegion);
      if (uDecay > 0.0) c = max(c, uDecay * afterglowAt(q));
      if (uScanlines > 0.0) c.rgb *= scanline(q.y - h, q.y + h);
      if (uGlow > 0.0) {
        c.rgb += uGlow * bloomAt(q);
        c.a = min(1.0, max(c.a, max(max(c.r, c.g), c.b)));
      }
      if (uCurve > 0.0) c.rgb *= vignette(q);
    }
  }
  c = mix(paper, c, mask);
  c = mix(outside, c, cover);
  float a = clamp(c.a, 0.0, 1.0);
  vec3 rgb = a > 0.0 ? toSrgb(clamp(c.rgb / a, 0.0, 1.0)) : vec3(0.0);
  // Rounded to 8 bits here, as the CPU reference rounds, so a canvas and a texture store the same bytes.
  a = floor(a * 255.0 + 0.5) / 255.0;
  rgb = floor(rgb * 255.0 + 0.5) / 255.0;
  oColor = uPremultiply ? vec4(rgb * a, a) : vec4(rgb, a);
}
`;

export type DisplayProgramKey = 'fx-fold' | 'fx-down' | 'fx-up' | 'fx-display';

export const DISPLAY_PROGRAM_KEYS: readonly DisplayProgramKey[] = ['fx-fold', 'fx-down', 'fx-up', 'fx-display'];

export function displaySource(key: DisplayProgramKey): string {
  switch (key) {
    case 'fx-fold':
      return FOLD_FS;
    case 'fx-down':
      return DOWN_FS;
    case 'fx-up':
      return UP_FS;
    case 'fx-display':
      return DISPLAY_FS;
  }
}
