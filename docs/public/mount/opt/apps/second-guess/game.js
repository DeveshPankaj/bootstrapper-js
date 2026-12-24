// Second Guess's game without drawing or sound (draw.js draws it, main.js runs it): pure and
// seeded, so the unit tests (testing/unit/second-guess.test.ts) play whole runs in Node.
//   - The arena is ARENA.W × ARENA.H units, y down. The game moves in fixed steps of DT seconds.
//   - The player dodges and picks up shards (each one triples its shots for a while). Its shots go
//     straight up, so it has to get under the boss to hurt it.
//   - The boss (the Oracle) fires rings and spirals that fill the arena, aimed bolts at the place it
//     guesses the player will be when they arrive, and foresight: a ring of bolts around the place it
//     guesses the player will be FORESIGHT.h seconds on, closing in on it. opts.guess(game, h) gives
//     that place h seconds ahead (the brain's guess, brain.js), or null for the straight-line guess
//     (straightGuess: where the player's speed would carry them).
//   - game.events lists what happened since the caller last emptied it (sounds, sparks).
//   - features() is what the brain reads (INPUTS, in order): where the player is and how it has been
//     moving, where the shard and the boss are, and how much room each of eight ways has over the
//     next 0.4 s (room()). It learns OUTPUTS: how far the player ends up from the straight-line guess,
//     0.3, 0.6 and 0.9 s later.
//   - The pilot (pilot.js) flies the ship with the same step(input); it senses room() too, and
//     roomStill(), the room for staying put.
// BOTS play it for tests and behind the title screen.

const ARENA = { W: 960, H: 600 };
const DT = 1 / 120;
const PLAYER = { speed: 320, focus: 140, r: 4.5, ship: 13, shields: 3, inv: 1.6, fireEvery: 0.1, shotSpeed: 980, margin: 16, accel: 18 };
const BOSS = { hp: 300, r: 48, x: ARENA.W / 2, y: 128, swingX: 300, swingY: 46 };
// The boss's phases, by the share of its health left.
const PHASES = [
  { name: 'Omens', pace: 1, aimEvery: 1.9, burst: 1, side: false, ringEvery: 3.0, ring: 12, ringSpeed: 145, spiralEvery: 0, spiralFor: 0, arms: 0, foresightEvery: 3.4, foresight: 5 },
  { name: 'Visions', pace: 1.3, aimEvery: 1.5, burst: 2, side: false, ringEvery: 2.4, ring: 16, ringSpeed: 160, spiralEvery: 8, spiralFor: 2.2, arms: 2, foresightEvery: 2.8, foresight: 6 },
  { name: 'Prophecy', pace: 1.6, aimEvery: 1.2, burst: 3, side: true, ringEvery: 2.0, ring: 20, ringSpeed: 175, spiralEvery: 6.5, spiralFor: 2.6, arms: 3, foresightEvery: 2.3, foresight: 7 },
];
// Foresight: bolts wait `hold` seconds on a ring of radius R around the guess, then close in on it,
// arriving h seconds after they appeared; they fade a little past the middle.
const FORESIGHT = { R: 150, h: 0.8, hold: 0.28, r: 6, past: 40, close: 45 };
const SHARD = { first: 2.5, every: [5.5, 7.5], life: 7, r: 20, overdrive: 6, maxOverdrive: 9, score: 50, minDist: 170 };
const BOLT = { r: 5.5, aimSpeed: 520, min: 360, max: 760, telegraph: 0.32, gap: 0.13, side: 34 };
const GRAZE = 18;
const CLEAR_AFTER_HIT = 110;
const HORIZONS = [0.3, 0.6, 0.9];
const ROOM = 120;          // room() counts up to this many units
const MAX_EVENTS = 400;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// What the brain reads, in order, with the range each one lives in (so its scaling is fixed from
// the first step). Positions of the shard, the boss and the bullets are relative to the player.
const INPUTS = [
  { name: 'x', min: 0, max: ARENA.W }, { name: 'y', min: 0, max: ARENA.H },
  { name: 'speed x', min: -PLAYER.speed, max: PLAYER.speed }, { name: 'speed y', min: -PLAYER.speed, max: PLAYER.speed },
  { name: 'speed x 0.15 s ago', min: -PLAYER.speed, max: PLAYER.speed }, { name: 'speed y 0.15 s ago', min: -PLAYER.speed, max: PLAYER.speed },
  { name: 'speed x 0.3 s ago', min: -PLAYER.speed, max: PLAYER.speed }, { name: 'speed y 0.3 s ago', min: -PLAYER.speed, max: PLAYER.speed },
  { name: 'shard x', min: -ARENA.W, max: ARENA.W }, { name: 'shard y', min: -ARENA.H, max: ARENA.H }, { name: 'has shard', min: 0, max: 1 },
  { name: 'boss x', min: -ARENA.W, max: ARENA.W }, { name: 'boss y', min: -ARENA.H, max: ARENA.H },
];
// Eight ways, clockwise from right (y points down).
const WAYS = [['→', 0], ['↘', 1], ['↓', 2], ['↙', 3], ['←', 4], ['↖', 5], ['↑', 6], ['↗', 7]].map(([arrow, i]) => ({ arrow, x: Math.cos((i * Math.PI) / 4), y: Math.sin((i * Math.PI) / 4) }));
for (const w of WAYS) INPUTS.push({ name: `room ${w.arrow}`, min: 0, max: ROOM });
// What it learns: where the player ends up, minus where the straight-line guess put them.
const OUTPUTS = HORIZONS.flatMap((h) => ['x', 'y'].map((a) => ({ name: `swerve ${a} ${h} s`, min: -PLAYER.speed * h * 1.5, max: PLAYER.speed * h * 1.5 })));

// Seeded random numbers: rng() in [0, 1), rng.range(a, b).
function rngFrom(seed) {
  let s = seed >>> 0 || 1;
  const r = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  r.range = (a, b) => a + r() * (b - a);
  return r;
}

// Where the player would be h seconds from now if they kept their speed (they can't leave the arena).
function straightGuess(game, h) {
  const p = game.player, M = PLAYER.margin;
  return { x: clamp(p.x + p.vx * h, M, ARENA.W - M), y: clamp(p.y + p.vy * h, M, ARENA.H - M) };
}
const inArena = (pt) => ({ x: clamp(pt.x, PLAYER.margin, ARENA.W - PLAYER.margin), y: clamp(pt.y, PLAYER.margin, ARENA.H - PLAYER.margin) });

const HIST = Math.round(0.3 / DT) + 1; // steps of speed history the inputs reach back

function createGame(seed = 1, opts = {}) {
  const rng = rngFrom(seed);
  const W = ARENA.W, H = ARENA.H, M = PLAYER.margin;
  const g = {
    seed, t: 0, steps: 0, over: null, score: 0, grazes: 0, shardsTaken: 0, damage: 0,
    player: { x: W / 2, y: H - 80, vx: 0, vy: 0, shields: PLAYER.shields, inv: 0, overdrive: 0, fire: 0.2, focus: false, hitAt: -99 },
    boss: { x: BOSS.x, y: BOSS.y, hp: BOSS.hp, maxHp: BOSS.hp, phase: 0, tau: 0, pause: 0, hitFlash: 0, aimT: 1.4, ringT: 1.8, spiralT: 4, spiralLeft: 0, spiralA: 0, spiralEmit: 0, burstLeft: 0, burstT: 0, charging: false, foresightT: 2.6, aimAt: null, foresight: null, source: 'line' },
    bullets: [], shots: [], shards: [], events: [],
    // foresightClose: foresight that closed in within CLOSE units of the player (its guess was right).
    stats: { aimed: 0, aimedNet: 0, aimedHits: 0, aimedNetHits: 0, foresight: 0, foresightNet: 0, foresightHits: 0, foresightNetHits: 0, foresightClose: 0, foresightNetClose: 0, hits: 0 },
    shardT: SHARD.first,
    hist: new Float64Array(HIST * 2), histPos: 0,
  };
  const emit = (e) => { g.events.push(e); if (g.events.length > MAX_EVENTS) g.events.splice(0, g.events.length - MAX_EVENTS); };

  // The player's speed `ago` seconds back (0 … 0.3).
  g.speedAgo = (ago) => {
    const k = Math.min(HIST - 1, Math.round(ago / DT)), i = ((g.histPos - 1 - k) % HIST + HIST) % HIST;
    return [g.hist[i * 2], g.hist[i * 2 + 1]];
  };

  // How far the player could go each of the eight WAYS at full speed over the next LOOK seconds
  // and stay clear of the bullets (0 … ROOM units): what a dodger looks at. Once per step.
  let roomAt = -1, roomVal = null, stillVal = ROOM;
  g.room = () => {
    if (roomAt === g.steps) return roomVal;
    const near = nearBullets(g);
    roomVal = WAYS.map((w) => (near.length ? clamp(clearance(g, w.x, w.y, PLAYER.speed, near), 0, ROOM) : ROOM));
    stillVal = near.length ? clamp(clearance(g, 0, 0, 0, near), 0, ROOM) : ROOM;
    roomAt = g.steps;
    return roomVal;
  };
  // The same for staying where it is (0 … ROOM units).
  g.roomStill = () => { g.room(); return stillVal; };

  // What the brain reads (INPUTS, in order), each within its range.
  g.features = () => {
    const p = g.player, b = g.boss, s = g.shards[0], v1 = g.speedAgo(0.15), v2 = g.speedAgo(0.3);
    return [p.x, p.y, p.vx, p.vy, v1[0], v1[1], v2[0], v2[1], s ? s.x - p.x : 0, s ? s.y - p.y : 0, s ? 1 : 0, b.x - p.x, b.y - p.y, ...g.room()];
  };

  // Where the boss thinks the player will be h seconds from now: its brain's guess, or the straight line.
  const aimPoint = (h) => {
    let target = null, source = 'line';
    if (opts.guess) {
      try { target = opts.guess(g, h); } catch (_) { target = null; }
      if (target && Number.isFinite(target.x) && Number.isFinite(target.y)) source = 'net';
      else target = null;
    }
    return { target: inArena(target || straightGuess(g, h)), source };
  };

  const fireAimed = (side) => {
    const b = g.boss, p = g.player;
    const h = clamp(Math.hypot(p.x - b.x, p.y - b.y) / BOLT.aimSpeed, HORIZONS[0], HORIZONS[HORIZONS.length - 1]);
    const { target, source } = aimPoint(h);
    const dx = target.x - b.x, dy = target.y - b.y, dist = Math.hypot(dx, dy) || 1;
    const speed = clamp(dist / h, BOLT.min, BOLT.max), ux = dx / dist, uy = dy / dist;
    const bolt = (ox, oy) => {
      const tx = target.x + ox, ty = target.y + oy, ddx = tx - b.x, ddy = ty - b.y, dd = Math.hypot(ddx, ddy) || 1;
      g.bullets.push({ x: b.x, y: b.y, vx: (ddx / dd) * speed, vy: (ddy / dd) * speed, r: BOLT.r, kind: 'read', aimed: true, source, grazed: false });
    };
    bolt(0, 0);
    if (side) { bolt(-uy * BOLT.side, ux * BOLT.side); bolt(uy * BOLT.side, -ux * BOLT.side); }
    b.aimAt = { x: target.x, y: target.y, source, t: g.t };
    b.source = source;
    g.stats.aimed++;
    if (source === 'net') g.stats.aimedNet++;
    emit({ type: 'aim', source, x: target.x, y: target.y, h });
  };

  const foresight = (ph) => {
    const { target, source } = aimPoint(FORESIGHT.h), n = ph.foresight, off = rng() * Math.PI * 2;
    const speed = FORESIGHT.R / (FORESIGHT.h - FORESIGHT.hold);
    for (let i = 0; i < n; i++) {
      const a = off + (i / n) * Math.PI * 2, ux = Math.cos(a), uy = Math.sin(a);
      g.bullets.push({ x: target.x + ux * FORESIGHT.R, y: target.y + uy * FORESIGHT.R, vx: -ux * speed, vy: -uy * speed, r: FORESIGHT.r, kind: 'foresight', aimed: true, source, hold: FORESIGHT.hold, travel: FORESIGHT.R + FORESIGHT.past, grazed: false });
    }
    g.boss.foresight = { x: target.x, y: target.y, source, t: g.t, until: g.t + FORESIGHT.h };
    g.stats.foresight++;
    if (source === 'net') g.stats.foresightNet++;
    emit({ type: 'foresight', x: target.x, y: target.y, source, n });
  };

  const ring = (ph) => {
    const b = g.boss, off = rng() * Math.PI * 2;
    for (let i = 0; i < ph.ring; i++) {
      const a = off + (i / ph.ring) * Math.PI * 2;
      g.bullets.push({ x: b.x + Math.cos(a) * 24, y: b.y + Math.sin(a) * 24, vx: Math.cos(a) * ph.ringSpeed, vy: Math.sin(a) * ph.ringSpeed, r: 6, kind: 'ring', grazed: false });
    }
    emit({ type: 'ring' });
  };

  const spawnShard = () => {
    const p = g.player;
    for (let i = 0; i < 24; i++) {
      const x = rng.range(60, W - 60), y = rng.range(H * 0.35, H - 50);
      if (Math.hypot(x - p.x, y - p.y) >= SHARD.minDist || i === 23) { g.shards.push({ x, y, life: SHARD.life, born: g.t }); emit({ type: 'shardSpawn', x, y }); return; }
    }
  };

  const hitPlayer = (bullet) => {
    const p = g.player;
    p.shields--; p.inv = PLAYER.inv; p.hitAt = g.t; g.stats.hits++;
    if (bullet.kind === 'read') { g.stats.aimedHits++; if (bullet.source === 'net') g.stats.aimedNetHits++; }
    if (bullet.kind === 'foresight') { g.stats.foresightHits++; if (bullet.source === 'net') g.stats.foresightNetHits++; }
    emit({ type: 'hit', x: p.x, y: p.y, kind: bullet.kind, source: bullet.source || null, shields: p.shields });
    const cleared = [];
    g.bullets = g.bullets.filter((o) => { const keep = (o.x - p.x) ** 2 + (o.y - p.y) ** 2 > CLEAR_AFTER_HIT ** 2; if (!keep) cleared.push({ x: o.x, y: o.y, kind: o.kind }); return keep; });
    if (cleared.length) emit({ type: 'clear', bullets: cleared });
    if (p.shields <= 0) { g.over = 'lost'; emit({ type: 'lost', x: p.x, y: p.y }); }
  };

  // One step of DT seconds. input: { x, y } in −1…1 (where the player steers), focus (slow, precise).
  g.step = (input = {}) => {
    if (g.over) return;
    const dt = DT, p = g.player, b = g.boss;
    g.t += dt; g.steps++;

    // The player.
    let ix = clamp(Number(input.x) || 0, -1, 1), iy = clamp(Number(input.y) || 0, -1, 1);
    const m = Math.hypot(ix, iy);
    if (m > 1) { ix /= m; iy /= m; }
    p.focus = !!input.focus;
    const top = p.focus ? PLAYER.focus : PLAYER.speed, k = Math.min(1, dt * PLAYER.accel);
    p.vx += (ix * top - p.vx) * k; p.vy += (iy * top - p.vy) * k;
    p.x += p.vx * dt; p.y += p.vy * dt;
    if (p.x < M) { p.x = M; if (p.vx < 0) p.vx = 0; }
    if (p.x > W - M) { p.x = W - M; if (p.vx > 0) p.vx = 0; }
    if (p.y < M) { p.y = M; if (p.vy < 0) p.vy = 0; }
    if (p.y > H - M) { p.y = H - M; if (p.vy > 0) p.vy = 0; }
    g.hist[g.histPos * 2] = p.vx; g.hist[g.histPos * 2 + 1] = p.vy; g.histPos = (g.histPos + 1) % HIST;
    p.inv = Math.max(0, p.inv - dt);
    p.overdrive = Math.max(0, p.overdrive - dt);

    // Its shots, straight up (three while overdriven).
    p.fire -= dt;
    while (p.fire <= 0) {
      p.fire += PLAYER.fireEvery;
      for (const a of p.overdrive > 0 ? [-0.12, 0, 0.12] : [0]) g.shots.push({ x: p.x, y: p.y - 12, vx: Math.sin(a) * PLAYER.shotSpeed, vy: -Math.cos(a) * PLAYER.shotSpeed });
    }
    let n = 0;
    for (const s of g.shots) {
      s.x += s.vx * dt; s.y += s.vy * dt;
      if (s.y < -20 || s.x < -20 || s.x > W + 20) continue;
      if (b.pause <= 0 && (s.x - b.x) ** 2 + (s.y - b.y) ** 2 < (BOSS.r + 3) ** 2) {
        b.hp--; g.damage++; g.score += 10; b.hitFlash = 0.06;
        emit({ type: 'bossHit', x: s.x, y: s.y });
        continue;
      }
      g.shots[n++] = s;
    }
    g.shots.length = n;
    if (b.hp <= 0) {
      b.hp = 0; g.over = 'won'; g.score += 1500 + p.shields * 500;
      emit({ type: 'won', x: b.x, y: b.y });
      return;
    }

    // The boss: where it drifts, its phase, what it fires.
    const want = b.hp / b.maxHp > 2 / 3 ? 0 : b.hp / b.maxHp > 1 / 3 ? 1 : 2;
    if (want > b.phase) {
      b.phase = want; b.pause = 0.9; b.burstLeft = 0; b.charging = false; b.spiralLeft = 0;
      b.aimT = 1.2; b.ringT = 1.4; b.spiralT = 2.5; b.foresightT = 2;
      emit({ type: 'phase', phase: want, name: PHASES[want].name });
    }
    const ph = PHASES[b.phase];
    b.tau += dt * ph.pace;
    b.x = BOSS.x + BOSS.swingX * Math.sin(0.42 * b.tau);
    b.y = BOSS.y + BOSS.swingY * Math.sin(0.77 * b.tau + 0.7);
    b.hitFlash = Math.max(0, b.hitFlash - dt);
    // Foresight closing: was the player where it guessed?
    const fs = b.foresight;
    if (fs && !fs.done && g.t >= fs.until) {
      fs.done = true;
      fs.dist = Math.hypot(p.x - fs.x, p.y - fs.y);
      const close = fs.dist < FORESIGHT.close;
      if (close) { g.stats.foresightClose++; if (fs.source === 'net') g.stats.foresightNetClose++; }
      emit({ type: 'foresightEnd', x: fs.x, y: fs.y, dist: fs.dist, close, source: fs.source });
    }
    if (b.pause > 0) b.pause -= dt;
    else {
      b.aimT -= dt;
      if (!b.charging && b.burstLeft === 0 && b.aimT <= BOLT.telegraph) { b.charging = true; emit({ type: 'telegraph', x: b.x, y: b.y }); }
      if (b.aimT <= 0 && b.burstLeft === 0) { b.burstLeft = ph.burst; b.burstT = 0; b.aimT += ph.aimEvery; b.charging = false; }
      if (b.burstLeft > 0) {
        b.burstT -= dt;
        if (b.burstT <= 0) { b.burstLeft--; fireAimed(ph.side && b.burstLeft === 0); b.burstT = BOLT.gap; }
      }
      b.ringT -= dt;
      if (b.ringT <= 0) { b.ringT += ph.ringEvery; ring(ph); }
      b.foresightT -= dt;
      if (b.foresightT <= 0) { b.foresightT += ph.foresightEvery; foresight(ph); }
      if (ph.spiralEvery) {
        b.spiralT -= dt;
        if (b.spiralT <= 0 && b.spiralLeft <= 0) { b.spiralLeft = ph.spiralFor; b.spiralT += ph.spiralEvery; b.spiralEmit = 0; emit({ type: 'spiral' }); }
      }
      if (b.spiralLeft > 0) {
        b.spiralLeft -= dt; b.spiralA += dt * 2.6; b.spiralEmit -= dt;
        while (b.spiralEmit <= 0) {
          b.spiralEmit += 0.075;
          for (let j = 0; j < ph.arms; j++) {
            const a = b.spiralA + (j / ph.arms) * Math.PI * 2;
            g.bullets.push({ x: b.x + Math.cos(a) * 20, y: b.y + Math.sin(a) * 20, vx: Math.cos(a) * 160, vy: Math.sin(a) * 160, r: 5, kind: 'spiral', grazed: false });
          }
        }
      }
    }

    // Bullets: move, graze, hit.
    let hit = null;
    n = 0;
    for (const o of g.bullets) {
      if (o.hold > 0) o.hold -= dt;
      else {
        o.x += o.vx * dt; o.y += o.vy * dt;
        if (o.travel != null && (o.travel -= Math.hypot(o.vx, o.vy) * dt) <= 0) continue;
      }
      if (o.x < -30 || o.x > W + 30 || o.y < -30 || o.y > H + 30) continue;
      const dx = o.x - p.x, dy = o.y - p.y, d2 = dx * dx + dy * dy;
      if (!hit && p.inv <= 0 && d2 < (o.r + PLAYER.r) ** 2) { hit = o; continue; }
      if (!o.grazed && d2 < GRAZE * GRAZE && p.inv <= 0) { o.grazed = true; g.grazes++; g.score += 5; emit({ type: 'graze', x: p.x + dx * 0.5, y: p.y + dy * 0.5 }); }
      g.bullets[n++] = o;
    }
    g.bullets.length = n;
    if (hit) hitPlayer(hit);
    if (g.over) return;

    // Shards.
    g.shardT -= dt;
    if (g.shardT <= 0) {
      if (!g.shards.length) { spawnShard(); g.shardT = rng.range(SHARD.every[0], SHARD.every[1]); } else g.shardT = 0.5;
    }
    n = 0;
    for (const s of g.shards) {
      s.life -= dt;
      if (s.life <= 0) { emit({ type: 'shardGone', x: s.x, y: s.y }); continue; }
      if ((s.x - p.x) ** 2 + (s.y - p.y) ** 2 < (SHARD.r + PLAYER.ship * 0.5) ** 2) {
        p.overdrive = Math.min(SHARD.maxOverdrive, p.overdrive + SHARD.overdrive);
        g.score += SHARD.score; g.shardsTaken++;
        emit({ type: 'shard', x: s.x, y: s.y });
        continue;
      }
      g.shards[n++] = s;
    }
    g.shards.length = n;
  };

  return g;
}

// ── Bots (tests, and the title screen) ─────────────────────────────────────────────────────
// Each is (rng) → a function of the game that gives { x, y, focus }. A bot knows where it wants to
// go; safely() looks LOOK seconds ahead for each of nine moves (eight ways and still, at full speed
// or focused) and keeps its wish while that stays clear of every bullet, else takes the safest move.
const LOOK = 0.42, LOOK_STEP = 0.06, SAFE = 34;
const MOVES = [[0, 0]];
for (let i = 0; i < 8; i++) MOVES.push([Math.cos((i * Math.PI) / 4), Math.sin((i * Math.PI) / 4)]);
function clearance(game, mx, my, speed, near) {
  const p = game.player, M = PLAYER.margin;
  let worst = Infinity;
  for (let t = LOOK_STEP; t <= LOOK + 1e-9; t += LOOK_STEP) {
    const x = clamp(p.x + mx * speed * t, M, ARENA.W - M), y = clamp(p.y + my * speed * t, M, ARENA.H - M);
    // Nearer moments count more: a bullet close now is worse than one close in 0.4 s.
    const later = (t - LOOK_STEP) * 25;
    for (const o of near) {
      const d = Math.hypot(o.x + o.vx * t - x, o.y + o.vy * t - y) - o.r + later;
      if (d < worst) worst = d;
    }
  }
  return worst;
}
// The bullets that could reach the player within LOOK seconds.
const nearBullets = (game) => { const p = game.player; return game.bullets.filter((o) => Math.abs(o.x - p.x) < 300 && Math.abs(o.y - p.y) < 300); };
function safely(game, wish) {
  const near = nearBullets(game);
  if (!near.length) return wish;
  const wm = Math.hypot(wish.x, wish.y), wx = wm > 1e-6 ? wish.x / wm : 0, wy = wm > 1e-6 ? wish.y / wm : 0;
  if (clearance(game, wx, wy, PLAYER.speed * Math.min(1, wm || 0), near) > SAFE) return wish;
  let best = wish, bestScore = -Infinity;
  for (const focus of [false, true]) {
    const speed = focus ? PLAYER.focus : PLAYER.speed;
    for (const [mx, my] of MOVES) {
      const c = clearance(game, mx, my, mx || my ? speed : 0, near), score = c + (mx * wx + my * wy) * 6;
      if (score > bestScore) { bestScore = score; best = { x: mx, y: my, focus }; }
    }
  }
  return best;
}
const steerTo = (p, x, y) => { const dx = x - p.x, dy = y - p.y, d = Math.hypot(dx, dy); return d < 4 ? { x: 0, y: 0 } : { x: dx / d, y: dy / d }; };
// The bullet that will pass closest (within `close` units) soonest, in the next `within` seconds.
function firstThreat(game, within, close) {
  const p = game.player;
  let best = null, bestT = within;
  for (const o of game.bullets) {
    const rx = o.x - p.x, ry = o.y - p.y, vv = o.vx * o.vx + o.vy * o.vy;
    if (!vv) continue;
    const t = -(rx * o.vx + ry * o.vy) / vv;
    if (t < 0 || t > bestT) continue;
    const cx = rx + o.vx * t, cy = ry + o.vy * t;
    if (cx * cx + cy * cy > close * close) continue;
    best = o; bestT = t;
  }
  return best;
}
const BOTS = {
  // A creature of habit, like most people at first: goes for every shard, otherwise circles the
  // lower arena clockwise, and sidesteps a bullet about to come close, toward the middle of the
  // arena unless that way is blocked. Easy to read.
  habit: () => (game) => {
    const p = game.player, s = game.shards[0], threat = firstThreat(game, 0.3, 26);
    if (threat) {
      const v = Math.hypot(threat.vx, threat.vy) || 1;
      let sx = -threat.vy / v, sy = threat.vx / v;
      if (sx * (ARENA.W / 2 - p.x) + sy * (ARENA.H * 0.6 - p.y) < 0) { sx = -sx; sy = -sy; }
      const room = game.room(), way = (x, y) => room[Math.round(((Math.atan2(y, x) / (Math.PI / 4)) % 8 + 8) % 8) % 8];
      if (way(sx, sy) < 20 && way(-sx, -sy) > way(sx, sy)) { sx = -sx; sy = -sy; }
      return { x: sx, y: sy };
    }
    if (s) return steerTo(p, s.x, s.y);
    const cx = ARENA.W / 2, cy = ARENA.H * 0.62, a = Math.atan2(p.y - cy, p.x - cx) + 0.55;
    return steerTo(p, cx + Math.cos(a) * 190, cy + Math.sin(a) * 150);
  },
  // Changes its mind at random every 0.2–0.6 s: hard to read.
  random: (rng) => {
    let dir = { x: 0, y: 0 }, until = 0;
    return (game) => {
      if (game.t >= until) {
        const a = rng() * Math.PI * 2, still = rng() < 0.15;
        dir = still ? { x: 0, y: 0 } : { x: Math.cos(a), y: Math.sin(a) };
        if (game.player.y < ARENA.H * 0.3) dir.y = Math.abs(dir.y) + 0.3; // keep away from the boss
        until = game.t + rng.range(0.2, 0.6);
      }
      return safely(game, dir);
    };
  },
  // Stays under the boss to hurt it and takes shards that are close.
  hunter: () => (game) => {
    const p = game.player, b = game.boss, s = game.shards[0];
    if (s && Math.hypot(s.x - p.x, s.y - p.y) < 220) return safely(game, steerTo(p, s.x, s.y));
    return safely(game, steerTo(p, b.x, ARENA.H - 110));
  },
};

exports.ARENA = ARENA;
exports.DT = DT;
exports.PLAYER = PLAYER;
exports.BOSS = BOSS;
exports.PHASES = PHASES;
exports.SHARD = SHARD;
exports.BOLT = BOLT;
exports.FORESIGHT = FORESIGHT;
exports.HORIZONS = HORIZONS;
exports.ROOM = ROOM;
exports.INPUTS = INPUTS;
exports.OUTPUTS = OUTPUTS;
exports.WAYS = WAYS;
exports.rngFrom = rngFrom;
exports.straightGuess = straightGuess;
exports.createGame = createGame;
exports.BOTS = BOTS;
