// Lists the names a vfs app script uses without declaring them, so a typo or a helper that was
// never written shows up before a browser run (where it would only throw once that code runs).
// Browser globals and what execString provides (platform, fs, React, module…) are allowed; pass
// more with --allow a,b,c.
// Usage: node testing/scripts/check-vfs-app-undefined.mjs <file> [file…] [--allow name,name]
import { createRequire } from 'module'
import fs from 'fs'
const require = createRequire(import.meta.url)
const mod = require('../../src/shared/babel.js')
const Babel = mod.transform ? mod : (mod.default || globalThis.Babel)

const args = process.argv.slice(2)
const allowAt = args.indexOf('--allow')
const extra = allowAt >= 0 ? args.splice(allowAt, 2)[1].split(',') : []
const PROVIDED = ['platform', 'fs', 'React', 'ReactDOM', 'window', 'document', 'Buffer', 'module', 'exports', 'require', 'globalThis', 'top', 'self', 'arguments']
const BROWSER = Object.getOwnPropertyNames(globalThis).concat(['navigator', 'location', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle',
  'HTMLElement', 'Element', 'Node', 'Image', 'ImageData', 'createImageBitmap', 'CustomEvent', 'Event', 'DOMParser', 'XMLSerializer', 'Blob', 'File', 'FileReader', 'Response',
  'Request', 'Headers', 'DecompressionStream', 'CompressionStream', 'TextDecoder', 'TextEncoder', 'crypto', 'fetch', 'localStorage', 'sessionStorage', 'alert', 'confirm', 'prompt',
  'structuredClone', 'queueMicrotask', 'AbortController', 'OffscreenCanvas', 'ResizeObserver', 'MutationObserver', 'IntersectionObserver', 'URL', 'URLSearchParams', 'Worker'])
const allowed = new Set([...PROVIDED, ...BROWSER, ...extra])

let bad = 0
for (const file of args) {
  const found = new Map()
  const plugin = () => ({
    visitor: {
      ReferencedIdentifier(path) {
        const name = path.node.name
        if (path.scope.hasBinding(name, true) || allowed.has(name)) return
        if (path.parentPath.isJSXMemberExpression() || path.isJSXIdentifier() && /^[a-z]/.test(name)) return
        const line = path.node.loc ? path.node.loc.start.line : 0
        if (!found.has(name)) found.set(name, [])
        found.get(name).push(line)
      },
    },
  })
  Babel.transform(fs.readFileSync(file, 'utf8'), { presets: ['react', 'typescript'], filename: 'x.tsx', plugins: [plugin], ast: false, code: false })
  if (!found.size) { console.log('ok  ', file); continue }
  bad++
  console.log('UNDECLARED', file)
  for (const [name, lines] of found) console.log(`  ${name}: line ${lines.slice(0, 6).join(', ')}${lines.length > 6 ? '…' : ''}`)
}
process.exit(bad ? 1 : 0)
