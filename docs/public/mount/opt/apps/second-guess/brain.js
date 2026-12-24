// Second Guess's brain: learns where the player is going from how they have moved so far.
//   - Every SAMPLE seconds of play it notes what the player sees and does (game.features()), and
//     0.9 s later where they went: how far they ended up from the straight-line guess 0.3, 0.6 and
//     0.9 s on (game.OUTPUTS). That's a row to learn from.
//   - The network is a Neural Network Builder model made through nn.api (a regression model with
//     six outputs, documentation/api/nn.md). train(n) takes n steps between frames, each on a
//     random batch of the last RING rows, so it follows the player's habits as they change. The
//     rows also go to the model (add), so the builder can show them.
//   - guess(game, h) is the boss's aim: the straight-line guess plus the network's swerve, but only
//     while the network guesses better than the straight line (trusted). Otherwise null, and the
//     boss aims with the straight line.
//   - Without a model (Neural Network Builder not installed) it only measures the straight line.
//   - Both guesses are scored on every row, 0.6 s ahead: how far off they were, and how often they
//     landed within READ_R of the player ("read" them).
// Pure apart from the model it's given: testing/unit/second-guess.test.ts runs it in Node with the
// real nn.api.

const SAMPLE = 0.05;      // seconds between rows
const RING = 6000;        // rows it trains on (the last five minutes of play)
const BATCH = 32;
const MIN_ROWS = 64;      // rows before it trains
const WINDOW = 160;       // rows the running scores cover
const TRUST_ROWS = 240;   // rows before the boss may aim with it
const READ_R = 40;        // a guess within this many units of the player read them
const SPEC = { name: 'The Oracle', hidden: [24, 16], activation: 'tanh', maxRows: RING, trainPct: 90, train: { lr: 0.004, batch: BATCH, optimizer: 'adam', clip: 5 } };

const errMsg = (e) => (e && e.message) || String(e);
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);
const sameNames = (a, b) => Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i].name);

// A new network for the brain (name: the Oracle's brain for the pilot has its own).
const newModel = (nn, G, seed, name) => nn.create({ ...SPEC, name: name || SPEC.name, inputs: G.INPUTS, outputs: G.OUTPUTS, seed: seed || 1 });
// Whether a loaded model reads and predicts what this game needs.
const fits = (model, G) => !!model && model.kind === 'model' && sameNames(model.inputs, G.INPUTS) && sameNames(model.outputs, G.OUTPUTS);

function createBrain(G, opts = {}) {
  const STEPS = Math.round(SAMPLE / G.DT);
  const HK = G.HORIZONS.map((h) => Math.round(h / SAMPLE)), LAG = HK[HK.length - 1];
  const MID = G.HORIZONS.indexOf(0.6) >= 0 ? G.HORIZONS.indexOf(0.6) : 0;
  const rnd = G.rngFrom(opts.seed || 7);
  const M = G.PLAYER.margin;
  const inArena = (x, y) => ({ x: Math.max(M, Math.min(G.ARENA.W - M, x)), y: Math.max(M, Math.min(G.ARENA.H - M, y)) });
  const ring = { X: new Array(RING), Y: new Array(RING), n: 0, pos: 0 };
  const recent = [];        // [line error, network error or NaN] for the last WINDOW rows
  const emptyRun = () => ({ n: 0, nNet: 0, lineIn: 0, netIn: 0, lineErr: 0, netErr: 0 });
  let pending = [], counter = 0, model = null, trusted = false, run = emptyRun(), seen = 0, note = '', steps = 0;

  const usable = () => !!model && !model.disposed && !model.problem;
  // The model gets the rows it trains on (the builder shows them). A model loaded by a builder older
  // than nn.load(path, { maxRows }) keeps up to 100,000, so past RING it starts again from the ring.
  const refill = () => {
    const X = [], Y = [];
    for (let i = 0; i < ring.n; i++) { const k = (ring.pos - ring.n + i + RING) % RING; X.push(ring.X[k]); Y.push(ring.Y[k]); }
    if (model.rows) model.clear();
    if (X.length) model.add(X, Y);
  };
  // The network's swerves (OUTPUTS, in order) for these features, or null.
  const swerve = (f) => {
    if (!usable()) return null;
    try {
      const out = model.predict(f);
      return Array.isArray(out) && out.length === G.OUTPUTS.length && out.every(Number.isFinite) ? out : null;
    } catch (e) { note = errMsg(e); return null; }
  };
  // Its swerve h seconds ahead, between the horizons it learned (and from zero before the first).
  const swerveAt = (sw, h) => {
    const H = G.HORIZONS;
    if (h <= H[0]) return [(sw[0] * h) / H[0], (sw[1] * h) / H[0]];
    for (let i = 1; i < H.length; i++) {
      if (h > H[i]) continue;
      const t = (h - H[i - 1]) / (H[i] - H[i - 1]);
      return [sw[2 * i - 2] + (sw[2 * i] - sw[2 * i - 2]) * t, sw[2 * i - 1] + (sw[2 * i + 1] - sw[2 * i - 1]) * t];
    }
    const k = H.length - 1;
    return [sw[2 * k], sw[2 * k + 1]];
  };
  const updateTrust = () => {
    if (!usable()) { trusted = false; return; }
    const w = recent.filter((r) => Number.isFinite(r[1]));
    if (w.length < 90 || ring.n < TRUST_ROWS) { trusted = false; return; }
    const net = mean(w.map((r) => r[1])), line = mean(w.map((r) => r[0]));
    if (!trusted && net < line * 0.95) trusted = true;
    else if (trusted && net > line * 1.02) trusted = false;
  };

  const brain = {
    get model() { return model; },
    get trusted() { return trusted; },
    get rows() { return ring.n; },
    get note() { return note; },
    // Uses this model from now on (null: none). Rows it already has go to the model too.
    setModel(m) {
      model = m || null; trusted = false; note = '';
      recent.length = 0;
      if (model && ring.n) { try { refill(); } catch (e) { note = errMsg(e); } }
    },
    // A new run: rows don't reach across runs.
    begin() { pending = []; counter = 0; run = emptyRun(); },
    // After each game step: every SAMPLE seconds a row, completed LAG rows later.
    observe(game) {
      if (game.over || ++counter % STEPS) return;
      const f = game.features(), p = game.player;
      const line = G.HORIZONS.map((h) => G.straightGuess(game, h));
      pending.push({ f, x: p.x, y: p.y, line, sw: swerve(f) });
      if (pending.length <= LAG) return;
      const s = pending[0], Y = [];
      HK.forEach((k, j) => { Y.push(pending[k].x - s.line[j].x, pending[k].y - s.line[j].y); });
      pending.shift();
      ring.X[ring.pos] = s.f; ring.Y[ring.pos] = Y;
      ring.pos = (ring.pos + 1) % RING; ring.n = Math.min(RING, ring.n + 1);
      seen++;
      if (model && !model.disposed) {
        try { if (model.add(s.f, Y) > RING * 1.2) refill(); } catch (e) { note = errMsg(e); }
      }
      const lineErr = Math.hypot(Y[2 * MID], Y[2 * MID + 1]);
      const netErr = s.sw ? Math.hypot(Y[2 * MID] - s.sw[2 * MID], Y[2 * MID + 1] - s.sw[2 * MID + 1]) : NaN;
      recent.push([lineErr, netErr]);
      if (recent.length > WINDOW) recent.shift();
      run.n++; run.lineErr += lineErr; if (lineErr < READ_R) run.lineIn++;
      if (Number.isFinite(netErr)) { run.nNet++; run.netErr += netErr; if (netErr < READ_R) run.netIn++; }
      updateTrust();
    },
    // n training steps on random batches of its rows. Returns the last loss, or null.
    train(n = 1) {
      if (!usable() || ring.n < MIN_ROWS) return null;
      let loss = null;
      for (let i = 0; i < n; i++) {
        const X = new Array(BATCH), Y = new Array(BATCH);
        for (let b = 0; b < BATCH; b++) {
          const k = (ring.pos - 1 - Math.floor(rnd() * ring.n) + RING) % RING;
          X[b] = ring.X[k]; Y[b] = ring.Y[k];
        }
        try { loss = model.trainOn(X, Y); steps++; } catch (e) {
          note = errMsg(e);
          if (/diverged/i.test(note)) { try { model.reset(); } catch (_) { /* disposed */ } }
          trusted = false;
          return null;
        }
      }
      return loss;
    },
    // The boss's aim h seconds ahead: null unless the network is trusted.
    guess(game, h) {
      if (!trusted) return null;
      const sw = swerve(game.features());
      if (!sw) return null;
      const L = G.straightGuess(game, h), [sx, sy] = swerveAt(sw, h);
      return inArena(L.x + sx, L.y + sy);
    },
    // Where each guess puts the player at the horizons (for drawing): { line, net (or null), trusted }.
    path(game) {
      const line = G.HORIZONS.map((h) => G.straightGuess(game, h));
      const sw = swerve(game.features());
      return { line, net: sw ? line.map((L, i) => inArena(L.x + sw[2 * i], L.y + sw[2 * i + 1])) : null, trusted };
    },
    // Running scores over the last WINDOW rows (both guesses on the same rows once the network has
    // guessed enough of them), and this run's.
    stats() {
      const w = recent.filter((r) => Number.isFinite(r[1])), on = w.length >= 30 ? w : recent;
      const share = (rows, j) => (rows.length ? rows.filter((r) => r[j] < READ_R).length / rows.length : NaN);
      return {
        rows: ring.n, seen, steps, trusted, model: !!model, window: on.length,
        line: { err: mean(on.map((r) => r[0])), read: share(on, 0) },
        net: w.length >= 30 ? { err: mean(w.map((r) => r[1])), read: share(w, 1) } : null,
        run: { ...run },
      };
    },
    // Forget the player: new weights, no rows, no scores.
    forget() {
      if (model && !model.disposed) { try { model.reset(); model.clear(); } catch (e) { note = errMsg(e); } }
      ring.n = 0; ring.pos = 0; recent.length = 0; trusted = false; seen = 0; steps = 0; run = emptyRun(); pending = []; counter = 0;
    },
  };
  return brain;
}

exports.SAMPLE = SAMPLE;
exports.RING = RING;
exports.READ_R = READ_R;
exports.TRUST_ROWS = TRUST_ROWS;
exports.SPEC = SPEC;
exports.newModel = newModel;
exports.fits = fits;
exports.createBrain = createBrain;
