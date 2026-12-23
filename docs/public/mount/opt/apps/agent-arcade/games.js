// Agent Arcade's games without drawing (main.js draws them): pure and seeded, so
// testing/scripts/debug-nn-agent.mjs can train agents on them in Node.
// A game: { id, inputs: [{ name, min, max }], actions: [names], reset(), observe() → numbers (one
// per input, already within min…max), step(action index) → { reward, done, truncated?, event? },
// score, best, ticks, view() → what main.js draws }.
// done: the episode ended for a reason the agent caused (a miss, a crash); truncated: a time limit
// cut it short.

const GAMES = [
  { id: 'paddle', name: 'Paddle', icon: 'sports_tennis', summary: 'Keep the ball in play. +1 for each return, −1 for a miss.' },
  { id: 'worm', name: 'Worm', icon: 'gesture', summary: 'Eat and grow without hitting a wall or yourself. +1 per bite, −1 for a crash.' },
  { id: 'racer', name: 'Racer', icon: 'directions_car', summary: 'Drive around the track by five distance sensors. Points for distance, −1 for a crash.' },
];

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ── Paddle: a ball bounces off three walls; the paddle at the bottom sends it back. ──
function paddle(rng) {
  const R = 0.022, PW = 0.2, PY = 0.94, PSPEED = 0.05, VMAX = 0.045, MAX_TICKS = 2500, SHAPING = 1;
  let bx, by, vx, vy, px, ticks, score, best = 0;
  const serve = () => {
    bx = 0.15 + rng() * 0.7; by = 0.08;
    const ang = (rng() - 0.5) * 1.3, sp = 0.03;
    vx = Math.sin(ang) * sp; vy = Math.cos(ang) * sp;
  };
  const g = {
    id: 'paddle',
    inputs: [
      { name: 'ball x', min: -1, max: 1 }, { name: 'ball y', min: -1, max: 1 },
      { name: 'ball dx', min: -1, max: 1 }, { name: 'ball dy', min: -1, max: 1 },
      { name: 'paddle x', min: -1, max: 1 }, { name: 'ball − paddle', min: -1, max: 1 },
    ],
    actions: ['left', 'stay', 'right'],
    reset() { px = 0.5; ticks = 0; score = 0; serve(); },
    // ball − paddle saturates at a paddle's width: only which side matters further out.
    observe: () => [bx * 2 - 1, by * 2 - 1, vx / VMAX, vy / VMAX, px * 2 - 1, (bx - px) / PW].map((v) => clamp(v, -1, 1)),
    step(a) {
      ticks++;
      const gap = Math.abs(bx - px);
      px = clamp(px + (a - 1) * PSPEED, PW / 2, 1 - PW / 2);
      const prevY = by;
      bx += vx; by += vy;
      if (bx < R) { bx = R; vx = -vx; }
      if (bx > 1 - R) { bx = 1 - R; vx = -vx; }
      if (by < R) { by = R; vy = -vy; }
      // It can be hit only on the tick it reaches the paddle's line.
      if (vy > 0 && prevY < PY - R && by >= PY - R) {
        const off = (bx - px) / (PW / 2);
        if (Math.abs(off) <= 1.15) {
          const sp = Math.min(VMAX, Math.hypot(vx, vy) * 1.04), ang = clamp(off, -1, 1) * 1.05;
          by = PY - R; vx = Math.sin(ang) * sp; vy = -Math.cos(ang) * sp;
          score++; best = Math.max(best, score);
          return { reward: 1, done: false, event: 'hit' };
        }
      }
      if (by > 1 + R) return { reward: -1, done: true, event: 'miss' };
      // A little for closing in on the ball while it falls.
      const shaping = vy > 0 ? SHAPING * (gap - Math.abs(bx - px)) : 0;
      if (ticks >= MAX_TICKS) return { reward: shaping, done: false, truncated: true };
      return { reward: shaping, done: false };
    },
    view: () => ({ bx, by, px, R, PW, PY }),
  };
  Object.defineProperties(g, { score: { get: () => score }, best: { get: () => best }, ticks: { get: () => ticks } });
  g.reset();
  return g;
}

// ── Worm: a grid; turning left, going on or turning right each step. ──
// Inputs: is there danger straight on / to the left / to the right, which way it heads, and
// which way the food is: eleven 0 / 1 values.
function worm(rng) {
  const N = 12, DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1]]; // right, down, left, up (clockwise)
  let body, dir, food, idle, ticks, score, best = 0;
  const blocked = (x, y) => x < 0 || y < 0 || x >= N || y >= N || body.some(([bx, by], i) => i < body.length - 1 && bx === x && by === y);
  const danger = (d) => blocked(body[0][0] + DIRS[d][0], body[0][1] + DIRS[d][1]);
  const placeFood = () => {
    const free = [];
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) if (!body.some(([bx, by]) => bx === x && by === y)) free.push([x, y]);
    food = free.length ? free[rng.int(free.length)] : null;
  };
  const g = {
    id: 'worm',
    inputs: ['danger ahead', 'danger left', 'danger right', 'heading left', 'heading right', 'heading up', 'heading down', 'food left', 'food right', 'food up', 'food down'].map((name) => ({ name, min: 0, max: 1, scale: false })),
    actions: ['turn left', 'straight', 'turn right'],
    reset() { body = [[5, 6], [4, 6], [3, 6]]; dir = 0; idle = 0; ticks = 0; score = 0; placeFood(); },
    observe() {
      const [hx, hy] = body[0];
      return [danger(dir), danger((dir + 3) % 4), danger((dir + 1) % 4), dir === 2, dir === 0, dir === 3, dir === 1,
        food[0] < hx, food[0] > hx, food[1] < hy, food[1] > hy].map(Number);
    },
    step(a) {
      ticks++;
      dir = (dir + [3, 0, 1][a]) % 4;
      const [hx, hy] = body[0], nx = hx + DIRS[dir][0], ny = hy + DIRS[dir][1];
      if (blocked(nx, ny)) return { reward: -1, done: true, event: 'crash' };
      const before = Math.abs(hx - food[0]) + Math.abs(hy - food[1]);
      body.unshift([nx, ny]);
      if (nx === food[0] && ny === food[1]) {
        score++; best = Math.max(best, score); idle = 0;
        placeFood();
        if (!food) return { reward: 1, done: true, event: 'won' };
        return { reward: 1, done: false, event: 'eat' };
      }
      body.pop();
      // Going round in circles ends it too.
      if (++idle > 80 + body.length * 2) return { reward: -0.5, done: true, event: 'starved' };
      const after = Math.abs(nx - food[0]) + Math.abs(ny - food[1]);
      return { reward: after < before ? 0.02 : -0.03, done: false };
    },
    view: () => ({ N, body: body.map((p) => p.slice()), food: food && food.slice(), dir }),
  };
  Object.defineProperties(g, { score: { get: () => score }, best: { get: () => best }, ticks: { get: () => ticks } });
  g.reset();
  return g;
}

// ── Racer: a closed track around the middle; the car steers, its speed is fixed. ──
// Inputs: five distances to the wall, ahead and to the sides (0 = touching, 1 = far).
function racer(rng) {
  const CX = 0.5, CY = 0.5, SPEED = 0.0065, TURN = 0.085, RAY = 0.3, MAX_TICKS = 3000;
  const ANGLES = [-1.0, -0.45, 0, 0.45, 1.0];
  const inner = (th) => 0.2 + 0.05 * Math.sin(3 * th + 0.4) + 0.02 * Math.cos(5 * th);
  const width = (th) => 0.135 + 0.035 * Math.sin(2 * th + 1);
  const inside = (x, y) => {
    const dx = x - CX, dy = y - CY, r = Math.hypot(dx, dy), th = Math.atan2(dy, dx), a = inner(th);
    return r > a && r < a + width(th);
  };
  let x, y, h, th, ticks, progress, score, best = 0;
  const ray = (ang) => {
    const ux = Math.cos(h + ang), uy = Math.sin(h + ang);
    let d = 0;
    while (d < RAY && inside(x + ux * d, y + uy * d)) d += 0.012;
    if (d > 0) { let lo = Math.max(0, d - 0.012), hi = Math.min(d, RAY); for (let i = 0; i < 4; i++) { const m = (lo + hi) / 2; if (inside(x + ux * m, y + uy * m)) lo = m; else hi = m; } d = lo; }
    return Math.min(d, RAY) / RAY;
  };
  const g = {
    id: 'racer',
    inputs: ['sensor far left', 'sensor left', 'sensor ahead', 'sensor right', 'sensor far right'].map((name) => ({ name, min: 0, max: 1 })),
    actions: ['left', 'straight', 'right'],
    reset() {
      th = rng() * Math.PI * 2;
      const r = inner(th) + width(th) * (0.35 + rng() * 0.3);
      x = CX + r * Math.cos(th); y = CY + r * Math.sin(th);
      h = th + Math.PI / 2 + (rng() - 0.5) * 0.3;
      ticks = 0; progress = 0; score = 0;
    },
    observe: () => ANGLES.map(ray),
    step(a) {
      ticks++;
      h += (a - 1) * TURN;
      x += Math.cos(h) * SPEED; y += Math.sin(h) * SPEED;
      if (!inside(x, y)) return { reward: -1, done: true, event: 'crash' };
      const nth = Math.atan2(y - CY, x - CX);
      let d = nth - th;
      if (d > Math.PI) d -= 2 * Math.PI;
      if (d < -Math.PI) d += 2 * Math.PI;
      th = nth; progress += d;
      score = Math.max(score, Math.round((progress / (2 * Math.PI)) * 100));
      best = Math.max(best, score);
      if (ticks >= MAX_TICKS) return { reward: d * 4, done: false, truncated: true };
      return { reward: d * 4, done: false };
    },
    view: () => ({ x, y, h, rays: ANGLES.map((a) => ({ a: h + a, d: ray(a) * RAY })), inner, width, CX, CY }),
  };
  Object.defineProperties(g, { score: { get: () => score }, best: { get: () => best }, ticks: { get: () => ticks } });
  g.reset();
  return g;
}

const MAKERS = { paddle, worm, racer };
function createGame(id, rng) {
  if (!MAKERS[id]) throw new Error(`No game ${id}`);
  return MAKERS[id](rng);
}

// The agent each game starts with: what deep Q-learning needs to pick it up in a few minutes.
const AGENT_SETTINGS = {
  paddle: { hidden: [24], gamma: 0.97, lr: 0.001, batch: 32, warmup: 500, memory: 20000, targetSync: 500, learnEvery: 2, epsilon: { start: 1, end: 0.02, steps: 8000 } },
  worm: { hidden: [32], gamma: 0.93, lr: 0.001, batch: 32, warmup: 500, memory: 20000, targetSync: 500, learnEvery: 2, epsilon: { start: 1, end: 0.01, steps: 10000 } },
  racer: { hidden: [24], gamma: 0.97, lr: 0.001, batch: 32, warmup: 500, memory: 20000, targetSync: 500, learnEvery: 2, epsilon: { start: 1, end: 0.02, steps: 8000 } },
};

exports.GAMES = GAMES;
exports.createGame = createGame;
exports.AGENT_SETTINGS = AGENT_SETTINGS;
