// Dev-only harness: exercises the core pipeline on synthetic images.
import { FontRegistry, fontSpec } from '../src/core/fonts.js';
import { analyzeText } from '../src/core/analysis.js';
import { matchFont, placeText, fitLayer } from '../src/core/matcher.js';
import { inpaint } from '../src/core/inpaint.js';
import { renderLayer } from '../src/core/render.js';
import { createCanvas, ctx2d } from '../src/core/image.js';

const registry = new FontRegistry();
window.registry = registry;

function fbm(w, h, seed = 3) {
  // value-noise fBm, 5 octaves
  const lat = (gx, gy, s) => {
    let n = (gx * 374761393 + gy * 668265263 + s * 2147483647) | 0;
    n = (n ^ (n >>> 13)) * 1274126177;
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
  };
  const noise = (x, y, s) => {
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
    const a = lat(x0, y0, s), b = lat(x0 + 1, y0, s), c = lat(x0, y0 + 1, s), d = lat(x0 + 1, y0 + 1, s);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  };
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let f = 0, amp = 0.5, freq = 1 / 64;
    for (let o = 0; o < 6; o++) { f += amp * noise(x * freq, y * freq, seed + o); amp *= 0.55; freq *= 2; }
    out[y * w + x] = f;
  }
  return out;
}

function drawBackground(ctx, w, h, bg) {
  if (bg === 'fbm') {
    const f = fbm(w, h);
    const id = ctx.createImageData(w, h);
    for (let i = 0; i < w * h; i++) {
      const v = f[i];
      id.data[i * 4] = 60 + 150 * v; id.data[i * 4 + 1] = 90 + 120 * v * v + 40 * (i % w) / w; id.data[i * 4 + 2] = 40 + 160 * (1 - v) * 0.6;
      id.data[i * 4 + 3] = 255;
    }
    ctx.putImageData(id, 0, 0);
    return;
  }
  if (bg === 'bricks') {
    ctx.fillStyle = '#9a9488'; ctx.fillRect(0, 0, w, h);
    const f = fbm(w, h, 11);
    for (let row = 0; row * 34 < h; row++) {
      for (let col = -1; col * 72 < w; col++) {
        const x = col * 72 + (row % 2 ? 36 : 0) + 3, y = row * 34 + 3;
        const shade = 140 + ((row * 7 + col * 13) % 5) * 12;
        ctx.fillStyle = `rgb(${shade + 30},${shade * 0.55},${shade * 0.4})`;
        ctx.fillRect(x, y, 66, 28);
      }
    }
    const id = ctx.getImageData(0, 0, w, h);
    for (let i = 0; i < w * h; i++) { const n = (f[i] - 0.5) * 50; for (let k = 0; k < 3; k++) id.data[i * 4 + k] += n; }
    ctx.putImageData(id, 0, 0);
    return;
  }
  if (bg === 'gradient') {
    const g = ctx.createLinearGradient(0, 0, w, h);
    g.addColorStop(0, '#1e3c72');
    g.addColorStop(1, '#2a5298');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
  } else if (bg === 'noise') {
    ctx.fillStyle = '#d8d0c0';
    ctx.fillRect(0, 0, w, h);
    const id = ctx.getImageData(0, 0, w, h);
    let s = 1;
    for (let i = 0; i < id.data.length; i += 4) {
      s = (s * 16807) % 2147483647;
      const n = ((s / 2147483647) - 0.5) * 30;
      id.data[i] += n; id.data[i + 1] += n; id.data[i + 2] += n;
    }
    ctx.putImageData(id, 0, 0);
  } else if (bg === 'photo') {
    // synthetic "photo": smooth blobs + stripes + noise
    for (let i = 0; i < 40; i++) {
      const x = (i * 97) % w, y = (i * 53) % h, r = 30 + (i * 17) % 80;
      const g = ctx.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, `hsl(${(i * 37) % 360},60%,${40 + (i % 5) * 8}%)`);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
    }
    ctx.globalAlpha = 0.15;
    for (let x = 0; x < w; x += 6) { ctx.fillStyle = x % 12 ? '#fff' : '#000'; ctx.fillRect(x, 0, 3, h); }
    ctx.globalAlpha = 1;
  } else {
    ctx.fillStyle = bg || '#ffffff';
    ctx.fillRect(0, 0, w, h);
  }
}

/** Builds a test image and returns ground truth. */
window.makeTest = async (o) => {
  const w = o.w || 900, h = o.h || 300;
  const c = createCanvas(w, h);
  const ctx = ctx2d(c);
  if (o.bg === 'photo') { ctx.fillStyle = '#556'; ctx.fillRect(0, 0, w, h); }
  drawBackground(ctx, w, h, o.bg);
  const info = registry.get(`google:${o.family}`);
  await registry.ensureText(info, o.weight, !!o.italic, o.text);
  ctx.save();
  ctx.translate(o.x ?? 60, o.y ?? 170);
  ctx.rotate(((o.rotation || 0) * Math.PI) / 180);
  if (o.slant) ctx.transform(1, 0, -Math.tan((o.slant * Math.PI) / 180), 1, 0, 0);
  ctx.font = fontSpec(info.css, o.weight, !!o.italic, o.size);
  ctx.direction = /[֐-׿]/.test(o.text) ? 'rtl' : 'ltr';
  ctx.textAlign = 'left';
  ctx.fontKerning = o.kerning || 'normal';
  if (o.ls) ctx.letterSpacing = `${o.ls}px`;
  if (o.stroke) { ctx.lineJoin = 'round'; ctx.lineWidth = o.stroke.width * 2; ctx.strokeStyle = o.stroke.color; ctx.strokeText(o.text, 0, 0); }
  ctx.fillStyle = o.color || '#111';
  ctx.fillText(o.text, 0, 0);
  const m = ctx.measureText(o.text);
  ctx.restore();
  if (o.blur) {
    const t = createCanvas(w, h);
    const tc = ctx2d(t);
    tc.filter = `blur(${o.blur}px)`;
    tc.drawImage(c, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(t, 0, 0);
  }
  if (o.jpeg) {
    const url = c.toDataURL('image/jpeg', o.jpeg);
    const img = new Image();
    await new Promise((r) => { img.onload = r; img.src = url; });
    ctx.drawImage(img, 0, 0);
  }
  // ground-truth box (approx, axis aligned)
  const x0 = (o.x ?? 60) - m.actualBoundingBoxLeft;
  const asc = m.actualBoundingBoxAscent, desc = m.actualBoundingBoxDescent;
  const box = { x0: x0 - 4, y0: (o.y ?? 170) - asc - 4, x1: x0 + m.actualBoundingBoxLeft + m.actualBoundingBoxRight + 4, y1: (o.y ?? 170) + desc + 4 };
  if (o.rotation) {
    const ang = (o.rotation * Math.PI) / 180;
    const pts = [[box.x0, box.y0], [box.x1, box.y0], [box.x0, box.y1], [box.x1, box.y1]].map(([px, py]) => {
      const dx = px - (o.x ?? 60), dy = py - (o.y ?? 170);
      return [(o.x ?? 60) + dx * Math.cos(ang) - dy * Math.sin(ang), (o.y ?? 170) + dx * Math.sin(ang) + dy * Math.cos(ang)];
    });
    box.x0 = Math.min(...pts.map((p) => p[0])); box.x1 = Math.max(...pts.map((p) => p[0]));
    box.y0 = Math.min(...pts.map((p) => p[1])); box.y1 = Math.max(...pts.map((p) => p[1]));
  }
  window.__test = { canvas: c, box, o };
  return { box };
};

window.runPipeline = async (opts = {}) => {
  const { canvas, box, o } = window.__test;
  const t0 = performance.now();
  const pad = Math.round(Math.max(6, (box.y1 - box.y0) * 0.4));
  const rx = Math.max(0, Math.floor(box.x0 - pad)), ry = Math.max(0, Math.floor(box.y0 - pad));
  const rw = Math.min(canvas.width, Math.ceil(box.x1 + pad)) - rx, rh = Math.min(canvas.height, Math.ceil(box.y1 + pad)) - ry;
  const id = ctx2d(canvas).getImageData(rx, ry, rw, rh);
  const an = analyzeText({ data: id.data, width: rw, height: rh, offsetX: rx, offsetY: ry }, box, {});
  const t1 = performance.now();
  const fonts = opts.fonts ? opts.fonts.map((f) => registry.get(`google:${f}`)) : undefined;
  const trace = opts.trace ? [] : undefined;
  const res = await matchFont(an.upright, o.text, { registry, fonts, slant: an.slant, trace });
  window.__trace = trace;
  const t2 = performance.now();
  window.__matchTimes = res.times;
  const best = res.results[0];
  const info = best.font;
  await registry.ensureText(info, best.weight, best.italic, o.text);
  const align = res.dir === 'rtl' ? 'right' : 'left';
  const pl = placeText(an, { ...best, css: info.css }, o.text, align);
  let layer = {
    text: o.text, fontKey: info.key, weight: best.weight, italic: best.italic, slant: best.slant,
    size: pl.size, letterSpacing: pl.letterSpacing, lineHeight: 1.2, scaleX: 1, color: `rgb(${an.fg.map(Math.round).join(',')})`,
    align, direction: pl.direction, x: pl.x, y: pl.y, rotation: pl.rotation, blur: 0,
    stroke: an.outline ? { on: true, color: `rgb(${an.outline.color.map(Math.round).join(',')})`, width: an.outline.width } : { on: false },
  };
  const fit = fitLayer(an, layer, info.css, { weightRange: info.variable ? info.weights : null, weights: info.variable ? null : info.weights });
  layer = fit.layer;
  const t3 = performance.now();
  // erase
  const reg = an.region;
  const inp = inpaint({ data: id.data, width: rw, height: rh, mask: an.eraseMask, method: opts.method || 'auto', tune: opts.tune || {} });
  const t4 = performance.now();
  // compose results
  const erased = createCanvas(canvas.width, canvas.height);
  const ec = ctx2d(erased);
  ec.drawImage(canvas, 0, 0);
  ec.putImageData(new ImageData(inp.data, rw, rh), reg.x, reg.y);
  const recon = createCanvas(canvas.width, canvas.height);
  const rc = ctx2d(recon);
  rc.drawImage(erased, 0, 0);
  const r = renderLayer(layer, info.css);
  rc.drawImage(r.canvas, r.x, r.y);
  // diff between original and reconstruction inside the box
  const A = ctx2d(canvas).getImageData(rx, ry, rw, rh).data;
  const B = rc.getImageData(rx, ry, rw, rh).data;
  let diff = 0;
  for (let i = 0; i < A.length; i += 4) diff += Math.abs(A[i] - B[i]) + Math.abs(A[i + 1] - B[i + 1]) + Math.abs(A[i + 2] - B[i + 2]);
  diff /= (rw * rh * 3);
  window.__last = { canvas, erased, recon, an, layer };
  return {
    truth: { family: o.family, weight: o.weight, size: o.size, rotation: o.rotation || 0 }, finalWeight: layer.weight, times: res.times,
    top: res.results.slice(0, 6).map((r) => `${r.font.family} ${r.weight}${r.italic ? 'i' : ''}${r.slant ? ` s${r.slant}` : ''} ${(r.score * 100).toFixed(1)}`),
    layer: { size: +layer.size.toFixed(2), ls: +(layer.letterSpacing || 0).toFixed(2), x: +layer.x.toFixed(2), y: +layer.y.toFixed(2), rot: layer.rotation, blur: layer.blur, color: layer.color, stroke: layer.stroke },
    analysis: { angle: an.angle, slant: an.slant, fg: an.fg.map(Math.round), bg: an.bg.map(Math.round), outline: an.outline, stroke: an.strokeWidth },
    fitErr: +fit.error.toFixed(4), meanAbsDiff: +diff.toFixed(2), inpaint: inp.method,
    ms: { analyze: Math.round(t1 - t0), match: Math.round(t2 - t1), fit: Math.round(t3 - t2), inpaint: Math.round(t4 - t3) },
  };
};

window.snapshot = () => {
  const { canvas, erased, recon } = window.__last;
  const w = canvas.width, h = canvas.height;
  const c = createCanvas(w, h * 3 + 20);
  const ctx = ctx2d(c);
  ctx.fillStyle = '#f0f'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(canvas, 0, 0);
  ctx.drawImage(erased, 0, h + 10);
  ctx.drawImage(recon, 0, 2 * h + 20);
  return c.toDataURL('image/png');
};
window.ready = true;

window.debugWeights = async (family, weights) => {
  const { an, layer } = window.__last;
  const { o } = window.__test;
  const info = registry.get(`google:${family}`);
  await registry.ensureText(info, 400, false, o.text);
  const out = [];
  const { fitLayer: fl } = await import('../src/core/matcher.js');
  for (const w of weights) {
    await registry.ensureText(info, w, false, o.text);
    const L = { ...layer, weight: w, fontKey: info.key, blur: 0 };
    const f = fl(an, L, info.css, {});
    out.push(`${w}: fitErr=${f.error.toFixed(4)} size=${f.layer.size.toFixed(2)} ls=${(f.layer.letterSpacing||0).toFixed(2)} blur=${f.layer.blur}`);
  }
  return out;
};

window.debugImages = async (family, weight) => {
  const { an } = window.__last;
  const { o } = window.__test;
  const info = registry.get(`google:${family}`);
  await registry.ensureText(info, weight, false, o.text);
  const { GlyphRenderer } = await import('../src/core/matcher.js');
  const R = new GlyphRenderer();
  const up = an.upright;
  const r = R.render(info.css, weight, 'normal', o.size, 0, 0, o.text, 'ltr');
  const W = Math.max(up.w, r.w) + 10, H = up.h + r.h + 30;
  const c = createCanvas(W, H * 2);
  const ctx = ctx2d(c);
  const id = ctx.createImageData(W, H * 2);
  for (let i = 0; i < id.data.length; i += 4) { id.data[i] = 255; id.data[i + 1] = 255; id.data[i + 2] = 255; id.data[i + 3] = 255; }
  const put = (alpha, w, h, ox, oy, ch) => {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const a = alpha[y * w + x];
      const k = ((y + oy) * W + x + ox) * 4;
      if (ch === 'all') { id.data[k] = id.data[k + 1] = id.data[k + 2] = 255 * (1 - a); }
      else id.data[k + ch] = Math.min(id.data[k + ch], 255 * (1 - a));
    }
  };
  put(up.alpha, up.w, up.h, 0, 0, 'all');
  put(r.alpha, r.w, r.h, 0, up.h + 10, 'all');
  // overlay aligned by ink boxes
  const dx = up.ink.x0 - r.ink.x0, dy = up.ink.y0 - r.ink.y0;
  put(up.alpha, up.w, up.h, 0, H, 0);
  for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
    const a = r.alpha[y * r.w + x];
    const X = x + dx, Y = y + dy + H;
    if (X < 0 || Y < H || X >= W || Y >= 2 * H) continue;
    const k = (Y * W + X) * 4;
    id.data[k + 1] = Math.min(id.data[k + 1], 255 * (1 - a));
  }
  ctx.putImageData(id, 0, 0);
  return { url: c.toDataURL(), upInk: up.ink, rInk: r.ink, upSize: [up.w, up.h], angle: an.angle, region: an.region, box: an.box };
};

window.debugErase = (scale = 2) => {
  const { canvas, erased, an } = window.__last;
  const reg = an.region;
  const W = reg.w * scale, H = reg.h * scale;
  const c = createCanvas(W, H * 3);
  const ctx = ctx2d(c);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(canvas, reg.x, reg.y, reg.w, reg.h, 0, 0, W, H);
  ctx.drawImage(erased, reg.x, reg.y, reg.w, reg.h, 0, H, W, H);
  // mask overlay
  const m = createCanvas(reg.w, reg.h);
  const mc = ctx2d(m);
  const id = mc.createImageData(reg.w, reg.h);
  for (let i = 0; i < reg.w * reg.h; i++) {
    const e = an.eraseMask[i], f = an.fillMask[i], k = an.inkMask[i];
    id.data[i * 4] = f ? 255 : 0; id.data[i * 4 + 1] = k && !f ? 255 : 0; id.data[i * 4 + 2] = e ? 255 : 0; id.data[i * 4 + 3] = e || f || k ? 200 : 0;
  }
  mc.putImageData(id, 0, 0);
  ctx.drawImage(canvas, reg.x, reg.y, reg.w, reg.h, 0, 2 * H, W, H);
  ctx.drawImage(m, 0, 0, reg.w, reg.h, 0, 2 * H, W, H);
  return c.toDataURL();
};

/** Inpaint the clean background (no text) with the text's erase mask -> isolates the algorithm. */
window.debugInpaintClean = async (tune = {}, method = 'texture') => {
  const { an } = window.__last;
  const { o } = window.__test;
  const w = o.w || 900, h = o.h || 300;
  const c = createCanvas(w, h);
  const ctx = ctx2d(c);
  if (o.bg === 'photo') { ctx.fillStyle = '#556'; ctx.fillRect(0, 0, w, h); }
  drawBackground(ctx, w, h, o.bg);
  const ar = an.region;
  const grow = tune.grow || 0;
  const reg = { x: Math.max(0, ar.x - grow), y: Math.max(0, ar.y - grow) };
  reg.w = Math.min(w, ar.x + ar.w + grow) - reg.x;
  reg.h = Math.min(h, ar.y + ar.h + grow) - reg.y;
  const mask = new Uint8Array(reg.w * reg.h);
  for (let y = 0; y < ar.h; y++) for (let x = 0; x < ar.w; x++) mask[(y + ar.y - reg.y) * reg.w + x + ar.x - reg.x] = an.eraseMask[y * ar.w + x];
  const id = ctx.getImageData(reg.x, reg.y, reg.w, reg.h);
  const t0 = performance.now();
  const res = inpaint({ data: id.data, width: reg.w, height: reg.h, mask, method, tune });
  const ms = performance.now() - t0;
  let err = 0, n = 0;
  for (let i = 0; i < reg.w * reg.h; i++) {
    if (!mask[i]) continue;
    for (let k = 0; k < 3; k++) err += Math.abs(res.data[i * 4 + k] - id.data[i * 4 + k]);
    n += 3;
  }
  const out = createCanvas(reg.w * 2, reg.h * 4);
  const oc = ctx2d(out);
  oc.imageSmoothingEnabled = false;
  const a = createCanvas(reg.w, reg.h); ctx2d(a).putImageData(id, 0, 0);
  const b = createCanvas(reg.w, reg.h); ctx2d(b).putImageData(new ImageData(res.data, reg.w, reg.h), 0, 0);
  oc.drawImage(a, 0, 0, reg.w * 2, reg.h * 2);
  oc.drawImage(b, 0, reg.h * 2, reg.w * 2, reg.h * 2);
  return { url: out.toDataURL(), mae: err / n, ms: Math.round(ms), method: res.method };
};
