// Document model: original image, erase patches, text layers, undo history.

import { createCanvas, ctx2d } from '../core/image.js';

let uid = 0;
export const newId = (p = 'id') => `${p}${Date.now().toString(36)}${(uid++).toString(36)}`;

export function cloneLayer(L) {
  return {
    ...L,
    stroke: { ...(L.stroke || {}) },
    shadow: { ...(L.shadow || {}) },
  };
}

export function defaultLayer(over = {}) {
  return {
    id: newId('L'),
    text: '',
    fontKey: 'google:Heebo',
    weight: 400,
    italic: false,
    slant: 0,
    size: 32,
    letterSpacing: 0,
    lineHeight: 1.2,
    scaleX: 1,
    color: '#000000',
    opacity: 1,
    align: 'right',
    direction: 'auto',
    x: 0,
    y: 0,
    rotation: 0,
    blur: 0,
    stroke: { on: false, color: '#000000', width: 2 },
    shadow: { on: false, color: 'rgba(0,0,0,0.5)', dx: 2, dy: 2, blur: 2 },
    visible: true,
    patchId: null,
    ...over,
  };
}

export class Doc {
  /** @param {HTMLCanvasElement} original */
  constructor(original, name = 'image') {
    this.name = name;
    this.original = original;
    this.width = original.width;
    this.height = original.height;
    this.base = createCanvas(this.width, this.height);
    this.patches = [];
    this.layers = [];
    this.ocr = null;
    this.charset = '';
    this.rebuildBase();
    this.history = new History(this);
  }

  rebuildBase() {
    const ctx = ctx2d(this.base);
    ctx.clearRect(0, 0, this.width, this.height);
    ctx.drawImage(this.original, 0, 0);
    for (const p of this.patches) ctx.drawImage(p.canvas, p.x, p.y);
  }

  addPatch(patch) {
    this.patches.push(patch);
    ctx2d(this.base).drawImage(patch.canvas, patch.x, patch.y);
  }

  removePatch(id) {
    const n = this.patches.length;
    this.patches = this.patches.filter((p) => p.id !== id);
    if (this.patches.length !== n) this.rebuildBase();
  }

  getLayer(id) {
    return this.layers.find((l) => l.id === id) || null;
  }

  /** Pixels of the current background (original + patches) in a rectangle. */
  baseData(x, y, w, h) {
    return ctx2d(this.base).getImageData(x, y, w, h);
  }

  snapshot() {
    return { layers: this.layers.map(cloneLayer), patches: this.patches.slice() };
  }

  restore(s) {
    this.layers = s.layers.map(cloneLayer);
    const same = s.patches.length === this.patches.length && s.patches.every((p, i) => p === this.patches[i]);
    if (!same) {
      this.patches = s.patches.slice();
      this.rebuildBase();
    }
  }
}

export class History {
  constructor(doc, limit = 120) {
    this.doc = doc;
    this.limit = limit;
    this.stack = [doc.snapshot()];
    this.index = 0;
  }

  commit() {
    this.stack = this.stack.slice(0, this.index + 1);
    this.stack.push(this.doc.snapshot());
    if (this.stack.length > this.limit) this.stack.shift();
    this.index = this.stack.length - 1;
  }

  get canUndo() {
    return this.index > 0;
  }

  get canRedo() {
    return this.index < this.stack.length - 1;
  }

  undo() {
    if (!this.canUndo) return false;
    this.index--;
    this.doc.restore(this.stack[this.index]);
    return true;
  }

  redo() {
    if (!this.canRedo) return false;
    this.index++;
    this.doc.restore(this.stack[this.index]);
    return true;
  }
}

/** Builds a patch canvas that only contains the filled hole pixels. */
export function makePatch(x, y, w, h, rgba, mask, layerId = null) {
  const canvas = createCanvas(w, h);
  const ctx = ctx2d(canvas);
  const id = ctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    if (!mask[i]) continue;
    id.data[i * 4] = rgba[i * 4];
    id.data[i * 4 + 1] = rgba[i * 4 + 1];
    id.data[i * 4 + 2] = rgba[i * 4 + 2];
    id.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(id, 0, 0);
  return { id: newId('P'), x, y, w, h, canvas, layerId };
}
