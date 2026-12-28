// Neural Network Builder, the part without UI (main.js draws it). Pure: no DOM, no platform, so
// testing/unit/nn-builder.test.ts loads it the way main.js does (execString → exports).
//
//   - Tensors with reverse-mode autodiff over a whole batch (Float64Array, a tape per step).
//   - Activations: fixed ones, trainable ones (PReLU, Swish-β, rational, spline, polynomial…),
//     gated ones (GLU, ReGLU, GEGLU, SwiGLU) and formulas.
//   - Edge functions: what an edge does to the value it carries before the neuron adds it up
//     (w·x as usual, or a spline as in KAN, a sine, a polynomial, a formula…).
//   - A small formula language for user-written functions with learnable parameters.
//   - Datasets (1-D regression, 2-D classification, 8×8 images, files, a Data loader's items), the
//     graph compiler, the trainer (SGD, momentum, Adam) and the example networks.
//   - One sample of the user's own (tryBatch, imageBatch, readPrediction) and PCA of any nodes' values.
//
// SECURITY: formulas are parsed here into a tree of whitelisted operations and evaluated with
// the tensor ops below. Nothing typed by the user, or read from a saved network, reaches eval or
// new Function. A Data loader's code is only a string here: sandbox.js runs it. Saved networks are
// data: readGraph() checks every field and caps every size.

// ── Random numbers (seeded, so a network and its data come out the same every time) ─────────
function rngFrom(seed) {
  let s = (seed >>> 0) || 1;
  const next = () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.normal = () => {
    let u = 0;
    while (u === 0) u = next();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * next());
  };
  next.int = (n) => Math.floor(next() * n);
  next.range = (lo, hi) => lo + (hi - lo) * next();
  return next;
}

// ── Tensors and autodiff ─────────────────────────────────────────────────────────────────────
// A tensor's first dimension is the batch: a neuron's value is [B], a feature map [B, H, W].
// Parameters are [1] (scalars), [K, K] (kernels), [H, W] (weight maps) or [n] (spline knots).
// While record() runs, every op whose inputs need a gradient is pushed on the tape with its
// backward step; backward() walks the tape in reverse.
let TAPE = null;

class Tensor {
  constructor(data, shape) {
    this.data = data;
    this.shape = shape;
    this.size = data.length;
    this.grad = null;
    this.rg = false; // needs a gradient
    this.back = null;
  }
}

const tensor = (data, shape) => {
  const d = data instanceof Float64Array ? data : Float64Array.from(data);
  return new Tensor(d, shape || [d.length]);
};
const scalar = (v) => new Tensor(Float64Array.of(v), [1]);
const gradOf = (t) => t.grad || (t.grad = new Float64Array(t.size));

function result(data, shape, parents, back) {
  const t = new Tensor(data, shape);
  if (TAPE) {
    for (const p of parents) if (p.rg) { t.rg = true; break; }
    if (t.rg) { t.back = back; TAPE.push(t); }
  }
  return t;
}

function record(fn) {
  const prev = TAPE;
  TAPE = [];
  try { return { value: fn(), tape: TAPE }; } finally { TAPE = prev; }
}

function backward(loss, tape) {
  gradOf(loss).fill(1);
  for (let i = tape.length - 1; i >= 0; i--) {
    const t = tape[i];
    if (t.grad) t.back(t.grad);
  }
}

const fmtShape = (s) => (s.length === 1 ? String(s[0]) : s.join('×'));

// Elementwise op on two tensors. Sizes must be equal, or one must divide the other: a [1]
// tensor spreads over everything, a [B] one over each sample's map.
function binary(a, b, f, da, db) {
  const n = a.size > b.size ? a.size : b.size;
  if (n % a.size || n % b.size) throw new Error(`Shapes ${fmtShape(a.shape)} and ${fmtShape(b.shape)} don't fit together`);
  const ra = n / a.size, rb = n / b.size, A = a.data, Bd = b.data, out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = f(A[ra === 1 ? i : (i / ra) | 0], Bd[rb === 1 ? i : (i / rb) | 0]);
  const shape = a.size >= b.size ? a.shape : b.shape;
  return result(out, shape, [a, b], (g) => {
    const ga = a.rg ? gradOf(a) : null, gb = b.rg ? gradOf(b) : null;
    for (let i = 0; i < n; i++) {
      if (g[i] === 0) continue;
      const ia = ra === 1 ? i : (i / ra) | 0, ib = rb === 1 ? i : (i / rb) | 0;
      if (ga) { const d = da(A[ia], Bd[ib], out[i]); if (d === d) ga[ia] += g[i] * d; }
      if (gb) { const d = db(A[ia], Bd[ib], out[i]); if (d === d) gb[ib] += g[i] * d; }
    }
  });
}

// Elementwise function of one tensor; df(x, y) is its derivative.
function unary(x, f, df) {
  const n = x.size, X = x.data, out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = f(X[i]);
  return result(out, x.shape, [x], (g) => {
    const gx = gradOf(x);
    for (let i = 0; i < n; i++) if (g[i] !== 0) gx[i] += g[i] * df(X[i], out[i]);
  });
}

const ONE = () => 1;
const add = (a, b) => binary(a, b, (x, y) => x + y, ONE, ONE);
const sub = (a, b) => binary(a, b, (x, y) => x - y, ONE, () => -1);
const mul = (a, b) => binary(a, b, (x, y) => x * y, (x, y) => y, (x) => x);
const div = (a, b) => binary(a, b, (x, y) => x / y, (x, y) => 1 / y, (x, y) => -x / (y * y));
const pow = (a, b) => binary(a, b, (x, y) => Math.pow(x, y),
  (x, y) => { const d = y * Math.pow(x, y - 1); return Number.isFinite(d) ? d : 0; },
  (x, y, o) => (x > 0 && Number.isFinite(o) ? o * Math.log(x) : 0));
const max2 = (a, b) => binary(a, b, (x, y) => (x >= y ? x : y), (x, y) => (x >= y ? 1 : 0), (x, y) => (x >= y ? 0 : 1));
const min2 = (a, b) => binary(a, b, (x, y) => (x <= y ? x : y), (x, y) => (x <= y ? 1 : 0), (x, y) => (x <= y ? 0 : 1));
const neg = (x) => unary(x, (v) => -v, () => -1);

const sigmoidN = (v) => (v >= 0 ? 1 / (1 + Math.exp(-v)) : Math.exp(v) / (1 + Math.exp(v)));
const softplusN = (v) => (v > 30 ? v : v < -30 ? Math.exp(v) : Math.log1p(Math.exp(v)));
const GELU_K = Math.sqrt(2 / Math.PI);
const geluN = (v) => 0.5 * v * (1 + Math.tanh(GELU_K * (v + 0.044715 * v * v * v)));
const geluD = (v) => {
  const t = Math.tanh(GELU_K * (v + 0.044715 * v * v * v));
  return 0.5 * (1 + t) + 0.5 * v * (1 - t * t) * GELU_K * (1 + 3 * 0.044715 * v * v);
};
const SELU_L = 1.0507009873554805, SELU_A = 1.6732632423543772;

// The plain functions, as tensor ops. Formulas and activations both use these.
const F = {
  identity: (x) => x,
  relu: (x) => unary(x, (v) => (v > 0 ? v : 0), (v) => (v > 0 ? 1 : 0)),
  leaky: (x) => unary(x, (v) => (v > 0 ? v : 0.01 * v), (v) => (v > 0 ? 1 : 0.01)),
  elu: (x) => unary(x, (v) => (v > 0 ? v : Math.exp(v) - 1), (v, y) => (v > 0 ? 1 : y + 1)),
  selu: (x) => unary(x, (v) => SELU_L * (v > 0 ? v : SELU_A * (Math.exp(v) - 1)), (v) => SELU_L * (v > 0 ? 1 : SELU_A * Math.exp(v))),
  gelu: (x) => unary(x, geluN, geluD),
  sigmoid: (x) => unary(x, sigmoidN, (v, y) => y * (1 - y)),
  tanh: (x) => unary(x, Math.tanh, (v, y) => 1 - y * y),
  softplus: (x) => unary(x, softplusN, sigmoidN),
  silu: (x) => unary(x, (v) => v * sigmoidN(v), (v) => { const s = sigmoidN(v); return s + v * s * (1 - s); }),
  mish: (x) => unary(x, (v) => v * Math.tanh(softplusN(v)), (v) => {
    const t = Math.tanh(softplusN(v));
    return t + v * (1 - t * t) * sigmoidN(v);
  }),
  softsign: (x) => unary(x, (v) => v / (1 + Math.abs(v)), (v) => 1 / ((1 + Math.abs(v)) ** 2)),
  hardtanh: (x) => unary(x, (v) => (v > 1 ? 1 : v < -1 ? -1 : v), (v) => (v > -1 && v < 1 ? 1 : 0)),
  sin: (x) => unary(x, Math.sin, Math.cos),
  cos: (x) => unary(x, Math.cos, (v) => -Math.sin(v)),
  tan: (x) => unary(x, Math.tan, (v) => 1 / (Math.cos(v) ** 2)),
  gaussian: (x) => unary(x, (v) => Math.exp(-v * v), (v, y) => -2 * v * y),
  square: (x) => unary(x, (v) => v * v, (v) => 2 * v),
  abs: (x) => unary(x, Math.abs, (v) => (v > 0 ? 1 : v < 0 ? -1 : 0)),
  exp: (x) => unary(x, (v) => Math.exp(Math.min(v, 60)), (v, y) => (v < 60 ? y : 0)),
  log: (x) => unary(x, (v) => Math.log(Math.max(v, 1e-12)), (v) => (v > 1e-12 ? 1 / v : 0)),
  sqrt: (x) => unary(x, (v) => Math.sqrt(Math.max(v, 0)), (v, y) => (y > 1e-9 ? 0.5 / y : 0)),
  sinh: (x) => unary(x, (v) => Math.sinh(Math.max(-60, Math.min(60, v))), (v) => Math.cosh(Math.max(-60, Math.min(60, v)))),
  cosh: (x) => unary(x, (v) => Math.cosh(Math.max(-60, Math.min(60, v))), (v) => Math.sinh(Math.max(-60, Math.min(60, v)))),
};

function sumAll(x) {
  let s = 0;
  for (let i = 0; i < x.size; i++) s += x.data[i];
  return result(Float64Array.of(s), [1], [x], (g) => { const gx = gradOf(x); for (let i = 0; i < x.size; i++) gx[i] += g[0]; });
}

// [B, ...] → [B]: the mean or the max of each sample's values (global pooling).
function rowReduce(x, mode) {
  const B = x.shape[0], m = x.size / B, X = x.data, out = new Float64Array(B), arg = new Int32Array(B);
  for (let b = 0; b < B; b++) {
    const o = b * m;
    if (mode === 'max') {
      let best = o;
      for (let j = o + 1; j < o + m; j++) if (X[j] > X[best]) best = j;
      arg[b] = best; out[b] = X[best];
    } else {
      let s = 0;
      for (let j = o; j < o + m; j++) s += X[j];
      out[b] = s / m;
    }
  }
  return result(out, [B], [x], (g) => {
    const gx = gradOf(x);
    for (let b = 0; b < B; b++) {
      if (mode === 'max') gx[arg[b]] += g[b];
      else { const o = b * m, v = g[b] / m; for (let j = o; j < o + m; j++) gx[j] += v; }
    }
  });
}

// Σᵢ xᵢ·wᵢ for numbers xᵢ (all [B]) and weights wᵢ ([1]): a neuron whose edges are all w·x, in one
// op. It gives exactly what mul on each edge and add over them give (the same products, added in
// the same order, and the same gradients, accumulated in the same order), without a tensor per
// edge, so dense networks train several times faster. null when the sizes differ (the caller then
// takes the general way).
let PLAIN_SUMS = true;
// Tests turn it off (false) to check that a network trains exactly the same the general way.
const usePlainSums = (on) => { PLAIN_SUMS = on !== false; };
function weightedSum(xs, ws) {
  const n = xs.length, B = xs[0].size;
  for (let i = 0; i < n; i++) if (xs[i].size !== B || ws[i].size !== 1) return null;
  const out = new Float64Array(B);
  for (let i = 0; i < n; i++) {
    const X = xs[i].data, w = ws[i].data[0];
    if (i === 0) for (let b = 0; b < B; b++) out[b] = X[b] * w;
    else for (let b = 0; b < B; b++) out[b] += X[b] * w;
  }
  return result(out, xs[0].shape, [...xs, ...ws], (g) => {
    for (let i = n - 1; i >= 0; i--) {
      const x = xs[i], W = ws[i], X = x.data, w = W.data[0];
      const gx = x.rg ? gradOf(x) : null, gw = W.rg ? gradOf(W) : null;
      if (!gx && !gw) continue;
      for (let b = 0; b < B; b++) {
        const gb = g[b];
        if (gb === 0) continue;
        if (gx && w === w) gx[b] += gb * w;
        if (gw && X[b] === X[b]) gw[0] += gb * X[b];
      }
    }
  });
}

// [B, H, W] · [H, W] → [B]: a weight for every pixel (an edge from a map into a neuron).
function dotMap(x, w) {
  const B = x.shape[0], m = w.size;
  if (x.size !== B * m) throw new Error(`A ${fmtShape(w.shape)} weight map can't read a ${fmtShape(x.shape.slice(1))} map`);
  const X = x.data, W = w.data, out = new Float64Array(B);
  for (let b = 0; b < B; b++) { let s = 0; const o = b * m; for (let j = 0; j < m; j++) s += X[o + j] * W[j]; out[b] = s; }
  return result(out, [B], [x, w], (g) => {
    const gx = x.rg ? gradOf(x) : null, gw = w.rg ? gradOf(w) : null;
    for (let b = 0; b < B; b++) {
      const gb = g[b], o = b * m;
      if (gb === 0) continue;
      for (let j = 0; j < m; j++) {
        if (gx) gx[o + j] += gb * W[j];
        if (gw) gw[j] += gb * X[o + j];
      }
    }
  });
}

const convSize = (n, k, pad, stride) => Math.floor((n + 2 * pad - k) / stride) + 1;

// [B, H, W] ⊛ [K, K] → [B, Ho, Wo] (cross-correlation, as every framework calls convolution).
function conv2d(x, k, pad, stride) {
  const [B, H, W] = x.shape, K = k.shape[0];
  const Ho = convSize(H, K, pad, stride), Wo = convSize(W, K, pad, stride);
  if (Ho < 1 || Wo < 1) throw new Error(`A ${K}×${K} kernel doesn't fit a ${H}×${W} map`);
  const X = x.data, Kd = k.data, out = new Float64Array(B * Ho * Wo);
  for (let b = 0; b < B; b++) {
    const xo = b * H * W, oo = b * Ho * Wo;
    for (let oy = 0; oy < Ho; oy++) for (let ox = 0; ox < Wo; ox++) {
      let s = 0;
      for (let ky = 0; ky < K; ky++) {
        const iy = oy * stride - pad + ky;
        if (iy < 0 || iy >= H) continue;
        for (let kx = 0; kx < K; kx++) {
          const ix = ox * stride - pad + kx;
          if (ix >= 0 && ix < W) s += X[xo + iy * W + ix] * Kd[ky * K + kx];
        }
      }
      out[oo + oy * Wo + ox] = s;
    }
  }
  return result(out, [B, Ho, Wo], [x, k], (g) => {
    const gx = x.rg ? gradOf(x) : null, gk = k.rg ? gradOf(k) : null;
    for (let b = 0; b < B; b++) {
      const xo = b * H * W, oo = b * Ho * Wo;
      for (let oy = 0; oy < Ho; oy++) for (let ox = 0; ox < Wo; ox++) {
        const gv = g[oo + oy * Wo + ox];
        if (gv === 0) continue;
        for (let ky = 0; ky < K; ky++) {
          const iy = oy * stride - pad + ky;
          if (iy < 0 || iy >= H) continue;
          for (let kx = 0; kx < K; kx++) {
            const ix = ox * stride - pad + kx;
            if (ix < 0 || ix >= W) continue;
            if (gx) gx[xo + iy * W + ix] += gv * Kd[ky * K + kx];
            if (gk) gk[ky * K + kx] += gv * X[xo + iy * W + ix];
          }
        }
      }
    }
  });
}

// 2×2 pooling with stride 2; an odd edge keeps its last row / column.
function pool2(x, mode) {
  const [B, H, W] = x.shape, Ho = Math.ceil(H / 2), Wo = Math.ceil(W / 2);
  const X = x.data, out = new Float64Array(B * Ho * Wo), arg = new Int32Array(out.length), cnt = new Float64Array(out.length);
  for (let b = 0; b < B; b++) for (let oy = 0; oy < Ho; oy++) for (let ox = 0; ox < Wo; ox++) {
    const o = b * Ho * Wo + oy * Wo + ox;
    let best = -1, s = 0, c = 0;
    for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
      const iy = oy * 2 + dy, ix = ox * 2 + dx;
      if (iy >= H || ix >= W) continue;
      const j = b * H * W + iy * W + ix;
      if (best < 0 || X[j] > X[best]) best = j;
      s += X[j]; c++;
    }
    arg[o] = best; cnt[o] = c;
    out[o] = mode === 'max' ? X[best] : s / c;
  }
  return result(out, [B, Ho, Wo], [x], (g) => {
    const gx = gradOf(x);
    for (let b = 0; b < B; b++) for (let oy = 0; oy < Ho; oy++) for (let ox = 0; ox < Wo; ox++) {
      const o = b * Ho * Wo + oy * Wo + ox;
      if (mode === 'max') { gx[arg[o]] += g[o]; continue; }
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
        const iy = oy * 2 + dy, ix = ox * 2 + dx;
        if (iy < H && ix < W) gx[b * H * W + iy * W + ix] += g[o] / cnt[o];
      }
    }
  });
}

// Resizing a map (the Resize node). Each output row or column is a weighted mix of the input ones
// under a triangle as wide as the step between outputs, so shrinking averages (no dropped lines) and
// growing interpolates. fit: 'stretch' fills the size; 'fit' keeps the proportions and pads with
// zeros; 'crop' keeps them too and cuts off what sticks out.
const FITS = [{ id: 'fit', label: 'Fit inside (pad)' }, { id: 'crop', label: 'Fill (crop)' }, { id: 'stretch', label: 'Stretch' }];
function axisWeights(nIn, nOut, d0, dn, s0, sn) {
  const scale = sn / dn, r = Math.max(1, scale), rows = [];
  for (let i = 0; i < nOut; i++) {
    if (i < d0 || i >= d0 + dn) { rows.push(null); continue; }
    const c = s0 + (i - d0 + 0.5) * scale - 0.5;
    const lo = Math.max(0, Math.ceil(c - r)), hi = Math.min(nIn - 1, Math.floor(c + r)), w = [];
    let sum = 0;
    for (let j = lo; j <= hi; j++) { const v = Math.max(0, 1 - Math.abs(j - c) / r); w.push(v); sum += v; }
    if (sum > 0) rows.push({ from: lo, w: w.map((v) => v / sum) });
    else rows.push({ from: Math.max(0, Math.min(nIn - 1, Math.round(c))), w: [1] });
  }
  return rows;
}
function resizeMap(x, Ho, Wo, fit = 'fit') {
  const [B, H, W] = x.shape;
  if (H === Ho && W === Wo) return x;
  let dh = Ho, dw = Wo, sh = H, sw = W;
  if (fit === 'fit') { const k = Math.min(Ho / H, Wo / W); dh = Math.max(1, Math.round(H * k)); dw = Math.max(1, Math.round(W * k)); }
  else if (fit === 'crop') { const k = Math.max(Ho / H, Wo / W); sh = Ho / k; sw = Wo / k; }
  const rows = axisWeights(H, Ho, Math.floor((Ho - dh) / 2), dh, (H - sh) / 2, sh);
  const cols = axisWeights(W, Wo, Math.floor((Wo - dw) / 2), dw, (W - sw) / 2, sw);
  const mid = new Float64Array(B * Ho * W), out = new Float64Array(B * Ho * Wo), X = x.data;
  for (let b = 0; b < B; b++) {
    for (let i = 0; i < Ho; i++) {
      const r = rows[i], o = (b * Ho + i) * W;
      if (!r) continue;
      for (let k = 0; k < r.w.length; k++) { const w = r.w[k], p = (b * H + r.from + k) * W; for (let j = 0; j < W; j++) mid[o + j] += w * X[p + j]; }
    }
    for (let j = 0; j < Wo; j++) {
      const c = cols[j];
      if (!c) continue;
      for (let i = 0; i < Ho; i++) { const p = (b * Ho + i) * W + c.from; let v = 0; for (let k = 0; k < c.w.length; k++) v += c.w[k] * mid[p + k]; out[(b * Ho + i) * Wo + j] = v; }
    }
  }
  return result(out, [B, Ho, Wo], [x], (g) => {
    const gx = gradOf(x), gm = new Float64Array(B * Ho * W);
    for (let b = 0; b < B; b++) {
      for (let j = 0; j < Wo; j++) {
        const c = cols[j];
        if (!c) continue;
        for (let i = 0; i < Ho; i++) { const p = (b * Ho + i) * W + c.from, v = g[(b * Ho + i) * Wo + j]; for (let k = 0; k < c.w.length; k++) gm[p + k] += c.w[k] * v; }
      }
      for (let i = 0; i < Ho; i++) {
        const r = rows[i], o = (b * Ho + i) * W;
        if (!r) continue;
        for (let k = 0; k < r.w.length; k++) { const w = r.w[k], p = (b * H + r.from + k) * W; for (let j = 0; j < W; j++) gx[p + j] += w * gm[o + j]; }
      }
    }
  });
}

// Piecewise-linear curve through n learnable values on evenly spaced knots over [lo, hi]
// (straight on past the ends). The learnable function of a KAN edge, and the spline activation.
const SPLINE_LO = -3, SPLINE_HI = 3;
function spline(x, c, lo = SPLINE_LO, hi = SPLINE_HI) {
  const n = c.size, h = (hi - lo) / (n - 1), X = x.data, C = c.data;
  const out = new Float64Array(x.size), seg = new Int32Array(x.size), tt = new Float64Array(x.size);
  for (let i = 0; i < x.size; i++) {
    let j = Math.floor((X[i] - lo) / h);
    if (!(j >= 0)) j = 0;
    if (j > n - 2) j = n - 2;
    const t = (X[i] - (lo + j * h)) / h;
    seg[i] = j; tt[i] = t;
    out[i] = C[j] * (1 - t) + C[j + 1] * t;
  }
  return result(out, x.shape, [x, c], (g) => {
    const gx = x.rg ? gradOf(x) : null, gc = c.rg ? gradOf(c) : null;
    for (let i = 0; i < x.size; i++) {
      if (g[i] === 0) continue;
      const j = seg[i], t = tt[i];
      if (gx) gx[i] += g[i] * (C[j + 1] - C[j]) / h;
      if (gc) { gc[j] += g[i] * (1 - t); gc[j + 1] += g[i] * t; }
    }
  });
}
const splineKnots = (n, lo = SPLINE_LO, hi = SPLINE_HI) => Array.from({ length: n }, (_, j) => lo + (j * (hi - lo)) / (n - 1));

// A gate's step: 0 or 1 going forward, the sigmoid's slope going back (a straight-through estimate),
// so a hard on/off decision can still learn.
const hardStep = (z) => unary(z, (v) => (v > 0 ? 1 : 0), (v) => { const s = sigmoidN(v); return s * (1 - s); });

// ── Sequences (the transformer's ops) ────────────────────────────────────────────────────────
// A sequence is [B, T, D]: T positions (tokens) with a D-vector at each. Token ids are [B, T].

// x[…, Din] · W[Din, Dout] (+ b[Dout]) → [… , Dout]: the same dense layer at every position.
function linearLast(x, W, b) {
  const Din = W.shape[0], Dout = W.shape[1], R = x.size / Din;
  if (x.shape[x.shape.length - 1] !== Din || !Number.isInteger(R)) throw new Error(`A ${Din}→${Dout} layer can't read vectors of ${x.shape[x.shape.length - 1]}`);
  const X = x.data, Wd = W.data, Bd = b ? b.data : null, out = new Float64Array(R * Dout);
  for (let r = 0; r < R; r++) {
    const xo = r * Din, oo = r * Dout;
    if (Bd) for (let j = 0; j < Dout; j++) out[oo + j] = Bd[j];
    for (let i = 0; i < Din; i++) {
      const xv = X[xo + i];
      if (xv === 0) continue;
      const wo = i * Dout;
      for (let j = 0; j < Dout; j++) out[oo + j] += xv * Wd[wo + j];
    }
  }
  return result(out, [...x.shape.slice(0, -1), Dout], b ? [x, W, b] : [x, W], (g) => {
    const gx = x.rg ? gradOf(x) : null, gW = W.rg ? gradOf(W) : null, gb = b && b.rg ? gradOf(b) : null;
    for (let r = 0; r < R; r++) {
      const xo = r * Din, oo = r * Dout;
      if (gb) for (let j = 0; j < Dout; j++) gb[j] += g[oo + j];
      for (let i = 0; i < Din; i++) {
        const wo = i * Dout, xv = X[xo + i];
        let s = 0;
        for (let j = 0; j < Dout; j++) {
          const gv = g[oo + j];
          if (gv === 0) continue;
          s += gv * Wd[wo + j];
          if (gW) gW[wo + j] += xv * gv;
        }
        if (gx) gx[xo + i] += s;
      }
    }
  });
}

// Layer normalization over the last dimension, with a learnable gain and shift per feature.
function layerNorm(x, gamma, beta) {
  const D = gamma.size, R = x.size / D, X = x.data, G = gamma.data, Bt = beta.data;
  const out = new Float64Array(x.size), xh = new Float64Array(x.size), inv = new Float64Array(R);
  for (let r = 0; r < R; r++) {
    const o = r * D;
    let m = 0;
    for (let i = 0; i < D; i++) m += X[o + i];
    m /= D;
    let v = 0;
    for (let i = 0; i < D; i++) { const d = X[o + i] - m; v += d * d; }
    const s = 1 / Math.sqrt(v / D + 1e-5);
    inv[r] = s;
    for (let i = 0; i < D; i++) { const h = (X[o + i] - m) * s; xh[o + i] = h; out[o + i] = G[i] * h + Bt[i]; }
  }
  return result(out, x.shape, [x, gamma, beta], (g) => {
    const gx = x.rg ? gradOf(x) : null, gg = gamma.rg ? gradOf(gamma) : null, gbt = beta.rg ? gradOf(beta) : null;
    for (let r = 0; r < R; r++) {
      const o = r * D;
      let s1 = 0, s2 = 0;
      for (let i = 0; i < D; i++) {
        const dh = g[o + i] * G[i];
        s1 += dh; s2 += dh * xh[o + i];
        if (gg) gg[i] += g[o + i] * xh[o + i];
        if (gbt) gbt[i] += g[o + i];
      }
      if (gx) for (let i = 0; i < D; i++) gx[o + i] += (inv[r] / D) * (D * g[o + i] * G[i] - s1 - xh[o + i] * s2);
    }
  });
}

// Scaled dot-product attention, per head: softmax(q·kᵀ/√d) · v. causal: a position only sees itself
// and the positions before it. The weights are kept on the result (.attn) for drawing.
function attend(q, k, v, heads, causal) {
  const [B, T, D] = q.shape, H = heads, dk = D / H, sc = 1 / Math.sqrt(dk);
  const Q = q.data, K = k.data, V = v.data, P = new Float64Array(B * H * T * T), out = new Float64Array(B * T * D);
  for (let b = 0; b < B; b++) for (let h = 0; h < H; h++) {
    const ho = h * dk;
    for (let i = 0; i < T; i++) {
      const po = ((b * H + h) * T + i) * T, qi = (b * T + i) * D + ho, last = causal ? i : T - 1;
      let m = -Infinity;
      for (let j = 0; j <= last; j++) {
        const kj = (b * T + j) * D + ho;
        let s = 0;
        for (let d = 0; d < dk; d++) s += Q[qi + d] * K[kj + d];
        s *= sc; P[po + j] = s;
        if (s > m) m = s;
      }
      let z = 0;
      for (let j = 0; j <= last; j++) { const e = Math.exp(P[po + j] - m); P[po + j] = e; z += e; }
      for (let j = 0; j <= last; j++) {
        const p = (P[po + j] /= z), vj = (b * T + j) * D + ho;
        for (let d = 0; d < dk; d++) out[qi + d] += p * V[vj + d];
      }
    }
  }
  const t = result(out, [B, T, D], [q, k, v], (g) => {
    const gq = q.rg ? gradOf(q) : null, gk = k.rg ? gradOf(k) : null, gv = v.rg ? gradOf(v) : null;
    const dP = new Float64Array(T);
    for (let b = 0; b < B; b++) for (let h = 0; h < H; h++) {
      const ho = h * dk;
      for (let i = 0; i < T; i++) {
        const po = ((b * H + h) * T + i) * T, qi = (b * T + i) * D + ho, last = causal ? i : T - 1;
        let dot = 0;
        for (let j = 0; j <= last; j++) {
          const vj = (b * T + j) * D + ho, p = P[po + j];
          let s = 0;
          for (let d = 0; d < dk; d++) { s += g[qi + d] * V[vj + d]; if (gv) gv[vj + d] += p * g[qi + d]; }
          dP[j] = s; dot += p * s;
        }
        for (let j = 0; j <= last; j++) {
          const dS = P[po + j] * (dP[j] - dot) * sc;
          if (dS === 0) continue;
          const kj = (b * T + j) * D + ho;
          for (let d = 0; d < dk; d++) { if (gq) gq[qi + d] += dS * K[kj + d]; if (gk) gk[kj + d] += dS * Q[qi + d]; }
        }
      }
    }
  });
  t.attn = { P, H, T };
  return t;
}

// Token ids [B, T] → vectors [B, T, D]: a row of E per token, plus a position's row of pos (if any).
function embedTokens(tok, E, pos) {
  const [B, T] = tok.shape, V = E.shape[0], D = E.shape[1], Td = tok.data, Ed = E.data, Pd = pos ? pos.data : null, Tp = pos ? pos.shape[0] : 0;
  const out = new Float64Array(B * T * D), ids = new Int32Array(B * T);
  for (let i = 0; i < B * T; i++) {
    const id = Td[i] | 0, t = i % T, o = i * D;
    ids[i] = id >= 0 && id < V ? id : -1;
    if (ids[i] >= 0) for (let d = 0; d < D; d++) out[o + d] = Ed[ids[i] * D + d];
    if (Pd && t < Tp) for (let d = 0; d < D; d++) out[o + d] += Pd[t * D + d];
  }
  return result(out, [B, T, D], pos ? [E, pos] : [E], (g) => {
    const gE = E.rg ? gradOf(E) : null, gP = pos && pos.rg ? gradOf(pos) : null;
    for (let i = 0; i < B * T; i++) {
      const o = i * D, t = i % T;
      if (gE && ids[i] >= 0) for (let d = 0; d < D; d++) gE[ids[i] * D + d] += g[o + d];
      if (gP && t < Tp) for (let d = 0; d < D; d++) gP[t * D + d] += g[o + d];
    }
  });
}

// Fixed sine / cosine position vectors (the original transformer's), as a constant [T, D].
function sinusoid(T, D) {
  const d = new Float64Array(T * D);
  for (let t = 0; t < T; t++) for (let i = 0; i < D; i++) {
    const f = Math.pow(10000, -(2 * Math.floor(i / 2)) / D);
    d[t * D + i] = i % 2 ? Math.cos(t * f) : Math.sin(t * f);
  }
  return new Tensor(d, [T, D]);
}

// Softmax over the last dimension, as plain numbers (for drawing and sampling).
function softmaxLast(z) {
  const V = z.shape[z.shape.length - 1], R = z.size / V, Z = z.data, p = new Float64Array(z.size);
  for (let r = 0; r < R; r++) {
    const o = r * V;
    let m = -Infinity, s = 0;
    for (let j = 0; j < V; j++) if (Z[o + j] > m) m = Z[o + j];
    for (let j = 0; j < V; j++) { p[o + j] = Math.exp(Z[o + j] - m); s += p[o + j]; }
    for (let j = 0; j < V; j++) p[o + j] /= s;
  }
  return p;
}

// ── Losses ──────────────────────────────────────────────────────────────────────────────────
const at = (t, i) => (t.size === 1 ? t.data[0] : t.data[i]);

// Mean squared error of a [B] prediction against B targets.
function mse(pred, target) {
  const B = target.length;
  let s = 0;
  for (let i = 0; i < B; i++) { const d = at(pred, i) - target[i]; s += d * d; }
  return result(Float64Array.of(s / B), [1], [pred], (g) => {
    const gp = gradOf(pred);
    for (let i = 0; i < B; i++) gp[pred.size === 1 ? 0 : i] += (g[0] * 2 * (at(pred, i) - target[i])) / B;
  });
}

// Mean squared error of k [B] predictions against k target arrays, each term weighted by
// weights[j][i] when given (0 leaves it out): the mean over what counts. An agent learns this way
// from the one action it took (weight 1 there, 0 for the others).
function mseMulti(preds, targets, weights) {
  const k = preds.length, B = targets[0].length;
  let s = 0, n = 0;
  for (let j = 0; j < k; j++) {
    const p = preds[j], t = targets[j], w = weights && weights[j];
    for (let i = 0; i < B; i++) { const wi = w ? w[i] : 1; if (!wi) continue; const d = at(p, i) - t[i]; s += wi * d * d; n += wi; }
  }
  const inv = n ? 1 / n : 0;
  return result(Float64Array.of(s * inv), [1], preds, (g) => {
    for (let j = 0; j < k; j++) {
      const p = preds[j];
      if (!p.rg) continue;
      const gp = gradOf(p), t = targets[j], w = weights && weights[j];
      for (let i = 0; i < B; i++) { const wi = w ? w[i] : 1; if (wi) gp[p.size === 1 ? 0 : i] += g[0] * 2 * wi * (at(p, i) - t[i]) * inv; }
    }
  });
}

// Binary cross-entropy of a logit against 0/1 labels.
function bceLogits(z, labels) {
  const B = labels.length;
  let s = 0;
  for (let i = 0; i < B; i++) { const v = at(z, i); s += Math.max(v, 0) - v * labels[i] + Math.log1p(Math.exp(-Math.abs(v))); }
  return result(Float64Array.of(s / B), [1], [z], (g) => {
    const gz = gradOf(z);
    for (let i = 0; i < B; i++) gz[z.size === 1 ? 0 : i] += (g[0] * (sigmoidN(at(z, i)) - labels[i])) / B;
  });
}

// Softmax cross-entropy: one [B] logit per class.
function softmaxProbs(zs, i) {
  let m = -Infinity;
  for (const z of zs) m = Math.max(m, at(z, i));
  const e = zs.map((z) => Math.exp(at(z, i) - m)), s = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / s);
}
function softmaxCE(zs, labels) {
  const B = labels.length, probs = [];
  let s = 0;
  for (let i = 0; i < B; i++) {
    const p = softmaxProbs(zs, i);
    probs.push(p);
    s -= Math.log(Math.max(p[labels[i]], 1e-12));
  }
  return result(Float64Array.of(s / B), [1], zs, (g) => {
    zs.forEach((z, k) => {
      if (!z.rg) return;
      const gz = gradOf(z);
      for (let i = 0; i < B; i++) gz[z.size === 1 ? 0 : i] += (g[0] * (probs[i][k] - (labels[i] === k ? 1 : 0))) / B;
    });
  });
}

// Next-token cross-entropy: logits [B, T, V] against B·T target ids, where -1 means "not
// counted" (the prompt half of a puzzle, say). The mean over the counted positions.
function seqCE(z, targets) {
  const V = z.shape[z.shape.length - 1], R = z.size / V, P = softmaxLast(z);
  let n = 0, s = 0;
  for (let r = 0; r < R; r++) { const t = targets[r]; if (t < 0 || t >= V) continue; n++; s -= Math.log(Math.max(P[r * V + t], 1e-12)); }
  const k = n ? 1 / n : 0;
  const out = result(Float64Array.of(s * k), [1], [z], (g) => {
    const gz = gradOf(z), gv = g[0] * k;
    for (let r = 0; r < R; r++) {
      const t = targets[r];
      if (t < 0 || t >= V) continue;
      for (let j = 0; j < V; j++) gz[r * V + j] += gv * (P[r * V + j] - (j === t ? 1 : 0));
    }
  });
  out.probs = P;
  return out;
}

// ── Formulas ────────────────────────────────────────────────────────────────────────────────
// A formula is arithmetic over the node's inputs (x, or x1…x9), numbers, pi and e, and the
// functions in FORMULA_FNS. Every other name is a learnable parameter: "m*x + b" learns m and b.
const FORMULA_FNS = {
  sin: 1, cos: 1, tan: 1, exp: 1, log: 1, ln: 1, sqrt: 1, abs: 1, tanh: 1, sigmoid: 1, relu: 1,
  softplus: 1, gelu: 1, silu: 1, swish: 1, sinh: 1, cosh: 1, gaussian: 1, min: 2, max: 2, pow: 2,
};
const FORMULA_CONSTS = { pi: Math.PI, e: Math.E };
const MAX_FORMULA = 300, MAX_FORMULA_PARAMS = 12, MAX_FORMULA_DEPTH = 40;
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function tokenize(src) {
  const toks = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\n') { i++; continue; }
    const num = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) { toks.push({ k: 'num', v: Number(num[0]), at: i }); i += num[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) { toks.push({ k: 'id', v: id[0], at: i }); i += id[0].length; continue; }
    if ('+-*/^(),'.includes(c)) { toks.push({ k: c, at: i }); i++; continue; }
    if (c === '·' || c === '×') { toks.push({ k: '*', at: i }); i++; continue; }
    throw new Error(`Unexpected “${c}” at position ${i + 1}`);
  }
  return toks;
}

// → { ast, params: [names], inputs: [names] }. Throws with a message for the user.
function parseFormula(src, inputNames) {
  if (typeof src !== 'string' || !src.trim()) throw new Error('Type a formula, such as m*x + b');
  if (src.length > MAX_FORMULA) throw new Error(`A formula can be at most ${MAX_FORMULA} characters`);
  const toks = tokenize(src), params = [], inputs = [];
  let p = 0;
  const peek = () => toks[p];
  const want = (k) => {
    const t = toks[p];
    if (!t || t.k !== k) throw new Error(t ? `Expected “${k}” at position ${t.at + 1}` : `Expected “${k}” at the end`);
    p++;
    return t;
  };
  const guard = (d) => { if (d > MAX_FORMULA_DEPTH) throw new Error('The formula is nested too deeply'); };
  const expr = (d) => {
    guard(d);
    let a = term(d + 1);
    while (peek() && (peek().k === '+' || peek().k === '-')) { const op = toks[p++].k; a = { t: 'bin', op, a, b: term(d + 1) }; }
    return a;
  };
  const term = (d) => {
    guard(d);
    let a = unaryE(d + 1);
    while (peek() && (peek().k === '*' || peek().k === '/')) { const op = toks[p++].k; a = { t: 'bin', op, a, b: unaryE(d + 1) }; }
    return a;
  };
  const unaryE = (d) => {
    guard(d);
    if (peek() && peek().k === '-') { p++; return { t: 'neg', a: unaryE(d + 1) }; }
    if (peek() && peek().k === '+') { p++; return unaryE(d + 1); }
    return power(d + 1);
  };
  const power = (d) => {
    guard(d);
    const base = primary(d + 1);
    if (peek() && peek().k === '^') { p++; return { t: 'bin', op: '^', a: base, b: unaryE(d + 1) }; }
    return base;
  };
  const primary = (d) => {
    guard(d);
    const t = toks[p];
    if (!t) throw new Error('The formula ends too early');
    if (t.k === 'num') { p++; return { t: 'num', v: t.v }; }
    if (t.k === '(') { p++; const e = expr(d + 1); want(')'); return e; }
    if (t.k === 'id') {
      p++;
      const name = t.v;
      if (peek() && peek().k === '(') {
        const arity = own(FORMULA_FNS, name) ? FORMULA_FNS[name] : 0;
        if (!arity) throw new Error(`“${name}” isn't a function here. Try sin, exp, tanh, relu, max…`);
        p++;
        const args = [expr(d + 1)];
        while (peek() && peek().k === ',') { p++; args.push(expr(d + 1)); }
        want(')');
        if (args.length !== arity) throw new Error(`${name}() takes ${arity} argument${arity > 1 ? 's' : ''}`);
        return { t: 'call', fn: name, args };
      }
      if (inputNames.includes(name)) { if (!inputs.includes(name)) inputs.push(name); return { t: 'in', name }; }
      if (own(FORMULA_CONSTS, name)) return { t: 'num', v: FORMULA_CONSTS[name] };
      if (own(FORMULA_FNS, name)) throw new Error(`${name} needs brackets: ${name}(…)`);
      if (!params.includes(name)) {
        if (params.length >= MAX_FORMULA_PARAMS) throw new Error(`At most ${MAX_FORMULA_PARAMS} parameters`);
        params.push(name);
      }
      return { t: 'param', name };
    }
    throw new Error(`Unexpected “${t.k}” at position ${t.at + 1}`);
  };
  const ast = expr(0);
  if (p < toks.length) throw new Error(`Unexpected “${toks[p].k === 'id' || toks[p].k === 'num' ? toks[p].v : toks[p].k}” at position ${toks[p].at + 1}`);
  return { ast, params, inputs };
}

const FORMULA_CALLS = {
  sin: F.sin, cos: F.cos, tan: F.tan, exp: F.exp, log: F.log, ln: F.log, sqrt: F.sqrt, abs: F.abs,
  tanh: F.tanh, sigmoid: F.sigmoid, relu: F.relu, softplus: F.softplus, gelu: F.gelu, silu: F.silu,
  swish: F.silu, sinh: F.sinh, cosh: F.cosh, gaussian: F.gaussian,
  min: (a, b) => min2(a, b), max: (a, b) => max2(a, b), pow: (a, b) => pow(a, b),
};

function evalFormula(ast, inputs, params) {
  const go = (n) => {
    switch (n.t) {
      case 'num': return scalar(n.v);
      case 'in': return own(inputs, n.name) ? inputs[n.name] : scalar(0);
      case 'param': return own(params, n.name) ? params[n.name] : scalar(0);
      case 'neg': return neg(go(n.a));
      case 'call': return FORMULA_CALLS[n.fn](...n.args.map(go));
      case 'bin': {
        const a = go(n.a), b = go(n.b);
        if (n.op === '+') return add(a, b);
        if (n.op === '-') return sub(a, b);
        if (n.op === '*') return mul(a, b);
        if (n.op === '/') return div(a, b);
        return pow(a, b);
      }
      default: throw new Error('Bad formula');
    }
  };
  return go(ast);
}

// ── Activations ─────────────────────────────────────────────────────────────────────────────
// group: basic (fixed), trainable (learnable parameters), gated (two weighted sums: a value z
// and a gate g, out = φ(g)·z) or custom (a formula in z).
const PAU_INIT = { p0: 0.0218, p1: 0.5, p2: 0.596, p3: 0.0932, q1: 0, q2: 0.6 };
const ACTIVATIONS = [
  { id: 'linear', label: 'Linear', group: 'basic', math: 'z' },
  { id: 'relu', label: 'ReLU', group: 'basic', math: 'max(0, z)' },
  { id: 'leaky', label: 'Leaky ReLU', group: 'basic', math: 'z > 0 ? z : 0.01z' },
  { id: 'elu', label: 'ELU', group: 'basic', math: 'z > 0 ? z : eᶻ − 1' },
  { id: 'selu', label: 'SELU', group: 'basic', math: 'λ·ELU_α(z)' },
  { id: 'gelu', label: 'GELU', group: 'basic', math: 'z·Φ(z)' },
  { id: 'silu', label: 'SiLU / Swish', group: 'basic', math: 'z·σ(z)' },
  { id: 'mish', label: 'Mish', group: 'basic', math: 'z·tanh(softplus(z))' },
  { id: 'sigmoid', label: 'Sigmoid', group: 'basic', math: 'σ(z)' },
  { id: 'tanh', label: 'Tanh', group: 'basic', math: 'tanh(z)' },
  { id: 'softplus', label: 'Softplus', group: 'basic', math: 'log(1 + eᶻ)' },
  { id: 'softsign', label: 'Softsign', group: 'basic', math: 'z / (1 + |z|)' },
  { id: 'hardtanh', label: 'Hard tanh', group: 'basic', math: 'clip(z, −1, 1)' },
  { id: 'sin', label: 'Sine', group: 'basic', math: 'sin(z)' },
  { id: 'gaussian', label: 'Gaussian', group: 'basic', math: 'e^(−z²)' },
  { id: 'square', label: 'Square', group: 'basic', math: 'z²' },
  { id: 'abs', label: 'Absolute', group: 'basic', math: '|z|' },
  { id: 'prelu', label: 'PReLU', group: 'trainable', math: 'z > 0 ? z : a·z', params: [{ name: 'a', init: 0.25 }] },
  { id: 'swishb', label: 'Swish-β', group: 'trainable', math: 'z·σ(β·z)', params: [{ name: 'beta', label: 'β', init: 1 }] },
  { id: 'stanh', label: 'Scaled tanh', group: 'trainable', math: 'a·tanh(b·z)', params: [{ name: 'a', init: 1 }, { name: 'b', init: 1 }] },
  { id: 'lsine', label: 'Learnable sine', group: 'trainable', math: 'a·sin(ω·z + φ)', params: [{ name: 'a', init: 1 }, { name: 'w', label: 'ω', init: 1 }, { name: 'p', label: 'φ', init: 0 }] },
  { id: 'poly', label: 'Polynomial', group: 'trainable', math: 'c₀ + c₁z + c₂z² + c₃z³', params: [{ name: 'c0', label: 'c₀', init: 0 }, { name: 'c1', label: 'c₁', init: 1 }, { name: 'c2', label: 'c₂', init: 0 }, { name: 'c3', label: 'c₃', init: 0 }] },
  { id: 'pau', label: 'Rational (PAU)', group: 'trainable', math: '(p₀+p₁z+p₂z²+p₃z³) / (1+|q₁z+q₂z²|)', params: ['p0', 'p1', 'p2', 'p3', 'q1', 'q2'].map((name) => ({ name, label: name[0] + '₀₁₂₃'[+name[1]], init: PAU_INIT[name] })) },
  { id: 'spline', label: 'Spline (KAN-style)', group: 'trainable', math: 'piecewise-linear through 9 learnable points', params: [{ name: 'c', label: 'points', knots: 9 }] },
  { id: 'formula', label: 'Formula…', group: 'custom', math: 'your formula in z' },
  { id: 'glu', label: 'GLU', group: 'gated', math: 'σ(g)·z', gate: (g) => F.sigmoid(g) },
  { id: 'reglu', label: 'ReGLU', group: 'gated', math: 'ReLU(g)·z', gate: (g) => F.relu(g) },
  { id: 'geglu', label: 'GEGLU', group: 'gated', math: 'GELU(g)·z', gate: (g) => F.gelu(g) },
  { id: 'swiglu', label: 'SwiGLU', group: 'gated', math: 'Swish(g)·z', gate: (g) => F.silu(g) },
  { id: 'swiglub', label: 'SwiGLU-β', group: 'gated', math: 'g·σ(β·g)·z', params: [{ name: 'beta', label: 'β', init: 1 }], gate: (g, P) => swishBeta(g, P.beta) },
  { id: 'bilinear', label: 'Bilinear', group: 'gated', math: 'g·z', gate: (g) => g },
];
const ACT = Object.fromEntries(ACTIVATIONS.map((a) => [a.id, a]));

const prelu = (x, a) => binary(x, a, (v, k) => (v > 0 ? v : k * v), (v, k) => (v > 0 ? 1 : k), (v) => (v > 0 ? 0 : v));
const swishBeta = (x, b) => binary(x, b, (v, k) => v * sigmoidN(k * v),
  (v, k) => { const s = sigmoidN(k * v); return s + k * v * s * (1 - s); },
  (v, k) => { const s = sigmoidN(k * v); return v * v * s * (1 - s); });
const horner = (x, cs) => cs.slice(1).reduce((acc, c) => add(mul(acc, x), c), cs[0]);

// The node's activation applied to z. P holds its parameter tensors by name; formula is the
// parsed formula for 'formula'.
function activate(id, z, P, formula) {
  switch (id) {
    case 'prelu': return prelu(z, P.a);
    case 'swishb': return swishBeta(z, P.beta);
    case 'stanh': return mul(P.a, F.tanh(mul(P.b, z)));
    case 'lsine': return mul(P.a, F.sin(add(mul(P.w, z), P.p)));
    case 'poly': return horner(z, [P.c3, P.c2, P.c1, P.c0]);
    case 'pau': {
      const num = horner(z, [P.p3, P.p2, P.p1, P.p0]);
      const den = add(scalar(1), F.abs(mul(add(mul(P.q2, z), P.q1), z)));
      return div(num, den);
    }
    case 'spline': return spline(z, P.c);
    case 'formula': return formula ? evalFormula(formula.ast, Object.assign(Object.create(null), { z, x: z }), P) : z;
    case 'linear': return z;
    default: {
      const f = F[id];
      return f ? f(z) : z;
    }
  }
}

// ── Edge functions ──────────────────────────────────────────────────────────────────────────
// What an edge into a neuron does to its value. map: true means it can read a feature map (a
// weight per pixel).
const EDGE_FNS = [
  { id: 'linear', label: 'Linear', math: 'w·x', map: true },
  { id: 'affine', label: 'Affine', math: 'w·x + b' },
  { id: 'identity', label: 'Identity', math: 'x' },
  { id: 'poly', label: 'Polynomial', math: 'c₁x + c₂x² + c₃x³' },
  { id: 'sine', label: 'Sine', math: 'a·sin(ω·x + φ)' },
  { id: 'rbf', label: 'Gaussian bump', math: 'a·e^(−((x−μ)/s)²)' },
  { id: 'spline', label: 'Spline (KAN)', math: 'piecewise-linear, learnable points' },
  { id: 'formula', label: 'Formula…', math: 'your formula in x' },
];
const EDGE_FN = Object.fromEntries(EDGE_FNS.map((f) => [f.id, f]));

function edgeApply(fn, x, P, formula, isMap) {
  switch (fn) {
    case 'linear': return isMap ? dotMap(x, P.w) : mul(x, P.w);
    case 'affine': return add(mul(x, P.w), P.b);
    case 'identity': return x;
    case 'poly': return mul(horner(x, [P.c3, P.c2, P.c1]), x);
    case 'sine': return mul(P.a, F.sin(add(mul(P.w, x), P.p)));
    case 'rbf': { const u = div(sub(x, P.mu), P.s); return mul(P.a, F.gaussian(u)); }
    case 'spline': return spline(x, P.c);
    case 'formula': return formula ? evalFormula(formula.ast, Object.assign(Object.create(null), { x }), P) : x;
    default: return x;
  }
}

// ── Node types ──────────────────────────────────────────────────────────────────────────────
// input: a dataset feature. loader: the user's own dataset, written in code (its x; see "Your own
// data" below). resize: a map in another size. neuron: edge functions → aggregate → + bias → activation.
// conv: one learnable kernel slice per incoming map (a k×k×C kernel) → sum → + bias → activation.
// pool: 2×2 max / mean. gpool: a whole map → one number. formula: any formula of its inputs.
// gate: g = σ(Σ wᵢcᵢ + c) of its condition inputs (bottom port). Outside a loop it lets its value
// (top port) through by g; inside a loop it decides, sample by sample, whether the loop runs again.
// embed, attention, dense, norm: the parts of a transformer, on sequences [T, D].
// add: adds its inputs up (a residual connection), whatever their shape.
// output: the prediction, where the loss is measured. plot: draws what it's connected to.
// note: text.
const NODE_TYPES = ['input', 'loader', 'resize', 'neuron', 'conv', 'pool', 'gpool', 'formula', 'gate', 'embed', 'attention', 'dense', 'norm', 'add', 'latent', 'output', 'plot', 'note'];
const COMPUTE = new Set(['input', 'loader', 'resize', 'neuron', 'conv', 'pool', 'gpool', 'formula', 'gate', 'embed', 'attention', 'dense', 'norm', 'add', 'latent', 'output']);
// Nodes with two in-ports: an edge with cfg.port 'if' goes to the lower one (a gate's conditions,
// a latent loss's targets).
const TWO_PORTS = new Set(['gate', 'latent']);
const AGGREGATES = [
  { id: 'sum', label: 'Sum  Σ' }, { id: 'mean', label: 'Mean' }, { id: 'product', label: 'Product  Π' },
  { id: 'max', label: 'Max' }, { id: 'min', label: 'Min' },
];

// What an edge into this node is: 'fn' (an edge function), 'kernel' (a conv slice), 'cond' (a
// gate's condition, a weight), 'probe' (into a plot) or 'wire' (passes the value as it is).
const edgeRole = (targetType, edge) => (targetType === 'neuron' ? 'fn' : targetType === 'conv' ? 'kernel' : targetType === 'plot' ? 'probe'
  : targetType === 'gate' && edge && (edge.cfg || {}).port === 'if' ? 'cond'
  : targetType === 'latent' ? (edge && (edge.cfg || {}).port === 'if' ? 'target' : 'prediction') : 'wire');
const MAX_PASSES = 20, DEFAULT_PASSES = 4;

// ── Datasets ────────────────────────────────────────────────────────────────────────────────
// A problem is a kind of data. The built-in datasets are generated here; 'remote' ones are
// downloaded (main.js, checked against the sha256 below) and 'custom' ones read from the user's
// files, then parsed here into a source that makeData turns into the same shape as the rest.
const DOMAIN = [-3, 3];
const IMG = 8;
const PROBLEMS = [
  { id: 'regression', label: 'Curve', title: 'Regression: fit y = f(x)', kind: '1d', task: 'regression', n: 100 },
  { id: 'classify', label: 'Points', title: 'Classification of points in the plane', kind: '2d', task: 'classify', n: 240 },
  { id: 'image', label: 'Images', title: 'Image classification', kind: 'image', task: 'classify', n: 300 },
  { id: 'table', label: 'Tables', title: 'Tables: rows of numbers (CSV, spreadsheets, NumPy)', kind: 'table', task: 'auto', n: 400 },
  { id: 'text', label: 'Text', title: 'Text: predict the next character', kind: 'text', task: 'text', n: 2000 },
  { id: 'code', label: 'Code', title: 'Your own data: a Data loader node, written in JavaScript', kind: 'table', task: 'auto', n: 1000 },
];
const PROBLEM = Object.fromEntries(PROBLEMS.map((p) => [p.id, p]));
const DIGIT_NAMES = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
const DATASETS = {
  regression: [
    { id: 'line', label: 'Line', math: 'y = 0.6x + 0.4', f: (x) => 0.6 * x + 0.4 },
    { id: 'sine', label: 'Sine', math: 'y = sin(1.5x)', f: (x) => Math.sin(1.5 * x) },
    { id: 'parabola', label: 'Parabola', math: 'y = 0.3x² − 1', f: (x) => 0.3 * x * x - 1 },
    { id: 'abs', label: 'V shape', math: 'y = 0.6|x| − 0.8', f: (x) => 0.6 * Math.abs(x) - 0.8 },
    { id: 'step', label: 'Step', math: 'y = ±0.8', f: (x) => (x < 0 ? -0.8 : 0.8) },
    { id: 'wave', label: 'Damped wave', math: 'y = sin(3x)·e^(−x²/4)', f: (x) => Math.sin(3 * x) * Math.exp(-x * x / 4) },
  ],
  classify: [
    { id: 'circle', label: 'Circle', classes: 2 },
    { id: 'xor', label: 'XOR', classes: 2 },
    { id: 'gauss', label: 'Two blobs', classes: 2 },
    { id: 'moons', label: 'Moons', classes: 2 },
    { id: 'spiral', label: 'Spiral', classes: 2 },
    { id: 'blobs3', label: 'Three blobs', classes: 3 },
    { id: 'spiral3', label: 'Three arms', classes: 3 },
  ],
  image: [
    { id: 'bars', label: 'Bars', classes: 2, names: ['horizontal', 'vertical'] },
    { id: 'shapes', label: 'Shapes', classes: 3, names: ['plus', 'box', 'cross'] },
    { id: 'digits', label: 'Digits 0–4', classes: 5, names: ['0', '1', '2', '3', '4'] },
    { id: 'mnist', label: 'MNIST', remote: true, math: 'Keras MNIST: 70,000 handwritten digits, 28×28' },
    { id: 'fashion', label: 'Fashion', remote: true, math: 'Keras Fashion-MNIST: 70,000 clothing photos, 28×28' },
    { id: 'file', label: 'Your images', custom: true, math: 'A folder with a subfolder of images per class, or a .npz file' },
  ],
  table: [
    { id: 'prices', label: 'Prices', math: 'Made-up house prices from size, rooms, age and distance (regression)' },
    { id: 'fruit', label: 'Fruit', math: 'Made-up fruit measurements, four kinds (classification)' },
    { id: 'housing', label: 'California', remote: true, math: 'California housing (1990 census): median house value of 20,640 districts' },
    { id: 'file', label: 'Your table', custom: true, math: 'A CSV, TSV, JSON, Excel (.xlsx), NumPy (.npz) or SQLite (.db) file' },
  ],
  text: [
    { id: 'tales', label: 'Tales', math: 'Little made-up stories from a small grammar' },
    { id: 'verse', label: 'Verse', math: 'A short poem to learn by heart' },
    { id: 'reverse', label: 'Reverse', math: 'abcde>edcba: write the letters backwards' },
    { id: 'file', label: 'Your text', custom: true, math: 'Any text file' },
  ],
  code: [{ id: 'loader', label: 'Data loader', custom: true, math: 'A Dataset class in JavaScript: init() and index(i)' }],
};

// Downloads. Keras's own bucket sends no CORS header, so a browser can't read it; these are
// copies of the same files on GitHub (which does), pinned to a commit and checked by sha256.
// MNIST (Yann LeCun, Corinna Cortes, Christopher Burges; CC BY-SA 3.0), Fashion-MNIST (Zalando
// Research; MIT), California housing (StatLib, via Aurélien Géron's handson-ml2; Apache 2.0).
// testing/scripts/check-nn-builder-datasets.mjs downloads them and checks these values.
const GH = 'https://raw.githubusercontent.com';
const MNIST_BASE = `${GH}/fgnt/mnist/ae608a02b796c9ee908c082585a5f006fe05258e`;
const FASHION_BASE = `${GH}/zalandoresearch/fashion-mnist/b2617bb6d3ffa2e429640350f613e3291e10b141/data/fashion`;
const REMOTE = {
  mnist: {
    label: 'MNIST', kind: 'idx', classNames: DIGIT_NAMES,
    files: {
      trainX: { url: `${MNIST_BASE}/train-images-idx3-ubyte.gz`, size: 9912422, sha256: '440fcabf73cc546fa21475e81ea370265605f56be210a4024d2ca8f203523609' },
      trainY: { url: `${MNIST_BASE}/train-labels-idx1-ubyte.gz`, size: 28881, sha256: '3552534a0a558bbed6aed32b30c495cca23d567ec52cac8be1a0730e8010255c' },
      testX: { url: `${MNIST_BASE}/t10k-images-idx3-ubyte.gz`, size: 1648877, sha256: '8d422c7b0a1c1c79245a5bcf07fe86e33eeafee792b84584aec276f5a2dbc4e6' },
      testY: { url: `${MNIST_BASE}/t10k-labels-idx1-ubyte.gz`, size: 4542, sha256: 'f7ae60f92e00ec6debd23a6088c31dbd2371eca3ffa0defaefb259924204aec6' },
    },
  },
  fashion: {
    label: 'Fashion-MNIST', kind: 'idx', classNames: ['T-shirt', 'Trouser', 'Pullover', 'Dress', 'Coat', 'Sandal', 'Shirt', 'Sneaker', 'Bag', 'Boot'],
    files: {
      trainX: { url: `${FASHION_BASE}/train-images-idx3-ubyte.gz`, size: 26421880, sha256: '3aede38d61863908ad78613f6a32ed271626dd12800ba2636569512369268a84' },
      trainY: { url: `${FASHION_BASE}/train-labels-idx1-ubyte.gz`, size: 29515, sha256: 'a04f17134ac03560a47e3764e11b92fc97de4d1bfaf8ba1a3aa29af54cc90845' },
      testX: { url: `${FASHION_BASE}/t10k-images-idx3-ubyte.gz`, size: 4422102, sha256: '346e55b948d973a97e58d2351dde16a484bd415d4595297633bb08f03db6a073' },
      testY: { url: `${FASHION_BASE}/t10k-labels-idx1-ubyte.gz`, size: 5148, sha256: '67da17c76eaffca5446c3361aaab5c3cd6d1c2608764d35dfb1850b086bf8dd5' },
    },
  },
  housing: {
    label: 'California housing', kind: 'csv', target: 'median_house_value',
    files: {
      csv: { url: `${GH}/ageron/handson-ml2/7b7e23e7267356f8355580877eff98c43cda1bd0/datasets/housing/housing.csv`, size: 1423529, sha256: '8a3727f4cf54ac1a327f69b1d5b4db54c5834ea81c6e4efc0d163300022a685e' },
    },
  },
};

// The features of the generated problems. A feature: { id, label, kind (its problem's kind),
// type: 'num' | 'map' | 'tokens', f(raw, i) for a number }.
const FEATURES = [
  { id: 'x', label: 'x', kind: '1d', type: 'num', f: (r, i) => r.x[i] },
  { id: 'x^2', label: 'x²', kind: '1d', type: 'num', f: (r, i) => r.x[i] * r.x[i] },
  { id: 'x^3', label: 'x³', kind: '1d', type: 'num', f: (r, i) => r.x[i] ** 3 / 3 },
  { id: 'sin(x)', label: 'sin(x)', kind: '1d', type: 'num', f: (r, i) => Math.sin(r.x[i]) },
  { id: 'cos(x)', label: 'cos(x)', kind: '1d', type: 'num', f: (r, i) => Math.cos(r.x[i]) },
  { id: 'x1', label: 'x₁', kind: '2d', type: 'num', f: (r, i) => r.x1[i] },
  { id: 'x2', label: 'x₂', kind: '2d', type: 'num', f: (r, i) => r.x2[i] },
  { id: 'x1^2', label: 'x₁²', kind: '2d', type: 'num', f: (r, i) => r.x1[i] * r.x1[i] },
  { id: 'x2^2', label: 'x₂²', kind: '2d', type: 'num', f: (r, i) => r.x2[i] * r.x2[i] },
  { id: 'x1*x2', label: 'x₁x₂', kind: '2d', type: 'num', f: (r, i) => r.x1[i] * r.x2[i] },
  { id: 'sin(x1)', label: 'sin(x₁)', kind: '2d', type: 'num', f: (r, i) => Math.sin(r.x1[i]) },
  { id: 'sin(x2)', label: 'sin(x₂)', kind: '2d', type: 'num', f: (r, i) => Math.sin(r.x2[i]) },
  { id: 'image', label: 'Image', kind: 'image', type: 'map' },
  // Two views for self-supervised learning (JEPA): the image with one quarter blanked out, and
  // which quarter that is (a 2×2 map). A new quarter is drawn for every sample of every training
  // batch; measuring and drawing use a fixed one per sample. extra: not one of a new network's inputs.
  { id: 'masked', label: 'Image, a quarter hidden', kind: 'image', type: 'map', extra: true },
  { id: 'hidden', label: 'Which quarter is hidden', kind: 'image', type: 'map', extra: true, quarters: true },
  { id: 'tokens', label: 'Text', kind: 'text', type: 'tokens' },
];
const FEATURE = Object.fromEntries(FEATURES.map((f) => [f.id, f]));
const featureMap = (kind) => new Map(FEATURES.filter((f) => f.kind === kind).map((f) => [f.id, f]));

const DIGITS = [
  ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
];

function drawImage(id, c, rng) {
  const img = new Float64Array(IMG * IMG);
  const ink = () => 0.75 + 0.25 * rng();
  const set = (y, x) => { if (y >= 0 && y < IMG && x >= 0 && x < IMG) img[y * IMG + x] = ink(); };
  if (id === 'bars') {
    const len = 5 + rng.int(4), start = rng.int(IMG - len + 1), at = rng.int(IMG);
    for (let i = start; i < start + len; i++) (c === 0 ? set(at, i) : set(i, at));
  } else if (id === 'shapes') {
    const size = 5, oy = rng.int(IMG - size + 1), ox = rng.int(IMG - size + 1), m = 2;
    for (let i = 0; i < size; i++) {
      if (c === 0) { set(oy + m, ox + i); set(oy + i, ox + m); }
      else if (c === 1) { set(oy, ox + i); set(oy + size - 1, ox + i); set(oy + i, ox); set(oy + i, ox + size - 1); }
      else { set(oy + i, ox + i); set(oy + i, ox + size - 1 - i); }
    }
  } else {
    const glyph = DIGITS[c], oy = rng.int(2), ox = rng.int(4);
    for (let y = 0; y < 7; y++) for (let x = 0; x < 5; x++) if (glyph[y][x] === '1') set(oy + y, ox + x);
  }
  return img;
}

function classifyPoint(id, c, i, n, rng) {
  const ang = rng() * 2 * Math.PI;
  switch (id) {
    case 'circle': { const r = c ? rng() * 1.3 : 1.9 + rng() * 0.9; return [r * Math.cos(ang), r * Math.sin(ang)]; }
    case 'xor': {
      const s1 = c ? 1 : -1, sx = rng() < 0.5 ? 1 : -1;
      return [sx * (0.3 + rng() * 2.6), sx * s1 * (0.3 + rng() * 2.6)];
    }
    case 'gauss': { const m = c ? 1.2 : -1.2; return [m + rng.normal() * 0.7, m + rng.normal() * 0.7]; }
    case 'moons': {
      const a = rng() * Math.PI, s = 1.8;
      return c === 0 ? [s * (Math.cos(a) - 0.5), s * (Math.sin(a) - 0.25)] : [s * (0.5 - Math.cos(a)), s * (0.25 - Math.sin(a))];
    }
    case 'spiral': case 'spiral3': {
      const k = id === 'spiral' ? 2 : 3, t = Math.floor(i / k) / Math.ceil(n / k), r = 0.25 + t * 2.6;
      const a = t * 3.3 * Math.PI + (c * 2 * Math.PI) / k;
      return [r * Math.cos(a), r * Math.sin(a)];
    }
    default: { // blobs3
      const a = Math.PI / 2 + (c * 2 * Math.PI) / 3;
      return [1.6 * Math.cos(a) + rng.normal() * 0.6, 1.6 * Math.sin(a) + rng.normal() * 0.6];
    }
  }
}

// A short poem for the Text problem (written for this app).
const VERSE = `the lamp is lit along the shore,
the boats come home, the nets are wet,
the wind goes round the open door
and sings a song it can't forget.

a gull is sleeping on the wall,
the sand is cold beneath the moon,
the little waves rise up and fall
and hum the same unhurried tune.

the children run along the quay
with shells and stones and bits of glass,
they hide them in a hollow tree
and wait to see the tall ships pass.

the tall ships pass, the children wave,
the captain lifts his hat and smiles,
the waves go rolling to the cave
and on and on for miles and miles.

so count the stars and count the foam,
and count the lights upon the hill:
the sea will call the sailors home,
the sea is calling, calling still.

the morning comes in grey and gold,
the fishers mend the rope and sail,
the bread is warm, the air is cold,
the kettle sings beside the pail.

and when the evening comes again
the lamp is lit along the shore,
the window shines through mist and rain
and sings the song it sang before.
`;
// Made-up tales from a small grammar (Text › Tales): as much text as wanted, with the same habits
// throughout, so text the network never saw still follows what it learned (unlike Verse, which is
// too short for that and only gets learned by heart). Each tale keeps its own hero, animal, place
// and thing, so a bigger model can learn to look back for them.
const TALE = {
  hero: ['mira', 'tomas', 'ada', 'leo', 'nia', 'sami', 'ruth', 'olek'],
  animal: ['fox', 'owl', 'cat', 'dog', 'crow', 'goat', 'frog', 'bear', 'hare', 'mole'],
  adj: ['old', 'small', 'quick', 'sleepy', 'brave', 'grey', 'kind', 'shy'],
  place: ['river', 'hill', 'forest', 'garden', 'market', 'bridge', 'mill', 'meadow'],
  thing: ['apple', 'lantern', 'key', 'basket', 'stone', 'hat', 'boat', 'drum', 'map', 'bell'],
  went: ['walked', 'ran', 'hurried', 'wandered', 'climbed'],
  did: ['found', 'lost', 'carried', 'painted', 'mended', 'hid'],
  felt: ['glad', 'tired', 'hungry', 'curious', 'cold', 'proud'],
  time: ['morning', 'evening', 'night', 'noon'],
  weather: ['rain', 'snow', 'wind', 'sun', 'fog'],
};
const TALE_START = [
  'once there was a {adj} {animal} called {hero}.',
  'long ago, {hero} the {animal} lived by the {place}.',
  'there was once a {animal} named {hero} who loved the {place}.',
];
const TALE_MIDDLE = [
  'one {time}, {hero} {went} to the {place}.',
  'there {hero} {did} a {thing}.',
  '"what a fine {thing}!" said {hero}.',
  'the {weather} came, and {hero} felt {felt}.',
  '{hero} {went} past the {place} with the {thing}.',
  'a {adj2} {animal2} asked, "is that your {thing}, {hero}?"',
  '"yes," said {hero}, "it is my {thing}."',
  'so {hero} gave the {thing} to the {animal2}.',
  'the {animal2} and {hero} sat by the {place} until {time2}.',
];
const TALE_END = ['then {hero} went home and slept.', 'and {hero} the {animal} felt {felt} all {time2}.', 'the end.'];
const TALES_LENGTH = 30000;
function makeTales(rng, length = TALES_LENGTH) {
  const pick = (a) => a[rng.int(a.length)];
  const out = [];
  let size = 0;
  while (size < length) {
    const animal = pick(TALE.animal);
    let animal2 = pick(TALE.animal);
    while (animal2 === animal) animal2 = pick(TALE.animal);
    const fixed = { hero: pick(TALE.hero), animal, animal2, adj: pick(TALE.adj), adj2: pick(TALE.adj), place: pick(TALE.place), thing: pick(TALE.thing), time: pick(TALE.time), time2: pick(TALE.time), weather: pick(TALE.weather) };
    const fill = (line) => line.replace(/\{(\w+)\}/g, (_, k) => fixed[k] || pick(TALE[k]));
    const middle = TALE_MIDDLE.filter(() => rng() < 0.45);
    const tale = [fill(pick(TALE_START)), ...middle.map(fill), fill(pick(TALE_END))].join(' ');
    out.push(tale);
    size += tale.length + 2;
  }
  return out.join('\n\n') + '\n';
}
const REVERSE_LETTERS = 'abcdefgh', REVERSE_LEN = 5;
const CONTEXTS = [8, 12, 16, 24, 32, 48, 64];
const MAX_VOCAB = 96, MAX_TEXT = 400000, UNKNOWN_CHAR = '¤';

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
const shuffled = (n, rng) => {
  const a = new Int32Array(n);
  for (let i = 0; i < n; i++) a[i] = i;
  for (let i = n - 1; i > 0; i--) { const j = rng.int(i + 1); const t = a[i]; a[i] = a[j]; a[j] = t; }
  return a;
};
function splitAll(data, N, trainPct, rng) {
  const order = shuffled(N, rng);
  const nTrain = Math.max(1, Math.min(N - 1, Math.round((N * (trainPct || 70)) / 100)));
  data.train = order.slice(0, nTrain);
  data.test = order.slice(nTrain);
}

// What a dataset that hasn't arrived yet looks like: no samples, no features. compile() reports
// "Loading…" on the inputs (or data.note, which main.js sets) and the trainer has nothing to do.
function pendingData(base, ds) {
  return Object.assign(base, { pending: true, label: ds.label, raw: null, y: new Float64Array(0), labels: null, train: new Int32Array(0), test: new Int32Array(0), feats: new Map(), features: [] });
}

// → { problem, dataset, kind, task, classes, classNames, N, raw, y, labels, train, test, feats,
//     features } (+ truth for 1-D regression, vocab / T for text, columns for tables).
// src: what main.js loaded for a remote or custom dataset (see fromImages / fromTable / fromText).
function makeData(cfg = {}, src = null) {
  const prob = PROBLEM[cfg.problem] || PROBLEMS[0];
  const list = DATASETS[prob.id];
  const ds = list.find((d) => d.id === cfg.dataset) || list[0];
  const noise = clamp01(cfg.noise);
  const rng = rngFrom(cfg.seed || 7);
  const data = { problem: prob.id, dataset: ds.id, kind: prob.kind, task: prob.task, classes: 0, classNames: [], N: 0, label: ds.label };
  if ((ds.remote || ds.custom) && !src) return pendingData(data, ds);
  if (prob.id === 'code') return fromLoader(data, src, cfg, rng);
  if (prob.id === 'image' && src) return fromImages(data, src, cfg, rng);
  if (prob.id === 'table') return fromTable(data, src || builtinTable(ds.id, cfg, rng), cfg, rng);
  if (prob.id === 'text') return fromText(data, src || (ds.id === 'tales' ? { text: makeTales(rng), name: 'tales' } : { text: VERSE, name: 'verse' }), cfg, rng, ds.id === 'reverse');
  const N = Math.max(20, Math.min(1000, Math.round(cfg.n || prob.n)));
  data.N = N;
  if (prob.id === 'regression') {
    const x = new Float64Array(N), y = new Float64Array(N);
    for (let i = 0; i < N; i++) { x[i] = rng.range(DOMAIN[0], DOMAIN[1]); y[i] = ds.f(x[i]) + rng.normal() * noise * 0.5; }
    Object.assign(data, { raw: { x }, y, labels: null, truth: ds.f });
  } else if (prob.id === 'classify') {
    const x1 = new Float64Array(N), x2 = new Float64Array(N), labels = new Int32Array(N);
    for (let i = 0; i < N; i++) {
      const c = i % ds.classes, [a, b] = classifyPoint(ds.id, c, i, N, rng);
      labels[i] = c;
      x1[i] = Math.max(-3.4, Math.min(3.4, a + rng.normal() * noise * 0.6));
      x2[i] = Math.max(-3.4, Math.min(3.4, b + rng.normal() * noise * 0.6));
    }
    Object.assign(data, { raw: { x1, x2 }, y: Float64Array.from(labels), labels, classes: ds.classes, classNames: Array.from({ length: ds.classes }, (_, k) => `class ${k}`) });
  } else {
    const img = new Float64Array(N * IMG * IMG), labels = new Int32Array(N);
    for (let i = 0; i < N; i++) {
      const c = i % ds.classes, one = drawImage(ds.id, c, rng);
      for (let j = 0; j < one.length; j++) img[i * IMG * IMG + j] = Math.max(0, Math.min(1, one[j] + rng.normal() * noise * 0.35));
      labels[i] = c;
    }
    Object.assign(data, { raw: { img, H: IMG, W: IMG, scale: 1 }, y: Float64Array.from(labels), labels, classes: ds.classes, classNames: ds.names.slice() });
  }
  splitAll(data, N, cfg.trainPct, rng);
  data.feats = featureMap(prob.kind);
  data.features = [...data.feats.keys()];
  return data;
}

// ── Images from a source ──
// src: { H, W, classNames, train: { x: Uint8Array (n·H·W, 0–255), y, n }, test: { … } } (already
// split, as Keras ships them), or { H, W, classNames, x, y, n } to split here. cfg.n samples in
// all; cfg.size 'half' averages 2×2 blocks (28×28 → 14×14), which trains four times faster.
const MAX_IMAGE_SIDE = 64, MAX_CLASSES = 20;
function fromImages(data, src, cfg, rng) {
  const H0 = src.H, W0 = src.W;
  if (!(H0 >= 2 && W0 >= 2 && H0 <= 512 && W0 <= 512)) throw new Error(`Images of ${H0}×${W0} pixels can't be used`);
  const half = cfg.size === 'half' && H0 >= 4 && W0 >= 4;
  let H = half ? Math.floor(H0 / 2) : H0, W = half ? Math.floor(W0 / 2) : W0;
  if (H > MAX_IMAGE_SIDE || W > MAX_IMAGE_SIDE) throw new Error(`Images up to ${MAX_IMAGE_SIDE}×${MAX_IMAGE_SIDE} pixels can be used (these are ${H}×${W})`);
  const parts = src.train ? [src.train, src.test || { x: new Uint8Array(0), y: new Int32Array(0), n: 0 }] : [{ x: src.x, y: src.y, n: src.n }];
  const total = parts.reduce((s, p) => s + p.n, 0);
  const N = Math.max(2, Math.min(total, Math.round(Number(cfg.n) || 3000)));
  let picks;
  if (src.train) {
    const want = Math.round((N * (cfg.trainPct || 85)) / 100);
    const nTr = Math.max(1, Math.min(parts[0].n, want)), nTe = Math.max(parts[1].n ? 1 : 0, Math.min(parts[1].n, N - nTr));
    picks = [[0, shuffled(parts[0].n, rng).slice(0, nTr)], [1, shuffled(parts[1].n, rng).slice(0, nTe)]];
  } else picks = [[0, shuffled(parts[0].n, rng).slice(0, N)]];
  const count = picks.reduce((s, [, p]) => s + p.length, 0);
  const m = H * W, img = new Uint8Array(count * m), labels = new Int32Array(count);
  let k = 0;
  const trainIdx = [], testIdx = [];
  for (const [pi, sel] of picks) {
    const part = parts[pi];
    for (const j of sel) {
      const o0 = j * H0 * W0;
      if (half) {
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const a = o0 + 2 * y * W0 + 2 * x;
          img[k * m + y * W + x] = (part.x[a] + part.x[a + 1] + part.x[a + W0] + part.x[a + W0 + 1] + 2) >> 2;
        }
      } else img.set(part.x.subarray(o0, o0 + m), k * m);
      labels[k] = part.y[j];
      (src.train && pi === 1 ? testIdx : trainIdx).push(k);
      k++;
    }
  }
  let classes = 0;
  for (let i = 0; i < count; i++) { if (!(labels[i] >= 0 && labels[i] < MAX_CLASSES)) throw new Error(`Image labels must be 0–${MAX_CLASSES - 1}`); if (labels[i] + 1 > classes) classes = labels[i] + 1; }
  classes = Math.max(2, classes, (src.classNames || []).length);
  const names = Array.from({ length: classes }, (_, c) => String((src.classNames || [])[c] ?? c).slice(0, 40));
  Object.assign(data, { N: count, raw: { img, H, W, scale: 1 / 255 }, y: Float64Array.from(labels), labels, classes, classNames: names, task: 'classify' });
  if (src.train) { data.train = Int32Array.from(trainIdx); data.test = Int32Array.from(testIdx); }
  else splitAll(data, count, cfg.trainPct, rng);
  data.feats = featureMap('image');
  data.features = ['image'];
  return data;
}

// ── Tables ──
// src: { name, columns: [{ name, values: [number | string | null] }], target? }. One column is the
// target (cfg.target, else src.target, else the last); the others are inputs. Number columns are
// standardized (mean 0, sd 1 on the training rows; a missing value becomes the mean), text
// columns become one input per value ("color=red", up to 12). A text target, or a whole-number
// one with at most 10 values, is a classification (cfg.task forces either).
const MAX_ROWS = 100000, MAX_COLUMNS = 200, MAX_TABLE_FEATURES = 64, MAX_CATEGORIES = 12;
const cellNum = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v !== 'string') return NaN;
  const s = v.trim();
  if (!s) return NaN;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
};
const isBlank = (v) => v == null || (typeof v === 'string' && !v.trim()) || (typeof v === 'number' && !Number.isFinite(v));
function columnInfo(col) {
  let nums = 0, texts = 0;
  const distinct = new Map();
  for (const v of col.values) {
    if (isBlank(v)) continue;
    const n = cellNum(v);
    if (Number.isFinite(n)) nums++; else texts++;
    const key = Number.isFinite(n) ? String(n) : String(v).trim();
    if (distinct.size <= 1000 || distinct.has(key)) distinct.set(key, (distinct.get(key) || 0) + 1);
  }
  const numeric = nums > 0 && texts <= nums * 0.02;
  const ints = numeric && [...distinct.keys()].every((k) => Number.isInteger(Number(k)));
  return { numeric, distinct, ints };
}
// What to predict, from its raw values (rows of them; targetName is for messages): the rows that have
// one (keep), and y. A text target, or a whole-number one with at most 10 values, is a classification
// (cfg.task forces either). A number is standardized on the training rows once data is split.
function setTarget(data, values, rows, targetName, cfg, rng) {
  const tinfo = columnInfo({ values });
  let task = cfg.task === 'regression' || cfg.task === 'classify' ? cfg.task : !tinfo.numeric || (tinfo.ints && tinfo.distinct.size <= 10) ? 'classify' : 'regression';
  if (task === 'regression' && !tinfo.numeric) task = 'classify';
  // The rows with a target.
  const keep = [];
  for (let i = 0; i < rows; i++) {
    const v = values[i];
    if (isBlank(v)) continue;
    if (task === 'regression' && !Number.isFinite(cellNum(v))) continue;
    keep.push(i);
  }
  const N = keep.length;
  if (N < 4) throw new Error(`Only ${N} rows have a value for ${targetName}`);
  let classNames = [], labels = null, y;
  if (task === 'classify') {
    const keyOf = (v) => { const n = cellNum(v); return Number.isFinite(n) ? String(n) : String(v).trim(); };
    const counts = new Map();
    for (const i of keep) { const k = keyOf(values[i]); counts.set(k, (counts.get(k) || 0) + 1); }
    if (counts.size > MAX_CLASSES) throw new Error(`${targetName} has ${counts.size} different values: too many classes (${MAX_CLASSES} at most)${tinfo.numeric ? '. Predict it as a number instead (Task: regression)' : ''}`);
    if (counts.size < 2) throw new Error(`${targetName} has only one value: nothing to tell apart`);
    classNames = [...counts.keys()].sort((a, b) => (tinfo.numeric ? Number(a) - Number(b) : a.localeCompare(b)));
    const cls = new Map(classNames.map((k, c) => [k, c]));
    labels = Int32Array.from(keep, (i) => cls.get(keyOf(values[i])));
    y = Float64Array.from(labels);
  } else y = Float64Array.from(keep, (i) => cellNum(values[i]));
  Object.assign(data, { N, task, classes: classNames.length, classNames: classNames.map((s) => s.slice(0, 40)), y, labels, target: targetName });
  splitAll(data, N, cfg.trainPct, rng);
  data.yScale = null;
  if (task === 'regression') {
    let m = 0, s = 0;
    for (const i of data.train) m += y[i];
    m /= data.train.length;
    for (const i of data.train) s += (y[i] - m) ** 2;
    s = Math.sqrt(s / data.train.length) || 1;
    for (let i = 0; i < N; i++) y[i] = (y[i] - m) / s;
    data.yScale = { mean: m, sd: s };
  }
  return keep;
}
function fromTable(data, src, cfg, rng) {
  const cols = (src.columns || []).filter((c) => c && typeof c.name === 'string' && Array.isArray(c.values)).slice(0, MAX_COLUMNS);
  if (cols.length < 2) throw new Error('A table needs at least two columns: inputs and a target');
  const rows = Math.min(MAX_ROWS, Math.max(...cols.map((c) => c.values.length)));
  const names = cols.map((c) => c.name);
  const targetName = names.includes(cfg.target) ? cfg.target : names.includes(src.target) ? src.target : names[names.length - 1];
  const tcol = cols[names.indexOf(targetName)];
  const keep = setTarget(data, tcol.values, rows, targetName, cfg, rng), N = keep.length, trainRows = data.train;
  data.tableColumns = names;
  // Inputs.
  const feats = new Map(), out = [], columns = [];
  for (const col of cols) {
    if (col === tcol || feats.size >= MAX_TABLE_FEATURES) continue;
    const info = columnInfo(col);
    if (!info.distinct.size) continue;
    if (info.numeric) {
      const v = Float64Array.from(keep, (i) => cellNum(col.values[i]));
      let m = 0, n = 0;
      for (const i of trainRows) if (Number.isFinite(v[i])) { m += v[i]; n++; }
      m = n ? m / n : 0;
      let s = 0;
      for (const i of trainRows) if (Number.isFinite(v[i])) s += (v[i] - m) ** 2;
      s = Math.sqrt(n ? s / n : 0) || 1;
      for (let i = 0; i < N; i++) v[i] = Number.isFinite(v[i]) ? (v[i] - m) / s : 0;
      const id = uniqueId(feats, col.name), j = out.length;
      feats.set(id, { id, label: col.name.slice(0, 60), type: 'num', f: (r, i) => r.cols[j][i] });
      out.push(v);
      columns.push({ id, name: col.name, col: col.name, mean: m, sd: s });
    } else {
      const cats = [...info.distinct.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_CATEGORIES).map(([k]) => k);
      for (const cat of cats) {
        if (feats.size >= MAX_TABLE_FEATURES) break;
        const v = Float64Array.from(keep, (i) => (!isBlank(col.values[i]) && String(col.values[i]).trim() === cat ? 1 : 0));
        const id = uniqueId(feats, `${col.name}=${cat}`), j = out.length;
        feats.set(id, { id, label: `${col.name}=${cat}`.slice(0, 60), type: 'num', f: (r, i) => r.cols[j][i] });
        out.push(v);
        columns.push({ id, name: `${col.name}=${cat}`, col: col.name, cat, mean: 0, sd: 1 });
      }
    }
  }
  if (!feats.size) throw new Error('No column besides the target has values');
  data.raw = { cols: out };
  data.feats = feats;
  data.features = [...feats.keys()];
  data.columns = columns;
  data.source = src.name || '';
  return data;
}
function uniqueId(map, name) {
  const base = String(name).slice(0, 80) || 'column';
  let id = base, k = 2;
  while (map.has(id) || FEATURE[id]) id = `${base} (${k++})`;
  return id;
}
// The two made-up tables.
function builtinTable(id, cfg, rng) {
  const N = Math.max(40, Math.min(5000, Math.round(Number(cfg.n) || 400))), noise = clamp01(cfg.noise);
  if (id === 'fruit') {
    const kinds = [
      { name: 'apple', w: [160, 25], l: [8, 1], r: [0.85, 0.06], c: [0.6, 0.2] },
      { name: 'banana', w: [120, 20], l: [19, 2.5], r: [0.2, 0.08], c: [0.1, 0.06] },
      { name: 'cherry', w: [9, 2.5], l: [2.2, 0.35], r: [0.9, 0.05], c: [0.85, 0.08] },
      { name: 'lemon', w: [100, 18], l: [9, 1.1], r: [0.7, 0.08], c: [0.15, 0.08] },
    ];
    const g = (m, s) => m + rng.normal() * s * (1 + 2 * noise);
    const cols = { weight_g: [], length_cm: [], roundness: [], redness: [], fruit: [] };
    for (let i = 0; i < N; i++) {
      const k = kinds[i % kinds.length];
      cols.weight_g.push(Math.max(1, g(...k.w)).toFixed(1)); cols.length_cm.push(Math.max(0.5, g(...k.l)).toFixed(2));
      cols.roundness.push(clamp01(g(...k.r)).toFixed(3)); cols.redness.push(clamp01(g(...k.c)).toFixed(3)); cols.fruit.push(k.name);
    }
    return { name: 'fruit', target: 'fruit', columns: Object.entries(cols).map(([name, values]) => ({ name, values })) };
  }
  const cols = { area_m2: [], rooms: [], age_years: [], distance_km: [], price_k: [] };
  for (let i = 0; i < N; i++) {
    const area = rng.range(40, 240), rooms = Math.max(1, Math.min(7, Math.round(area / 38 + rng.normal() * 0.7)));
    const age = rng.range(0, 90), dist = rng.range(0.5, 35);
    const price = 1.9 * area + 14 * rooms - 1.1 * age + 160 * Math.exp(-dist / 6) + 40 + rng.normal() * (8 + 60 * noise);
    cols.area_m2.push(area.toFixed(0)); cols.rooms.push(String(rooms)); cols.age_years.push(age.toFixed(0)); cols.distance_km.push(dist.toFixed(1)); cols.price_k.push(price.toFixed(1));
  }
  return { name: 'prices', target: 'price_k', columns: Object.entries(cols).map(([name, values]) => ({ name, values })) };
}

// ── Your own data (the Data loader node) ──
// The node holds a class in JavaScript, like a PyTorch Dataset: init() prepares, index(i) gives item
// i as { x, y }. sandbox.js runs it away from the OS and gives back every item once:
//   src: { n, shape: [] a number | [K] a list | [H, W] an image, x: Float32Array (n × shape),
//          y: [string | number] or null }
// An image dataset then looks like any other image data. Numbers look like a table with columns
// x1…xK (standardized), and the node hands on all of them at once: a number, or a 1×K map, so one
// edge into a neuron carries K weights. Without y there's nothing to predict, only a latent loss.
const MAX_LOADER_LIST = 4096, LOADER_VECTOR = '@x';
const LOADER_EXAMPLES = [
  { id: 'rings', label: 'Two linked rings (3 numbers)', code: `// Two rings linked like a chain: points in space.
class Rings extends Dataset {
  init() {
    this.length = 600;
  }

  index(i) {
    const a = this.random() * 2 * Math.PI;
    const standing = i % 2 === 1;
    const p = standing ? [1 + Math.cos(a), 0, Math.sin(a)] : [Math.cos(a), Math.sin(a), 0];
    return {
      x: p.map((v) => v + 0.1 * this.randn()),
      y: standing ? 'standing' : 'lying',
    };
  }
}
` },
  { id: 'signal', label: 'Windows of a signal (16 numbers)', code: `// A noisy signal cut into windows: 16 values in, the next one to predict.
class Windows extends Dataset {
  init() {
    this.signal = [];
    for (let t = 0; t < 1500; t++) {
      this.signal.push(Math.sin(t / 5) + 0.5 * Math.sin(t / 13) + 0.05 * this.randn());
    }
    this.size = 16;
    this.length = this.signal.length - this.size;
  }

  index(i) {
    return {
      x: this.signal.slice(i, i + this.size),
      y: this.signal[i + this.size],
    };
  }
}
` },
  { id: 'images', label: 'Drawn images (16×16)', code: `// Discs and squares of any size, anywhere in a 16×16 image.
class Drawings extends Dataset {
  init() {
    this.length = 800;
  }

  index(i) {
    const disc = i % 2 === 0;
    const r = 3 + 3 * this.random();
    const cx = r + this.random() * (15 - 2 * r), cy = r + this.random() * (15 - 2 * r);
    const image = [];
    for (let y = 0; y < 16; y++) {
      const row = [];
      for (let x = 0; x < 16; x++) {
        const dx = Math.abs(x - cx), dy = Math.abs(y - cy);
        const inside = disc ? Math.hypot(dx, dy) < r : Math.max(dx, dy) < r * 0.85;
        row.push(inside ? 1 : 0.1 * this.random());
      }
      image.push(row);
    }
    return { x: image, y: disc ? 'disc' : 'square' };
  }
}
` },
  { id: 'csv', label: 'Rows of a CSV file', code: `// The rows of a CSV file. Add the file under Files first.
class Rows extends Dataset {
  init() {
    this.rows = this.csv(this.files[0]);
    this.columns = Object.keys(this.rows[0]);
    this.target = this.columns.pop();
    this.length = this.rows.length;
    console.log('Predicts', this.target, 'from', this.columns.join(', '));
  }

  index(i) {
    const row = this.rows[i];
    return { x: this.columns.map((c) => Number(row[c])), y: row[this.target] };
  }
}
` },
];
const loaderNode = (graph) => graph.nodes.find((n) => n.type === 'loader') || null;
function fromLoader(data, src, cfg, rng) {
  const n = src.n, shape = src.shape, size = shape.reduce((a, b) => a * b, 1), X = src.x;
  if (!(Number.isInteger(n) && n > 0) || !X || X.length !== n * size) throw new Error('The Data loader gave no items');
  if (n < 4) throw new Error(`The Data loader gave only ${n} item${n === 1 ? '' : 's'}: 4 at least`);
  const image = shape.length === 2;
  if (image && (shape[0] < 2 || shape[1] < 2 || shape[0] > MAX_IMAGE_SIDE || shape[1] > MAX_IMAGE_SIDE)) throw new Error(`Its images are ${shape[0]}×${shape[1]}: 2×2 to ${MAX_IMAGE_SIDE}×${MAX_IMAGE_SIDE} pixels can be used`);
  if (!image && size > MAX_LOADER_LIST) throw new Error(`Its x has ${size} numbers: ${MAX_LOADER_LIST} at most`);
  let keep = null;
  if (src.y) keep = setTarget(data, src.y, n, 'y', cfg, rng);
  else { Object.assign(data, { N: n, task: 'none', classes: 0, classNames: [], y: new Float64Array(0), labels: null, target: '', yScale: null }); splitAll(data, n, cfg.trainPct, rng); }
  const N = data.N, x = new Float32Array(N * size), from = (i) => (keep ? keep[i] : i);
  for (let i = 0; i < N; i++) { const o = from(i) * size; for (let j = 0; j < size; j++) x[i * size + j] = X[o + j]; }
  data.source = 'Data loader';
  data.xShape = shape.slice();
  if (image) {
    // Pixels end up between 0 and 1 like every image here: 0–255 ones are scaled down.
    let hi = 0;
    for (const v of x) if (Math.abs(v) > hi) hi = Math.abs(v);
    data.kind = 'image';
    data.raw = { img: x, H: shape[0], W: shape[1], scale: hi > 1 ? 1 / hi : 1 };
    data.feats = featureMap('image');
    data.features = ['image'];
    data.loader = 'image';
    return data;
  }
  const names = shape.length ? Array.from({ length: size }, (_, j) => `x${j + 1}`) : ['x'];
  const feats = new Map(), columns = [];
  for (let j = 0; j < size; j++) {
    let m = 0, sd = 0;
    for (const i of data.train) m += x[i * size + j];
    m /= data.train.length;
    for (const i of data.train) sd += (x[i * size + j] - m) ** 2;
    sd = Math.sqrt(sd / data.train.length) || 1;
    for (let i = 0; i < N; i++) x[i * size + j] = (x[i * size + j] - m) / sd;
    if (j < MAX_TABLE_FEATURES) {
      feats.set(names[j], { id: names[j], label: names[j], type: 'num', f: (r, i) => r.vec[i * r.K + j] });
      columns.push({ id: names[j], name: names[j], col: names[j], mean: m, sd });
    }
  }
  data.features = [...feats.keys()];
  feats.set(LOADER_VECTOR, shape.length ? { id: LOADER_VECTOR, label: 'x', type: 'map', vector: true, K: size, extra: true } : { ...feats.get('x'), id: LOADER_VECTOR, extra: true });
  Object.assign(data, { kind: 'table', raw: { vec: x, K: size }, feats, columns, loader: LOADER_VECTOR });
  return data;
}

// ── Text ──
// A corpus is cut into windows of T + 1 characters: the network reads T and predicts each next
// one. Train windows come from the first trainPct of the text and test windows from the rest, so
// the test text is text the network never saw. Reverse is a puzzle: five letters, '>', the same
// letters backwards; only the answer counts towards the loss (raw.lossFrom).
function fromText(data, src, cfg, rng, reverse) {
  const T0 = CONTEXTS.includes(Number(cfg.context)) ? Number(cfg.context) : 24;
  if (reverse) {
    const L = REVERSE_LEN, T = 2 * L, len = T + 1, N = Math.max(100, Math.min(20000, Math.round(Number(cfg.n) || 2000)));
    const vocab = [...REVERSE_LETTERS, '>'], ids = new Int32Array(N * len), off = new Int32Array(N);
    for (let i = 0; i < N; i++) {
      off[i] = i * len;
      const w = Array.from({ length: L }, () => rng.int(REVERSE_LETTERS.length));
      w.forEach((c, j) => { ids[i * len + j] = c; ids[i * len + T - j] = c; });
      ids[i * len + L] = vocab.length - 1;
    }
    Object.assign(data, { N, raw: { ids, off, T, lossFrom: L }, vocab, T, classes: vocab.length, task: 'text' });
    splitAll(data, N, cfg.trainPct, rng);
  } else {
    let text = String(src.text || '').replace(/\r\n?/g, '\n');
    if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT);
    if (text.length < 40) throw new Error('This text is too short to learn from (40 characters at least)');
    const counts = new Map();
    for (const ch of text) counts.set(ch, (counts.get(ch) || 0) + 1);
    let chars = [...counts.keys()];
    let unknown = false;
    if (chars.length > MAX_VOCAB) { chars = chars.sort((a, b) => counts.get(b) - counts.get(a)).slice(0, MAX_VOCAB - 1); unknown = true; }
    chars.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (unknown) chars.push(UNKNOWN_CHAR);
    const index = new Map(chars.map((ch, i) => [ch, i]));
    const list = [...text], unk = unknown ? chars.length - 1 : 0;
    const ids = Int32Array.from(list, (ch) => (index.has(ch) ? index.get(ch) : unk));
    const T = Math.min(T0, Math.max(4, Math.floor(ids.length / 4)));
    const L = ids.length, cut = Math.max(T + 2, Math.min(L - T - 2, Math.round((L * (cfg.trainPct || 85)) / 100)));
    const train = [], test = [];
    for (let s = 0; s + T < cut; s++) train.push(s);
    for (let s = cut; s + T < L; s++) test.push(s);
    // Windows that straddle the cut would show the test text in training, so they're left out.
    Object.assign(data, { N: train.length + test.length, raw: { ids, off: null, T, lossFrom: 0 }, vocab: chars, T, classes: chars.length, task: 'text', source: src.name || '' });
    data.train = Int32Array.from(train);
    data.test = Int32Array.from(test);
  }
  data.y = new Float64Array(0);
  data.labels = null;
  data.classNames = data.vocab.map(showChar);
  data.charIndex = new Map(data.vocab.map((ch, i) => [ch, i]));
  data.feats = new Map([['tokens', { ...FEATURE.tokens, shape: [data.T] }]]);
  data.features = ['tokens'];
  return data;
}
const showChar = (ch) => (ch === '\n' ? '↵' : ch === ' ' ? '␣' : ch === '\t' ? '⇥' : ch);
// Text → token ids (unknown characters become the unknown token, or are dropped without one).
function encodeText(data, s) {
  const out = [];
  const unk = data.charIndex.get(UNKNOWN_CHAR);
  for (const ch of String(s).replace(/\r\n?/g, '\n')) { const id = data.charIndex.get(ch); if (id != null) out.push(id); else if (unk != null) out.push(unk); }
  return out;
}
const decodeText = (data, ids) => Array.from(ids, (i) => data.vocab[i] ?? '').join('');

// ── Data an app feeds (nn.api, see api.js) ──────────────────────────────────────────────────
// An app's model reads named inputs and predicts named numbers (regression) or one of a few
// classes. Its schema says how a raw row becomes the network's input features, so a saved model
// predicts without its rows:
//   columns: [{ id, col, cat?, mean, sd }], one per feature. A number in column col becomes
//     (v − mean) / sd (blank → 0, the mean; true / false → 1 / 0). With cat, the feature is 1
//     when col holds that category, else 0 (a text column gives one feature per category).
//   inputs: the column names in order (what an array row lists).
//   task 'regression' with outputs [{ name, mean, sd }] (targets are scaled the same way), or
//   'classify' with classNames (and target: what the class column is called).
const MAX_APP_OUTPUTS = 20, MAX_APP_ROWS = 100000, NAME_MAX = 80;
const nameOf = (v) => (typeof v === 'string' ? v.trim().slice(0, NAME_MAX) : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
const finiteOr = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

// A schema from an app or a file: every field checked, sizes capped. Throws with a message.
function readSchema(s) {
  if (!s || typeof s !== 'object') throw new Error('No model description');
  const task = s.task === 'classify' ? 'classify' : 'regression';
  const columns = [], ids = new Map(), pairs = new Set();
  for (const c of Array.isArray(s.columns) ? s.columns : []) {
    if (!c || typeof c !== 'object') continue;
    const col = nameOf(c.col != null ? c.col : c.id);
    if (!col) throw new Error('An input has no name');
    const cat = c.cat == null ? null : nameOf(c.cat);
    const pair = `${col}\u0000${cat}`;
    if (pairs.has(pair)) throw new Error(`The input ${col}${cat != null ? `=${cat}` : ''} is listed twice`);
    if (columns.length >= MAX_TABLE_FEATURES) throw new Error(`A model reads at most ${MAX_TABLE_FEATURES} inputs`);
    pairs.add(pair);
    const id = uniqueId(ids, nameOf(c.id) || (cat != null ? `${col}=${cat}` : col));
    ids.set(id, true);
    const sd = finiteOr(c.sd, 1);
    columns.push({ id, col, ...(cat != null ? { cat } : {}), mean: finiteOr(c.mean, 0), sd: sd > 0 ? sd : 1 });
  }
  if (!columns.length) throw new Error('A model needs at least one input');
  const inputs = [];
  for (const c of columns) if (!inputs.includes(c.col)) inputs.push(c.col);
  for (const c of columns) c.at = inputs.indexOf(c.col);
  const out = { task, columns, inputs };
  if (task === 'regression') {
    const names = new Set();
    out.outputs = [];
    for (const o of Array.isArray(s.outputs) ? s.outputs : []) {
      const name = nameOf(o && o.name);
      if (!name) throw new Error('An output has no name');
      if (names.has(name)) throw new Error(`The output ${name} is listed twice`);
      if (out.outputs.length >= MAX_APP_OUTPUTS) throw new Error(`A model predicts at most ${MAX_APP_OUTPUTS} numbers`);
      names.add(name);
      const sd = finiteOr(o.sd, 1);
      out.outputs.push({ name, mean: finiteOr(o.mean, 0), sd: sd > 0 ? sd : 1 });
    }
    if (!out.outputs.length) throw new Error('A model needs at least one output');
  } else {
    const names = (Array.isArray(s.classNames) ? s.classNames : []).map(nameOf);
    if (names.some((n) => !n)) throw new Error('A class has no name');
    if (new Set(names).size !== names.length) throw new Error('Two classes have the same name');
    if (names.length < 2) throw new Error('A classifier needs at least two classes');
    if (names.length > MAX_CLASSES) throw new Error(`A classifier tells at most ${MAX_CLASSES} classes apart`);
    out.classNames = names;
    out.target = nameOf(s.target) || 'class';
  }
  return out;
}

// The schema of an app's data, or of a table (fromTable), for a file or a new model.
function writeSchema(data) {
  const s = { task: data.task === 'classify' ? 'classify' : 'regression', columns: data.columns.map((c) => ({ id: c.id, col: c.col, ...(c.cat != null ? { cat: c.cat } : {}), mean: c.mean, sd: c.sd })) };
  if (s.task === 'regression') s.outputs = data.outputs ? data.outputs.map((o) => ({ name: o.name, mean: o.mean, sd: o.sd })) : [{ name: data.target || 'y', mean: data.yScale ? data.yScale.mean : 0, sd: data.yScale ? data.yScale.sd : 1 }];
  else { s.classNames = data.classNames.slice(); s.target = data.target || 'class'; }
  return s;
}

// Rows an app adds, kept in up to maxRows slots: past that, each new row replaces the oldest.
// Every slot is a training or a test row for good (trainPct: every fifth row tests at 80), so
// test rows stay unseen. Looks like any dataset to compile, makeBatch and the Trainer.
class LiveData {
  constructor(schema, opts = {}) {
    const s = readSchema(schema), reg = s.task === 'regression';
    Object.assign(this, {
      problem: 'table', dataset: 'app', kind: 'table', task: s.task, live: true,
      label: nameOf(opts.label) || 'App data', source: nameOf(opts.source),
      classes: reg ? 0 : s.classNames.length, classNames: reg ? [] : s.classNames, target: reg ? s.outputs.map((o) => o.name).join(', ').slice(0, 120) : s.target,
      columns: s.columns, inputs: s.inputs, outputs: reg ? s.outputs : null, yScale: reg ? { mean: s.outputs[0].mean, sd: s.outputs[0].sd } : null,
      N: 0, added: 0, maxRows: clampInt(opts.maxRows, 1, MAX_APP_ROWS, MAX_APP_ROWS),
      raw: { cols: s.columns.map(() => new Float64Array(0)) }, y: new Float64Array(0), labels: reg ? null : new Int32Array(0), ys: reg ? s.outputs.map(() => new Float64Array(0)) : null,
      train: new Int32Array(0), test: new Int32Array(0), feats: new Map(), features: [], tableColumns: null,
    });
    s.columns.forEach((c, j) => this.feats.set(c.id, { id: c.id, label: (c.cat != null ? `${c.col}=${c.cat}` : c.col).slice(0, 60), type: 'num', f: (r, i) => r.cols[j][i] }));
    this.features = [...this.feats.keys()];
    this._testShare = 100 - clampInt(opts.trainPct, 0, 100, 80);
    this._acc = 0; this._cap = 0; this._trainBuf = new Int32Array(0); this._testBuf = new Int32Array(0); this._nTrain = 0; this._nTest = 0;
  }

  _grow(need) {
    if (need <= this._cap) return;
    const cap = Math.min(this.maxRows, Math.max(need, this._cap * 2, 64));
    const ext = (a, T) => { const b = new T(cap); b.set(a.subarray(0, Math.min(a.length, cap))); return b; };
    this.raw.cols = this.raw.cols.map((c) => ext(c, Float64Array));
    if (this.ys) { this.ys = this.ys.map((c) => ext(c, Float64Array)); this.y = this.ys[0]; } else { this.labels = ext(this.labels, Int32Array); this.y = ext(this.y, Float64Array); }
    this._trainBuf = ext(this._trainBuf, Int32Array); this._testBuf = ext(this._testBuf, Int32Array);
    this._cap = cap;
  }

  // One encoded row: x (the scaled features), target (the scaled outputs, or a class index).
  // part 'train' / 'test' places a new slot; otherwise trainPct decides. Call sync() after.
  put(x, target, part) {
    let slot;
    if (this.N < this.maxRows) {
      slot = this.N;
      this._grow(slot + 1);
      let test = part === 'test';
      if (part !== 'test' && part !== 'train') { this._acc += this._testShare; if (this._acc >= 100) { this._acc -= 100; test = true; } }
      if (test) this._testBuf[this._nTest++] = slot; else this._trainBuf[this._nTrain++] = slot;
      this.N++;
    } else slot = this.added % this.maxRows;
    const cols = this.raw.cols;
    for (let j = 0; j < cols.length; j++) cols[j][slot] = x[j];
    if (this.ys) for (let k = 0; k < this.ys.length; k++) this.ys[k][slot] = target[k];
    else { this.labels[slot] = target; this.y[slot] = target; }
    this.added++;
    return slot;
  }

  sync() {
    this.train = this._trainBuf.subarray(0, this._nTrain);
    this.test = this._testBuf.subarray(0, this._nTest);
    this._trainBatch = this._testBatch = null;
  }

  clear() {
    this.N = 0; this.added = 0; this._acc = 0; this._nTrain = 0; this._nTest = 0;
    this.sync();
  }
}

// A raw row → the network's input features. row: { column: value }, or an array in
// data.inputs order.
function encodeRow(data, row, out) {
  const cols = data.columns, F = cols.length;
  out = out || new Float64Array(F);
  const arr = Array.isArray(row) || ArrayBuffer.isView(row);
  for (let j = 0; j < F; j++) {
    const c = cols[j], v = row == null ? undefined : arr ? row[c.at] : row[c.col];
    if (c.cat != null) out[j] = !isBlank(v) && String(v).trim() === c.cat ? 1 : 0;
    else { const n = typeof v === 'boolean' ? (v ? 1 : 0) : cellNum(v); out[j] = Number.isFinite(n) ? (n - c.mean) / c.sd : 0; }
  }
  return out;
}

// A target → what the network learns: the scaled outputs (y: a number when there's one, an
// array in output order, or { name: value }), or a class index (a class name, else an index).
// Throws when it isn't one.
function encodeTarget(data, y) {
  if (data.task === 'regression') {
    const outs = data.outputs, K = outs.length, t = new Float64Array(K);
    const arr = Array.isArray(y) || ArrayBuffer.isView(y);
    for (let k = 0; k < K; k++) {
      const v = arr ? y[k] : y !== null && typeof y === 'object' ? y[outs[k].name] : K === 1 ? y : undefined;
      const n = typeof v === 'boolean' ? (v ? 1 : 0) : cellNum(v);
      if (!Number.isFinite(n)) throw new Error(K === 1 ? `The target ${outs[k].name} isn't a number` : `The target ${outs[k].name} is missing or isn't a number`);
      t[k] = (n - outs[k].mean) / outs[k].sd;
    }
    return t;
  }
  const key = typeof y === 'number' && Number.isFinite(y) ? String(y) : typeof y === 'string' ? y.trim() : null;
  let c = key == null ? -1 : data.classNames.indexOf(key);
  if (c < 0 && Number.isInteger(y) && y >= 0 && y < data.classes) c = y;
  if (c < 0) throw new Error(`${String(y).slice(0, 40)} isn't one of the classes (${data.classNames.join(', ').slice(0, 120)})`);
  return c;
}

// Encoded rows (arrays of features) → a batch. Targets, when given: ys (K arrays, regression)
// or labels (classification), and ws (K arrays of weights) for an agent.
function rowsBatch(data, X, targets) {
  const B = X.length, F = data.columns.length, cols = Array.from({ length: F }, () => new Float64Array(B));
  for (let b = 0; b < B; b++) { const x = X[b]; for (let j = 0; j < F; j++) cols[j][b] = x[j]; }
  const batch = makeBatch({ kind: 'table', raw: { cols }, feats: data.feats }, Int32Array.from({ length: B }, (_, i) => i));
  if (targets) {
    if (targets.ys) { batch.ys = targets.ys; batch.y = targets.ys[0]; if (targets.ws) batch.ws = targets.ws; }
    if (targets.labels) { batch.labels = Int32Array.from(targets.labels); batch.y = Float64Array.from(targets.labels); }
  }
  return batch;
}

// A plain network for an app's model: an input per feature, hidden layers of neurons (each one
// fed by every node of the layer before), and a linear neuron per output or class (named after
// it) into the output. hidden: [] is a linear model.
function appGraph(data, opts = {}) {
  const hidden = (Array.isArray(opts.hidden) ? opts.hidden : [opts.hidden == null ? 8 : opts.hidden]).slice(0, 6).map((n) => clampInt(n, 1, 64, 8));
  const act = ACT[opts.activation] && opts.activation !== 'formula' ? opts.activation : 'tanh';
  const names = data.task === 'regression' ? data.outputs.map((o) => o.name) : data.classNames;
  const sizes = [data.features.length, ...hidden, names.length];
  let edges = names.length;
  for (let l = 1; l < sizes.length; l++) edges += sizes[l - 1] * sizes[l];
  const nodes = sizes.reduce((a, b) => a + b, 0) + 1;
  if (edges > LIMITS.edges || nodes > LIMITS.nodes) throw new Error(`That network would be too large: ${nodes} nodes and ${edges} connections (${LIMITS.nodes} and ${LIMITS.edges} at most)`);
  const b = builder(), spread = (n) => (n > 12 ? 100 : n > 6 ? 112 : 130);
  const ins = data.features.map((f, j) => b.node('input', COL(0), ROW(j, data.features.length, spread(data.features.length)), { feature: f }));
  let prev = ins;
  hidden.forEach((n, l) => {
    const layer = Array.from({ length: n }, (_, j) => b.node('neuron', COL(l + 1), ROW(j, n, spread(n)), { act }));
    b.dense(prev, layer);
    prev = layer;
  });
  const outs = names.map((name, j) => b.node('neuron', COL(hidden.length + 1), ROW(j, names.length, spread(names.length)), { act: 'linear', label: name.slice(0, 40) }));
  b.dense(prev, outs);
  const o = b.node('output', COL(hidden.length + 2), ROW(0));
  for (const id of outs) b.edge(id, o);
  return { nodes: b.nodes, edges: b.edges };
}

// A copy of a graph with its own parameter arrays (an agent's target network).
function cloneGraph(graph) {
  const params = (p) => Object.fromEntries(Object.entries(p || {}).map(([k, r]) => [k, { ...r, shape: r.shape.slice(), data: r.data ? Float64Array.from(r.data) : null }]));
  return {
    nodes: graph.nodes.map((n) => ({ ...n, cfg: { ...n.cfg }, params: params(n.params) })),
    edges: graph.edges.map((e) => ({ ...e, cfg: { ...(e.cfg || {}) }, params: params(e.params) })),
  };
}

// Copies every parameter of `from` into the same parameter of `to`. False when the two graphs
// don't have the same parameters (one was edited): then nothing is copied.
function copyParams(from, to) {
  const list = (g) => [...g.nodes, ...g.edges].flatMap((o) => Object.entries(o.params || {}).map(([k, r]) => [`${o.id}.${k}`, r]));
  const a = list(from), b = new Map(list(to));
  if (a.length !== b.size || a.some(([k, r]) => !b.has(k) || !r.data || !b.get(k).data || b.get(k).data.length !== r.data.length)) return false;
  for (const [k, r] of a) b.get(k).data.set(r.data);
  return true;
}

// ── Batches ──
// A feature's tensor for the samples idx: [B] for a number, [B, H, W] for an image, [B, T] for
// text (token ids).
// The quarter a sample hides when nothing random picks one: fixed, so measuring is repeatable.
const fixedQuarter = (i) => ((Math.imul(i + 1, 2654435761) >>> 0) >>> 13) & 3;
function featureTensor(def, raw, idx, quarters) {
  const B = idx.length;
  if (def.quarters) {
    const d = new Float64Array(B * 4), q = quarters();
    for (let b = 0; b < B; b++) d[b * 4 + q[b]] = 1;
    return new Tensor(d, [B, 2, 2]);
  }
  if (def.vector) {
    const K = raw.K, d = new Float64Array(B * K);
    for (let b = 0; b < B; b++) { const o = idx[b] * K; for (let j = 0; j < K; j++) d[b * K + j] = raw.vec[o + j]; }
    return new Tensor(d, [B, 1, K]);
  }
  if (def.type === 'map' && def.id === 'masked') {
    const t = featureTensor(FEATURE.image, raw, idx), q = quarters(), H = raw.H, W = raw.W, h = Math.ceil(H / 2), w = Math.ceil(W / 2);
    for (let b = 0; b < B; b++) {
      const r0 = q[b] & 2 ? h : 0, c0 = q[b] & 1 ? w : 0;
      for (let r = r0; r < Math.min(H, r0 + h); r++) t.data.fill(0, b * H * W + r * W + c0, b * H * W + r * W + Math.min(W, c0 + w));
    }
    return t;
  }
  if (def.type === 'map') {
    const m = raw.H * raw.W, d = new Float64Array(B * m), s = raw.scale || 1, src = raw.img;
    for (let b = 0; b < B; b++) { const o = idx[b] * m, w = b * m; for (let j = 0; j < m; j++) d[w + j] = src[o + j] * s; }
    return new Tensor(d, [B, raw.H, raw.W]);
  }
  if (def.type === 'tokens') {
    const T = raw.T, d = new Float64Array(B * T);
    for (let b = 0; b < B; b++) { const o = raw.off ? raw.off[idx[b]] : idx[b]; for (let t = 0; t < T; t++) d[b * T + t] = raw.ids[o + t]; }
    return new Tensor(d, [B, T]);
  }
  const d = new Float64Array(B);
  for (let b = 0; b < B; b++) d[b] = def.f(raw, idx[b]);
  return new Tensor(d, [B]);
}

// A batch: the samples idx of src (a dataset, or anything with kind, raw and feats).
// feature(id) gives that feature's tensor, made once. With targets: y and labels (or, for text,
// targets: the next character at each position, -1 where it doesn't count; for several
// outputs, ys: one array per output). rng: picks the hidden quarters (training), drawn only when a
// feature needs them, so networks without them train exactly as before.
function makeBatch(src, idx, rng) {
  const B = idx.length, memo = new Map(), raw = src.raw, feats = src.feats || featureMap(src.kind);
  let q = null;
  const quarters = () => q || (q = Int8Array.from(idx, (i) => (rng ? rng.int(4) : fixedQuarter(i))));
  const batch = {
    B, idx, kind: src.kind, quarters,
    feature(id) {
      if (memo.has(id)) return memo.get(id);
      const def = feats.get(id);
      const t = def && raw ? featureTensor(def, raw, idx, quarters) : null;
      memo.set(id, t);
      return t;
    },
  };
  if (src.y && src.y.length) {
    batch.y = new Float64Array(B);
    for (let b = 0; b < B; b++) batch.y[b] = src.y[idx[b]];
    if (src.labels) batch.labels = Int32Array.from(idx, (i) => src.labels[i]);
  }
  if (src.ys) batch.ys = src.ys.map((col) => Float64Array.from(idx, (i) => col[i]));
  if (src.kind === 'text' && raw) {
    const T = raw.T, tg = new Int32Array(B * T);
    for (let b = 0; b < B; b++) {
      const o = raw.off ? raw.off[idx[b]] : idx[b];
      for (let t = 0; t < T; t++) tg[b * T + t] = t >= raw.lossFrom ? raw.ids[o + t + 1] : -1;
    }
    batch.targets = tg;
    batch.L = T;
  }
  return batch;
}
const batchOf = (data, idx, rng) => makeBatch(data, idx, rng);

// A batch of one text, for generating: the last T token ids of ids (no targets).
function textBatch(data, ids) {
  const list = Array.from(ids).slice(-data.T);
  const L = Math.max(1, list.length), d = new Float64Array(L);
  list.forEach((v, i) => { d[i] = v; });
  const t = new Tensor(d, [1, L]);
  return { B: 1, idx: Int32Array.of(0), kind: 'text', L, feature: (id) => (id === 'tokens' ? t : null) };
}

// ── Trying the network on one sample of the user's own ──
// The values to type for this data: [{ key, label, cats? }] (cats: the values a text column can
// have). null when there's nothing to type (images, text) or too much (a loader's long list).
function tryFields(data) {
  if (data.pending) return null;
  if (data.kind === '1d') return [{ key: 'x', label: 'x' }];
  if (data.kind === '2d') return [{ key: 'x1', label: 'x₁' }, { key: 'x2', label: 'x₂' }];
  if (data.kind !== 'table' || !data.columns || (data.raw.K || 0) > MAX_TABLE_FEATURES) return null;
  const out = new Map();
  for (const c of data.columns) {
    if (!out.has(c.col)) out.set(c.col, { key: c.col, label: c.col, ...(c.cat != null ? { cats: [] } : {}) });
    if (c.cat != null) out.get(c.col).cats.push(c.cat);
  }
  return [...out.values()];
}
// Sample i in the user's units, by field key: what tryFields' fields would hold for it.
function sampleValues(data, i) {
  if (data.kind === '1d') return { x: data.raw.x[i] };
  if (data.kind === '2d') return { x1: data.raw.x1[i], x2: data.raw.x2[i] };
  const out = {};
  for (const c of data.columns) {
    const v = data.feats.get(c.id).f(data.raw, i);
    if (c.cat == null) out[c.col] = v * c.sd + c.mean;
    else if (v > 0.5) out[c.col] = c.cat;
    else if (!(c.col in out)) out[c.col] = '';
  }
  return out;
}
// Typed values → a batch of one. A blank or unreadable number counts as the column's mean.
function tryBatch(data, values) {
  const num = (v) => { const n = cellNum(v); return Number.isFinite(n) ? n : 0; };
  if (data.kind === '1d') return makeBatch({ kind: '1d', raw: { x: [num(values.x)] } }, Int32Array.of(0));
  if (data.kind === '2d') return makeBatch({ kind: '2d', raw: { x1: [num(values.x1)], x2: [num(values.x2)] } }, Int32Array.of(0));
  const x = encodeRow(data, values);
  if (data.raw.vec) return makeBatch({ kind: 'table', raw: { vec: x, K: data.raw.K }, feats: data.feats }, Int32Array.of(0));
  return rowsBatch(data, [x]);
}
// A picture (values 0–1, H×W, any size) → a batch of one. An input that only feeds Resize nodes
// gets the picture as it is; any other one gets it already resized to the dataset's size.
function imageBatch(data, net, pic, fit = 'fit') {
  const big = new Tensor(Float64Array.from(pic.data), [1, pic.H, pic.W]), H = data.raw.H, W = data.raw.W;
  const small = resizeMap(big, H, W, fit);
  const batch = makeBatch({ kind: 'image', raw: { img: small.data, H, W, scale: 1 }, feats: data.feats }, Int32Array.of(0));
  batch.single = true;
  batch.input = (id, feature) => (feature === 'image' && net.anySize.has(id) ? big : batch.feature(feature));
  return batch;
}
// What a run predicts for sample i, in the user's units: { probs, best } (classes) or
// { values: [{ name, value }] } (numbers). null without a working output.
function readPrediction(net, data, res, i = 0) {
  if (net.outputLoss === 'mse' && res.preds) {
    const outs = data.outputs || [{ name: data.target || 'y', mean: data.yScale ? data.yScale.mean : 0, sd: data.yScale ? data.yScale.sd : 1 }];
    return { values: res.preds.map((t, k) => ({ name: outs[k].name, value: at(t, i) * outs[k].sd + outs[k].mean })) };
  }
  let probs = null;
  if (net.outputLoss === 'bce' && res.logits) { const p = sigmoidN(at(res.logits[0], i)); probs = [1 - p, p]; } else if (net.outputLoss === 'softmax' && res.probs) probs = Array.from(res.probs[i]);
  return probs ? { probs, best: probs.indexOf(Math.max(...probs)) } : null;
}

// ── A latent space in 3-D (PCA) ──
// The samples a latent space is drawn from: up to n of the data's own, test ones first. For text a
// point is a position in a window, so fewer windows make n points.
function latentBatch(data, n = 400) {
  if (data.kind === 'text') return batchOf(data, data.test.slice(0, Math.max(1, Math.min(data.test.length, Math.floor(n / data.T)))));
  const te = data.test.slice(0, n), tr = data.train.slice(0, n - te.length), idx = new Int32Array(te.length + tr.length);
  idx.set(te, 0); idx.set(tr, te.length);
  return Object.assign(batchOf(data, idx), { nTest: te.length });
}
// The values of the nodes ids for each point, flattened and side by side: { n, d, X (n × d), full,
// parts: [{ id, d }] }. Only these nodes count. A number adds one column, a map all its cells, a
// sequence its features (a point per position), the output what it predicts (every class's chance,
// or every number). Past MAX_LATENT columns every k-th one is used (full: how many there were).
// null when they don't fit together or have no values.
const MAX_LATENT = 8192;
function latentOf(net, res, ids, B) {
  const parts = [];
  let seq = null, full = 0;
  const valuesOf = (id, inf) => {
    if (id !== net.output) return { t: res.outs.get(id), isSeq: inf.kind === 'seq' };
    if (net.outputLoss === 'seq') return { t: res.probs && new Tensor(res.probs, res.logits[0].shape), isSeq: true };
    const cols = net.outputLoss === 'softmax' ? res.probs && res.probs.length === B && res.probs[0].length : net.outputLoss === 'mse' && res.preds && res.preds.length > 1 ? res.preds.length : 0;
    if (!cols) return { t: res.outs.get(id), isSeq: false };
    const v = new Float64Array(B * cols);
    for (let i = 0; i < B; i++) for (let j = 0; j < cols; j++) v[i * cols + j] = net.outputLoss === 'softmax' ? res.probs[i][j] : at(res.preds[j], i);
    return { t: new Tensor(v, [B, cols]), isSeq: false };
  };
  for (const id of ids) {
    const inf = net.info.get(id);
    if (!inf || inf.error || inf.kind === 'tokens') continue;
    const { t, isSeq } = valuesOf(id, inf);
    if (!t) continue;
    if (seq === null) seq = isSeq; else if (seq !== isSeq) return null;
    const n = isSeq ? t.shape[0] * t.shape[1] : B, d = t.size === 1 && n > 1 ? 1 : t.size / n;
    parts.push({ id, t, d, one: t.size === 1 }); full += d;
  }
  if (!parts.length) return null;
  const n = seq ? parts[0].t.shape[0] * parts[0].t.shape[1] : B, step = Math.ceil(full / MAX_LATENT), d = Math.ceil(full / step), X = new Float64Array(n * d);
  if (parts.some((p) => !p.one && p.t.size !== n * p.d)) return null;
  for (let i = 0; i < n; i++) {
    let c = 0, o = i * d;
    for (const p of parts) for (let j = 0; j < p.d; j++, c++) if (c % step === 0) { const v = p.one ? p.t.data[0] : p.t.data[i * p.d + j]; X[o++] = Number.isFinite(v) ? v : 0; }
  }
  return { n, d, X, full, parts: parts.map((p) => ({ id: p.id, d: p.d })) };
}
// latentOf's points on at most three axes: { scores (n × 3), share, k, raw }. One, two or three
// numbers are the axes themselves (raw, around mid: the middle of each one's range); more go through
// pca, which gives comps to start from the next time.
function latentSpace(lat, prev = null) {
  const { X, n, d } = lat;
  if (d > 3) return { ...pca(X, n, d, 3, prev), raw: false };
  const scores = new Float64Array(n * 3), share = new Float64Array(3), mid = [0, 0, 0];
  let total = 0;
  for (let j = 0; j < d; j++) {
    let lo = Infinity, hi = -Infinity, m = 0;
    for (let i = 0; i < n; i++) { const v = X[i * d + j]; if (v < lo) lo = v; if (v > hi) hi = v; m += v / n; }
    mid[j] = (lo + hi) / 2;
    for (let i = 0; i < n; i++) { const v = X[i * d + j]; scores[i * 3 + j] = v - mid[j]; share[j] += (v - m) ** 2; }
    total += share[j];
  }
  for (let j = 0; j < 3; j++) share[j] = total > 1e-18 ? share[j] / total : 0;
  return { comps: null, scores, share, k: 3, raw: true, mid };
}
// The first k principal components of X (n × d): { comps (k arrays of d), scores (n × k), share
// (of the variance, each) }. Orthogonal iteration, which starts from prev's components when there
// are any: a network in training moves a little at a time, so the picture turns with it rather
// than jumping or flipping sign.
function pca(X, n, d, k = 3, prev = null) {
  const K = Math.min(k, d, Math.max(1, n - 1)), mean = new Float64Array(d), A = Float64Array.from(X);
  for (let i = 0; i < n; i++) for (let j = 0; j < d; j++) mean[j] += X[i * d + j] / n;
  let total = 0;
  for (let i = 0; i < n; i++) for (let j = 0; j < d; j++) { const v = X[i * d + j] - mean[j]; A[i * d + j] = v; total += v * v; }
  const rng = rngFrom(11), warm = !!(prev && prev.length === K && prev[0].length === d);
  // Two extra directions make close components settle quickly.
  const M = Math.min(d, K + 2), Q = Array.from({ length: M }, (_, c) => (warm && c < K ? Float64Array.from(prev[c]) : Float64Array.from({ length: d }, () => rng.normal())));
  const tidy = () => {
    for (let c = 0; c < M; c++) {
      for (let pass = 0; pass < 2; pass++) for (let e = 0; e < c; e++) { let s = 0; for (let j = 0; j < d; j++) s += Q[c][j] * Q[e][j]; for (let j = 0; j < d; j++) Q[c][j] -= s * Q[e][j]; }
      let s = 0;
      for (let j = 0; j < d; j++) s += Q[c][j] ** 2;
      s = Math.sqrt(s);
      if (s < 1e-12) { Q[c].fill(0); continue; }
      for (let j = 0; j < d; j++) Q[c][j] /= s;
    }
  };
  tidy();
  const score = new Float64Array(n * M);
  const project = () => {
    score.fill(0);
    for (let i = 0; i < n; i++) for (let c = 0; c < M; c++) { const q = Q[c]; let s = 0; for (let j = 0, o = i * d; j < d; j++) s += A[o + j] * q[j]; score[i * M + c] = s; }
  };
  const lens = () => { const v = new Float64Array(M); for (let i = 0; i < n; i++) for (let c = 0; c < M; c++) v[c] += score[i * M + c] ** 2; return v; };
  let last = null;
  // A wide space gets fewer passes at first (a second at most); each later call goes on from there.
  const passes = warm ? 5 : d > 2000 ? 12 : 40;
  if (total > 1e-18) for (let it = 0; it < passes; it++) {
    project();
    const v = lens();
    // Enough once each component's share stands still.
    if (last && v.every((x, c) => c >= K || Math.abs(x - last[c]) < 1e-5 * total) && it > 2) break;
    last = v;
    for (let c = 0; c < M; c++) { const q = Q[c]; q.fill(0); for (let i = 0; i < n; i++) { const s = score[i * M + c]; if (s) for (let j = 0, o = i * d; j < d; j++) q[j] += s * A[o + j]; } }
    tidy();
  }
  project();
  // Biggest first (a warm start can hold two in the wrong order), keeping the sign it had.
  const v = lens(), order = Array.from({ length: M }, (_, c) => c).sort((a, b) => v[b] - v[a]).slice(0, K);
  const comps = [], scores = new Float64Array(n * k), share = new Float64Array(k);
  order.forEach((c, o) => {
    let sign = 1;
    if (warm) { let s = 0; for (let j = 0; j < d; j++) s += Q[c][j] * prev[o][j]; if (s < 0) sign = -1; }
    comps.push(Q[c].map((x) => x * sign));
    if (total <= 1e-18) return; // all one point: what's left is rounding
    for (let i = 0; i < n; i++) scores[i * k + o] = score[i * M + c] * sign;
    share[o] = v[c] / total;
  });
  return { comps, scores, share, k };
}

// The points where the network is drawn: a line of x for 1-D data, a res×res grid (top row
// x₂ = +3) for 2-D data, the first test samples otherwise.
function vizBatch(data, res) {
  if (data.kind === '1d') {
    const n = res || 120, x = new Float64Array(n);
    for (let i = 0; i < n; i++) x[i] = DOMAIN[0] + ((DOMAIN[1] - DOMAIN[0]) * i) / (n - 1);
    return Object.assign(makeBatch({ kind: '1d', raw: { x } }, Int32Array.from({ length: n }, (_, i) => i)), { xs: x });
  }
  if (data.kind === '2d') {
    const g = res || 40, x1 = new Float64Array(g * g), x2 = new Float64Array(g * g);
    for (let r = 0; r < g; r++) for (let c = 0; c < g; c++) {
      x1[r * g + c] = DOMAIN[0] + ((DOMAIN[1] - DOMAIN[0]) * (c + 0.5)) / g;
      x2[r * g + c] = DOMAIN[1] - ((DOMAIN[1] - DOMAIN[0]) * (r + 0.5)) / g;
    }
    return Object.assign(makeBatch({ kind: '2d', raw: { x1, x2 } }, Int32Array.from({ length: g * g }, (_, i) => i)), { res: g });
  }
  const n = res || (data.kind === 'text' ? 12 : data.kind === 'table' ? 200 : 60);
  if (data.kind === 'table') { const { idx, nTest } = plotRows(data.test, data.train, n); return Object.assign(batchOf(data, idx), { nTest }); }
  return batchOf(data, data.test.slice(0, Math.min(n, data.test.length)));
}

// The rows a table's pictures show (n at most): its test rows, and while there are fewer than
// MIN_PLOT_TEST of those, its training rows too, so a small table shows all its points (5 rows
// leave one test row at the default 70% split). nTest: how many of idx, from the start, are test rows.
// newest: the last rows of each list (an app's rows) rather than the first.
const MIN_PLOT_TEST = 30;
function plotRows(test, train, n, newest = false) {
  const take = (a, k) => (newest ? a.slice(Math.max(0, a.length - k)) : a.slice(0, Math.max(0, k)));
  const t = take(test, n);
  if (test.length >= MIN_PLOT_TEST || t.length >= n) return { idx: Int32Array.from(t), nTest: t.length };
  const tr = take(train, n - t.length), idx = new Int32Array(t.length + tr.length);
  idx.set(t, 0); idx.set(tr, t.length);
  return { idx, nTest: t.length };
}

// How many samples evaluate() measures on each side, by kind (it runs every few frames).
const EVAL_CAP = { '1d': 1000, '2d': 1000, image: 500, table: 1000, text: 96 };

// ── Graph ───────────────────────────────────────────────────────────────────────────────────
// graph = { nodes: [{ id, type, x, y, w?, h?, cfg, params }], edges: [{ id, from, to, fn, cfg, params, loop? }] }
// params = { name: { shape, data: Float64Array, learnable } }. The trainer changes data in place.
// A loop edge (loop: true, cfg.passes) closes a cycle: it carries its source's value from the
// previous pass. An edge into a gate has cfg.port 'in' (its value) or 'if' (a condition).
const NODE_SIZE = {
  input: [84, 108], loader: [96, 108], resize: [84, 108], neuron: [84, 108], conv: [84, 128], pool: [84, 108], gpool: [84, 108], formula: [120, 108],
  gate: [84, 112], latent: [96, 112], embed: [84, 108], attention: [84, 108], dense: [84, 108], norm: [84, 108], add: [84, 108],
  output: [96, 112], plot: [300, 230], note: [180, 72],
};
const nodeSize = (n) => (n.type === 'plot' || n.type === 'note' ? [n.w || NODE_SIZE[n.type][0], n.h || NODE_SIZE[n.type][1]] : NODE_SIZE[n.type] || [84, 104]);

const defaultCfg = (type, extra = {}) => {
  const base = {
    input: { feature: 'x' },
    loader: { code: LOADER_EXAMPLES[0].code, files: [] },
    resize: { size: 'input', fit: 'fit' },
    neuron: { act: 'tanh', agg: 'sum', bias: true, edgeFn: 'linear' },
    conv: { k: 3, pad: 'same', stride: 1, act: 'relu', bias: true },
    pool: { mode: 'max' },
    gpool: { mode: 'avg' },
    formula: { expr: 'm*x + b' },
    gate: { hard: false, cost: 0 },
    embed: { dim: 32, pos: 'learned' },
    attention: { heads: 2, causal: true },
    dense: { units: 32, out: 'units', act: 'linear', bias: true },
    norm: {},
    add: { mode: 'sum' },
    latent: { weight: 1, norm: true, spread: 0 },
    output: {},
    plot: { mode: 'auto' },
    note: { text: 'Note' },
  }[type] || {};
  return { ...base, ...(base.files ? { files: [] } : {}), ...extra };
};

// Initial values. fanIn: how many values the neuron adds up.
const initArray = (n, f) => { const d = new Float64Array(n); for (let i = 0; i < n; i++) d[i] = f(i); return d; };
function specInit(spec, rng) {
  const n = spec.shape.reduce((a, b) => a * b, 1), s = spec.scale || 1;
  switch (spec.init) {
    case 'weight': return initArray(n, () => rng.normal() * s);
    case 'uniform': return initArray(n, () => rng.range(-1, 1));
    case 'splineLinear': { const slope = rng.normal() * s, knots = splineKnots(n); return initArray(n, (i) => slope * knots[i] + rng.normal() * 0.02); }
    case 'splineSilu': { const knots = splineKnots(n); return initArray(n, (i) => knots[i] * sigmoidN(knots[i])); }
    default: return initArray(n, () => (typeof spec.init === 'number' ? spec.init : 0));
  }
}

const RELU_LIKE = new Set(['relu', 'leaky', 'elu', 'selu', 'gelu', 'silu', 'mish', 'prelu', 'swishb']);
function actSpecs(c, formula) {
  const specs = [], a = ACT[c.act] || ACT.linear;
  for (const p of a.params || []) {
    if (p.knots) specs.push({ key: `a.${p.name}`, shape: [p.knots], init: 'splineSilu', tag: 'act' });
    else specs.push({ key: `a.${p.name}`, shape: [1], init: p.init, tag: 'act' });
  }
  if (c.act === 'formula' && formula) for (const name of formula.params) specs.push({ key: `a.${name}`, shape: [1], init: 'uniform', tag: 'act' });
  return specs;
}

// The parameters a node or edge needs now: [{ key, shape, init, scale, tag }]. tag: 'weight'
// (regularized), 'bias', 'act' or 'fn'.
function nodeSpecs(node, ctx) {
  const specs = [];
  const c = node.cfg || {};
  if (node.type === 'neuron' || node.type === 'conv') {
    if (c.bias) specs.push({ key: 'b', shape: [1], init: 0, tag: 'bias' });
    const a = ACT[c.act] || ACT.linear;
    if (a.gate && node.type === 'neuron') specs.push({ key: 'c', shape: [1], init: 0, tag: 'bias' });
    specs.push(...actSpecs(c, ctx.formula));
  }
  if (node.type === 'formula' && ctx.formula) for (const name of ctx.formula.params) specs.push({ key: `f.${name}`, shape: [1], init: 'uniform', tag: 'fn' });
  if (node.type === 'gate') specs.push({ key: 'c', shape: [1], init: 1, tag: 'bias' });
  if (node.type === 'embed') {
    specs.push({ key: 'E', shape: [ctx.V, ctx.D], init: 'weight', scale: 0.5, tag: 'weight' });
    if (c.pos === 'learned') specs.push({ key: 'P', shape: [ctx.T, ctx.D], init: 'weight', scale: 0.3, tag: 'weight' });
  }
  if (node.type === 'attention') for (const k of ['q', 'k', 'v', 'o']) specs.push({ key: k, shape: [ctx.D, ctx.D], init: 'weight', scale: 1 / Math.sqrt(ctx.D), tag: 'weight' });
  if (node.type === 'dense') {
    specs.push({ key: 'W', shape: [ctx.Din, ctx.Dout], init: 'weight', scale: Math.sqrt((RELU_LIKE.has(c.act) ? 2 : 1) / ctx.Din), tag: 'weight' });
    if (c.bias) specs.push({ key: 'b', shape: [ctx.Dout], init: 0, tag: 'bias' });
    specs.push(...actSpecs(c, ctx.formula));
  }
  if (node.type === 'norm') specs.push({ key: 'g', shape: [ctx.D], init: 1, tag: 'act' }, { key: 'b', shape: [ctx.D], init: 0, tag: 'bias' });
  return specs;
}

function edgeSpecs(edge, ctx) {
  const specs = [], fan = Math.max(1, ctx.fanIn), s = 1 / Math.sqrt(fan);
  if (ctx.role === 'kernel') {
    const k = ctx.k;
    specs.push({ key: 'k', shape: [k, k], init: 'weight', scale: Math.sqrt(2 / (k * k * fan)), tag: 'weight' });
    return specs;
  }
  const map = ctx.inShape;
  if (ctx.role === 'cond') {
    specs.push(map ? { key: 'w', shape: map.slice(), init: 'weight', scale: 1 / Math.sqrt(map[0] * map[1] * fan), tag: 'weight' } : { key: 'w', shape: [1], init: 'weight', scale: s, tag: 'weight' });
    return specs;
  }
  if (ctx.role !== 'fn') return specs;
  const fn = edge.fn || 'linear';
  if (fn === 'linear') specs.push(map ? { key: 'w', shape: map.slice(), init: 'weight', scale: 1 / Math.sqrt(map[0] * map[1] * fan), tag: 'weight' } : { key: 'w', shape: [1], init: 'weight', scale: s, tag: 'weight' });
  else if (fn === 'affine') specs.push({ key: 'w', shape: [1], init: 'weight', scale: s, tag: 'weight' }, { key: 'b', shape: [1], init: 0, tag: 'bias' });
  else if (fn === 'poly') specs.push({ key: 'c1', shape: [1], init: 'weight', scale: s, tag: 'weight' }, { key: 'c2', shape: [1], init: 'weight', scale: s * 0.3, tag: 'weight' }, { key: 'c3', shape: [1], init: 0, tag: 'weight' });
  else if (fn === 'sine') specs.push({ key: 'a', shape: [1], init: 'weight', scale: s, tag: 'weight' }, { key: 'w', shape: [1], init: 1, tag: 'fn' }, { key: 'p', shape: [1], init: 'uniform', tag: 'fn' });
  else if (fn === 'rbf') specs.push({ key: 'a', shape: [1], init: 'weight', scale: s, tag: 'weight' }, { key: 'mu', shape: [1], init: 'uniform', tag: 'fn' }, { key: 's', shape: [1], init: 1, tag: 'fn' });
  else if (fn === 'spline') specs.push({ key: 'c', shape: [clampInt((edge.cfg || {}).knots, 3, 32, 8)], init: 'splineLinear', scale: s, tag: 'fn' });
  else if (fn === 'formula' && ctx.formula) for (const name of ctx.formula.params) specs.push({ key: `f.${name}`, shape: [1], init: 'uniform', tag: 'fn' });
  if (ctx.gated) specs.push(map ? { key: 'v', shape: map.slice(), init: 'weight', scale: 1 / Math.sqrt(map[0] * map[1] * fan), tag: 'weight' } : { key: 'v', shape: [1], init: 'weight', scale: s, tag: 'weight' });
  return specs;
}

const clampInt = (v, lo, hi, dflt) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt; };
const sameShape = (a, b) => !!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]);

// Gives an owner exactly the parameters its specs name: keeps matching ones (and their values),
// creates missing ones, drops the rest.
function ensureParams(owner, specs, rng) {
  const keep = {};
  owner.params = owner.params || {};
  for (const s of specs) {
    const cur = owner.params[s.key], size = s.shape.reduce((a, b) => a * b, 1);
    if (cur && cur.data && sameShape(cur.shape, s.shape) && cur.data.length === size) { keep[s.key] = cur; continue; }
    const rec = { shape: s.shape.slice(), data: specInit(s, rng), learnable: cur ? cur.learnable !== false : true };
    if (cur && Array.isArray(cur.init) && cur.init.length === size) { rec.init = cur.init; rec.data = Float64Array.from(cur.init); }
    keep[s.key] = rec;
  }
  owner.params = keep;
}

// A formula node's inputs are x (the first) and x1…x9, connected or not.
const FORMULA_INPUTS = ['x', 'x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'x7', 'x8', 'x9'];

// The order the compute nodes run in. Strongly connected components (Tarjan) in topological
// order: a component of one node runs once; a component with loop edges is a loop, whose nodes
// run in order (by its forward edges) for up to `passes` passes. A cycle of forward edges alone
// (no loop edge) can't run: its nodes are `stuck`.
function loopGroups(ids, ins) {
  const outEdges = new Map(ids.map((id) => [id, []]));
  for (const id of ids) for (const e of ins.get(id)) if (outEdges.has(e.from)) outEdges.get(e.from).push(e);
  const pos = new Map(ids.map((id, i) => [id, i]));
  let counter = 0;
  const index = new Map(), low = new Map(), stack = [], onStack = new Set(), comps = [];
  const visit = (v) => {
    index.set(v, counter); low.set(v, counter); counter++;
    stack.push(v); onStack.add(v);
    for (const e of outEdges.get(v)) {
      const w = e.to;
      if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
    }
    if (low.get(v) === index.get(v)) {
      const c = [];
      let w;
      do { w = stack.pop(); onStack.delete(w); c.push(w); } while (w !== v);
      comps.push(c);
    }
  };
  for (const id of ids) if (!index.has(id)) visit(id);
  comps.reverse();
  const compOf = new Map();
  comps.forEach((c, k) => { for (const id of c) compOf.set(id, k); });
  const delayed = new Set();
  for (const id of ids) for (const e of ins.get(id)) if (e.loop && compOf.get(e.from) === compOf.get(id)) delayed.add(e.id);
  const groups = comps.map((members) => {
    const set = new Set(members);
    const loopEdges = [];
    const indeg = new Map(members.map((id) => [id, 0]));
    for (const id of members) for (const e of ins.get(id)) {
      if (!set.has(e.from)) continue;
      if (delayed.has(e.id)) loopEdges.push(e);
      else indeg.set(id, indeg.get(id) + 1);
    }
    const order = [], queue = members.filter((id) => indeg.get(id) === 0).sort((a, b) => pos.get(a) - pos.get(b));
    while (queue.length) {
      const id = queue.shift();
      order.push(id);
      for (const e of outEdges.get(id)) {
        if (!set.has(e.to) || delayed.has(e.id)) continue;
        indeg.set(e.to, indeg.get(e.to) - 1);
        if (indeg.get(e.to) === 0) queue.push(e.to);
      }
    }
    const stuck = members.filter((id) => !order.includes(id));
    const passes = loopEdges.length ? Math.max(...loopEdges.map((e) => clampInt((e.cfg || {}).passes, 1, MAX_PASSES, DEFAULT_PASSES))) : 1;
    return { nodes: order, stuck, loop: loopEdges.length > 0, loopEdges: loopEdges.map((e) => e.id), passes };
  });
  return { groups, delayed };
}

const ONE_T = scalar(1);
const EMPTY = Object.freeze(Object.create(null));
const KIND_LABEL = { num: 'a number', map: 'a feature map', tokens: 'text', seq: 'a sequence' };
const shapeText = (k, s) => (k === 'num' ? '1' : s ? s.join('×') : '?');

// The values of each sample as one vector, scaled to length 1 (a tiny floor keeps 0 finite).
function unitVector(xs) {
  let s = null;
  for (const x of xs) { const sq = mul(x, x); s = s ? add(s, sq) : sq; }
  const len = F.sqrt(add(s, scalar(1e-8)));
  return xs.map((x) => div(x, len));
}

// What keeps an embedding from collapsing (VICReg's variance and covariance terms): each number
// should vary by about 1 over the batch, and no two should say the same.
function spreadLoss(xs) {
  const B = xs[0].size, n = xs.length;
  const mid = xs.map((x) => sub(x, mul(sumAll(x), scalar(1 / B))));
  let loss = null;
  const plus = (t) => { loss = loss ? add(loss, t) : t; };
  for (const m of mid) plus(F.relu(sub(scalar(1), F.sqrt(add(mul(sumAll(mul(m, m)), scalar(1 / (B - 1))), scalar(1e-4))))));
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const cov = mul(sumAll(mul(mid[i], mid[j])), scalar(1 / (B - 1)));
    plus(mul(mul(cov, cov), scalar(2 / n)));
  }
  return loss;
}

// Checks the graph against the data, gives every node and edge its parameters, and returns
// the network: { order, groups, info, params, output, outputLoss, formulas, ins, delayed, run }.
// info per node: { kind: 'num' | 'map' | 'tokens' | 'seq', shape (null, [H, W], [T] or [T, D]),
// error, loss (the output's), group (its loop's index, or -1) }.
function compile(graph, data, rng) {
  rng = rng || rngFrom(1);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const ins = new Map(graph.nodes.map((n) => [n.id, []]));
  for (const e of graph.edges) {
    const s = byId.get(e.from), t = byId.get(e.to);
    if (s && t && COMPUTE.has(s.type) && t.type !== 'note') ins.get(e.to).push(e);
  }
  const ids = graph.nodes.filter((n) => COMPUTE.has(n.type)).map((n) => n.id);
  const { groups, delayed } = loopGroups(ids, ins);
  const info = new Map();
  for (const n of graph.nodes) info.set(n.id, { shape: null, kind: 'num', error: '', role: null, group: -1, loss: null });

  const formulas = new Map(), nodeParams = new Map();
  const specTags = (specs) => Object.fromEntries(specs.map((s) => [s.key, s.tag]));
  const kindOf = (e) => info.get(e.from).kind, shapeOf = (e) => info.get(e.from).shape;
  let output = null;
  const latents = [], followers = [];

  const compileNode = (id, inc, grp) => {
    const n = byId.get(id), inf = info.get(id), c = n.cfg || (n.cfg = defaultCfg(n.type));
    const local = [];
    nodeParams.set(id, local);
    const addParams = (owner, specs) => {
      ensureParams(owner, specs, rng);
      const tags = specTags(specs);
      for (const [key, rec] of Object.entries(owner.params || {})) {
        const t = new Tensor(rec.data, rec.shape);
        t.rg = rec.learnable !== false;
        local.push({ t, rec, key, owner: owner.id, tag: tags[key] || 'fn' });
      }
    };
    const kinds = inc.map(kindOf), shapes = inc.map(shapeOf);
    const fail = (msg) => { inf.error = msg; };
    inf.kind = 'num'; inf.shape = null; inf.loss = null; inf.inLoop = !!(grp && grp.loop);
    // The shaped inputs among idx must agree; sets this node's kind and shape from them.
    const sameAs = (idx, what) => {
      const shaped = idx.filter((i) => kinds[i] !== 'num');
      const bad = shaped.find((i) => kinds[i] !== kinds[shaped[0]] || !sameShape(shapes[i], shapes[shaped[0]]));
      if (bad != null) { fail(`Its ${what} have different shapes (${shaped.map((i) => shapeText(kinds[i], shapes[i])).join(', ')})`); return false; }
      if (shaped.length) { inf.kind = kinds[shaped[0]]; inf.shape = shapes[shaped[0]].slice(); }
      return true;
    };
    try {
      if (n.type !== 'input' && n.type !== 'loader' && inc.some((e) => info.get(e.from).error)) return fail('An input has a problem');
      switch (n.type) {
        case 'input': {
          const f = data.feats.get(c.feature);
          if (!f) {
            const known = FEATURE[c.feature];
            return fail(data.pending ? data.note || `Loading ${data.label || 'the dataset'}…`
              : known && known.kind !== data.kind ? `${known.label} isn't part of this dataset`
                : c.feature ? `This dataset has no input “${String(c.feature).slice(0, 40)}”` : 'Pick a feature');
          }
          inf.kind = f.type;
          inf.shape = f.quarters ? [2, 2] : f.type === 'map' ? [data.raw.H, data.raw.W] : f.type === 'tokens' ? [data.T] : null;
          return;
        }
        case 'loader': {
          if (data.problem !== 'code') return fail(`The network reads other data now (${data.label || data.problem}). Pick Code under Data to use this loader`);
          if (data.pending) return fail(data.note || 'Running its code…');
          if (data.loaderNode && data.loaderNode !== id) return fail('Another Data loader gives this network its data: one is used at a time');
          const f = data.feats.get(data.loader);
          inf.kind = f.type;
          inf.shape = f.vector ? [1, f.K] : f.type === 'map' ? [data.raw.H, data.raw.W] : null;
          return;
        }
        case 'resize': {
          if (inc.length !== 1) return fail(inc.length ? 'Resize takes one image or map' : 'Connect an image or a feature map');
          if (kinds[0] !== 'map') return fail('Resize reads an image or a feature map');
          const side = Number(c.size);
          if (Number.isInteger(side) && side >= 1) inf.shape = [Math.min(side, MAX_IMAGE_SIDE), Math.min(side, MAX_IMAGE_SIDE)];
          else if (data.kind === 'image') inf.shape = [data.raw.H, data.raw.W];
          else return fail('“Input size” is the size of the images in an image dataset. Pick a size');
          inf.kind = 'map';
          return;
        }
        case 'neuron': {
          if (kinds.some((k) => k === 'tokens' || k === 'seq')) return fail('A neuron reads numbers and feature maps. Sequences go through Dense, Attention, Norm and Add');
          const a = ACT[c.act] || ACT.linear;
          let formula = null;
          if (c.act === 'formula') formula = parseFormula(c.expr || 'z', ['z', 'x']);
          inc.forEach((e, i) => {
            const map = kinds[i] === 'map' ? shapes[i] : null, fn = e.fn || 'linear';
            if (map && fn !== 'linear') throw new Error('An image can only reach a neuron through a Linear edge (one weight per pixel)');
            let ef = null;
            if (fn === 'formula') { ef = parseFormula((e.cfg || {}).expr || 'w*x', ['x']); formulas.set(e.id, ef); }
            addParams(e, edgeSpecs(e, { role: 'fn', fanIn: inc.length, inShape: map, gated: !!a.gate, formula: ef }));
          });
          addParams(n, nodeSpecs(n, { formula }));
          if (formula) formulas.set(id, formula);
          if (c.follow) followers.push(id);
          return;
        }
        case 'conv': {
          if (!inc.length) return fail('Connect an image or a feature map');
          if (kinds.some((k) => k !== 'map')) return fail('A conv neuron reads images (feature maps), not single numbers or sequences');
          if (shapes.some((s) => !sameShape(s, shapes[0]))) return fail('Its input maps have different sizes');
          const k = clampInt(c.k, 1, 7, 3), stride = clampInt(c.stride, 1, 2, 1), pad = c.pad === 'valid' ? 0 : Math.floor(k / 2);
          const [H, W] = shapes[0], Ho = convSize(H, k, pad, stride), Wo = convSize(W, k, pad, stride);
          if (Ho < 1 || Wo < 1) return fail(`A ${k}×${k} kernel doesn't fit a ${H}×${W} map`);
          if ((ACT[c.act] || {}).gate) return fail('Gated activations work on neurons, not conv neurons');
          inf.kind = 'map'; inf.shape = [Ho, Wo];
          for (const e of inc) addParams(e, edgeSpecs(e, { role: 'kernel', fanIn: inc.length, k }));
          let formula = null;
          if (c.act === 'formula') { formula = parseFormula(c.expr || 'z', ['z', 'x']); formulas.set(id, formula); }
          addParams(n, nodeSpecs(n, { formula }));
          if (c.follow) followers.push(id);
          return;
        }
        case 'pool': case 'gpool': {
          if (inc.length !== 1) return fail(inc.length ? 'Pooling takes one map' : 'Connect a feature map');
          if (kinds[0] !== 'map') return fail('Pooling reads a feature map');
          if (n.type === 'pool') { inf.kind = 'map'; inf.shape = [Math.ceil(shapes[0][0] / 2), Math.ceil(shapes[0][1] / 2)]; }
          return;
        }
        case 'formula': {
          const f = parseFormula(c.expr || '', FORMULA_INPUTS);
          const used = [];
          for (const name of f.inputs) {
            const k = name === 'x' ? 1 : Number(name.slice(1));
            if (k > inc.length) throw new Error(`${name} isn't connected (${inc.length} input${inc.length === 1 ? '' : 's'})`);
            used.push(k - 1);
          }
          if (used.some((i) => kinds[i] === 'tokens')) return fail('A formula reads numbers, maps or sequences, not token ids. Embed the text first');
          if (!sameAs(used, 'inputs')) return;
          formulas.set(id, f);
          addParams(n, nodeSpecs(n, { formula: f }));
          return;
        }
        case 'gate': {
          const vals = [], conds = [];
          inc.forEach((e, i) => ((e.cfg || {}).port === 'if' ? conds : vals).push(i));
          if (!inc.length) return fail('Connect a value to the top port and a condition to the bottom one');
          if (conds.some((i) => kinds[i] !== 'num' && kinds[i] !== 'map')) return fail('A condition is a number or a feature map');
          if (vals.some((i) => kinds[i] === 'tokens')) return fail("Token ids can't pass a gate. Embed the text first");
          if (!sameAs(vals, 'values')) return;
          for (const i of conds) addParams(inc[i], edgeSpecs(inc[i], { role: 'cond', fanIn: conds.length, inShape: kinds[i] === 'map' ? shapes[i] : null }));
          for (const i of vals) addParams(inc[i], []);
          addParams(n, nodeSpecs(n, {}));
          return;
        }
        case 'embed': {
          if (!data.vocab) return fail('An embedding reads text: pick the Text data');
          if (inc.length !== 1 || kinds[0] !== 'tokens') return fail('Connect the text input (and nothing else)');
          const D = clampInt(c.dim, 2, 256, 32);
          inf.kind = 'seq'; inf.shape = [data.T, D];
          addParams(n, nodeSpecs(n, { V: data.vocab.length, D, T: data.T }));
          return;
        }
        case 'attention': {
          if (inc.length !== 1 || kinds[0] !== 'seq') return fail(inc.length > 1 ? 'Attention reads one sequence. Add them up first' : 'Connect a sequence (an embedding, say)');
          const [T, D] = shapes[0], H = clampInt(c.heads, 1, 8, 2);
          if (D % H) return fail(`${D} features don't split into ${H} heads`);
          inf.kind = 'seq'; inf.shape = [T, D];
          addParams(n, nodeSpecs(n, { D }));
          return;
        }
        case 'dense': {
          if (inc.length !== 1 || kinds[0] !== 'seq') return fail(inc.length > 1 ? 'Dense reads one sequence. Add them up first' : 'Connect a sequence');
          if ((ACT[c.act] || {}).gate) return fail('Gated activations work on neurons. Pick another one');
          const [T, Din] = shapes[0];
          let Dout;
          if (c.out === 'vocab') {
            if (!data.vocab) return fail('“Vocabulary” size needs the Text data');
            Dout = data.vocab.length;
          } else Dout = clampInt(c.units, 1, 512, 32);
          let formula = null;
          if (c.act === 'formula') { formula = parseFormula(c.expr || 'z', ['z', 'x']); formulas.set(id, formula); }
          inf.kind = 'seq'; inf.shape = [T, Dout];
          addParams(n, nodeSpecs(n, { Din, Dout, formula }));
          return;
        }
        case 'norm': {
          if (inc.length !== 1 || kinds[0] !== 'seq') return fail('Connect one sequence');
          inf.kind = 'seq'; inf.shape = shapes[0].slice();
          addParams(n, nodeSpecs(n, { D: shapes[0][1] }));
          return;
        }
        case 'add': {
          if (!inc.length) return fail('Connect what to add up');
          if (kinds.some((k) => k === 'tokens')) return fail("Token ids can't be added. Embed the text first");
          sameAs(inc.map((_, i) => i), 'inputs');
          return;
        }
        case 'latent': {
          // Predictions in the top port, their targets in the bottom one, paired in order.
          const preds = [], tgts = [];
          inc.forEach((e, i) => ((e.cfg || {}).port === 'if' ? tgts : preds).push(i));
          if (!preds.length || !tgts.length) return fail('Connect predictions to the top port and what they should match to the bottom one');
          if (preds.length !== tgts.length) return fail(`${preds.length} prediction${preds.length === 1 ? '' : 's'} but ${tgts.length} target${tgts.length === 1 ? '' : 's'}: they pair up in order`);
          if (kinds.some((k) => k !== 'num')) return fail('It compares numbers. Pool feature maps first');
          if (inf.inLoop) return fail("A latent loss can't be inside a loop");
          for (const e of inc) addParams(e, []);
          inf.loss = 'latent';
          latents.push(id);
          return;
        }
        case 'output': {
          if (output) return fail('Only one output node is used');
          if (!inc.length) return fail('Connect what the network predicts');
          if (data.task === 'none') return fail('The Data loader gives no y, so there is nothing to predict. Return { x, y }, or train with a Latent loss');
          if (data.task === 'text') {
            if (inc.length !== 1 || kinds[0] !== 'seq') return fail('Connect the last layer: a Dense layer with one value per character');
            if (shapes[0][1] !== data.vocab.length) return fail(`The last layer gives ${shapes[0][1]} values per position; the text has ${data.vocab.length} characters. Set its size to “Vocabulary”`);
            inf.loss = 'seq'; output = id;
            return;
          }
          if (kinds.some((k) => k !== 'num')) return fail(kinds.includes('seq') ? 'A sequence predicts text: pick the Text data' : 'The output takes single numbers. Pool the maps first');
          if (data.task === 'regression') {
            const k = data.outputs ? data.outputs.length : 1;
            if (inc.length !== k) return fail(k === 1 ? 'Regression predicts one number: connect one node' : `Connect ${k} nodes, one per output (${data.outputs.map((o) => o.name).join(', ').slice(0, 120)}), in that order: ${inc.length} now`);
            inf.loss = 'mse'; output = id;
          } else if (inc.length === 1 && data.classes === 2) { inf.loss = 'bce'; output = id; }
          else if (inc.length === data.classes) { inf.loss = 'softmax'; output = id; }
          else fail(data.classes === 2 ? 'Connect one node (a logit), or two (one per class)' : `Connect ${data.classes} nodes, one per class (${inc.length} now)`);
          return;
        }
        default:
      }
    } catch (err) {
      fail(String((err && err.message) || err));
    }
  };

  groups.forEach((grp, gi) => {
    for (const id of grp.stuck) { const inf = info.get(id); inf.group = gi; inf.error = 'This node is on a loop without a loop edge. Delete one of the loop’s edges and draw it again'; }
    if (grp.loop) {
      // Twice: first without the loop edges (whose sources come later), so every node has a shape,
      // then with everything.
      for (const id of grp.nodes) { info.get(id).group = gi; compileNode(id, ins.get(id).filter((e) => !delayed.has(e.id)), grp); }
      for (const id of grp.nodes) info.get(id).error = '';
    }
    for (const id of grp.nodes) compileNode(id, ins.get(id), grp);
    if (grp.loop && grp.nodes.some((id) => info.get(id).error)) {
      for (const id of grp.nodes) if (!info.get(id).error) info.get(id).error = 'Another node of this loop has a problem';
    }
  });

  const order = groups.flatMap((g) => g.nodes);
  // Neurons that follow another (cfg.follow): their parameters, and their edges' in order, are an
  // exponential moving average of the other's (cfg.ema per step; 0 copies it), not trained. A JEPA's
  // target encoder follows its context encoder like this.
  const follows = [], followed = new Set();
  for (const id of followers) {
    const n = byId.get(id), c = n.cfg, s = byId.get(c.follow), inf = info.get(id);
    if (inf.error) continue;
    const mine = ins.get(id), theirs = s ? ins.get(s.id) : [];
    const pairs = [];
    const pair = (a, b) => {
      for (const [k, rec] of Object.entries(a.params || {})) {
        const src = (b.params || {})[k];
        if (!src || !src.data || !rec.data || src.data.length !== rec.data.length) return false;
        pairs.push([rec, src]);
      }
      return Object.keys(a.params || {}).length === Object.keys(b.params || {}).length;
    };
    const why = !s ? 'It follows a node that is gone'
      : s.id === id ? "It can't follow itself"
        : s.type !== n.type ? `It can only follow a ${n.type === 'conv' ? 'conv neuron' : 'neuron'}`
          : s.cfg.follow ? 'The node it follows follows another one itself'
            : info.get(s.id).error ? 'The node it follows has a problem'
              : (s.cfg.act !== c.act || (s.cfg.agg || 'sum') !== (c.agg || 'sum') || (s.cfg.bias !== false) !== (c.bias !== false)
                || (n.type === 'conv' && ['k', 'pad', 'stride'].some((k) => String(s.cfg[k]) !== String(c[k])))) ? `Give it the same settings as the node it follows (activation, ${n.type === 'conv' ? 'kernel, padding, stride' : 'sum'} and bias)`
                : mine.length !== theirs.length || mine.some((e, i) => (e.fn || 'linear') !== (theirs[i].fn || 'linear')) ? `It has ${mine.length} input${mine.length === 1 ? '' : 's'}, the node it follows ${theirs.length}: they pair up in order, with the same edge functions`
                  : !pair(n, s) || mine.some((e, i) => !pair(e, theirs[i])) ? "Its inputs' sizes differ from the node it follows"
                    : '';
    if (why) { inf.error = why; continue; }
    for (const [rec, src] of pairs) rec.data.set(src.data);
    follows.push({ id, pairs, m: Math.max(0, Math.min(0.9999, Number.isFinite(Number(c.ema)) ? Number(c.ema) : 0.99)) });
    followed.add(id);
    for (const e of mine) followed.add(e.id);
  }
  if (followers.length) for (const id of order) {
    const inf = info.get(id);
    if (!inf.error && ins.get(id).some((e) => info.get(e.from).error)) inf.error = 'An input has a problem';
  }
  if (output && info.get(output).error) output = null;
  for (let i = latents.length - 1; i >= 0; i--) if (info.get(latents[i]).error) latents.splice(i, 1);
  const params = order.flatMap((id) => nodeParams.get(id) || []);
  for (const p of params) if (followed.has(p.owner)) { p.t.rg = false; p.follows = true; }
  const own = new Map();
  for (const p of params) { let o = own.get(p.owner); if (!o) own.set(p.owner, (o = Object.create(null))); o[p.key] = p.t; }
  const prefixed = new Map();
  const P = (owner, prefix) => {
    const o = own.get(owner) || EMPTY;
    if (!prefix) return o;
    const key = `${owner}|${prefix}`;
    let r = prefixed.get(key);
    if (!r) {
      r = Object.create(null);
      for (const k of Object.keys(o)) if (k.startsWith(prefix)) r[k.slice(prefix.length)] = o[k];
      prefixed.set(key, r);
    }
    return r;
  };

  // Whether a neuron adds up plain w·x edges from numbers (weightedSum does those in one op).
  const plain = new Map();
  const plainSum = (id, c, inc) => {
    let v = plain.get(id);
    if (v === undefined) {
      v = inc.length > 0 && !['mean', 'product', 'max', 'min'].includes(c.agg)
        && inc.every((e) => (e.fn || 'linear') === 'linear' && info.get(e.from).kind === 'num');
      plain.set(id, v);
    }
    return v;
  };

  // One node's value from its input values xs.
  const evalNode = (id, xs, batch, res, opts) => {
    const n = byId.get(id), inf = info.get(id), c = n.cfg, inc = ins.get(id);
    switch (n.type) {
      case 'input': return batch.input ? batch.input(id, c.feature) : batch.feature(c.feature);
      case 'loader': return batch.input ? batch.input(id, data.loader) : batch.feature(data.loader);
      case 'resize': return resizeMap(xs[0], inf.shape[0], inf.shape[1], c.fit);
      case 'neuron': {
        const a = ACT[c.act] || ACT.linear, me = P(id);
        let z = PLAIN_SUMS && plainSum(id, c, inc) ? weightedSum(xs, inc.map((e) => P(e.id).w)) : null;
        if (!z) z = aggregate(inc.map((e, i) => edgeApply(e.fn || 'linear', xs[i], P(e.id, e.fn === 'formula' ? 'f.' : ''), formulas.get(e.id), info.get(e.from).kind === 'map')), c.agg);
        if (me.b) z = add(z, me.b);
        if (a.gate) {
          let g = inc.length ? inc.map((e, i) => (info.get(e.from).kind === 'map' ? dotMap(xs[i], P(e.id).v) : mul(xs[i], P(e.id).v))).reduce((s, t) => add(s, t)) : scalar(0);
          if (me.c) g = add(g, me.c);
          res.pre.set(id, g);
          return mul(a.gate(g, P(id, 'a.')), z);
        }
        res.pre.set(id, z);
        return activate(c.act, z, P(id, 'a.'), formulas.get(id));
      }
      case 'conv': {
        const me = P(id), k = clampInt(c.k, 1, 7, 3), stride = clampInt(c.stride, 1, 2, 1), pad = c.pad === 'valid' ? 0 : Math.floor(k / 2);
        let z = inc.map((e, i) => conv2d(xs[i], P(e.id).k, pad, stride)).reduce((s, t) => add(s, t));
        if (me.b) z = add(z, me.b);
        res.pre.set(id, z);
        return activate(c.act, z, P(id, 'a.'), formulas.get(id));
      }
      case 'pool': return pool2(xs[0], c.mode === 'avg' ? 'avg' : 'max');
      case 'gpool': return rowReduce(xs[0], c.mode === 'max' ? 'max' : 'mean');
      case 'formula': {
        const env = Object.create(null);
        inc.forEach((e, i) => { env[`x${i + 1}`] = xs[i]; });
        env.x = xs[0];
        return evalFormula(formulas.get(id).ast, env, P(id, 'f.'));
      }
      case 'gate': {
        let z = P(id).c || scalar(0), value = null;
        inc.forEach((e, i) => {
          if ((e.cfg || {}).port === 'if') { const w = P(e.id).w; z = add(z, info.get(e.from).kind === 'map' ? dotMap(xs[i], w) : mul(xs[i], w)); }
          else value = value ? add(value, xs[i]) : xs[i];
        });
        res.pre.set(id, z);
        const g = c.hard ? hardStep(z) : F.sigmoid(z);
        res.gates.set(id, g);
        if (inf.inLoop) return value || g;
        return value ? mul(g, value) : g;
      }
      case 'embed': {
        const me = P(id), D = me.E.shape[1];
        const pos = c.pos === 'learned' ? me.P : c.pos === 'sine' ? sinusoid(data.T, D) : null;
        return embedTokens(xs[0], me.E, pos);
      }
      case 'attention': {
        const me = P(id), x = xs[0];
        const a = attend(linearLast(x, me.q), linearLast(x, me.k), linearLast(x, me.v), clampInt(c.heads, 1, 8, 2), c.causal !== false);
        res.attn.set(id, a.attn);
        return linearLast(a, me.o);
      }
      case 'dense': {
        const me = P(id), z = linearLast(xs[0], me.W, me.b || null);
        res.pre.set(id, z);
        return activate(c.act, z, P(id, 'a.'), formulas.get(id));
      }
      case 'norm': { const me = P(id); return layerNorm(xs[0], me.g, me.b); }
      case 'add': return aggregate(xs, c.mode);
      case 'latent': {
        // How far each prediction is from its target, per sample. Targets get no gradient: the
        // network learns to predict them, not to move them (with normalizing, 2 − 2·cos per pair set).
        const pr = [], tg = [];
        inc.forEach((e, i) => ((e.cfg || {}).port === 'if' ? tg : pr).push(xs[i]));
        let ps = pr, ts = tg.map((t) => new Tensor(t.data, t.shape));
        if (c.norm !== false) { ps = unitVector(ps); ts = unitVector(ts); }
        let d = null;
        for (let i = 0; i < ps.length; i++) { const diff = sub(ps[i], ts[i]), sq = mul(diff, diff); d = d ? add(d, sq) : sq; }
        if (opts.loss) {
          const w = Number.isFinite(Number(c.weight)) ? Number(c.weight) : 1, sp = Number(c.spread) || 0;
          const miss = mul(sumAll(d), scalar(1 / batch.B));
          const term = mul(sp > 0 && batch.B > 1 ? add(miss, mul(spreadLoss(pr), scalar(sp))) : miss, scalar(w));
          res.latent = res.latent ? add(res.latent, term) : term;
          res.latentMiss = (res.latentMiss || 0) + miss.data[0];
        }
        return d;
      }
      case 'output': {
        if (id !== output) return null;
        // Several outputs (an app's model): the loss counts them all (weighted, for an agent);
        // the node shows the first one.
        if (inf.loss === 'mse') {
          res.preds = xs;
          if (opts.loss) res.loss = batch.ys ? mseMulti(xs, batch.ys, batch.ws || null) : mse(xs[0], batch.y);
          return xs[0];
        }
        if (inf.loss === 'bce') {
          res.logits = xs;
          if (opts.loss) res.loss = bceLogits(xs[0], batch.y);
          return new Tensor(Float64Array.from(xs[0].data, sigmoidN), xs[0].shape);
        }
        if (inf.loss === 'seq') {
          const z = xs[0], V = z.shape[2], R = z.size / V;
          res.logits = [z];
          if (opts.loss && batch.targets) { res.loss = seqCE(z, batch.targets); res.probs = res.loss.probs; } else res.probs = softmaxLast(z);
          const best = new Float64Array(R);
          for (let r = 0; r < R; r++) { let b = 0; for (let j = 1; j < V; j++) if (res.probs[r * V + j] > res.probs[r * V + b]) b = j; best[r] = b; }
          return new Tensor(best, z.shape.slice(0, 2));
        }
        res.logits = xs;
        res.probs = Array.from({ length: batch.B }, (_, i) => softmaxProbs(xs, i));
        if (opts.loss) res.loss = softmaxCE(xs, batch.labels);
        return new Tensor(Float64Array.from(res.probs, (p) => p.indexOf(Math.max(...p))), [batch.B]);
      }
      default: return null;
    }
  };

  const run = (batch, opts = {}) => {
    const outsT = new Map(), pre = new Map();
    const res = { outs: outsT, pre, loss: null, probs: null, logits: null, preds: null, gates: new Map(), passes: new Map(), loops: [], attn: new Map() };
    const B = batch.B;
    let extra = null;
    const zerosOf = (src) => {
      const inf = info.get(src), s = inf.kind === 'seq' ? [batch.L || inf.shape[0], inf.shape[1]] : inf.shape || [];
      return new Tensor(new Float64Array(B * s.reduce((a, b) => a * b, 1)), [B, ...s]);
    };
    for (const grp of groups) {
      const live = grp.nodes.filter((id) => !info.get(id).error);
      if (!grp.loop) {
        for (const id of live) { const v = evalNode(id, ins.get(id).map((e) => outsT.get(e.from)), batch, res, opts); if (v) outsT.set(id, v); }
        continue;
      }
      if (live.length !== grp.nodes.length) continue;
      // A loop: every pass runs its nodes in order; a loop edge reads its source's value from the
      // pass before (zeros on the first). r is the share of each sample still running: after a
      // pass it's multiplied by the gates' g, and a node's new value counts only by r (the rest
      // keeps its old value), so a closed gate freezes that sample's loop where it is.
      let prev = null, r = null, used = null, ran = 0;
      for (let p = 0; p < grp.passes; p++) {
        const cur = new Map();
        let gp = null;
        for (const id of live) {
          let v = evalNode(id, ins.get(id).map((e) => (delayed.has(e.id) ? (prev && prev.get(e.from)) || zerosOf(e.from) : outsT.get(e.from))), batch, res, opts);
          const old = prev && prev.get(id);
          if (r && old) v = add(mul(r, v), mul(sub(ONE_T, r), old));
          cur.set(id, v);
          outsT.set(id, v);
          if (byId.get(id).type === 'gate') gp = gp ? mul(gp, res.gates.get(id)) : res.gates.get(id);
        }
        used = used ? add(used, r || ONE_T) : ONE_T;
        ran = p + 1;
        prev = cur;
        if (gp) r = r ? mul(r, gp) : gp;
        if (r) { let m = 0; for (let i = 0; i < r.size; i++) if (r.data[i] > m) m = r.data[i]; if (m < 1e-3) break; }
      }
      res.loops.push({ nodes: live, edges: grp.loopEdges, ran, max: grp.passes, used });
      for (const id of live) {
        if (byId.get(id).type !== 'gate') continue;
        res.passes.set(id, used);
        const cost = Number(byId.get(id).cfg.cost) || 0;
        if (cost > 0 && opts.loss) { const term = mul(sumAll(used), scalar(cost / used.size)); extra = extra ? add(extra, term) : term; }
      }
    }
    if (res.latent) { res.loss = res.loss ? add(res.loss, res.latent) : res.latent; }
    if (res.loss && extra) res.loss = add(res.loss, extra);
    return res;
  };

  // What training follows the steps with: moving the followers' parameters toward their sources.
  const afterStep = () => {
    for (const f of follows) for (const [rec, src] of f.pairs) {
      const a = rec.data, b = src.data, m = f.m;
      for (let i = 0; i < a.length; i++) a[i] = m * a[i] + (1 - m) * b[i];
    }
  };

  // The inputs that only feed Resize nodes: they take a picture of any size (imageBatch).
  const anySize = new Set(ids.filter((id) => {
    if (!['input', 'loader'].includes(byId.get(id).type)) return false;
    const to = ids.filter((t) => ins.get(t).some((e) => e.from === id));
    return to.length > 0 && to.every((t) => byId.get(t).type === 'resize');
  }));

  return { order, groups, info, params, anySize, output, outputLoss: output ? info.get(output).loss : null, latents, follows, afterStep, trainable: !!output || latents.length > 0, formulas, ins, delayed, run };
}

function aggregate(terms, agg) {
  if (!terms.length) return scalar(0);
  if (agg === 'mean') return mul(terms.reduce((s, t) => add(s, t)), scalar(1 / terms.length));
  if (agg === 'product') return terms.reduce((s, t) => mul(s, t));
  if (agg === 'max') return terms.reduce((s, t) => max2(s, t));
  if (agg === 'min') return terms.reduce((s, t) => min2(s, t));
  return terms.reduce((s, t) => add(s, t));
}

// Accuracy and loss of a batch, without a tape.
function measure(net, batch) {
  if (!batch.B) return { loss: NaN, acc: NaN, latent: NaN };
  const res = net.run(batch, { loss: true });
  if (!res.loss) return { loss: NaN, acc: NaN, latent: NaN };
  let acc = NaN;
  if (net.outputLoss === 'bce') {
    const p = res.outs.get(net.output);
    let ok = 0;
    for (let i = 0; i < batch.B; i++) ok += (at(p, i) > 0.5 ? 1 : 0) === batch.labels[i] ? 1 : 0;
    acc = ok / batch.B;
  } else if (net.outputLoss === 'softmax') {
    const p = res.outs.get(net.output);
    let ok = 0;
    for (let i = 0; i < batch.B; i++) ok += at(p, i) === batch.labels[i] ? 1 : 0;
    acc = ok / batch.B;
  } else if (net.outputLoss === 'seq') {
    const best = res.outs.get(net.output).data, tg = batch.targets;
    let ok = 0, n = 0;
    for (let r = 0; r < tg.length; r++) { if (tg[r] < 0) continue; n++; if (best[r] === tg[r]) ok++; }
    acc = n ? ok / n : NaN;
  }
  return { loss: res.loss.data[0], acc, latent: res.latentMiss != null ? res.latentMiss : NaN };
}

// Text from a trained network: start from prompt ids, append `length` sampled characters.
// temperature 0 picks the likeliest one each time.
function generate(net, data, promptIds, length, temperature, rng) {
  const ids = Array.from(promptIds);
  if (!ids.length) ids.push(0);
  rng = rng || rngFrom(1);
  for (let k = 0; k < length; k++) {
    const res = net.run(textBatch(data, ids), {});
    const z = res.logits && res.logits[0];
    if (!z) break;
    const V = z.shape[2], L = z.shape[1], o = (L - 1) * V;
    let next = 0;
    if (!(temperature > 0)) { for (let j = 1; j < V; j++) if (z.data[o + j] > z.data[o + next]) next = j; }
    else {
      let m = -Infinity;
      for (let j = 0; j < V; j++) m = Math.max(m, z.data[o + j] / temperature);
      const p = new Float64Array(V);
      let s = 0;
      for (let j = 0; j < V; j++) { p[j] = Math.exp(z.data[o + j] / temperature - m); s += p[j]; }
      let u = rng() * s;
      for (next = 0; next < V - 1; next++) { u -= p[next]; if (u <= 0) break; }
    }
    ids.push(next);
  }
  return ids;
}

// ── Training ────────────────────────────────────────────────────────────────────────────────
const OPTIMIZERS = [{ id: 'sgd', label: 'SGD' }, { id: 'momentum', label: 'Momentum' }, { id: 'adam', label: 'Adam' }];
const DEFAULT_TRAIN = { lr: 0.03, optimizer: 'adam', batch: 16, reg: 'none', regRate: 0.001, clip: 5, speed: 2 };

class Trainer {
  constructor(seed = 1) { this.seed = seed; this.reset(); }

  reset() {
    this.rng = rngFrom(this.seed);
    this.state = new Map();
    this.steps = 0;
    this.seen = 0;
    this.history = [];
    this.perm = null;
    this.pos = 0;
  }

  nextIdx(data, size) {
    const n = data.train.length;
    if (!this.perm || this.perm.length !== n || this.pos + size > n) {
      this.perm = Int32Array.from(data.train);
      for (let i = n - 1; i > 0; i--) { const j = this.rng.int(i + 1); const t = this.perm[i]; this.perm[i] = this.perm[j]; this.perm[j] = t; }
      this.pos = 0;
    }
    const idx = this.perm.slice(this.pos, this.pos + size);
    this.pos += size;
    return idx;
  }

  // One step on a minibatch of data's training samples. Returns its loss (NaN when the network
  // diverged), or null when there's nothing to train.
  step(net, data, cfg = DEFAULT_TRAIN) {
    if (!(net.output || (net.latents && net.latents.length)) || !data.train.length) return null;
    const size = Math.max(1, Math.min(clampInt(cfg.batch, 1, 1000, 16), data.train.length));
    return this.stepBatch(net, batchOf(data, this.nextIdx(data, size), this.rng), cfg);
  }

  // One step on a batch made elsewhere (makeBatch, or an app's: { B, feature(id), y | ys, ws?,
  // labels? }).
  stepBatch(net, batch, cfg = DEFAULT_TRAIN) {
    if (!(net.output || (net.latents && net.latents.length)) || !batch.B) return null;
    const size = batch.B;
    const live = net.params.filter((p) => p.t.rg);
    for (const p of live) p.t.grad = null;
    const { value: res, tape } = record(() => net.run(batch, { loss: true }));
    if (!res.loss) return null;
    const loss = res.loss.data[0];
    if (!Number.isFinite(loss)) return NaN;
    backward(res.loss, tape);
    const lr = Number(cfg.lr) || 0.03, reg = cfg.reg, lambda = Number(cfg.regRate) || 0;
    let norm2 = 0;
    for (const p of live) {
      const g = p.t.grad;
      if (!g) continue;
      if (reg && reg !== 'none' && lambda > 0 && p.tag === 'weight') {
        const w = p.rec.data;
        for (let i = 0; i < g.length; i++) g[i] += reg === 'l1' ? lambda * Math.sign(w[i]) : lambda * w[i];
      }
      for (let i = 0; i < g.length; i++) { if (!Number.isFinite(g[i])) g[i] = 0; norm2 += g[i] * g[i]; }
    }
    const clip = Number(cfg.clip) || 0, scale = clip > 0 && norm2 > clip * clip ? clip / Math.sqrt(norm2) : 1;
    for (const p of live) {
      const g = p.t.grad;
      if (!g) continue;
      const w = p.rec.data;
      let s = this.state.get(p.rec);
      if (!s || s.m.length !== w.length) { s = { m: new Float64Array(w.length), v: new Float64Array(w.length), t: 0 }; this.state.set(p.rec, s); }
      s.t++;
      for (let i = 0; i < w.length; i++) {
        const gi = g[i] * scale;
        if (cfg.optimizer === 'sgd') w[i] -= lr * gi;
        else if (cfg.optimizer === 'momentum') { s.m[i] = 0.9 * s.m[i] + gi; w[i] -= lr * s.m[i]; }
        else {
          s.m[i] = 0.9 * s.m[i] + 0.1 * gi;
          s.v[i] = 0.999 * s.v[i] + 0.001 * gi * gi;
          const mh = s.m[i] / (1 - 0.9 ** s.t), vh = s.v[i] / (1 - 0.999 ** s.t);
          w[i] -= (lr * mh) / (Math.sqrt(vh) + 1e-8);
        }
      }
    }
    if (net.afterStep) net.afterStep();
    this.steps++;
    this.seen += size;
    return loss;
  }

  // Loss and accuracy on the whole training and test sets; kept in history.
  evaluate(net, data) {
    if (!(net.output || (net.latents && net.latents.length))) return null;
    if (!data._trainBatch) {
      const cap = EVAL_CAP[data.kind] || 1000;
      data._trainBatch = batchOf(data, data.train.slice(0, cap));
      data._testBatch = batchOf(data, data.test.slice(0, cap));
    }
    const tr = measure(net, data._trainBatch), te = measure(net, data._testBatch);
    const point = { step: this.steps, epoch: data.train.length ? this.seen / data.train.length : 0, train: tr.loss, test: te.loss, trainAcc: tr.acc, testAcc: te.acc };
    if (net.latents && net.latents.length) { point.trainLatent = tr.latent; point.testLatent = te.latent; }
    const last = this.history[this.history.length - 1];
    if (!last || last.step !== point.step) this.history.push(point);
    if (this.history.length > 600) this.history = this.history.filter((_, i) => i % 2 === 0);
    return point;
  }
}

// Starts every parameter over: a fresh random value, or its starting value when it has one
// (rec.init, set by an example network). Frozen parameters stay frozen.
function reinitialize(graph, data, seed) {
  for (const o of [...graph.nodes, ...graph.edges]) for (const rec of Object.values(o.params || {})) rec.data = null;
  return compile(graph, data, rngFrom(seed || 1));
}

// ── Reading data files ──────────────────────────────────────────────────────────────────────
// Pure parsers for the files a dataset comes from. main.js reads the bytes and decompresses
// (gzip, zip's deflate); everything here is plain data in, plain data out, with every size
// capped. A table source is { name, columns: [{ name, values }], target? }; an image source is
// described at fromImages.
const MAX_CELLS = 5e6, MAX_UNZIPPED = 256 * 1024 * 1024;
const utf8 = (u8) => new TextDecoder().decode(u8);
const cellText = (v) => (v == null ? '' : typeof v === 'number' ? v : typeof v === 'boolean' ? (v ? '1' : '0') : typeof v === 'string' ? v : '');

// Delimited text → rows of strings. Quotes as in RFC 4180 ("a ""b""", newlines inside quotes).
function parseDelimited(text, delim) {
  const rows = [], n = text.length;
  let row = [], i = 0;
  while (i < n && rows.length <= MAX_ROWS) {
    let cell;
    if (text[i] === '"') {
      let s = '', j = i + 1;
      for (;;) {
        const q = text.indexOf('"', j);
        if (q < 0) { s += text.slice(j); j = n; break; }
        s += text.slice(j, q);
        if (text[q + 1] === '"') { s += '"'; j = q + 2; } else { j = q + 1; break; }
      }
      // Anything between the closing quote and the delimiter is kept, as spreadsheets do.
      let k = j;
      while (k < n && text[k] !== delim && text[k] !== '\n' && text[k] !== '\r') k++;
      cell = s + text.slice(j, k);
      i = k;
    } else {
      let k = i;
      while (k < n && text[k] !== delim && text[k] !== '\n' && text[k] !== '\r') k++;
      cell = text.slice(i, k);
      i = k;
    }
    row.push(cell);
    if (i >= n) { rows.push(row); row = null; break; }
    if (text[i] === delim) { i++; if (i >= n) { row.push(''); rows.push(row); row = null; } continue; }
    if (text[i] === '\r' && text[i + 1] === '\n') i++;
    i++;
    rows.push(row);
    row = [];
  }
  if (row && row.length) rows.push(row);
  return rows;
}

// Rows of cells (the first one a header, unless it's all numbers) → a table source.
function tableFromRows(rows, name = '') {
  rows = rows.filter((r) => Array.isArray(r) && r.some((c) => String(c ?? '').trim() !== ''));
  if (rows.length < 2) throw new Error('This table has fewer than two rows');
  const width = Math.min(MAX_COLUMNS, Math.max(...rows.slice(0, 1000).map((r) => r.length)));
  const header = rows[0];
  const hasHeader = header.some((h) => String(h ?? '').trim() && !Number.isFinite(cellNum(h)));
  const names = [], seen = new Set();
  for (let j = 0; j < width; j++) {
    let nm = hasHeader ? String(header[j] ?? '').trim().slice(0, 80) : '';
    if (!nm) nm = `column ${j + 1}`;
    let u = nm, k = 2;
    while (seen.has(u)) u = `${nm} (${k++})`;
    seen.add(u);
    names.push(u);
  }
  const body = rows.slice(hasHeader ? 1 : 0, (hasHeader ? 1 : 0) + MAX_ROWS);
  if (body.length * width > MAX_CELLS) throw new Error(`This table is too large (${body.length} rows × ${width} columns)`);
  return { name, columns: names.map((nm, j) => ({ name: nm, values: body.map((r) => cellText(r[j])) })) };
}

// CSV, TSV or any delimited text (the delimiter is the one the first line has most of).
function parseCSV(text, name = '') {
  text = String(text).replace(/^\uFEFF/, '');
  const first = (text.slice(0, 20000).split(/\r?\n/).find((l) => l.trim()) || '');
  const delim = [',', '\t', ';', '|'].map((d) => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  return tableFromRows(parseDelimited(text, delim), name);
}

// JSON: an array of row objects, an array of arrays (first row the header), or an object of
// column arrays.
function parseJSONTable(json, name = '') {
  if (Array.isArray(json)) {
    if (!json.length) throw new Error('This JSON has no rows');
    if (Array.isArray(json[0])) return tableFromRows(json.slice(0, MAX_ROWS + 1).map((r) => (Array.isArray(r) ? r.slice(0, MAX_COLUMNS).map(cellText) : [])), name);
    const keys = [], seen = new Set();
    for (const row of json.slice(0, 1000)) if (row && typeof row === 'object') for (const k of Object.keys(row)) if (!seen.has(k) && keys.length < MAX_COLUMNS) { seen.add(k); keys.push(k); }
    if (!keys.length) throw new Error("This JSON's rows have no fields");
    const rows = json.slice(0, MAX_ROWS);
    if (rows.length * keys.length > MAX_CELLS) throw new Error('This table is too large');
    return { name, columns: keys.map((k) => ({ name: k.slice(0, 80), values: rows.map((r) => cellText(r && typeof r === 'object' ? r[k] : null)) })) };
  }
  if (json && typeof json === 'object') {
    const keys = Object.keys(json).filter((k) => Array.isArray(json[k])).slice(0, MAX_COLUMNS);
    if (keys.length > 1) return { name, columns: keys.map((k) => ({ name: k.slice(0, 80), values: json[k].slice(0, MAX_ROWS).map(cellText) })) };
    if (keys.length === 1) return parseJSONTable(json[keys[0]], name);
  }
  throw new Error("This JSON isn't a table: use an array of rows or an object of columns");
}

// ── Excel (.xlsx): a zip of XML files. The first sheet is read; cells are values (formulas
// count by their cached result).
const XML_ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const xmlText = (s) => s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/g, (m, e) => {
  if (e[0] !== '#') return XML_ENT[e] ?? m;
  const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
});
function xlsxSharedStrings(xml) {
  const out = [], re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = re.exec(xml)) && out.length < 2e6) {
    const body = m[1].replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
    let s = '', t;
    const tr = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    while ((t = tr.exec(body))) s += xmlText(t[1]);
    out.push(s);
  }
  return out;
}
const colIndex = (letters) => { let n = 0; for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };
function parseXlsxSheet(xml, shared = []) {
  const rows = [], rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  let r;
  while ((r = rowRe.exec(xml)) && rows.length <= MAX_ROWS) {
    const ra = /\br="(\d+)"/.exec(r[1]), at = ra ? Number(ra[1]) - 1 : rows.length;
    const row = [], cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g, body = r[2] || '';
    let c, col = 0;
    while ((c = cellRe.exec(body))) {
      const attrs = c[1], inner = c[2] || '';
      const ref = /\br="([A-Z]{1,3})\d*"/.exec(attrs);
      if (ref) col = colIndex(ref[1]);
      if (col < MAX_COLUMNS) {
        const type = (/\bt="(\w+)"/.exec(attrs) || [])[1] || 'n';
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
        let val = '';
        if (type === 's') val = v ? shared[Number(v[1])] ?? '' : '';
        else if (type === 'inlineStr') { const tr = /<t\b[^>]*>([\s\S]*?)<\/t>/g; let t; while ((t = tr.exec(inner))) val += xmlText(t[1]); }
        else if (type === 'b') val = v ? (v[1].trim() === '1' ? '1' : '0') : '';
        else if (type !== 'e') val = v ? xmlText(v[1]) : '';
        row[col] = val;
      }
      col++;
    }
    while (rows.length < at && rows.length < MAX_ROWS) rows.push([]);
    rows.push(Array.from(row, (x) => x ?? ''));
  }
  return rows;
}

// ── Zip (for .xlsx and .npz): the central directory's entries, and one entry's bytes.
// inflate(bytes) → Promise<Uint8Array> undoes raw deflate (main.js: DecompressionStream).
function zipEntries(bytes) {
  const n = bytes.length, dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = n - 22; i >= Math.max(0, n - 65558); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("This isn't a zip file");
  const count = dv.getUint16(eocd + 10, true), cd = dv.getUint32(eocd + 16, true);
  if (count === 0xffff || cd === 0xffffffff) throw new Error('Zip64 files are not supported');
  const out = [];
  let p = cd;
  for (let k = 0; k < count && k < 20000; k++) {
    if (p + 46 > n || dv.getUint32(p, true) !== 0x02014b50) throw new Error('This zip file is damaged');
    const nameLen = dv.getUint16(p + 28, true), extra = dv.getUint16(p + 30, true), comment = dv.getUint16(p + 32, true);
    out.push({ name: utf8(bytes.subarray(p + 46, p + 46 + nameLen)), method: dv.getUint16(p + 10, true), csize: dv.getUint32(p + 20, true), usize: dv.getUint32(p + 24, true), local: dv.getUint32(p + 42, true) });
    p += 46 + nameLen + extra + comment;
  }
  return out;
}
async function zipRead(bytes, entry, inflate) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), p = entry.local;
  if (p + 30 > bytes.length || dv.getUint32(p, true) !== 0x04034b50) throw new Error('This zip file is damaged');
  if (entry.usize > MAX_UNZIPPED) throw new Error(`${entry.name} is too large`);
  const start = p + 30 + dv.getUint16(p + 26, true) + dv.getUint16(p + 28, true);
  const data = bytes.subarray(start, start + entry.csize);
  if (entry.method === 0) return data;
  if (entry.method !== 8) throw new Error(`${entry.name} uses a compression method that isn't supported`);
  const out = await inflate(data);
  if (out.length > MAX_UNZIPPED) throw new Error(`${entry.name} is too large`);
  return out;
}

// ── NumPy .npy: { dtype, shape, data (a typed array; 64-bit integers become Float64Array) }.
const NPY_TYPES = {
  '|u1': [Uint8Array, 1], '<u1': [Uint8Array, 1], '|b1': [Uint8Array, 1], '|i1': [Int8Array, 1], '<i1': [Int8Array, 1],
  '<i2': [Int16Array, 2], '<u2': [Uint16Array, 2], '<i4': [Int32Array, 4], '<u4': [Uint32Array, 4],
  '<f4': [Float32Array, 4], '<f8': [Float64Array, 8], '<i8': ['i8', 8], '<u8': ['u8', 8],
};
function parseNPY(bytes) {
  if (bytes.length < 12 || bytes[0] !== 0x93 || utf8(bytes.subarray(1, 6)) !== 'NUMPY') throw new Error("This isn't a NumPy array (.npy)");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), major = bytes[6];
  const hstart = major === 1 ? 10 : 12, hlen = major === 1 ? dv.getUint16(8, true) : dv.getUint32(8, true);
  const header = utf8(bytes.subarray(hstart, hstart + Math.min(hlen, 4096)));
  const descr = (/'descr'\s*:\s*'([^']+)'/.exec(header) || [])[1], shapeText0 = (/'shape'\s*:\s*\(([^)]*)\)/.exec(header) || [])[1];
  if (!descr || shapeText0 == null) throw new Error("This array's header isn't understood");
  if (/'fortran_order'\s*:\s*True/.test(header)) throw new Error('Fortran-ordered arrays are not supported (save with C order)');
  const shape = shapeText0.split(',').map((s) => s.trim()).filter(Boolean).map(Number);
  if (shape.some((d) => !Number.isInteger(d) || d < 0)) throw new Error("This array's shape isn't understood");
  const t = NPY_TYPES[descr];
  if (!t) throw new Error(`NumPy type ${descr} is not supported`);
  const count = shape.reduce((a, b) => a * b, 1), off = hstart + hlen, nbytes = count * t[1];
  if (nbytes > MAX_UNZIPPED) throw new Error('This array is too large');
  if (off + nbytes > bytes.length) throw new Error('This array is cut short');
  const buf = bytes.slice(off, off + nbytes).buffer;
  let data;
  if (t[0] === 'i8') data = Float64Array.from(new BigInt64Array(buf), (v) => Number(v));
  else if (t[0] === 'u8') data = Float64Array.from(new BigUint64Array(buf), (v) => Number(v));
  else data = new t[0](buf);
  return { dtype: descr, shape, data };
}
const npzPick = (arrays, ...keys) => keys.map((k) => arrays[k]).find(Boolean);

// { name: npy } (an .npz) → an image source: x [N, H, W] or [N, H, W, C] (channels averaged;
// values 0–1 are scaled to 0–255), y [N] class numbers. x_train/y_train (+ x_test/y_test), or x/y.
function imagesFromNpz(arrays, name = '') {
  const xtr = npzPick(arrays, 'x_train', 'train_x', 'x', 'X', 'images'), ytr = npzPick(arrays, 'y_train', 'train_y', 'y', 'Y', 'labels');
  const xte = npzPick(arrays, 'x_test', 'test_x'), yte = npzPick(arrays, 'y_test', 'test_y');
  if (!xtr || !ytr) throw new Error('The .npz needs x_train and y_train (or x and y)');
  const convert = (x, y) => {
    if (x.shape.length < 3 || x.shape.length > 4) throw new Error(`Images are [N, height, width] or [N, height, width, channels]; this x is [${x.shape.join(', ')}]`);
    const [n, H, W] = x.shape, C = x.shape[3] || 1;
    if (y.data.length !== n) throw new Error(`x has ${n} samples and y has ${y.data.length}`);
    let max = 0;
    for (let i = 0; i < Math.min(x.data.length, 200000); i++) if (x.data[i] > max) max = x.data[i];
    const scale = max <= 1.0001 ? 255 : 1, out = new Uint8Array(n * H * W);
    for (let i = 0; i < n * H * W; i++) {
      let s = 0;
      for (let c = 0; c < C; c++) s += Number(x.data[i * C + c]);
      out[i] = Math.max(0, Math.min(255, Math.round((s / C) * scale)));
    }
    return { x: out, y: Int32Array.from(y.data, (v) => Math.round(Number(v))), n };
  };
  const src = { name, H: xtr.shape[1], W: xtr.shape[2] };
  const tr = convert(xtr, ytr);
  if (xte && yte) { src.train = tr; src.test = convert(xte, yte); } else Object.assign(src, tr);
  return src;
}

// { name: npy } → a table source: x [N, F] gives columns x1…xF, y [N] the target.
function tableFromNpz(arrays, name = '') {
  const parts = [[npzPick(arrays, 'x_train', 'train_x', 'x', 'X'), npzPick(arrays, 'y_train', 'train_y', 'y', 'Y')], [npzPick(arrays, 'x_test', 'test_x'), npzPick(arrays, 'y_test', 'test_y')]].filter(([x, y]) => x && y);
  if (!parts.length) throw new Error('The .npz needs x and y arrays');
  const F0 = parts[0][0].shape.length === 1 ? 1 : parts[0][0].shape[1];
  if (parts[0][0].shape.length > 2) throw new Error(`A table is x [N, features]; this x is [${parts[0][0].shape.join(', ')}]`);
  const F = Math.min(F0, MAX_COLUMNS - 1), cols = Array.from({ length: F }, (_, j) => ({ name: `x${j + 1}`, values: [] })), target = { name: 'y', values: [] };
  for (const [x, y] of parts) {
    const n = x.shape[0];
    if (y.data.length !== n) throw new Error(`x has ${n} samples and y has ${y.data.length}`);
    if (cols[0].values.length + n > MAX_ROWS) break;
    for (let i = 0; i < n; i++) { for (let j = 0; j < F; j++) cols[j].values.push(Number(x.data[i * F0 + j])); target.values.push(Number(y.data[i])); }
  }
  return { name, columns: [...cols, target], target: 'y' };
}

// ── IDX (MNIST's format): { dims, data: Uint8Array }.
function parseIDX(bytes) {
  if (bytes.length < 8 || bytes[0] !== 0 || bytes[1] !== 0 || bytes[2] !== 0x08) throw new Error("This isn't an IDX file of bytes");
  const nd = bytes[3];
  if (nd < 1 || nd > 4) throw new Error('This IDX file has a strange number of dimensions');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), dims = [];
  for (let i = 0; i < nd; i++) dims.push(dv.getUint32(4 + 4 * i, false));
  const count = dims.reduce((a, b) => a * b, 1), off = 4 + 4 * nd;
  if (off + count > bytes.length) throw new Error('This IDX file is cut short');
  return { dims, data: bytes.subarray(off, off + count) };
}
// The four IDX files of a Keras image set → an image source.
function idxImages(trainX, trainY, testX, testY, classNames) {
  const part = (X, Y) => {
    const x = parseIDX(X), y = parseIDX(Y);
    if (x.dims.length !== 3 || y.dims.length !== 1 || x.dims[0] !== y.dims[0]) throw new Error("These IDX files don't fit together");
    return { x: x.data, y: y.data, n: x.dims[0], H: x.dims[1], W: x.dims[2] };
  };
  const tr = part(trainX, trainY), te = part(testX, testY);
  return { H: tr.H, W: tr.W, classNames, train: tr, test: te };
}

// ── Saving ──────────────────────────────────────────────────────────────────────────────────
const LIMITS = { nodes: 400, edges: 3000, paramSize: 65536, paramDim: 4096, text: 2000, code: 20000, files: 8 };
const ID_RE = /^[ne][0-9]{1,6}$/;
const round = (v) => (Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : 0);

function writeGraph(graph) {
  const params = (p) => Object.fromEntries(Object.entries(p || {}).filter(([, r]) => r.data).map(([k, r]) => [k, { shape: r.shape, data: Array.from(r.data, round), learnable: r.learnable !== false, ...(r.init ? { init: r.init.map(round) } : {}) }]));
  return {
    nodes: graph.nodes.map((n) => ({ id: n.id, type: n.type, x: Math.round(n.x), y: Math.round(n.y), ...(n.w ? { w: n.w, h: n.h } : {}), cfg: n.cfg, params: params(n.params) })),
    edges: graph.edges.map((e) => ({ id: e.id, from: e.from, to: e.to, fn: e.fn || 'linear', ...(e.loop ? { loop: true } : {}), cfg: e.cfg || {}, params: params(e.params) })),
  };
}

// A saved graph is data from a file: every field is checked, every size capped. Throws with a
// message when it isn't a network.
function readGraph(json) {
  if (!json || !Array.isArray(json.nodes) || !Array.isArray(json.edges)) throw new Error("This file isn't a saved network");
  if (json.nodes.length > LIMITS.nodes || json.edges.length > LIMITS.edges) throw new Error('This network is too large');
  const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  const str = (v, d = '') => (typeof v === 'string' ? v.slice(0, LIMITS.text) : d);
  const readParams = (p) => {
    const out = {};
    if (!p || typeof p !== 'object') return out;
    for (const [k, r] of Object.entries(p)) {
      if (!/^[a-z]?\.?[A-Za-z_][A-Za-z0-9_]{0,30}$/.test(k) || !r || !Array.isArray(r.shape) || !Array.isArray(r.data)) continue;
      const shape = r.shape.map((v) => clampInt(v, 1, LIMITS.paramDim, 1)).slice(0, 2);
      const size = shape.reduce((a, b) => a * b, 1);
      if (size > LIMITS.paramSize || r.data.length !== size) continue;
      out[k] = { shape, data: Float64Array.from(r.data, (v) => num(v)), learnable: r.learnable !== false };
      if (Array.isArray(r.init) && r.init.length === size) out[k].init = r.init.map((v) => num(v));
    }
    return out;
  };
  const readCfg = (type, c) => {
    const d = defaultCfg(type), out = { ...d };
    if (!c || typeof c !== 'object') return out;
    for (const k of Object.keys(d)) {
      if (typeof d[k] === 'number') out[k] = num(c[k], d[k]);
      else if (typeof d[k] === 'boolean') out[k] = typeof c[k] === 'boolean' ? c[k] : d[k];
      else out[k] = str(c[k], d[k]);
    }
    for (const k of ['label', 'expr', 'text']) if (typeof c[k] === 'string') out[k] = str(c[k]);
    if (type === 'loader') {
      if (typeof c.code === 'string') out.code = c.code.slice(0, LIMITS.code);
      out.files = (Array.isArray(c.files) ? c.files : []).filter((f) => typeof f === 'string' && f.startsWith('/')).map((f) => f.slice(0, 1000)).slice(0, LIMITS.files);
    }
    if (type === 'plot') for (const k of ['yaw', 'pitch']) if (typeof c[k] === 'number' && Number.isFinite(c[k])) out[k] = Math.max(-100, Math.min(100, c[k]));
    if ((type === 'neuron' || type === 'conv') && typeof c.follow === 'string' && ID_RE.test(c.follow) && c.follow[0] === 'n') {
      out.follow = c.follow;
      out.ema = Math.max(0, Math.min(0.9999, num(c.ema, 0.99)));
    }
    return out;
  };
  const ids = new Set();
  const nodes = [];
  for (const n of json.nodes) {
    if (!n || !ID_RE.test(n.id) || ids.has(n.id) || !NODE_TYPES.includes(n.type)) continue;
    ids.add(n.id);
    const node = { id: n.id, type: n.type, x: Math.max(-1e5, Math.min(1e5, num(n.x))), y: Math.max(-1e5, Math.min(1e5, num(n.y))), cfg: readCfg(n.type, n.cfg), params: readParams(n.params) };
    if (n.type === 'plot' || n.type === 'note') { node.w = Math.max(140, Math.min(1200, num(n.w, NODE_SIZE[n.type][0]))); node.h = Math.max(60, Math.min(900, num(n.h, NODE_SIZE[n.type][1]))); }
    nodes.push(node);
  }
  const edges = [];
  const eids = new Set(), pairs = new Set();
  for (const e of json.edges) {
    const loop = e && e.loop === true;
    if (!e || !ID_RE.test(e.id) || eids.has(e.id) || !ids.has(e.from) || !ids.has(e.to) || (e.from === e.to && !loop)) continue;
    if (pairs.has(`${e.from}>${e.to}`)) continue;
    eids.add(e.id); pairs.add(`${e.from}>${e.to}`);
    const cfg = {};
    if (e.cfg && typeof e.cfg === 'object') {
      if (typeof e.cfg.expr === 'string') cfg.expr = str(e.cfg.expr);
      if (e.cfg.knots != null) cfg.knots = clampInt(e.cfg.knots, 3, 32, 8);
      if (e.cfg.port === 'if') cfg.port = 'if';
      if (loop) cfg.passes = clampInt(e.cfg.passes, 1, MAX_PASSES, DEFAULT_PASSES);
    }
    edges.push({ id: e.id, from: e.from, to: e.to, fn: EDGE_FN[e.fn] ? e.fn : 'linear', ...(loop ? { loop: true } : {}), cfg, params: readParams(e.params) });
  }
  return { nodes, edges };
}

// The next free id: n12, e40…
function nextId(graph, prefix) {
  let max = 0;
  for (const o of prefix === 'n' ? graph.nodes : graph.edges) { const v = Number(o.id.slice(1)); if (v > max) max = v; }
  return `${prefix}${max + 1}`;
}

// Is there a path of edges from → to?
function reaches(graph, from, to) {
  const seen = new Set([from]), stack = [from];
  while (stack.length) {
    const id = stack.pop();
    if (id === to) return true;
    for (const e of graph.edges) if (e.from === id && !seen.has(e.to)) { seen.add(e.to); stack.push(e.to); }
  }
  return false;
}

// Would an edge from → to close a cycle? Then it's drawn as a loop edge.
const closesLoop = (graph, from, to) => from === to || reaches(graph, to, from);

// Why an edge from → to can't be drawn, or ''.
function canConnect(graph, from, to) {
  const s = graph.nodes.find((n) => n.id === from), t = graph.nodes.find((n) => n.id === to);
  if (!s || !t) return 'Nothing to connect';
  if (s.type === 'plot' || s.type === 'note') return `A ${s.type === 'plot' ? 'graph' : 'note'} has no output`;
  if (t.type === 'input' || t.type === 'loader') return `${t.type === 'input' ? 'Inputs come' : 'A Data loader comes'} from the dataset; nothing connects into ${t.type === 'input' ? 'them' : 'it'}`;
  if (t.type === 'note') return 'Notes take no connections';
  if (s.type === 'output' && t.type !== 'plot') return 'The output only feeds graphs';
  if (from === to && ['embed', 'output'].includes(t.type)) return "This node can't feed itself";
  if (graph.edges.some((e) => e.from === from && e.to === to)) return 'Those two are already connected';
  return '';
}

// ── Example networks ────────────────────────────────────────────────────────────────────────
function builder() {
  const nodes = [], edges = [];
  const b = {
    nodes, edges,
    node(type, x, y, cfg = {}, extra = {}) { const id = `n${nodes.length + 1}`; nodes.push({ id, type, x, y, cfg: defaultCfg(type, cfg), params: {}, ...extra }); return id; },
    edge(from, to, fn = 'linear', cfg = {}) { const id = `e${edges.length + 1}`; edges.push({ id, from, to, fn, cfg, params: {} }); return id; },
    loop(from, to, passes = DEFAULT_PASSES, fn = 'linear') { const id = b.edge(from, to, fn, { passes }); edges[edges.length - 1].loop = true; return id; },
    set(id, key, values) {
      const o = nodes.find((n) => n.id === id) || edges.find((e) => e.id === id);
      const data = Float64Array.from(Array.isArray(values) ? values : [values]);
      o.params[key] = { shape: [data.length], data, learnable: true, init: Array.from(data) };
    },
    dense(froms, tos, fn) { for (const t of tos) for (const f of froms) b.edge(f, t, fn); },
  };
  return b;
}
// The JEPA examples. Two encoders of the same shape: `maps` conv filters, pooled, into `dim` numbers. The
// context one sees the image with a quarter hidden; a predictor of `hidden` neurons guesses what the target
// one, its moving average, makes of the whole image. A linear probe per class reads the target's numbers.
// The sizes and settings were picked with testing/scripts/sweep-nn-jepa.mjs, over several seeds and against
// an encoder that stays random.
function jepaNetwork(b, o) {
  const { X } = o, yC = 420, yT = yC + o.down;
  const rows = (n, y, h) => Array.from({ length: n }, (_, j) => y + (j - (n - 1) / 2) * h);
  const encoder = (input, y, name, twin) => {
    const as = (cfg, k) => (twin ? { ...cfg, follow: twin[k], ema: o.ema } : cfg);
    const own = [], ys = rows(o.maps, y, 138);
    const convs = ys.map((r, j) => { const id = b.node('conv', X[1], r, as({ act: o.filter }, j)); own.push(id); b.edge(input, id); return id; });
    const pools = convs.map((c, j) => { const id = b.node(o.pool, X[2], ys[j] + 10, { mode: 'max' }); b.edge(c, id); return id; });
    const out = rows(o.dim, y, o.pitch).map((r, j) => { const id = b.node('neuron', X[3], r, as({ act: o.act, label: `${name} ${j + 1}` }, o.maps + j)); own.push(id); return id; });
    b.dense(pools, out);
    return { own, out };
  };
  const reach = ((o.dim - 1) / 2) * o.pitch; // from the middle of the embedding to its last neuron
  const seen = b.node('input', X[0], yC, { feature: 'masked', label: 'seen part' });
  const where = b.node('input', X[3], yC + reach + 143, { feature: 'hidden', label: 'which part' });
  const whole = b.node('input', X[0], yT, { feature: 'image', label: o.whole });
  const ctx = encoder(seen, yC, 'context');
  const tgt = encoder(whole, yT, 'target', ctx.own);
  // More than eight predictor neurons stand in two columns, so the canvas stays readable.
  const two = o.hidden > 8, py = rows(o.hidden, yC, two ? 66 : 124);
  const pred = py.map((y, j) => b.node('neuron', X[4] + (two && j % 2 ? 104 : 0), y, { act: 'tanh', label: 'predictor' }));
  const guess = rows(o.dim, yC, o.pitch).map((y, j) => b.node('neuron', X[5], y, { act: 'linear', label: `guess ${j + 1}` }));
  const loss = b.node('latent', X[6], yC + o.down / 2 - 10, { norm: false, spread: 1, label: 'JEPA loss' });
  const probe = rows(o.probes.length, yT, o.probePitch).map((y, j) => b.node('neuron', X[5], y, { act: 'linear', label: o.probes[j] }));
  const out = b.node('output', X[6], yT);
  b.dense([...ctx.out, where], pred);
  b.dense(pred, guess);
  guess.forEach((id) => b.edge(id, loss));
  tgt.out.forEach((id) => b.edge(id, loss, 'linear', { port: 'if' }));
  b.dense(tgt.out, probe);
  b.dense(probe, [out]);
  b.edge(out, b.node('plot', X[7], yT - 60, {}, { w: 300, h: 250 }));
  b.node('plot', X[7], yC + 330, { mode: 'loss' }, { w: 300, h: 230 });
  b.node('note', X[7], yC - 330, { text: o.about }, { w: 300, h: 220 });
  b.node('note', X[7], yC + 40, { text: o.compare }, { w: 300, h: 200 });
}

const COL = (i) => 40 + i * 190, ROW = (j, n = 1, h = 130) => 220 + (j - (n - 1) / 2) * h;

const TEMPLATES = [
  {
    id: 'line', name: 'y = m·x + b', summary: 'One linear neuron fits a line. Its weight is the slope m, its bias the intercept b.',
    data: { problem: 'regression', dataset: 'line', noise: 0.15 }, train: { optimizer: 'sgd', lr: 0.05, batch: 10 },
    build(b) {
      const x = b.node('input', COL(0), ROW(0), { feature: 'x' });
      const n = b.node('neuron', COL(1) + 20, ROW(0), { act: 'linear', label: 'y = w·x + b' });
      const o = b.node('output', COL(2) + 40, ROW(0));
      const e = b.edge(x, n); b.set(e, 'w', -0.5); b.set(n, 'b', 0);
      b.edge(n, o);
      const p = b.node('plot', COL(1) - 40, ROW(0) + 120, {}, { w: 320, h: 230 });
      b.edge(n, p);
      b.node('note', COL(2) + 160, ROW(0) - 10, { text: 'Select the neuron to watch w (the slope m) and b (the intercept) move toward 0.6 and 0.4.' }, { w: 210, h: 84 });
    },
  },
  {
    id: 'formula', name: 'Formula: a·sin(b·x + c)', summary: 'A formula node learns its own parameters: write any function and every unknown name is trained.',
    data: { problem: 'regression', dataset: 'sine', noise: 0.1 }, train: { optimizer: 'adam', lr: 0.03, batch: 16 },
    build(b) {
      const x = b.node('input', COL(0), ROW(0), { feature: 'x' });
      const f = b.node('formula', COL(1) + 10, ROW(0), { expr: 'a*sin(b*x + c)' });
      b.set(f, 'f.a', 0.5); b.set(f, 'f.b', 1); b.set(f, 'f.c', 0);
      const o = b.node('output', COL(2) + 40, ROW(0));
      b.edge(x, f); b.edge(f, o);
      const p = b.node('plot', COL(1) - 40, ROW(0) + 120, {}, { w: 320, h: 230 });
      b.edge(f, p);
    },
  },
  {
    id: 'two-lines', name: 'Two neurons, two lines', summary: 'A tanh and a ReLU neuron, mixed by a linear one. The graph draws each in its own color.',
    data: { problem: 'regression', dataset: 'abs', noise: 0.1 }, train: { optimizer: 'adam', lr: 0.03, batch: 16 },
    build(b) {
      const x = b.node('input', COL(0), ROW(0), { feature: 'x' });
      const t = b.node('neuron', COL(1), ROW(0, 2), { act: 'tanh' });
      const r = b.node('neuron', COL(1), ROW(1, 2), { act: 'relu' });
      const m = b.node('neuron', COL(2), ROW(0), { act: 'linear' });
      const o = b.node('output', COL(3), ROW(0));
      b.edge(x, t); b.edge(x, r); b.edge(t, m); b.edge(r, m); b.edge(m, o);
      const p = b.node('plot', COL(1) - 30, ROW(1, 2) + 130, {}, { w: 360, h: 240 });
      b.edge(t, p); b.edge(r, p); b.edge(m, p);
    },
  },
  {
    id: 'mlp-circle', name: 'Classic network · circle', summary: 'Two inputs, a layer of four tanh neurons, then two, then the output: a standard small MLP.',
    data: { problem: 'classify', dataset: 'circle', noise: 0.1 }, train: { optimizer: 'adam', lr: 0.03, batch: 16 },
    build(b) {
      const ins = [b.node('input', COL(0), ROW(0, 2), { feature: 'x1' }), b.node('input', COL(0), ROW(1, 2), { feature: 'x2' })];
      const h1 = [0, 1, 2, 3].map((j) => b.node('neuron', COL(1), ROW(j, 4), { act: 'tanh' }));
      const h2 = [0, 1].map((j) => b.node('neuron', COL(2), ROW(j, 2), { act: 'tanh' }));
      const o = b.node('output', COL(3), ROW(0));
      b.dense(ins, h1); b.dense(h1, h2); b.dense(h2, [o]);
      const p = b.node('plot', COL(4) - 40, ROW(0) - 115, {}, { w: 250, h: 230 });
      b.edge(o, p);
    },
  },
  {
    id: 'mixed-edges', name: 'One neuron, a function per edge', summary: 'No weights: each edge learns a polynomial and the neuron just adds them up. Enough for a circle.',
    data: { problem: 'classify', dataset: 'circle', noise: 0.1 }, train: { optimizer: 'adam', lr: 0.05, batch: 16 },
    build(b) {
      const x1 = b.node('input', COL(0), ROW(0, 2), { feature: 'x1' }), x2 = b.node('input', COL(0), ROW(1, 2), { feature: 'x2' });
      const n = b.node('neuron', COL(1) + 60, ROW(0), { act: 'linear', edgeFn: 'poly', label: 'Σ φᵢ(xᵢ)' });
      const o = b.node('output', COL(2) + 80, ROW(0));
      b.edge(x1, n, 'poly'); b.edge(x2, n, 'poly'); b.edge(n, o);
      const p = b.node('plot', COL(3) + 40, ROW(0) - 115, {}, { w: 240, h: 230 });
      b.edge(o, p);
      b.node('note', COL(1) + 10, ROW(1, 2) + 80, { text: 'Click an edge to see the function it learned. Try Sine or Spline instead.' }, { w: 200, h: 70 });
    },
  },
  {
    id: 'kan', name: 'KAN · damped wave', summary: 'A Kolmogorov–Arnold network: learnable splines on the edges, plain sums in the nodes.',
    data: { problem: 'regression', dataset: 'wave', noise: 0.05 }, train: { optimizer: 'adam', lr: 0.02, batch: 16 },
    build(b) {
      const x = b.node('input', COL(0), ROW(0), { feature: 'x' });
      const h = [0, 1, 2].map((j) => b.node('neuron', COL(1), ROW(j, 3), { act: 'linear', bias: false, edgeFn: 'spline', label: 'Σ φ' }));
      const y = b.node('neuron', COL(2), ROW(0), { act: 'linear', bias: false, edgeFn: 'spline', label: 'Σ φ' });
      const o = b.node('output', COL(3), ROW(0));
      for (const n of h) { b.edge(x, n, 'spline'); b.edge(n, y, 'spline'); }
      b.edge(y, o);
      const p = b.node('plot', COL(3) + 120, ROW(0) - 115, {}, { w: 320, h: 230 });
      b.edge(y, p);
    },
  },
  {
    id: 'swiglu', name: 'SwiGLU · XOR', summary: 'Gated neurons: Swish(Σ vᵢxᵢ + c) · (Σ wᵢxᵢ + b). Two of them solve XOR.',
    data: { problem: 'classify', dataset: 'xor', noise: 0.1 }, train: { optimizer: 'adam', lr: 0.03, batch: 16 },
    build(b) {
      const ins = [b.node('input', COL(0), ROW(0, 2), { feature: 'x1' }), b.node('input', COL(0), ROW(1, 2), { feature: 'x2' })];
      const h = [0, 1].map((j) => b.node('neuron', COL(1) + 20, ROW(j, 2), { act: 'swiglu' }));
      const o = b.node('output', COL(2) + 40, ROW(0));
      b.dense(ins, h); b.dense(h, [o]);
      const p = b.node('plot', COL(3) + 20, ROW(0) - 115, {}, { w: 250, h: 230 });
      b.edge(o, p); b.edge(h[0], p); b.edge(h[1], p);
    },
  },
  {
    id: 'learnable-acts', name: 'Learnable activations · moons', summary: 'PReLU, Swish-β, a spline and a rational function, each shaping its own curve while it trains.',
    data: { problem: 'classify', dataset: 'moons', noise: 0.15 }, train: { optimizer: 'adam', lr: 0.03, batch: 16 },
    build(b) {
      const ins = [b.node('input', COL(0), ROW(0, 2), { feature: 'x1' }), b.node('input', COL(0), ROW(1, 2), { feature: 'x2' })];
      const h = ['prelu', 'swishb', 'spline', 'pau'].map((act, j) => b.node('neuron', COL(1) + 20, ROW(j, 4), { act }));
      const y = b.node('neuron', COL(2) + 20, ROW(0), { act: 'linear' });
      const o = b.node('output', COL(3), ROW(0));
      b.dense(ins, h); b.dense(h, [y]); b.edge(y, o);
      const p = b.node('plot', COL(4) - 20, ROW(0) - 115, {}, { w: 250, h: 230 });
      b.edge(o, p);
    },
  },
  {
    id: 'cnn-bars', name: 'Conv neurons · bars', summary: 'Two 3×3 kernels look for edges, max-pooling shrinks the maps, and a neuron weighs every pixel.',
    data: { problem: 'image', dataset: 'bars', noise: 0.15 }, train: { optimizer: 'adam', lr: 0.02, batch: 16 },
    build(b) {
      const img = b.node('input', COL(0), ROW(0), { feature: 'image' });
      const c = [0, 1].map((j) => b.node('conv', COL(1), ROW(j, 2, 150), { act: 'relu' }));
      const p = c.map((id, j) => b.node('pool', COL(2), ROW(j, 2, 150), { mode: 'max' }));
      const n = b.node('neuron', COL(3), ROW(0), { act: 'linear' });
      const o = b.node('output', COL(4), ROW(0));
      for (const id of c) b.edge(img, id);
      c.forEach((id, j) => b.edge(id, p[j]));
      for (const id of p) b.edge(id, n);
      b.edge(n, o);
      const g = b.node('plot', COL(1) - 20, ROW(1, 2, 150) + 110, {}, { w: 380, h: 220 });
      b.edge(c[0], g); b.edge(c[1], g); b.edge(o, g);
    },
  },
  {
    id: 'cnn-shapes', name: 'Conv · shapes (3-D kernels)', summary: 'Three conv neurons read the image; two more read all three maps at once, with 3×3×3 kernels.',
    data: { problem: 'image', dataset: 'shapes', noise: 0.1 }, train: { optimizer: 'adam', lr: 0.02, batch: 16 },
    build(b) {
      const img = b.node('input', COL(0), ROW(0), { feature: 'image' });
      const c1 = [0, 1, 2].map((j) => b.node('conv', COL(1), ROW(j, 3, 150), { act: 'relu' }));
      const c2 = [0, 1].map((j) => b.node('conv', COL(2), ROW(j, 2, 150), { act: 'relu' }));
      const g = c2.map((id, j) => b.node('gpool', COL(3), ROW(j, 2, 150), { mode: 'max' }));
      const cls = [0, 1, 2].map((j) => b.node('neuron', COL(4), ROW(j, 3), { act: 'linear', label: `class ${j}` }));
      const o = b.node('output', COL(5), ROW(0));
      for (const id of c1) b.edge(img, id);
      b.dense(c1, c2);
      c2.forEach((id, j) => b.edge(id, g[j]));
      b.dense(g, cls); b.dense(cls, [o]);
      const p = b.node('plot', COL(4) - 40, ROW(2, 3) + 110, {}, { w: 340, h: 220 });
      b.edge(o, p); b.edge(c2[0], p); b.edge(c2[1], p);
    },
  },
  {
    id: 'digits', name: 'Conv · digits 0–4', summary: 'Four conv neurons and five class neurons, each class weighing every pixel of the pooled maps.',
    data: { problem: 'image', dataset: 'digits', noise: 0.1 }, train: { optimizer: 'adam', lr: 0.02, batch: 16, speed: 1 },
    build(b) {
      const img = b.node('input', COL(0), ROW(0), { feature: 'image' });
      const c = [0, 1, 2, 3].map((j) => b.node('conv', COL(1), ROW(j, 4, 140), { act: 'relu' }));
      const p = c.map((id, j) => b.node('pool', COL(2), ROW(j, 4, 140), { mode: 'max' }));
      const cls = [0, 1, 2, 3, 4].map((j) => b.node('neuron', COL(3), ROW(j, 5, 118), { act: 'linear', label: `digit ${j}` }));
      const o = b.node('output', COL(4), ROW(0));
      for (const id of c) b.edge(img, id);
      c.forEach((id, j) => b.edge(id, p[j]));
      b.dense(p, cls); b.dense(cls, [o]);
      const g = b.node('plot', COL(4) + 130, ROW(0) - 110, {}, { w: 300, h: 220 });
      b.edge(o, g);
    },
  },
  {
    id: 'mnist', name: 'Conv · MNIST (Keras)', summary: 'Handwritten digits from Keras, downloaded once (11 MB) and shrunk to 14×14: four conv neurons and ten class neurons.',
    data: { problem: 'image', dataset: 'mnist', size: 'half', n: 6000 }, train: { optimizer: 'adam', lr: 0.01, batch: 32, speed: 1 },
    build(b) {
      const img = b.node('input', COL(0), ROW(0), { feature: 'image' });
      const c = [0, 1, 2, 3].map((j) => b.node('conv', COL(1), ROW(j, 4, 140), { act: 'relu' }));
      const p = c.map((id, j) => b.node('pool', COL(2), ROW(j, 4, 140), { mode: 'max' }));
      const cls = DIGIT_NAMES.map((d, j) => b.node('neuron', COL(3), ROW(j, 10, 118), { act: 'linear', label: `digit ${d}` }));
      const o = b.node('output', COL(4), ROW(0));
      for (const id of c) b.edge(img, id);
      c.forEach((id, j) => b.edge(id, p[j]));
      b.dense(p, cls); b.dense(cls, [o]);
      const g = b.node('plot', COL(4) + 130, ROW(0) - 110, {}, { w: 320, h: 230 });
      b.edge(o, g); b.edge(c[0], g); b.edge(c[1], g);
    },
  },
  {
    id: 'jepa', name: 'JEPA · learn digits without labels', summary: 'A joint-embedding predictive architecture: from a digit with a quarter hidden, predict the embedding of the whole digit. No label reaches the encoder; a probe shows what it learned.',
    data: { problem: 'image', dataset: 'digits', noise: 0.1, n: 600 }, train: { optimizer: 'adam', lr: 0.01, batch: 32, speed: 1 },
    build(b) {
      jepaNetwork(b, {
        maps: 6, filter: 'relu', pool: 'gpool', dim: 4, act: 'tanh', hidden: 6, ema: 0.95, probes: [0, 1, 2, 3, 4].map((d) => `probe ${d}`), whole: 'whole digit',
        X: [40, 250, 370, 500, 700, 850, 1010, 1190], down: 860, pitch: 138, probePitch: 124,
        about: 'Top: the context encoder sees a digit with a quarter hidden. The predictor, told which quarter, guesses what the target encoder (below) makes of the whole digit.\n\nThe target encoder is a moving average of the context encoder and gets no gradient. The loss also asks the guesses to vary, or both encoders could agree on saying nothing.',
        compare: 'The probe learns to read the digit from the target’s 4 numbers. It uses labels but can’t change the encoder, so its accuracy shows what was learned without them.\n\nTo compare: set the JEPA loss’s weight to 0 and press Reset. The encoder then stays random.',
      });
    },
  },
  {
    id: 'jepa-fashion', name: 'JEPA · Fashion-MNIST', summary: 'The same idea on 6,000 clothing photos, shrunk to 14×14: four filters and eight numbers per photo, learned without labels, then read by a probe for ten kinds of clothes.',
    data: { problem: 'image', dataset: 'fashion', size: 'half', n: 6000 }, train: { optimizer: 'adam', lr: 0.01, batch: 32, speed: 1 },
    build(b) {
      jepaNetwork(b, {
        // 2×2 pooling, not global: a garment is told by where its parts are. A linear embedding: tanh
        // squeezes the numbers to about ±1, which loses detail that ten classes need.
        maps: 4, filter: 'tanh', pool: 'pool', dim: 8, act: 'linear', hidden: 12, ema: 0.99, probes: REMOTE.fashion.classNames, whole: 'whole photo',
        X: [40, 230, 350, 580, 780, 1010, 1180, 1370], down: 1080, pitch: 114, probePitch: 110,
        about: 'Top: the context encoder sees a photo with a quarter hidden. The predictor, told which quarter, guesses the 8 numbers the target encoder (below) makes of the whole photo.\n\nThe target encoder is a moving average of the context encoder and gets no gradient. The loss also asks the guesses to vary, so the two can’t agree on saying nothing.',
        compare: 'The probe reads the kind of clothing from the target’s 8 numbers and can’t change the encoder. Expect about 69% after 1,500 steps; guessing gives 10%.\n\nWith the JEPA loss’s weight at 0 (then Reset) the encoder stays random: about 62%. Trained on the labels, one this size gets about 82%.',
      });
    },
  },
  {
    id: 'loop-neuron', name: 'Loop · one neuron, two passes', summary: 'A neuron fed its own output: h = tanh(w·x + u·h + b), run twice. One pass can only draw an S; the second bends it into a V.',
    data: { problem: 'regression', dataset: 'abs', noise: 0.05 }, train: { optimizer: 'adam', lr: 0.03, batch: 16 },
    build(b) {
      const x = b.node('input', COL(0), ROW(0), { feature: 'x' });
      const h = b.node('neuron', COL(1) + 30, ROW(0), { act: 'tanh', label: 'h' });
      const y = b.node('neuron', COL(2) + 60, ROW(0), { act: 'linear', label: 'y' });
      const o = b.node('output', COL(3) + 60, ROW(0));
      const ex = b.edge(x, h), el = b.loop(h, h, 2); b.edge(h, y); b.edge(y, o);
      b.set(ex, 'w', 0.5); b.set(el, 'w', -1.5); b.set(h, 'b', 0);
      const p = b.node('plot', COL(1) - 20, ROW(0) + 130, {}, { w: 340, h: 230 });
      b.edge(h, p); b.edge(y, p);
      b.node('note', COL(2) + 40, ROW(0) - 150, { text: 'The dashed arc is a loop edge: each pass, h reads its own value from the pass before (0 on the first). Select it and set 1 pass to see what the loop adds.' }, { w: 230, h: 92 });
    },
  },
  {
    id: 'loop-gate', name: 'Loop · a gate decides when to stop', summary: 'A recurrent layer with a gate in its loop: each sample keeps looping while the gate is open. Its thumbnail shows how many passes each point took.',
    data: { problem: 'classify', dataset: 'moons', noise: 0.1 }, train: { optimizer: 'adam', lr: 0.03, batch: 16 },
    build(b) {
      const ins = [b.node('input', COL(0), ROW(0, 2), { feature: 'x1' }), b.node('input', COL(0), ROW(1, 2), { feature: 'x2' })];
      const h = [0, 1, 2, 3].map((j) => b.node('neuron', COL(1), ROW(j, 4), { act: 'tanh' }));
      const m = b.node('neuron', COL(2), ROW(0, 2), { act: 'linear', label: 'mix' });
      const g = b.node('gate', COL(3), ROW(0), { cost: 0.005, label: 'again?' });
      const o = b.node('output', COL(4), ROW(0));
      b.dense(ins, h); b.dense(h, [m]);
      b.edge(m, g);
      for (const id of h) b.edge(id, g, 'linear', { port: 'if' });
      for (const id of h) b.loop(g, id, 4);
      b.edge(g, o);
      b.set(g, 'c', 2);
      const p = b.node('plot', COL(4) + 120, ROW(0) - 115, {}, { w: 250, h: 230 });
      b.edge(o, p);
      b.node('note', COL(2) - 30, ROW(3, 4) + 90, { text: 'Gate: value in the top port, conditions in the bottom one. While g = σ(Σ wᵢhᵢ + c) is open, the layer runs again with the gate’s output fed back (up to 4 passes). A small cost per pass teaches it to stop early.' }, { w: 300, h: 96 });
    },
  },
  {
    id: 'tiny-gpt', name: 'Transformer · tiny GPT', summary: 'A one-block transformer that learns little made-up stories one character at a time: embeddings, causal self-attention, an MLP, residual adds and layer norms.',
    data: { problem: 'text', dataset: 'tales', context: 32 }, train: { optimizer: 'adam', lr: 0.01, batch: 16, speed: 1, clip: 1 },
    build(b) {
      // Two rows, wrapped like text: the attention half, then the MLP half and the prediction.
      const X = (i) => 40 + i * 132, Y = ROW(0) - 90, Y2 = Y + 170;
      const t = b.node('input', X(0), Y, { feature: 'tokens' });
      const e = b.node('embed', X(1), Y, { dim: 32, pos: 'learned' });
      const n1 = b.node('norm', X(2), Y);
      const a = b.node('attention', X(3), Y, { heads: 2, causal: true });
      const r1 = b.node('add', X(4), Y, { label: '+ residual' });
      const n2 = b.node('norm', X(1), Y2);
      const f1 = b.node('dense', X(2), Y2, { units: 64, act: 'gelu' });
      const f2 = b.node('dense', X(3), Y2, { units: 32, act: 'linear' });
      const r2 = b.node('add', X(4), Y2, { label: '+ residual' });
      const n3 = b.node('norm', X(5), Y2);
      const lm = b.node('dense', X(6), Y2, { out: 'vocab', act: 'linear', label: 'next char' });
      const o = b.node('output', X(7), Y2);
      b.edge(t, e); b.edge(e, n1); b.edge(n1, a); b.edge(e, r1); b.edge(a, r1); b.edge(r1, n2); b.edge(n2, f1); b.edge(f1, f2);
      b.edge(r1, r2); b.edge(f2, r2); b.edge(r2, n3); b.edge(n3, lm); b.edge(lm, o);
      // A text graph shows the output's guesses on its own, so only attention needs connecting.
      const p = b.node('plot', X(5) + 10, Y - 150, { label: 'Attention and predictions' }, { w: 420, h: 280 });
      b.edge(a, p);
      b.node('note', X(1), Y2 + 150, { text: 'Press play, then Generate in the sidebar. The graph shows where each position looks (attention) and what the network expects next.' }, { w: 300, h: 72 });
    },
  },
  {
    id: 'reverse', name: 'Transformer · reverse the letters', summary: 'One attention layer learns to read the prompt backwards: abcde>edcba. Its attention map turns into an anti-diagonal.',
    data: { problem: 'text', dataset: 'reverse' }, train: { optimizer: 'adam', lr: 0.01, batch: 32, speed: 2, clip: 1 },
    build(b) {
      const t = b.node('input', COL(0), ROW(0), { feature: 'tokens' });
      const e = b.node('embed', COL(1), ROW(0), { dim: 32, pos: 'learned' });
      const a = b.node('attention', COL(2), ROW(0), { heads: 1, causal: true });
      const r = b.node('add', COL(3), ROW(0), { label: '+ residual' });
      const n = b.node('norm', COL(4), ROW(0));
      const d = b.node('dense', COL(5), ROW(0), { out: 'vocab', act: 'linear', label: 'letter' });
      const o = b.node('output', COL(6), ROW(0));
      b.edge(t, e); b.edge(e, a); b.edge(e, r); b.edge(a, r); b.edge(r, n); b.edge(n, d); b.edge(d, o);
      const p = b.node('plot', COL(1), ROW(0) + 140, { label: 'Attention and answers' }, { w: 460, h: 250 });
      b.edge(a, p); b.edge(o, p);
    },
  },
  {
    id: 'table-prices', name: 'Table · house prices', summary: 'Four columns in, a price out: one input per column, a ReLU layer and a linear neuron. Try California housing (Keras) next.',
    data: { problem: 'table', dataset: 'prices', noise: 0.1 }, train: { optimizer: 'adam', lr: 0.01, batch: 16 },
    build(b) {
      const cols = ['area_m2', 'rooms', 'age_years', 'distance_km'];
      const ins = cols.map((f, j) => b.node('input', COL(0), ROW(j, 4), { feature: f }));
      const h = [0, 1, 2, 3].map((j) => b.node('neuron', COL(1) + 20, ROW(j, 4), { act: 'relu' }));
      const y = b.node('neuron', COL(2) + 40, ROW(0), { act: 'linear', label: 'price' });
      const o = b.node('output', COL(3) + 40, ROW(0));
      b.dense(ins, h); b.dense(h, [y]); b.edge(y, o);
      const p = b.node('plot', COL(4), ROW(0) - 115, { label: 'Predicted vs. true' }, { w: 260, h: 230 });
      b.edge(o, p);
    },
  },
  {
    id: 'table-fruit', name: 'Table · four kinds of fruit', summary: 'Weight, length, roundness and redness → which fruit. A text column as the target makes it a classification.',
    data: { problem: 'table', dataset: 'fruit', noise: 0.2 }, train: { optimizer: 'adam', lr: 0.03, batch: 16, reg: 'l2', regRate: 0.003 },
    build(b) {
      const cols = ['weight_g', 'length_cm', 'roundness', 'redness'];
      const ins = cols.map((f, j) => b.node('input', COL(0), ROW(j, 4), { feature: f }));
      const h = [0, 1, 2].map((j) => b.node('neuron', COL(1) + 20, ROW(j, 3), { act: 'tanh' }));
      const cls = ['apple', 'banana', 'cherry', 'lemon'].map((name, j) => b.node('neuron', COL(2) + 40, ROW(j, 4), { act: 'linear', label: name }));
      const o = b.node('output', COL(3) + 60, ROW(0));
      b.dense(ins, h); b.dense(h, cls); b.dense(cls, [o]);
      const p = b.node('plot', COL(4) + 20, ROW(0) - 115, { label: 'Confusion' }, { w: 250, h: 230 });
      b.edge(o, p);
    },
  },
  {
    id: 'table-housing', name: 'Table · California housing (Keras)', summary: 'The Keras regression dataset, downloaded once (1.4 MB): eight columns and "inland" for 20,640 districts → their median house value, through a ReLU layer.',
    data: { problem: 'table', dataset: 'housing' }, train: { optimizer: 'adam', lr: 0.01, batch: 64, clip: 1 },
    build(b) {
      const cols = ['longitude', 'latitude', 'housing_median_age', 'total_rooms', 'total_bedrooms', 'population', 'households', 'median_income', 'ocean_proximity=INLAND'];
      const ins = cols.map((f, j) => b.node('input', COL(0), ROW(j, cols.length, 108), { feature: f }));
      const h = [0, 1, 2, 3, 4, 5].map((j) => b.node('neuron', COL(1) + 40, ROW(j, 6, 120), { act: 'relu' }));
      const y = b.node('neuron', COL(2) + 60, ROW(0), { act: 'linear', label: 'value' });
      const o = b.node('output', COL(3) + 60, ROW(0));
      b.dense(ins, h); b.dense(h, [y]); b.edge(y, o);
      const p = b.node('plot', COL(4) + 20, ROW(0) - 115, { label: 'Predicted vs. true' }, { w: 280, h: 240 });
      b.edge(o, p);
    },
  },
  {
    id: 'loader-rings', name: 'Your own data · two linked rings', summary: 'A Data loader node holds a Dataset class in JavaScript (double-click it): points on two linked rings. In the 3-D graphs, watch two layers of neurons pull the rings apart. Drag a graph to turn it.',
    data: { problem: 'code', dataset: 'loader' }, train: { optimizer: 'adam', lr: 0.01, batch: 32 },
    build(b) {
      const x = b.node('loader', COL(0) - 10, ROW(0));
      const h1 = [0, 1, 2, 3, 4, 5].map((j) => b.node('neuron', COL(1), ROW(j, 6, 122), { act: 'tanh' }));
      const h2 = [0, 1, 2].map((j) => b.node('neuron', COL(2), ROW(j, 3), { act: 'tanh' }));
      const y = b.node('neuron', COL(3), ROW(0), { act: 'linear', label: 'standing?' });
      const o = b.node('output', COL(4) - 30, ROW(0));
      b.dense([x], h1); b.dense(h1, h2); b.dense(h2, [y]); b.edge(y, o);
      const p = b.node('plot', COL(5) - 20, ROW(0) - 310, { mode: 'pca', label: 'The data in 3-D' }, { w: 340, h: 300 });
      b.edge(x, p);
      const q = b.node('plot', COL(5) - 20, ROW(0) + 10, { mode: 'pca', label: 'The last hidden layer in 3-D' }, { w: 340, h: 300 });
      b.dense(h2, [q]);
    },
  },
];

// A template's graph (fresh ids, no parameters yet: compile() creates them).
function buildTemplate(id) {
  const t = TEMPLATES.find((x) => x.id === id);
  if (!t) return null;
  const b = builder();
  t.build(b);
  return { graph: { nodes: b.nodes, edges: b.edges }, data: { ...t.data }, train: { ...DEFAULT_TRAIN, ...t.train } };
}

// The inputs a new network for this data starts with.
function defaultInputs(data) {
  if (data.kind === '1d') return ['x'];
  if (data.kind === '2d') return ['x1', 'x2'];
  return data.features.filter((f) => !(data.feats && data.feats.get(f) && data.feats.get(f).extra)).slice(0, 8);
}

// An empty network for the data: its inputs and an output.
function blankGraph(data) {
  const b = builder();
  if (data === 'code' || data.problem === 'code') {
    b.node('loader', COL(0), ROW(0)); b.node('output', COL(3), ROW(0));
    return { nodes: b.nodes, edges: b.edges };
  }
  const feats = defaultInputs(typeof data === 'string' ? { kind: (PROBLEM[data] || PROBLEMS[0]).kind, features: FEATURES.filter((f) => f.kind === (PROBLEM[data] || PROBLEMS[0]).kind).map((f) => f.id) } : data);
  feats.forEach((f, j) => b.node('input', COL(0), ROW(j, feats.length, feats.length > 5 ? 108 : 130), { feature: f }));
  b.node('output', COL(3), ROW(0));
  return { nodes: b.nodes, edges: b.edges };
}

// `exports`, not `module.exports =`: execString hands a script `module` and `exports` as one object.
Object.assign(exports, {
  rngFrom, Tensor, tensor, scalar, record, backward, add, sub, mul, div, pow, max2, min2, neg, F,
  sumAll, rowReduce, weightedSum, usePlainSums, dotMap, conv2d, pool2, spline, splineKnots, mse, bceLogits, softmaxCE, softmaxProbs,
  resizeMap, FITS, LOADER_EXAMPLES, LOADER_VECTOR, loaderNode, tryFields, sampleValues, tryBatch, imageBatch, readPrediction, latentBatch, latentOf, latentSpace, pca,
  hardStep, linearLast, layerNorm, attend, embedTokens, sinusoid, softmaxLast, seqCE,
  parseFormula, evalFormula, FORMULA_FNS, FORMULA_INPUTS, ACTIVATIONS, ACT, activate, EDGE_FNS, EDGE_FN, edgeApply,
  AGGREGATES, NODE_TYPES, COMPUTE, TWO_PORTS, unitVector, fixedQuarter, edgeRole, MAX_PASSES, DEFAULT_PASSES, PROBLEMS, PROBLEM, DATASETS, REMOTE, FEATURES, FEATURE, DOMAIN, IMG, CONTEXTS,
  makeData, makeBatch, batchOf, textBatch, vizBatch, plotRows, encodeText, decodeText, showChar, EVAL_CAP,
  parseCSV, parseDelimited, parseJSONTable, tableFromRows, makeTales, parseXlsxSheet, xlsxSharedStrings, zipEntries, zipRead, parseNPY, parseIDX, tableFromNpz, imagesFromNpz, idxImages,
  NODE_SIZE, nodeSize, defaultCfg, compile, loopGroups, measure, generate, ensureParams, mseMulti,
  readSchema, writeSchema, LiveData, encodeRow, encodeTarget, rowsBatch, appGraph, cloneGraph, copyParams, MAX_APP_OUTPUTS, MAX_APP_ROWS, MAX_TABLE_FEATURES, MAX_CLASSES, LIMITS,
  OPTIMIZERS, DEFAULT_TRAIN, Trainer, reinitialize, writeGraph, readGraph, nextId, reaches, closesLoop, canConnect,
  TEMPLATES, buildTemplate, defaultInputs, blankGraph, sigmoidN, convSize, SPLINE_LO, SPLINE_HI,
});
