// Checks, without calling the API, that the requests the Claude app builds
// (docs/public/mount/opt/apps/claude/agent.js, buildRequest) and the messages it sends back
// match the Anthropic SDK's own request types: each request is written out as a TypeScript
// literal typed as the SDK's beta MessageCreateParamsBase, and tsc must accept it.
// Usage: node testing/scripts/check-claude-request-types.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const src = readFileSync(join(ROOT, 'docs/public/mount/opt/apps/claude/agent.js'), 'utf8');
const mod = { exports: {} };
new Function('module', 'exports', src)(mod, mod.exports);
const agent = mod.exports;

// A conversation with every block shape the app sends back: text, an attached image, a tool
// call and its results (text, image, error), and a turn after a fallback.
const messages = [
  { role: 'user', content: [
    { type: 'text', text: '<file path="/home/user1/notes.md">\n# Notes\n</file>' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
    { type: 'text', text: 'What is in my notes?' },
  ] },
  { role: 'assistant', content: [
    { type: 'thinking', thinking: 'Looking.', signature: 'sig' },
    { type: 'text', text: 'Let me look.', citations: null },
    { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: '~/notes.md' } },
    { type: 'tool_use', id: 'toolu_2', name: 'read_file', input: { path: '~/pic.png' } },
    { type: 'tool_use', id: 'toolu_3', name: 'write_file', input: { path: '~/x', content: 'y' } },
  ] },
  { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'toolu_1', content: '# Notes' },
    { type: 'tool_result', tool_use_id: 'toolu_2', content: [{ type: 'text', text: 'pic.png' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }] },
    { type: 'tool_result', tool_use_id: 'toolu_3', content: 'The user declined this action.', is_error: true },
  ] },
  { role: 'assistant', content: [
    { type: 'text', text: 'Partial', citations: null },
    { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-4-8' } },
    { type: 'text', text: 'Your notes have a heading.', citations: null },
  ] },
  { role: 'user', content: 'Thanks' },
];

const requests = [
  agent.buildRequest({ model: 'claude-opus-5-5', effort: 'xhigh', web: true, messages, date: '2026-12-20', container: { id: 'container_1', expires_at: new Date(Date.now() + 3600e3).toISOString() } }),
  agent.buildRequest({ model: 'claude-sonnet-5-5', effort: 'medium', web: true, screen: true, messages, date: '2026-12-20' }),
  agent.buildRequest({ model: 'claude-haiku-5-5', effort: 'low', web: false, messages, date: '2026-12-20' }),
];

const dir = join(ROOT, 'node_modules/.cache/claude-request-check');
mkdirSync(dir, { recursive: true });
const file = join(dir, 'check.ts');
writeFileSync(file, `import type { MessageCreateParamsBase } from '@anthropic-ai/sdk/resources/beta/messages/messages';
export const requests: MessageCreateParamsBase[] = ${JSON.stringify(requests, null, 2)};
`);
try {
  execFileSync(join(ROOT, 'node_modules/.bin/tsc'), ['--noEmit', '--strict', '--skipLibCheck', '--target', 'es2022', '--module', 'esnext', '--moduleResolution', 'bundler', file], { cwd: ROOT, stdio: 'pipe' });
  console.log(`PASS  ${requests.length} requests (Opus 5.5 + web + container, Sonnet 5.5 + screen tools, Haiku 5.5) match the SDK's request types`);
} catch (e) {
  console.log('FAIL  the requests do not match the SDK types:\n' + String(e.stdout || e.message));
  process.exit(1);
}
