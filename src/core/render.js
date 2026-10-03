// Renders text layers. The same code path is used for preview, export and for
// fitting a layer onto the original text, so what you see is what was matched.

import { createCanvas, ctx2d, blurRGBA } from './image.js';
import { fontSpec } from './fonts.js';

const DEG = Math.PI / 180;
let mctx = null;
const measureCtx = () => (mctx ||= ctx2d(createCanvas(8, 8)));

export const hasLetterSpacing = (() => {
  try {
    return 'letterSpacing' in ctx2d(createCanvas(2, 2));
  } catch {
    return false;
  }
})();

/** Paragraph direction: any Hebrew/Arabic letter makes it RTL (mixed lines in Hebrew designs). */
export function detectDirection(text) {
  return /[\u0590-\u06FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(text || '') ? 'rtl' : 'ltr';
}

export function setupTextCtx(ctx, layer, css) {
  ctx.font = fontSpec(css, layer.weight, layer.italic, layer.size);
  if (hasLetterSpacing) ctx.letterSpacing = `${(+layer.letterSpacing || 0).toFixed(3)}px`;
  ctx.direction = layer.direction === 'rtl' || layer.direction === 'ltr' ? layer.direction : detectDirection(layer.text);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  if ('fontKerning' in ctx) ctx.fontKerning = 'normal';
}

/** Per-line layout in the layer's local (unrotated) frame; baseline of line 0 at y=0. */
export function layoutLayer(layer, css) {
  const ctx = measureCtx();
  setupTextCtx(ctx, layer, css);
  const lh = layer.size * (layer.lineHeight || 1.2);
  return String(layer.text ?? '').split('\n').map((text, i) => {
    const m = ctx.measureText(text || ' ');
    const width = text ? m.width : 0;
    const ox = layer.align === 'left' ? 0 : layer.align === 'right' ? -width : -width / 2;
    return {
      text,
      width,
      ox,
      y: i * lh,
      asc: Math.max(m.fontBoundingBoxAscent || 0, m.actualBoundingBoxAscent || 0, layer.size * 0.9),
      desc: Math.max(m.fontBoundingBoxDescent || 0, m.actualBoundingBoxDescent || 0, layer.size * 0.3),
      left: m.actualBoundingBoxLeft || 0,
      right: m.actualBoundingBoxRight || width,
    };
  });
}

/** Axis-aligned bounds (image coordinates) of everything the layer may paint. */
export function layerBounds(layer, css, { fillOnly = false } = {}) {
  const lines = layoutLayer(layer, css);
  const t = (layer.rotation || 0) * DEG;
  const tanS = Math.tan((layer.slant || 0) * DEG);
  const sx = layer.scaleX || 1;
  const stroke = !fillOnly && layer.stroke?.on ? layer.stroke.width : 0;
  const blur = fillOnly ? 0 : layer.blur || 0;
  const pad = stroke + blur * 3 + 2 + layer.size * 0.08;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const c = Math.cos(t);
  const s = Math.sin(t);
  for (const L of lines) {
    const lx0 = L.ox - Math.max(0, L.left) - layer.size * 0.1;
    const lx1 = L.ox + Math.max(L.width, L.right) + layer.size * 0.1;
    const top = L.y - L.asc;
    const bot = L.y + L.desc;
    const shTop = tanS * L.asc;
    const shBot = -tanS * L.desc;
    const pts = [
      [lx0 + Math.min(shTop, shBot), top], [lx1 + Math.max(shTop, shBot), top],
      [lx0 + Math.min(shTop, shBot), bot], [lx1 + Math.max(shTop, shBot), bot],
    ];
    for (const [px, py] of pts) {
      const X = layer.x + (px * sx) * c - py * s;
      const Y = layer.y + (px * sx) * s + py * c;
      if (X < x0) x0 = X;
      if (X > x1) x1 = X;
      if (Y < y0) y0 = Y;
      if (Y > y1) y1 = Y;
    }
  }
  x0 -= pad; y0 -= pad; x1 += pad; y1 += pad;
  if (!fillOnly && layer.shadow?.on) {
    const sh = layer.shadow;
    const e = (sh.blur || 0) * 3;
    x0 = Math.min(x0, x0 + sh.dx - e);
    y0 = Math.min(y0, y0 + sh.dy - e);
    x1 = Math.max(x1, x1 + sh.dx + e);
    y1 = Math.max(y1, y1 + sh.dy + e);
  }
  return { x: Math.floor(x0), y: Math.floor(y0), w: Math.ceil(x1) - Math.floor(x0), h: Math.ceil(y1) - Math.floor(y0) };
}

function drawText(ctx, layer, css, lines, { fillStyle, stroke }) {
  const tanS = Math.tan((layer.slant || 0) * DEG);
  ctx.translate(layer.x, layer.y);
  ctx.rotate((layer.rotation || 0) * DEG);
  ctx.scale(layer.scaleX || 1, 1);
  setupTextCtx(ctx, layer, css);
  for (const L of lines) {
    if (!L.text) continue;
    ctx.save();
    ctx.translate(0, L.y);
    if (tanS) ctx.transform(1, 0, -tanS, 1, 0, 0);
    if (stroke) {
      ctx.lineJoin = 'round';
      ctx.miterLimit = 2;
      ctx.lineWidth = stroke.width * 2;
      ctx.strokeStyle = stroke.color;
      ctx.strokeText(L.text, L.ox, 0);
    }
    ctx.fillStyle = fillStyle;
    ctx.fillText(L.text, L.ox, 0);
    ctx.restore();
  }
}

/**
 * Renders a layer into its own canvas.
 * @returns {{canvas, x, y, w, h}} position in image coordinates
 */
export function renderLayer(layer, css) {
  const b = layerBounds(layer, css);
  const w = Math.max(1, Math.min(b.w, 16384));
  const h = Math.max(1, Math.min(b.h, 16384));
  const canvas = createCanvas(w, h);
  const ctx = ctx2d(canvas);
  const lines = layoutLayer(layer, css);
  const stroke = layer.stroke?.on && layer.stroke.width > 0 ? layer.stroke : null;
  const draw = (target) => {
    target.save();
    target.setTransform(1, 0, 0, 1, -b.x, -b.y);
    drawText(target, layer, css, lines, { fillStyle: layer.color || '#000', stroke });
    target.restore();
  };
  if (layer.shadow?.on) {
    const tmp = createCanvas(w, h);
    const tctx = ctx2d(tmp);
    draw(tctx);
    const sh = layer.shadow;
    ctx.save();
    ctx.shadowColor = sh.color || 'rgba(0,0,0,0.5)';
    ctx.shadowBlur = (sh.blur || 0) * 2;
    ctx.shadowOffsetX = sh.dx || 0;
    ctx.shadowOffsetY = sh.dy || 0;
    ctx.drawImage(tmp, 0, 0);
    ctx.restore();
  } else {
    draw(ctx);
  }
  if (layer.blur > 0.05) {
    const id = ctx.getImageData(0, 0, w, h);
    const blurred = blurRGBA(id.data, w, h, layer.blur);
    id.data.set(blurred);
    ctx.putImageData(id, 0, 0);
  }
  return { canvas, x: b.x, y: b.y, w, h };
}

let fitCanvas = null;
/**
 * Renders only the fill (black, no effects) into a region and returns its coverage.
 * Used for fitting a layer onto the original text.
 */
export function renderFillAlpha(layer, css, region) {
  if (!fitCanvas || fitCanvas.width < region.w || fitCanvas.height < region.h) {
    fitCanvas = createCanvas(Math.max(region.w, fitCanvas?.width || 0), Math.max(region.h, fitCanvas?.height || 0));
  }
  const ctx = ctx2d(fitCanvas);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, region.w, region.h);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, -region.x, -region.y);
  drawText(ctx, layer, css, layoutLayer(layer, css), { fillStyle: '#000', stroke: null });
  ctx.restore();
  const d = ctx.getImageData(0, 0, region.w, region.h).data;
  const out = new Float32Array(region.w * region.h);
  for (let i = 0; i < out.length; i++) out[i] = d[i * 4 + 3] / 255;
  return out;
}

/** Corners (image coords) of the text block of a layer: used for selection outline & hit tests. */
export function layerQuad(layer, css) {
  const lines = layoutLayer(layer, css);
  const t = (layer.rotation || 0) * DEG;
  const sx = layer.scaleX || 1;
  let x0 = Infinity, x1 = -Infinity;
  for (const L of lines) {
    x0 = Math.min(x0, L.ox);
    x1 = Math.max(x1, L.ox + Math.max(L.width, 1));
  }
  if (!Number.isFinite(x0)) { x0 = 0; x1 = layer.size; }
  const first = lines[0];
  const last = lines[lines.length - 1];
  const asc = first ? first.asc * 0.92 : layer.size;
  const y0 = -asc;
  const y1 = (last ? last.y + last.desc * 0.9 : layer.size * 0.3);
  const pad = Math.max(2, layer.size * 0.06);
  const c = Math.cos(t), s = Math.sin(t);
  return [[x0 - pad, y0 - pad], [x1 + pad, y0 - pad], [x1 + pad, y1 + pad], [x0 - pad, y1 + pad]].map(([px, py]) => ({
    x: layer.x + px * sx * c - py * s,
    y: layer.y + px * sx * s + py * c,
  }));
}

export function pointInQuad(q, x, y) {
  let inside = false;
  for (let i = 0, j = q.length - 1; i < q.length; j = i++) {
    const xi = q[i].x, yi = q[i].y, xj = q[j].x, yj = q[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
