import { inpaint } from './inpaint.js';

self.onmessage = (e) => {
  const { id, args } = e.data;
  try {
    const result = inpaint({
      ...args,
      onProgress: (f) => self.postMessage({ id, progress: f }),
    });
    self.postMessage({ id, result }, [result.data.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err?.stack || err) });
  }
};
