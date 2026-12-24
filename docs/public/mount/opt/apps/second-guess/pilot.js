// Second Guess's pilot: a second network that learns to fly the ship by playing.
//   - It's deep Q-learning through nn.agent (documentation/api/nn.md). Every DECIDE seconds it
//     senses the game, picks one of nine moves (stay, or one of the eight ways at full speed) and
//     holds it until the next decision. Each decision goes into the agent's memory with what it
//     earned and what came next, and the agent learns from random batches of that memory as it
//     plays (one batch per decision). It explores (random moves) less and less as it learns.
//   - What it senses (inputsFor, senses): where it is and how it moves, where the Oracle and the
//     shard are, how long it's safe for after a hit, how much room each move has (how close the
//     bullets would come over the next 0.4 s: game.roomStill(), game.room()), and where the
//     Oracle's last aimed bolt is headed and its foresight will close, as a player sees them.
//   - What it earns (REWARD): a little for each point of the Oracle's health it takes and for
//     being under the Oracle, some for a shard and more for winning. Each hit costs it a point, and
//     bullets closing in (closer than DANGER_R) cost a little. A won or lost run ends its episode;
//     a run cut short (MAX_RUN seconds, or ended) is truncated, so its end isn't learned as an end.
//   - Tuned with testing/scripts/debug-second-guess-pilot.mjs against an Oracle that learns the
//     pilot as the window's does at Max. It dodges within about 20,000 decisions (half a minute at
//     Max) and goes for the Oracle from about 50,000, taking about two thirds of its health in runs
//     of under a minute. A larger danger cost (0.1) makes a better dodger that hides at the bottom
//     for a long while, out of the Oracle's reach and its own; a larger aligned reward doesn't
//     prevent that. Wins are rare: the Oracle learns its habits too.
// Pure apart from the agent it's given: testing/unit/second-guess.test.ts trains it in Node with
// the real nn.api.

const DECIDE = 0.1;    // seconds between decisions
const MAX_RUN = 180;   // seconds: a longer run is cut short
const AIM = 240;       // the Oracle's x is sensed within ±AIM units: being under it is what counts
const DANGER_R = 40;   // closer than this (staying where it is, over the next 0.4 s) is danger
const BOLT_T = 0.9;    // seconds an aimed bolt's target is sensed after it's fired (its longest flight)
const REWARD = { damage: 0.03, aligned: 0.03, shard: 0.1, won: 2, hit: -1, danger: -0.05 };
const SPEC = {
  name: 'The Pilot', hidden: [32], activation: 'relu',
  gamma: 0.96, lr: 0.001, batch: 32, clip: 10,
  memory: 50000, warmup: 1000, learnEvery: 1, targetSync: 1000,
  epsilon: { start: 1, end: 0.03, steps: 50000 },
};

const errMsg = (e) => (e && e.message) || String(e);
const sameNames = (a, b) => Array.isArray(a) && a.length === b.length && a.every((v, i) => v === (typeof b[i] === 'string' ? b[i] : b[i].name));

// What it senses, in order, with each one's range.
const inputsFor = (G) => {
  const A = G.ARENA, P = G.PLAYER, R = G.ROOM;
  return [
    { name: 'x', min: 0, max: A.W }, { name: 'y', min: 0, max: A.H },
    { name: 'speed x', min: -P.speed, max: P.speed }, { name: 'speed y', min: -P.speed, max: P.speed },
    { name: 'Oracle x', min: -AIM, max: AIM }, { name: 'Oracle y', min: -A.H, max: A.H },
    { name: 'shard x', min: -A.W, max: A.W }, { name: 'shard y', min: -A.H, max: A.H }, { name: 'has shard', min: 0, max: 1 },
    { name: 'safe for', min: 0, max: P.inv },
    { name: 'room ·', min: 0, max: R }, ...G.WAYS.map((w) => ({ name: `room ${w.arrow}`, min: 0, max: R })),
    { name: 'bolt x', min: -A.W, max: A.W }, { name: 'bolt y', min: -A.H, max: A.H }, { name: 'bolt in', min: 0, max: BOLT_T },
    { name: 'foresight x', min: -A.W, max: A.W }, { name: 'foresight y', min: -A.H, max: A.H }, { name: 'foresight in', min: 0, max: G.FORESIGHT.h },
  ];
};
// Its moves: stay, then the eight ways (game.WAYS, clockwise from right).
const actionsFor = (G) => ['stay', ...G.WAYS.map((w) => w.arrow)];
const movesFor = (G) => [{ x: 0, y: 0 }, ...G.WAYS.map((w) => ({ x: w.x, y: w.y }))];

// The inputs for this moment of the game (inputsFor, in order).
function senses(game) {
  const p = game.player, b = game.boss, s = game.shards[0], t = game.t;
  const bolt = b.aimAt && t - b.aimAt.t < BOLT_T ? b.aimAt : null, f = b.foresight && !b.foresight.done ? b.foresight : null;
  return [
    p.x, p.y, p.vx, p.vy,
    Math.max(-AIM, Math.min(AIM, b.x - p.x)), b.y - p.y,
    s ? s.x - p.x : 0, s ? s.y - p.y : 0, s ? 1 : 0,
    p.inv,
    game.roomStill(), ...game.room(),
    bolt ? bolt.x - p.x : 0, bolt ? bolt.y - p.y : 0, bolt ? BOLT_T - (t - bolt.t) : 0,
    f ? f.x - p.x : 0, f ? f.y - p.y : 0, f ? Math.max(0, f.until - t) : 0,
  ];
}

// A new pilot network.
const newAgent = (nn, G, seed) => nn.agent({ ...SPEC, inputs: inputsFor(G), actions: actionsFor(G), seed: seed || 1 });
// Whether a loaded agent senses and moves as this game needs.
const fits = (agent, G) => !!agent && typeof agent.act === 'function' && sameNames(agent.inputs, inputsFor(G)) && sameNames(agent.actions, actionsFor(G));
// Its best move now (an index into its moves), without exploring, storing or learning: agent.q
// only reads the network. -1 if it can't say.
function bestMove(agent, game) {
  try {
    const q = agent.q(senses(game));
    let a = 0;
    for (let k = 1; k < q.length; k++) if (q[k] > q[a]) a = k;
    return Number.isFinite(q[a]) ? a : -1;
  } catch (_) { return -1; }
}

// opts (for tests and tuning): decide (seconds between decisions), reward (REWARD's fields).
function createPilot(G, opts = {}) {
  const STEPS = Math.max(1, Math.round((opts.decide || DECIDE) / G.DT));
  const RW = { ...REWARD, ...(opts.reward || {}) };
  const MOVES = movesFor(G);
  const emptyRun = () => ({ decisions: 0, ret: 0 });
  let agent = null, move = MOVES[0], action = 0, counter = 0, acted = false, last = null, note = '', run = emptyRun();

  const usable = () => !!agent && !agent.disposed && !(agent.model && agent.model.problem);
  const snap = (game) => ({ damage: game.damage, shards: game.shardsTaken, hits: game.stats.hits, won: game.over === 'won' });
  // What it earned since the last decision.
  const earned = (game) => {
    const was = last || snap(game), p = game.player, b = game.boss;
    let r = (game.damage - was.damage) * RW.damage + (game.shardsTaken - was.shards) * RW.shard + (game.stats.hits - was.hits) * RW.hit;
    if (game.over === 'won' && !was.won) r += RW.won;
    if (!game.over) {
      if (RW.danger && p.inv <= 0) r += RW.danger * Math.max(0, 1 - game.roomStill() / DANGER_R);
      if (RW.aligned && Math.abs(b.x - p.x) < G.BOSS.r && p.y > b.y) r += RW.aligned;
    }
    last = snap(game);
    run.ret += r;
    return r;
  };
  // An episode left open (a run that ended without finish()) ends, cut short.
  const close = () => {
    if (acted && usable()) { try { agent.endEpisode({ truncated: true }); } catch (e) { note = errMsg(e); } }
    acted = false;
  };
  const decide = (game) => {
    if (!usable()) { move = MOVES[0]; action = 0; return; }
    try {
      if (acted) agent.reward(earned(game));
      else last = snap(game);
      action = agent.act(senses(game));
      move = MOVES[action] || MOVES[0];
      acted = true;
      run.decisions++;
    } catch (e) { note = errMsg(e); move = MOVES[0]; action = 0; }
  };

  return {
    STEPS, MOVES,
    get agent() { return agent; },
    get note() { return note; },
    get action() { return action; },   // the move it holds (an index into MOVES)
    get run() { return { ...run }; },  // this run: decisions and what they earned
    // Uses this agent from now on (null: none).
    setAgent(a) { close(); agent = a || null; note = ''; },
    // A new run.
    begin(game) { close(); counter = 0; move = MOVES[0]; action = 0; last = snap(game); run = emptyRun(); },
    // The move for the next game step ({ x, y }): a new decision every STEPS steps.
    control(game) {
      if (!game.over && counter++ % STEPS === 0) decide(game);
      return move;
    },
    // The run is over (won, lost) or cut short (anything else): what the last move earned, and the
    // episode ends.
    finish(game) {
      if (!acted || !usable()) { acted = false; return; }
      const done = game.over === 'won' || game.over === 'lost';
      try { agent.reward(earned(game), done ? { done: true } : { truncated: true }); } catch (e) { note = errMsg(e); }
      acted = false;
    },
  };
}

exports.DECIDE = DECIDE;
exports.MAX_RUN = MAX_RUN;
exports.REWARD = REWARD;
exports.SPEC = SPEC;
exports.inputsFor = inputsFor;
exports.actionsFor = actionsFor;
exports.movesFor = movesFor;
exports.senses = senses;
exports.newAgent = newAgent;
exports.fits = fits;
exports.bestMove = bestMove;
exports.createPilot = createPilot;
