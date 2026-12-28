#!/usr/bin/env node
// Builds docs/public/downloads/wos-proxy/wos-proxy.mjs: the one helper script for every app that
// needs one on the user's computer (YouTube Player, Claude, ESP Workbench, Remote Machines). It is
// scripts/wos-proxy/main.mjs plus the apps' own helper scripts, joined into one file that needs only
// Node.js 20 or newer (no packages, no bundler: this is a small one for these files).
//
//   node scripts/build-wos-proxy.mjs           write the file and its manifest.json
//   node scripts/build-wos-proxy.mjs --check   exit 1 if they're out of date
//
// How the files are joined: every module becomes an async function whose result is its exports, so
// their top-level names never meet. Their `import … from 'node:x'` lines become one shared
// `import * as` per built-in module. `globalThis.__WOS_PROXY__` tells each script that it isn't being
// run on its own (so it doesn't start its own command line). The SSH bridge is the bundled
// bridge.mjs of Remote Machines up to its own command line (`//#region bridge/main.ts`); its
// createSshBridge, Previews and VERSION are what wos-proxy uses. The webpack build runs this first.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAIN = join(ROOT, 'scripts/wos-proxy/main.mjs');
const OUT_DIR = join(ROOT, 'docs/public/downloads/wos-proxy');
const OUT = join(OUT_DIR, 'wos-proxy.mjs');
const MANIFEST = join(OUT_DIR, 'manifest.json');
const SSH_BRIDGE = join(ROOT, 'docs/public/downloads/remote-machines/bridge.mjs');
const SSH_CUT = '//#region bridge/main.ts';

const builtins = new Map(); // 'node:http' → '__wos_node_http'
const nsFor = (spec) => {
  if (!builtins.has(spec)) builtins.set(spec, `__wos_${spec.replace(/[^a-zA-Z0-9]/g, '_')}`);
  return builtins.get(spec);
};

// `{ a, b as c }` → `{ a, b: c }`
const destructure = (names) => names.replace(/\b([\w$]+)\s+as\s+([\w$]+)\b/g, '$1: $2');

function transform(file, source, { localModules }) {
  let code = source.replace(/^#!.*\n/, '');
  const exports = [];
  const head = [];
  code = code.replace(/^import\s+([^'";]+?)\s+from\s+(['"])([^'"]+)\2;?[ \t]*$/gm, (_m, clause, _q, spec) => {
    if (spec.startsWith('node:')) {
      const ns = nsFor(spec);
      const parts = clause.trim();
      let rest = parts;
      const def = /^([\w$]+)\s*(,|$)/.exec(parts);
      if (def && !parts.startsWith('{') && !parts.startsWith('*')) {
        head.push(`const ${def[1]} = ${ns}.default;`);
        rest = parts.slice(def[0].length).trim();
      }
      if (rest.startsWith('{')) head.push(`const ${destructure(rest)} = ${ns};`);
      else if (rest.startsWith('*')) head.push(`const ${/\*\s+as\s+([\w$]+)/.exec(rest)[1]} = ${ns};`);
      else if (rest) throw new Error(`${file}: can't read import "${clause}"`);
      return '';
    }
    const target = resolve(dirname(file), spec);
    const local = localModules.get(target);
    if (!local) throw new Error(`${file}: import of ${spec} isn't a module this build knows`);
    const ns = /^\*\s+as\s+([\w$]+)$/.exec(clause.trim());
    if (!ns) throw new Error(`${file}: import its modules as "import * as name from '${spec}'"`);
    head.push(`const ${ns[1]} = ${local};`);
    return '';
  });
  if (/^\s*import\s/m.test(code)) throw new Error(`${file}: an import this build can't read is left`);
  code = code.replace(/^export\s+(async\s+function\*?|function\*?|const|let|var|class)\s+([\w$]+)/gm, (_m, kind, name) => {
    exports.push(name);
    return `${kind} ${name}`;
  });
  code = code.replace(/^export\s*\{([^}]*)\};?[ \t]*$/gm, (_m, list) => {
    for (const item of list.split(',').map((x) => x.trim()).filter(Boolean)) {
      const m = /^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(item);
      if (!m) throw new Error(`${file}: can't read export "${item}"`);
      exports.push(m[2] ? `${m[2]}: ${m[1]}` : m[1]);
    }
    return '';
  });
  if (/^\s*export\s/m.test(code)) throw new Error(`${file}: an export this build can't read is left`);
  return { head, code, exports };
}

function sshCore() {
  const source = readFileSync(SSH_BRIDGE, 'utf8');
  const at = source.indexOf(SSH_CUT);
  if (at < 0) throw new Error(`bridge.mjs has no "${SSH_CUT}": rebuilt differently? Update ${relative(ROOT, fileURLToPath(import.meta.url))}.`);
  const version = /var VERSION = "([^"]+)"/.exec(source.slice(at));
  if (!version) throw new Error('bridge.mjs: no VERSION in its main region');
  if (!/\nfunction createSshBridge\(/.test(source.slice(0, at))) throw new Error('bridge.mjs: no createSshBridge before its main region');
  if (!/\nvar Previews = class /.test(source.slice(0, at))) throw new Error('bridge.mjs: no Previews (agent/preview.ts) before its main region');
  return `${source.slice(0, at)}\nexport { createSshBridge, Previews };\nexport const VERSION = ${JSON.stringify(version[1])};\n`;
}

export function build() {
  const modules = [
    { name: '__wos_ytdl', file: join(ROOT, 'docs/public/mount/opt/apps/youtube-player/ytdl-proxy.mjs') },
    { name: '__wos_claude', file: join(ROOT, 'docs/public/mount/opt/apps/claude/claude-bridge.mjs') },
    { name: '__wos_relay', file: join(ROOT, 'docs/public/mount/opt/apps/esp-workbench/webrepl-relay.mjs') },
    { name: '__wos_ssh', file: SSH_BRIDGE, source: sshCore() },
  ];
  const localModules = new Map(modules.map((m) => [m.file, m.name]));
  const blocks = [];
  for (const m of modules) {
    const { head, code, exports } = transform(m.file, m.source ?? readFileSync(m.file, 'utf8'), { localModules });
    blocks.push(`// ---- ${relative(ROOT, m.file)}${m.source ? ' (up to its own command line)' : ''}\n`
      + `const ${m.name} = await (async () => {\n${head.join('\n')}\n${code}\nreturn Object.freeze({ ${exports.join(', ')} });\n})();\n`);
  }
  const main = transform(MAIN, readFileSync(MAIN, 'utf8'), { localModules });
  if (main.exports.length) throw new Error('main.mjs must not export anything');
  const version = /const VERSION = '([^']+)'/.exec(readFileSync(MAIN, 'utf8'))[1];
  const imports = [...builtins].map(([spec, ns]) => `import * as ${ns} from '${spec}';`).join('\n');
  const text = `#!/usr/bin/env node
// wos-proxy.mjs ${version}: the web OS's helper on this computer, for every app that needs one
// (YouTube Player, Claude, ESP Workbench, Remote Machines). Run: node wos-proxy.mjs help
// Generated by scripts/build-wos-proxy.mjs from scripts/wos-proxy/main.mjs and the apps' own
// helper scripts; edit those, not this file. Needs Node.js 20 or newer, nothing else.
${imports}
globalThis.__WOS_PROXY__ = true;

${blocks.join('\n')}
// ---- scripts/wos-proxy/main.mjs
${main.head.join('\n')}
${main.code}`;
  const manifest = {
    name: 'wos-proxy.mjs',
    version,
    node: '>=20',
    size: Buffer.byteLength(text),
    sha256: createHash('sha256').update(text).digest('hex'),
    port: 7820,
    services: ['/ytdl', '/claude', '/relay', '/ssh', '/web'],
  };
  return { text, manifest: `${JSON.stringify(manifest, null, 2)}\n` };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { text, manifest } = build();
  const same = (file, want) => existsSync(file) && readFileSync(file, 'utf8') === want;
  if (process.argv.includes('--check')) {
    const ok = same(OUT, text) && same(MANIFEST, manifest);
    console.log(ok ? 'wos-proxy.mjs is up to date' : 'wos-proxy.mjs is out of date: run node scripts/build-wos-proxy.mjs');
    process.exit(ok ? 0 : 1);
  }
  mkdirSync(OUT_DIR, { recursive: true });
  if (!same(OUT, text)) writeFileSync(OUT, text);
  if (!same(MANIFEST, manifest)) writeFileSync(MANIFEST, manifest);
  console.log(`wos-proxy.mjs: ${(Buffer.byteLength(text) / 1024).toFixed(0)} KB → ${relative(ROOT, OUT)}`);
}
