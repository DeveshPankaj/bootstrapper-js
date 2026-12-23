// Agent Arcade (ui.agent-arcade): small games, each played by an agent that starts knowing nothing
// and learns from its rewards (deep Q-learning).
//   - Paddle, Worm and Racer (games.js: pure and seeded, no drawing).
//   - Train plays as many moves as fit in each frame and explores less as it learns; Watch plays
//     its best at the game's own speed, without learning.
//   - The brains are networks of Neural Network Builder, made through its interface for other apps
//     (the nn.api command, documentation/api/nn.md). Show network opens the one playing in the
//     builder, live: change it there and the agent goes on learning with the change.
//   - Brains are kept in ~/.local/share/agent-arcade/ (when the window closes, and every half
//     minute while training) and come back next time; Save and Load move them anywhere.
// Without Neural Network Builder the window offers to install it, and starts once it's there.
// Tests: testing/scripts/test-nn-api.mjs. testing/scripts/debug-nn-agent.mjs trains the same agents
// in Node.
// SECURITY: a loaded brain is data: nn.load checks it (core.readGraph / readSchema, capped sizes).
// Names from a file are shown as text.
const React = platform.getService('React');
const { createRoot } = platform.getService('ReactDOM');
const { useState, useEffect, useRef, useMemo } = React;
const fs = platform.host.getFS();
const APP_DIR = platform._appDir || '/opt/apps/agent-arcade';
const APP_NAME = 'Agent Arcade';

const HOME = '/home/user1';
const DATA_DIR = `${HOME}/.local/share/agent-arcade`;
const STATE_PATH = `${DATA_DIR}/state.json`;
const brainPath = (id) => `${DATA_DIR}/${id}.nn.json`;
const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, "Segoe UI", Helvetica, Arial, sans-serif';
const TRAIN_BUDGET = 12; // ms of training in each frame
const AUTOSAVE_MS = 30000;
const MAX_SCORES = 400;
const AVERAGE_OF = 20;
const WATCH_SPEEDS = [{ label: 'Slow', f: 0.4 }, { label: 'Normal', f: 1 }, { label: 'Fast', f: 3 }];
const WATCH_RATE = { paddle: 60, worm: 9, racer: 60 }; // moves a second in Watch, at Normal
const UNITS = { paddle: ['return', 'returns'], worm: ['bite', 'bites'], racer: ['lap', 'laps'] };

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const errMsg = (e) => (e && e.message) || String(e);
const num = (v) => Number(v).toLocaleString();
const pct = (v) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : '—');
const sentence = (t) => (/[.!?…]$/.test(t) ? t : `${t}.`);
const mkdirp = (dir) => { let cur = ''; for (const part of dir.split('/').filter(Boolean)) { cur += `/${part}`; if (!fs.existsSync(cur)) fs.mkdirSync(cur); } };
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
// A game's score in its unit: Racer counts a lap's hundredths.
const scoreValue = (id, s) => (id === 'racer' ? s / 100 : s);
const fmtScore = (id, v) => (!Number.isFinite(v) ? '—' : id === 'racer' ? v.toFixed(2) : String(Math.round(v * 10) / 10));
const unitOf = (id, v) => UNITS[id][Number(v) === 1 ? 0 : 1];
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);

let gamesMod = null;
const games = () => gamesMod || (gamesMod = platform.host.execString(fs.readFileSync(`${APP_DIR}/games.js`, 'utf8'), `/(sw)${APP_DIR}/games.js`, platform));

// Seeded random numbers for the games (rng() in [0, 1), rng.int(n)).
const rngFrom = (seed) => {
  let s = seed >>> 0 || 1;
  const r = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  r.int = (n) => Math.floor(r() * n);
  return r;
};

// Neural Network Builder's interface, or null while it isn't installed.
const getNN = () => {
  if (!platform.host.getCommand('nn.api')) return null;
  try {
    const nn = platform.host.callCommand('nn.api', { app: APP_NAME });
    return nn && nn.version >= 1 && typeof nn.agent === 'function' ? nn : null;
  } catch (e) { console.error('agent-arcade: nn.api failed', e); return null; }
};

// ── Agents ───────────────────────────────────────────────────────────────────────────────────
// A slot per game: its agent, the game it learns on, another it shows its best on, and the score
// of each game it played (newest last).
const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
function checkBrain(brain, id) {
  const G = games(), game = G.createGame(id, rngFrom(1)), info = G.GAMES.find((g) => g.id === id);
  if (typeof brain.act !== 'function') { brain.dispose(); throw new Error("it's a network, not an agent's brain"); }
  if (!sameList(brain.inputs, game.inputs.map((i) => i.name)) || !sameList(brain.actions, game.actions)) {
    const other = G.GAMES.map((g) => [g, G.createGame(g.id, rngFrom(1))]).find(([, x]) => sameList(brain.inputs, x.inputs.map((i) => i.name)));
    brain.dispose();
    throw new Error(other ? `it's a brain for ${other[0].name}` : `it doesn't read what ${info.name} shows (${game.inputs.map((i) => i.name).join(', ')})`);
  }
  return brain;
}
const newAgent = (nn, id) => {
  const G = games(), info = G.GAMES.find((g) => g.id === id), game = G.createGame(id, rngFrom(1));
  return nn.agent({ name: `${info.name} agent`, inputs: game.inputs, actions: game.actions, ...G.AGENT_SETTINGS[id] });
};
async function makeSlot(nn, id, savedScores) {
  const G = games(), seed = (Date.now() % 1e6) + 1;
  const slot = { id, info: G.GAMES.find((g) => g.id === id), train: G.createGame(id, rngFrom(seed)), watch: G.createGame(id, rngFrom(seed * 7 + 3)), agent: null, scores: [], watchScores: [], touched: false, note: '' };
  if (fs.existsSync(brainPath(id))) {
    try {
      slot.agent = checkBrain(await nn.load(brainPath(id)), id);
      slot.scores = Array.isArray(savedScores) ? savedScores.filter((v) => Number.isFinite(v)).slice(-MAX_SCORES) : [];
    } catch (e) { slot.note = `The saved brain couldn't be used (${errMsg(e)}), so a new one starts.`; }
  }
  if (!slot.agent) slot.agent = newAgent(nn, id);
  return slot;
}
function trainMove(s) {
  const g = s.train, r = g.step(s.agent.act(g.observe()));
  s.agent.reward(r.reward, { done: r.done, truncated: r.truncated });
  if (r.done || r.truncated) {
    s.scores.push(g.score);
    if (s.scores.length > MAX_SCORES) s.scores.splice(0, s.scores.length - MAX_SCORES);
    g.reset();
  }
  s.touched = true;
}
function watchMove(s) {
  const g = s.watch, r = g.step(s.agent.act(g.observe(), { explore: false }));
  if (r.done || r.truncated) { s.watchScores.push(g.score); if (s.watchScores.length > 50) s.watchScores.shift(); g.reset(); }
}
// Mean score of its best play (no exploring, no learning) on fresh games: for tests.
function greedyScore(s, episodes = 10, maxTicks = 3000) {
  const G = games(), was = s.agent.training;
  s.agent.training = false;
  let total = 0;
  for (let e = 0; e < episodes; e++) {
    const g = G.createGame(s.id, rngFrom(9001 + e * 17));
    for (let t = 0; t < maxTicks; t++) { const r = g.step(s.agent.act(g.observe(), { explore: false })); if (r.done || r.truncated) break; }
    total += g.score;
  }
  s.agent.training = was;
  return scoreValue(s.id, total / episodes);
}

// ── Drawing ──────────────────────────────────────────────────────────────────────────────────
function prep(canvas, w, h) {
  const dpr = Math.min(2, canvas.ownerDocument.defaultView.devicePixelRatio || 1);
  const W = Math.max(1, Math.round(w * dpr)), H = Math.max(1, Math.round(h * dpr));
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  return g;
}
const roundRect = (g, x, y, w, h, r) => { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); };
const rgba = (c, a) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
const mixRgb = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const palette = (doc) => (doc.documentElement.getAttribute('data-appearance') === 'light'
  ? { light: true, board: 'rgba(255,255,255,0.55)', rim: 'rgba(0,0,0,0.1)', cell: 'rgba(0,0,0,0.035)', wall: 'rgba(0,0,0,0.3)', miss: 'rgba(215,0,21,0.07)', text: 'rgba(0,0,0,0.82)', text2: 'rgba(0,0,0,0.5)', text3: 'rgba(0,0,0,0.3)', grid: 'rgba(0,0,0,0.08)', accent: [0, 122, 255], ball: '#e8590c', food: '#e8590c', body: [47, 158, 68], head: '#1f7a33', track: 'rgba(0,0,0,0.075)', lane: 'rgba(0,0,0,0.2)', near: [215, 0, 21], car: '#0a64d6' }
  : { light: false, board: 'rgba(0,0,0,0.24)', rim: 'rgba(255,255,255,0.12)', cell: 'rgba(255,255,255,0.035)', wall: 'rgba(255,255,255,0.35)', miss: 'rgba(255,105,97,0.1)', text: 'rgba(255,255,255,0.92)', text2: 'rgba(255,255,255,0.55)', text3: 'rgba(255,255,255,0.32)', grid: 'rgba(255,255,255,0.08)', accent: [10, 132, 255], ball: '#ff922b', food: '#ff922b', body: [64, 192, 87], head: '#8ce99a', track: 'rgba(255,255,255,0.085)', lane: 'rgba(255,255,255,0.22)', near: [255, 105, 97], car: '#74c0fc' });

function drawGame(canvas, id, game, th) {
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (!W || !H) return;
  const g = prep(canvas, W, H);
  const S = Math.max(60, Math.min(W - 48, H - 80)), ox = Math.round((W - S) / 2), oy = Math.round((H - S) / 2 + 10);
  g.save();
  roundRect(g, ox, oy, S, S, 16);
  g.fillStyle = th.board; g.fill();
  g.strokeStyle = th.rim; g.lineWidth = 1; g.stroke();
  g.clip();
  const v = game.view();
  if (id === 'paddle') drawPaddle(g, v, ox, oy, S, th);
  else if (id === 'worm') drawWorm(g, v, ox, oy, S, th);
  else drawRacer(g, v, ox, oy, S, th);
  g.restore();
}
function drawPaddle(g, v, ox, oy, S, th) {
  const X = (x) => ox + x * S, Y = (y) => oy + y * S;
  // The bottom is open: past the paddle's line the ball is lost.
  g.fillStyle = th.miss; g.fillRect(ox, Y(v.PY + 0.03), S, S);
  g.fillStyle = th.ball; g.beginPath(); g.arc(X(v.bx), Y(v.by), Math.max(3, v.R * S), 0, Math.PI * 2); g.fill();
  const h = Math.max(5, 0.024 * S);
  g.fillStyle = rgba(th.accent, 1); roundRect(g, X(v.px - v.PW / 2), Y(v.PY), v.PW * S, h, h / 2); g.fill();
}
function drawWorm(g, v, ox, oy, S, th) {
  const c = S / v.N;
  g.fillStyle = th.cell;
  for (let y = 0; y < v.N; y++) for (let x = y % 2; x < v.N; x += 2) g.fillRect(ox + x * c, oy + y * c, c, c);
  if (v.food) { g.fillStyle = th.food; g.beginPath(); g.arc(ox + (v.food[0] + 0.5) * c, oy + (v.food[1] + 0.5) * c, c * 0.3, 0, Math.PI * 2); g.fill(); }
  for (let i = v.body.length - 1; i >= 0; i--) {
    const [x, y] = v.body[i], t = i / Math.max(1, v.body.length - 1);
    g.fillStyle = i === 0 ? th.head : rgba(th.body, 1 - t * 0.5);
    roundRect(g, ox + x * c + c * 0.08, oy + y * c + c * 0.08, c * 0.84, c * 0.84, c * 0.26); g.fill();
  }
}
function drawRacer(g, v, ox, oy, S, th) {
  const X = (x) => ox + x * S, Y = (y) => oy + y * S, n = 180;
  const ring = (rOf) => { for (let i = 0; i <= n; i++) { const t = (i / n) * Math.PI * 2, r = rOf(t), px = X(v.CX + r * Math.cos(t)), py = Y(v.CY + r * Math.sin(t)); if (i) g.lineTo(px, py); else g.moveTo(px, py); } g.closePath(); };
  g.beginPath(); ring((t) => v.inner(t) + v.width(t)); ring(v.inner);
  g.fillStyle = th.track; g.fill('evenodd');
  g.strokeStyle = th.wall; g.lineWidth = 1.5; g.stroke();
  g.beginPath(); ring((t) => v.inner(t) + v.width(t) / 2);
  g.strokeStyle = th.lane; g.lineWidth = 1; g.setLineDash([6, 8]); g.stroke(); g.setLineDash([]);
  for (const ray of v.rays) {
    const ex = v.x + Math.cos(ray.a) * ray.d, ey = v.y + Math.sin(ray.a) * ray.d, col = mixRgb(th.accent, th.near, clamp(1 - ray.d / 0.3, 0, 1));
    g.strokeStyle = rgba(col, 0.75); g.lineWidth = 1.5; g.beginPath(); g.moveTo(X(v.x), Y(v.y)); g.lineTo(X(ex), Y(ey)); g.stroke();
    g.fillStyle = rgba(col, 0.95); g.beginPath(); g.arc(X(ex), Y(ey), 2.5, 0, Math.PI * 2); g.fill();
  }
  g.save(); g.translate(X(v.x), Y(v.y)); g.rotate(v.h);
  g.fillStyle = th.car; roundRect(g, -0.019 * S, -0.0105 * S, 0.038 * S, 0.021 * S, 0.006 * S); g.fill();
  g.restore();
}

// Each game's score (a dot) and the average of the last 20 (a line); the hovered game marked.
// played: games the brain had played before these scores began (a loaded brain's).
function drawScores(canvas, id, scores, hover, th, played = 0) {
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (!W || !H) return;
  const g = prep(canvas, W, H), n = scores.length;
  g.font = `10px ${FONT}`; g.textBaseline = 'middle';
  if (!n) { g.fillStyle = th.text3; g.textAlign = 'center'; g.fillText(played ? 'Its games from now on show here' : 'Each game it plays shows here', W / 2, H / 2); return; }
  const vals = scores.map((s) => scoreValue(id, s)), avg = vals.map((_, i) => mean(vals.slice(Math.max(0, i - AVERAGE_OF + 1), i + 1)));
  let hi = Math.max(...vals, id === 'racer' ? 0.5 : 1);
  const step0 = hi / 3, mag = 10 ** Math.floor(Math.log10(step0)), step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0) || step0;
  hi = Math.ceil(hi / step) * step;
  const L = 30, R = 6, T = 6, B = 6;
  const X = (i) => L + (n === 1 ? (W - L - R) / 2 : (i / (n - 1)) * (W - L - R)), Y = (v) => T + (1 - v / hi) * (H - T - B);
  g.textAlign = 'right';
  for (let v = 0; v <= hi + 1e-9; v += step) {
    g.strokeStyle = th.grid; g.lineWidth = 1; g.beginPath(); g.moveTo(L, Math.round(Y(v)) + 0.5); g.lineTo(W - R, Math.round(Y(v)) + 0.5); g.stroke();
    g.fillStyle = th.text3; g.fillText(String(+v.toFixed(2)), L - 6, Y(v));
  }
  const r = n > 150 ? 1.6 : 2.2;
  g.fillStyle = rgba(th.accent, 0.38);
  for (let i = 0; i < n; i++) { g.beginPath(); g.arc(X(i), Y(vals[i]), r, 0, Math.PI * 2); g.fill(); }
  g.strokeStyle = rgba(th.accent, 1); g.lineWidth = 2; g.lineJoin = 'round'; g.beginPath();
  avg.forEach((v, i) => (i ? g.lineTo(X(i), Y(v)) : g.moveTo(X(i), Y(v))));
  g.stroke();
  if (hover != null && hover >= 0 && hover < n) {
    g.strokeStyle = th.text3; g.lineWidth = 1; g.beginPath(); g.moveTo(Math.round(X(hover)) + 0.5, T); g.lineTo(Math.round(X(hover)) + 0.5, H - B); g.stroke();
    g.fillStyle = rgba(th.accent, 1); g.strokeStyle = th.light ? '#fff' : 'rgba(20,20,24,0.95)'; g.lineWidth = 2;
    g.beginPath(); g.arc(X(hover), Y(vals[hover]), 4, 0, Math.PI * 2); g.fill(); g.stroke();
  }
}

// ── UI ───────────────────────────────────────────────────────────────────────────────────────
const Icon = ({ name }) => <span className="ms" aria-hidden="true">{name}</span>;
const Section = ({ title, right, children, role }) => (
  <section className="aa-section" data-role={role}>
    <header><span>{title}</span>{right}</header>
    {children}
  </section>
);

const Missing = ({ onRetry }) => (
  <div className="aa-missing" data-role="missing">
    <span className="aa-missing-icon"><Icon name="device_hub" /></span>
    <h2>Agent Arcade needs Neural Network Builder</h2>
    <p>Each agent's brain is a neural network that Neural Network Builder makes and trains. Install it, and the arcade starts by itself.</p>
    <div className="aa-row">
      <button className="aa-btn primary" data-action="install-builder" onClick={() => platform.host.openWindow('ui.pkg-manager', 'nn-builder')}><Icon name="download" /> Get Neural Network Builder</button>
      <button className="aa-btn" data-action="retry" onClick={onRetry}>Try again</button>
    </div>
  </div>
);

const ScoreChart = ({ slot }) => {
  const ref = useRef(null), [hover, setHover] = useState(null);
  const n = slot.scores.length, id = slot.id;
  useEffect(() => { if (ref.current) drawScores(ref.current, id, slot.scores, hover, palette(ref.current.ownerDocument), slot.agent ? slot.agent.stats.episodes : 0); });
  const onMove = (e) => {
    const r = e.currentTarget.getBoundingClientRect(), L = 30, R = 6;
    if (!n) return;
    setHover(clamp(Math.round(((e.clientX - r.left - L) / Math.max(1, r.width - L - R)) * (n - 1)), 0, n - 1));
  };
  const vals = slot.scores.map((s) => scoreValue(id, s));
  const h = hover != null && hover < n ? hover : null;
  const avgAt = (i) => mean(vals.slice(Math.max(0, i - AVERAGE_OF + 1), i + 1));
  return (
    <>
      <canvas ref={ref} className="aa-chart" data-role="score-chart" onMouseMove={onMove} onMouseLeave={() => setHover(null)}
        aria-label={n ? `Scores of the last ${n} games; average of the last ${Math.min(n, AVERAGE_OF)}: ${fmtScore(id, avgAt(n - 1))} ${UNITS[id][1]}` : 'No games yet'} role="img" />
      <p className="aa-caption">
        {h != null
          ? <>Game {num(h + 1 + Math.max(0, (slot.agent.stats.episodes || n) - n))}: <b>{fmtScore(id, vals[h])} {unitOf(id, vals[h])}</b> · average {fmtScore(id, avgAt(h))}</>
          : <><span className="aa-key dot" /> each game <span className="aa-key line" /> average of {AVERAGE_OF}</>}
      </p>
    </>
  );
};

const App = ({ win, props, register }) => {
  const doc = win.document;
  const rootRef = useRef(null), stageRef = useRef(null), canvasRef = useRef(null);
  const [nn, setNN] = useState(() => getNN());
  const nnRef = useRef(nn); nnRef.current = nn;
  const slotsRef = useRef(new Map()), slotRef = useRef(null);
  const [saved] = useState(() => { try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) || {}; } catch (_) { return {}; } });
  const [gameId, setGameId] = useState(() => (games().GAMES.some((g) => g.id === saved.game) ? saved.game : 'paddle'));
  const gameRef = useRef(gameId); gameRef.current = gameId;
  const [mode, setMode] = useState('train');
  const modeRef = useRef(mode); modeRef.current = mode;
  const [running, setRunning] = useState(false);
  const runningRef = useRef(running); runningRef.current = running;
  const [speed, setSpeed] = useState(() => clamp(Math.round(Number(saved.speed)), 0, WATCH_SPEEDS.length - 1) || 1);
  const speedRef = useRef(speed); speedRef.current = speed;
  const [, setTick] = useState(0);
  const [toast, setToast] = useState(null);
  const [busy, setBusy] = useState('');
  const [confirmReset, setConfirmReset] = useState(false);
  const dirty = useRef(true), rate = useRef({ n: 0, t: 0, perSec: 0 }), lastSave = useRef(performance.now());

  const flash = (text, kind = 'info') => setToast({ text, kind, at: Date.now() });
  useEffect(() => { if (!toast) return undefined; const t = setTimeout(() => setToast(null), toast.kind === 'error' ? 6000 : 3200); return () => clearTimeout(t); }, [toast]);
  const slot = slotRef.current && slotRef.current.id === gameId ? slotRef.current : null;
  const sample = useMemo(() => games().createGame(gameId, rngFrom(1)), [gameId]);

  // Neural Network Builder installed while the window is open: start then.
  useEffect(() => {
    if (nn) return undefined;
    const sub = platform.host.commands$ && platform.host.commands$.subscribe(() => { const x = getNN(); if (x) setNN(x); });
    return () => sub && sub.unsubscribe && sub.unsubscribe();
  }, [nn]);

  // The selected game's slot, made the first time it's picked.
  useEffect(() => {
    if (!nn) return undefined;
    let cancelled = false;
    const have = slotsRef.current.get(gameId);
    if (have) { slotRef.current = have; have.agent.training = modeRef.current === 'train'; dirty.current = true; setTick((t) => t + 1); return undefined; }
    setBusy('Getting the agent ready…');
    makeSlot(nn, gameId, saved.scores && saved.scores[gameId]).then((s) => {
      if (cancelled) { s.agent.dispose(); return; }
      slotsRef.current.set(gameId, s);
      slotRef.current = s;
      s.agent.training = modeRef.current === 'train';
      if (s.note) flash(s.note, 'error');
      setBusy(''); dirty.current = true; setTick((t) => t + 1);
    }, (e) => { if (!cancelled) { setBusy(''); flash(`The agent couldn't start: ${errMsg(e)}`, 'error'); } });
    return () => { cancelled = true; };
  }, [nn, gameId]);

  useEffect(() => { const s = slotRef.current; if (s) s.agent.training = mode === 'train'; dirty.current = true; }, [mode]);

  // Edits in Neural Network Builder show at once, also while the game is paused (the status says
  // when an edit left the network unable to predict).
  const agent = slot ? slot.agent : null;
  useEffect(() => (agent ? agent.on('change', () => setTick((v) => v + 1)) : undefined), [agent]);

  const saveAll = () => {
    try {
      mkdirp(DATA_DIR);
      for (const s of slotsRef.current.values()) {
        if (!s.touched || s.agent.disposed) continue;
        s.agent.save(brainPath(s.id)).catch((e) => console.warn(`agent-arcade: couldn't save the ${s.id} brain`, e));
      }
      const scores = { ...(saved.scores || {}) };
      for (const s of slotsRef.current.values()) scores[s.id] = s.scores.slice(-MAX_SCORES);
      fs.writeFileSync(STATE_PATH, JSON.stringify({ v: 1, game: gameRef.current, speed: speedRef.current, scores }));
      lastSave.current = performance.now();
    } catch (e) { console.warn('agent-arcade: could not save', e); }
  };

  // The game loop: train or watch, then draw.
  useEffect(() => {
    let raf = 0, acc = 0, last = performance.now();
    const frame = (now) => {
      const s = slotRef.current && slotRef.current.id === gameRef.current ? slotRef.current : null;
      if (s && runningRef.current && !s.agent.disposed) {
        try {
          if (modeRef.current === 'train') {
            const t0 = performance.now();
            let n = 0;
            do { trainMove(s); n++; } while (performance.now() - t0 < TRAIN_BUDGET);
            const r = rate.current;
            r.n += n;
            if (now - r.t > 1000) { r.perSec = r.t ? (r.n * 1000) / (now - r.t) : 0; r.n = 0; r.t = now; }
          } else {
            acc += Math.min(0.25, (now - last) / 1000) * WATCH_RATE[s.id] * WATCH_SPEEDS[speedRef.current].f;
            while (acc >= 1) { watchMove(s); acc -= 1; }
          }
        } catch (e) { setRunning(false); flash(`The game stopped: ${errMsg(e)}`, 'error'); }
        dirty.current = true;
      }
      last = now;
      if (s && dirty.current && canvasRef.current) {
        dirty.current = false;
        drawGame(canvasRef.current, s.id, modeRef.current === 'watch' ? s.watch : s.train, palette(doc));
      }
      raf = win.requestAnimationFrame(frame);
    };
    raf = win.requestAnimationFrame(frame);
    return () => win.cancelAnimationFrame(raf);
  }, []);

  // The numbers beside the game, four times a second while it plays; autosave while training.
  useEffect(() => {
    const t = setInterval(() => {
      if (!runningRef.current) return;
      setTick((v) => v + 1);
      if (modeRef.current === 'train' && performance.now() - lastSave.current > AUTOSAVE_MS) saveAll();
    }, 250);
    return () => clearInterval(t);
  }, []);
  useEffect(() => { if (!running) rate.current = { n: 0, t: 0, perSec: 0 }; }, [running]);

  // Redraw on resize and on a light / dark switch.
  useEffect(() => {
    const ro = new win.ResizeObserver(() => { dirty.current = true; setTick((v) => v + 1); });
    if (stageRef.current) ro.observe(stageRef.current);
    const sub = platform.host.appearance$ && platform.host.appearance$.subscribe(() => { dirty.current = true; setTick((v) => v + 1); });
    return () => { ro.disconnect(); if (sub && sub.unsubscribe) sub.unsubscribe(); };
  }, [nn]);

  const togglePlay = () => { if (slotRef.current) setRunning((r) => !r); };
  const pickMode = (m) => { setMode(m); if (slotRef.current) setRunning(true); };
  const pickGame = (id) => { if (id !== gameRef.current) { setGameId(id); dirty.current = true; } };
  const showNetwork = () => { const s = slotRef.current; if (!s) return; try { s.agent.show(); } catch (e) { flash(errMsg(e), 'error'); } };
  const reset = () => {
    const s = slotRef.current;
    if (!s) return;
    if (!confirmReset) { setConfirmReset(true); setTimeout(() => setConfirmReset(false), 3500); return; }
    setConfirmReset(false);
    s.agent.reset(); s.scores = []; s.watchScores = []; s.train.reset(); s.watch.reset(); s.touched = true;
    dirty.current = true; setTick((v) => v + 1);
    flash('A new brain: it knows nothing again');
  };
  const saveBrain = async () => {
    const s = slotRef.current;
    if (!s) return;
    const p = await platform.host.showFileDialog({ mode: 'save', title: 'Save the Brain', start: HOME, name: `${s.id}-agent.nn.json`, extensions: ['.json'], typeLabel: 'Networks (.nn.json)', anchor: rootRef.current });
    if (!p) return;
    try { const at = await s.agent.save(p); flash(`Saved ${baseName(at)}: Neural Network Builder opens it too`); } catch (e) { flash(`Couldn't save: ${errMsg(e)}`, 'error'); }
  };
  const loadBrain = async () => {
    const s = slotRef.current;
    if (!s || !nn) return;
    const p = await platform.host.showFileDialog({ title: 'Load a Brain', start: HOME, extensions: ['.json'], typeLabel: 'Networks (.nn.json)', anchor: rootRef.current });
    if (!p) return;
    try {
      const b = checkBrain(await nn.load(p), s.id);
      s.agent.dispose();
      s.agent = b; s.scores = []; s.watchScores = []; s.train.reset(); s.watch.reset(); s.touched = true;
      b.training = modeRef.current === 'train';
      dirty.current = true; setTick((v) => v + 1);
      const st = b.stats;
      flash(`Loaded ${baseName(p)}${st.steps ? `: it has played ${num(st.steps)} moves` : ''}`);
    } catch (e) { flash(`Couldn't load ${baseName(p)}: ${errMsg(e)}`, 'error'); }
  };

  // Keys: Space plays and pauses.
  useEffect(() => {
    const onKey = (e) => {
      const t = e.target, tag = t && t.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === ' ' && tag !== 'BUTTON') { e.preventDefault(); togglePlay(); }
    };
    doc.addEventListener('keydown', onKey);
    return () => doc.removeEventListener('keydown', onKey);
  });

  // Hot exit and test hooks.
  useEffect(() => {
    const unregister = register({ save: saveAll });
    win.__arcade = {
      nn: () => nnRef.current, slot: () => slotRef.current, game: () => gameRef.current, mode: () => modeRef.current, running: () => runningRef.current,
      train: (n) => { const s = slotRef.current; for (let i = 0; i < n; i++) trainMove(s); dirty.current = true; setTick((v) => v + 1); return s.agent.stats; },
      greedy: (episodes) => greedyScore(slotRef.current, episodes), select: pickGame, setMode, setRunning, save: saveAll,
    };
    return () => {
      unregister();
      saveAll();
      for (const s of slotsRef.current.values()) s.agent.dispose();
      slotsRef.current.clear();
    };
  }, []);

  if (!nn) return <div className="aa-app" ref={rootRef}><Missing onRetry={() => setNN(getNN())} /></div>;

  const G = games(), info = G.GAMES.find((x) => x.id === gameId), shape = slot ? slot.train : sample;
  const ag = slot ? slot.agent : null, st = ag ? ag.stats : null, settings = G.AGENT_SETTINGS[gameId];
  const vals = slot ? slot.scores.map((s) => scoreValue(gameId, s)) : [];
  const learning = st && st.memory >= Math.max(settings.batch, settings.warmup);
  const game = slot ? (mode === 'watch' ? slot.watch : slot.train) : null;
  const size = ag ? ag.size : null;
  // A network that can't predict (an edit in the builder disconnected its output, say) moves at
  // random and doesn't learn until it's fixed there. Reset keeps the network, so it can't help.
  const problem = ag && !ag.disposed ? ag.model.problem : '';
  const status = !slot ? (busy || 'Getting the agent ready…')
    : problem ? <><b>Playing at random, not learning.</b> {sentence(problem)} Fix it in Neural Network Builder (Show network).</>
    : st.diverged ? 'Training diverged: open the network to lower its learning rate, or Reset'
      : mode === 'watch' ? `${running ? 'Watching' : 'Paused'}: its best moves, without learning`
        : !running ? (st.steps ? 'Paused' : 'Ready: it knows nothing yet')
          : !learning ? `Gathering experience: ${num(st.memory)} of ${num(settings.warmup)} moves`
            : `Learning · exploring ${pct(st.epsilon)}`;
  const gameNo = slot ? (mode === 'watch' ? slot.watchScores.length + 1 : st.episodes + 1) : 0;

  return (
    <div className="aa-app" ref={rootRef}>
      <div className="aa-toolbar">
        <div className="aa-seg" role="tablist" aria-label="Game">
          {G.GAMES.map((x) => (
            <button key={x.id} role="tab" aria-selected={gameId === x.id} className={gameId === x.id ? 'on' : ''} data-game={x.id} title={x.summary} onClick={() => pickGame(x.id)}>
              <Icon name={x.icon} />{x.name}
            </button>
          ))}
        </div>
        <button className="aa-play" data-action={running ? 'pause' : 'play'} title={running ? 'Pause (Space)' : `${mode === 'watch' ? 'Watch' : 'Train'} (Space)`} disabled={!slot} onClick={togglePlay}><Icon name={running ? 'pause' : 'play_arrow'} /></button>
        <div className="aa-seg" role="tablist" aria-label="Mode">
          <button role="tab" aria-selected={mode === 'train'} className={mode === 'train' ? 'on' : ''} data-mode="train" title="Play fast, explore and learn" onClick={() => pickMode('train')}><Icon name="model_training" />Train</button>
          <button role="tab" aria-selected={mode === 'watch'} className={mode === 'watch' ? 'on' : ''} data-mode="watch" title="Its best moves at the game's speed, without learning" onClick={() => pickMode('watch')}><Icon name="visibility" />Watch</button>
        </div>
        {mode === 'watch' && (
          <div className="aa-seg small" role="tablist" aria-label="Speed">
            {WATCH_SPEEDS.map((s, i) => <button key={s.label} role="tab" aria-selected={speed === i} className={speed === i ? 'on' : ''} data-speed={i} onClick={() => setSpeed(i)}>{s.label}</button>)}
          </div>
        )}
        <div className="aa-spacer" />
        <button className="aa-btn" data-action="show-network" disabled={!slot} title="Open this brain in Neural Network Builder while it plays" onClick={showNetwork}><Icon name="device_hub" /> Show network</button>
      </div>

      <div className="aa-body">
        <div className="aa-stage" ref={stageRef}>
          <canvas ref={canvasRef} data-role="game" role="img" aria-label={`${info.name}${game ? `, ${fmtScore(gameId, scoreValue(gameId, game.score))} ${UNITS[gameId][1]}` : ''}`} />
          <div className={`aa-status${problem ? ' error wrap' : st && st.diverged ? ' error' : ''}`} data-role="status" role={problem ? 'alert' : undefined}>{status}</div>
          {slot && <div className="aa-score" data-role="game-score">Game {num(gameNo)} · <b>{fmtScore(gameId, scoreValue(gameId, game.score))}</b> {unitOf(gameId, scoreValue(gameId, game.score))}</div>}
          {slot && !running && !st.steps && mode === 'train' && (
            <div className="aa-intro" data-role="intro">
              <p><b>This agent knows nothing yet.</b> Press Train: it tries moves at random, learns from what they earn, and explores less as it gets better. {info.name} takes a minute or two.</p>
              <button className="aa-btn primary" data-action="start" onClick={() => setRunning(true)}><Icon name="play_arrow" /> Train</button>
            </div>
          )}
        </div>

        <aside className="aa-side">
          <Section title="Agent" role="agent">
            {st && (
              <div className="aa-grid">
                <span>Exploring</span><b className="mono" data-role="epsilon">{pct(st.epsilon)}</b>
                <span>Moves played</span><b className="mono" data-role="moves">{num(st.steps)}</b>
                <span>Games</span><b className="mono" data-role="episodes">{num(st.episodes)}</b>
                <span>Remembered moves</span><b className="mono">{num(st.memory)}</b>
                {running && mode === 'train' && <><span>Speed</span><b className="mono">{rate.current.perSec ? `${num(Math.round(rate.current.perSec))} moves/s` : '…'}</b></>}
              </div>
            )}
          </Section>
          <Section title="Score" role="score" right={<span className="aa-unit">{UNITS[gameId][1]} per game</span>}>
            {slot && <ScoreChart slot={slot} />}
            <div className="aa-grid">
              <span>Best</span><b className="mono" data-role="best">{vals.length ? fmtScore(gameId, Math.max(...vals)) : '—'}</b>
              <span>Last {AVERAGE_OF} games</span><b className="mono" data-role="average">{fmtScore(gameId, mean(vals.slice(-AVERAGE_OF)))}</b>
              {slot && slot.watchScores.length > 0 && <><span>Watched, average</span><b className="mono" data-role="watch-average">{fmtScore(gameId, mean(slot.watchScores.slice(-AVERAGE_OF).map((s) => scoreValue(gameId, s))))}</b></>}
            </div>
          </Section>
          <Section title="Brain" role="brain">
            {size && <p className="aa-text" data-role="brain-size">{shape.inputs.length} inputs → {num(size.neurons)} neurons → {shape.actions.length} actions · {num(size.parameters)} numbers it learns</p>}
            <button className="aa-btn wide" data-action="show-network-side" disabled={!slot} onClick={showNetwork}><Icon name="device_hub" /> Show network</button>
            <div className="aa-row">
              <button className="aa-btn" data-action="save-brain" disabled={!slot} onClick={saveBrain}><Icon name="save" /> Save…</button>
              <button className="aa-btn" data-action="load-brain" disabled={!slot} onClick={loadBrain}><Icon name="folder_open" /> Load…</button>
              <button className={`aa-btn${confirmReset ? ' danger' : ''}`} data-action="reset" disabled={!slot} title="A new brain that knows nothing" onClick={reset}><Icon name="restart_alt" /> {confirmReset ? 'Sure?' : 'Reset'}</button>
            </div>
            <p className="aa-muted">Show network opens it in Neural Network Builder while it plays: add a neuron or change an activation there, and it goes on learning with the change.</p>
          </Section>
          <Section title={info.name} role="game-info">
            <p className="aa-text">{info.summary}</p>
            <div className="aa-label">It sees</div>
            <div className="aa-tags">{shape.inputs.map((i) => <span key={i.name} className="aa-tag">{i.name}</span>)}</div>
            <div className="aa-label">It can</div>
            <div className="aa-tags">{shape.actions.map((a) => <span key={a} className="aa-tag">{a}</span>)}</div>
          </Section>
        </aside>
      </div>
      {toast && <div key={toast.at} className={`aa-toast ${toast.kind}`} role="status">{toast.text}</div>}
    </div>
  );
};

// ── Styles ───────────────────────────────────────────────────────────────────────────────────
const CSS = `
/* Spatial glass look (the --vs-* tokens of Settings, Files and Neural Network Builder). The window
   paints the frosted material (props.setWindowMaterial('glass')); this page is transparent.
   data-appearance comes from platform.host.appearance$ (light / dark). */
:root {
  --vs-font: ${FONT};
  --vs-text: rgba(255, 255, 255, 0.96);
  --vs-text-2: rgba(255, 255, 255, 0.68);
  --vs-text-3: rgba(255, 255, 255, 0.45);
  --vs-fill: rgba(255, 255, 255, 0.075);
  --vs-fill-2: rgba(255, 255, 255, 0.13);
  --vs-fill-3: rgba(255, 255, 255, 0.21);
  --vs-recessed: rgba(0, 0, 0, 0.22);
  --vs-stroke: rgba(255, 255, 255, 0.13);
  --vs-separator: rgba(255, 255, 255, 0.1);
  --vs-selected-rim: rgba(255, 255, 255, 0.6);
  --vs-scroll: rgba(255, 255, 255, 0.22);
  --vs-dialog-bg: rgba(44, 45, 52, 0.96);
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --accent: #0a84ff;
  --danger: #ff6961;
}
:root[data-appearance="light"] {
  --vs-text: rgba(0, 0, 0, 0.86);
  --vs-text-2: rgba(0, 0, 0, 0.58);
  --vs-text-3: rgba(0, 0, 0, 0.4);
  --vs-fill: rgba(255, 255, 255, 0.55);
  --vs-fill-2: rgba(0, 0, 0, 0.06);
  --vs-fill-3: rgba(255, 255, 255, 0.9);
  --vs-recessed: rgba(0, 0, 0, 0.055);
  --vs-stroke: rgba(0, 0, 0, 0.08);
  --vs-separator: rgba(0, 0, 0, 0.09);
  --vs-selected-rim: rgba(0, 0, 0, 0.22);
  --vs-scroll: rgba(0, 0, 0, 0.22);
  --vs-dialog-bg: rgba(248, 248, 250, 0.97);
  --accent: #007aff;
  --danger: #d70015;
}
html, body { height: 100%; margin: 0; background: transparent; }
*, *::before, *::after { box-sizing: border-box; }
* { scrollbar-width: thin; scrollbar-color: var(--vs-scroll) transparent; }
button { font-family: inherit; font-size: 12px; color: inherit; }
@font-face {
  font-family: 'Material Symbols Outlined'; font-style: normal; font-weight: 100 700;
  src: url(https://fonts.gstatic.com/s/materialsymbolsoutlined/v138/kJEhBvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oFsLjBuVY.woff2) format('woff2');
}
.ms {
  font-family: 'Material Symbols Outlined'; font-weight: normal; font-style: normal;
  font-size: 18px; line-height: 1; letter-spacing: normal; text-transform: none;
  display: inline-block; white-space: nowrap; direction: ltr; -webkit-font-smoothing: antialiased;
  font-variation-settings: 'FILL' 0, 'wght' 400; user-select: none; width: 1em; height: 1em; overflow: hidden; flex-shrink: 0;
}
.mono { font-family: var(--mono); font-variant-numeric: tabular-nums; }
.aa-app { position: relative; display: flex; flex-direction: column; height: 100%; overflow: hidden; font-family: var(--vs-font); font-size: 12px; color: var(--vs-text); -webkit-font-smoothing: antialiased; user-select: none; }
.aa-spacer { flex: 1; min-width: 4px; }

/* Toolbar */
.aa-toolbar { display: flex; align-items: center; gap: 10px; padding: 9px 12px; border-bottom: 1px solid var(--vs-separator); flex-shrink: 0; min-width: 0; overflow: hidden; }
.aa-seg { display: inline-flex; gap: 2px; padding: 3px; border-radius: 999px; background: var(--vs-recessed); flex-shrink: 0; }
.aa-seg button { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 13px 0 10px; border: 0; border-radius: 999px; background: transparent; color: var(--vs-text-2); font-weight: 550; cursor: pointer; transition: background 0.15s, color 0.15s; white-space: nowrap; }
.aa-seg button .ms { font-size: 16px; }
.aa-seg button:hover { color: var(--vs-text); }
.aa-seg button.on { background: var(--vs-fill-3); color: var(--vs-text); box-shadow: 0 1px 3px rgba(0, 0, 0, 0.16), inset 0 0 0 1px var(--vs-stroke); }
.aa-seg.small button { height: 24px; padding: 0 11px; font-size: 11.5px; }
.aa-seg button:focus-visible, .aa-btn:focus-visible, .aa-play:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.aa-play { display: grid; place-items: center; width: 38px; height: 38px; flex-shrink: 0; border: 0; border-radius: 999px; background: var(--accent); color: #fff; cursor: pointer; box-shadow: 0 2px 10px rgba(10, 132, 255, 0.35); }
.aa-play .ms { font-size: 24px; font-variation-settings: 'FILL' 1, 'wght' 500; }
.aa-play:disabled { opacity: 0.4; cursor: default; }
.aa-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 30px; padding: 0 13px 0 10px; border: 0; border-radius: 999px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); font-weight: 550; cursor: pointer; white-space: nowrap; transition: background 0.15s; flex-shrink: 0; }
.aa-btn .ms { font-size: 17px; }
.aa-btn:hover:not(:disabled) { background: var(--vs-fill-2); }
.aa-btn:disabled { opacity: 0.4; cursor: default; }
.aa-btn.primary { background: var(--accent); color: #fff; box-shadow: none; }
.aa-btn.primary:hover:not(:disabled) { background: var(--accent); filter: brightness(1.08); }
.aa-btn.danger { color: var(--danger); box-shadow: inset 0 0 0 1px var(--danger); }
.aa-btn.wide { width: 100%; }

/* Game */
.aa-body { flex: 1; display: flex; min-height: 0; }
.aa-stage { position: relative; flex: 1; min-width: 0; overflow: hidden; }
.aa-stage canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
.aa-status { position: absolute; top: 12px; left: 50%; transform: translateX(-50%); max-width: calc(100% - 24px); padding: 5px 13px; border-radius: 999px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); color: var(--vs-text-2); font-size: 11.5px; font-weight: 550; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.aa-status.error { color: var(--danger); box-shadow: inset 0 0 0 1px var(--danger); }
.aa-status.wrap { width: max-content; max-width: min(calc(100% - 24px), 480px); white-space: normal; text-align: center; line-height: 1.4; font-weight: 450; border-radius: 14px; padding: 7px 14px; background: var(--vs-dialog-bg); }
.aa-status.wrap b { font-weight: 700; }
.aa-score { position: absolute; bottom: 10px; left: 50%; transform: translateX(-50%); color: var(--vs-text-2); font-size: 12px; white-space: nowrap; }
.aa-score b { color: var(--vs-text); font-family: var(--mono); font-size: 14px; }
.aa-intro { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); width: min(340px, calc(100% - 40px)); padding: 16px 18px; border-radius: 18px; background: var(--vs-dialog-bg); box-shadow: 0 0 0 1px var(--vs-stroke), 0 10px 30px rgba(0, 0, 0, 0.28); text-align: center; }
.aa-intro p { margin: 0 0 12px; line-height: 1.5; color: var(--vs-text-2); }
.aa-intro b { color: var(--vs-text); }

/* Side */
.aa-side { width: 292px; flex-shrink: 0; border-left: 1px solid var(--vs-separator); overflow-y: auto; }
.aa-section { padding: 12px 14px 14px; border-bottom: 1px solid var(--vs-separator); }
.aa-section > header { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-bottom: 8px; font-size: 11px; font-weight: 650; color: var(--vs-text-2); text-transform: uppercase; letter-spacing: 0.05em; }
.aa-unit { font-size: 10.5px; font-weight: 500; text-transform: none; letter-spacing: 0; color: var(--vs-text-3); }
.aa-grid { display: grid; grid-template-columns: 1fr auto; gap: 5px 10px; font-size: 12px; color: var(--vs-text-2); }
.aa-grid b { color: var(--vs-text); font-weight: 600; text-align: right; }
.aa-chart { display: block; width: 100%; height: 118px; border-radius: 10px; background: var(--vs-recessed); cursor: crosshair; }
.aa-caption { margin: 6px 0 10px; min-height: 15px; font-size: 11px; color: var(--vs-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.aa-caption b { color: var(--vs-text); font-weight: 600; }
.aa-key { display: inline-block; vertical-align: middle; margin: 0 4px 1px 0; background: var(--accent); }
.aa-key.dot { width: 6px; height: 6px; border-radius: 50%; opacity: 0.45; }
.aa-key.line { width: 14px; height: 2px; border-radius: 1px; margin-left: 8px; }
.aa-text { margin: 0 0 10px; line-height: 1.45; color: var(--vs-text-2); }
.aa-muted { margin: 10px 0 0; font-size: 11px; line-height: 1.45; color: var(--vs-text-3); }
.aa-row { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
.aa-row .aa-btn { flex: 1; padding: 0 8px; }
.aa-label { margin: 10px 0 5px; font-size: 10px; font-weight: 650; color: var(--vs-text-3); text-transform: uppercase; letter-spacing: 0.05em; }
.aa-tags { display: flex; flex-wrap: wrap; gap: 4px; }
.aa-tag { padding: 2px 8px; border-radius: 999px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); font-size: 11px; white-space: nowrap; }

/* Without Neural Network Builder */
.aa-missing { margin: auto; max-width: 420px; padding: 30px; text-align: center; }
.aa-missing-icon { display: inline-grid; place-items: center; width: 64px; height: 64px; border-radius: 20px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.aa-missing-icon .ms { font-size: 34px; color: var(--accent); }
.aa-missing h2 { margin: 14px 0 6px; font-size: 16px; font-weight: 650; }
.aa-missing p { margin: 0 0 16px; line-height: 1.5; color: var(--vs-text-2); }
.aa-missing .aa-row { justify-content: center; }
.aa-missing .aa-row .aa-btn { flex: 0 0 auto; padding: 0 14px 0 11px; }
.aa-app:has(.aa-missing) { justify-content: center; }

.aa-toast { position: absolute; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 20; max-width: min(520px, calc(100% - 40px)); padding: 9px 16px; border-radius: 18px; background: var(--vs-dialog-bg); box-shadow: 0 0 0 1px var(--vs-stroke), 0 8px 26px rgba(0, 0, 0, 0.3); font-size: 12px; text-align: center; animation: aa-pop 0.15s ease-out; }
.aa-toast.error { box-shadow: 0 0 0 1px var(--danger), 0 8px 26px rgba(0, 0, 0, 0.3); }
@keyframes aa-pop { from { opacity: 0; transform: translate(-50%, 6px); } }
@media (max-width: 760px) { .aa-side { width: 240px; } .aa-seg button { padding: 0 10px 0 8px; } }
`;

// ── Window ───────────────────────────────────────────────────────────────────────────────────
// One window: opening the arcade again brings it to the front.
const liveWindows = new Set();

const run = (body, props) => {
  if (!body) {
    platform.host.openWindow('ui.agent-arcade');
    return;
  }
  const doc = body.ownerDocument;
  const win = doc.defaultView;
  props.setTitle?.(APP_NAME);
  if (typeof props.setWindowMaterial === 'function') props.setWindowMaterial('glass');
  const sheet = new win.CSSStyleSheet();
  sheet.replaceSync(CSS);
  doc.adoptedStyleSheets = [...(doc.adoptedStyleSheets || []), sheet];
  const setMode = (a) => doc.documentElement.setAttribute('data-appearance', a === 'light' ? 'light' : 'dark');
  setMode(platform.host.getAppearance ? platform.host.getAppearance() : 'dark');
  const appearanceSub = platform.host.appearance$?.subscribe(setMode);
  body.style.cssText = 'margin:0;height:100%;overflow:hidden;';
  const container = doc.createElement('div');
  container.style.cssText = 'height:100%;';
  body.appendChild(container);
  let handle = null;
  const register = (h) => {
    handle = { ...h, pid: props.pid, attached: () => !!(win.frameElement && win.frameElement.isConnected) };
    liveWindows.add(handle);
    return () => liveWindows.delete(handle);
  };
  const root = createRoot(container);
  root.render(<App win={win} props={props} register={register} />);
  props.setWindowView(true);
  try {
    const r = props.getBoundingClientRect();
    const vw = platform.window.innerWidth, vh = platform.window.innerHeight;
    const width = Math.min(1080, vw - 16), height = Math.min(720, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - width - 8)), top: Math.max(8, Math.min(r.top, vh - height - 8)), width, height });
  } catch (_) { /* keep the default size */ }
  props.onDestroy(() => {
    appearanceSub?.unsubscribe();
    setTimeout(() => root.unmount(), 0);
  });
};

platform.host.registerCommand('ui.agent-arcade', run, {
  callable: true,
  icon: 'sports_esports',
  title: APP_NAME,
  description: 'Watch an AI learn to play: Paddle, Worm and Racer, each played by an agent that learns from its rewards.',
  category: 'AI',
  reuseWindow: () => {
    for (const w of [...liveWindows]) { if (!w.attached()) { liveWindows.delete(w); continue; } return w.pid; }
    return undefined;
  },
});
