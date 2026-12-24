// Where the pilot's time goes in Node: game steps, senses (room), the agent's act (a forward pass)
// and its learning steps (a batch through the network), for Second Guess's pilot (pilot.js).
// Usage: node testing/scripts/debug-second-guess-pilot-speed.mjs [--set hidden=48,32] [--set batch=32]
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const load = (rel) => { const mod = { exports: {} }; new Function('module', 'exports', fs.readFileSync(path.join(root, rel), 'utf8'))(mod, mod.exports); return mod.exports; };
const C = load('docs/public/mount/opt/apps/nn-builder/core.js');
const { createApi } = load('docs/public/mount/opt/apps/nn-builder/api.js');
const G = load('docs/public/mount/opt/apps/second-guess/game.js');
const P = load('docs/public/mount/opt/apps/second-guess/pilot.js');
const args = process.argv.slice(2);
const spec = JSON.parse(JSON.stringify(P.SPEC));
for (const s of args.flatMap((a, i) => (a === '--set' ? [args[i + 1]] : []))) {
  const [k, v] = s.split('=');
  spec[k] = k === 'hidden' ? v.split(',').filter(Boolean).map(Number) : Number(v);
}
const nn = createApi(C, { now: () => performance.now() }).forApp('speed');
const agent = nn.agent({ ...spec, inputs: P.inputsFor(G), actions: P.actionsFor(G), seed: 1, warmup: 100 });
const time = (label, n, fn) => { const t0 = performance.now(); for (let i = 0; i < n; i++) fn(i); const ms = (performance.now() - t0) / n; console.log(`${label.padEnd(34)} ${ms.toFixed(3)} ms`); return ms; };

// A game in its last phase, full of bullets.
const game = G.createGame(7), bot = G.BOTS.hunter(G.rngFrom(3));
while (!game.over && game.t < 40) { game.step(bot(game)); game.events.length = 0; }
game.boss.hp = 60; for (let i = 0; i < 600; i++) { game.player.inv = 1; game.step(bot(game)); game.events.length = 0; }
console.log(`bullets on screen: ${game.bullets.length}, phase ${game.boss.phase}`);
const snap = JSON.stringify({ b: game.bullets });
time('game.step (no room)', 2000, () => { game.player.inv = 1; game.step({ x: 0.3, y: 0 }); game.events.length = 0; });
time('senses (room + roomStill)', 500, () => { game.steps++; P.senses(game); });
const s = P.senses(game);
for (let i = 0; i < 300; i++) { agent.act(s); agent.reward(Math.random() - 0.5); }
agent.training = false;
time('agent.act (greedy forward pass)', 500, () => agent.act(s));
time('agent.q', 500, () => agent.q(s));
agent.training = true;
time('agent.learn(1)', 200, () => agent.learn(1));
console.log(`network ${JSON.stringify(spec.hidden)}, batch ${spec.batch}: ${JSON.stringify(agent.size)}`);
