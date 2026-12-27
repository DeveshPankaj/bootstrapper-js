// ANOVA app (opt/apps/anova): the statistics, without any UI. Every function is pure: arrays of
// numbers in, plain objects out. Checked against R in testing/unit/anova.test.ts (PlantGrowth,
// ToothGrowth and RoundingTimes, and R's distribution functions).
//
// Methods (cited in the report): one-way ANOVA (Fisher), Welch's ANOVA (Welch 1951),
// Kruskal–Wallis (1952), Levene's test centred on the median (Brown & Forsythe 1974),
// Shapiro–Wilk (Royston 1995, algorithm AS R94), Tukey–Kramer HSD and Games–Howell (studentized
// range, Copenhaver & Holland 1988), Bonferroni and Holm (1979) pairwise t-tests, two-way factorial
// ANOVA by least squares with sum-to-zero coding (Type III or Type II sums of squares), one-way
// repeated-measures ANOVA with Mauchly's test (1940) and the Greenhouse–Geisser (1959) and
// Huynh–Feldt (1976) corrections, and Friedman's test (1937).

const TINY = 1e-300;
const EPS = 1e-15;

// ── Special functions ──────────────────────────────────────────────────────────────────────
const LANCZOS = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];

function logGamma(x) {
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - logGamma(1 - x);
  x -= 1;
  let a = LANCZOS[0];
  const t = x + 7.5;
  for (let i = 1; i < 9; i++) a += LANCZOS[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

// Regularized incomplete gamma: P(a, x) by its series, Q(a, x) by its continued fraction.
function gammaSeries(a, x) {
  let ap = a, sum = 1 / a, del = sum;
  for (let n = 0; n < 10000; n++) {
    ap += 1; del *= x / ap; sum += del;
    if (Math.abs(del) < Math.abs(sum) * EPS) break;
  }
  return sum * Math.exp(-x + a * Math.log(x) - logGamma(a));
}
function gammaFraction(a, x) {
  let b = x + 1 - a, c = 1 / TINY, d = 1 / b, h = d;
  for (let i = 1; i < 10000; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b; if (Math.abs(d) < TINY) d = TINY;
    c = b + an / c; if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return Math.exp(-x + a * Math.log(x) - logGamma(a)) * h;
}
const gammaP = (a, x) => (x <= 0 ? 0 : x < a + 1 ? gammaSeries(a, x) : 1 - gammaFraction(a, x));
const gammaQ = (a, x) => (x <= 0 ? 1 : x < a + 1 ? 1 - gammaSeries(a, x) : gammaFraction(a, x));

// Regularized incomplete beta I_x(a, b) (continued fraction, Numerical Recipes' betacf).
function betaFraction(x, a, b) {
  const qab = a + b, qap = a + 1, qam = a - 1;
  let c = 1, d = 1 - qab * x / qap;
  if (Math.abs(d) < TINY) d = TINY;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 10000; m++) {
    const m2 = 2 * m;
    let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c; if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d; h *= d * c;
    aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c; if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 3e-16) break;
  }
  return h;
}
function betaInc(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? bt * betaFraction(x, a, b) / a : 1 - bt * betaFraction(1 - x, b, a) / b;
}

// ── Distributions ─────────────────────────────────────────────────────────────────────────
const erfc = (z) => (z < 0 ? 2 - erfc(-z) : gammaQ(0.5, z * z));
const pnorm = (x) => (x >= 0 ? 1 - 0.5 * erfc(x / Math.SQRT2) : 0.5 * erfc(-x / Math.SQRT2));
const pnormUpper = (x) => (x >= 0 ? 0.5 * erfc(x / Math.SQRT2) : 1 - 0.5 * erfc(-x / Math.SQRT2));
// A fast Φ (relative error under 1.2e-7) for the studentized range's inner integrals.
function pnormFast(x) {
  const z = Math.abs(x) / Math.SQRT2, t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806
    + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? 1 - 0.5 * r : 0.5 * r;
}

// Inverse normal: Wichura's algorithm AS 241 (PPND16), about 1e-16.
function qnorm(p) {
  if (!(p > 0)) return -Infinity;
  if (!(p < 1)) return Infinity;
  const q = p - 0.5;
  if (Math.abs(q) <= 0.425) {
    const r = 0.180625 - q * q;
    return q * (((((((r * 2509.0809287301226727 + 33430.575583588128105) * r + 67265.770927008700853) * r + 45921.953931549871457) * r
      + 13731.693765509461125) * r + 1971.5909503065514427) * r + 133.14166789178437745) * r + 3.387132872796366608)
      / (((((((r * 5226.495278852545925 + 28729.085735721942674) * r + 39307.89580009271061) * r + 21213.794301586595867) * r
      + 5394.1960214247511077) * r + 687.1870074920579083) * r + 42.313330701600911252) * r + 1);
  }
  let r = Math.sqrt(-Math.log(q < 0 ? p : 1 - p)), val;
  if (r <= 5) {
    r -= 1.6;
    val = (((((((r * 7.7454501427834140764e-4 + 0.0227238449892691845833) * r + 0.24178072517745061177) * r + 1.27045825245236838258) * r
      + 3.64784832476320460504) * r + 5.7694972214606914055) * r + 4.6303378461565452959) * r + 1.42343711074968357734)
      / (((((((r * 1.05075007164441684324e-9 + 5.475938084995344946e-4) * r + 0.0151986665636164571966) * r + 0.14810397642748007459) * r
      + 0.68976733498510000455) * r + 1.6763848301838038494) * r + 2.05319162663775882187) * r + 1);
  } else {
    r -= 5;
    val = (((((((r * 2.01033439929228813265e-7 + 2.71155556874348757815e-5) * r + 0.0012426609473880784386) * r + 0.026532189526576123093) * r
      + 0.29656057182850489123) * r + 1.7848265399172913358) * r + 5.4637849111641143699) * r + 6.6579046435011037772)
      / (((((((r * 2.04426310338993978564e-15 + 1.4215117583164458887e-7) * r + 1.8463183175100546818e-5) * r + 7.868691311456132591e-4) * r
      + 0.0148753612908506148525) * r + 0.13692988092273580531) * r + 0.59983220655588793769) * r + 1);
  }
  return q < 0 ? -val : val;
}

// Student's t: P(|T| > |t|), and the t with P(T > t) = p.
const ptTwo = (t, df) => (Number.isFinite(t) ? betaInc(df / (df + t * t), df / 2, 0.5) : 0);
const ptUpper = (t, df) => (t >= 0 ? ptTwo(t, df) / 2 : 1 - ptTwo(t, df) / 2);
// F: P(F > f). Chi-square: P(X > x).
const pfUpper = (f, d1, d2) => (!(f > 0) ? 1 : !Number.isFinite(f) ? 0 : betaInc(d2 / (d2 + d1 * f), d2 / 2, d1 / 2));
const pchisqUpper = (x, df) => (!(x > 0) ? 1 : gammaQ(df / 2, x / 2));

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

// Studentized range distribution (Copenhaver & Holland 1988, as in R's ptukey): P(Q < q) for
// cc means and df degrees of freedom (rr = 1 range).
const XLEG = [0.981560634246719250690549090149, 0.904117256370474856678465866119, 0.769902674194304687036893833213,
  0.587317954286617447296702418941, 0.367831498998180193752691536644, 0.125233408511468915472441369464];
const ALEG = [0.047175336386511827194615961485, 0.106939325995318430960254718194, 0.160078328543346226334652529543,
  0.203167426723065921749064455810, 0.233492536538354808760849898925, 0.249147045813402785000562436043];
const XLEGQ = [0.989400934991649932596154173450, 0.944575023073232576077988415535, 0.865631202387831743880467897712,
  0.755404408355003033895101194847, 0.617876244402643748446671764049, 0.458016777657227386342419442984,
  0.281603550779258913230460501460, 0.950125098376374401853193354250e-1];
const ALEGQ = [0.271524594117540948517805724560e-1, 0.622535239386478928628438369944e-1, 0.951585116824927848099251076022e-1,
  0.124628971255533872052476282192, 0.149595988816576732081501730547, 0.169156519395002538189312079030,
  0.182603415044923588866763667969, 0.189450610455068496285396723208];
const SQRT_2PI = Math.sqrt(2 * Math.PI);

function wprob(w, rr, cc) {
  const nleg = 12, ihalf = 6, C1 = -30, C2 = -50, C3 = 60, bb = 8, wlar = 3;
  const qsqz = w * 0.5;
  if (qsqz >= bb) return 1;
  let prW = 2 * pnormFast(qsqz) - 1;
  prW = prW >= Math.exp(C2 / cc) ? Math.pow(prW, cc) : 0;
  const wincr = w > wlar ? 2 : 3;
  let blb = qsqz;
  const binc = (bb - qsqz) / wincr;
  let bub = blb + binc, einsum = 0;
  const cc1 = cc - 1;
  for (let wi = 1; wi <= wincr; wi++) {
    let elsum = 0;
    const a = 0.5 * (bub + blb), b = 0.5 * (bub - blb);
    for (let jj = 1; jj <= nleg; jj++) {
      let j, xx;
      if (ihalf < jj) { j = nleg - jj + 1; xx = XLEG[j - 1]; } else { j = jj; xx = -XLEG[j - 1]; }
      const ac = a + b * xx, qexpo = ac * ac;
      if (qexpo > C3) break;
      const pplus = 2 * pnormFast(ac), pminus = 2 * pnormFast(ac - w);
      let rinsum = pplus * 0.5 - pminus * 0.5;
      if (rinsum >= Math.exp(C1 / cc1)) {
        rinsum = ALEG[j - 1] * Math.exp(-(0.5 * qexpo)) * Math.pow(rinsum, cc1);
        elsum += rinsum;
      }
    }
    elsum *= (2 * b * cc) / SQRT_2PI;
    einsum += elsum;
    blb = bub;
    bub += binc;
  }
  prW += einsum;
  if (prW <= Math.exp(C1 / rr)) return 0;
  prW = Math.pow(prW, rr);
  return prW >= 1 ? 1 : prW;
}

function ptukey(q, cc, df, rr = 1) {
  if (!(q > 0)) return 0;
  if (!Number.isFinite(q)) return 1;
  if (df > 25000) return wprob(q, rr, cc);
  const nlegq = 16, ihalfq = 8, eps1 = -30, eps2 = 1e-14;
  const f2 = df * 0.5;
  let f2lf = f2 * Math.log(df) - df * Math.LN2 - logGamma(f2);
  const f21 = f2 - 1, ff4 = df * 0.25;
  const ulen = df <= 100 ? 1 : df <= 800 ? 0.5 : df <= 5000 ? 0.25 : 0.125;
  f2lf += Math.log(ulen);
  let ans = 0;
  for (let i = 1; i <= 50; i++) {
    let otsum = 0;
    const twa1 = (2 * i - 1) * ulen;
    for (let jj = 1; jj <= nlegq; jj++) {
      let j, t1;
      if (ihalfq < jj) {
        j = jj - ihalfq - 1;
        t1 = f2lf + f21 * Math.log(twa1 + XLEGQ[j] * ulen) - (XLEGQ[j] * ulen + twa1) * ff4;
      } else {
        j = jj - 1;
        t1 = f2lf + f21 * Math.log(twa1 - XLEGQ[j] * ulen) + (XLEGQ[j] * ulen - twa1) * ff4;
      }
      if (t1 >= eps1) {
        const qsqz = ihalfq < jj ? q * Math.sqrt((XLEGQ[j] * ulen + twa1) * 0.5) : q * Math.sqrt((-(XLEGQ[j] * ulen) + twa1) * 0.5);
        otsum += wprob(qsqz, rr, cc) * ALEGQ[j] * Math.exp(t1);
      }
    }
    if (i * ulen >= 1 && otsum <= eps2) break;
    ans += otsum;
  }
  return Math.min(1, ans);
}
const qtukey = (p, cc, df) => solveDecreasing((q) => 1 - ptukey(q, cc, df), 1 - p, 0, 4);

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

// ── Shapiro–Wilk (Royston 1995, AS R94; 3 ≤ n ≤ 5000) ───────────────────────────────────────
const poly = (cc, x) => { let p = cc[cc.length - 1]; for (let j = cc.length - 2; j > 0; j--) p = p * x + cc[j]; return cc.length > 1 ? cc[0] + p * x : cc[0]; };
function shapiroWilk(values) {
  const x = sorted(values), n = x.length;
  if (n < 3) return { W: NaN, p: NaN, n, note: 'needs at least 3 values' };
  if (n > 5000) return { W: NaN, p: NaN, n, note: 'works on 5000 values at most' };
  const range = x[n - 1] - x[0];
  if (range < 1e-19) return { W: NaN, p: NaN, n, note: 'all values are equal' };
  const nn2 = Math.floor(n / 2), a = new Float64Array(nn2 + 1); // 1-based
  const g = [-2.273, 0.459], c1 = [0, 0.221157, -0.147981, -2.07119, 4.434685, -2.706056];
  const c2 = [0, 0.042981, -0.293762, -1.752461, 5.682633, -3.582633], c3 = [0.544, -0.39978, 0.025054, -6.714e-4];
  const c4 = [1.3822, -0.77857, 0.062767, -0.0020322], c5 = [-1.5861, -0.31082, -0.083751, 0.0038915], c6 = [-0.4803, -0.082676, 0.0030302];
  const an = n;
  if (n === 3) a[1] = Math.SQRT1_2;
  else {
    const an25 = an + 0.25;
    let summ2 = 0;
    for (let i = 1; i <= nn2; i++) { a[i] = qnorm((i - 0.375) / an25); summ2 += a[i] * a[i]; }
    summ2 *= 2;
    const ssumm2 = Math.sqrt(summ2), rsn = 1 / Math.sqrt(an);
    const a1 = poly(c1, rsn) - a[1] / ssumm2;
    let i1, fac;
    if (n > 5) {
      i1 = 3;
      const a2 = -a[2] / ssumm2 + poly(c2, rsn);
      fac = Math.sqrt((summ2 - 2 * a[1] * a[1] - 2 * a[2] * a[2]) / (1 - 2 * a1 * a1 - 2 * a2 * a2));
      a[2] = a2;
    } else {
      i1 = 2;
      fac = Math.sqrt((summ2 - 2 * a[1] * a[1]) / (1 - 2 * a1 * a1));
    }
    a[1] = a1;
    for (let i = i1; i <= nn2; i++) a[i] /= -fac;
  }
  const sign = (v) => (v > 0 ? 1 : v < 0 ? -1 : 0);
  let sx = x[0] / range, sa = -a[1];
  for (let i = 1, j = n - 1; i < n; j--) {
    sx += x[i] / range;
    i++;
    if (i !== j) sa += sign(i - j) * a[Math.min(i, j)];
  }
  sa /= n; sx /= n;
  let ssa = 0, ssx = 0, sax = 0;
  for (let i = 0, j = n - 1; i < n; i++, j--) {
    const asa = i !== j ? sign(i - j) * a[1 + Math.min(i, j)] - sa : -sa;
    const xsx = x[i] / range - sx;
    ssa += asa * asa; ssx += xsx * xsx; sax += asa * xsx;
  }
  const ssassx = Math.sqrt(ssa * ssx), w1 = (ssassx - sax) * (ssassx + sax) / (ssa * ssx), W = 1 - w1;
  if (n === 3) return { W, p: Math.max(0, 1.90985931710274 * (Math.asin(Math.sqrt(W)) - 1.04719755119660)), n };
  let y = Math.log(w1), m, s;
  const xx = Math.log(an);
  if (n <= 11) {
    const gamma = poly(g, an);
    if (y >= gamma) return { W, p: 1e-99, n };
    y = -Math.log(gamma - y);
    m = poly(c3, an); s = Math.exp(poly(c4, an));
  } else {
    m = poly(c5, xx); s = Math.exp(poly(c6, xx));
  }
  return { W, p: pnormUpper((y - m) / s), n };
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
    const qc = qtukey(1 - alpha, k, dfw);
    return P.map(([i, j]) => {
      const a = st[i], b = st[j], diff = b.m - a.m, se = Math.sqrt(msw / 2 * (1 / a.n + 1 / b.n)), q = Math.abs(diff) / se;
      return { a: a.name, b: b.name, diff, se, stat: q, df: dfw, p: 1 - ptukey(q, k, dfw), low: diff - qc * se, high: diff + qc * se, d: cohen(a, b) };
    });
  }
  if (method === 'games-howell') {
    return P.map(([i, j]) => {
      const a = st[i], b = st[j], diff = b.m - a.m, va = a.v / a.n, vb = b.v / b.n;
      const se = Math.sqrt((va + vb) / 2), df = (va + vb) ** 2 / (va * va / (a.n - 1) + vb * vb / (b.n - 1)), q = Math.abs(diff) / se;
      const qc = qtukey(1 - alpha, k, df);
      return { a: a.name, b: b.name, diff, se, stat: q, df, p: 1 - ptukey(q, k, df), low: diff - qc * se, high: diff + qc * se, d: cohen(a, b) };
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
  logGamma, gammaP, gammaQ, betaInc, pnorm, pnormUpper, qnorm, ptTwo, ptUpper, qt, pfUpper, qf, pchisqUpper, ptukey, qtukey,
  mean, variance, median, quantileSorted, rank, describe, outliers, adjustP, shapiroWilk,
  oneWayCore, welch, kruskal, levene, postHoc, runOneWay, leastSquares, runTwoWay, sphericity, friedman, runRepeated, levelsOf, helmert,
});
