#!/usr/bin/env node
// Builds the vendored browser copy of the Anthropic TypeScript SDK that the Claude app
// (docs/public/mount/opt/apps/claude/main.js) loads with Subresource Integrity, the same way
// Webamp is vendored (audit NET-12): only the exact bytes written here ever run.
//
// The SDK is a devDependency (package.json) and is bundled for the browser into one
// CommonJS file (`module.exports` is the package's namespace: `default` is the client class).
// Run it after bumping @anthropic-ai/sdk, then paste the printed sha384 into SDK_SRI (and the
// version into SDK_URL) in the app's main.js:
//
//   node scripts/vendor-anthropic-sdk.mjs
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const webpack = require('webpack');

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkgDir = dirname(require.resolve('@anthropic-ai/sdk/package.json', { paths: [ROOT] }));
const { version } = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
const outDir = join(ROOT, 'docs', 'public', 'vendor', 'anthropic-sdk', version);
const FILE = 'anthropic-sdk.min.js';

mkdirSync(outDir, { recursive: true });

const compiler = webpack({
  mode: 'production',
  target: ['web', 'es2020'],
  context: ROOT,
  entry: '@anthropic-ai/sdk',
  devtool: false,
  output: { path: outDir, filename: FILE, library: { type: 'commonjs2' }, clean: false },
  resolve: {
    conditionNames: ['browser', 'import', 'module', 'default'],
    // Node-only code paths the browser build never reaches.
    fallback: { fs: false, path: false, os: false, crypto: false, stream: false, url: false, util: false, child_process: false },
  },
  performance: { hints: false },
  optimization: { splitChunks: false, runtimeChunk: false },
  // One file, so one integrity hash covers all of it (the SDK's lazy imports are inlined).
  plugins: [new webpack.optimize.LimitChunkCountPlugin({ maxChunks: 1 })],
});

compiler.run((err, stats) => {
  if (err || stats.hasErrors()) {
    console.error(err || stats.toString({ all: false, errors: true }));
    process.exit(1);
  }
  compiler.close(() => {});
  for (const license of ['LICENSE', 'LICENSE-MIT']) {
    try { copyFileSync(join(pkgDir, license), join(outDir, `${license}.txt`)); } catch (_) { /* not shipped */ }
  }
  const bytes = readFileSync(join(outDir, FILE));
  const sri = `sha384-${createHash('sha384').update(bytes).digest('base64')}`;
  console.log(`@anthropic-ai/sdk ${version} -> docs/public/vendor/anthropic-sdk/${version}/${FILE} (${(bytes.length / 1024).toFixed(0)} KB)`);
  console.log(`SDK_URL = '/public/vendor/anthropic-sdk/${version}/${FILE}'`);
  console.log(`SDK_SRI = '${sri}'`);
});
