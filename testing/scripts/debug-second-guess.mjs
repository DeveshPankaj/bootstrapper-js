// Plays Second Guess (docs/public/mount/opt/apps/second-guess) in Node with a bot, the real nn.api
// and the brain, and prints how runs go and how well each guess reads the bot.
// Usage: node testing/scripts/debug-second-guess.mjs [habit|random|hunter] [seconds of play] [--no-brain] [--train N] [--every S] [--react S]
//   --no-brain: the boss aims with the straight line only (no network).
//   --train N: training steps per frame (60 frames a second of play; default 1).
//   --every S: also print the running scores every S seconds of play.
//   --react S: the bot decides only every S seconds and holds its move between (a person's reaction
//     time; the bots otherwise decide 120 times a second, which no one can).
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const load = (rel) => { const mod = { exports: {} }; new Function('module', 'exports', fs.readFileSync(path.join(root, rel), 'utf8'))(mod, mod.exports); return mod.exports; };
const C = load('docs/public/mount/opt/apps/nn-builder/core.js');
const { createApi } = load('docs/public/mount/opt/apps/nn-builder/api.js');
const G = load('docs/public/mount/opt/apps/second-guess/game.js');
const B = load('docs/public/mount/opt/apps/second-guess/brain.js');

const args = process.argv.slice(2);
const botName = args.find((a) => G.BOTS[a]) || 'habit';
const seconds = Number(args.find((a) => /^\d+$/.test(a))) || 180;
const noBrain = args.includes('--no-brain');
const trainIdx = args.indexOf('--train');
const trainPerFrame = trainIdx >= 0 ? Number(args[trainIdx + 1]) || 1 : 1;
const everyIdx = args.indexOf('--every');
const every = everyIdx >= 0 ? Number(args[everyIdx + 1]) || 0 : 0;
const reactIdx = args.indexOf('--react');
const react = reactIdx >= 0 ? Number(args[reactIdx + 1]) || 0 : 0;
// A bot that decides every `react` seconds.
const slow = (bot) => { if (!react) return bot; let move = { x: 0, y: 0 }, next = 0; return (g) => { if (g.t >= next) { move = bot(g); next = g.t + react; } return move; }; };

const files = new Map();
const memFs = { existsSync: (p) => files.has(p), mkdirSync: () => {}, writeFileSync: (p, s) => files.set(p, String(s)), readFileSync: (p) => files.get(p), statSync: (p) => ({ size: (files.get(p) || '').length }) };
const nn = createApi(C, { fs: memFs, pathPolicy: { normalizePath: (p) => p, isKernelOwned: () => false }, now: () => performance.now(), yieldTask: () => new Promise((r) => setImmediate(r)) }).forApp('Second Guess');

const brain = B.createBrain(G, { seed: 3 });
if (!noBrain) brain.setModel(B.newModel(nn, G, 11));
const rng = G.rngFrom(5);
const fmt = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : '—');
const pct = (v) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : '—');

let played = 0, runNo = 0, trainMs = 0, trainSteps = 0;
const STEPS_PER_FRAME = Math.round(1 / 60 / G.DT);
while (played < seconds) {
  runNo++;
  const game = G.createGame(1000 + runNo, { guess: (g, h) => brain.guess(g, h) });
  const bot = slow(G.BOTS[botName](G.rngFrom(77 + runNo)));
  brain.begin(game);
  let frame = 0;
  while (!game.over && game.t < 240) {
    game.step(bot(game));
    brain.observe(game);
    game.events.length = 0;
    if (every && game.steps % Math.round(every / G.DT) === 0) {
      const w = brain.stats();
      console.log(`  ${fmt(played + game.t, 0).padStart(4)} s: line off ${fmt(w.line.err)} (read ${pct(w.line.read)}), net off ${w.net ? fmt(w.net.err) : '—'} (read ${w.net ? pct(w.net.read) : '—'}), trusted ${w.trusted}, ${trainSteps} steps, ${fmt(trainMs / 1000, 1)} s training`);
    }
    if (game.steps % STEPS_PER_FRAME === 0) {
      frame++;
      const t0 = performance.now();
      if (brain.train(trainPerFrame) !== null) trainSteps += trainPerFrame;
      trainMs += performance.now() - t0;
    }
  }
  played += game.t;
  const s = brain.stats(), r = s.run, st = game.stats;
  console.log(`run ${String(runNo).padStart(2)}: ${(game.over || 'time').padEnd(4)} after ${fmt(game.t, 0).padStart(3)} s · boss ${pct(game.boss.hp / game.boss.maxHp).padStart(4)} · shields ${game.player.shields} · score ${game.score} · grazes ${game.grazes} · shards ${game.shardsTaken}`
    + ` | hits ${st.hits}: aimed ${st.aimedHits}/${st.aimed} (net ${st.aimedNetHits}/${st.aimedNet}), foresight ${st.foresightHits}/${st.foresight} (net ${st.foresightNetHits}/${st.foresightNet}), closed on it ${st.foresightClose} (net ${st.foresightNetClose})`
    + ` | 0.6 s off: line ${fmt(r.lineErr / r.n)} net ${fmt(r.netErr / r.nNet)} · read: line ${pct(r.lineIn / r.n)} net ${pct(r.netIn / r.nNet)} · trusted ${s.trusted} · rows ${s.rows}`);
}
const s = brain.stats();
console.log(`\n${botName}, ${fmt(played, 0)} s of play: last ${s.window} rows: line off ${fmt(s.line.err)} (read ${pct(s.line.read)}), net off ${s.net ? fmt(s.net.err) : '—'} (read ${s.net ? pct(s.net.read) : '—'}); training ${fmt(trainMs / Math.max(1, trainSteps), 2)} ms a step (${trainSteps} steps)`);
