// Transpiles vfs app scripts the way execString does (Babel env + react + typescript, CommonJS),
// so syntax errors show up before a browser run.
// Usage: node testing/scripts/check-vfs-app-syntax.mjs <file> [file…]
import { createRequire } from 'module'
import fs from 'fs'
const require = createRequire(import.meta.url)
const mod = require('../../src/shared/babel.js')
const Babel = mod.transform ? mod : (mod.default || globalThis.Babel)
let bad = 0
for (const file of process.argv.slice(2)) {
  try {
    Babel.transform(fs.readFileSync(file, 'utf8'), { presets: ['env', 'react', 'typescript'], filename: 'x.tsx', plugins: [] })
    console.log('ok  ', file)
  } catch (e) { bad++; console.log('FAIL', file, '\n', String(e.message).slice(0, 800)) }
}
process.exit(bad ? 1 : 0)
