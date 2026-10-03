// Canvas viewport: zoom / pan, composited document, interactive overlays.

import { clamp } from '../core/image.js';

const MIN_Z = 0.02;
const MAX_Z = 32;

export class Viewer {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} host  callbacks: draw layers, overlay data, pointer handlers
   */
  constructor(canvas, host) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.host = host;
    this.doc = null;
    this.scale = 1;
    this.ox = 0;
    this.oy = 0;
    this.dpr = 1;
    this.compare = false;
    this.spaceDown = false;
    this.pan = null;
    this.pointer = null; // last pointer position (screen)
    this.raf = 0;
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas.parentElement);
    this.bind();
    this.resize();
  }

  setDoc(doc) {
    this.doc = doc;
    this.fit();
  }

  resize() {
    const r = this.canvas.parentElement.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.cssW = Math.max(1, r.width);
    this.cssH = Math.max(1, r.height);
    this.canvas.width = Math.round(this.cssW * this.dpr);
    this.canvas.height = Math.round(this.cssH * this.dpr);
    this.canvas.style.width = `${this.cssW}px`;
    this.canvas.style.height = `${this.cssH}px`;
    if (this.doc && !this.userZoomed) this.fit(false);
    this.requestDraw();
  }

  fit(markUser = true) {
    if (!this.doc) return;
    const pad = this.cssW < 600 ? 16 : 48;
    const z = Math.min((this.cssW - pad * 2) / this.doc.width, (this.cssH - pad * 2) / this.doc.height, 4);
    this.scale = clamp(z, MIN_Z, MAX_Z);
    this.ox = (this.cssW - this.doc.width * this.scale) / 2;
    this.oy = (this.cssH - this.doc.height * this.scale) / 2;
    if (markUser) this.userZoomed = false;
    this.host.onViewChange?.();
    this.requestDraw();
  }

  zoomAt(factor, sx = this.cssW / 2, sy = this.cssH / 2) {
    const z = clamp(this.scale * factor, MIN_Z, MAX_Z);
    const ix = (sx - this.ox) / this.scale;
    const iy = (sy - this.oy) / this.scale;
    this.scale = z;
    this.ox = sx - ix * z;
    this.oy = sy - iy * z;
    this.userZoomed = true;
    this.host.onViewChange?.();
    this.requestDraw();
  }

  setZoom(z) {
    this.zoomAt(z / this.scale);
  }

  toImage(sx, sy) {
    return { x: (sx - this.ox) / this.scale, y: (sy - this.oy) / this.scale };
  }

  toScreen(ix, iy) {
    return { x: ix * this.scale + this.ox, y: iy * this.scale + this.oy };
  }

  requestDraw() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.draw();
    });
  }

  draw() {
    const { ctx, doc } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.cssW, this.cssH);
    if (!doc) return;
    // image shadow / frame
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 24;
    ctx.fillStyle = '#000';
    ctx.fillRect(this.ox, this.oy, doc.width * this.scale, doc.height * this.scale);
    ctx.restore();

    ctx.save();
    ctx.translate(this.ox, this.oy);
    ctx.scale(this.scale, this.scale);
    ctx.imageSmoothingEnabled = this.scale < 2;
    ctx.imageSmoothingQuality = 'high';
    if (this.compare) {
      ctx.drawImage(doc.original, 0, 0);
    } else {
      ctx.drawImage(doc.base, 0, 0);
      this.host.drawLayers?.(ctx);
    }
    ctx.restore();
    if (!this.compare) this.host.drawOverlay?.(ctx, this);
  }

  bind() {
    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => this.onDown(e));
    c.addEventListener('pointermove', (e) => this.onMove(e));
    c.addEventListener('pointerup', (e) => this.onUp(e));
    c.addEventListener('pointercancel', (e) => this.onUp(e));
    c.addEventListener('pointerleave', () => {
      this.pointer = null;
      this.host.onHover?.(null);
      this.requestDraw();
    });
    c.addEventListener('dblclick', (e) => {
      const p = this.evtPoint(e);
      this.host.onDoubleClick?.(this.toImage(p.x, p.y), e);
    });
    c.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    // touch pinch
    this.touches = new Map();
  }

  evtPoint(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  onWheel(e) {
    if (!this.doc) return;
    e.preventDefault();
    const p = this.evtPoint(e);
    if (e.shiftKey && !e.ctrlKey) {
      this.ox -= e.deltaY || e.deltaX;
      this.requestDraw();
      return;
    }
    const delta = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
    const factor = Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.0018));
    this.zoomAt(factor, p.x, p.y);
  }

  onDown(e) {
    if (!this.doc) return;
    this.canvas.setPointerCapture(e.pointerId);
    const p = this.evtPoint(e);
    if (e.pointerType === 'touch') {
      this.touches.set(e.pointerId, p);
      if (this.touches.size === 2) {
        this.host.onCancelGesture?.();
        const [a, b] = [...this.touches.values()];
        this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, scale: this.scale, ox: this.ox, oy: this.oy };
        return;
      }
    }
    const wantPan = e.button === 1 || this.spaceDown || this.host.tool === 'hand';
    if (wantPan) {
      this.pan = { x: p.x, y: p.y, ox: this.ox, oy: this.oy };
      this.canvas.style.cursor = 'grabbing';
      return;
    }
    if (e.button !== 0) return;
    this.host.onPointerDown?.(this.toImage(p.x, p.y), e, p);
  }

  onMove(e) {
    const p = this.evtPoint(e);
    this.pointer = p;
    if (e.pointerType === 'touch' && this.touches.has(e.pointerId)) {
      this.touches.set(e.pointerId, p);
      if (this.pinch && this.touches.size === 2) {
        const [a, b] = [...this.touches.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
        const z = clamp(this.pinch.scale * (d / this.pinch.d), MIN_Z, MAX_Z);
        const ix = (this.pinch.cx - this.pinch.ox) / this.pinch.scale;
        const iy = (this.pinch.cy - this.pinch.oy) / this.pinch.scale;
        this.scale = z;
        this.ox = cx - ix * z;
        this.oy = cy - iy * z;
        this.userZoomed = true;
        this.host.onViewChange?.();
        this.requestDraw();
        return;
      }
    }
    if (this.pan) {
      this.ox = this.pan.ox + (p.x - this.pan.x);
      this.oy = this.pan.oy + (p.y - this.pan.y);
      this.userZoomed = true;
      this.requestDraw();
      return;
    }
    const ip = this.toImage(p.x, p.y);
    if (e.buttons & 1) this.host.onPointerDrag?.(ip, e, p);
    else this.host.onHover?.(ip, e, p);
    this.requestDraw();
  }

  onUp(e) {
    const p = this.evtPoint(e);
    if (e.pointerType === 'touch') {
      this.touches.delete(e.pointerId);
      if (this.touches.size < 2) this.pinch = null;
    }
    if (this.pan) {
      this.pan = null;
      this.canvas.style.cursor = '';
      this.host.onHover?.(this.toImage(p.x, p.y), e, p);
      return;
    }
    this.host.onPointerUp?.(this.toImage(p.x, p.y), e, p);
    this.requestDraw();
  }
}
