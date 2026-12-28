// Neural Network Builder's interface for other apps: the nn.api command. An app gets it with
//   const nn = platform.host.callCommand('nn.api', { app: 'My App' });  // undefined: not installed
// and makes networks that it feeds and trains itself:
//   nn.create({ inputs, outputs | classes, hidden, activation, train })  → Model
//   nn.table(columns or rows, { target })  → Model holding the table's rows;  nn.fromFile(path, …)
//   nn.agent({ inputs, actions, … })  → Agent (deep Q-learning, replay memory, a target network)
//   nn.load(path or saved object)  → Model, or Agent for a saved agent
// A Model predicts, learns from rows it keeps (add, then fit) or from rows it's handed (trainOn),
// saves as a .nn.json file, and opens in the builder (show), where the network can be watched and
// edited while the app keeps using it. Reference: documentation/api/nn.md.
// Pure (no DOM): main.js passes env with the file system, windows and the event loop.
// Tests: testing/unit/nn-api.test.ts, testing/scripts/test-nn-api.mjs.
// SECURITY: rows, names and files are data. A file goes through core's readGraph / readSchema
// (checked fields, capped sizes); names are capped strings, shown as text. Saving refuses
// kernel-owned paths.

const API_VERSION = 1;
const MAX_FILE = 8 * 1024 * 1024;
const MAX_MEMORY_CELLS = 4e6; // an agent's replay memory: rows × inputs
const TRACK_EVERY = 25;

function createApi(C, env = {}) {
  const models = new Map();
  let seq = 0;
  const now = env.now || (() => Date.now());
  const pause = env.yieldTask || (() => new Promise((resolve) => setTimeout(resolve, 0)));
  const text = (v, max = 80) => (typeof v === 'string' ? v.trim().slice(0, max) : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
  const at = (t, i) => (t.size === 1 ? t.data[0] : t.data[i]);
  const isRowList = (x) => Array.isArray(x) && x.length > 0 && x[0] !== null && typeof x[0] === 'object';
  const isList = (x) => Array.isArray(x) || ArrayBuffer.isView(x);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const diverged = () => new Error('Training diverged: the loss is no longer a number. Lower the learning rate (lr), then reset()');

  // ── Settings ──
  function trainCfg(base, t = {}) {
    const out = { ...C.DEFAULT_TRAIN, ...(base || {}) };
    const num = (k, lo, hi) => {
      if (t[k] == null) return;
      const v = Number(t[k]);
      if (!Number.isFinite(v) || v < lo || v > hi) throw new Error(`${k} must be a number from ${lo} to ${hi}`);
      out[k] = v;
    };
    num('lr', 1e-7, 10); num('clip', 0, 1e6); num('regRate', 0, 10);
    if (t.batch != null) { num('batch', 1, 1000); out.batch = Math.round(out.batch); }
    if (t.optimizer != null) {
      if (!C.OPTIMIZERS.some((o) => o.id === t.optimizer)) throw new Error(`optimizer must be ${C.OPTIMIZERS.map((o) => o.id).join(', ')}`);
      out.optimizer = t.optimizer;
    }
    if (t.reg != null) {
      if (!['none', 'l1', 'l2'].includes(t.reg)) throw new Error('reg must be none, l1 or l2');
      out.reg = t.reg;
    }
    return out;
  }

  // { name, min, max } → (v − mid) / half-range; { name, mean, sd }; scale: false keeps values as
  // they are; nothing → null (scaled from the rows when training starts).
  function scaleOf(o, name, what) {
    if (o.min != null || o.max != null) {
      const lo = Number(o.min), hi = Number(o.max);
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || !(hi > lo)) throw new Error(`${what} ${name}: min and max must be numbers, min below max`);
      return { mean: (lo + hi) / 2, sd: (hi - lo) / 2 };
    }
    if (o.mean != null || o.sd != null) {
      const m = o.mean == null ? 0 : Number(o.mean), sd = o.sd == null ? 1 : Number(o.sd);
      if (!Number.isFinite(m) || !(sd > 0) || !Number.isFinite(sd)) throw new Error(`${what} ${name}: mean must be a number and sd above 0`);
      return { mean: m, sd };
    }
    if (o.scale === false) return { mean: 0, sd: 1 };
    return null;
  }

  // inputs: ['a', 'b'] or [{ name, min, max } | { name, mean, sd } | { name, categories: [...] }]
  function columnsFrom(inputs) {
    if (!Array.isArray(inputs) || !inputs.length) throw new Error('inputs: list the names of what the network reads');
    const cols = [], auto = [];
    for (const spec of inputs) {
      const o = spec !== null && typeof spec === 'object' ? spec : { name: spec };
      const name = text(o.name);
      if (!name) throw new Error('inputs: every input needs a name');
      if (o.categories != null) {
        if (!Array.isArray(o.categories) || !o.categories.length) throw new Error(`inputs: ${name}: categories must list its values`);
        for (const cat of o.categories) cols.push({ col: name, cat: text(cat), mean: 0, sd: 1 });
        continue;
      }
      const s = scaleOf(o, name, 'input');
      if (!s) auto.push(cols.length);
      cols.push({ col: name, mean: s ? s.mean : 0, sd: s ? s.sd : 1 });
    }
    return { cols, auto };
  }
  function outputsFrom(outputs) {
    const list = outputs == null ? ['y'] : Array.isArray(outputs) ? outputs : [outputs];
    if (!list.length) throw new Error('outputs: list what the network predicts');
    const outs = [], auto = [];
    for (const spec of list) {
      const o = spec !== null && typeof spec === 'object' ? spec : { name: spec };
      const name = text(o.name);
      if (!name) throw new Error('outputs: every output needs a name');
      const s = scaleOf(o, name, 'output');
      if (!s) auto.push(outs.length);
      outs.push({ name, mean: s ? s.mean : 0, sd: s ? s.sd : 1 });
    }
    return { outs, auto };
  }

  const ACTIVATION_IDS = C.ACTIVATIONS.filter((a) => a.group !== 'custom').map((a) => a.id);
  const checkArch = (spec) => {
    if (spec.activation != null && !ACTIVATION_IDS.includes(spec.activation)) throw new Error(`activation must be one of ${ACTIVATION_IDS.join(', ')}`);
    if (spec.hidden != null && !(Array.isArray(spec.hidden) ? spec.hidden : [spec.hidden]).every((n) => Number.isInteger(n) && n >= 1 && n <= 64)) throw new Error('hidden: layer sizes from 1 to 64, such as [16, 8] ([] for none)');
  };

  function makeModel(app, spec, kind) {
    if (!spec || typeof spec !== 'object') throw new Error('create: describe the network: { inputs, outputs } or { inputs, classes }');
    checkArch(spec);
    const { cols, auto } = columnsFrom(spec.inputs);
    let schema, autoOuts = [];
    if (spec.classes != null) {
      if (!Array.isArray(spec.classes)) throw new Error('classes: list the class names');
      if (spec.outputs != null) throw new Error('Give outputs (numbers to predict) or classes, not both');
      schema = { task: 'classify', columns: cols, classNames: spec.classes.map((c) => text(c)), target: text(spec.target) || 'class' };
    } else {
      const o = outputsFrom(spec.outputs);
      autoOuts = o.auto;
      schema = { task: 'regression', columns: cols, outputs: o.outs };
    }
    const data = new C.LiveData(schema, { label: 'App data', source: app, trainPct: spec.trainPct, maxRows: spec.maxRows });
    const graph = C.appGraph(data, { hidden: spec.hidden, activation: spec.activation });
    return new Model({ data, graph, train: spec.train, name: text(spec.name) || (kind === 'agent' ? 'Agent' : 'Network'), app, seed: spec.seed, kind, auto: { cols: auto, outs: autoOuts } });
  }

  // ── Model ──
  class Model {
    constructor(o) {
      this.id = String(++seq);
      this.kind = o.kind || 'model';
      this.name = o.name;
      this.app = o.app;
      this.data = o.data;
      this.graph = o.graph;
      this.trainCfg = trainCfg(null, o.train || {});
      this.seed = Number.isFinite(o.seed) ? Math.abs(Math.round(o.seed)) || 1 : ((seq * 7919 + now()) % 100000) + 1;
      this.rng = C.rngFrom(this.seed);
      this.trainer = new C.Trainer(this.seed);
      this.net = C.compile(this.graph, this.data, this.rng);
      this.agent = null;
      this.disposed = false;
      this._auto = o.auto && (o.auto.cols.length || o.auto.outs.length) ? o.auto : null;
      this._on = new Map();
      this._fitting = false;
      this._ema = NaN;
      this._sinceTrack = 0;
      this._numInputs = [...new Set(this.data.columns.filter((c) => c.cat == null).map((c) => c.col))];
      models.set(this.id, this);
    }

    get task() { return this.data.task; }
    get inputs() { return this.data.inputs.slice(); }
    get outputs() { return this.data.task === 'regression' ? this.data.outputs.map((o) => o.name) : this.data.classNames.slice(); }
    get rows() { return this.data.N; }
    get steps() { return this.trainer.steps; }
    get history() { return this.trainer.history.slice(); }
    get settings() { const { speed, ...rest } = this.trainCfg; return rest; }
    // The network's size (it changes when it's edited in the builder): neurons (nodes that
    // compute, inputs and output aside), connections, learnable numbers.
    get size() {
      const plots = new Set(this.graph.nodes.filter((n) => n.type === 'plot').map((n) => n.id));
      return {
        neurons: this.graph.nodes.filter((n) => !['input', 'output', 'plot', 'note'].includes(n.type)).length,
        connections: this.graph.edges.filter((e) => !plots.has(e.to)).length,
        parameters: this.net.params.filter((p) => p.t.rg).reduce((s, p) => s + p.rec.data.length, 0),
      };
    }
    // Why the network can't predict, or ''.
    get problem() {
      if (this.disposed) return 'This model was disposed';
      if (this.net.output) return '';
      const out = this.graph.nodes.find((n) => n.type === 'output'), inf = out && this.net.info.get(out.id);
      return inf && inf.error ? `The network's output has a problem: ${inf.error}` : 'The network has no output node';
    }

    _alive() { if (this.disposed) throw new Error('This model was disposed'); }
    _live() { this._alive(); if (!this.net.output) throw new Error(this.problem); }

    // A raw row → its features. i: its place in a list (for messages), or -1.
    _encode(row, i = -1) {
      const d = this.data, where = i >= 0 ? ` (row ${i + 1})` : '';
      if (typeof row === 'number' || typeof row === 'string' || typeof row === 'boolean') {
        if (d.inputs.length !== 1) throw new Error(`A row lists ${plural(d.inputs.length, 'input')} (${d.inputs.join(', ').slice(0, 120)})${where}`);
        return C.encodeRow(d, [row]);
      }
      if (isList(row)) {
        if (row.length !== d.inputs.length) throw new Error(`A row lists ${plural(d.inputs.length, 'input')} (${d.inputs.join(', ').slice(0, 120)}); this one has ${plural(row.length, 'value')}${where}`);
        return C.encodeRow(d, row);
      }
      if (row !== null && typeof row === 'object') {
        for (const name of this._numInputs) if (!(name in row)) throw new Error(`The row has no ${name}${where}`);
        return C.encodeRow(d, row);
      }
      throw new Error(`A row is an object of inputs or an array of values${where}`);
    }
    _targetOf(row, i) {
      const d = this.data, where = i >= 0 ? ` (row ${i + 1})` : '';
      if (row === null || typeof row !== 'object' || isList(row)) throw new Error(`Give the target too: add(row, target)${where}`);
      if (d.task === 'classify') {
        if (!(d.target in row)) throw new Error(`The row has no ${d.target}${where}`);
        return row[d.target];
      }
      const y = {};
      for (const o of d.outputs) { if (!(o.name in row)) throw new Error(`The row has no ${o.name}${where}`); y[o.name] = row[o.name]; }
      return y;
    }
    _targets(T) {
      const d = this.data;
      return d.task === 'regression' ? { ys: d.outputs.map((_, k) => Float64Array.from(T, (t) => t[k])) } : { labels: T };
    }
    _decode(res, B) {
      const d = this.data, loss = this.net.outputLoss, out = new Array(B);
      if (loss === 'mse') {
        const ps = res.preds, K = ps.length;
        for (let b = 0; b < B; b++) {
          if (K === 1) { out[b] = at(ps[0], b) * d.outputs[0].sd + d.outputs[0].mean; continue; }
          const v = new Array(K);
          for (let k = 0; k < K; k++) v[k] = at(ps[k], b) * d.outputs[k].sd + d.outputs[k].mean;
          out[b] = v;
        }
        return out;
      }
      for (let b = 0; b < B; b++) {
        let probs;
        if (loss === 'bce') { const p1 = C.sigmoidN(at(res.logits[0], b)); probs = [1 - p1, p1]; } else probs = res.probs[b].slice();
        let best = 0;
        for (let k = 1; k < probs.length; k++) if (probs[k] > probs[best]) best = k;
        out[b] = { label: d.classNames[best], index: best, probs };
      }
      return out;
    }
    _emit(event, payload) {
      const set = this._on.get(event);
      if (!set) return;
      for (const fn of [...set]) { try { fn(payload); } catch (e) { console.error(`nn.api: a "${event}" listener failed`, e); } }
    }
    // A point in history now and then for training that doesn't evaluate (trainOn, an agent), so
    // the builder's loss chart moves.
    _track(loss) {
      if (!Number.isFinite(loss)) return;
      this._ema = Number.isFinite(this._ema) ? this._ema * 0.95 + loss * 0.05 : loss;
      if (++this._sinceTrack < TRACK_EVERY) return;
      this._sinceTrack = 0;
      const h = this.trainer.history, point = { step: this.trainer.steps, epoch: this.agent ? this.agent.episodes : 0, train: this._ema, test: NaN, trainAcc: NaN, testAcc: NaN };
      h.push(point);
      if (h.length > 600) this.trainer.history = h.filter((_, i) => i % 2 === 0);
      this._emit('train', { step: point.step, loss: this._ema });
    }
    _point(p, done, total) {
      const d = this.data, o = { step: p.step, epoch: p.epoch, loss: p.train, testLoss: p.test };
      if (done != null) { o.done = done; o.total = total; }
      if (d.task === 'classify') { o.accuracy = p.testAcc; o.trainAccuracy = p.trainAcc; } else if (d.outputs.length === 1) { o.rmse = Math.sqrt(p.test) * d.outputs[0].sd; o.trainRmse = Math.sqrt(p.train) * d.outputs[0].sd; }
      return o;
    }

    // One result per row: a number (one output), an array (several), or { label, index, probs }
    // for a classifier. A list of rows gives a list of results.
    predict(x) {
      this._live();
      const many = isRowList(x), rows = many ? x : [x];
      const X = rows.map((r, i) => this._encode(r, many ? i : -1));
      const out = this._decode(this.net.run(C.rowsBatch(this.data, X), {}), X.length);
      return many ? out : out[0];
    }

    // Keeps rows to learn from: add(row, target), add(rows, targets), or rows that carry their
    // targets (by output name, or the class column's name). Returns how many rows it holds.
    add(x, y) {
      this._alive();
      const d = this.data, many = isRowList(x), rows = many ? x : [x];
      const ys = y === undefined ? null : many ? y : [y];
      if (ys && (!Array.isArray(ys) || ys.length !== rows.length)) throw new Error(`${plural(rows.length, 'row')} but ${Array.isArray(ys) ? ys.length : 'no list of'} targets`);
      const enc = rows.map((r, i) => [this._encode(r, many ? i : -1), C.encodeTarget(d, ys ? ys[i] : this._targetOf(r, many ? i : -1))]);
      for (const [xe, t] of enc) d.put(xe, t);
      d.sync();
      this._emit('data', { rows: d.N });
      return d.N;
    }
    clear() { this._alive(); this.data.clear(); this._emit('data', { rows: 0 }); }

    // Inputs without a range get theirs from the training rows, once, before the first step.
    prepare() {
      const a = this._auto, d = this.data;
      if (!a) return;
      if (this.trainer.steps > 0) { this._auto = null; return; }
      const tr = d.train;
      if (tr.length < 2) return;
      const rescale = (col, s) => {
        let m = 0;
        for (const i of tr) m += col[i] * s.sd + s.mean;
        m /= tr.length;
        let v = 0;
        for (const i of tr) v += (col[i] * s.sd + s.mean - m) ** 2;
        const sd = Math.sqrt(v / tr.length) > 1e-12 ? Math.sqrt(v / tr.length) : 1;
        for (let i = 0; i < d.N; i++) col[i] = (col[i] * s.sd + s.mean - m) / sd;
        s.mean = m; s.sd = sd;
      };
      for (const j of a.cols) rescale(d.raw.cols[j], d.columns[j]);
      for (const k of a.outs) rescale(d.ys[k], d.outputs[k]);
      if (d.outputs) d.yScale = { mean: d.outputs[0].mean, sd: d.outputs[0].sd };
      d._trainBatch = d._testBatch = null;
      this._auto = null;
    }

    // Trains on the rows it holds, a slice at a time so the page stays responsive. opts: epochs
    // (20) or steps, lr / batch / optimizer… for this call, until(progress) → true stops,
    // onProgress(progress), signal (an AbortSignal). Resolves with the last progress.
    async fit(opts = {}) {
      this._alive();
      if (this._fitting) throw new Error('This model is already training (fit)');
      const d = this.data;
      this.prepare();
      if (!d.train.length) throw new Error('No rows to learn from yet: add some with model.add(...)');
      if (!this.net.output) throw new Error(this.problem);
      const cfg = trainCfg(this.trainCfg, opts);
      const perEpoch = Math.max(1, Math.ceil(d.train.length / cfg.batch));
      const steps = opts.steps != null ? Number(opts.steps) : Math.round((opts.epochs == null ? 20 : Number(opts.epochs)) * perEpoch);
      if (!Number.isFinite(steps) || steps < 0) throw new Error('epochs / steps must be numbers');
      const total = Math.min(1e8, Math.max(1, Math.round(steps)));
      const budget = Math.max(2, Math.min(200, Number(opts.budget) || 12));
      this._fitting = true;
      let done = 0, point = null, lastEval = -Infinity;
      try {
        while (done < total && !this.disposed && !(opts.signal && opts.signal.aborted)) {
          const t0 = now();
          do {
            const l = this.trainer.step(this.net, d, cfg);
            if (l === null) throw new Error(this.problem || 'Nothing to train');
            if (!Number.isFinite(l)) throw diverged();
            done++;
          } while (done < total && now() - t0 < budget);
          if (done >= total || now() - lastEval > 200) {
            point = this._point(this.trainer.evaluate(this.net, d), done, total);
            lastEval = now();
            this._emit('train', point);
            if (opts.onProgress) opts.onProgress(point);
            if (opts.until && opts.until(point)) break;
          }
          if (done < total) await pause();
        }
      } finally { this._fitting = false; }
      if (!point || point.step !== this.trainer.steps) point = this._point(this.trainer.evaluate(this.net, d), done, total);
      return point;
    }

    // One step on these rows, which aren't kept: trainOn(row, target) or (rows, targets).
    // Returns the loss (on the scaled targets).
    trainOn(x, y) {
      this._live();
      const many = isRowList(x), rows = many ? x : [x], ys = many ? y : [y];
      if (!Array.isArray(ys) || ys.length !== rows.length) throw new Error(`${plural(rows.length, 'row')} but ${Array.isArray(ys) ? ys.length : 'no list of'} targets`);
      const X = rows.map((r, i) => this._encode(r, many ? i : -1)), T = ys.map((t) => C.encodeTarget(this.data, t));
      return this._step(X, this._targets(T));
    }
    _step(X, targets) {
      const loss = this.trainer.stepBatch(this.net, C.rowsBatch(this.data, X, targets), this.trainCfg);
      if (loss === null) throw new Error(this.problem || 'Nothing to train');
      if (!Number.isFinite(loss)) throw diverged();
      this._track(loss);
      return loss;
    }

    // Loss (and accuracy, or rmse in the target's units) on the test rows, or on rows given here.
    evaluate(x, y) {
      this._live();
      if (x === undefined) { this.prepare(); return this._point(this.trainer.evaluate(this.net, this.data)); }
      const many = isRowList(x), rows = many ? x : [x];
      const ys = y === undefined ? rows.map((r, i) => this._targetOf(r, many ? i : -1)) : many ? y : [y];
      if (!Array.isArray(ys) || ys.length !== rows.length) throw new Error(`${plural(rows.length, 'row')} but ${Array.isArray(ys) ? ys.length : 'no list of'} targets`);
      const X = rows.map((r, i) => this._encode(r, many ? i : -1)), T = ys.map((t) => C.encodeTarget(this.data, t));
      const m = C.measure(this.net, C.rowsBatch(this.data, X, this._targets(T)));
      const o = { loss: m.loss };
      if (this.task === 'classify') o.accuracy = m.acc; else if (this.data.outputs.length === 1) o.rmse = Math.sqrt(m.loss) * this.data.outputs[0].sd;
      return o;
    }

    // New random weights; training starts over (the rows stay).
    reset() {
      this._alive();
      this.trainer.reset();
      this._ema = NaN;
      this.seed = (this.seed % 1000003) + 1;
      this.net = C.reinitialize(this.graph, this.data, this.seed * 7919);
      this._emit('change', { reset: true });
    }
    configure(train) { this._alive(); this.trainCfg = trainCfg(this.trainCfg, train || {}); this._emit('change', { settings: true }); return this.settings; }
    // The builder's edits (main.js): a changed or replaced graph.
    _setGraph(graph) { this.graph = graph; this.net = C.compile(graph, this.data, this.rng); this._emit('change', { graph: true }); }

    // A copy with the same network and weights and no rows.
    clone(name) {
      this._alive();
      const data = new C.LiveData(C.writeSchema(this.data), { label: this.data.label, source: this.app, maxRows: this.data.maxRows });
      return new Model({ data, graph: C.cloneGraph(this.graph), train: this.settings, name: text(name) || `${this.name} (copy)`, app: this.app, kind: 'model' });
    }

    toJSON() {
      const j = { format: 'nn-builder', version: 1, graph: C.writeGraph(this.graph), data: { problem: 'table', dataset: 'app' }, train: this.settings, model: { name: this.name, app: this.app, schema: C.writeSchema(this.data) } };
      if (this.agent) j.model.agent = this.agent._config();
      return j;
    }
    // Writes the model (network, weights, input scaling; not its rows) to a .nn.json file.
    async save(path) {
      this._alive();
      return writeFile(path, this.toJSON());
    }
    // Opens it in Neural Network Builder.
    show() {
      this._alive();
      if (!env.show) throw new Error("Neural Network Builder can't open a window here");
      env.show(this);
      return this;
    }
    // Events: 'train' (progress), 'data' (rows added), 'change' (network edited or reset),
    // 'episode' (an agent's episode ended), 'dispose'. Returns a function that stops listening.
    on(event, fn) {
      if (typeof fn !== 'function') throw new Error('on(event, listener): the listener must be a function');
      let set = this._on.get(event);
      if (!set) this._on.set(event, (set = new Set()));
      set.add(fn);
      return () => set.delete(fn);
    }
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      models.delete(this.id);
      this._emit('dispose', {});
      this._on.clear();
    }
  }

  // ── Agent: deep Q-learning ──
  // The network maps a state to one value per action (the reward it expects from there on);
  // act() mostly takes the best one, sometimes a random one (epsilon, which falls as it learns).
  // Each step (state, action, reward, next state) goes into a replay memory, and every learnEvery
  // steps a random batch from it trains the network towards reward + gamma · max value of the
  // next state, read from a target network: a copy refreshed every targetSync steps. double: the
  // online network picks that next action, the target network values it.
  function agentCfg(spec, F) {
    const num = (v, d, lo, hi, what) => {
      if (v == null) return d;
      const n = Number(v);
      if (!Number.isFinite(n) || n < lo || n > hi) throw new Error(`${what} must be a number from ${lo} to ${hi}`);
      return n;
    };
    const e = spec.epsilon;
    const epsilon = typeof e === 'number' ? { start: num(e, 0, 0, 1, 'epsilon'), end: e, steps: 1 }
      : { start: num(e && e.start, 1, 0, 1, 'epsilon.start'), end: num(e && e.end, 0.05, 0, 1, 'epsilon.end'), steps: Math.round(num(e && e.steps, 5000, 1, 1e9, 'epsilon.steps')) };
    const memory = Math.round(num(spec.memory, 20000, 100, 1e7, 'memory'));
    if (memory * F > MAX_MEMORY_CELLS) throw new Error(`memory: at most ${Math.floor(MAX_MEMORY_CELLS / F).toLocaleString()} steps for ${plural(F, 'input')}`);
    return {
      gamma: num(spec.gamma, 0.95, 0, 1, 'gamma'),
      memory,
      warmup: Math.round(num(spec.warmup, 500, 1, 1e7, 'warmup')),
      learnEvery: Math.round(num(spec.learnEvery, 1, 1, 1000, 'learnEvery')),
      targetSync: Math.round(num(spec.targetSync, 500, 1, 1e8, 'targetSync')),
      double: spec.double !== false,
      epsilon,
    };
  }

  class Agent {
    constructor(model, spec = {}) {
      const d = model.data;
      if (d.task !== 'regression' || d.outputs.length < 2) throw new Error('An agent needs a network with one output per action (two at least)');
      this.model = model;
      model.agent = this;
      this.F = d.columns.length;
      this.K = d.outputs.length;
      this.cfg = agentCfg(spec, this.F);
      const cap = this.cfg.memory;
      this.S = new Float64Array(cap * this.F); this.S2 = new Float64Array(cap * this.F);
      this.A = new Int32Array(cap); this.R = new Float64Array(cap); this.D = new Uint8Array(cap);
      this.filled = 0; this.pos = 0; // steps in memory, and where the next one goes
      this.training = true;
      this.rng = C.rngFrom(model.seed + 17);
      this.actSteps = Math.max(0, Math.round(Number(spec.steps) || 0));
      this.episodes = Math.max(0, Math.round(Number(spec.episodes) || 0));
      this._clearStats();
      this._tgraph = null; this._tnet = null;
      model.on('change', (e) => { if (!e || !e.settings) this._tnet = null; });
    }
    _clearStats() { this.learnSteps = 0; this.returns = []; this.best = -Infinity; this.loss = NaN; this.diverged = false; this._pending = null; this._ret = 0; this._since = 0; this._eps = null; }

    get actions() { return this.model.outputs; }
    get inputs() { return this.model.inputs; }
    get name() { return this.model.name; }
    get size() { return this.model.size; }
    get disposed() { return this.model.disposed; }
    get epsilon() {
      if (this._eps != null) return this._eps;
      const e = this.cfg.epsilon, t = Math.min(1, this.actSteps / e.steps);
      return e.start + (e.end - e.start) * t;
    }
    // A fixed epsilon (null: back to the schedule).
    set epsilon(v) { this._eps = v == null ? null : Math.max(0, Math.min(1, Number(v) || 0)); }
    get stats() {
      const r = this.returns, recent = r.slice(-20);
      return {
        steps: this.actSteps, learnSteps: this.learnSteps, episodes: this.episodes, epsilon: this.epsilon, memory: this.filled, loss: this.loss,
        lastReturn: r.length ? r[r.length - 1] : NaN, meanReturn: recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : NaN,
        bestReturn: Number.isFinite(this.best) ? this.best : NaN, returns: r.slice(), training: this.training, diverged: this.diverged,
      };
    }

    _q(X) {
      const outs = this.model.data.outputs, ps = this.model.net.run(C.rowsBatch(this.model.data, X), {}).preds;
      return X.map((_, b) => ps.map((p, k) => at(p, b) * outs[k].sd + outs[k].mean));
    }
    // The network's value for each action in this state.
    q(state) { this.model._live(); return this._q([this.model._encode(state)])[0]; }

    // The action for this state (its index in actions). While training, the step before it is
    // stored and learned from. opts.explore: false takes the best action even while training.
    act(state, opts = {}) {
      const m = this.model;
      m._alive();
      const s = m._encode(state);
      if (this.training && this._pending) this._store(this._pending.s, this._pending.a, this._pending.r, s, false);
      const explore = opts.explore != null ? !!opts.explore : this.training;
      let a;
      if (!m.net.output || (explore && this.rng() < this.epsilon)) a = this.rng.int(this.K);
      else { const q = this._q([s])[0]; a = 0; for (let k = 1; k < this.K; k++) if (q[k] > q[a]) a = k; }
      if (this.training) { this._pending = { s, a, r: 0 }; this.actSteps++; } else this._pending = null;
      return a;
    }
    // What the last action earned. opts.done: the episode ended there; opts.truncated: it was cut
    // short (a time limit), so that last step isn't learned as an end.
    reward(r, opts = {}) {
      const v = Number(r);
      if (!Number.isFinite(v)) throw new Error('reward: give a number');
      this._ret += v;
      if (this._pending) this._pending.r += v;
      if (opts.done || opts.truncated) this.endEpisode(opts);
    }
    endEpisode(opts = {}) {
      if (this._pending && this.training && !opts.truncated) this._store(this._pending.s, this._pending.a, this._pending.r, null, true);
      this._pending = null;
      this.episodes++;
      this.returns.push(this._ret);
      if (this.returns.length > 200) this.returns.shift();
      if (this._ret > this.best) this.best = this._ret;
      this._ret = 0;
      this.model._emit('episode', this.stats);
    }
    // A step the app made up itself (state, action index, reward, next state or null, done).
    observe(state, action, reward, next, done) {
      const m = this.model;
      m._alive();
      const a = Number(action), r = Number(reward);
      if (!Number.isInteger(a) || a < 0 || a >= this.K) throw new Error(`observe: the action is an index from 0 to ${this.K - 1}`);
      if (!Number.isFinite(r)) throw new Error('observe: the reward must be a number');
      this._store(m._encode(state), a, r, done || next == null ? null : m._encode(next), !!done || next == null);
    }
    _store(s, a, r, s2, done) {
      const i = this.pos, F = this.F;
      this.S.set(s, i * F);
      if (s2) this.S2.set(s2, i * F); else this.S2.fill(0, i * F, i * F + F);
      this.A[i] = a; this.R[i] = r; this.D[i] = done ? 1 : 0;
      this.pos = (i + 1) % this.cfg.memory;
      if (this.filled < this.cfg.memory) this.filled++;
      if (++this._since >= this.cfg.learnEvery) { this._since = 0; this.learn(1); }
    }
    _target() {
      const m = this.model;
      if (!this._tnet || !C.copyParams(m.graph, this._tgraph)) {
        this._tgraph = C.cloneGraph(m.graph);
        this._tnet = C.compile(this._tgraph, m.data, C.rngFrom(1));
      }
    }
    // n steps on random batches from memory (after warmup). Returns the last loss, or null.
    learn(n = 1) {
      const m = this.model, net = m.net, c = this.cfg, cfg = m.trainCfg, B = cfg.batch;
      if (m.disposed || this.diverged || !net.output || this.filled < Math.max(B, c.warmup)) return null;
      if (!this._tnet) this._target();
      const F = this.F, K = this.K, outs = m.data.outputs;
      const val = (q, k, b) => at(q[k], b) * outs[k].sd + outs[k].mean;
      let loss = null;
      for (let it = 0; it < n; it++) {
        const idx = new Int32Array(B), S = new Array(B), S2 = new Array(B);
        for (let b = 0; b < B; b++) {
          const i = (idx[b] = this.rng.int(this.filled));
          S[b] = this.S.subarray(i * F, i * F + F); S2[b] = this.S2.subarray(i * F, i * F + F);
        }
        const next = C.rowsBatch(m.data, S2), qT = this._tnet.run(next, {}).preds, qO = c.double ? net.run(next, {}).preds : qT;
        const ys = Array.from({ length: K }, () => new Float64Array(B)), ws = Array.from({ length: K }, () => new Float64Array(B));
        for (let b = 0; b < B; b++) {
          const i = idx[b], a = this.A[i];
          let y = this.R[i];
          if (!this.D[i]) {
            let best = 0;
            for (let k = 1; k < K; k++) if (val(qO, k, b) > val(qO, best, b)) best = k;
            y += c.gamma * val(qT, best, b);
          }
          ys[a][b] = (y - outs[a].mean) / outs[a].sd;
          ws[a][b] = 1;
        }
        loss = m.trainer.stepBatch(net, C.rowsBatch(m.data, S, { ys, ws }), cfg);
        if (loss === null) return null;
        if (!Number.isFinite(loss)) { this.diverged = true; m._emit('train', { step: m.trainer.steps, loss: NaN, diverged: true }); return NaN; }
        this.learnSteps++;
        this.loss = Number.isFinite(this.loss) ? this.loss * 0.98 + loss * 0.02 : loss;
        if (this.learnSteps % c.targetSync === 0) this._target();
        m._track(loss);
      }
      return loss;
    }

    // New random weights, an empty memory, epsilon from the start.
    reset() {
      this.model.reset();
      this.filled = 0; this.pos = 0; this.actSteps = 0; this.episodes = 0;
      this._clearStats();
      this._tnet = null;
    }
    _config() {
      const c = this.cfg;
      return { gamma: c.gamma, memory: c.memory, warmup: c.warmup, learnEvery: c.learnEvery, targetSync: c.targetSync, double: c.double, epsilon: { ...c.epsilon }, steps: this.actSteps, episodes: this.episodes };
    }
    save(path) { return this.model.save(path); }
    toJSON() { return this.model.toJSON(); }
    show() { this.model.show(); return this; }
    on(event, fn) { return this.model.on(event, fn); }
    dispose() { this.model.dispose(); }
  }

  function makeAgent(app, spec) {
    if (!spec || typeof spec !== 'object') throw new Error('agent: describe it: { inputs, actions }');
    if (spec.model) {
      if (!(spec.model instanceof Model)) throw new Error('agent: model must be a model from this interface');
      return new Agent(spec.model, spec);
    }
    const acts = typeof spec.actions === 'number' ? Array.from({ length: Math.round(spec.actions) }, (_, i) => String(i)) : spec.actions;
    if (!Array.isArray(acts) || acts.length < 2) throw new Error('actions: list the actions (two at least)');
    if (acts.length > C.MAX_APP_OUTPUTS) throw new Error(`actions: ${C.MAX_APP_OUTPUTS} at most`);
    const train = { lr: 0.001, batch: 32, clip: 10, ...(spec.train || {}) };
    for (const k of ['lr', 'batch', 'clip', 'optimizer']) if (spec[k] != null) train[k] = spec[k];
    const model = makeModel(app, {
      name: spec.name || 'Agent', inputs: spec.inputs, outputs: acts.map((a) => ({ name: a, scale: false })),
      hidden: spec.hidden == null ? [24] : spec.hidden, activation: spec.activation || 'relu', train, seed: spec.seed, trainPct: 100, maxRows: 1,
    }, 'agent');
    try { return new Agent(model, spec); } catch (e) { model.dispose(); throw e; }
  }

  // ── Files ──
  function writeFile(path, json) {
    const fs = env.fs, policy = env.pathPolicy;
    if (!fs) throw new Error("Can't save files here");
    let p = typeof path === 'string' ? path.trim() : '';
    if (!p.startsWith('/')) throw new Error('save: give an absolute path, such as /home/user1/model.nn.json');
    if (policy && policy.normalizePath) p = policy.normalizePath(p);
    if (policy && policy.isKernelOwned && policy.isKernelOwned(p)) throw new Error('save: that folder belongs to the system');
    const dir = p.slice(0, p.lastIndexOf('/')) || '/';
    let cur = '';
    for (const part of dir.split('/').filter(Boolean)) { cur += `/${part}`; if (!fs.existsSync(cur)) fs.mkdirSync(cur); }
    fs.writeFileSync(p, JSON.stringify(json));
    if (env.announce) env.announce(dir);
    return p;
  }
  function readModelFile(src) {
    let j = src;
    if (typeof src === 'string') {
      const fs = env.fs;
      if (!fs) throw new Error("Can't read files here");
      const p = env.pathPolicy && env.pathPolicy.normalizePath ? env.pathPolicy.normalizePath(src) : src;
      if (fs.statSync(p).size > MAX_FILE) throw new Error('This file is too large to be a model');
      j = JSON.parse(fs.readFileSync(p, 'utf8'));
    }
    if (!j || typeof j !== 'object' || !j.model || typeof j.model !== 'object' || !j.model.schema) throw new Error("This isn't a model an app can use: it has no description of its inputs (save it from an app, or from the builder with table data)");
    return j;
  }
  // opts: maxRows and trainPct for the rows the loaded model will keep (as in create).
  function loadModel(app, src, opts = {}) {
    const j = readModelFile(src);
    const graph = C.readGraph(j.graph || {});
    const o = opts && typeof opts === 'object' ? opts : {};
    const data = new C.LiveData(j.model.schema, { label: 'App data', source: app, trainPct: o.trainPct, maxRows: o.maxRows });
    const agent = j.model.agent && typeof j.model.agent === 'object' ? j.model.agent : null;
    let train = {};
    try { train = trainCfg(null, j.train && typeof j.train === 'object' ? { lr: j.train.lr, batch: j.train.batch, optimizer: j.train.optimizer, clip: j.train.clip, reg: j.train.reg, regRate: j.train.regRate } : {}); } catch (_) { train = {}; }
    const model = new Model({ data, graph, train, name: text(j.model.name) || 'Network', app, kind: agent ? 'agent' : 'model' });
    if (!agent) return model;
    try { return new Agent(model, agent); } catch (e) { model.dispose(); throw e; }
  }

  // A table's rows as a model. source: { columns: [{ name, values }] } (what readTable gives), or
  // an array of row objects. opts: target (default: the last column), task ('regression' or
  // 'classify'; else guessed), inputs (columns to use; default all), hidden, activation, train,
  // trainPct, seed, name.
  function tableModel(app, source, opts = {}) {
    let src = source;
    if (Array.isArray(source)) src = C.parseJSONTable(source, text(opts.name));
    if (!src || !Array.isArray(src.columns)) throw new Error('table: give { columns: [{ name, values }] } or an array of rows');
    if (Array.isArray(opts.inputs)) {
      const keep = new Set([...opts.inputs.map((n) => text(n)), text(opts.target)]);
      src = { ...src, columns: src.columns.filter((c) => c && keep.has(text(c.name))) };
    }
    checkArch(opts);
    const base = C.makeData({ problem: 'table', dataset: 'file', target: text(opts.target), task: opts.task, trainPct: opts.trainPct == null ? 80 : opts.trainPct, seed: opts.seed || 7 }, src);
    if (opts.target != null && base.target !== text(opts.target)) throw new Error(`The table has no column ${text(opts.target)}`);
    const data = new C.LiveData(C.writeSchema(base), { label: text(src.name) || 'Table', source: app, maxRows: Math.max(base.N, Number(opts.maxRows) || 0) || undefined });
    const isTest = new Uint8Array(base.N);
    for (const i of base.test) isTest[i] = 1;
    const x = new Float64Array(data.columns.length), reg = base.task === 'regression';
    for (let i = 0; i < base.N; i++) {
      for (let j = 0; j < x.length; j++) x[j] = base.raw.cols[j][i];
      data.put(x, reg ? [base.y[i]] : base.labels[i], isTest[i] ? 'test' : 'train');
    }
    data.sync();
    const graph = C.appGraph(data, { hidden: opts.hidden, activation: opts.activation });
    return new Model({ data, graph, train: opts.train, name: text(opts.name) || text(src.name) || 'Table network', app, seed: opts.seed });
  }

  // What an app gets: everything it makes is labelled with its name.
  function forApp(appName) {
    const app = text(appName, 60) || 'An app';
    return Object.freeze({
      version: API_VERSION,
      activations: ACTIVATION_IDS.slice(),
      optimizers: C.OPTIMIZERS.map((o) => o.id),
      limits: { inputs: C.MAX_TABLE_FEATURES, outputs: C.MAX_APP_OUTPUTS, classes: C.MAX_CLASSES, rows: C.MAX_APP_ROWS, nodes: C.LIMITS.nodes, connections: C.LIMITS.edges },
      create: (spec) => makeModel(app, spec, 'model'),
      table: (source, opts) => tableModel(app, source, opts),
      // opts.table: which table of an SQLite file (the one with the most rows without it).
      readTable: async (path, opts) => {
        if (!env.readTable) throw new Error("Can't read files here");
        return env.readTable(path, text(opts && opts.table, 200));
      },
      fromFile: async (path, opts) => {
        if (!env.readTable) throw new Error("Can't read files here");
        return tableModel(app, await env.readTable(path, text(opts && opts.table, 200)), opts);
      },
      agent: (spec) => makeAgent(app, spec),
      load: async (src, opts) => loadModel(app, src, opts),
      models: () => [...models.values()].filter((m) => m.app === app),
    });
  }

  return {
    version: API_VERSION,
    forApp,
    get: (id) => models.get(String(id)) || null,
    all: () => [...models.values()],
    load: (app, src, opts) => loadModel(text(app, 60) || 'An app', src, opts),
    Model, Agent,
  };
}

exports.createApi = createApi;
exports.API_VERSION = API_VERSION;
