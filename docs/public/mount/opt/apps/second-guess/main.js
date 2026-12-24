// Second Guess (ui.second-guess): a neon arena shooter against a boss that learns how you move.
//   - game.js is the game (pure and seeded), brain.js the Oracle's learning, pilot.js the pilot's,
//     draw.js the drawing, sound.js the sounds; this file is the window: the loop, the keys, the
//     overlays and the side panel.
//   - The Oracle aims bolts and closes rings of foresight on the place it guesses you'll be. Its
//     guess is a Neural Network Builder network (made through nn.api, documentation/api/nn.md)
//     that watches you 20 times a second and learns, while you play, where you went next. It aims
//     with the network only while the network guesses better than a straight line.
//   - The pilot (You | Pilot in the toolbar) is a second network that flies the ship instead of you
//     and learns to play by playing (deep Q-learning through nn.agent, pilot.js). It flies at 1×,
//     4× or Max (as much play as fits in MAX_BUDGET ms a frame). The Oracle learns the pilot with a
//     brain of its own, so the pilot's hours of play don't overwrite what it knows about you. It
//     trains sixty steps a second of real time whatever the speed, so at speed the pilot gets more
//     practice per lesson the Oracle takes.
//   - Without Neural Network Builder the game still plays, with straight-line guesses, and the side
//     panel offers to install it; the brains start by themselves once it's there. There's no pilot
//     without it.
//   - The networks are kept in ~/.local/share/second-guess/ (PATHS): when the window closes, after
//     each of your runs, when the pilot stops, and every half minute of play, so they remember next
//     time. Show network opens them live in the builder.
// Tests: testing/scripts/test-second-guess.mjs (window.__sg), testing/unit/second-guess.test.ts;
// testing/scripts/debug-second-guess.mjs and debug-second-guess-pilot.mjs play it in Node.
// SECURITY: a loaded network is data (nn.load checks it: core.readGraph / readSchema, capped sizes).
// Nothing here runs code from the vfs: the app's own files are loaded through execString, as the
// pkg-manager loader loads main.js.
const React = platform.getService('React');
const { createRoot } = platform.getService('ReactDOM');
const { useState, useEffect, useRef } = React;
const fs = platform.host.getFS();
const APP_DIR = platform._appDir || '/opt/apps/second-guess';
const APP_NAME = 'Second Guess';

const HOME = '/home/user1';
const DATA_DIR = `${HOME}/.local/share/second-guess`;
const STATE_PATH = `${DATA_DIR}/state.json`;
// Where each network is kept: the Oracle's brain for you, its brain for the pilot, and the pilot.
const PATHS = { you: `${DATA_DIR}/oracle.nn.json`, pilot: `${DATA_DIR}/oracle-pilot.nn.json`, agent: `${DATA_DIR}/pilot.nn.json` };
const PILOT_ORACLE = 'The Oracle, reading the pilot';
const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, "Segoe UI", Helvetica, Arial, sans-serif';
const AUTOSAVE_MS = 30000;
const STATE_EVERY = 4000;   // ms between state.json writes while the pilot flies at Max
const MAX_RUNS = 200;
const END_DELAY = 1300;     // ms between the last hit and the result card
const TRAIN_EVERY = 1 / 60; // seconds (of real time) per training step of the Oracle
const SPEEDS = [1, 4, 'max'];
const MAX_BUDGET = 10;      // ms of the pilot's play per frame at Max
const NEXT_RUN = { 1: 1700, 4: 450 }; // ms between the pilot's runs (none at Max)

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round = (v, k) => Math.round(v * k) / k;
const errMsg = (e) => (e && e.message) || String(e);
const num = (v) => (Number.isFinite(v) ? Number(v).toLocaleString() : '—');
const pct = (v) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : '—');
const mkdirp = (dir) => { let cur = ''; for (const part of dir.split('/').filter(Boolean)) { cur += `/${part}`; if (!fs.existsSync(cur)) fs.mkdirSync(cur); } };
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const duration = (s) => (s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`);
const speedLabel = (v) => (v === 'max' ? 'Max' : `${v}×`);

const mods = {};
const load = (name) => mods[name] || (mods[name] = platform.host.execString(fs.readFileSync(`${APP_DIR}/${name}.js`, 'utf8'), `/(sw)${APP_DIR}/${name}.js`, platform));
const G = () => load('game');
const B = () => load('brain');
const P = () => load('pilot');

// Neural Network Builder's interface, or null while it isn't installed.
const getNN = () => {
  if (!platform.host.getCommand('nn.api')) return null;
  try {
    const nn = platform.host.callCommand('nn.api', { app: APP_NAME });
    return nn && nn.version >= 1 && typeof nn.create === 'function' ? nn : null;
  } catch (e) { console.error('second-guess: nn.api failed', e); return null; }
};

const readState = () => {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) || {}; } catch (_) { s = {}; }
  const list = (v) => (Array.isArray(v) ? v.filter((r) => r && typeof r === 'object').slice(-MAX_RUNS) : []);
  const count = (v) => (Number(v) > 0 ? Number(v) : 0);
  return {
    runs: list(s.runs), best: count(s.best), watched: count(s.watched),
    guess: s.guess !== false, sound: s.sound !== false, panel: s.panel !== false,
    flyer: s.flyer === 'pilot' ? 'pilot' : 'you', speed: SPEEDS.includes(s.speed) ? s.speed : 1,
    // The pilot's runs (the last MAX_RUNS), all of them counted, how long it flew since it started
    // over, and how long the Oracle has watched it since it forgot it.
    pilotRuns: list(s.pilotRuns), pilotCount: count(s.pilotCount), pilotWins: count(s.pilotWins), pilotFlown: count(s.pilotFlown), pilotWatched: count(s.pilotWatched),
  };
};

// ── Drawing the side panel's charts ──────────────────────────────────────────────────────────
const chartCanvas = (canvas) => {
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (!W || !H) return null;
  const dpr = Math.min(2, canvas.ownerDocument.defaultView.devicePixelRatio || 1);
  if (canvas.width !== Math.round(W * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  g.font = `10px ${FONT}`; g.textBaseline = 'middle';
  return { g, W, H };
};
// A chart's frame for n runs: the 0 / 50 / 100% lines, and its x and y.
const chartFrame = (g, W, H, n, light) => {
  const text3 = light ? 'rgba(0,0,0,0.38)' : 'rgba(255,255,255,0.4)', grid = light ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.08)';
  const L = 38, R = 8, T = 9, B2 = 9, X = (i) => L + (n === 1 ? (W - L - R) / 2 : (i / (n - 1)) * (W - L - R)), Y = (v) => T + (1 - v) * (H - T - B2);
  g.textAlign = 'right';
  for (const v of [0, 0.5, 1]) { g.strokeStyle = grid; g.lineWidth = 1; g.beginPath(); g.moveTo(L, Math.round(Y(v)) + 0.5); g.lineTo(W - R, Math.round(Y(v)) + 0.5); g.stroke(); g.fillStyle = text3; g.fillText(`${v * 100}%`, L - 5, Y(v)); }
  return { X, Y };
};
const chartEmpty = (g, W, H, light, text) => { g.fillStyle = light ? 'rgba(0,0,0,0.38)' : 'rgba(255,255,255,0.4)'; g.textAlign = 'center'; g.fillText(text, W / 2, H / 2); };

// How often each guess read the player, run by run: the network (pink) and the straight line (amber).
function drawReads(canvas, runs, light) {
  const c = chartCanvas(canvas);
  if (!c) return;
  const { g, W, H } = c, rs = runs.slice(-40), n = rs.length;
  if (!n) { chartEmpty(g, W, H, light, 'Each run shows here'); return; }
  const { X, Y } = chartFrame(g, W, H, n, light);
  const series = [['readLine', light ? '#c98a00' : '#ffc14d'], ['read', light ? '#d6339c' : '#ff5ad1']];
  for (const [key, color] of series) {
    g.strokeStyle = color; g.fillStyle = color; g.lineWidth = 2; g.lineJoin = 'round';
    g.beginPath(); let on = false;
    rs.forEach((r, i) => { const v = r[key]; if (!Number.isFinite(v)) { on = false; return; } if (on) g.lineTo(X(i), Y(v)); else { g.moveTo(X(i), Y(v)); on = true; } });
    g.stroke();
    rs.forEach((r, i) => { const v = r[key]; if (Number.isFinite(v)) { g.beginPath(); g.arc(X(i), Y(v), n > 25 ? 1.6 : 2.4, 0, Math.PI * 2); g.fill(); } });
  }
}

// How much of the Oracle's health the pilot took, run by run (a dot each, green for a win), and the
// average of the last ten runs (a line).
const PILOT_AVG = 10;
function drawPilotRuns(canvas, runs, light) {
  const c = chartCanvas(canvas);
  if (!c) return;
  const { g, W, H } = c, rs = runs.slice(-60), n = rs.length;
  if (!n) { chartEmpty(g, W, H, light, 'Its runs show here'); return; }
  const { X, Y } = chartFrame(g, W, H, n, light);
  const took = rs.map((r) => clamp(1 - (Number.isFinite(r.boss) ? r.boss : 1), 0, 1));
  g.strokeStyle = light ? 'rgba(0,0,0,0.55)' : 'rgba(255,255,255,0.7)'; g.lineWidth = 2; g.lineJoin = 'round';
  g.beginPath();
  took.forEach((_, i) => {
    const from = Math.max(0, i - PILOT_AVG + 1);
    let s = 0;
    for (let k = from; k <= i; k++) s += took[k];
    const y = Y(s / (i - from + 1));
    if (i) g.lineTo(X(i), y); else g.moveTo(X(i), y);
  });
  g.stroke();
  const dot = light ? '#0891b2' : '#5ef2ff', won = light ? '#15964a' : '#4dff9a';
  rs.forEach((r, i) => { g.fillStyle = r.won ? won : dot; g.beginPath(); g.arc(X(i), Y(took[i]), r.won ? 3.2 : n > 30 ? 1.8 : 2.4, 0, Math.PI * 2); g.fill(); });
}

// ── UI ───────────────────────────────────────────────────────────────────────────────────────
const Icon = ({ name }) => <span className="ms" aria-hidden="true">{name}</span>;
const Section = ({ title, right, children, role }) => (
  <section className="sg-section" data-role={role}>
    <header><span>{title}</span>{right}</header>
    {children}
  </section>
);
const Meter = ({ label, value, kind, role }) => (
  <div className={`sg-meter ${kind}`} data-role={role}>
    <div className="sg-meter-top"><span>{label}</span><b className="mono">{pct(value)}</b></div>
    <div className="sg-bar"><i style={{ width: `${Number.isFinite(value) ? Math.round(value * 100) : 0}%` }} /></div>
  </div>
);
const isLight = (el) => el.ownerDocument.documentElement.getAttribute('data-appearance') === 'light';
const ReadsChart = ({ runs, them }) => {
  const ref = useRef(null);
  useEffect(() => { if (ref.current) drawReads(ref.current, runs, isLight(ref.current)); });
  const last = runs[runs.length - 1];
  return (
    <>
      <canvas ref={ref} className="sg-chart" data-role="reads-chart" role="img" aria-label={runs.length ? `How often each guess read ${them} in the last ${Math.min(40, runs.length)} runs` : 'No runs yet'} />
      <p className="sg-caption"><span className="sg-key net" /> its network <span className="sg-key line" /> a straight line{last && Number.isFinite(last.read) ? <> · last run <b>{pct(last.read)}</b> vs {pct(last.readLine)}</> : null}</p>
    </>
  );
};
const PilotChart = ({ runs }) => {
  const ref = useRef(null);
  useEffect(() => { if (ref.current) drawPilotRuns(ref.current, runs, isLight(ref.current)); });
  const last = runs[runs.length - 1];
  return (
    <>
      <canvas ref={ref} className="sg-chart" data-role="pilot-chart" role="img" aria-label={runs.length ? `How much of the Oracle's health the pilot took in each of its last ${Math.min(60, runs.length)} runs` : 'No runs yet'} />
      <p className="sg-caption"><span className="sg-dot" /> a run <span className="sg-dot won" /> a win <span className="sg-key avg" /> average of {PILOT_AVG}{last ? <> · last <b>{last.won ? 'won' : pct(1 - last.boss)}</b></> : null}</p>
    </>
  );
};
// What the toast says when a pilot's run ends (at 1×).
const pilotRunText = (r) => (r.won ? `The pilot won in ${clock(r.time)}`
  : r.over === 'time' ? `Time's up for the pilot: it took ${pct(1 - r.boss)} of the Oracle's health in ${clock(r.time)}`
    : `The pilot was shot down at ${clock(r.time)}, after taking ${pct(1 - r.boss)} of the Oracle's health`);

const App = ({ win, props, register }) => {
  const doc = win.document;
  const stageRef = useRef(null), canvasRef = useRef(null);
  const [nn, setNN] = useState(() => getNN());
  const nnRef = useRef(nn); nnRef.current = nn;
  const [state, setState] = useState(readState);
  const stateRef = useRef(state); stateRef.current = state;
  const [mode, setModeState] = useState('title');
  const modeRef = useRef(mode);
  const setMode = (m) => { modeRef.current = m; setModeState(m); };
  const [result, setResultState] = useState(null);
  const resultRef = useRef(null);
  const setResult = (r) => { resultRef.current = r; setResultState(r); };
  const [, setTick] = useState(0);
  const [toast, setToast] = useState(null);
  const [confirm, setConfirm] = useState(null); // the button waiting for its "Sure?"
  const confirmTimer = useRef(0);
  const [loadingBrain, setLoadingBrain] = useState(false);
  const [remembered, setRemembered] = useState({}); // the networks that came from their files
  // The Oracle's two brains (one for you, one for the pilot) and the pilot.
  const brainsRef = useRef(null);
  if (!brainsRef.current) { const seed = Date.now() % 1e6; brainsRef.current = { you: B().createBrain(G(), { seed: seed + 3 }), pilot: B().createBrain(G(), { seed: seed + 4 }) }; }
  const brains = brainsRef.current;
  const pilotRef = useRef(null);
  if (!pilotRef.current) pilotRef.current = P().createPilot(G());
  const pilot = pilotRef.current;
  const [models, setModelsState] = useState({ you: null, pilot: null, agent: null });
  const modelsRef = useRef(models);
  const setModels = (next) => { modelsRef.current = next; setModelsState(next); };
  // gameWho: who flies the game in gameRef ('you' or 'pilot').
  const gameRef = useRef(null), gameWho = useRef('you'), demoRef = useRef(null), botRef = useRef(null), demoBotRef = useRef(null), seedCount = useRef(0);
  const soundRef = useRef(null), rendererRef = useRef(null), keys = useRef(new Set()), lastSave = useRef(performance.now());
  const touched = useRef({ you: false, pilot: false, agent: false }), endTimer = useRef(0), nextTimer = useRef(0);
  const stateDirty = useRef(false), stateAt = useRef(0);
  const reduced = useRef(!!(win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches));
  if (!soundRef.current) soundRef.current = load('sound').createSound(win);
  const sound = soundRef.current;
  sound.setMuted(!state.sound);

  const flash = (text, kind = 'info') => setToast({ text, kind, at: Date.now() });
  useEffect(() => { if (!toast) return undefined; const t = setTimeout(() => setToast(null), toast.kind === 'error' ? 6000 : 3200); return () => clearTimeout(t); }, [toast]);
  const writeState = () => {
    try { mkdirp(DATA_DIR); fs.writeFileSync(STATE_PATH, JSON.stringify({ v: 1, ...stateRef.current })); stateDirty.current = false; } catch (e) { console.warn('second-guess: could not save', e); }
    stateAt.current = performance.now();
  };
  // lazy: written at most every STATE_EVERY ms (saveBrains writes what's left).
  const saveState = (patch, lazy) => {
    const next = { ...stateRef.current, ...(patch || {}) };
    stateRef.current = next; setState(next);
    stateDirty.current = true;
    if (!lazy || performance.now() - stateAt.current > STATE_EVERY) writeState();
  };
  // Every network that learned since it was last saved goes to its file.
  const saveBrains = () => {
    const ms = modelsRef.current;
    for (const key of Object.keys(PATHS)) {
      const m = ms[key];
      if (!m || m.disposed || !touched.current[key]) continue;
      try { mkdirp(DATA_DIR); fs.writeFileSync(PATHS[key], JSON.stringify(m.toJSON())); touched.current[key] = false; } catch (e) { console.warn(`second-guess: couldn't save ${PATHS[key]}`, e); }
    }
    lastSave.current = performance.now();
    if (stateDirty.current) writeState();
  };
  const pilotReady = () => { const a = modelsRef.current.agent; return !!a && !a.disposed && pilot.agent === a; };
  // A button that asks "Sure?" first.
  const askFirst = (key, fn) => {
    clearTimeout(confirmTimer.current);
    if (confirm !== key) { setConfirm(key); confirmTimer.current = setTimeout(() => setConfirm(null), 3500); return; }
    setConfirm(null);
    fn();
  };

  // The charts draw in the appearance's colors.
  useEffect(() => {
    const sub = platform.host.appearance$ && platform.host.appearance$.subscribe(() => setTimeout(() => setTick((v) => v + 1), 0));
    return () => sub && sub.unsubscribe && sub.unsubscribe();
  }, []);

  // Neural Network Builder installed while the window is open: the brains start then.
  useEffect(() => {
    if (nn) return undefined;
    const sub = platform.host.commands$ && platform.host.commands$.subscribe(() => { const x = getNN(); if (x) setNN(x); });
    return () => sub && sub.unsubscribe && sub.unsubscribe();
  }, [nn]);

  // The networks: the saved ones if they fit, else new ones.
  useEffect(() => {
    if (!nn) { brains.you.setModel(null); brains.pilot.setModel(null); pilot.setAgent(null); setModels({ you: null, pilot: null, agent: null }); return undefined; }
    let cancelled = false;
    setLoadingBrain(true);
    (async () => {
      const Gm = G(), Bm = B(), Pm = P(), got = { you: null, pilot: null, agent: null }, notes = [];
      const what = { you: 'The saved brain', pilot: "The Oracle's saved brain for the pilot", agent: "The pilot's saved network" };
      for (const key of Object.keys(PATHS)) {
        if (!fs.existsSync(PATHS[key])) continue;
        try {
          const m = key === 'agent' ? await nn.load(PATHS[key]) : await nn.load(PATHS[key], { maxRows: Bm.RING, trainPct: Bm.SPEC.trainPct });
          if (key === 'agent' ? Pm.fits(m, Gm) : Bm.fits(m, Gm)) got[key] = m;
          else { if (m && typeof m.dispose === 'function') m.dispose(); notes.push(`${what[key]} doesn't fit this game, so a new one starts.`); }
        } catch (e) { notes.push(`${what[key]} couldn't be used (${errMsg(e)}), so a new one starts.`); }
      }
      if (cancelled) { for (const m of Object.values(got)) if (m) m.dispose(); return; }
      // It remembers only what it learned from: a brain that has watched, a pilot that has flown.
      const s0 = stateRef.current, seed = Date.now() % 1e6;
      const was = { you: !!got.you && s0.watched > 0, pilot: !!got.pilot && s0.pilotWatched > 0, agent: !!got.agent && got.agent.stats.steps > 0 };
      try { if (!got.you) { got.you = Bm.newModel(nn, Gm, seed + 1); touched.current.you = true; } } catch (e) { notes.push(`The brain couldn't start: ${errMsg(e)}`); }
      try { if (!got.pilot) { got.pilot = Bm.newModel(nn, Gm, seed + 2, PILOT_ORACLE); touched.current.pilot = true; } } catch (e) { notes.push(`The Oracle's brain for the pilot couldn't start: ${errMsg(e)}`); }
      try { if (!got.agent) { got.agent = Pm.newAgent(nn, Gm, seed + 3); touched.current.agent = true; } } catch (e) { notes.push(`The pilot couldn't start: ${errMsg(e)}`); }
      brains.you.setModel(got.you);
      brains.pilot.setModel(got.pilot);
      pilot.setAgent(got.agent);
      setRemembered(was);
      setModels(got);
      setLoadingBrain(false);
      if (notes.length) flash(notes[0], 'error');
    })();
    return () => { cancelled = true; };
  }, [nn]);

  // Edits in the builder (a network that no longer predicts, say) show at once.
  useEffect(() => {
    const offs = Object.values(models).filter((m) => m && typeof m.on === 'function').map((m) => m.on('change', () => setTick((v) => v + 1)));
    return () => offs.forEach((off) => typeof off === 'function' && off());
  }, [models]);

  // ── Runs ──
  // A new run for whoever flies now. user: started by the player (sounds unlock, the arena takes the
  // keys); the pilot's next runs start by themselves.
  const beginRun = (user) => {
    clearTimeout(endTimer.current); clearTimeout(nextTimer.current);
    const who = stateRef.current.flyer;
    if (who === 'pilot' && !pilotReady()) return false;
    const brain = brains[who];
    const seed = ((Date.now() + 7919 * ++seedCount.current) % 1e6) + 1;
    const game = G().createGame(seed, { guess: (g, h) => brain.guess(g, h) });
    gameRef.current = game; gameWho.current = who;
    brain.begin(game);
    if (who === 'pilot') pilot.begin(game);
    setResult(null);
    setMode('play');
    if (user) {
      sound.unlock();
      try { stageRef.current && stageRef.current.focus({ preventScroll: true }); } catch (_) { /* not focusable yet */ }
    }
    if (who === 'you' || stateRef.current.speed === 1) sound.play('start');
    return true;
  };
  const start = () => beginRun(true);
  const nextRun = () => beginRun(false);
  const flying = () => modeRef.current === 'play' && gameWho.current === 'pilot';
  const pause = () => {
    const game = gameRef.current;
    if (modeRef.current !== 'play' || !game) return;
    if (gameWho.current === 'pilot') { clearTimeout(nextTimer.current); setMode('paused'); saveBrains(); return; }
    if (!game.over) { keys.current.clear(); setMode('paused'); }
  };
  const resume = () => {
    if (modeRef.current !== 'paused') return;
    const game = gameRef.current;
    // Paused between two of the pilot's runs: the next one starts.
    if (!game || game.over) { if (gameWho.current === 'pilot') nextRun(); return; }
    sound.unlock();
    setMode('play');
  };
  const togglePlay = () => {
    const m = modeRef.current;
    if (m === 'play') pause(); else if (m === 'paused') resume(); else start();
  };
  const finishRun = (game) => {
    const st = brains.you.stats(), r = st.run, gs = game.stats;
    const run = {
      at: Date.now(), won: game.over === 'won', time: round(game.t, 10), score: game.score, boss: round(game.boss.hp / game.boss.maxHp, 1000),
      shards: game.shardsTaken, grazes: game.grazes, hits: gs.hits, readHits: gs.aimedNetHits + gs.foresightNetHits,
      read: r.nNet >= 30 ? r.netIn / r.nNet : null, readLine: r.n ? r.lineIn / r.n : null,
      aimed: gs.aimed, aimedHits: gs.aimedHits, foresight: gs.foresight, foresightClose: gs.foresightClose, foresightHits: gs.foresightHits, net: gs.aimedNet + gs.foresightNet,
    };
    const s = stateRef.current;
    const best = Math.max(s.best || 0, game.score);
    saveState({ runs: [...s.runs, run].slice(-MAX_RUNS), best, watched: (s.watched || 0) + game.t });
    touched.current.you = true;
    saveBrains();
    setResult({ ...run, newBest: game.score > (s.best || 0) && game.score > 0 });
    clearTimeout(endTimer.current);
    endTimer.current = setTimeout(() => { if (modeRef.current === 'play' && gameRef.current === game) setMode('over'); }, END_DELAY);
  };
  // A pilot's run is over: what its last move earned, and the run in its list (a run that was cut
  // short only adds its time). lazy: state.json is written later (at Max).
  const recordPilotRun = (game, lazy) => {
    pilot.finish(game);
    touched.current.agent = true; touched.current.pilot = true;
    const s = stateRef.current, flown = { pilotFlown: s.pilotFlown + game.t, pilotWatched: s.pilotWatched + game.t };
    if (game.over !== 'won' && game.over !== 'lost' && game.over !== 'time') { saveState(flown, lazy); return null; }
    const r = brains.pilot.stats().run, gs = game.stats, a = pilot.agent;
    const run = {
      at: Date.now(), won: game.over === 'won', over: game.over, time: round(game.t, 10), score: game.score, boss: round(game.boss.hp / game.boss.maxHp, 1000),
      shards: game.shardsTaken, hits: gs.hits, readHits: gs.aimedNetHits + gs.foresightNetHits,
      read: r.nNet >= 30 ? round(r.netIn / r.nNet, 1000) : null, readLine: r.n ? round(r.lineIn / r.n, 1000) : null,
      ret: round(pilot.run.ret, 100), explore: a && !a.disposed ? round(a.epsilon, 1000) : null,
    };
    saveState({ ...flown, pilotRuns: [...s.pilotRuns, run].slice(-MAX_RUNS), pilotCount: s.pilotCount + 1, pilotWins: s.pilotWins + (run.won ? 1 : 0) }, lazy);
    return run;
  };
  // From the loop: the pilot's run ended by itself, and the next one starts (at once at Max).
  const finishPilotRun = (game) => {
    const speed = stateRef.current.speed, run = recordPilotRun(game, speed === 'max');
    if (run && speed === 1) flash(pilotRunText(run));
    clearTimeout(nextTimer.current);
    if (speed === 'max') { nextRun(); return; }
    nextTimer.current = setTimeout(() => { if (modeRef.current === 'play' && gameRef.current === game && stateRef.current.flyer === 'pilot') nextRun(); }, NEXT_RUN[speed] || 0);
  };
  // The run in play stops where it is (End run, Stop, switching who flies, closing the window).
  const cutRun = () => {
    clearTimeout(endTimer.current); clearTimeout(nextTimer.current);
    const game = gameRef.current;
    if (!game || game.over) return null;
    game.over = 'ended';
    if (gameWho.current === 'pilot') recordPilotRun(game);
    else { saveState({ watched: (stateRef.current.watched || 0) + game.t }); touched.current.you = true; }
    return game;
  };
  const endRun = () => {
    const who = gameWho.current, game = cutRun();
    saveBrains();
    if (who === 'pilot') { setResult(null); setMode('title'); return; }
    if (!game) return;
    const r = brains.you.stats().run;
    setResult({ ended: true, time: game.t, score: game.score, boss: game.boss.hp / game.boss.maxHp, read: r.nNet >= 30 ? r.netIn / r.nNet : null, readLine: r.n ? r.lineIn / r.n : null });
    setMode('over');
  };
  // You | Pilot: the run in play ends; the pilot takes off at once.
  const setFlyer = (who) => {
    if ((who !== 'you' && who !== 'pilot') || who === stateRef.current.flyer) return;
    if (who === 'pilot' && !pilotReady()) return;
    cutRun();
    saveState({ flyer: who });
    saveBrains();
    keys.current.clear();
    setResult(null);
    if (who === 'pilot') start(); else setMode('title');
  };
  const setSpeed = (v) => { if (SPEEDS.includes(v) && v !== stateRef.current.speed) saveState({ speed: v }); };
  const toggleSetting = (key) => { const v = !stateRef.current[key]; saveState({ [key]: v }); if (key === 'sound') { sound.setMuted(!v); if (v) { sound.unlock(); sound.play('click'); } } };
  const showNetwork = (key) => { const m = modelsRef.current[key]; if (!m || m.disposed) return; try { m.show(); } catch (e) { flash(errMsg(e), 'error'); } };
  const forget = (who) => askFirst(`forget-${who}`, () => {
    brains[who].forget();
    touched.current[who] = true;
    saveState(who === 'you' ? { watched: 0 } : { pilotWatched: 0 });
    saveBrains();
    setRemembered((r) => ({ ...r, [who]: false }));
    flash(who === 'you' ? 'It has forgotten how you move' : 'It has forgotten how the pilot moves');
  });
  const resetPilot = () => askFirst('reset-pilot', () => {
    const a = modelsRef.current.agent;
    if (!a || a.disposed) return;
    const wasFlying = flying();
    cutRun();
    try { a.reset(); } catch (e) { flash(errMsg(e), 'error'); return; }
    touched.current.agent = true;
    saveState({ pilotRuns: [], pilotCount: 0, pilotWins: 0, pilotFlown: 0 });
    saveBrains();
    setRemembered((r) => ({ ...r, agent: false }));
    flash('The pilot starts over: it knows nothing yet');
    if (wasFlying) nextRun();
  });

  // ── The loop: step the game in fixed steps, learn, draw ──
  useEffect(() => {
    const Gm = G(), Pm = P();
    const renderer = load('draw').createRenderer(canvasRef.current, Gm);
    rendererRef.current = renderer;
    // `last` and frame times are the window's rAF clock (its own time origin, not the desktop's).
    let raf = 0, last = -1, acc = 0, demoAcc = 0, uiAt = 0, trainAcc = 0, demoMove = null, demoCount = 0;
    const trustSeen = { you: false, pilot: false };
    const inputNow = () => {
      const k = keys.current, x = (k.has('ArrowRight') || k.has('KeyD') ? 1 : 0) - (k.has('ArrowLeft') || k.has('KeyA') ? 1 : 0);
      const y = (k.has('ArrowDown') || k.has('KeyS') ? 1 : 0) - (k.has('ArrowUp') || k.has('KeyW') ? 1 : 0);
      const input = { x, y, focus: k.has('ShiftLeft') || k.has('ShiftRight') };
      const pads = win.navigator.getGamepads ? win.navigator.getGamepads() : [];
      for (const pad of pads || []) {
        if (!pad || !pad.connected) continue;
        const ax = Math.abs(pad.axes[0]) > 0.2 ? pad.axes[0] : 0, ay = Math.abs(pad.axes[1]) > 0.2 ? pad.axes[1] : 0;
        const bt = (i) => !!(pad.buttons[i] && pad.buttons[i].pressed);
        input.x = clamp(input.x + ax + (bt(15) ? 1 : 0) - (bt(14) ? 1 : 0), -1, 1);
        input.y = clamp(input.y + ay + (bt(13) ? 1 : 0) - (bt(12) ? 1 : 0), -1, 1);
        if (bt(4) || bt(5) || bt(6) || bt(7)) input.focus = true;
        break;
      }
      return input;
    };
    // One step of the pilot's game: its move, the Oracle watching, and the time limit.
    const pilotStep = (game) => {
      game.step(pilot.control(game));
      brains.pilot.observe(game);
      if (!game.over && game.t >= Pm.MAX_RUN) game.over = 'time';
    };
    const DEMO_EVENTS = new Set(['bossHit', 'graze', 'shard', 'shardGone', 'foresight', 'foresightEnd']);
    // At 4× and Max only these show, as calmly as with reduced motion, and nothing sounds.
    const FAST_EVENTS = new Set(['shard', 'hit', 'phase', 'won', 'lost', 'foresightEnd', 'trusted', 'untrusted']);
    const SOUNDS = { bossHit: 'bossHit', graze: 'graze', aim: 'aim', telegraph: 'telegraph', foresight: 'foresight', ring: 'ring', shard: 'shard', hit: 'hit', phase: 'phase', won: 'won', lost: 'lost' };
    const frame = (nowMs) => {
      raf = win.requestAnimationFrame(frame);
      if (last < 0) last = nowMs;
      const m = modeRef.current, who = gameWho.current, piloting = m === 'play' && who === 'pilot';
      // Off play (the demo, a pause, the card) about 30 or 20 frames a second do.
      if (m !== 'play' && nowMs - last < (m === 'title' ? 30 : 46)) return;
      const dt = Math.min(0.1, Math.max(0, (nowMs - last) / 1000));
      last = nowMs;
      const st = stateRef.current, speed = piloting ? st.speed : 1, fast = piloting && speed !== 1;
      // You can't play what you can't see; the pilot can.
      const visible = canvasRef.current && canvasRef.current.clientWidth > 0;
      if (!visible && m === 'play' && !piloting) { pause(); return; }
      let game = null;
      try {
        if (m === 'play' && gameRef.current) {
          game = gameRef.current;
          const brain = brains[who];
          if (piloting) {
            if (speed === 'max') {
              // As much play as fits in MAX_BUDGET ms, a decision at a time; each run that ends starts the next.
              const until = performance.now() + MAX_BUDGET;
              while (!game.over && performance.now() < until) {
                for (let i = 0; i < pilot.STEPS && !game.over; i++) pilotStep(game);
                if (game.over) { finishPilotRun(game); game = gameRef.current; }
              }
            } else if (!game.over) {
              acc += dt * speed;
              while (acc >= Gm.DT && !game.over) { acc -= Gm.DT; pilotStep(game); }
              if (game.over) { acc = 0; finishPilotRun(game); }
            }
          } else if (!game.over) {
            acc += dt;
            const bot = botRef.current, input = bot ? null : inputNow();
            while (acc >= Gm.DT && !game.over) { acc -= Gm.DT; game.step(bot ? bot(game) : input); brain.observe(game); }
            if (game.over) { acc = 0; if (game.over !== 'ended') finishRun(game); }
          }
          // Sixty training steps of the Oracle a second (about half a millisecond each), whatever the
          // display's rate and the pilot's speed.
          if (piloting || !game.over) {
            trainAcc = Math.min(trainAcc + dt, TRAIN_EVERY * 3);
            while (trainAcc >= TRAIN_EVERY) { trainAcc -= TRAIN_EVERY; brain.train(1); }
            touched.current[who] = true;
          }
          if (performance.now() - lastSave.current > AUTOSAVE_MS) saveBrains();
        } else if (m === 'title') {
          if (!demoRef.current || demoRef.current.over || demoRef.current.t > 50) { demoRef.current = Gm.createGame((Date.now() % 1e5) + 9); demoBotRef.current = Gm.BOTS.hunter(Gm.rngFrom(3)); demoCount = 0; demoMove = null; }
          game = demoRef.current;
          // Behind the pilot's title card the pilot flies the demo, once it has learned a little.
          const a = st.flyer === 'pilot' && pilot.agent && !pilot.agent.disposed && pilot.agent.epsilon < 0.5 ? pilot.agent : null;
          demoAcc += dt;
          while (demoAcc >= Gm.DT && !game.over) {
            demoAcc -= Gm.DT;
            if (a && demoCount++ % pilot.STEPS === 0) { const k = Pm.bestMove(a, game); demoMove = k >= 0 ? pilot.MOVES[k] : null; }
            game.step(a && demoMove ? demoMove : demoBotRef.current(game));
          }
        } else game = gameRef.current || demoRef.current;
        const events = game ? game.events.splice(0) : [];
        const tb = brains[m === 'title' ? st.flyer : who], forPilot = m !== 'title' && who === 'pilot';
        if (forPilot) for (const e of events) if (e.type === 'hit') e.text = 'it read the pilot';
        // It starts aiming with its network, or the player shook it off: say so in the arena.
        if (m === 'play' && game && !game.over && tb.trusted !== trustSeen[who]) {
          trustSeen[who] = tb.trusted;
          const text = forPilot ? (tb.trusted ? 'it reads the pilot now' : 'the pilot shook it off') : undefined;
          events.push({ type: tb.trusted ? 'trusted' : 'untrusted', x: game.boss.x, y: game.boss.y + 92, text });
        } else if (m !== 'play') { trustSeen.you = brains.you.trusted; trustSeen.pilot = brains.pilot.trusted; }
        if (m === 'play' && !fast) {
          for (const e of events) {
            if (e.type === 'foresightEnd') { if (e.close && e.source === 'net') sound.play('read'); continue; }
            if (e.type === 'trusted') { sound.play('read'); continue; }
            if (SOUNDS[e.type]) sound.play(SOUNDS[e.type]);
          }
        }
        // The demo behind the title card stays calm: no hits, shakes or flashes. So does the pilot at speed.
        renderer.burst(m === 'title' ? events.filter((e) => DEMO_EVENTS.has(e.type)) : fast ? events.filter((e) => FAST_EVENTS.has(e.type)).slice(-40) : events, reduced.current || fast);
        const showGuess = st.guess && m !== 'title';
        const aim = !tb.model ? 'Straight-line guesses'
          : tb.trusted ? (forPilot ? 'Reading the pilot' : 'Reading you')
            : tb.rows < B().TRUST_ROWS ? (forPilot ? 'Watching the pilot' : 'Watching you')
              : forPilot ? 'Still learning the pilot' : 'Still learning you';
        const a = pilot.agent, eps = a && !a.disposed ? a.epsilon : NaN;
        renderer.draw({
          game, guess: showGuess && game ? tb.path(game) : null, trusted: tb.trusted, showGuess,
          pilot: forPilot && showGuess && game && !game.over ? { room: game.room(), action: pilot.action } : null,
          hud: m === 'title' ? null : { aim, trusted: tb.trusted, pilot: forPilot ? `Pilot · ${speedLabel(st.speed)}${Number.isFinite(eps) ? ` · ${Math.round(eps * 100)}% random moves` : ''}` : null },
          dim: m === 'title' ? 0.5 : m === 'paused' ? 0.45 : m === 'over' ? 0.5 : 1,
          now: nowMs / 1000, reducedMotion: reduced.current || fast,
        });
      } catch (e) {
        console.error('second-guess: frame failed', e);
      }
      if (m === 'play' && nowMs - uiAt > 250) { uiAt = nowMs; setTick((v) => v + 1); }
    };
    raf = win.requestAnimationFrame(frame);
    return () => win.cancelAnimationFrame(raf);
  }, []);

  // ── Keys, focus, visibility ──
  useEffect(() => {
    const GAME_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'ShiftLeft', 'ShiftRight']);
    const onDown = (e) => {
      const tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const m = modeRef.current;
      if (GAME_KEYS.has(e.code) && ((m === 'play' && gameWho.current === 'you') || e.code === 'Space')) e.preventDefault();
      if (e.repeat) { if (GAME_KEYS.has(e.code)) keys.current.add(e.code); return; }
      if (e.code === 'Space') togglePlay();
      else if (e.code === 'Enter' && (m === 'title' || m === 'over') && tag !== 'BUTTON') { e.preventDefault(); start(); }
      else if (e.code === 'Escape' || e.code === 'KeyP') { if (m === 'play') pause(); else if (m === 'paused') resume(); }
      else if (e.code === 'KeyM') toggleSetting('sound');
      else if (e.code === 'KeyG') toggleSetting('guess');
      if (GAME_KEYS.has(e.code)) keys.current.add(e.code);
    };
    // Space is always Play / Pause, never a click on the focused button (Chrome clicks on keyup).
    const onUp = (e) => { keys.current.delete(e.code); if (e.code === 'Space' && e.target && e.target.tagName === 'BUTTON') e.preventDefault(); };
    // Your run pauses when you look away; the pilot flies on.
    const onBlur = () => { keys.current.clear(); if (gameWho.current !== 'pilot') pause(); };
    const topDoc = platform.window && platform.window.document;
    const onVis = () => { if (topDoc && topDoc.hidden && gameWho.current !== 'pilot') pause(); };
    doc.addEventListener('keydown', onDown);
    doc.addEventListener('keyup', onUp);
    win.addEventListener('blur', onBlur);
    if (topDoc) topDoc.addEventListener('visibilitychange', onVis);
    return () => {
      doc.removeEventListener('keydown', onDown);
      doc.removeEventListener('keyup', onUp);
      win.removeEventListener('blur', onBlur);
      if (topDoc) topDoc.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  // Hot exit, cleanup and test hooks.
  useEffect(() => {
    const unregister = register({ save: () => { saveBrains(); } });
    // Plays a whole run without drawing (a bot steers), learning as it goes: for tests.
    const simulate = (seconds = 60, botName = 'habit', trainEvery = 2) => {
      const Gm = G(), bot = Gm.BOTS[botName](Gm.rngFrom(11)), brain = brains.you;
      let played = 0, runs = 0;
      while (played < seconds) {
        const game = Gm.createGame(5000 + runs, { guess: (g, h) => brain.guess(g, h) });
        brain.begin(game);
        while (!game.over && played + game.t < seconds) {
          game.step(bot(game)); brain.observe(game); game.events.length = 0;
          if (game.steps % trainEvery === 0) brain.train(1);
        }
        played += game.t; runs++;
      }
      touched.current.you = true;
      setTick((v) => v + 1);
      return { ...brain.stats(), runs, played };
    };
    // The pilot flies `seconds` of runs without drawing, learning as it goes, while the Oracle learns
    // it (a training step every oracleEvery game steps): for tests. A run in play is cut first.
    const trainPilot = (seconds = 60, oracleEvery = 12) => {
      if (!pilotReady()) return null;
      const Gm = G(), Pm = P(), brain = brains.pilot, wasFlying = flying();
      cutRun();
      let played = 0, runs = 0;
      while (played < seconds) {
        const game = Gm.createGame(7000 + ++seedCount.current, { guess: (g, h) => brain.guess(g, h) });
        brain.begin(game); pilot.begin(game);
        while (!game.over && played + game.t < seconds) {
          game.step(pilot.control(game)); brain.observe(game); game.events.length = 0;
          if (!game.over && game.t >= Pm.MAX_RUN) game.over = 'time';
          if (game.steps % oracleEvery === 0) brain.train(1);
        }
        if (!game.over) game.over = 'ended';
        recordPilotRun(game, true);
        played += game.t; runs++;
      }
      writeState();
      if (wasFlying) nextRun();
      setTick((v) => v + 1);
      return { runs, played, agent: pilot.agent.stats, oracle: brain.stats() };
    };
    win.__sg = {
      G: G(), B: B(), P: P(), mode: () => modeRef.current, game: () => gameRef.current, demo: () => demoRef.current,
      brain: () => brains.you, model: () => modelsRef.current.you, nn: () => nnRef.current, state: () => stateRef.current, result: () => resultRef.current,
      start, pause, resume, end: endRun, simulate, save: () => { touched.current = { you: true, pilot: true, agent: true }; saveBrains(); },
      bot: (name) => { botRef.current = name ? G().BOTS[name](G().rngFrom(5)) : null; },
      setSetting: (key, v) => { if (!!stateRef.current[key] !== !!v) toggleSetting(key); },
      sound: () => sound,
      // The pilot: who flies the game in play, the pilot (pilot.js) and its agent, the Oracle's
      // model and brain for 'you' or 'pilot', You | Pilot, the speed, and training without drawing.
      who: () => gameWho.current, pilot: () => pilot, agent: () => modelsRef.current.agent,
      oracle: (who = 'you') => modelsRef.current[who], brainFor: (who = 'you') => brains[who],
      fly: setFlyer, speed: setSpeed, trainPilot,
    };
    return () => {
      unregister();
      clearTimeout(endTimer.current); clearTimeout(nextTimer.current);
      cutRun();
      saveBrains();
      for (const m of Object.values(modelsRef.current)) if (m && !m.disposed) m.dispose();
      sound.dispose();
    };
  }, []);

  // ── What the panel says ──
  const flyer = state.flyer, forPilot = flyer === 'pilot', them = forPilot ? 'the pilot' : 'you';
  const brain = brains[flyer], model = models[flyer] && !models[flyer].disposed ? models[flyer] : null;
  const st = brain.stats(), problem = model ? model.problem : '';
  const Bm = B(), Pm = P(), size = model ? model.size : null;
  const status = !nn ? <>It can only guess in straight lines: <b>Neural Network Builder</b> isn't installed.</>
    : loadingBrain ? 'Waking up…'
      : problem ? <>Its network has a problem: {problem}. Fix it in Neural Network Builder (Show network).</>
        : st.rows < Bm.TRUST_ROWS ? (remembered[flyer] && model && model.steps === 0
          ? (forPilot
            ? <>It remembers the pilot from last time, and is checking that against how it flies now ({num(st.rows)} of {num(Bm.TRUST_ROWS)} moments)…</>
            : <>It remembers you from last time, and is checking that against how you move now ({num(st.rows)} of {num(Bm.TRUST_ROWS)} moments)…</>)
          : <>Watching how {forPilot ? 'the pilot moves' : 'you move'} ({num(st.rows)} of {num(Bm.TRUST_ROWS)} moments)…</>)
          : st.trusted ? <><b>Reading {them}.</b> It aims with its network, which guesses {them} better than a straight line.</>
            : <>Still learning {them}. It aims with a straight line until its network guesses better.</>;
  const agent = models.agent && !models.agent.disposed ? models.agent : null;
  const ast = agent ? agent.stats : null, aProblem = agent && agent.model ? agent.model.problem : '', asize = agent ? agent.size : null;
  const warmup = Pm.SPEC.warmup;
  const pilotStatus = !nn ? <>The pilot is a network too, so it needs <b>Neural Network Builder</b>.</>
    : loadingBrain ? 'Waking up…'
      : !agent ? (pilot.note || "The pilot couldn't start.")
        : aProblem ? <>Its network has a problem: {aProblem}. Fix it in Neural Network Builder (Show network).</>
          : ast.diverged ? <>Its learning went wrong (the numbers ran away). Start it over.</>
            : ast.memory < warmup ? (remembered.agent && ast.steps > 0
              ? <>It remembers how to fly, and is gathering new moves to learn from ({num(ast.memory)} of {num(warmup)})…</>
              : <>Trying moves at random ({num(ast.memory)} of {num(warmup)}) before it starts to learn…</>)
              : ast.epsilon > Pm.SPEC.epsilon.end + 0.001 ? <><b>Learning what pays.</b> {pct(ast.epsilon)} of its moves are still random, to find out what they bring.</>
                : <><b>Flying on what it learned.</b> It still tries a random move now and then ({pct(ast.epsilon)}), and keeps learning.</>;
  const runs = state.runs, wins = runs.filter((r) => r.won).length, lastRun = runs[runs.length - 1];
  const game = gameRef.current, live = game && !game.over && (mode === 'play' || mode === 'paused') ? game.t : 0;
  const liveFor = (who) => (gameWho.current === who ? live : 0);
  const watched = (forPilot ? state.pilotWatched : state.watched || 0) + liveFor(flyer);
  const flown = state.pilotFlown + liveFor('pilot');
  const sure = (key, label) => (confirm === key ? 'Sure?' : label);

  const oracleSection = (
    <Section title="The Oracle" role="oracle" key="oracle">
      <p className={`sg-text${problem ? ' error' : ''}`} data-role="status">{status}</p>
      {!nn && <button className="sg-btn primary wide" data-action="install-builder-side" onClick={() => platform.host.openWindow('ui.pkg-manager', 'nn-builder')}><Icon name="download" /> Get Neural Network Builder</button>}
      <div className="sg-label">How often it reads {them}</div>
      <Meter label="Its network" value={st.net ? st.net.read : NaN} kind="net" role="reads-net" />
      <Meter label="A straight line" value={st.line.read} kind="line" role="reads-line" />
      <p className="sg-muted">Guesses that land within {Bm.READ_R} px of where {forPilot ? 'the pilot is' : 'you are'} 0.6 s later, over the last {Math.round((st.window * Bm.SAMPLE))} s of play.</p>
      <div className="sg-label">Run by run</div>
      <ReadsChart runs={forPilot ? state.pilotRuns : runs} them={them} />
    </Section>
  );
  const brainSection = (
    <Section title="Its brain" role="brain" key="brain">
      <div className="sg-grid">
        <span>{forPilot ? 'Watched the pilot for' : 'Watched you for'}</span><b className="mono" data-role="watched-for">{duration(watched)}</b>
        <span>Moments it learns from</span><b className="mono" data-role="rows">{num(st.rows)}</b>
        <span>Training steps</span><b className="mono" data-role="steps">{num(model ? model.steps : 0)}</b>
      </div>
      <p className="sg-muted" data-role="size">{size ? `Its network: ${size.neurons} neurons, ${num(size.parameters)} numbers it tunes as it learns.` : 'No network yet.'}</p>
      <div className="sg-row">
        <button className="sg-btn" data-action="show-network-side" disabled={!model} title={forPilot ? "Open the Oracle's network for the pilot in Neural Network Builder, live" : "Open the Oracle's network in Neural Network Builder, live"} onClick={() => showNetwork(flyer)}><Icon name="device_hub" /> Show network</button>
        <button className={`sg-btn${confirm === `forget-${flyer}` ? ' danger' : ''}`} data-action="forget" disabled={!model} title={forPilot ? 'A new brain that knows nothing about the pilot' : 'A new brain that knows nothing about you'} onClick={() => forget(flyer)}><Icon name="restart_alt" /> {sure(`forget-${flyer}`, forPilot ? 'Forget it' : 'Forget me')}</button>
      </div>
    </Section>
  );
  const runsSection = (
    <Section title="Your runs" role="runs" key="runs">
      <div className="sg-grid">
        <span>Runs</span><b className="mono" data-role="runs-count">{num(runs.length)}</b>
        <span>Wins</span><b className="mono" data-role="wins">{num(wins)}</b>
        <span>Best score</span><b className="mono" data-role="best">{num(state.best)}</b>
        {lastRun && <><span>Last run</span><b>{lastRun.won ? 'won' : 'lost'} · {clock(lastRun.time)} · {num(lastRun.score)}</b></>}
      </div>
    </Section>
  );
  const pilotSection = forPilot ? (
    <Section title="The Pilot" role="pilot" key="pilot">
      <p className={`sg-text${aProblem ? ' error' : ''}`} data-role="pilot-status">{pilotStatus}</p>
      <div className="sg-label">Oracle health it takes</div>
      <PilotChart runs={state.pilotRuns} />
      <div className="sg-grid sg-gap">
        <span>Runs</span><b className="mono" data-role="pilot-runs">{num(state.pilotCount)}</b>
        <span>Wins</span><b className="mono" data-role="pilot-wins">{num(state.pilotWins)}</b>
        <span>Flown for</span><b className="mono" data-role="pilot-flown">{duration(flown)}</b>
        <span>Moves it chose</span><b className="mono" data-role="pilot-moves">{num(ast ? ast.steps : 0)}</b>
        <span>Random moves</span><b className="mono" data-role="pilot-explore">{ast ? pct(ast.epsilon) : '—'}</b>
      </div>
      <p className="sg-muted" data-role="pilot-size">{asize ? `Its network: ${asize.neurons} neurons, ${num(asize.parameters)} numbers it tunes as it learns.` : 'No network yet.'}</p>
      <div className="sg-row">
        <button className="sg-btn" data-action="show-pilot" disabled={!agent} title="Open the pilot's network in Neural Network Builder, live" onClick={() => showNetwork('agent')}><Icon name="device_hub" /> Show network</button>
        <button className={`sg-btn${confirm === 'reset-pilot' ? ' danger' : ''}`} data-action="reset-pilot" disabled={!agent} title="A new pilot that knows nothing yet" onClick={resetPilot}><Icon name="restart_alt" /> {sure('reset-pilot', 'Start over')}</button>
      </div>
    </Section>
  ) : (
    <Section title="The Pilot" role="pilot" key="pilot">
      <p className="sg-text" data-role="pilot-status">{nn
        ? <>A second network can fly the ship for you, and learn to play by playing: what dodging, shards and getting under the Oracle are worth, run after run.</>
        : <>A second network can fly the ship and learn to play by itself. It needs <b>Neural Network Builder</b> too.</>}</p>
      {state.pilotCount > 0 && <p className="sg-muted" data-role="pilot-summary">It has flown {num(state.pilotCount)} runs ({duration(state.pilotFlown)}) and won {num(state.pilotWins)}.</p>}
      <button className="sg-btn wide" data-action="let-it-fly" disabled={!agent} onClick={() => setFlyer('pilot')}><Icon name="smart_toy" /> Let it fly</button>
    </Section>
  );
  const howSection = (
    <Section title="How it works" role="how" key="how">
      {forPilot
        ? <p className="sg-muted first">The pilot learns by reinforcement (deep Q-learning). Ten times a second it senses where it is, where the Oracle and the shard are, and how much room each way has before the bullets, then picks one of nine moves. Hits cost it; damage to the Oracle, shards and a win pay. It learns from random batches of what happened, and tries random moves less as it learns. The Oracle learns the pilot's habits with a brain of its own, so the two learn against each other. The Oracle learns at its own pace, so at 4× and Max the pilot gets more practice for each lesson the Oracle takes.</p>
        : <p className="sg-muted first">Twenty times a second it notes where you are, how you've been moving, where the shard and the Oracle are, and how much room you have each way. 0.9 s later it learns where you actually went. The boss aims with its network only while it guesses better than a straight line, so the more habits you have, the better it reads you.</p>}
    </Section>
  );

  return (
    <div className="sg-app">
      <div className="sg-toolbar">
        <button className="sg-play" data-action={mode === 'play' ? 'pause' : 'play'} disabled={mode !== 'play' && forPilot && !agent} title={mode === 'play' ? 'Pause (Space)' : forPilot ? 'Let it fly (Space)' : 'Play (Space)'} onClick={togglePlay}><Icon name={mode === 'play' ? 'pause' : 'play_arrow'} /></button>
        <div className="sg-seg" role="group" aria-label="Who flies">
          <button className={flyer === 'you' ? 'on' : ''} data-flyer="you" aria-pressed={flyer === 'you'} title="You fly" onClick={() => setFlyer('you')}><Icon name="person" /><span className="lbl">You</span></button>
          <button className={flyer === 'pilot' ? 'on' : ''} data-flyer="pilot" aria-pressed={flyer === 'pilot'} disabled={!agent} title={nn ? 'The pilot flies: a network that learns to play' : 'The pilot needs Neural Network Builder'} onClick={() => setFlyer('pilot')}><Icon name="smart_toy" /><span className="lbl">Pilot</span></button>
        </div>
        {forPilot && (
          <div className="sg-seg speed" role="group" aria-label="Speed">
            {SPEEDS.map((v) => <button key={v} className={state.speed === v ? 'on' : ''} data-speed={v} aria-pressed={state.speed === v} title={v === 'max' ? 'As fast as it can: the pilot learns fastest' : `${v}× speed`} onClick={() => setSpeed(v)}>{speedLabel(v)}</button>)}
          </div>
        )}
        <button className={`sg-btn toggle${state.guess ? ' on' : ''}`} data-action="toggle-guess" aria-pressed={state.guess} title={forPilot ? "Draw where it guesses the pilot will be, and what the pilot senses (G)" : "Draw where it guesses you'll be (G)"} onClick={() => toggleSetting('guess')}><Icon name={state.guess ? 'visibility' : 'visibility_off'} /><span className="lbl"> Show its guess</span></button>
        <button className={`sg-btn toggle icon-only${state.sound ? ' on' : ''}`} data-action="toggle-sound" aria-pressed={state.sound} aria-label="Sound" title="Sound (M)" onClick={() => toggleSetting('sound')}><Icon name={state.sound ? 'volume_up' : 'volume_off'} /></button>
        <div className="sg-spacer" />
        <span className={`sg-pill${st.trusted ? ' net' : ''}`} data-role="aim-pill">{!nn ? 'Straight-line guesses' : st.trusted ? `Reading ${them}` : `Learning ${them}`}</span>
        <button className="sg-btn" data-action="show-network" disabled={forPilot ? !agent : !model} title={forPilot ? "Open the pilot's network in Neural Network Builder, live" : "Open the Oracle's network in Neural Network Builder, live"} onClick={() => showNetwork(forPilot ? 'agent' : 'you')}><Icon name="device_hub" /><span className="lbl"> Show network</span></button>
        <button className={`sg-btn icon-only toggle${state.panel ? ' on' : ''}`} data-action="toggle-panel" aria-pressed={state.panel} aria-label="Side panel" title="Side panel" onClick={() => toggleSetting('panel')}><Icon name="view_sidebar" /></button>
      </div>

      <div className="sg-body">
        <div className="sg-stage" ref={stageRef} tabIndex={-1} onMouseDown={() => sound.unlock()}>
          <canvas ref={canvasRef} data-role="game" role="img" aria-label={game && mode !== 'title' ? `Second Guess${gameWho.current === 'pilot' ? ', the pilot flying' : ''}: score ${game.score}, ${game.player.shields} shields, the Oracle at ${pct(game.boss.hp / game.boss.maxHp)}` : 'Second Guess'} />
          {mode === 'title' && !forPilot && (
            <div className="sg-card title" data-role="title" role="dialog" aria-label="Second Guess">
              <h1>Second Guess</h1>
              <p className="sg-lead">The Oracle learns how you move.</p>
              <p>It fires where it thinks you're going, and closes rings on the spot it foresees. Dodge, grab the green shards, get under it to hit back. <b>Stay unpredictable.</b></p>
              <button className="sg-btn primary big" data-action="start" onClick={start}><Icon name="play_arrow" /> Play</button>
              <p className="sg-keys"><kbd>←</kbd><kbd>↑</kbd><kbd>↓</kbd><kbd>→</kbd> or <kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> move · <kbd>Shift</kbd> slow and precise · <kbd>Space</kbd> pause</p>
              {state.watched > 0 && nn && <p className="sg-note" data-role="watched">It has watched you play for {duration(state.watched)}.</p>}
              {!nn && <p className="sg-note">Without Neural Network Builder it guesses in straight lines. <button className="sg-link" data-action="install-builder" onClick={() => platform.host.openWindow('ui.pkg-manager', 'nn-builder')}>Get it</button> and it learns you.</p>}
            </div>
          )}
          {mode === 'title' && forPilot && (
            <div className="sg-card title" data-role="title" role="dialog" aria-label="Second Guess: the pilot">
              <h1>Second Guess</h1>
              <p className="sg-lead">The pilot learns to play.</p>
              <p>A second network flies the ship. Its first moves are random; run after run it learns what dodging, shards and getting under the Oracle are worth, while the Oracle learns the pilot.</p>
              <button className="sg-btn primary big" data-action="start" disabled={!agent} onClick={start}><Icon name="smart_toy" /> Let it fly</button>
              <p className="sg-keys"><kbd>Space</kbd> pause · speed in the toolbar: 1×, 4× or Max</p>
              {state.pilotCount > 0 && <p className="sg-note" data-role="pilot-flown-note">It has flown {num(state.pilotCount)} runs ({duration(state.pilotFlown)}) and won {num(state.pilotWins)}.</p>}
            </div>
          )}
          {mode === 'paused' && (
            <div className="sg-card" data-role="paused" role="dialog" aria-label="Paused">
              <h2>{gameWho.current === 'pilot' ? 'The pilot is paused' : 'Paused'}</h2>
              <div className="sg-row">
                <button className="sg-btn primary" data-action="resume" onClick={resume}><Icon name="play_arrow" /> Resume</button>
                <button className="sg-btn" data-action="end-run" onClick={endRun}>{gameWho.current === 'pilot' ? 'Stop' : 'End run'}</button>
              </div>
            </div>
          )}
          {mode === 'over' && result && (
            <div className={`sg-card result${result.won ? ' won' : ''}`} data-role="result" role="dialog" aria-label="Run over">
              <h2>{result.ended ? 'Run ended' : result.won ? 'You outguessed it' : result.readHits > 0 ? 'It read you' : 'Shot down'}</h2>
              <div className="sg-stats">
                <div><b className="mono" data-role="result-score">{num(result.score)}</b><span>{result.newBest ? 'new best' : 'score'}</span></div>
                <div><b className="mono">{clock(result.time)}</b><span>time</span></div>
                <div><b className="mono">{pct(result.boss)}</b><span>Oracle left</span></div>
              </div>
              {Number.isFinite(result.read) && <p data-role="result-reads">Its guesses landed near you <b>{pct(result.read)}</b> of the time (a straight line: {pct(result.readLine)}).</p>}
              {!Number.isFinite(result.read) && Number.isFinite(result.readLine) && <p data-role="result-reads">A straight-line guess landed near you {pct(result.readLine)} of the time.</p>}
              {result.foresight > 0 && <p className="sg-muted">Its foresight closed in on you {result.foresightClose} of {result.foresight} times; aimed bolts hit you {result.aimedHits} of {result.aimed}.</p>}
              <div className="sg-row">
                <button className="sg-btn primary" data-action="again" onClick={start}><Icon name="replay" /> Play again</button>
                <button className="sg-btn" data-action="show-network-result" disabled={!models.you} onClick={() => showNetwork('you')}><Icon name="device_hub" /> Show network</button>
              </div>
            </div>
          )}
          {toast && <div key={toast.at} className={`sg-toast ${toast.kind}`} role="status">{toast.text}</div>}
        </div>

        {state.panel && (
          <aside className="sg-side">
            {forPilot ? [pilotSection, oracleSection, brainSection, howSection] : [oracleSection, brainSection, runsSection, pilotSection, howSection]}
          </aside>
        )}
      </div>
    </div>
  );
};

// ── Styles ───────────────────────────────────────────────────────────────────────────────────
const CSS = `
/* Spatial glass look (the --vs-* tokens of Settings, Files and Neural Network Builder). The window
   paints the frosted material (props.setWindowMaterial('glass')); this page is transparent. The
   arena is always dark: neon needs it. */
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
  --net: #ff5ad1;
  --line: #ffc14d;
  --pilot: #5ef2ff;
  --won: #4dff9a;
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
  --net: #d6339c;
  --line: #c98a00;
  --pilot: #0891b2;
  --won: #15964a;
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
.sg-app { position: relative; display: flex; flex-direction: column; height: 100%; overflow: hidden; font-family: var(--vs-font); font-size: 12px; color: var(--vs-text); -webkit-font-smoothing: antialiased; user-select: none; }
.sg-spacer { flex: 1; min-width: 4px; }

/* Toolbar */
.sg-toolbar { display: flex; align-items: center; gap: 8px; padding: 9px 12px; border-bottom: 1px solid var(--vs-separator); flex-shrink: 0; min-width: 0; overflow: hidden; }
.sg-play { display: grid; place-items: center; width: 38px; height: 38px; flex-shrink: 0; border: 0; border-radius: 999px; background: var(--accent); color: #fff; cursor: pointer; box-shadow: 0 2px 10px rgba(10, 132, 255, 0.35); }
.sg-play .ms { font-size: 24px; font-variation-settings: 'FILL' 1, 'wght' 500; }
.sg-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 30px; padding: 0 13px 0 10px; border: 0; border-radius: 999px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); font-weight: 550; cursor: pointer; white-space: nowrap; transition: background 0.15s; flex-shrink: 0; }
.sg-btn .ms { font-size: 17px; }
.sg-btn.icon-only { width: 30px; padding: 0; }
.sg-btn:hover:not(:disabled) { background: var(--vs-fill-2); }
.sg-btn:disabled { opacity: 0.4; cursor: default; }
.sg-btn.toggle { color: var(--vs-text-2); }
.sg-btn.toggle.on { color: var(--vs-text); background: var(--vs-fill-3); box-shadow: 0 1px 3px rgba(0, 0, 0, 0.16), inset 0 0 0 1px var(--vs-stroke); }
.sg-btn.primary { background: var(--accent); color: #fff; box-shadow: none; }
.sg-btn.primary:hover:not(:disabled) { background: var(--accent); filter: brightness(1.08); }
.sg-btn.danger { color: var(--danger); box-shadow: inset 0 0 0 1px var(--danger); }
.sg-btn.wide { width: 100%; margin: 2px 0 6px; }
.sg-btn.big { height: 38px; padding: 0 22px 0 16px; font-size: 14px; }
.sg-btn.big .ms { font-size: 22px; }
.sg-btn:focus-visible, .sg-play:focus-visible, .sg-link:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.sg-pill { display: inline-flex; align-items: center; gap: 7px; height: 26px; padding: 0 12px 0 10px; border-radius: 999px; font-size: 11.5px; font-weight: 600; color: var(--vs-text); background: var(--vs-recessed); white-space: nowrap; flex-shrink: 0; }
.sg-pill::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: var(--line); box-shadow: 0 0 6px var(--line); }
.sg-pill.net::before { background: var(--net); box-shadow: 0 0 6px var(--net); }
/* You | Pilot, and the pilot's speed: segmented capsules */
.sg-seg { display: inline-flex; align-items: center; gap: 2px; height: 30px; padding: 2px; border-radius: 999px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); flex-shrink: 0; }
.sg-seg button { display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: 26px; padding: 0 11px 0 9px; border: 0; border-radius: 999px; background: transparent; color: var(--vs-text-2); font-weight: 600; cursor: pointer; white-space: nowrap; transition: background 0.15s, color 0.15s; }
.sg-seg button .ms { font-size: 16px; }
.sg-seg button:hover:not(:disabled):not(.on) { color: var(--vs-text); }
.sg-seg button.on { background: var(--vs-fill-3); color: var(--vs-text); box-shadow: 0 1px 3px rgba(0, 0, 0, 0.16), inset 0 0 0 1px var(--vs-stroke); }
.sg-seg button[data-flyer="pilot"].on .ms { color: var(--pilot); }
.sg-seg button:disabled { opacity: 0.4; cursor: default; }
.sg-seg button:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.sg-seg.speed button { min-width: 38px; padding: 0 9px; font-family: var(--mono); font-size: 11.5px; }

/* Stage */
.sg-body { flex: 1; display: flex; min-height: 0; }
.sg-stage { position: relative; flex: 1; min-width: 0; overflow: hidden; outline: none; background: #04050c; }
.sg-stage canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
.sg-card { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); width: min(440px, calc(100% - 40px)); padding: 22px 24px 20px; border-radius: 22px; background: rgba(14, 14, 30, 0.72); backdrop-filter: blur(18px) saturate(1.4); -webkit-backdrop-filter: blur(18px) saturate(1.4); box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.12), 0 20px 60px rgba(0, 0, 0, 0.5); color: rgba(255, 255, 255, 0.94); text-align: center; animation: sg-pop 0.2s ease-out; }
.sg-card h1 { margin: 0 0 4px; font-size: 30px; font-weight: 750; letter-spacing: 0.02em; background: linear-gradient(92deg, #5ef2ff, #ff5ad1 70%, #ffc14d); -webkit-background-clip: text; background-clip: text; color: transparent; }
.sg-card h2 { margin: 0 0 12px; font-size: 20px; font-weight: 700; }
.sg-card.result.won h2 { color: #4dff9a; }
.sg-card p { margin: 0 0 12px; line-height: 1.5; color: rgba(255, 255, 255, 0.72); }
.sg-card b { color: #fff; }
.sg-lead { font-size: 15px; color: rgba(255, 255, 255, 0.92) !important; }
.sg-keys { margin: 14px 0 0 !important; font-size: 11px; color: rgba(255, 255, 255, 0.55) !important; }
kbd { display: inline-block; min-width: 18px; margin: 0 1px; padding: 1px 5px; border-radius: 5px; background: rgba(255, 255, 255, 0.1); box-shadow: inset 0 -1px 0 rgba(255, 255, 255, 0.12), inset 0 0 0 1px rgba(255, 255, 255, 0.12); font-family: var(--mono); font-size: 10.5px; color: rgba(255, 255, 255, 0.85); }
.sg-note { margin: 12px 0 0 !important; font-size: 11.5px; color: rgba(255, 255, 255, 0.6) !important; }
.sg-link { border: 0; padding: 0; background: none; color: #5ef2ff; font-weight: 600; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; font-size: inherit; }
.sg-card .sg-row { justify-content: center; margin-top: 6px; }
.sg-card .sg-btn:not(.primary) { background: rgba(255, 255, 255, 0.1); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.14); color: #fff; }
.sg-stats { display: flex; justify-content: center; gap: 26px; margin: 0 0 14px; }
.sg-stats div { display: flex; flex-direction: column; gap: 2px; }
.sg-stats b { font-size: 20px; font-weight: 650; }
.sg-stats span { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.06em; color: rgba(255, 255, 255, 0.5); }
.sg-card .sg-muted { font-size: 11.5px; color: rgba(255, 255, 255, 0.55); }
.sg-toast { position: absolute; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 20; max-width: min(520px, calc(100% - 40px)); padding: 9px 16px; border-radius: 18px; background: var(--vs-dialog-bg); box-shadow: 0 0 0 1px var(--vs-stroke), 0 8px 26px rgba(0, 0, 0, 0.3); font-size: 12px; text-align: center; animation: sg-pop 0.15s ease-out; }
.sg-toast.error { box-shadow: 0 0 0 1px var(--danger), 0 8px 26px rgba(0, 0, 0, 0.3); }
@keyframes sg-pop { from { opacity: 0; transform: translate(-50%, calc(-50% + 6px)); } }
.sg-toast { animation-name: sg-toast; }
@keyframes sg-toast { from { opacity: 0; transform: translate(-50%, 6px); } }

/* Side */
.sg-side { width: 292px; flex-shrink: 0; border-left: 1px solid var(--vs-separator); overflow-y: auto; }
.sg-section { padding: 12px 14px 14px; border-bottom: 1px solid var(--vs-separator); }
.sg-section > header { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-bottom: 8px; font-size: 11px; font-weight: 650; color: var(--vs-text-2); text-transform: uppercase; letter-spacing: 0.05em; }
.sg-text { margin: 0 0 8px; line-height: 1.45; color: var(--vs-text-2); }
.sg-text b { color: var(--vs-text); }
.sg-text.error { color: var(--danger); }
.sg-label { margin: 12px 0 6px; font-size: 10px; font-weight: 650; color: var(--vs-text-3); text-transform: uppercase; letter-spacing: 0.05em; }
.sg-meter { margin-bottom: 7px; }
.sg-meter-top { display: flex; justify-content: space-between; margin-bottom: 4px; color: var(--vs-text-2); }
.sg-meter-top b { color: var(--vs-text); font-weight: 650; }
.sg-bar { height: 6px; border-radius: 3px; background: var(--vs-recessed); overflow: hidden; }
.sg-bar i { display: block; height: 100%; border-radius: 3px; transition: width 0.4s ease; }
.sg-meter.net .sg-bar i { background: var(--net); }
.sg-meter.line .sg-bar i { background: var(--line); }
.sg-muted { margin: 6px 0 0; font-size: 11px; line-height: 1.45; color: var(--vs-text-3); }
.sg-muted.first { margin-top: 0; }
.sg-chart { display: block; width: 100%; height: 96px; border-radius: 10px; background: var(--vs-recessed); }
.sg-caption { margin: 6px 0 0; font-size: 11px; color: var(--vs-text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sg-caption b { color: var(--vs-text); font-weight: 600; }
.sg-key { display: inline-block; vertical-align: middle; width: 14px; height: 2px; border-radius: 1px; margin: 0 4px 1px 0; }
.sg-key.net { background: var(--net); }
.sg-key.line { background: var(--line); margin-left: 6px; }
.sg-key.avg { background: var(--vs-text-2); margin-left: 6px; }
.sg-dot { display: inline-block; vertical-align: middle; width: 6px; height: 6px; border-radius: 50%; margin: 0 4px 1px 0; background: var(--pilot); }
.sg-dot.won { width: 7px; height: 7px; background: var(--won); margin-left: 6px; }
.sg-grid { display: grid; grid-template-columns: 1fr auto; gap: 5px 10px; font-size: 12px; color: var(--vs-text-2); }
.sg-grid b { color: var(--vs-text); font-weight: 600; text-align: right; }
.sg-grid.sg-gap { margin-top: 10px; }
.sg-row { display: flex; gap: 6px; margin-top: 10px; flex-wrap: wrap; }
.sg-side .sg-row .sg-btn { flex: 1; padding: 0 8px; }
/* Narrow windows: the toolbar keeps its icons and loses its labels. */
@media (max-width: 1040px) { .sg-toolbar .lbl { display: none; } .sg-toolbar .sg-btn:has(.lbl) { width: 30px; padding: 0; } .sg-seg button:has(.lbl) { padding: 0 9px; } }
@media (max-width: 820px) { .sg-side { width: 236px; } .sg-pill { display: none; } }
`;

// ── Window ───────────────────────────────────────────────────────────────────────────────────
// One window: opening the game again brings it to the front.
const liveWindows = new Set();

const run = (body, props) => {
  if (!body) {
    platform.host.openWindow('ui.second-guess');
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
    const width = Math.min(1160, vw - 16), height = Math.min(760, vh - 16);
    props.setBoundingClientRect({ left: Math.max(8, Math.min(r.left, vw - width - 8)), top: Math.max(8, Math.min(r.top, vh - height - 8)), width, height });
  } catch (_) { /* keep the default size */ }
  props.onDestroy(() => {
    appearanceSub?.unsubscribe();
    setTimeout(() => root.unmount(), 0);
  });
};

platform.host.registerCommand('ui.second-guess', run, {
  callable: true,
  icon: 'psychology',
  title: APP_NAME,
  description: 'A neon arena shooter against a boss that learns how you move, with a neural network trained while you play.',
  category: 'Games',
  reuseWindow: () => {
    for (const w of [...liveWindows]) { if (!w.attached()) { liveWindows.delete(w); continue; } return w.pid; }
    return undefined;
  },
});
