// Compiles vfs app files with the same Babel standalone and presets as execString
// (src/shared/index.ts), so a syntax error shows up before a browser run.
//   node testing/scripts/check-vfs-app-compiles.mjs docs/public/mount/opt/apps/claude/main.js [...]
import { createRequire } from 'module';
import { readFileSync } from 'fs';
const require = createRequire(import.meta.url);
const Babel = require('../../src/shared/babel.js');
const files = process.argv.slice(2);
if (!files.length) { console.error('usage: check-vfs-app-compiles.mjs <file> [...]'); process.exit(2); }
let failed = 0;
for (const f of files) {
  try {
    const out = Babel.transform(readFileSync(f, 'utf8'), { presets: [['env', { modules: 'commonjs' }], 'react', 'typescript'], filename: `/(sw)/${f.replace(/^.*docs\/public\/mount\//, '')}`, cwd: '/' });
    new Function('module', 'exports', 'require', out.code); // parses the output too
    console.log(`PASS  ${f}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${f}\n${e.message}`);
  }
}
process.exit(failed ? 1 : 0);
