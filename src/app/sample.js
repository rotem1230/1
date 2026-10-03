// Demo image: a small poster with Hebrew & English text in known fonts.

import { createCanvas, ctx2d } from '../core/image.js';
import { fontSpec } from '../core/fonts.js';

export async function makeSampleImage(registry) {
  const W = 1600;
  const H = 1000;
  const c = createCanvas(W, H);
  const ctx = ctx2d(c);
  // warm gradient + soft light blobs + grain (so erasing has something to reconstruct)
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, '#1d2b64');
  g.addColorStop(0.55, '#5b3a8e');
  g.addColorStop(1, '#f8cdda');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  const blobs = [[1250, 220, 380, 'rgba(255,190,120,0.35)'], [260, 820, 420, 'rgba(120,200,255,0.25)'], [900, 600, 300, 'rgba(255,120,180,0.25)']];
  for (const [x, y, r, col] of blobs) {
    const rg = ctx.createRadialGradient(x, y, 0, x, y, r);
    rg.addColorStop(0, col);
    rg.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = rg;
    ctx.fillRect(0, 0, W, H);
  }
  const id = ctx.getImageData(0, 0, W, H);
  let seed = 7;
  for (let i = 0; i < id.data.length; i += 4) {
    seed = (seed * 16807) % 2147483647;
    const n = ((seed / 2147483647) - 0.5) * 10;
    id.data[i] += n;
    id.data[i + 1] += n;
    id.data[i + 2] += n;
  }
  ctx.putImageData(id, 0, 0);

  const texts = [
    { f: 'Heebo', w: 800, size: 128, text: 'מבצע סוף העונה', x: 1480, y: 260, color: '#ffffff', align: 'right' },
    { f: 'Assistant', w: 400, size: 54, text: 'כל הקולקציה החדשה בהנחה של 50%', x: 1480, y: 360, color: '#ffe8f0', align: 'right' },
    { f: 'Montserrat', w: 800, size: 76, text: 'SUMMER SALE', x: 120, y: 560, color: '#ffd166', align: 'left', ls: 3 },
    { f: 'Frank Ruhl Libre', w: 500, size: 46, text: 'בתוקף עד סוף החודש, בכל הסניפים', x: 1480, y: 760, color: '#1d1b2f', align: 'right' },
    { f: 'Rubik', w: 700, size: 64, text: 'רק ב-₪99', x: 1480, y: 880, color: '#1d1b2f', align: 'right' },
    { f: 'Secular One', w: 400, size: 44, text: 'תמונה אחת,', x: 470, y: 690, color: '#ffffff', align: 'right' },
    { f: 'Secular One', w: 400, size: 44, text: 'אינסוף גרסאות', x: 470, y: 746, color: '#ffffff', align: 'right' },
  ];
  for (const t of texts) {
    const info = registry.get(`google:${t.f}`);
    if (info) await registry.ensureText(info, t.w, false, t.text).catch(() => {});
    ctx.save();
    ctx.font = fontSpec(info ? info.css : t.f, t.w, false, t.size);
    ctx.direction = /[\u0590-\u05FF]/.test(t.text) ? 'rtl' : 'ltr';
    ctx.textAlign = t.align;
    if ('letterSpacing' in ctx) ctx.letterSpacing = `${t.ls || 0}px`;
    ctx.fillStyle = t.color;
    ctx.fillText(t.text, t.x, t.y);
    ctx.restore();
  }
  return c;
}
