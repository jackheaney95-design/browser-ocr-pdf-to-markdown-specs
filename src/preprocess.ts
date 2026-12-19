// SPDX-License-Identifier: CC0-1.0
// From ScanText (https://scantext.crispsuite.com), browser-local OCR and PDF-to-Markdown by CrispSuite.
/**
 * Image preprocessing for OCR (pure, works on raw RGBA / grayscale buffers so it runs in the browser and in tests).
 * grayscale -> optional dark-background inversion -> contrast stretch -> optional Otsu or adaptive (Bradley) binarisation
 * -> optional deskew (projection-profile skew estimate, then rotation).
 */

export type Binarize = 'none' | 'otsu' | 'adaptive';

export interface PreprocessOptions {
  grayscale: boolean;
  contrast: boolean;
  binarize: Binarize;
  deskew: boolean;
}

export const DEFAULT_PREPROCESS: PreprocessOptions = { grayscale: true, contrast: true, binarize: 'none', deskew: false };

/** ITU-R BT.601 luma from RGBA (alpha composited over white). */
export function toGrayscale(rgba: ArrayLike<number>): Uint8Array {
  const n = rgba.length >> 2;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3] / 255;
    const y = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2];
    out[i] = Math.round(y * a + 255 * (1 - a));
  }
  return out;
}

export function histogram(gray: ArrayLike<number>): Uint32Array {
  const h = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) h[gray[i]]++;
  return h;
}

export function mean(gray: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < gray.length; i++) s += gray[i];
  return gray.length ? s / gray.length : 0;
}

export function invert(gray: Uint8Array): Uint8Array {
  const out = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) out[i] = 255 - gray[i];
  return out;
}

/** Linear stretch so the `lowPct`..`highPct` percentile range maps to 0..255 (clipped). */
export function contrastStretch(gray: Uint8Array, lowPct = 0.01, highPct = 0.99): Uint8Array {
  const h = histogram(gray);
  const n = gray.length;
  let lo = 0;
  let hi = 255;
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += h[v];
    if (acc > n * lowPct) {
      lo = v;
      break;
    }
  }
  acc = 0;
  for (let v = 255; v >= 0; v--) {
    acc += h[v];
    if (acc > n * (1 - highPct)) {
      hi = v;
      break;
    }
  }
  const out = new Uint8Array(n);
  if (hi <= lo) return gray.slice();
  const scale = 255 / (hi - lo);
  for (let i = 0; i < n; i++) out[i] = Math.max(0, Math.min(255, Math.round((gray[i] - lo) * scale)));
  return out;
}

/** Otsu's method: the threshold that maximises between-class variance. Pixels <= threshold are "ink". */
export function otsuThreshold(gray: ArrayLike<number>): number {
  const h = histogram(gray);
  const total = gray.length;
  let sum = 0;
  for (let v = 0; v < 256; v++) sum += v * h[v];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let threshold = 127;
  for (let t = 0; t < 256; t++) {
    wB += h[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * h[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) {
      best = between;
      threshold = t;
    }
  }
  return threshold;
}

export function binarizeGlobal(gray: Uint8Array, threshold: number): Uint8Array {
  const out = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) out[i] = gray[i] <= threshold ? 0 : 255;
  return out;
}

/**
 * Bradley-Roth adaptive threshold using an integral image: a pixel is ink when it is `pct`% darker than the mean of the
 * `win` x `win` window around it. Handles uneven lighting and shadows on phone photos.
 */
export function adaptiveThreshold(gray: Uint8Array, width: number, height: number, win = 0, pct = 12): Uint8Array {
  const w = win || Math.max(15, Math.round(Math.min(width, height) / 16) | 1);
  const half = w >> 1;
  const integral = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      row += gray[y * width + x];
      integral[(y + 1) * (width + 1) + (x + 1)] = integral[y * (width + 1) + (x + 1)] + row;
    }
  }
  const out = new Uint8Array(gray.length);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - half);
    const y1 = Math.min(height - 1, y + half);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - half);
      const x1 = Math.min(width - 1, x + half);
      const count = (x1 - x0 + 1) * (y1 - y0 + 1);
      const s =
        integral[(y1 + 1) * (width + 1) + (x1 + 1)] - integral[y0 * (width + 1) + (x1 + 1)] - integral[(y1 + 1) * (width + 1) + x0] + integral[y0 * (width + 1) + x0];
      out[y * width + x] = gray[y * width + x] * count <= s * (1 - pct / 100) ? 0 : 255;
    }
  }
  return out;
}

/**
 * Projection-profile skew estimate. For each candidate angle the ink pixels are projected onto the rotated vertical
 * axis; text lines line up (max variance of the row histogram) at the skew angle. Returns degrees; positive means the
 * text slopes down to the right (y grows downward). Search range +-maxDeg in `step` increments.
 */
export function estimateSkew(gray: Uint8Array, width: number, height: number, maxDeg = 6, step = 0.25): number {
  const t = otsuThreshold(gray);
  const xs: number[] = [];
  const ys: number[] = [];
  let ink = 0;
  for (let i = 0; i < gray.length; i++) if (gray[i] <= t) ink++;
  const stride = Math.max(1, Math.floor(ink / 60000));
  let k = 0;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (gray[y * width + x] <= t && k++ % stride === 0) {
        xs.push(x);
        ys.push(y);
      }
  if (xs.length < 20) return 0;
  const diag = Math.ceil(Math.hypot(width, height)) * 2 + 2;
  let bestAngle = 0;
  let bestScore = -1;
  for (let a = -maxDeg; a <= maxDeg + 1e-9; a += step) {
    const r = (a * Math.PI) / 180;
    const sin = Math.sin(r);
    const cos = Math.cos(r);
    const bins = new Float64Array(diag);
    for (let i = 0; i < xs.length; i++) bins[Math.round(ys[i] * cos - xs[i] * sin) + (diag >> 1)]++;
    let score = 0;
    for (let i = 1; i < diag; i++) score += (bins[i] - bins[i - 1]) ** 2;
    if (score > bestScore + 1e-9 || (Math.abs(score - bestScore) < 1e-9 && Math.abs(a) < Math.abs(bestAngle))) {
      bestScore = score;
      bestAngle = a;
    }
  }
  return Math.round(bestAngle * 100) / 100;
}

/** Rotates the image content by `deg` about its centre (positive = clockwise on screen), filling with white. */
export function rotateGray(gray: Uint8Array, width: number, height: number, deg: number): Uint8Array {
  if (!deg) return gray.slice();
  const r = (deg * Math.PI) / 180;
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const out = new Uint8Array(gray.length).fill(255);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const sx = cos * dx + sin * dy + cx;
      const sy = -sin * dx + cos * dy + cy;
      const ix = Math.floor(sx);
      const iy = Math.floor(sy);
      if (ix < 0 || iy < 0 || ix >= width - 1 || iy >= height - 1) continue;
      const fx = sx - ix;
      const fy = sy - iy;
      const p = iy * width + ix;
      const v = gray[p] * (1 - fx) * (1 - fy) + gray[p + 1] * fx * (1 - fy) + gray[p + width] * (1 - fx) * fy + gray[p + width + 1] * fx * fy;
      out[y * width + x] = Math.round(v);
    }
  }
  return out;
}

export function grayToRgba(gray: Uint8Array): Uint8ClampedArray {
  const out = new Uint8ClampedArray(gray.length * 4);
  for (let i = 0; i < gray.length; i++) {
    out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = gray[i];
    out[i * 4 + 3] = 255;
  }
  return out;
}

export interface PreprocessResult {
  gray: Uint8Array;
  rgba: Uint8ClampedArray;
  inverted: boolean;
  threshold: number | null;
  skew: number;
  steps: string[];
}

/** Runs the selected steps in order and reports what was applied. */
export function preprocess(rgba: ArrayLike<number>, width: number, height: number, opts: PreprocessOptions = DEFAULT_PREPROCESS): PreprocessResult {
  const steps: string[] = [];
  let gray = toGrayscale(rgba);
  steps.push('grayscale');
  let inverted = false;
  if (mean(gray) < 100) {
    gray = invert(gray);
    inverted = true;
    steps.push('invert (light text on dark)');
  }
  if (opts.contrast) {
    gray = contrastStretch(gray);
    steps.push('contrast stretch');
  }
  let skew = 0;
  if (opts.deskew) {
    skew = estimateSkew(gray, width, height);
    if (Math.abs(skew) >= 0.3) {
      gray = rotateGray(gray, width, height, -skew);
      steps.push(`deskew ${skew > 0 ? '-' : '+'}${Math.abs(skew)}°`);
    } else steps.push('deskew (none needed)');
  }
  let threshold: number | null = null;
  if (opts.binarize === 'otsu') {
    threshold = otsuThreshold(gray);
    gray = binarizeGlobal(gray, threshold);
    steps.push(`Otsu binarise (t=${threshold})`);
  } else if (opts.binarize === 'adaptive') {
    gray = adaptiveThreshold(gray, width, height);
    steps.push('adaptive binarise');
  }
  return { gray, rgba: opts.grayscale || opts.contrast || opts.deskew || opts.binarize !== 'none' ? grayToRgba(gray) : Uint8ClampedArray.from(rgba), inverted, threshold, skew, steps };
}

/** Scale factor so the longer side lands in a good OCR range (small images up-scaled, huge ones capped). */
export function ocrScale(width: number, height: number, minLong = 1600, maxLong = 3200): number {
  const long = Math.max(width, height);
  if (long <= 0) return 1;
  if (long < minLong) return Math.min(3, minLong / long);
  if (long > maxLong) return maxLong / long;
  return 1;
}
