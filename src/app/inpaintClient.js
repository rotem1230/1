// Runs inpainting in a Web Worker (falls back to the main thread).

import { inpaint } from '../core/inpaint.js';

let worker = null;
let workerFailed = false;
let seq = 0;
const pending = new Map();

function getWorker() {
  if (worker || workerFailed) return worker;
  try {
    worker = new Worker(new URL('../core/inpaint.worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const { id, progress, result, error } = e.data;
      const p = pending.get(id);
      if (!p) return;
      if (progress != null) return p.onProgress?.(progress);
      pending.delete(id);
      if (error) p.reject(new Error(error));
      else p.resolve(result);
    };
    worker.onerror = (e) => {
      console.warn('inpaint worker failed, using main thread', e.message);
      workerFailed = true;
      worker = null;
      for (const [id, p] of pending) {
        pending.delete(id);
        p.fallback();
      }
    };
  } catch (err) {
    console.warn('inpaint worker unavailable', err);
    workerFailed = true;
    worker = null;
  }
  return worker;
}

/**
 * @param {{data:Uint8ClampedArray,width:number,height:number,mask:Uint8Array,avoid?:Uint8Array,method?:string}} args
 * @returns {Promise<{data:Uint8ClampedArray, method:string}>}
 */
export function runInpaint(args, onProgress) {
  const runLocal = () => new Promise((resolve, reject) => {
    setTimeout(() => {
      try {
        resolve(inpaint({ ...args, onProgress }));
      } catch (e) {
        reject(e);
      }
    }, 0);
  });
  const w = getWorker();
  if (!w) return runLocal();
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject, onProgress, fallback: () => runLocal().then(resolve, reject) });
    const data = new Uint8ClampedArray(args.data);
    w.postMessage({ id, args: { ...args, data } }, [data.buffer]);
  });
}
