// ANOVA app (opt/apps/anova): the statistics, without any UI. Every function is pure: arrays of
// numbers in, plain objects out. testing/unit/anova.test.ts checks them against high-precision values
// of the distributions and against R's results for PlantGrowth, ToothGrowth and RoundingTimes.
//
// Methods (cited in the report): one-way ANOVA (Fisher), Welch's ANOVA (Welch 1951),
// Kruskal–Wallis (1952), Levene's test centred on the median (Brown & Forsythe 1974),
// Shapiro–Wilk (with Royston's 1995 approximations), Tukey–Kramer HSD and Games–Howell (studentized
// range, Harter 1960), Bonferroni and Holm (1979) pairwise t-tests, two-way factorial ANOVA by least
// squares with sum-to-zero coding (Type III or Type II sums of squares), one-way repeated-measures
// ANOVA with Mauchly's test (1940) and the Greenhouse–Geisser (1959) and Huynh–Feldt (1976)
// corrections, and Friedman's test (1937).

// ── Distributions ─────────────────────────────────────────────────────────────────────────
// Written from the published formulas named at each function, with no code taken from R (GPL),
// Numerical Recipes or any other library. Keep it so: the repo is under the MIT licence.
// Upper tails are summed directly, never taken as 1 − P, so tiny p-values keep their digits.
const SQRT_2PI = Math.sqrt(2 * Math.PI);

// ln Γ(x) = (x − ½) ln x − x + ½ ln 2π + stirlingRest(x), for x > 0. From 10 up the rest is
// Stirling's series (DLMF 5.11.1); below 10, Γ(x + 1) = x Γ(x) leads up to it.
function stirlingRest(x) {
  let rest = 0;
  for (; x < 10; x++) rest += (x + 0.5) * Math.log1p(1 / x) - 1;
  const r = 1 / (x * x);
  return rest + (1 / 12 - r * (1 / 360 - r * (1 / 1260 - r * (1 / 1680 - r * (1 / 1188 - r * (691 / 360360 - r / 156)))))) / x;
}
const logGamma = (x) => (x - 0.5) * Math.log(x) - x + Math.log(SQRT_2PI) + stirlingRest(x);

// I_x(a, b), the regularized incomplete beta function, where y is 1 − x. The continued fraction
// (DLMF 8.17.22) is worked out from its last term back to the first, twice as deep each time until
// the value settles. It's quick for x up to (a + 1) / (a + b + 2); past that, I_x(a, b) = 1 − I_y(b, a).
function betaFraction(a, b, x, y) {
  // x^a y^b / (a B(a, b)). The large parts of the three gamma functions are cancelled by hand, and
  // off = (a + b) x − a is taken from the smaller numbers, which keeps its digits.
  const s = a + b, off = a > b ? b - y * s : x * s - a;
  const front = Math.sqrt(b / (a * s)) / SQRT_2PI
    * Math.exp(a * Math.log1p(off / a) + b * Math.log1p(-off / b) + stirlingRest(s) - stirlingRest(a) - stirlingRest(b));
  let value = 0;
  for (let depth = 16; depth <= 65536; depth *= 2) {
    const before = value;
    let f = 1;
    for (let j = depth; j > 0; j--) {
      const m = j >> 1, d = j % 2 ? -(a + m) * (s + m) : m * (b - m);
      f = 1 + d * x / ((a + j - 1) * (a + j) * f);
    }
    value = front / f;
    if (Math.abs(value - before) <= 1e-15 * value) break;
  }
  return value;
}
const betaInc = (a, b, x, y = 1 - x) => (x <= 0 ? 0 : y <= 0 ? 1
  : x <= (a + 1) / (a + b + 2) ? betaFraction(a, b, x, y) : 1 - betaFraction(b, a, y, x));

// P(Z > x) for a standard normal Z: x e^(−x²/2) / 2π · ∫ e^(−t²/2) / (x² + t²) dt, with the integral
// by the trapezoidal rule. At this step the rule is exact to double precision once the pole at
// t = ix is added back (Hunter & Regan 1972, Mathematics of Computation 26, 539–541).
const NORMAL_STEP = 0.72, NORMAL_POLE = 2 * Math.PI / NORMAL_STEP;
const NORMAL_T2 = Float64Array.from({ length: 12 }, (_, i) => ((i + 0.5) * NORMAL_STEP) ** 2);
const NORMAL_WEIGHT = NORMAL_T2.map((t2) => Math.exp(-t2 / 2) * NORMAL_STEP / Math.PI);
function pnormUpper(x) {
  if (x < 0) return 1 - pnormUpper(-x);
  if (x > 39) return 0;
  const x2 = x * x;
  let s = 0;
  for (let i = 0; i < NORMAL_T2.length; i++) s += NORMAL_WEIGHT[i] / (x2 + NORMAL_T2[i]);
  return x * Math.exp(-x2 / 2) * s + (x < NORMAL_POLE ? 1 / (1 + Math.exp(NORMAL_POLE * x)) : 0);
}

// The x with P(Z < x) = p, by Newton's method on ln P(Z > x). That curve is concave and the start
// is never too small, so every step closes in from the same side.
function qnorm(p) {
  if (!(p > 0)) return -Infinity;
  if (!(p < 1)) return Infinity;
  if (p > 0.5) return -qnorm(1 - p);
  let x = Math.sqrt(-2 * Math.log(2 * p)), step;
  do {
    const tail = pnormUpper(x);
    step = Math.log(p / tail) * tail * SQRT_2PI * Math.exp(x * x / 2);
    x -= step;
  } while (step > 1e-9);
  return 0 - x;
}

// Student's t: P(|T| > |t|) and P(T > t). F: P(F > f).
const ptTwo = (t, df) => (Number.isFinite(t) ? betaInc(df / 2, 0.5, df / (df + t * t), t * t / (df + t * t)) : 0);
const ptUpper = (t, df) => (t >= 0 ? ptTwo(t, df) / 2 : 1 - ptTwo(t, df) / 2);
const pfUpper = (f, d1, d2) => (!(f > 0) ? 1 : !Number.isFinite(f) ? 0
  : betaInc(d2 / 2, d1 / 2, d2 / (d2 + d1 * f), d1 * f / (d2 + d1 * f)));

// Chi-square with a whole number of degrees of freedom, P(X > x), as a finite sum: with y = x/2,
// e^(−y) y^j / Γ(j + 1) for j = df/2 − 1, df/2 − 2, … down to 0 or ½, and for an odd df also
// P(|Z| > √x) (DLMF 8.4.10 and 8.4.14).
function pchisqUpper(x, df) {
  if (!(x > 0)) return 1;
  if (x === Infinity) return 0;
  let p = df % 2 ? 2 * pnormUpper(Math.sqrt(x)) : 0;
  for (let j = df / 2 - 1; j >= 0; j--) p += Math.exp(j * Math.log(x / 2) - x / 2 - logGamma(j + 1));
  return Math.min(1, p);
}

// The x where a decreasing function f reaches target (bracketed, then Illinois regula falsi).
function solveDecreasing(f, target, lo = 0, hi = 1) {
  let flo = f(lo) - target, fhi = f(hi) - target;
  for (let i = 0; fhi > 0 && i < 200; i++) { lo = hi; flo = fhi; hi *= 2; fhi = f(hi) - target; }
  let side = 0;
  for (let i = 0; i < 200; i++) {
    const x = (lo * fhi - hi * flo) / (fhi - flo), fx = f(x) - target;
    if (!Number.isFinite(x)) break;
    if (Math.abs(fx) < 1e-13 || Math.abs(hi - lo) < 1e-12 * Math.max(1, Math.abs(x))) return x;
    if (fx > 0) { lo = x; flo = fx; if (side === -1) fhi /= 2; side = -1; } else { hi = x; fhi = fx; if (side === 1) flo /= 2; side = 1; }
  }
  return (lo + hi) / 2;
}
const qt = (p, df) => solveDecreasing((t) => ptUpper(t, df), p, 0, 2);                  // upper-tail p
const qf = (p, d1, d2) => solveDecreasing((f) => pfUpper(f, d1, d2), p, 0, 4);          // upper-tail p

// The studentized range from its definition (Harter 1960): Q is the range of k standard normals
// over an independent S = √(χ²/df). Both integrals run over a whole line on which the function fades
// out at either end, where a sum in equal steps converges exponentially fast (Trefethen & Weideman
// 2014, SIAM Review 56, 385–458). The steps below give about 13 correct digits.

// P(range of k standard normals > w): the smallest value is z, and the others all lie above z but
// not all below z + w. So it sums k φ(z) [U(z)^(k−1) − (U(z) − U(z + w))^(k−1)], U(z) = P(Z > z).
// The parts that don't depend on w are kept per k.
const RANGE_GRIDS = new Map();
function rangeUpper(w, k) {
  if (w > 54) return 0; // below the smallest double
  let g = RANGE_GRIDS.get(k);
  if (!g) RANGE_GRIDS.set(k, g = { step: 0.7 / Math.sqrt(k), z: [], above: [], weight: [] });
  const from = -Math.sqrt(80 + w * w / 2); // φ(z) is nothing next to the sum from here down
  for (let z = g.z.length ? g.z[g.z.length - 1] - g.step : 6.5; z > from - g.step; z -= g.step) {
    const above = pnormUpper(z), weight = k * g.step * Math.exp(-z * z / 2) / SQRT_2PI * Math.pow(above, k - 1);
    if (!g.z.length && weight < 1e-18) continue;
    g.z.push(z); g.above.push(above); g.weight.push(weight);
  }
  let p = 0;
  for (let i = 0; i < g.z.length && g.z[i] > from; i++) {
    p -= g.weight[i] * Math.expm1((k - 1) * Math.log1p(-Math.min(1, pnormUpper(g.z[i] + w) / g.above[i])));
  }
  return p;
}

// P(Q > q): the average of P(range > q S) over S. With u = ln S, the density of S is proportional
// to e^(df (u − e^(2u)/2)), which is highest at u = 0; the sum goes outwards from there. It may start
// anywhere, so its points sit at whole multiples of the step in ln(q S): the same ones for every q
// and df, and each P(range > …) is worked out once.
const RANGE_KNOWN = new Map();
function prangeUpper(q, k, df) {
  if (!(q > 0)) return 1;
  if (q === Infinity) return 0;
  if (!(df > 0)) return NaN;
  let step = 1 / 8;
  while (step * step * (df + 14 + k / 4) > 0.25) step /= 2;
  const key = `${k}/${step}`, known = RANGE_KNOWN.get(key) || new Map(), middle = Math.round(Math.log(q) / step);
  RANGE_KNOWN.set(key, known);
  let total = 0, p = 0;
  const add = (i) => {
    const u = i * step - Math.log(q), density = Math.exp(df * (u - Math.expm1(2 * u) / 2));
    if (!known.has(i)) known.set(i, rangeUpper(Math.exp(i * step), k));
    total += density;
    p += density * known.get(i);
    return density;
  };
  for (let i = middle; add(i) > 1e-17; i++);
  for (let i = middle - 1; add(i) > 1e-17 * p; i--);
  return p / total;
}
const qrange = (p, k, df) => solveDecreasing((q) => prangeUpper(q, k, df), p, 0, 4);    // upper-tail p

// ── Small helpers ─────────────────────────────────────────────────────────────────────────
const sum = (a) => { let s = 0; for (const v of a) s += v; return s; };
const mean = (a) => sum(a) / a.length;
const sqDev = (a, m = mean(a)) => { let s = 0; for (const v of a) s += (v - m) * (v - m); return s; };
const variance = (a) => (a.length > 1 ? sqDev(a) / (a.length - 1) : NaN);
const sorted = (a) => Float64Array.from(a).sort();
// R's default (type 7) quantile of sorted values.
function quantileSorted(s, p) {
  if (!s.length) return NaN;
  const h = (s.length - 1) * p, lo = Math.floor(h), hi = Math.min(s.length - 1, lo + 1);
  return s[lo] + (h - lo) * (s[hi] - s[lo]);
}
const median = (a) => quantileSorted(sorted(a), 0.5);

// Ranks with ties averaged, and Σ(t³ − t) over the groups of ties.
function rank(values) {
  const idx = values.map((v, i) => i).sort((i, j) => values[i] - values[j]);
  const r = new Array(values.length);
  let ties = 0;
  for (let i = 0; i < idx.length;) {
    let j = i;
    while (j + 1 < idx.length && values[idx[j + 1]] === values[idx[i]]) j++;
    const avg = (i + j) / 2 + 1, t = j - i + 1;
    if (t > 1) ties += t * t * t - t;
    for (let k = i; k <= j; k++) r[idx[k]] = avg;
    i = j + 1;
  }
  return { ranks: r, ties };
}

// n, mean, SD, SE, a (1 − α) confidence interval for the mean, median, quartiles, range.
function describe(values, alpha = 0.05) {
  const n = values.length, s = sorted(values), m = n ? mean(values) : NaN, sd = Math.sqrt(variance(values));
  const se = sd / Math.sqrt(n), tc = n > 1 ? qt(alpha / 2, n - 1) : NaN;
  return {
    n, mean: m, sd, se, ciLow: m - tc * se, ciHigh: m + tc * se, median: quantileSorted(s, 0.5),
    q1: quantileSorted(s, 0.25), q3: quantileSorted(s, 0.75), min: n ? s[0] : NaN, max: n ? s[n - 1] : NaN,
  };
}

// Values beyond 1.5 × IQR from the quartiles (the box plot rule).
function outliers(values) {
  const s = sorted(values), q1 = quantileSorted(s, 0.25), q3 = quantileSorted(s, 0.75), k = 1.5 * (q3 - q1);
  return values.filter((v) => v < q1 - k || v > q3 + k);
}

// Holm and Bonferroni adjustments of p-values (in their original order).
function adjustP(ps, method) {
  const m = ps.length;
  if (method === 'bonferroni') return ps.map((p) => Math.min(1, p * m));
  if (method === 'holm') {
    const order = ps.map((p, i) => i).sort((a, b) => ps[a] - ps[b]), out = new Array(m);
    let run = 0;
    order.forEach((i, r) => { run = Math.max(run, Math.min(1, (m - r) * ps[i])); out[i] = run; });
    return out;
  }
  return ps.slice();
}

// ── Shapiro–Wilk (3 ≤ n ≤ 5000) ───────────────────────────────────────────────────────────
// The weights and the p-value from the approximations Royston published (1992, 1995). Polynomials
// are listed from the constant term up.
const polynomial = (c, x) => c.reduceRight((s, v) => s * x + v, 0);
const SW_LARGEST = [0, 0.221157, -0.147981, -2.07119, 4.434685, -2.706056];  // in 1/√n
const SW_SECOND = [0, 0.042981, -0.293762, -1.752461, 5.682633, -3.582633];
const SW_SMALL_N = { mean: [0.544, -0.39978, 0.025054, -0.0006714], logSd: [1.3822, -0.77857, 0.062767, -0.0020322] };  // in n
const SW_LARGE_N = { mean: [-1.5861, -0.31082, -0.083751, 0.0038915], logSd: [-0.4803, -0.082676, 0.0030302] };         // in ln n

// The weights of the largest value, the second largest, … down to the middle. The smallest values
// get the same ones with a minus sign, and their squares add up to 1.
function shapiroWeights(n) {
  if (n === 3) return [Math.SQRT1_2];
  const scores = Array.from({ length: n >> 1 }, (_, i) => qnorm((n - i - 0.375) / (n + 0.25)));
  const squares = (a) => 2 * a.reduce((s, v) => s + v * v, 0), all = squares(scores);
  const ends = (n > 5 ? [SW_LARGEST, SW_SECOND] : [SW_LARGEST])
    .map((c, i) => scores[i] / Math.sqrt(all) + polynomial(c, 1 / Math.sqrt(n)));
  const scale = Math.sqrt((1 - squares(ends)) / (all - squares(scores.slice(0, ends.length))));
  return scores.map((v, i) => (i < ends.length ? ends[i] : v * scale));
}

function shapiroWilk(values) {
  const x = sorted(values), n = x.length, range = x[n - 1] - x[0];
  if (n < 3) return { W: NaN, p: NaN, n, note: 'needs at least 3 values' };
  if (n > 5000) return { W: NaN, p: NaN, n, note: 'works on 5000 values at most' };
  if (!(range > 0)) return { W: NaN, p: NaN, n, note: 'all values are equal' };
  const a = shapiroWeights(n), y = x.map((v) => (v - x[0]) / range), m = mean(y);
  const weight = (i) => (i < a.length ? -a[i] : i >= n - a.length ? a[n - 1 - i] : 0);
  // W is the squared correlation of the sorted values with their weights, so 1 − W is the share of
  // the variation that a line through them leaves over. Summing that keeps its digits when W is near 1.
  const slope = y.reduce((s, v, i) => s + v * weight(i), 0);
  const left = y.reduce((s, v, i) => s + (v - m - slope * weight(i)) ** 2, 0) / sqDev(y, m);
  const W = 1 - left;
  if (n === 3) return { W, p: Math.max(0, 1 - 6 / Math.PI * Math.asin(Math.sqrt(left))), n }; // exact
  // Otherwise ln(1 − W), or below n = 12 a further log of it, is close to normal.
  const fit = n < 12 ? SW_SMALL_N : SW_LARGE_N, at = n < 12 ? n : Math.log(n);
  const v = n < 12 ? -Math.log(0.459 * n - 2.273 - Math.log(left)) : Math.log(left);
  return { W, p: pnormUpper((v - polynomial(fit.mean, at)) / Math.exp(polynomial(fit.logSd, at))), n };
}

// ── One-way ANOVA and its companions ────────────────────────────────────────────────────────
// groups: [{ name, values }]
function oneWayCore(groups) {
  const all = groups.flatMap((g) => g.values), N = all.length, k = groups.length, gm = mean(all);
  const means = groups.map((g) => mean(g.values));
  const ssb = sum(groups.map((g, j) => g.values.length * (means[j] - gm) ** 2));
  const ssw = sum(groups.map((g, j) => sqDev(g.values, means[j])));
  const sst = ssb + ssw, dfb = k - 1, dfw = N - k, msb = ssb / dfb, msw = ssw / dfw, F = msb / msw;
  return { N, k, grandMean: gm, means, ssb, ssw, sst, dfb, dfw, msb, msw, F, p: pfUpper(F, dfb, dfw) };
}

function welch(groups) {
  const k = groups.length, st = groups.map((g) => ({ n: g.values.length, m: mean(g.values), v: variance(g.values) }));
  if (st.some((s) => !(s.v > 0))) return { note: 'needs every group to have two or more different values' };
  const w = st.map((s) => s.n / s.v), W = sum(w), mw = sum(st.map((s, j) => w[j] * s.m)) / W;
  const A = sum(st.map((s, j) => w[j] * (s.m - mw) ** 2)) / (k - 1);
  const tmp = sum(st.map((s, j) => (1 - w[j] / W) ** 2 / (s.n - 1)));
  const B = 1 + (2 * (k - 2) / (k * k - 1)) * tmp, F = A / B, df1 = k - 1, df2 = (k * k - 1) / (3 * tmp);
  return { F, df1, df2, p: pfUpper(F, df1, df2), weights: w, weightedMean: mw, A, B, tmp };
}

function kruskal(groups) {
  const all = groups.flatMap((g) => g.values), N = all.length, k = groups.length, { ranks, ties } = rank(all);
  let off = 0, h = 0;
  const rankSums = groups.map((g) => { let s = 0; for (let i = 0; i < g.values.length; i++) s += ranks[off + i]; off += g.values.length; return s; });
  groups.forEach((g, j) => { h += rankSums[j] ** 2 / g.values.length; });
  const H0 = 12 / (N * (N + 1)) * h - 3 * (N + 1), C = 1 - ties / (N ** 3 - N), H = H0 / C, df = k - 1;
  return { H, H0, C, df, p: pchisqUpper(H, df), rankSums, meanRanks: rankSums.map((r, j) => r / groups[j].values.length), etaH: (H - k + 1) / (N - k) };
}

// Levene's test: a one-way ANOVA on |x − centre of its group| (median: Brown–Forsythe).
function levene(groups, center = 'median') {
  const z = groups.map((g) => { const c = center === 'mean' ? mean(g.values) : median(g.values); return { name: g.name, values: g.values.map((v) => Math.abs(v - c)) }; });
  const r = oneWayCore(z);
  return { F: r.F, df1: r.dfb, df2: r.dfw, p: r.p, center };
}

// Pairwise comparisons after a one-way ANOVA. diff is the second group's mean minus the first's.
function pairs(k) { const out = []; for (let i = 0; i < k; i++) for (let j = i + 1; j < k; j++) out.push([i, j]); return out; }
function postHoc(groups, method, { msw, dfw, alpha = 0.05 }) {
  const st = groups.map((g) => ({ name: g.name, n: g.values.length, m: mean(g.values), v: variance(g.values) }));
  const k = st.length, P = pairs(k);
  const cohen = (a, b) => { const sp = Math.sqrt(((a.n - 1) * a.v + (b.n - 1) * b.v) / (a.n + b.n - 2)); return (b.m - a.m) / sp; };
  if (method === 'tukey') {
    const qc = qrange(alpha, k, dfw);
    return P.map(([i, j]) => {
      const a = st[i], b = st[j], diff = b.m - a.m, se = Math.sqrt(msw / 2 * (1 / a.n + 1 / b.n)), q = Math.abs(diff) / se;
      return { a: a.name, b: b.name, diff, se, stat: q, df: dfw, p: prangeUpper(q, k, dfw), low: diff - qc * se, high: diff + qc * se, d: cohen(a, b) };
    });
  }
  if (method === 'games-howell') {
    return P.map(([i, j]) => {
      const a = st[i], b = st[j], diff = b.m - a.m, va = a.v / a.n, vb = b.v / b.n;
      const se = Math.sqrt((va + vb) / 2), df = (va + vb) ** 2 / (va * va / (a.n - 1) + vb * vb / (b.n - 1)), q = Math.abs(diff) / se;
      const qc = qrange(alpha, k, df);
      return { a: a.name, b: b.name, diff, se, stat: q, df, p: prangeUpper(q, k, df), low: diff - qc * se, high: diff + qc * se, d: cohen(a, b) };
    });
  }
  // Bonferroni or Holm: t-tests with the pooled SD (as R's pairwise.t.test).
  const raw = P.map(([i, j]) => {
    const a = st[i], b = st[j], diff = b.m - a.m, se = Math.sqrt(msw * (1 / a.n + 1 / b.n)), t = diff / se;
    return { a: a.name, b: b.name, diff, se, stat: t, df: dfw, praw: ptTwo(t, dfw), d: cohen(a, b) };
  });
  const adj = adjustP(raw.map((r) => r.praw), method), tc = qt(alpha / 2 / P.length, dfw);
  return raw.map((r, x) => ({ ...r, p: adj[x], low: method === 'bonferroni' ? r.diff - tc * r.se : NaN, high: method === 'bonferroni' ? r.diff + tc * r.se : NaN }));
}

// The full one-way analysis: ANOVA table, effect sizes, Welch, Kruskal–Wallis, assumptions, post hoc.
function runOneWay(groups, { alpha = 0.05, posthoc = 'tukey' } = {}) {
  groups = groups.map((g) => ({ name: String(g.name), values: g.values.filter(Number.isFinite) })).filter((g) => g.values.length);
  if (groups.length < 2) throw new Error('A one-way ANOVA needs at least two groups with values');
  if (groups.some((g) => g.values.length < 2)) throw new Error(`Every group needs at least two values (${groups.filter((g) => g.values.length < 2).map((g) => g.name).join(', ')} has fewer)`);
  const core = oneWayCore(groups);
  if (!(core.dfw > 0)) throw new Error('There are not enough values for the error term');
  if (!(core.ssw > 0)) throw new Error('Every group has identical values inside it, so there is no variation to test against');
  const residuals = groups.flatMap((g, j) => g.values.map((v) => v - core.means[j]));
  const eta2 = core.ssb / core.sst, omega2 = Math.max(0, (core.ssb - core.dfb * core.msw) / (core.sst + core.msw));
  return {
    design: 'one-way', alpha, groups: groups.map((g) => ({ name: g.name, values: g.values, ...describe(g.values, alpha), outliers: outliers(g.values) })),
    anova: core, effect: { eta2, omega2, cohenF: Math.sqrt(eta2 / (1 - eta2)) },
    welch: welch(groups), kruskal: kruskal(groups), levene: levene(groups, 'median'), leveneMean: levene(groups, 'mean'),
    normality: { residuals: shapiroWilk(residuals), byGroup: groups.map((g) => ({ name: g.name, ...shapiroWilk(g.values) })) },
    residuals, posthoc: posthoc && posthoc !== 'none' ? { method: posthoc, rows: postHoc(groups, posthoc, { msw: core.msw, dfw: core.dfw, alpha }) } : null,
  };
}

// ── Least squares (for the two-way design) ────────────────────────────────────────────────
// Solve the normal equations by Cholesky; return the residual sum of squares and the fit.
function leastSquares(X, y) {
  const n = y.length, p = X[0].length, A = Array.from({ length: p }, () => new Float64Array(p)), b = new Float64Array(p);
  for (let r = 0; r < n; r++) {
    const row = X[r];
    for (let i = 0; i < p; i++) { if (!row[i]) continue; b[i] += row[i] * y[r]; for (let j = 0; j <= i; j++) A[i][j] += row[i] * row[j]; }
  }
  for (let i = 0; i < p; i++) for (let j = 0; j < i; j++) A[j][i] = A[i][j];
  const L = Array.from({ length: p }, () => new Float64Array(p));
  for (let i = 0; i < p; i++) {
    for (let j = 0; j <= i; j++) {
      let s = A[i][j];
      for (let k = 0; k < j; k++) s -= L[i][k] * L[j][k];
      if (i === j) { if (!(s > 1e-10 * Math.max(1, A[i][i]))) throw new Error('The design is singular (an empty or redundant combination of factor levels)'); L[i][i] = Math.sqrt(s); } else L[i][j] = s / L[j][j];
    }
  }
  const z = new Float64Array(p), beta = new Float64Array(p);
  for (let i = 0; i < p; i++) { let s = b[i]; for (let k = 0; k < i; k++) s -= L[i][k] * z[k]; z[i] = s / L[i][i]; }
  for (let i = p - 1; i >= 0; i--) { let s = z[i]; for (let k = i + 1; k < p; k++) s -= L[k][i] * beta[k]; beta[i] = s / L[i][i]; }
  let rss = 0;
  const fitted = new Float64Array(n);
  for (let r = 0; r < n; r++) { let f = 0; for (let i = 0; i < p; i++) f += X[r][i] * beta[i]; fitted[r] = f; rss += (y[r] - f) ** 2; }
  return { beta, rss, fitted };
}

// Sum-to-zero (effect) coding of a factor: level c → column c is 1, the last level → all −1.
const effectCols = (lv, L) => Array.from({ length: L - 1 }, (_, c) => (lv === c ? 1 : lv === L - 1 ? -1 : 0));
const levelsOf = (labels) => {
  const seen = [];
  for (const l of labels) if (!seen.includes(l)) seen.push(l);
  return seen.every((l) => l !== '' && Number.isFinite(Number(l))) ? seen.sort((x, y) => Number(x) - Number(y)) : seen;
};

// rows: [{ y, a, b }] (a, b are level labels). type: 3 (default) or 2.
function runTwoWay(rows, { alpha = 0.05, type = 3, posthoc = 'tukey', names = ['A', 'B'] } = {}) {
  rows = rows.filter((r) => Number.isFinite(r.y) && r.a !== '' && r.b !== '');
  const A = levelsOf(rows.map((r) => String(r.a))), B = levelsOf(rows.map((r) => String(r.b)));
  if (A.length < 2 || B.length < 2) throw new Error('Each factor needs at least two levels');
  const ia = rows.map((r) => A.indexOf(String(r.a))), ib = rows.map((r) => B.indexOf(String(r.b))), y = rows.map((r) => r.y);
  const N = y.length, a = A.length, b = B.length;
  const cells = [];
  for (let i = 0; i < a; i++) for (let j = 0; j < b; j++) {
    const v = y.filter((_, r) => ia[r] === i && ib[r] === j);
    cells.push({ a: A[i], b: B[j], i, j, values: v, ...describe(v, alpha) });
  }
  const empty = cells.filter((c) => c.n === 0);
  if (empty.length) throw new Error(`Every combination of the two factors needs values (none for ${empty.slice(0, 3).map((c) => `${c.a} × ${c.b}`).join(', ')})`);
  const dfe = N - a * b;
  if (dfe < 1) throw new Error('There must be more than one value in some cells, so the error term has degrees of freedom');
  const cols = { A: (r) => effectCols(ia[r], a), B: (r) => effectCols(ib[r], b) };
  const design = (terms) => rows.map((_, r) => {
    const row = [1], ea = cols.A(r), eb = cols.B(r);
    if (terms.includes('A')) row.push(...ea);
    if (terms.includes('B')) row.push(...eb);
    if (terms.includes('AB')) for (const u of ea) for (const v of eb) row.push(u * v);
    return row;
  });
  const fit = (terms) => leastSquares(design(terms), y);
  const full = fit(['A', 'B', 'AB']), sse = full.rss, sst = sqDev(y), mse = sse / dfe;
  let ss;
  if (type === 2) {
    const ab = fit(['A', 'B']).rss;
    ss = { A: fit(['B']).rss - ab, B: fit(['A']).rss - ab, AB: ab - sse };
  } else {
    ss = { A: fit(['B', 'AB']).rss - sse, B: fit(['A', 'AB']).rss - sse, AB: fit(['A', 'B']).rss - sse };
  }
  const df = { A: a - 1, B: b - 1, AB: (a - 1) * (b - 1) };
  const term = (key, label) => {
    const F = ss[key] / df[key] / mse, pe = ss[key] / (ss[key] + sse);
    const omega = Math.max(0, (df[key] * (ss[key] / df[key] - mse)) / (df[key] * (ss[key] / df[key]) + (N - df[key]) * mse));
    return { key, label, ss: ss[key], df: df[key], ms: ss[key] / df[key], F, p: pfUpper(F, df[key], dfe), partialEta2: pe, eta2: ss[key] / sst, partialOmega2: omega };
  };
  const table = [term('A', names[0]), term('B', names[1]), term('AB', `${names[0]} × ${names[1]}`)];
  const residuals = y.map((v, r) => v - full.fitted[r]);
  const marg = (levels, idx) => levels.map((name, i) => { const v = y.filter((_, r) => idx[r] === i); return { name, values: v, ...describe(v, alpha) }; });
  const margA = marg(A, ia), margB = marg(B, ib);
  const balanced = cells.every((c) => c.n === cells[0].n);
  // Post hoc on each main effect's marginal means with the model's error term (Tukey–Kramer).
  const ph = posthoc && posthoc !== 'none' ? {
    method: posthoc === 'games-howell' ? 'tukey' : posthoc,
    A: postHoc(margA, posthoc === 'games-howell' ? 'tukey' : posthoc, { msw: mse, dfw: dfe, alpha }),
    B: postHoc(margB, posthoc === 'games-howell' ? 'tukey' : posthoc, { msw: mse, dfw: dfe, alpha }),
  } : null;
  return {
    design: 'two-way', alpha, type, names, levelsA: A, levelsB: B, N, cells, marginalA: margA, marginalB: margB, balanced,
    table, error: { ss: sse, df: dfe, ms: mse }, total: { ss: sst, df: N - 1 }, residuals,
    levene: levene(cells.map((c) => ({ name: `${c.a} × ${c.b}`, values: c.values })), 'median'),
    normality: { residuals: shapiroWilk(residuals) }, posthoc: ph,
  };
}

// ── Repeated measures (one within-subject factor) ─────────────────────────────────────────
// Small dense matrix helpers.
const matMul = (A, B) => A.map((row) => B[0].map((_, j) => row.reduce((s, v, k) => s + v * B[k][j], 0)));
const transpose = (A) => A[0].map((_, j) => A.map((row) => row[j]));
const trace = (A) => A.reduce((s, row, i) => s + row[i], 0);
function determinant(M) {
  const A = M.map((r) => r.slice()), n = A.length;
  let det = 1;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-300) return 0;
    if (p !== c) { [A[p], A[c]] = [A[c], A[p]]; det = -det; }
    det *= A[c][c];
    for (let r = c + 1; r < n; r++) { const f = A[r][c] / A[c][c]; for (let k = c; k < n; k++) A[r][k] -= f * A[c][k]; }
  }
  return det;
}
// k × (k − 1) orthonormal contrasts (normalized Helmert).
function helmert(k) {
  return Array.from({ length: k }, (_, i) => Array.from({ length: k - 1 }, (_, j) => {
    const c = j + 1, norm = Math.sqrt(c * (c + 1));
    return i < c ? 1 / norm : i === c ? -c / norm : 0;
  }));
}
function covariance(matrix) {
  const n = matrix.length, k = matrix[0].length, m = Array.from({ length: k }, (_, j) => mean(matrix.map((r) => r[j])));
  return Array.from({ length: k }, (_, i) => Array.from({ length: k }, (_, j) => sum(matrix.map((r) => (r[i] - m[i]) * (r[j] - m[j]))) / (n - 1)));
}

// Mauchly's test and the Greenhouse–Geisser and Huynh–Feldt epsilons.
function sphericity(matrix) {
  const n = matrix.length, k = matrix[0].length, d = k - 1;
  if (k < 3) return { k, applies: false, gg: 1, hf: 1 };
  const C = helmert(k), V = matMul(matMul(transpose(C), covariance(matrix)), C), tr = trace(V);
  const gg = tr * tr / (d * trace(matMul(V, V)));
  const hf = Math.min(1, (n * d * gg - 2) / (d * (n - 1 - d * gg)));
  const W = determinant(V) / Math.pow(tr / d, d);
  const chi2 = -(n - 1 - (2 * d * d + d + 2) / (6 * d)) * Math.log(W), df = d * (d + 1) / 2 - 1;
  const ok = W > 0 && Number.isFinite(chi2) && n > k;
  return { k, applies: true, W, chi2: ok ? chi2 : NaN, df, p: ok ? pchisqUpper(chi2, df) : NaN, gg, hf, lowerBound: 1 / d };
}

function friedman(matrix) {
  const n = matrix.length, k = matrix[0].length, R = new Array(k).fill(0);
  let ties = 0;
  for (const row of matrix) { const r = rank(row); r.ranks.forEach((v, j) => { R[j] += v; }); ties += r.ties; }
  const chi0 = 12 / (n * k * (k + 1)) * sum(R.map((r) => r * r)) - 3 * n * (k + 1), C = 1 - ties / (n * (k * k * k - k)), chi2 = chi0 / C, df = k - 1;
  return { chi2, chi0, C, df, p: pchisqUpper(chi2, df), rankSums: R, meanRanks: R.map((r) => r / n), kendallW: chi2 / (n * (k - 1)) };
}

// matrix: rows are subjects, columns are conditions (no missing values).
function runRepeated(matrix, names, { alpha = 0.05, posthoc = 'bonferroni', correction = 'auto' } = {}) {
  matrix = matrix.filter((r) => r.every(Number.isFinite));
  const n = matrix.length, k = names.length;
  if (k < 2) throw new Error('Repeated measures need at least two conditions');
  if (n < 2) throw new Error('Repeated measures need at least two subjects with every condition measured');
  const all = matrix.flat(), M = mean(all);
  const condMeans = names.map((_, j) => mean(matrix.map((r) => r[j]))), subjMeans = matrix.map((r) => mean(r));
  const ssCond = n * sum(condMeans.map((m) => (m - M) ** 2)), ssSubj = k * sum(subjMeans.map((m) => (m - M) ** 2));
  const ssTotal = sqDev(all, M), ssErr = ssTotal - ssCond - ssSubj;
  const dfCond = k - 1, dfSubj = n - 1, dfErr = dfCond * dfSubj, msCond = ssCond / dfCond, msErr = ssErr / dfErr;
  if (!(ssErr > 1e-12 * ssTotal)) throw new Error('The differences between conditions are identical for every subject, so there is no error variation to test against');
  const F = msCond / msErr, sph = sphericity(matrix);
  const corrected = (eps) => ({ eps, df1: dfCond * eps, df2: dfErr * eps, p: pfUpper(F, dfCond * eps, dfErr * eps) });
  // auto: Greenhouse–Geisser when Mauchly's test rejects sphericity (or ε < .75 with GG, else HF).
  let use = 'none';
  if (sph.applies) {
    if (correction === 'gg' || correction === 'hf' || correction === 'none') use = correction;
    else if (sph.p < alpha) use = sph.gg < 0.75 ? 'gg' : 'hf';
  }
  const residuals = [];
  matrix.forEach((r, i) => r.forEach((v, j) => residuals.push(v - subjMeans[i] - condMeans[j] + M)));
  const conds = names.map((name, j) => ({ name, values: matrix.map((r) => r[j]), ...describe(matrix.map((r) => r[j]), alpha) }));
  // Pairwise paired t-tests (Bonferroni or Holm), with Cohen's d_z.
  let ph = null;
  if (posthoc && posthoc !== 'none') {
    const method = posthoc === 'holm' ? 'holm' : 'bonferroni', P = pairs(k);
    const raw = P.map(([i, j]) => {
      const dv = matrix.map((r) => r[j] - r[i]), dm = mean(dv), sd = Math.sqrt(variance(dv)), se = sd / Math.sqrt(n), t = dm / se;
      return { a: names[i], b: names[j], diff: dm, se, stat: t, df: n - 1, praw: sd > 0 ? ptTwo(t, n - 1) : dm === 0 ? 1 : 0, d: dm / sd };
    });
    const adj = adjustP(raw.map((r) => r.praw), method), tc = qt(alpha / 2 / P.length, n - 1);
    ph = { method, rows: raw.map((r, x) => ({ ...r, p: adj[x], low: method === 'bonferroni' ? r.diff - tc * r.se : NaN, high: method === 'bonferroni' ? r.diff + tc * r.se : NaN })) };
  }
  return {
    design: 'repeated', alpha, n, k, names, conditions: conds, subjects: matrix,
    anova: { ssCond, ssSubj, ssErr, ssTotal, dfCond, dfSubj, dfErr, msCond, msErr, F, p: pfUpper(F, dfCond, dfErr), grandMean: M, condMeans, subjMeans },
    effect: { partialEta2: ssCond / (ssCond + ssErr), generalizedEta2: ssCond / (ssCond + ssSubj + ssErr) },
    sphericity: sph, correction: use, gg: corrected(sph.gg), hf: corrected(sph.hf),
    friedman: friedman(matrix), normality: { residuals: shapiroWilk(residuals) }, residuals, posthoc: ph,
  };
}

Object.assign(exports, {
  logGamma, betaInc, pnormUpper, qnorm, ptTwo, ptUpper, qt, pfUpper, qf, pchisqUpper, rangeUpper, prangeUpper, qrange,
  mean, variance, median, quantileSorted, rank, describe, outliers, adjustP, shapiroWilk,
  oneWayCore, welch, kruskal, levene, postHoc, runOneWay, leastSquares, runTwoWay, sphericity, friedman, runRepeated, levelsOf, helmert,
});
