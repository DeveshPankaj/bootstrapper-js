// Trains an Agent Arcade agent in Node (no browser) through Neural Network Builder's app interface
// (api.js), the same way the Arcade does, and reports how it plays before and after.
// Usage: node testing/scripts/debug-nn-agent.mjs [paddle|worm|racer|all] [steps=40000] [--seed N]
//        [--set key=value ...]   (agent settings, e.g. --set lr=0.002 --set hidden=32,16)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const load = (rel) => {
  const mod = { exports: {} };
  new Function('module', 'exports', fs.readFileSync(path.join(ROOT, rel), 'utf8'))(mod, mod.exports);
  return mod.exports;
};
const C = load('docs/public/mount/opt/apps/nn-builder/core.js');
const { createApi } = load('docs/public/mount/opt/apps/nn-builder/api.js');
const G = load('docs/public/mount/opt/apps/agent-arcade/games.js');

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const sets = args.flatMap((a, i) => (a === '--set' ? [args[i + 1]] : []));
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
const which = positional[0] || 'all';
const STEPS = Number(positional[1]) || 40000;
const SEED = Number(flag('--seed')) || 1;

const nn = createApi(C, { now: () => performance.now() }).forApp('debug');

// Mean score of greedy play (no exploring, no learning).
function evaluate(agent, game, episodes = 10, maxTicks = 3000) {
  const was = agent.training;
  agent.training = false;
  let total = 0;
  for (let e = 0; e < episodes; e++) {
    game.reset();
    for (let t = 0; t < maxTicks; t++) { const r = game.step(agent.act(game.observe())); if (r.done || r.truncated) break; }
    total += game.score;
  }
  agent.training = was;
  return total / episodes;
}

function run(id) {
  const settings = { ...G.AGENT_SETTINGS[id] };
  for (const s of sets) {
    const [k, v] = s.split('=');
    settings[k] = k === 'hidden' ? v.split(',').filter(Boolean).map(Number) : k.startsWith('epsilon.') ? settings[k] : Number(v);
    if (k.startsWith('epsilon.')) settings.epsilon = { ...settings.epsilon, [k.slice(8)]: Number(v) };
  }
  for (const k of Object.keys(settings)) if (k.startsWith('epsilon.')) delete settings[k];
  const rng = C.rngFrom(SEED * 31 + 7);
  const game = G.createGame(id, rng), evalGame = G.createGame(id, C.rngFrom(SEED * 97 + 3));
  const agent = nn.agent({ name: id, inputs: game.inputs, actions: game.actions, seed: SEED, ...settings });
  console.log(`\n${id}: ${JSON.stringify(settings)}`);
  console.log(`  before training: greedy score ${evaluate(agent, evalGame).toFixed(2)}`);
  const t0 = performance.now();
  game.reset();
  let scores = [];
  for (let step = 1; step <= STEPS; step++) {
    const r = game.step(agent.act(game.observe()));
    agent.reward(r.reward, { done: r.done, truncated: r.truncated });
    if (r.done || r.truncated) { scores.push(game.score); game.reset(); }
    if (step % Math.round(STEPS / 8) === 0) {
      const s = agent.stats, recent = scores.slice(-30);
      console.log(`  step ${String(step).padStart(6)}  ε ${s.epsilon.toFixed(2)}  episodes ${String(s.episodes).padStart(4)}  score (last 30) ${(recent.reduce((a, b) => a + b, 0) / Math.max(1, recent.length)).toFixed(2).padStart(6)}  loss ${s.loss.toFixed(4)}  greedy ${evaluate(agent, evalGame, 5).toFixed(2)}  ${((performance.now() - t0) / 1000).toFixed(1)}s`);
      scores = scores.slice(-30);
    }
  }
  const secs = (performance.now() - t0) / 1000;
  const final = evaluate(agent, evalGame, 20);
  console.log(`  after ${STEPS} steps (${secs.toFixed(1)} s, ${(STEPS / secs).toFixed(0)} steps/s): greedy score ${final.toFixed(2)} over 20 games`);
  agent.dispose();
  return final;
}

for (const id of which === 'all' ? G.GAMES.map((g) => g.id) : [which]) run(id);
