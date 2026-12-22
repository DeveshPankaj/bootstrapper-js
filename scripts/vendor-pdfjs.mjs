#!/usr/bin/env node
// Copies Mozilla's PDF.js (pdfjs-dist, a devDependency) into docs/public/vendor/pdfjs/<version>/
// for the PDF Viewer app (docs/public/mount/opt/apps/pdf-viewer/main.js), which loads the three
// scripts with Subresource Integrity, the same way the Claude SDK and Webamp are vendored
// (audit NET-12): only the exact bytes written here ever run.
//
//   pdf.min.mjs          the API (pdfjsLib)
//   pdf.worker.min.mjs   parsing and decoding, in a module worker
//   pdf_viewer.mjs       the viewer components (PDFViewer, find, links); reads globalThis.pdfjsLib
//   pdf_viewer.css       their styles, with image URLs made absolute
//   images/ cmaps/ iccs/ standard_fonts/ wasm/   data the worker and the CSS fetch on demand
//
// Run it after bumping pdfjs-dist, then paste the printed constants into the app's main.js:
//
//   node scripts/vendor-pdfjs.mjs
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkgDir = dirname(require.resolve('pdfjs-dist/package.json', { paths: [ROOT] }));
const { version } = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
const base = `/public/vendor/pdfjs/${version}`;
const outDir = join(ROOT, 'docs', 'public', 'vendor', 'pdfjs', version);

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// Source map comments would make the browser ask for files that aren't shipped.
const stripMap = (text) => text.replace(/\n\/\/# sourceMappingURL=\S+\s*$/, '\n');
const write = (name, text) => { writeFileSync(join(outDir, name), text); return text; };

const scripts = {
  PDFJS_LIB: write('pdf.min.mjs', stripMap(readFileSync(join(pkgDir, 'build', 'pdf.min.mjs'), 'utf8'))),
  PDFJS_WORKER: write('pdf.worker.min.mjs', stripMap(readFileSync(join(pkgDir, 'build', 'pdf.worker.min.mjs'), 'utf8'))),
  PDFJS_VIEWER: write('pdf_viewer.mjs', stripMap(readFileSync(join(pkgDir, 'web', 'pdf_viewer.mjs'), 'utf8'))),
};
// The stylesheet is adopted into the window's about:blank document, whose base URL is the OS
// page, so relative image URLs would point at the site root.
const css = readFileSync(join(pkgDir, 'web', 'pdf_viewer.css'), 'utf8')
  .replace(/url\((["']?)images\//g, `url($1${base}/images/`)
  .replace(/\n\/\*# sourceMappingURL=\S+ \*\/\s*$/, '\n');
write('pdf_viewer.css', css);

for (const dir of ['cmaps', 'iccs', 'standard_fonts', 'wasm']) cpSync(join(pkgDir, dir), join(outDir, dir), { recursive: true });
cpSync(join(pkgDir, 'web', 'images'), join(outDir, 'images'), { recursive: true });
cpSync(join(pkgDir, 'LICENSE'), join(outDir, 'LICENSE.txt'));

const sri = (text) => `sha384-${createHash('sha384').update(text).digest('base64')}`;
console.log(`pdfjs-dist ${version} -> docs/public/vendor/pdfjs/${version}/`);
console.log(`const PDFJS_BASE = '${base}';`);
for (const [name, text] of Object.entries(scripts)) console.log(`const ${name}_SRI = '${sri(text)}';`);
console.log(`const PDFJS_CSS_SRI = '${sri(css)}';`);
