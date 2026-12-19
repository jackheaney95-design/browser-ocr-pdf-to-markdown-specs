// SPDX-License-Identifier: CC0-1.0
import { describe, expect, test } from 'bun:test';
import {
  adaptiveThreshold,
  binarizeGlobal,
  contrastStretch,
  DEFAULT_PREPROCESS,
  estimateSkew,
  grayToRgba,
  histogram,
  invert,
  mean,
  ocrScale,
  otsuThreshold,
  preprocess,
  rotateGray,
  toGrayscale,
} from '../src/preprocess';

/** White page with horizontal black "text lines" (bars), optionally rotated by deg. */
function linesImage(w: number, h: number, deg = 0): Uint8Array {
  const g = new Uint8Array(w * h).fill(255);
  for (let y0 = 20; y0 < h - 20; y0 += 24) for (let y = y0; y < y0 + 8; y++) for (let x = 20; x < w - 20; x++) g[y * w + x] = 0;
  return deg ? rotateGray(g, w, h, deg) : g;
}

describe('pixel utilities', () => {
  test('grayscale uses BT.601 luma and composites alpha over white', () => {
    const g = toGrayscale(new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 0, 0, 0, 0]));
    expect([...g]).toEqual([76, 150, 29, 255]);
  });

  test('histogram / mean / invert', () => {
    const g = new Uint8Array([0, 0, 255, 10]);
    expect(histogram(g)[0]).toBe(2);
    expect(mean(g)).toBeCloseTo(66.25, 5);
    expect([...invert(g)]).toEqual([255, 255, 0, 245]);
  });

  test('contrast stretch maps a faded 100..180 range to full 0..255', () => {
    const g = new Uint8Array(1000);
    for (let i = 0; i < 1000; i++) g[i] = 100 + Math.round((i / 999) * 80);
    const s = contrastStretch(g);
    expect(Math.min(...s)).toBe(0);
    expect(Math.max(...s)).toBe(255);
    expect(contrastStretch(new Uint8Array([7, 7, 7]))).toEqual(new Uint8Array([7, 7, 7]));
  });

  test('Otsu threshold separates a bimodal image', () => {
    const g = new Uint8Array(2000);
    for (let i = 0; i < 2000; i++) g[i] = i < 600 ? 30 + (i % 20) : 200 + (i % 30);
    const t = otsuThreshold(g);
    expect(t).toBeGreaterThanOrEqual(49);
    expect(t).toBeLessThan(200);
    const b = binarizeGlobal(g, t);
    expect(b.filter((v) => v === 0).length).toBe(600);
  });

  test('adaptive threshold keeps text under a strong lighting gradient', () => {
    const w = 120;
    const h = 60;
    const g = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) g[y * w + x] = 90 + Math.round((x / w) * 160);
    for (let y = 25; y < 33; y++) for (let x = 10; x < 110; x += 10) for (let k = 0; k < 4; k++) g[y * w + x + k] = Math.max(0, g[y * w + x + k] - 70);
    const a = adaptiveThreshold(g, w, h, 31, 12);
    const inkOnStrokes = [...Array(10).keys()].every((i) => a[29 * w + 10 + i * 10 + 1] === 0);
    expect(inkOnStrokes).toBe(true);
    expect(a[5 * w + 5]).toBe(255);
    expect(a[5 * w + 115]).toBe(255);
    // A single global threshold can't do both ends of the gradient.
    const gl = binarizeGlobal(g, otsuThreshold(g));
    expect(gl[5 * w + 5] === 255 && gl[29 * w + 101] === 0).toBe(false);
  });

  test('grayToRgba writes opaque grey pixels', () => {
    expect([...grayToRgba(new Uint8Array([9]))]).toEqual([9, 9, 9, 255]);
  });
});

describe('deskew', () => {
  test('straight text estimates ~0°', () => {
    expect(Math.abs(estimateSkew(linesImage(200, 160), 200, 160))).toBeLessThanOrEqual(0.25);
  });

  test('rotation by +3° and -2.5° is detected, and correcting it restores ~0°', () => {
    for (const deg of [3, -2.5]) {
      const img = linesImage(220, 180, deg);
      const est = estimateSkew(img, 220, 180);
      expect(Math.abs(est - deg)).toBeLessThanOrEqual(0.5);
      const fixed = rotateGray(img, 220, 180, -est);
      expect(Math.abs(estimateSkew(fixed, 220, 180))).toBeLessThanOrEqual(0.5);
    }
  });

  test('blank image -> 0 and rotateGray(0) is a copy', () => {
    const blank = new Uint8Array(400).fill(255);
    expect(estimateSkew(blank, 20, 20)).toBe(0);
    const c = rotateGray(blank, 20, 20, 0);
    expect(c).toEqual(blank);
    expect(c).not.toBe(blank);
  });
});

describe('preprocess pipeline', () => {
  const rgbaOf = (g: Uint8Array) => {
    const out = new Uint8ClampedArray(g.length * 4);
    g.forEach((v, i) => out.set([v, v, v, 255], i * 4));
    return out;
  };

  test('default: grayscale + contrast, no binarise', () => {
    const r = preprocess(rgbaOf(linesImage(60, 60)), 60, 60);
    expect(DEFAULT_PREPROCESS).toEqual({ grayscale: true, contrast: true, binarize: 'none', deskew: false });
    expect(r.steps).toEqual(['grayscale', 'contrast stretch']);
    expect(r.rgba.length).toBe(60 * 60 * 4);
  });

  test('dark background is inverted; Otsu reports its threshold; deskew reports the angle', () => {
    const dark = invert(linesImage(200, 160, 3));
    const r = preprocess(rgbaOf(dark), 200, 160, { grayscale: true, contrast: true, binarize: 'otsu', deskew: true });
    expect(r.inverted).toBe(true);
    expect(r.steps[1]).toBe('invert (light text on dark)');
    expect(Math.abs(r.skew - 3)).toBeLessThanOrEqual(0.5);
    expect(r.steps.some((s) => s.startsWith('deskew -'))).toBe(true);
    expect(r.threshold).not.toBeNull();
    expect(new Set(r.gray).size).toBeLessThanOrEqual(2);
  });

  test('adaptive mode output is pure black/white', () => {
    const r = preprocess(rgbaOf(linesImage(80, 80)), 80, 80, { grayscale: true, contrast: false, binarize: 'adaptive', deskew: false });
    expect(r.steps).toContain('adaptive binarise');
    expect([...new Set(r.gray)].sort()).toEqual([0, 255]);
  });

  test('ocrScale up-scales small images, caps huge ones', () => {
    expect(ocrScale(800, 400)).toBe(2);
    expect(ocrScale(300, 200)).toBe(3);
    expect(ocrScale(2000, 1000)).toBe(1);
    expect(ocrScale(6400, 100)).toBe(0.5);
    expect(ocrScale(0, 0)).toBe(1);
  });
});
