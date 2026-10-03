// Low-level image helpers shared by analysis, matching, inpainting and rendering.
// Everything here is DOM-free except the canvas factory, so it can run in a worker.

export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export function createCanvas(w, h) {
  w = Math.max(1, Math.ceil(w));
  h = Math.max(1, Math.ceil(h));
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }
  return new OffscreenCanvas(w, h);
}

export function ctx2d(canvas, readback = true) {
  return canvas.getContext('2d', readback ? { willReadFrequently: true } : undefined);
}

/** Separable box blur on a Float32Array (in place result returned as new array). */
export function boxBlur(src, w, h, r) {
  if (r <= 0) return Float32Array.from(src);
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  const win = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let acc = 0;
    for (let x = -r; x <= r; x++) acc += src[row + clamp(x, 0, w - 1)];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = acc / win;
      acc += src[row + Math.min(x + r + 1, w - 1)] - src[row + Math.max(x - r, 0)];
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) acc += tmp[clamp(y, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc / win;
      acc += tmp[Math.min(y + r + 1, h - 1) * w + x] - tmp[Math.max(y - r, 0) * w + x];
    }
  }
  return out;
}

/**
 * Gaussian blur of a single-channel float image. Uses a true separable kernel
 * for small sigmas (accuracy matters for blur matching) and 3 box passes otherwise.
 */
export function gaussianBlur(src, w, h, sigma) {
  if (!(sigma > 0.05)) return Float32Array.from(src);
  if (sigma > 6) {
    // Approximate with three box blurs (Kovesi).
    const n = 3;
    const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
    let wl = Math.floor(wIdeal);
    if (wl % 2 === 0) wl--;
    const m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
    let out = src;
    for (let i = 0; i < n; i++) out = boxBlur(out, w, h, ((i < m ? wl : wl + 2) - 1) / 2);
    return out;
  }
  const r = Math.max(1, Math.ceil(sigma * 3));
  const k = new Float32Array(2 * r + 1);
  let s = 0;
  for (let i = -r; i <= r; i++) {
    k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma));
    s += k[i + r];
  }
  for (let i = 0; i < k.length; i++) k[i] /= s;
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -r; i <= r; i++) acc += src[row + clamp(x + i, 0, w - 1)] * k[i + r];
      tmp[row + x] = acc;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -r; i <= r; i++) acc += tmp[clamp(y + i, 0, h - 1) * w + x] * k[i + r];
      out[y * w + x] = acc;
    }
  }
  return out;
}

/** Gaussian blur of premultiplied RGBA data (Uint8ClampedArray), returns new array. */
export function blurRGBA(data, w, h, sigma) {
  if (!(sigma > 0.05)) return data;
  const n = w * h;
  const ch = [new Float32Array(n), new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) {
    const a = data[i * 4 + 3] / 255;
    ch[0][i] = data[i * 4] * a;
    ch[1][i] = data[i * 4 + 1] * a;
    ch[2][i] = data[i * 4 + 2] * a;
    ch[3][i] = data[i * 4 + 3];
  }
  const b = ch.map((c) => gaussianBlur(c, w, h, sigma));
  const out = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    const a = b[3][i];
    out[i * 4 + 3] = a;
    if (a > 0.01) {
      const inv = 255 / a;
      out[i * 4] = b[0][i] * inv;
      out[i * 4 + 1] = b[1][i] * inv;
      out[i * 4 + 2] = b[2][i] * inv;
    }
  }
  return out;
}

/**
 * Exact Euclidean distance transform (Felzenszwalb & Huttenlocher).
 * Returns, for every pixel, the distance to the nearest pixel where `feature` is truthy.
 */
export function distanceTransform(feature, w, h) {
  const INF = 1e20;
  const f = new Float64Array(Math.max(w, h));
  const d = new Float64Array(Math.max(w, h));
  const v = new Int32Array(Math.max(w, h));
  const z = new Float64Array(Math.max(w, h) + 1);
  const grid = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) grid[i] = feature[i] ? 0 : INF;

  const dt1 = (n) => {
    let k = 0;
    v[0] = 0;
    z[0] = -INF;
    z[1] = INF;
    for (let q = 1; q < n; q++) {
      let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) {
        k--;
        s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      }
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < n; q++) {
      while (z[k + 1] < q) k++;
      d[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
    }
  };

  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = grid[y * w + x];
    dt1(h);
    for (let y = 0; y < h; y++) grid[y * w + x] = d[y];
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = grid[y * w + x];
    dt1(w);
    for (let x = 0; x < w; x++) out[y * w + x] = Math.sqrt(d[x]);
  }
  return out;
}

/** Binary dilation with a disk of radius r. */
export function dilate(mask, w, h, r) {
  if (r <= 0) return Uint8Array.from(mask);
  const dt = distanceTransform(mask, w, h);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = dt[i] <= r ? 1 : 0;
  return out;
}

/** Binary erosion with a disk of radius r. */
export function erode(mask, w, h, r) {
  if (r <= 0) return Uint8Array.from(mask);
  const inv = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) inv[i] = mask[i] ? 0 : 1;
  const dt = distanceTransform(inv, w, h);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = dt[i] > r ? 1 : 0;
  return out;
}

/** 4-connected component labelling. Returns { labels: Int32Array, comps: [{area,x0,y0,x1,y1}] } */
export function connectedComponents(mask, w, h) {
  const labels = new Int32Array(w * h).fill(-1);
  const comps = [];
  const stack = new Int32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || labels[i] >= 0) continue;
    const id = comps.length;
    const c = { area: 0, x0: w, y0: h, x1: -1, y1: -1 };
    let sp = 0;
    stack[sp++] = i;
    labels[i] = id;
    while (sp) {
      const p = stack[--sp];
      const x = p % w;
      const y = (p - x) / w;
      c.area++;
      if (x < c.x0) c.x0 = x;
      if (x > c.x1) c.x1 = x;
      if (y < c.y0) c.y0 = y;
      if (y > c.y1) c.y1 = y;
      if (x > 0 && mask[p - 1] && labels[p - 1] < 0) { labels[p - 1] = id; stack[sp++] = p - 1; }
      if (x < w - 1 && mask[p + 1] && labels[p + 1] < 0) { labels[p + 1] = id; stack[sp++] = p + 1; }
      if (y > 0 && mask[p - w] && labels[p - w] < 0) { labels[p - w] = id; stack[sp++] = p - w; }
      if (y < h - 1 && mask[p + w] && labels[p + w] < 0) { labels[p + w] = id; stack[sp++] = p + w; }
    }
    comps.push(c);
  }
  return { labels, comps };
}

// ---------------------------------------------------------------- color

const srgbToLinear = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  srgbToLinear[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** sRGB (0-255 ints) to CIE Lab. */
export function rgbToLab(r, g, b, out = [0, 0, 0]) {
  const R = srgbToLinear[r | 0];
  const G = srgbToLinear[g | 0];
  const B = srgbToLinear[b | 0];
  let x = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
  let y = R * 0.2126 + G * 0.7152 + B * 0.0722;
  let z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
  const fx = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  x = fx(x);
  y = fx(y);
  z = fx(z);
  out[0] = 116 * y - 16;
  out[1] = 500 * (x - y);
  out[2] = 200 * (y - z);
  return out;
}

export const colorDist2 = (a, b) => {
  const d0 = a[0] - b[0];
  const d1 = a[1] - b[1];
  const d2 = a[2] - b[2];
  return d0 * d0 + d1 * d1 + d2 * d2;
};

export function rgbToHex([r, g, b]) {
  const h = (v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

export function hexToRgb(hex) {
  let s = String(hex).replace('#', '').trim();
  if (s.length === 3) s = s.split('').map((c) => c + c).join('');
  const n = parseInt(s, 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Seeded PRNG (mulberry32) so results are reproducible. */
export function rng(seed = 1234567) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * k-means on an array of 3-vectors (Float32Array, stride 3) with k-means++ init.
 * Returns { centers: [[..],...], assign: Int32Array }
 */
export function kmeans(points, k, { iters = 12, seed = 7 } = {}) {
  const n = points.length / 3;
  const rand = rng(seed);
  k = Math.max(1, Math.min(k, n));
  const centers = [];
  const first = Math.floor(rand() * n);
  centers.push([points[first * 3], points[first * 3 + 1], points[first * 3 + 2]]);
  const dmin = new Float64Array(n).fill(Infinity);
  while (centers.length < k) {
    const c = centers[centers.length - 1];
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const d0 = points[i * 3] - c[0];
      const d1 = points[i * 3 + 1] - c[1];
      const d2 = points[i * 3 + 2] - c[2];
      const d = d0 * d0 + d1 * d1 + d2 * d2;
      if (d < dmin[i]) dmin[i] = d;
      sum += dmin[i];
    }
    if (sum <= 1e-9) break;
    let t = rand() * sum;
    let pick = n - 1;
    for (let i = 0; i < n; i++) {
      t -= dmin[i];
      if (t <= 0) { pick = i; break; }
    }
    centers.push([points[pick * 3], points[pick * 3 + 1], points[pick * 3 + 2]]);
  }
  const assign = new Int32Array(n);
  for (let it = 0; it < iters; it++) {
    const sums = centers.map(() => [0, 0, 0, 0]);
    let changed = 0;
    for (let i = 0; i < n; i++) {
      let best = 0;
      let bd = Infinity;
      for (let j = 0; j < centers.length; j++) {
        const c = centers[j];
        const d0 = points[i * 3] - c[0];
        const d1 = points[i * 3 + 1] - c[1];
        const d2 = points[i * 3 + 2] - c[2];
        const d = d0 * d0 + d1 * d1 + d2 * d2;
        if (d < bd) { bd = d; best = j; }
      }
      if (assign[i] !== best) changed++;
      assign[i] = best;
      const s = sums[best];
      s[0] += points[i * 3];
      s[1] += points[i * 3 + 1];
      s[2] += points[i * 3 + 2];
      s[3]++;
    }
    for (let j = 0; j < centers.length; j++) {
      const s = sums[j];
      if (s[3] > 0) centers[j] = [s[0] / s[3], s[1] / s[3], s[2] / s[3]];
    }
    if (it > 1 && changed === 0) break;
  }
  return { centers, assign };
}

/** Median of a numeric array (copy). */
export function median(arr) {
  if (!arr.length) return 0;
  const a = Float64Array.from(arr).sort();
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

export function percentile(arr, p) {
  if (!arr.length) return 0;
  const a = Float64Array.from(arr).sort();
  return a[clamp(Math.round((a.length - 1) * p), 0, a.length - 1)];
}

/** Bilinear sample of a float single-channel image (0 outside). */
export function sampleBilinear(img, w, h, x, y) {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const g = (xx, yy) => (xx < 0 || yy < 0 || xx >= w || yy >= h ? 0 : img[yy * w + xx]);
  return (
    g(x0, y0) * (1 - fx) * (1 - fy) +
    g(x0 + 1, y0) * fx * (1 - fy) +
    g(x0, y0 + 1) * (1 - fx) * fy +
    g(x0 + 1, y0 + 1) * fx * fy
  );
}

/** Area-averaging resize of a float single-channel image. */
export function resizeFloat(src, sw, sh, dw, dh) {
  dw = Math.max(1, Math.round(dw));
  dh = Math.max(1, Math.round(dh));
  const out = new Float32Array(dw * dh);
  const sx = sw / dw;
  const sy = sh / dh;
  if (sx <= 1 && sy <= 1) {
    for (let y = 0; y < dh; y++) {
      for (let x = 0; x < dw; x++) {
        out[y * dw + x] = sampleBilinear(src, sw, sh, (x + 0.5) * sx - 0.5, (y + 0.5) * sy - 0.5);
      }
    }
    return out;
  }
  for (let y = 0; y < dh; y++) {
    const y0 = y * sy;
    const y1 = y0 + sy;
    for (let x = 0; x < dw; x++) {
      const x0 = x * sx;
      const x1 = x0 + sx;
      let acc = 0;
      let wsum = 0;
      for (let yy = Math.floor(y0); yy < Math.ceil(y1) && yy < sh; yy++) {
        const wy = Math.min(yy + 1, y1) - Math.max(yy, y0);
        if (wy <= 0) continue;
        for (let xx = Math.floor(x0); xx < Math.ceil(x1) && xx < sw; xx++) {
          const wx = Math.min(xx + 1, x1) - Math.max(xx, x0);
          if (wx <= 0) continue;
          acc += src[yy * sw + xx] * wx * wy;
          wsum += wx * wy;
        }
      }
      out[y * dw + x] = wsum ? acc / wsum : 0;
    }
  }
  return out;
}

export const nextFrame = () => new Promise((r) => setTimeout(r, 0));
