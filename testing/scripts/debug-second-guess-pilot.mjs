// Trains Second Guess's pilot (docs/public/mount/opt/apps/second-guess/pilot.js) in Node with the real
// nn.api, as the window does, and prints how its runs go as it learns, with greedy runs (its best
// moves, no exploring) on fixed seeds now and then.
// Usage: node testing/scripts/debug-second-guess-pilot.mjs [decisions=60000] [--oracle] [--train N]
//        [--seed N] [--every N] [--decide S] [--set key=value ...] [--reward key=value ...]
//   --oracle: the Oracle learns the pilot as it flies (its own brain, as in the window) and aims with
//     its network once it reads the pilot better than a straight line. Without it, straight lines.
//   --train N: Oracle training steps per second of play (default 60, the window's rate at 1×).
//   --every N: print every N decisions (default decisions / 10).
//   --decide S: seconds between its decisions (pilot.js DECIDE).
//   --set: pilot settings (pilot.js SPEC), e.g. --set lr=0.001 --set hidden=32,24 --set epsilon.steps=20000
//   --reward: what it earns (pilot.js REWARD), e.g. --reward danger=-0.1
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const load = (rel) => { const mod = { exports: {} }; new Function('module', 'exports', fs.readFileSync(path.join(root, rel), 'utf8'))(mod, mod.exports); return mod.exports; };
const C = load('docs/public/mount/opt/apps/nn-builder/core.js');
const { createApi } = load('docs/public/mount/opt/apps/nn-builder/api.js');
const G = load('docs/public/mount/opt/apps/second-guess/game.js');
const B = load('docs/public/mount/opt/apps/second-guess/brain.js');
const P = load('docs/public/mount/opt/apps/second-guess/pilot.js');

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && ['--set', '--seed', '--train', '--every', '--decide', '--reward'].includes(args[i - 1])));
const DECISIONS = Number(positional[0]) || 60000;
const SEED = Number(flag('--seed')) || 1;
const EVERY = Number(flag('--every')) || Math.round(DECISIONS / 10);
const withOracle = args.includes('--oracle');
const oracleRate = Number(flag('--train')) || 60;
const sets = args.flatMap((a, i) => (a === '--set' ? [args[i + 1]] : []));
const decide = Number(flag('--decide')) || P.DECIDE;
const reward = Object.fromEntries(args.flatMap((a, i) => (a === '--reward' ? [args[i + 1].split('=')] : [])).map(([k, v]) => [k, Number(v)]));

const spec = JSON.parse(JSON.stringify(P.SPEC));
for (const s of sets) {
  const [k, v] = s.split('=');
  if (k === 'hidden') spec.hidden = v.split(',').filter(Boolean).map(Number);
  else if (k.startsWith('epsilon.')) spec.epsilon[k.slice(8)] = Number(v);
  else spec[k] = Number(v);
}

const nn = createApi(C, { now: () => performance.now() }).forApp('Second Guess');
const agent = nn.agent({ ...spec, inputs: P.inputsFor(G), actions: P.actionsFor(G), seed: SEED });
const pilot = P.createPilot(G, { decide, reward });
pilot.setAgent(agent);
const oracle = B.createBrain(G, { seed: 3 });
if (withOracle) oracle.setModel(B.newModel(nn, G, 11));

const fmt = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : '—');
const pct = (v) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : '—');
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);
console.log(`pilot ${JSON.stringify(spec)}, decides every ${decide} s, reward ${JSON.stringify({ ...P.REWARD, ...reward })}${withOracle ? `, the Oracle learns it (${oracleRate} steps a second)` : ', straight-line Oracle'}`);

// Greedy runs: its best moves, no exploring or storing, on fixed seeds.
function greedy(n = 4, maxT = 120) {
  const was = agent.training;
  agent.training = false;
  const out = [];
  for (let i = 0; i < n; i++) {
    const game = G.createGame(90000 + i, withOracle ? { guess: (g, h) => oracle.guess(g, h) } : {});
    pilot.begin(game);
    while (!game.over && game.t < maxT) { game.step(pilot.control(game)); game.events.length = 0; }
    pilot.finish(game);
    out.push({ won: game.over === 'won', t: game.t, dmg: 1 - game.boss.hp / game.boss.maxHp, hits: game.stats.hits });
  }
  agent.training = was;
  return { won: out.filter((r) => r.won).length, t: mean(out.map((r) => r.t)), dmg: mean(out.map((r) => r.dmg)), hitsPerMin: mean(out.map((r) => (r.hits / r.t) * 60)) };
}

const t0 = performance.now();
let runs = [], runNo = 0, decided = 0, nextPrint = EVERY, oracleAcc = 0;
const g0 = greedy(2);
console.log(`before: greedy ${g0.won}/2 won, ${fmt(g0.t, 0)} s, Oracle −${pct(g0.dmg)}, ${fmt(g0.hitsPerMin)} hits/min`);
while (decided < DECISIONS) {
  runNo++;
  const game = G.createGame(1000 + runNo, withOracle ? { guess: (g, h) => oracle.guess(g, h) } : {});
  pilot.begin(game);
  if (withOracle) oracle.begin(game);
  while (!game.over && game.t < P.MAX_RUN) {
    game.step(pilot.control(game));
    if (withOracle) {
      oracle.observe(game);
      oracleAcc += G.DT * oracleRate;
      while (oracleAcc >= 1) { oracleAcc -= 1; oracle.train(1); }
    }
    game.events.length = 0;
  }
  pilot.finish(game);
  decided += pilot.run.decisions;
  runs.push({ over: game.over || 'time', t: game.t, dmg: 1 - game.boss.hp / game.boss.maxHp, hits: game.stats.hits, ret: pilot.run.ret, shards: game.shardsTaken, netHits: game.stats.aimedNetHits + game.stats.foresightNetHits });
  if (decided >= nextPrint || decided >= DECISIONS) {
    nextPrint += EVERY;
    const r = runs.slice(-20), s = agent.stats, secs = (performance.now() - t0) / 1000, g = greedy(4);
    const o = withOracle ? oracle.stats() : null;
    console.log(`${String(decided).padStart(7)} decisions · ε ${fmt(s.epsilon, 2)} · runs ${runNo} · last ${r.length}: ${r.filter((x) => x.over === 'won').length} won, ${fmt(mean(r.map((x) => x.t)), 0)} s, Oracle −${pct(mean(r.map((x) => x.dmg)))}, ${fmt(mean(r.map((x) => (x.hits / x.t) * 60)))} hits/min, return ${fmt(mean(r.map((x) => x.ret)), 2)}, shards ${fmt(mean(r.map((x) => x.shards)), 1)}`
      + ` | greedy ${g.won}/4 won, ${fmt(g.t, 0)} s, −${pct(g.dmg)}, ${fmt(g.hitsPerMin)} hits/min`
      + (o ? ` | Oracle: line off ${fmt(o.line.err)}, net off ${o.net ? fmt(o.net.err) : '—'}, trusted ${o.trusted}, net hits ${fmt(mean(r.map((x) => x.netHits)), 1)}` : '')
      + ` · loss ${fmt(s.loss, 4)} · ${fmt(secs, 0)} s (${fmt(decided / secs, 0)} decisions/s)`);
  }
}
const secs = (performance.now() - t0) / 1000;
const g = greedy(10, 180);
console.log(`\nafter ${decided} decisions (${fmt(decided * decide / 60, 0)} min of play, ${fmt(secs, 0)} s here): greedy ${g.won}/10 won, ${fmt(g.t, 0)} s, Oracle −${pct(g.dmg)}, ${fmt(g.hitsPerMin)} hits/min`);
