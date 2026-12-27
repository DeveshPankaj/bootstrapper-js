#!/usr/bin/env node
// Builds the vendored files ESP Workbench (docs/public/mount/opt/apps/esp-workbench/) loads with
// Subresource Integrity, the same way the Claude app's SDK and PDF.js are vendored: only the
// exact bytes written here ever run, and firmware images are checked before they are flashed.
//
//   - esptool-js: the package's own single-file browser bundle (pako and Espressif's flasher
//     stubs inlined), copied as published. An ES module.
//   - @jtarrio/webrtlsdr: only its RTL2832U WebUSB driver (R820T / R828D tuners), bundled by
//     webpack into one CommonJS file (`module.exports.RTL2832U_Provider`).
//   - MicroPython: the official ESP32 firmware images from micropython.org (MIT), which serves
//     them without CORS headers, so the browser can't fetch them from there.
//
// Both packages are devDependencies (package.json). Run it after bumping one of them or
// MICROPYTHON below, then paste the printed constants into esp-workbench/main.js:
//
//   node scripts/vendor-esp-workbench.mjs
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const webpack = require('webpack');
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = join(ROOT, 'docs', 'public', 'vendor');
const sri = (bytes) => `sha384-${createHash('sha384').update(bytes).digest('base64')}`;
// Direct devDependencies are linked at node_modules/<name> (webrtlsdr's exports map hides its
// package.json from require.resolve).
const pkgDir = (name) => realpathSync(join(ROOT, 'node_modules', name));
const versionOf = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
const out = [];

// ── esptool-js ──────────────────────────────────────────────────────────────────────────────
{
  const dir = pkgDir('esptool-js'), version = versionOf(dir), dest = join(VENDOR, 'esptool-js', version);
  mkdirSync(dest, { recursive: true });
  copyFileSync(join(dir, 'bundle.js'), join(dest, 'esptool.bundle.js'));
  copyFileSync(join(dir, 'LICENSE'), join(dest, 'LICENSE.txt'));
  const bytes = readFileSync(join(dest, 'esptool.bundle.js'));
  out.push(`ESPTOOL_URL = '/public/vendor/esptool-js/${version}/esptool.bundle.js'`, `ESPTOOL_SRI = '${sri(bytes)}'`);
  console.log(`esptool-js ${version}: ${(bytes.length / 1024).toFixed(0)} KB`);
}

// ── @jtarrio/webrtlsdr (the RTL2832U driver only) ────────────────────────────────────────────
await new Promise((done) => {
  const dir = pkgDir('@jtarrio/webrtlsdr'), version = versionOf(dir), dest = join(VENDOR, 'webrtlsdr', version);
  mkdirSync(dest, { recursive: true });
  const compiler = webpack({
    mode: 'production',
    target: ['web', 'es2020'],
    context: ROOT,
    entry: join(dir, 'dist', 'rtlsdr', 'rtl2832u.js'),
    devtool: false,
    output: { path: dest, filename: 'rtl2832u.min.js', library: { type: 'commonjs2' }, clean: false },
    performance: { hints: false },
    optimization: { splitChunks: false, runtimeChunk: false },
    plugins: [new webpack.optimize.LimitChunkCountPlugin({ maxChunks: 1 })],
  });
  compiler.run((err, stats) => {
    if (err || stats.hasErrors()) { console.error(err || stats.toString({ all: false, errors: true })); process.exit(1); }
    compiler.close(() => {});
    copyFileSync(join(dir, 'LICENSE'), join(dest, 'LICENSE.txt'));
    const bytes = readFileSync(join(dest, 'rtl2832u.min.js'));
    out.push(`RTL_URL = '/public/vendor/webrtlsdr/${version}/rtl2832u.min.js'`, `RTL_SRI = '${sri(bytes)}'`);
    console.log(`@jtarrio/webrtlsdr ${version} (RTL2832U driver): ${(bytes.length / 1024).toFixed(0)} KB`);
    done();
  });
});

// ── MicroPython firmware ────────────────────────────────────────────────────────────────────
const MICROPYTHON = { version: '1.29.0', date: '20260824' };
const BOARDS = ['ESP32_GENERIC', 'ESP32_GENERIC_S2', 'ESP32_GENERIC_S3', 'ESP32_GENERIC_C3', 'ESP32_GENERIC_C6'];
{
  const dest = join(VENDOR, 'micropython', MICROPYTHON.version);
  mkdirSync(dest, { recursive: true });
  const lic = join(dest, 'LICENSE.txt');
  if (!existsSync(lic)) {
    const res = await fetch(`https://raw.githubusercontent.com/micropython/micropython/v${MICROPYTHON.version}/LICENSE`);
    if (!res.ok) throw new Error(`MicroPython LICENSE: HTTP ${res.status}`);
    writeFileSync(lic, Buffer.from(await res.arrayBuffer()));
  }
  const rows = [];
  for (const board of BOARDS) {
    const file = join(dest, `${board}.bin`);
    if (!existsSync(file)) {
      const url = `https://micropython.org/resources/firmware/${board}-${MICROPYTHON.date}-v${MICROPYTHON.version}.bin`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    }
    const bytes = readFileSync(file);
    if (bytes[0] !== 0xe9) throw new Error(`${board}.bin isn't an ESP image`);
    rows.push(`  ${board}: { size: ${bytes.length}, sri: '${sri(bytes)}' },`);
    console.log(`MicroPython ${MICROPYTHON.version} ${board}: ${(bytes.length / 1024).toFixed(0)} KB`);
  }
  out.push(`MICROPYTHON_VERSION = '${MICROPYTHON.version}'`, `MICROPYTHON_FILES = {\n${rows.join('\n')}\n}`);
}

console.log('\n' + out.join('\n'));
