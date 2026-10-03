import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pkgDir = (name) => path.dirname(require.resolve(`${name}/package.json`));

/**
 * Self-hosts the OCR engine (Tesseract.js worker + WASM core + Hebrew/English
 * language data) under /ocr/, so the app works offline and does not depend on
 * a third-party CDN. Files are streamed from node_modules in dev and emitted
 * into dist/ on build.
 */
function ocrAssets() {
  const files = {
    'ocr/worker.min.js': path.join(pkgDir('tesseract.js'), 'dist/worker.min.js'),
  };
  const coreDir = pkgDir('tesseract.js-core');
  // We always run the LSTM engine, so only the *-lstm cores are needed.
  for (const f of fs.readdirSync(coreDir)) {
    if (/^tesseract-core.*lstm\.wasm\.js$/.test(f)) files[`ocr/core/${f}`] = path.join(coreDir, f);
  }
  for (const lang of ['heb', 'eng']) {
    files[`ocr/lang/${lang}.traineddata.gz`] = path.join(
      pkgDir(`@tesseract.js-data/${lang}`),
      '4.0.0_best_int',
      `${lang}.traineddata.gz`,
    );
  }
  const types = { '.js': 'text/javascript', '.gz': 'application/octet-stream' };

  return {
    name: 'ocr-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const base = server.config.base || '/';
        let url = decodeURIComponent((req.url || '').split('?')[0]);
        if (url.startsWith(base)) url = url.slice(base.length);
        const file = files[url.replace(/^\/+/, '')];
        if (!file) return next();
        res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        fs.createReadStream(file).pipe(res);
      });
    },
    generateBundle() {
      for (const [fileName, src] of Object.entries(files)) {
        this.emitFile({ type: 'asset', fileName, source: fs.readFileSync(src) });
      }
    },
  };
}

export default defineConfig({
  // Relative base so the built app works from any sub-path (e.g. GitHub Pages).
  base: './',
  plugins: [ocrAssets()],
  worker: { format: 'es' },
  build: { target: 'es2020', chunkSizeWarningLimit: 1500 },
});
