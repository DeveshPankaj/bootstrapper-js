// ANOVA app (opt/apps/anova): the report, without any UI.
// buildReport(model, stats) → { html, markdown, apa, citation, bibtex, title }.
//   model = { result (stats.runOneWay / runTwoWay / runRepeated), labels: { dv, factor, within },
//             meta: { title, author, institution, date, datasetTitle, datasetAuthor, datasetYear,
//                     datasetSource, notes, appName, appVersion, platform },
//             dataset: { fileName, path, sheet, format, bytes, fileSha256, fileHashNote, dataSha256,
//                        rowsRead, rowsUsed, excluded, layout, variables: [[role, name]], header, rows },
//             sections: { descriptives, anova, alternatives, assumptions, posthoc, charts, formulas,
//                         method, references, appendix }, embedded }
// Everything from the data or the user is text: the HTML escapes it, the Markdown escapes it, and
// the report has no scripts (its CSP allows only inline styles). The report is a white, printable
// document; charts are inline SVG with a <title> per mark. Formulas are one small tree rendered as
// MathML (HTML) and LaTeX (Markdown, and under each formula for copying).
// Unit-tested in testing/unit/anova.test.ts.

// ── Text ──────────────────────────────────────────────────────────────────────────────────
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
const mdEsc = (s) => String(s ?? '').replace(/[\\`*_[\]<>|~$#]/g, '\\$&').replace(/\r?\n/g, ' ');
// A Markdown code span: the fence is one backtick longer than any run inside (CommonMark), so the
// text stays exactly as it is.
function mdCode(v) {
  const c = String(v ?? '').replace(/\r?\n/g, ' ');
  const fence = '`'.repeat(Math.max(0, ...(c.match(/`+/g) || []).map((m) => m.length)) + 1);
  const pad = /^`|`$/.test(c) || /^ .*\S.* $/.test(c) ? ' ' : '';
  return `${fence}${pad}${c}${pad}${fence}`;
}
const MINUS = '\u2212';
function fixed(x, d = 3) {
  if (!Number.isFinite(x)) return '—';
  const s = x.toFixed(d);
  return /^-0\.?0*$/.test(s) ? s.slice(1) : s.replace(/^-/, MINUS);
}
// Statistics that can't exceed 1 lose the leading zero (APA): .26, −.40.
const nz = (x, d = 2) => fixed(x, d).replace(/^(\u2212?)0\./, '$1.');
const f2 = (x) => fixed(x, 2);
const dfText = (d) => (!Number.isFinite(d) ? '—' : Math.abs(d - Math.round(d)) < 1e-9 ? String(Math.round(d)) : d.toFixed(2));
// p as APA writes it: three decimals, no leading zero, "< .001"; a fourth decimal when three would
// round a significant p up to α.
function pText(p, alpha) {
  if (!Number.isFinite(p)) return '—';
  if (p < 0.001) return '< .001';
  if (p > 0.999) return '> .999';
  let s = p.toFixed(3);
  if (alpha != null && p < alpha && Number(s) >= alpha) s = p.toFixed(4);
  return s.replace(/^0/, '');
}
const pEq = (p, alpha) => { const t = pText(p, alpha); return t[0] === '<' || t[0] === '>' ? `p ${t}` : `p = ${t}`; };
// Numbers in sentences and tooltips: three decimals below 10, fewer above.
const tn = (x) => (!Number.isFinite(x) ? '—' : fixed(x, Math.abs(x) >= 100 ? 1 : Math.abs(x) >= 10 ? 2 : 3));
const pct = (x) => `${Math.round(x * 100)}%`;
const sizeOf = (e) => (!Number.isFinite(e) ? '' : e >= 0.14 ? 'large' : e >= 0.06 ? 'medium' : e >= 0.01 ? 'small' : 'negligible');
const dSize = (d) => { d = Math.abs(d); return !Number.isFinite(d) ? '' : d >= 0.8 ? 'large' : d >= 0.5 ? 'medium' : d >= 0.2 ? 'small' : 'negligible'; };
const wSize = (w) => (!Number.isFinite(w) ? '' : w >= 0.5 ? 'large' : w >= 0.3 ? 'moderate' : w >= 0.1 ? 'small' : 'negligible');
const bytesText = (n) => (!Number.isFinite(n) ? '' : n < 1024 ? `${n} bytes` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// Counts in prose below ten are words (APA 6.32); sample sizes and statistics stay numerals.
const NUM_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const say = (n) => (Number.isInteger(n) && n >= 0 && n < 10 ? NUM_WORDS[n] : String(n));
const sayPlural = (n, one, many = `${one}s`) => `${say(n)} ${n === 1 ? one : many}`;
const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
const POSTHOC_NAMES = { tukey: 'Tukey HSD (Tukey–Kramer)', 'games-howell': 'Games–Howell', bonferroni: 'Bonferroni', holm: 'Holm' };
const CORRECTION_NAMES = { none: 'none (sphericity assumed)', gg: 'Greenhouse–Geisser', hf: 'Huynh–Feldt' };

// ── Formulas: one tree, two renderings ───────────────────────────────────────────────────
const num = (x) => {
  if (typeof x === 'string') return x;
  if (!Number.isFinite(x)) return '—';
  const a = Math.abs(x);
  const s = a === 0 ? '0' : a >= 1000 ? x.toFixed(1) : a >= 100 ? x.toFixed(2) : a >= 1 ? x.toFixed(3) : a >= 0.001 ? x.toFixed(4) : x.toExponential(2);
  return s.replace(/^-/, MINUS);
};
const M = {
  i: (s) => ({ t: 'mi', s }), // italic variable
  u: (s) => ({ t: 'mu', s }), // upright name (SS, MS, df)
  n: (x) => ({ t: 'mn', s: num(x) }),
  o: (s) => ({ t: 'mo', s }),
  tx: (s) => ({ t: 'mtext', s }),
  r: (...c) => ({ t: 'mrow', c }),
  frac: (a, b) => ({ t: 'mfrac', c: [a, b] }),
  sub: (a, b) => ({ t: 'msub', c: [a, b] }),
  sup: (a, b) => ({ t: 'msup', c: [a, b] }),
  subsup: (a, b, p) => ({ t: 'msubsup', c: [a, b, p] }),
  sqrt: (a) => ({ t: 'msqrt', c: [a] }),
  bar: (a) => ({ t: 'bar', c: [a] }),
  tilde: (a) => ({ t: 'tilde', c: [a] }),
  p: (a) => ({ t: 'paren', c: [a], l: '(', r: ')' }),
  abs: (a) => ({ t: 'paren', c: [a], l: '|', r: '|' }),
  brk: (a) => ({ t: 'paren', c: [a], l: '[', r: ']' }),
  sum: (lo, hi, body) => ({ t: 'sum', c: [lo, hi, body] }),
};
const ss = (k) => M.sub(M.u('SS'), M.u(k)), ms = (k) => M.sub(M.u('MS'), M.u(k)), dfm = (k) => M.sub(M.u('df'), M.u(k));
const EQ = M.o('='), PLUS = M.o('+'), MIN = M.o(MINUS), TIMES = M.o('×'), CDOT = M.o('·');
const sq = (a) => M.sup(a, M.n('2'));
// Inline math in notes: { m: ast }.
const im = (ast) => ({ m: ast }), iv = (s) => im(M.i(s)), isub = (a, b) => im(M.sub(M.i(a), M.i(b)));

const OPS_LATEX = { [MINUS]: '-', '×': '\\times', '·': '\\cdot', '≥': '\\ge', '≤': '\\le', '≈': '\\approx', '±': '\\pm', ',': ',\\;', '∣': '\\mid' };
const GREEK = { η: '\\eta', ω: '\\omega', ε: '\\varepsilon', χ: '\\chi', μ: '\\mu', α: '\\alpha', β: '\\beta', σ: '\\sigma', Σ: '\\Sigma' };
// Text in LaTeX. < and > become \textless / \textgreater, so no Markdown renderer sees a tag.
const texText = (s) => String(s).replace(/[\\{}%$&#_^~<>]/g, (c) => ({ '\\': '\\textbackslash{}', '^': '\\^{}', '~': '\\~{}', '<': '\\textless{}', '>': '\\textgreater{}' }[c] || `\\${c}`));
const texName = (s) => [...String(s)].map((ch) => GREEK[ch] ? `${GREEK[ch]} ` : texText(ch)).join('').trim();
// A sub/superscript base: atoms as they are, anything compound in braces.
const texBase = (b) => (['mi', 'mu', 'mn', 'bar', 'tilde', 'paren'].includes(b.t) ? toLatex(b) : `{${toLatex(b)}}`);
function toLatex(n) {
  switch (n.t) {
    case 'mi': return texName(n.s);
    case 'mu': return [...n.s].some((ch) => GREEK[ch]) ? texName(n.s) : `\\mathrm{${texText(n.s)}}`;
    case 'mn': return n.s.replace(MINUS, '-');
    case 'mo': return OPS_LATEX[n.s] ?? n.s;
    case 'mtext': return `\\text{${texText(n.s)}}`;
    case 'mrow': return n.c.map(toLatex).join(' ');
    case 'mfrac': return `\\frac{${toLatex(n.c[0])}}{${toLatex(n.c[1])}}`;
    case 'msub': return `${texBase(n.c[0])}_{${toLatex(n.c[1])}}`;
    case 'msup': return `${texBase(n.c[0])}^{${toLatex(n.c[1])}}`;
    case 'msubsup': return `${texBase(n.c[0])}_{${toLatex(n.c[1])}}^{${toLatex(n.c[2])}}`;
    case 'msqrt': return `\\sqrt{${toLatex(n.c[0])}}`;
    case 'bar': return `\\bar{${toLatex(n.c[0])}}`;
    case 'tilde': return `\\tilde{${toLatex(n.c[0])}}`;
    case 'paren': return `\\left${n.l === '|' ? '|' : n.l === '[' ? '[' : '('} ${toLatex(n.c[0])} \\right${n.r === '|' ? '|' : n.r === ']' ? ']' : ')'}`;
    case 'sum': return `\\sum_{${toLatex(n.c[0])}}^{${toLatex(n.c[1])}} ${toLatex(n.c[2])}`;
    default: return '';
  }
}
function toMathML(n) {
  switch (n.t) {
    case 'mi': return [...n.s].length === 1 ? `<mi>${esc(n.s)}</mi>` : `<mi mathvariant="normal">${esc(n.s)}</mi>`;
    case 'mu': return `<mi mathvariant="normal">${esc(n.s)}</mi>`;
    case 'mn': return `<mn>${esc(n.s)}</mn>`;
    case 'mo': return `<mo>${esc(n.s)}</mo>`;
    case 'mtext': return `<mtext>${esc(n.s)}</mtext>`;
    case 'mrow': return `<mrow>${n.c.map(toMathML).join('')}</mrow>`;
    case 'mfrac': return `<mfrac>${toMathML(n.c[0])}${toMathML(n.c[1])}</mfrac>`;
    case 'msub': return `<msub>${toMathML(n.c[0])}${toMathML(n.c[1])}</msub>`;
    case 'msup': return `<msup>${toMathML(n.c[0])}${toMathML(n.c[1])}</msup>`;
    case 'msubsup': return `<msubsup>${toMathML(n.c[0])}${toMathML(n.c[1])}${toMathML(n.c[2])}</msubsup>`;
    case 'msqrt': return `<msqrt>${toMathML(n.c[0])}</msqrt>`;
    // Chrome drops an <mover> accent inside some scripts and fences, so a bar over a letter is a
    // CSS overline (class ov); anything larger keeps <mover>.
    case 'bar': return n.c[0].t === 'mi' ? `<mi class="ov">${esc(n.c[0].s)}</mi>` : `<mover accent="true">${toMathML(n.c[0])}<mo stretchy="false">¯</mo></mover>`;
    case 'tilde': return `<mover accent="true">${toMathML(n.c[0])}<mo stretchy="false">~</mo></mover>`;
    case 'paren': return `<mrow><mo fence="true">${esc(n.l)}</mo>${toMathML(n.c[0])}<mo fence="true">${esc(n.r)}</mo></mrow>`;
    case 'sum': return `<mrow><munderover><mo>∑</mo>${toMathML(n.c[0])}${toMathML(n.c[1])}</munderover>${toMathML(n.c[2])}</mrow>`;
    default: return '';
  }
}

// ── Charts (inline SVG, light) ───────────────────────────────────────────────────────────
// The validated default categorical slots, in order; text stays in the ink colors.
const SLOTS = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
const INK = '#1c2230', INK2 = '#5a6271', GRID = '#e8eaee', AXIS = '#b4bac4', SUBJECT = '#c3c8d0';
const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
const r1 = (x) => Math.round(x * 10) / 10;
function niceTicks(lo, hi, n = 5) {
  if (!(hi > lo)) { const c = Number.isFinite(lo) ? lo : 0; lo = c - 1; hi = c + 1; }
  const raw = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(raw)), e = raw / mag;
  const step = (e >= 7.5 ? 10 : e >= 3.5 ? 5 : e >= 1.5 ? 2 : 1) * mag;
  const t0 = Math.floor(lo / step + 1e-9) * step, t1 = Math.ceil(hi / step - 1e-9) * step, ticks = [];
  for (let k = 0, v = t0; v <= t1 + step * 1e-6 && k < 50; k++, v = t0 + k * step) ticks.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return { ticks, lo: t0, hi: t1, step, digits: Math.max(0, Math.min(6, -Math.floor(Math.log10(step) + 1e-9))) };
}
function extent(arrays) {
  let lo = Infinity, hi = -Infinity;
  for (const a of arrays) for (const v of a) if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
  return [lo, hi];
}
const sample = (values, max) => (values.length <= max ? values : Array.from({ length: max }, (_, i) => values[Math.floor((i * values.length) / max)]));
const clip = (s, chars) => { s = String(s); return s.length > chars ? `${s.slice(0, Math.max(1, chars - 1))}…` : s; };
const text = (x, y, s, { anchor = 'middle', size = 11, color = INK2, weight = 400, rotate = 0, base = 'auto' } = {}) =>
  `<text x="${r1(x)}" y="${r1(y)}" text-anchor="${anchor}" font-size="${size}" fill="${color}"${weight !== 400 ? ` font-weight="${weight}"` : ''}${base !== 'auto' ? ` dominant-baseline="${base}"` : ''}${rotate ? ` transform="rotate(${rotate} ${r1(x)} ${r1(y)})"` : ''}>${esc(s)}</text>`;
function svgOpen(W, H, label) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(label)}" font-family="${esc(FONT)}">`;
}
// Grid, y ticks and axis titles for a plot area.
function axes({ W, H, m, yt, y, yLabel, xLabel, xTicks }) {
  let s = '';
  for (const v of yt.ticks) s += `<line x1="${m.l}" x2="${W - m.r}" y1="${r1(y(v))}" y2="${r1(y(v))}" stroke="${GRID}" stroke-width="1"/>` + text(m.l - 8, y(v) + 4, fixed(v, yt.digits), { anchor: 'end' });
  s += `<line x1="${m.l}" x2="${W - m.r}" y1="${H - m.b}" y2="${H - m.b}" stroke="${AXIS}" stroke-width="1"/>`;
  if (xTicks) s += xTicks;
  if (yLabel) s += text(16, m.t + (H - m.t - m.b) / 2, clip(yLabel, 40), { rotate: -90, size: 12, color: INK });
  if (xLabel) s += text(m.l + (W - m.l - m.r) / 2, H - 10, clip(xLabel, 60), { size: 12, color: INK });
  return s;
}
function categoryTicks(names, x, bw, H, m) {
  const rotate = bw < 64 && names.some((n) => String(n).length * 6.4 > bw - 6);
  return names.map((nm, i) => rotate
    ? text(x(i) + 4, H - m.b + 14, clip(nm, 16), { anchor: 'end', rotate: -35 })
    : text(x(i), H - m.b + 17, clip(nm, Math.max(3, Math.floor(bw / 6.6))))).join('');
}
// Means with their confidence intervals over the raw values (one-way, and repeated measures with
// each subject's profile as a thin gray line). One series, so no legend.
function meansChart(groups, { dv, factor, alpha, subjects = null }) {
  const W = 680, k = groups.length, m = { l: 62, r: 20, t: 18, b: 0 };
  const bw = (W - m.l - m.r) / k, rotate = bw < 64 && groups.some((g) => String(g.name).length * 6.4 > bw - 6);
  m.b = rotate ? 92 : 54;
  const H = 300 + (rotate ? 38 : 0);
  const [lo0, hi0] = extent([...groups.map((g) => g.values), groups.map((g) => g.ciLow), groups.map((g) => g.ciHigh)]);
  const yt = niceTicks(lo0, hi0, 5), y = (v) => H - m.b - ((v - yt.lo) / (yt.hi - yt.lo || 1)) * (H - m.t - m.b);
  const x = (i) => m.l + bw * (i + 0.5), color = SLOTS[0], level = `${Math.round((1 - alpha) * 100)}%`;
  let s = svgOpen(W, H, `${level} confidence intervals for the mean ${dv} by ${factor}`);
  s += axes({ W, H, m, yt, y, yLabel: dv, xLabel: factor, xTicks: categoryTicks(groups.map((g) => g.name), x, bw, H, m) });
  let capped = false;
  if (subjects) {
    const rows = sample(subjects, 150);
    capped = rows.length < subjects.length;
    s += `<g fill="none" stroke="${SUBJECT}" stroke-width="1" stroke-opacity=".7">`;
    for (const row of rows) s += `<polyline points="${row.map((v, j) => `${r1(x(j))},${r1(y(v))}`).join(' ')}"/>`;
    s += '</g>';
  } else {
    s += `<g fill="${color}" fill-opacity=".32">`;
    groups.forEach((g, i) => {
      const vals = sample(g.values, 400);
      if (vals.length < g.values.length) capped = true;
      vals.forEach((v, j) => {
        const off = (((j * 0.6180339887) % 1) - 0.5) * Math.min(bw * 0.42, 60);
        s += `<circle cx="${r1(x(i) + off)}" cy="${r1(y(v))}" r="3"><title>${esc(`${g.name}: ${tn(v)}`)}</title></circle>`;
      });
    });
    s += '</g>';
  }
  if (subjects) s += `<polyline fill="none" stroke="${color}" stroke-width="2" points="${groups.map((g, i) => `${r1(x(i))},${r1(y(g.mean))}`).join(' ')}"/>`;
  groups.forEach((g, i) => {
    const cx = x(i), tip = `${g.name}: mean ${tn(g.mean)}, ${level} CI ${tn(g.ciLow)} to ${tn(g.ciHigh)}, n = ${g.n}`;
    s += `<g><title>${esc(tip)}</title>`;
    if (Number.isFinite(g.ciLow)) s += `<g stroke="${color}" stroke-width="2" stroke-linecap="round"><line x1="${r1(cx)}" x2="${r1(cx)}" y1="${r1(y(g.ciLow))}" y2="${r1(y(g.ciHigh))}"/><line x1="${r1(cx - 7)}" x2="${r1(cx + 7)}" y1="${r1(y(g.ciLow))}" y2="${r1(y(g.ciLow))}"/><line x1="${r1(cx - 7)}" x2="${r1(cx + 7)}" y1="${r1(y(g.ciHigh))}" y2="${r1(y(g.ciHigh))}"/></g>`;
    s += `<circle cx="${r1(cx)}" cy="${r1(y(g.mean))}" r="5.5" fill="${color}" stroke="#fff" stroke-width="2"/>`;
    s += `<rect x="${r1(cx - 14)}" y="${r1(y(g.ciHigh) - 8)}" width="28" height="${r1(Math.max(16, y(g.ciLow) - y(g.ciHigh) + 16))}" fill="transparent"/></g>`;
  });
  return { svg: `${s}</svg>`, capped };
}
// Cell means of a two-way design: the factor with fewer levels is the series (in slot order),
// the other is the x axis. A legend, plus direct labels at the line ends for up to four series.
function interactionChart(R, dv) {
  const seriesIsA = R.levelsA.length <= R.levelsB.length;
  const seriesLevels = (seriesIsA ? R.levelsA : R.levelsB).slice(0, 8), xLevels = seriesIsA ? R.levelsB : R.levelsA;
  const seriesName = seriesIsA ? R.names[0] : R.names[1], xName = seriesIsA ? R.names[1] : R.names[0];
  const S = seriesLevels.length, direct = S <= 4, W = 680, m = { l: 62, r: direct ? 118 : 24, t: 46, b: 0 };
  const bw = (W - m.l - m.r) / xLevels.length, rotate = bw < 64 && xLevels.some((n) => String(n).length * 6.4 > bw - 6);
  m.b = rotate ? 92 : 54;
  const H = 320 + (rotate ? 38 : 0);
  const cell = (si, xi) => R.cells.find((c) => (seriesIsA ? c.i === si && c.j === xi : c.j === si && c.i === xi));
  const cells = R.cells.filter((c) => (seriesIsA ? c.i : c.j) < S);
  const [lo0, hi0] = extent([cells.map((c) => c.ciLow), cells.map((c) => c.ciHigh), cells.map((c) => c.mean)]);
  const yt = niceTicks(lo0, hi0, 5), y = (v) => H - m.b - ((v - yt.lo) / (yt.hi - yt.lo || 1)) * (H - m.t - m.b);
  const dodge = Math.min(10, (bw * 0.4) / S), x = (xi, si) => m.l + bw * (xi + 0.5) + (si - (S - 1) / 2) * dodge;
  const level = `${Math.round((1 - R.alpha) * 100)}%`;
  let s = svgOpen(W, H, `Mean ${dv} by ${xName} for each level of ${seriesName}`);
  s += axes({ W, H, m, yt, y, yLabel: dv, xLabel: xName, xTicks: categoryTicks(xLevels, (i) => m.l + bw * (i + 0.5), bw, H, m) });
  // Legend, in one row above the plot.
  let lx = m.l;
  s += text(lx, 18, `${clip(seriesName, 24)}:`, { anchor: 'start', size: 12, color: INK, weight: 600 });
  lx += Math.min(24, String(seriesName).length) * 7 + 16;
  seriesLevels.forEach((name, si) => {
    const label = clip(name, 18);
    s += `<line x1="${r1(lx)}" x2="${r1(lx + 18)}" y1="14" y2="14" stroke="${SLOTS[si]}" stroke-width="2"/><circle cx="${r1(lx + 9)}" cy="14" r="4" fill="${SLOTS[si]}" stroke="#fff" stroke-width="1.5"/>`;
    s += text(lx + 24, 18, label, { anchor: 'start', size: 12, color: INK });
    lx += 24 + label.length * 6.8 + 16;
  });
  const ends = [];
  seriesLevels.forEach((name, si) => {
    const pts = xLevels.map((_, xi) => cell(si, xi)).map((c, xi) => (c && Number.isFinite(c.mean) ? [x(xi, si), y(c.mean), c] : null)).filter(Boolean);
    s += `<polyline fill="none" stroke="${SLOTS[si]}" stroke-width="2" points="${pts.map((p) => `${r1(p[0])},${r1(p[1])}`).join(' ')}"/>`;
    for (const [px, py, c] of pts) {
      const tip = `${R.names[0]} ${c.a}, ${R.names[1]} ${c.b}: mean ${tn(c.mean)}, ${level} CI ${tn(c.ciLow)} to ${tn(c.ciHigh)}, n = ${c.n}`;
      s += `<g><title>${esc(tip)}</title>`;
      if (Number.isFinite(c.ciLow)) s += `<line x1="${r1(px)}" x2="${r1(px)}" y1="${r1(y(c.ciLow))}" y2="${r1(y(c.ciHigh))}" stroke="${SLOTS[si]}" stroke-width="1.5" stroke-opacity=".8"/>`;
      s += `<circle cx="${r1(px)}" cy="${r1(py)}" r="5" fill="${SLOTS[si]}" stroke="#fff" stroke-width="2"/><rect x="${r1(px - 10)}" y="${r1(py - 10)}" width="20" height="20" fill="transparent"/></g>`;
    }
    if (pts.length) ends.push({ name, y: pts[pts.length - 1][1], x: pts[pts.length - 1][0] });
  });
  if (direct) {
    ends.sort((a, b) => a.y - b.y);
    for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 15) ends[i].y = ends[i - 1].y + 15;
    for (const e of ends) s += text(W - m.r + 10, e.y + 4, clip(e.name, 15), { anchor: 'start', size: 12, color: INK });
  }
  return { svg: `${s}</svg>`, seriesName, xName, capped: (seriesIsA ? R.levelsA : R.levelsB).length > 8 };
}
// Normal Q–Q plot of the residuals, with the line through the quartiles.
function qqChart(residuals, S, dv) {
  const W = 420, H = 320, m = { l: 62, r: 20, t: 18, b: 54 };
  const r = residuals.filter(Number.isFinite).slice().sort((a, b) => a - b), n = r.length;
  const idx = n > 1500 ? Array.from({ length: 1500 }, (_, i) => Math.round((i * (n - 1)) / 1499)) : r.map((_, i) => i);
  const z = (i) => S.qnorm((i + 1 - 0.375) / (n + 0.25));
  const pts = idx.map((i) => [z(i), r[i]]);
  const xt = niceTicks(Math.min(-2, pts[0][0]), Math.max(2, pts[pts.length - 1][0]), 4);
  const yt = niceTicks(r[0], r[n - 1], 5);
  const x = (v) => m.l + ((v - xt.lo) / (xt.hi - xt.lo)) * (W - m.l - m.r), y = (v) => H - m.b - ((v - yt.lo) / (yt.hi - yt.lo || 1)) * (H - m.t - m.b);
  const q1 = S.quantileSorted(r, 0.25), q3 = S.quantileSorted(r, 0.75), z1 = S.qnorm(0.25), z3 = S.qnorm(0.75);
  const slope = (q3 - q1) / (z3 - z1), icpt = q1 - slope * z1;
  let s = svgOpen(W, H, 'Normal Q–Q plot of the residuals');
  const xTicks = xt.ticks.map((v) => `<line x1="${r1(x(v))}" x2="${r1(x(v))}" y1="${m.t}" y2="${H - m.b}" stroke="${GRID}"/>` + text(x(v), H - m.b + 17, fixed(v, xt.digits))).join('');
  s += axes({ W, H, m, yt, y, yLabel: `Residual (${dv})`, xLabel: 'Theoretical normal quantile', xTicks });
  const clampY = (v) => Math.max(yt.lo, Math.min(yt.hi, v));
  // The line, clipped to the plot's y range.
  const xa = xt.lo, xb = xt.hi;
  let ya = icpt + slope * xa, yb = icpt + slope * xb, xa2 = xa, xb2 = xb;
  if (slope > 0) { if (ya < yt.lo) { xa2 = (yt.lo - icpt) / slope; ya = yt.lo; } if (yb > yt.hi) { xb2 = (yt.hi - icpt) / slope; yb = yt.hi; } }
  if (Number.isFinite(slope) && slope > 0) s += `<line x1="${r1(x(xa2))}" y1="${r1(y(clampY(ya)))}" x2="${r1(x(xb2))}" y2="${r1(y(clampY(yb)))}" stroke="${INK2}" stroke-width="1.5" stroke-dasharray="5 4"/>`;
  s += `<g fill="${SLOTS[0]}" fill-opacity=".7" stroke="#fff" stroke-width=".8">`;
  for (const [zx, ry] of pts) s += `<circle cx="${r1(x(zx))}" cy="${r1(y(ry))}" r="4"><title>${esc(`residual ${tn(ry)}, normal quantile ${tn(zx)}`)}</title></circle>`;
  return { svg: `${s}</g></svg>`, capped: idx.length < n };
}

// ── Blocks: one document, rendered as HTML and as Markdown ───────────────────────────────
// Inline parts: a string, or { b }, { i }, { code }, { hash }, { apa } (statistics in italics).
function inlineHtml(parts) {
  return (Array.isArray(parts) ? parts.flat(4) : [parts]).map((p) => {
    if (p == null || p === false) return '';
    if (typeof p === 'string' || typeof p === 'number') return esc(p);
    if (p.b != null) return `<strong>${inlineHtml(p.b)}</strong>`;
    if (p.i != null) return `<em>${inlineHtml(p.i)}</em>`;
    if (p.code != null) return `<code>${esc(p.code)}</code>`;
    if (p.hash != null) return `<code class="hash">${esc(p.hash)}</code>`;
    if (p.apa != null) return apaHtml(p.apa);
    if (p.m != null) return `<math>${toMathML(p.m)}</math>`;
    return '';
  }).join('');
}
function inlineMd(parts) {
  return (Array.isArray(parts) ? parts.flat(4) : [parts]).map((p) => {
    if (p == null || p === false) return '';
    if (typeof p === 'string' || typeof p === 'number') return mdEsc(p);
    if (p.b != null) return `**${inlineMd(p.b)}**`;
    if (p.i != null) return `*${inlineMd(p.i)}*`;
    if (p.code != null || p.hash != null) return mdCode(p.code ?? p.hash);
    if (p.apa != null) return mdEsc(p.apa);
    if (p.m != null) return `$${toLatex(p.m)}$`;
    return '';
  }).join('');
}
// Statistic symbols in italics, as APA sets them (F, p, t, H, M, SD, n, W, q, d).
function apaHtml(s) {
  return esc(s).replace(/(^|[\s(,;[])(F|p|t|H|M|SD|Mdn|n|N|W|q|d|z)(?=\s?[=(<>]|\s?&lt;|\s?&gt;|\s?=)/g, '$1<em>$2</em>');
}

const CSS = `
:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:#eef0f3;color:${INK};font:15px/1.6 Charter,'Bitstream Charter','Iowan Old Style','Sitka Text',Cambria,Georgia,serif;-webkit-font-smoothing:antialiased}
body.embedded{background:transparent}
article{max-width:860px;margin:28px auto;background:#fff;padding:52px 60px 40px;border-radius:8px;box-shadow:0 1px 2px rgba(16,24,40,.06),0 10px 30px rgba(16,24,40,.08)}
body.embedded article{margin:14px auto}
header{border-bottom:1.5px solid ${INK};padding-bottom:16px;margin-bottom:6px}
h1{font:650 27px/1.25 ${FONT};letter-spacing:-.015em;margin:0 0 6px}
.subtitle{font:15px/1.4 ${FONT};color:${INK2};margin:0 0 10px}
.byline{font:13px/1.5 ${FONT};color:${INK2};margin:0}
h2{font:650 17px/1.3 ${FONT};margin:38px 0 10px;letter-spacing:-.005em}
h2 .n{color:${INK2};font-weight:500;margin-right:8px}
h3{font:600 14px/1.35 ${FONT};margin:22px 0 6px;color:#323a49}
p{margin:8px 0}
ul{margin:8px 0;padding-left:22px}li{margin:4px 0}
.summary{background:#f4f7fb;border:1px solid #e1e7f0;border-radius:8px;padding:16px 20px;margin:20px 0 8px}
.summary h2{margin:0 0 8px;font-size:15px}
.summary .apa{font-size:15.5px}
.advice{margin-top:10px;padding-top:10px;border-top:1px solid #e1e7f0}
table{border-collapse:collapse;width:100%;font:13px/1.45 ${FONT};font-variant-numeric:tabular-nums;margin:6px 0 4px;border-top:1.5px solid ${INK};border-bottom:1.5px solid ${INK}}
caption{caption-side:top;text-align:left;font:14px/1.45 Charter,Georgia,serif;padding:14px 0 6px;color:${INK}}
caption strong{font-family:${FONT};font-size:13px}
th,td{padding:5px 9px;text-align:right;vertical-align:top;border-bottom:1px solid #eef0f3}
thead th{border-bottom:1px solid ${INK};font-weight:600;white-space:nowrap}
th.l,td.l{text-align:left}
th:first-child,td:first-child{padding-left:2px}
tbody tr:last-child td{border-bottom:0}
tr.total td{border-top:1px solid #d5d9df}
tr.used td{font-weight:600}
table.kv{border-top:0;border-bottom:0}
table.kv td{text-align:left;border-bottom:1px solid #eef0f3;padding:6px 9px}
table.kv td:first-child{width:200px;color:${INK2};white-space:normal}
table.data td,table.data th{text-align:left;font-size:12px;padding:3px 8px}
.note{font:12.5px/1.5 ${FONT};color:${INK2};margin:4px 0 12px}
code{font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:#f3f4f6;border-radius:4px;padding:1px 4px}
code.hash{word-break:break-all;background:none;padding:0;font-size:12px}
pre{font:12px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:#f5f6f8;border:1px solid #eceef1;border-radius:6px;padding:10px 12px;white-space:pre-wrap;word-break:break-word;margin:6px 0 12px}
blockquote{margin:8px 0;padding:8px 14px;border-left:3px solid #d5d9df;color:#323a49}
figure{margin:18px 0 8px;break-inside:avoid}
figure svg{max-width:100%;height:auto;display:block}
figcaption{font:14px/1.45 Charter,Georgia,serif;margin-bottom:6px}
figcaption strong{font-family:${FONT};font-size:13px}
.formula{margin:14px 0 16px;break-inside:avoid}
.formula .ftitle{font:600 13px/1.4 ${FONT};color:#323a49}
math{font-family:'STIX Two Math','Cambria Math','Latin Modern Math',math;font-size:1.05em}
math .ov{text-decoration:overline;text-decoration-thickness:.06em}
.formula math[display=block]{font-size:1.14em;margin:8px 0 4px;overflow-x:auto;overflow-y:hidden;padding:2px 0}
.formula details{margin:2px 0 0}
.formula summary{font:11.5px ${FONT};color:#8a919c;cursor:pointer;width:max-content}
.formula .latex{display:block;font-size:11px;color:#4b5563;background:#f5f6f8;border-radius:4px;padding:6px 8px;margin-top:4px;word-break:break-all}
.formula .fnote{font:12.5px/1.5 ${FONT};color:${INK2};margin:2px 0 0}
.verdict{white-space:nowrap}
.verdict.ok::before{content:'\\2713\\00a0'}
.verdict.no::before{content:'\\26A0\\00a0'}
footer{margin-top:40px;padding-top:12px;border-top:1px solid #e6e8ec;font:12px/1.5 ${FONT};color:${INK2}}
.refs p{padding-left:24px;text-indent:-24px;margin:6px 0;font-size:14px}
@page{margin:16mm 15mm}
@media print{.formula details{display:none}body{background:#fff}article{box-shadow:none;margin:0;padding:0;max-width:none;border-radius:0}h2,h3{break-after:avoid}table,figure,.formula,.summary{break-inside:avoid}}
`;

// Text columns are left-aligned, columns of numbers right-aligned.
const NUMERIC_CELL = /^\s*([\u2212\-+]?[\d.]|[<>[(]\s*[\u2212\-]?[\d.]|[A-Za-zη²χωε]{1,3}[²H]?\s?[(=]|—$|$)/;
function columnsLeft(b) {
  return b.head.map((_, j) => j === 0 || b.cls === 'data' || b.rows.some((r) => { const c = (r.cells || r)[j]; return typeof c === 'string' && c !== '' && !NUMERIC_CELL.test(c); }));
}
function renderHtml(blocks, { title, embedded }) {
  let tableNo = 0, figNo = 0, secNo = 0;
  const out = blocks.map((b) => {
    switch (b.k) {
      case 'header': return `<header><h1>${esc(b.title)}</h1>${b.subtitle ? `<p class="subtitle">${esc(b.subtitle)}</p>` : ''}${b.byline.map((l) => `<p class="byline">${inlineHtml(l)}</p>`).join('')}</header>`;
      case 'summary': return `<section class="summary" id="summary"><h2>${esc(b.title)}</h2>${b.blocks.map((x) => renderHtml([x], {}).body).join('')}</section>`;
      case 'h2': secNo++; return `<h2 id="${esc(b.id)}"><span class="n">${secNo}</span>${esc(b.text)}</h2>`;
      case 'h3': return `<h3>${esc(b.text)}</h3>`;
      case 'p': return `<p${b.cls ? ` class="${b.cls}"` : ''}>${inlineHtml(b.parts)}</p>`;
      case 'apa': return `<p class="apa">${b.lines.map(apaHtml).join(' ')}</p>`;
      case 'list': return `<ul${b.cls ? ` class="${b.cls}"` : ''}>${b.items.map((it) => `<li>${inlineHtml(it)}</li>`).join('')}</ul>`;
      case 'advice': return `<div class="advice">${b.items.map((it) => `<p>${inlineHtml(it)}</p>`).join('')}</div>`;
      case 'pre': return `<pre>${esc(b.text)}</pre>`;
      case 'quote': return `<blockquote>${inlineHtml(b.parts)}</blockquote>`;
      case 'kv': return `<table class="kv"><tbody>${b.rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${inlineHtml(v)}</td></tr>`).join('')}</tbody></table>`;
      case 'table': {
        tableNo++;
        const cell = (c) => (c && typeof c === 'object' && c.verdict != null ? `<span class="verdict ${c.ok ? 'ok' : c.ok === false ? 'no' : ''}">${esc(c.verdict)}</span>` : inlineHtml(c));
        const left = columnsLeft(b), al = (j) => (left[j] ? ' class="l"' : '');
        return `<table${b.cls ? ` class="${b.cls}"` : ''}><caption><strong>Table ${tableNo}</strong><br><em>${esc(b.caption)}</em></caption><thead><tr>${b.head.map((h, j) => `<th${al(j)}>${inlineHtml(h)}</th>`).join('')}</tr></thead><tbody>${b.rows.map((r) => `<tr${r.cls ? ` class="${r.cls}"` : ''}>${(r.cells || r).map((c, j) => `<td${al(j)}>${cell(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>${b.note ? `<p class="note"><em>Note.</em> ${inlineHtml(b.note)}</p>` : ''}`;
      }
      case 'figure': figNo++; return `<figure><figcaption><strong>Figure ${figNo}</strong><br><em>${esc(b.caption)}</em></figcaption>${b.svg}${b.note ? `<p class="note"><em>Note.</em> ${inlineHtml(b.note)}</p>` : ''}</figure>`;
      case 'formula': return `<div class="formula">${b.title ? `<div class="ftitle">${esc(b.title)}</div>` : ''}<math display="block">${toMathML(b.ast)}</math>${b.note ? `<p class="fnote">${inlineHtml(b.note)}</p>` : ''}<details><summary>LaTeX</summary><code class="latex">${esc(toLatex(b.ast))}</code></details></div>`;
      case 'refs': return `<div class="refs">${b.items.map((r) => `<p>${inlineHtml(r)}</p>`).join('')}</div>`;
      case 'footer': return `<footer>${inlineHtml(b.parts)}</footer>`;
      default: return '';
    }
  }).join('\n');
  if (title == null) return { body: out };
  return {
    body: out,
    html: `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="ANOVA report">
<title>${esc(title)}</title>
<style>${CSS}</style>
</head>
<body${embedded ? ' class="embedded"' : ''}>
<article>
${out}
</article>
</body>
</html>
`,
  };
}

function renderMarkdown(blocks) {
  let tableNo = 0, figNo = 0, secNo = 0;
  const lines = [];
  const md = (b) => {
    switch (b.k) {
      case 'header': lines.push(`# ${mdEsc(b.title)}`, ''); if (b.subtitle) lines.push(`*${mdEsc(b.subtitle)}*`, ''); b.byline.forEach((l) => lines.push(`${inlineMd(l)}  `)); lines.push(''); break;
      case 'summary': lines.push(`## ${mdEsc(b.title)}`, ''); b.blocks.forEach(md); break;
      case 'h2': secNo++; lines.push(`## ${secNo}. ${mdEsc(b.text)}`, ''); break;
      case 'h3': lines.push(`### ${mdEsc(b.text)}`, ''); break;
      case 'p': lines.push(inlineMd(b.parts), ''); break;
      case 'apa': lines.push(`> ${mdEsc(b.lines.join(' '))}`, ''); break;
      case 'list': b.items.forEach((it) => lines.push(`- ${inlineMd(it)}`)); lines.push(''); break;
      case 'advice': b.items.forEach((it) => lines.push(inlineMd(it), '')); break;
      case 'pre': { const f = '`'.repeat(Math.max(3, ...(b.text.match(/`+/g) || []).map((m) => m.length + 1))); lines.push(f, b.text, f, ''); break; }
      case 'quote': lines.push(`> ${inlineMd(b.parts)}`, ''); break;
      case 'kv': lines.push('| | |', '|---|---|'); b.rows.forEach(([k, v]) => lines.push(`| ${mdEsc(k)} | ${inlineMd(v)} |`)); lines.push(''); break;
      case 'table': {
        tableNo++;
        const cell = (c) => (c && typeof c === 'object' && c.verdict != null ? `${c.ok ? '✓ ' : c.ok === false ? '⚠ ' : ''}${mdEsc(c.verdict)}` : inlineMd(c));
        lines.push(`**Table ${tableNo}.** *${mdEsc(b.caption)}*`, '');
        const left = columnsLeft(b);
        lines.push(`| ${b.head.map(inlineMd).join(' | ')} |`, `|${b.head.map((_, i) => (left[i] ? '---' : '---:')).join('|')}|`);
        b.rows.forEach((r) => lines.push(`| ${(r.cells || r).map(cell).join(' | ')} |`));
        lines.push('');
        if (b.note) lines.push(`*Note.* ${inlineMd(b.note)}`, '');
        break;
      }
      case 'figure': figNo++; lines.push(`**Figure ${figNo}.** *${mdEsc(b.caption)}* (the chart is in the HTML report)`, ''); break;
      case 'formula': if (b.title) lines.push(`**${mdEsc(b.title)}**`, ''); lines.push('$$', toLatex(b.ast), '$$', ''); if (b.note) lines.push(inlineMd(b.note), ''); break;
      case 'refs': b.items.forEach((r) => lines.push(inlineMd(r), '')); break;
      case 'footer': lines.push('---', '', inlineMd(b.parts), ''); break;
      default: break;
    }
  };
  blocks.forEach(md);
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

// ── References ───────────────────────────────────────────────────────────────────────────
const REFS = {
  fisher: ['Fisher, R. A. (1925). ', { i: 'Statistical methods for research workers' }, '. Oliver and Boyd.'],
  cohen: ['Cohen, J. (1988). ', { i: 'Statistical power analysis for the behavioral sciences' }, ' (2nd ed.). Lawrence Erlbaum Associates.'],
  welch: ['Welch, B. L. (1951). On the comparison of several mean values: An alternative approach. ', { i: 'Biometrika, 38' }, '(3/4), 330–336.'],
  kruskal: ['Kruskal, W. H., & Wallis, W. A. (1952). Use of ranks in one-criterion variance analysis. ', { i: 'Journal of the American Statistical Association, 47' }, '(260), 583–621.'],
  levene: ['Levene, H. (1960). Robust tests for equality of variances. In I. Olkin (Ed.), ', { i: 'Contributions to probability and statistics' }, ' (pp. 278–292). Stanford University Press.'],
  brown: ['Brown, M. B., & Forsythe, A. B. (1974). Robust tests for the equality of variances. ', { i: 'Journal of the American Statistical Association, 69' }, '(346), 364–367.'],
  shapiro: ['Shapiro, S. S., & Wilk, M. B. (1965). An analysis of variance test for normality (complete samples). ', { i: 'Biometrika, 52' }, '(3/4), 591–611.'],
  royston: ['Royston, P. (1995). Remark AS R94: A remark on algorithm AS 181: The W-test for normality. ', { i: 'Applied Statistics, 44' }, '(4), 547–551.'],
  tukey: ['Tukey, J. W. (1949). Comparing individual means in the analysis of variance. ', { i: 'Biometrics, 5' }, '(2), 99–114.'],
  kramer: ['Kramer, C. Y. (1956). Extension of multiple range tests to group means with unequal numbers of replications. ', { i: 'Biometrics, 12' }, '(3), 307–310.'],
  games: ['Games, P. A., & Howell, J. F. (1976). Pairwise multiple comparison procedures with unequal n’s and/or variances: A Monte Carlo study. ', { i: 'Journal of Educational Statistics, 1' }, '(2), 113–125.'],
  dunn: ['Dunn, O. J. (1961). Multiple comparisons among means. ', { i: 'Journal of the American Statistical Association, 56' }, '(293), 52–64.'],
  holm: ['Holm, S. (1979). A simple sequentially rejective multiple test procedure. ', { i: 'Scandinavian Journal of Statistics, 6' }, '(2), 65–70.'],
  copenhaver: ['Copenhaver, M. D., & Holland, B. (1988). Computation of the distribution of the maximum studentized range statistic with application to multiple significance testing of simple effects. ', { i: 'Journal of Statistical Computation and Simulation, 30' }, '(1), 1–15.'],
  mauchly: ['Mauchly, J. W. (1940). Significance test for sphericity of a normal n-variate distribution. ', { i: 'The Annals of Mathematical Statistics, 11' }, '(2), 204–209.'],
  greenhouse: ['Greenhouse, S. W., & Geisser, S. (1959). On methods in the analysis of profile data. ', { i: 'Psychometrika, 24' }, '(2), 95–112.'],
  huynh: ['Huynh, H., & Feldt, L. S. (1976). Estimation of the Box correction for degrees of freedom from sample data in randomized block and split-plot designs. ', { i: 'Journal of Educational Statistics, 1' }, '(1), 69–82.'],
  friedman: ['Friedman, M. (1937). The use of ranks to avoid the assumption of normality implicit in the analysis of variance. ', { i: 'Journal of the American Statistical Association, 32' }, '(200), 675–701.'],
  olejnik: ['Olejnik, S., & Algina, J. (2003). Generalized eta and omega squared statistics: Measures of effect size for some common research designs. ', { i: 'Psychological Methods, 8' }, '(4), 434–447.'],
  girden: ['Girden, E. R. (1992). ', { i: 'ANOVA: Repeated measures' }, '. Sage.'],
  bakeman: ['Bakeman, R. (2005). Recommended effect size statistics for repeated measures designs. ', { i: 'Behavior Research Methods, 37' }, '(3), 379–384.'],
};
const refKey = (r) => r.filter((x) => typeof x === 'string').join('').toLowerCase();

// ── Citation ─────────────────────────────────────────────────────────────────────────────
const bibEsc = (s) => String(s ?? '').replace(/[\\{}%$&#_^~]/g, (c) => ({ '\\': '\\textbackslash{}', '^': '\\^{}', '~': '\\~{}' }[c] || `\\${c}`)).replace(/\s+/g, ' ').trim();
function citation(meta, ds) {
  const year = String(meta.datasetYear || new Date(meta.date || Date.now()).getFullYear());
  const author = (meta.datasetAuthor || meta.author || '').trim();
  const title = (meta.datasetTitle || String(ds.fileName || 'Data set').replace(/\.[^.]+$/, '')).trim();
  const source = (meta.datasetSource || '').trim();
  const hash = ds.dataSha256 || '';
  const apa = `${author ? `${author}${/[.]$/.test(author) ? '' : '.'} ` : ''}(${year}). ${title} [Data set].${source ? ` ${source}${/[.]$/.test(source) ? '' : '.'}` : ''} SHA-256: ${hash}`.trim();
  const keyBase = (author.split(/[\s,]+/).filter(Boolean)[0] || title.split(/\s+/)[0] || 'data').normalize('NFKD').replace(/[^A-Za-z0-9]/g, '').toLowerCase() || 'data';
  const fields = [
    ['title', `{${bibEsc(title)}}`],
    author && ['author', bibEsc(author)],
    ['year', bibEsc(year)],
    ['howpublished', source ? bibEsc(source) : 'Data set'],
    ['note', `Data set. SHA-256 of the analysed data: ${bibEsc(hash)}`],
  ].filter(Boolean);
  const bibtex = `@misc{${keyBase}${year.replace(/\D/g, '')},\n${fields.map(([k, v]) => `  ${k} = {${v}}`).join(',\n')}\n}`;
  return { apa, bibtex, title, author, year };
}

// ── Summaries (APA sentences, plain language, advice) ────────────────────────────────────
const findGroup = (groups, name) => groups.find((g) => g.name === name) || {};
function posthocSentence(rows, groups, method, alpha, dv) {
  const sig = rows.filter((r) => r.p < alpha);
  const name = POSTHOC_NAMES[method] || method;
  if (!sig.length) return `${name} comparisons found no pair of means that differed significantly (all p ≥ ${nz(alpha, 2)}).`;
  const parts = sig.map((r) => {
    const a = findGroup(groups, r.a), b = findGroup(groups, r.b), hi = r.diff > 0 ? b : a, lo = r.diff > 0 ? a : b;
    return `${hi.name} (M = ${f2(hi.mean)}, SD = ${f2(hi.sd)}) was significantly higher than ${lo.name} (M = ${f2(lo.mean)}, SD = ${f2(lo.sd)}), ${pEq(r.p, alpha)}`;
  });
  return `${name} comparisons of ${dv} indicated that ${parts.join('; ')}.`;
}
// The interval of |difference| for "higher by" text: flip the CI with the sign of the difference.
function absInterval(r) { return r.diff >= 0 ? [r.low, r.high] : [-r.high, -r.low]; }

function oneWaySummary(R, L) {
  const a = R.anova, al = R.alpha, sig = a.p < al, e = R.effect, level = `${Math.round((1 - al) * 100)}%`;
  const apa = [`A one-way ANOVA showed ${sig ? 'a significant' : 'no significant'} effect of ${L.factor} on ${L.dv}, F(${a.dfb}, ${a.dfw}) = ${f2(a.F)}, ${pEq(a.p, al)}, η² = ${nz(e.eta2)}, ω² = ${nz(e.omega2)}.`];
  if (Number.isFinite(R.welch.F)) apa.push(`Welch’s test gave F(${dfText(R.welch.df1)}, ${dfText(R.welch.df2)}) = ${f2(R.welch.F)}, ${pEq(R.welch.p, al)}, and the Kruskal–Wallis test H(${R.kruskal.df}) = ${f2(R.kruskal.H)}, ${pEq(R.kruskal.p, al)}.`);
  else apa.push(`The Kruskal–Wallis test gave H(${R.kruskal.df}) = ${f2(R.kruskal.H)}, ${pEq(R.kruskal.p, al)}.`);
  if (R.posthoc && sig) apa.push(posthocSentence(R.posthoc.rows, R.groups, R.posthoc.method, al, L.dv));
  const plain = [];
  if (sig) plain.push(`The mean ${L.dv} differs across the levels of ${L.factor} (${pEq(a.p, al)}, below α = ${nz(al, 2)}). About ${pct(e.eta2)} of the variation in ${L.dv} is explained by ${L.factor} (η² = ${nz(e.eta2)}), a ${sizeOf(e.eta2)} effect by Cohen’s (1988) benchmarks.`);
  else plain.push(`These data don’t show a difference in mean ${L.dv} across the levels of ${L.factor} at α = ${nz(al, 2)} (${pEq(a.p, al)}). That isn’t evidence that the means are equal: the ${level} confidence intervals in the descriptive statistics show which differences are still plausible.`);
  if (R.posthoc && sig) {
    const sigRows = R.posthoc.rows.filter((r) => r.p < al), rest = R.posthoc.rows.length - sigRows.length;
    plain.push(...sigRows.map((r) => {
      const [lo, hi] = absInterval(r), up = r.diff >= 0 ? r.b : r.a, down = r.diff >= 0 ? r.a : r.b;
      return `${up} is higher than ${down} by ${tn(Math.abs(r.diff))}${Number.isFinite(lo) ? ` (${level} CI ${tn(lo)} to ${tn(hi)})` : ''}, ${pEq(r.p, al)}, Cohen’s d = ${f2(Math.abs(r.d))} (${dSize(r.d)}).`;
    }));
    if (sigRows.length && rest) plain.push(`The other ${sayPlural(rest, 'pair')} did not differ significantly.`);
    if (!sigRows.length) plain.push('No single pair differed significantly after the correction for multiple comparisons, though the overall test did: the difference is spread over several groups.');
  }
  // Advice from the assumption checks.
  const advice = [], sw = R.normality.residuals, lev = R.levene, minN = Math.min(...R.groups.map((g) => g.n));
  const normalOk = !(sw.p < al), varOk = !(lev.p < al);
  if (!varOk) advice.push(`The group variances differ (Levene’s test, ${pEq(lev.p, al)}), so the classic F test can be misleading${R.groups.some((g) => g.n !== R.groups[0].n) ? ', especially with unequal group sizes' : ''}. Report Welch’s ANOVA${Number.isFinite(R.welch.F) ? ` (F(${dfText(R.welch.df1)}, ${dfText(R.welch.df2)}) = ${f2(R.welch.F)}, ${pEq(R.welch.p, al)})` : ''}${R.posthoc && R.posthoc.method !== 'games-howell' ? ' and choose Games–Howell comparisons, which don’t assume equal variances' : ' with Games–Howell comparisons'}.`);
  if (!normalOk) advice.push(`The residuals are not normally distributed (Shapiro–Wilk W = ${fixed(sw.W, 3)}, ${pEq(sw.p, al)}). ${minN >= 30 ? `With at least ${minN} values in every group the F test is fairly robust to this, but` : `With ${minN} values in the smallest group the F test may be unreliable;`} the Kruskal–Wallis test (H(${R.kruskal.df}) = ${f2(R.kruskal.H)}, ${pEq(R.kruskal.p, al)}) does not assume normality. Look at the outliers and the Q–Q plot too.`);
  if (normalOk && varOk) advice.push(`The checks of normality (Shapiro–Wilk, ${pEq(sw.p, al)}) and equal variances (Levene, ${pEq(lev.p, al)}) raise no concern, so the classic F test is appropriate.`);
  const outl = R.groups.reduce((s, g) => s + g.outliers.length, 0);
  if (outl) advice.push(`${cap(sayPlural(outl, 'value lies', 'values lie'))} beyond 1.5 × IQR from the quartiles of ${outl === 1 ? 'its' : 'their'} group. Check that ${outl === 1 ? 'it is' : 'they are'} not data-entry errors before relying on the results.`);
  return { apa, plain, advice };
}

function twoWaySummary(R, L) {
  const al = R.alpha, [A, B] = R.names, dfe = R.error.df;
  const apa = [`A two-way ANOVA (Type ${R.type === 2 ? 'II' : 'III'} sums of squares) examined the effects of ${A} and ${B} on ${L.dv}.`];
  for (const t of R.table) {
    const what = t.key === 'AB' ? `The ${A} × ${B} interaction` : `The main effect of ${t.label}`;
    apa.push(`${what} was ${t.p < al ? 'significant' : 'not significant'}, F(${t.df}, ${dfe}) = ${f2(t.F)}, ${pEq(t.p, al)}, ηp² = ${nz(t.partialEta2)}.`);
  }
  const [tA, tB, tAB] = R.table, plain = [];
  if (tAB.p < al) plain.push(`The effect of ${A} on ${L.dv} depends on ${B} (the interaction is significant, ${pEq(tAB.p, al)}): the lines in the interaction plot are not parallel. Describe the effect of each factor at each level of the other rather than the main effects alone.`);
  else plain.push(`There is no significant interaction (${pEq(tAB.p, al)}), so the effect of each factor can be described on its own.`);
  for (const t of [tA, tB]) {
    plain.push(t.p < al
      ? `The effect of ${t.label} is significant (${pEq(t.p, al)}): it explains ${pct(t.partialEta2)} of the variation in ${L.dv} that the other effects leave (ηp² = ${nz(t.partialEta2)}, ${sizeOf(t.partialEta2)}).`
      : `The effect of ${t.label} is not significant (${pEq(t.p, al)}).`);
  }
  if (R.posthoc) for (const [key, t] of [['A', tA], ['B', tB]]) {
    if (!(t.p < al) || R.posthoc[key].length < 2) continue;
    const sig = R.posthoc[key].filter((r) => r.p < al);
    if (sig.length) plain.push(`Between levels of ${t.label}: ${sig.map((r) => { const up = r.diff >= 0 ? r.b : r.a, down = r.diff >= 0 ? r.a : r.b; return `${up} is higher than ${down} by ${tn(Math.abs(r.diff))} (${pEq(r.p, al)})`; }).join('; ')}.`);
  }
  const advice = [], sw = R.normality.residuals, lev = R.levene;
  if (lev.p < al) advice.push(`The variances of the cells differ (Levene’s test, ${pEq(lev.p, al)}). ${R.balanced ? 'With equal cell sizes the F tests are fairly robust to this.' : 'With unequal cell sizes this can distort the F tests: consider a transformation of the dependent variable, or a robust method.'}`);
  if (sw.p < al) advice.push(`The residuals are not normally distributed (Shapiro–Wilk W = ${fixed(sw.W, 3)}, ${pEq(sw.p, al)}). Look at the Q–Q plot for skew or outliers; a transformation (log, square root) may help.`);
  if (!(lev.p < al) && !(sw.p < al)) advice.push(`The checks of normality (Shapiro–Wilk, ${pEq(sw.p, al)}) and equal variances (Levene, ${pEq(lev.p, al)}) raise no concern.`);
  if (!R.balanced) advice.push(`The design is unbalanced (cell sizes differ), so Type II and Type III sums of squares give different results; this report uses Type ${R.type === 2 ? 'II' : 'III'}.`);
  if (tAB.p < al && R.posthoc) advice.push('With a significant interaction, comparisons of the main effects’ marginal means average over the other factor; compare the cell means in the interaction plot instead.');
  return { apa, plain, advice };
}

function repeatedSummary(R, L) {
  const al = R.alpha, a = R.anova, sph = R.sphericity, sig = a.p < al, use = R.correction;
  const corr = use === 'gg' ? R.gg : use === 'hf' ? R.hf : null, pUsed = corr ? corr.p : a.p, sigUsed = pUsed < al;
  const apa = [];
  if (sph.applies && Number.isFinite(sph.p)) apa.push(`Mauchly’s test ${sph.p < al ? 'indicated that the assumption of sphericity was violated' : 'did not indicate a violation of sphericity'}, W = ${nz(sph.W, 3)}, χ²(${sph.df}) = ${f2(sph.chi2)}, ${pEq(sph.p, al)}.`);
  if (corr) apa.push(`With the ${CORRECTION_NAMES[use]} correction (ε = ${nz(corr.eps, 3)}), a repeated-measures ANOVA showed ${sigUsed ? 'a significant' : 'no significant'} effect of ${L.within} on ${L.dv}, F(${dfText(corr.df1)}, ${dfText(corr.df2)}) = ${f2(a.F)}, ${pEq(corr.p, al)}, ηp² = ${nz(R.effect.partialEta2)}, ηG² = ${nz(R.effect.generalizedEta2)}.`);
  else apa.push(`A repeated-measures ANOVA showed ${sig ? 'a significant' : 'no significant'} effect of ${L.within} on ${L.dv}, F(${a.dfCond}, ${a.dfErr}) = ${f2(a.F)}, ${pEq(a.p, al)}, ηp² = ${nz(R.effect.partialEta2)}, ηG² = ${nz(R.effect.generalizedEta2)}.`);
  apa.push(`The Friedman test gave χ²(${R.friedman.df}) = ${f2(R.friedman.chi2)}, ${pEq(R.friedman.p, al)}, Kendall’s W = ${nz(R.friedman.kendallW)}.`);
  if (R.posthoc && sigUsed) {
    const sigRows = R.posthoc.rows.filter((r) => r.p < al), name = POSTHOC_NAMES[R.posthoc.method];
    apa.push(sigRows.length
      ? `Paired comparisons (${name}-adjusted) showed that ${sigRows.map((r) => { const up = r.diff >= 0 ? r.b : r.a, down = r.diff >= 0 ? r.a : r.b, gu = findGroup(R.conditions, up), gd = findGroup(R.conditions, down); return `${up} (M = ${f2(gu.mean)}, SD = ${f2(gu.sd)}) was higher than ${down} (M = ${f2(gd.mean)}, SD = ${f2(gd.sd)}), t(${r.df}) = ${f2(Math.abs(r.stat))}, ${pEq(r.p, al)}`; }).join('; ')}.`
      : `Paired comparisons (${name}-adjusted) found no pair of conditions that differed significantly.`);
  }
  const plain = [];
  plain.push(sigUsed
    ? `The mean ${L.dv} changes across the ${say(R.k)} levels of ${L.within} (${pEq(pUsed, al)}). They account for ${pct(R.effect.partialEta2)} of the within-subject variation (ηp² = ${nz(R.effect.partialEta2)}, ${sizeOf(R.effect.partialEta2)}).`
    : `These data don’t show a change in mean ${L.dv} across the levels of ${L.within} at α = ${nz(al, 2)} (${pEq(pUsed, al)}).`);
  if (R.posthoc && sigUsed) {
    const level = `${Math.round((1 - al) * 100)}%`;
    plain.push(...R.posthoc.rows.filter((r) => r.p < al).map((r) => { const [lo, hi] = absInterval(r), up = r.diff >= 0 ? r.b : r.a, down = r.diff >= 0 ? r.a : r.b; return `${up} is higher than ${down} by ${tn(Math.abs(r.diff))} on average${Number.isFinite(lo) ? ` (${level} CI ${tn(lo)} to ${tn(hi)})` : ''}, ${pEq(r.p, al)}.`; }));
  }
  const advice = [], sw = R.normality.residuals;
  if (sph.applies && sph.p < al) advice.push(`Sphericity is violated (Mauchly, ${pEq(sph.p, al)}), so the degrees of freedom are corrected: ${CORRECTION_NAMES[use]}${corr ? ` (ε = ${nz(corr.eps, 3)})` : ''}. ${use === 'none' ? 'Choose the Greenhouse–Geisser or Huynh–Feldt correction: the uncorrected test is too liberal here.' : 'Greenhouse–Geisser is used when ε < .75 and Huynh–Feldt otherwise (Girden, 1992).'}`);
  else if (sph.applies && Number.isFinite(sph.p)) advice.push(`Mauchly’s test raises no concern about sphericity (${pEq(sph.p, al)})${use !== 'none' ? `, but the ${CORRECTION_NAMES[use]} correction was applied as chosen` : ''}.`);
  else if (!sph.applies) advice.push('With two conditions sphericity holds automatically, so no correction is needed.');
  else advice.push('Mauchly’s test needs more subjects than conditions; the Greenhouse–Geisser correction is the safe choice.');
  if (sw.p < al) advice.push(`The residuals are not normally distributed (Shapiro–Wilk W = ${fixed(sw.W, 3)}, ${pEq(sw.p, al)}). ${R.n >= 30 ? 'With 30 or more subjects the F test is fairly robust to this, but' : 'With few subjects'} the Friedman test (${pEq(R.friedman.p, al)}) does not assume normality.`);
  else advice.push(`The residuals look normal (Shapiro–Wilk, ${pEq(sw.p, al)}).`);
  return { apa, plain, advice };
}

// ── Formulas for each design, with this data's numbers ──────────────────────────────────
const x_ij = M.sub(M.i('x'), M.r(M.i('i'), M.i('j'))), xbar = M.bar(M.i('x')), xbar_j = M.sub(M.bar(M.i('x')), M.i('j'));
function oneWayFormulas(R) {
  const a = R.anova, k = a.k, g = R.groups, out = [];
  const ssbTerms = g.length <= 5 ? M.r(...g.flatMap((gr, j) => [...(j ? [PLUS] : []), M.n(String(gr.n)), sq(M.p(M.r(M.n(gr.mean), MIN, M.n(a.grandMean))))]), EQ) : M.r();
  out.push({ title: 'Grand mean', ast: M.r(xbar, EQ, M.frac(M.n('1'), M.i('N')), M.sum(M.r(M.i('j'), EQ, M.n('1')), M.i('k'), M.sum(M.r(M.i('i'), EQ, M.n('1')), M.sub(M.i('n'), M.i('j')), x_ij)), EQ, M.frac(M.n(a.grandMean * a.N), M.n(String(a.N))), EQ, M.n(a.grandMean)) });
  out.push({ title: 'Sum of squares between groups', ast: M.r(ss('B'), EQ, M.sum(M.r(M.i('j'), EQ, M.n('1')), M.i('k'), M.r(M.sub(M.i('n'), M.i('j')), sq(M.p(M.r(xbar_j, MIN, xbar))))), EQ, ssbTerms, M.n(a.ssb)) });
  out.push({ title: 'Sum of squares within groups (error)', ast: M.r(ss('W'), EQ, M.sum(M.r(M.i('j'), EQ, M.n('1')), M.i('k'), M.sum(M.r(M.i('i'), EQ, M.n('1')), M.sub(M.i('n'), M.i('j')), sq(M.p(M.r(x_ij, MIN, xbar_j))))), EQ, M.n(a.ssw)) });
  out.push({ title: 'Total sum of squares', ast: M.r(ss('T'), EQ, ss('B'), PLUS, ss('W'), EQ, M.n(a.ssb), PLUS, M.n(a.ssw), EQ, M.n(a.sst)) });
  out.push({ title: 'Degrees of freedom', ast: M.r(dfm('B'), EQ, M.i('k'), MIN, M.n('1'), EQ, M.n(String(a.dfb)), M.o(','), dfm('W'), EQ, M.i('N'), MIN, M.i('k'), EQ, M.n(String(a.N)), MIN, M.n(String(k)), EQ, M.n(String(a.dfw))) });
  out.push({ title: 'Mean squares', ast: M.r(ms('B'), EQ, M.frac(ss('B'), dfm('B')), EQ, M.frac(M.n(a.ssb), M.n(String(a.dfb))), EQ, M.n(a.msb), M.o(','), ms('W'), EQ, M.frac(ss('W'), dfm('W')), EQ, M.frac(M.n(a.ssw), M.n(String(a.dfw))), EQ, M.n(a.msw)) });
  out.push({ title: 'F ratio and p-value', ast: M.r(M.i('F'), EQ, M.frac(ms('B'), ms('W')), EQ, M.frac(M.n(a.msb), M.n(a.msw)), EQ, M.n(a.F), M.o(','), M.i('p'), EQ, M.i('P'), M.p(M.r(M.sub(M.i('F'), M.r(M.n(String(a.dfb)), M.o(','), M.n(String(a.dfw)))), M.o('≥'), M.n(a.F))), EQ, M.n(a.p)), note: 'p is the upper tail of the F distribution with (k − 1, N − k) degrees of freedom.' });
  out.push({ title: 'Effect sizes', ast: M.r(sq(M.i('η')), EQ, M.frac(ss('B'), ss('T')), EQ, M.frac(M.n(a.ssb), M.n(a.sst)), EQ, M.n(R.effect.eta2), M.o(','), sq(M.i('ω')), EQ, M.frac(M.r(ss('B'), MIN, dfm('B'), CDOT, ms('W')), M.r(ss('T'), PLUS, ms('W'))), EQ, M.n(R.effect.omega2)) });
  if (Number.isFinite(R.welch.F)) {
    const w = R.welch, wj = M.sub(M.i('w'), M.i('j')), Wt = M.i('W');
    out.push({ title: 'Welch’s ANOVA', ast: M.r(M.sub(M.i('F'), M.u('W')), EQ, M.frac(M.r(M.frac(M.n('1'), M.r(M.i('k'), MIN, M.n('1'))), M.sum(M.i('j'), M.r(), M.r(wj, sq(M.p(M.r(xbar_j, MIN, M.sub(xbar, M.u('w')))))))), M.r(M.n('1'), PLUS, M.frac(M.r(M.n('2'), M.p(M.r(M.i('k'), MIN, M.n('2')))), M.r(sq(M.i('k')), MIN, M.n('1'))), M.sum(M.i('j'), M.r(), M.frac(sq(M.p(M.r(M.n('1'), MIN, M.frac(wj, Wt)))), M.r(M.sub(M.i('n'), M.i('j')), MIN, M.n('1')))))), EQ, M.frac(M.n(w.A), M.n(w.B)), EQ, M.n(w.F)),
      note: ['with weights ', im(M.r(wj, EQ, M.frac(M.sub(M.i('n'), M.i('j')), M.subsup(M.i('s'), M.i('j'), M.n('2'))))), ', ', im(M.r(Wt, EQ, M.sum(M.i('j'), M.r(), wj))), ', the weighted mean ', im(M.r(M.sub(xbar, M.u('w')), EQ, M.frac(M.sum(M.i('j'), M.r(), M.r(wj, xbar_j)), Wt), EQ, M.n(w.weightedMean))), '.'] });
    out.push({ title: 'Welch’s denominator degrees of freedom', ast: M.r(M.sub(M.u('df'), M.n('2')), EQ, M.frac(M.r(sq(M.i('k')), MIN, M.n('1')), M.r(M.n('3'), M.sum(M.i('j'), M.r(), M.frac(sq(M.p(M.r(M.n('1'), MIN, M.frac(wj, Wt)))), M.r(M.sub(M.i('n'), M.i('j')), MIN, M.n('1')))))), EQ, M.n(w.df2)) });
  }
  const kw = R.kruskal, Rj = M.sub(M.i('R'), M.i('j'));
  out.push({ title: 'Kruskal–Wallis H', ast: M.r(M.i('H'), EQ, M.frac(M.r(M.frac(M.n('12'), M.r(M.i('N'), M.p(M.r(M.i('N'), PLUS, M.n('1'))))), M.sum(M.i('j'), M.r(), M.frac(sq(Rj), M.sub(M.i('n'), M.i('j')))), MIN, M.n('3'), M.p(M.r(M.i('N'), PLUS, M.n('1')))), M.i('C')), EQ, M.frac(M.n(kw.H0), M.n(kw.C)), EQ, M.n(kw.H), M.o(','), M.i('C'), EQ, M.n('1'), MIN, M.frac(M.r(M.u('Σ'), M.p(M.r(M.sup(M.i('t'), M.n('3')), MIN, M.i('t')))), M.r(M.sup(M.i('N'), M.n('3')), MIN, M.i('N')))),
    note: [isub('R', 'j'), ' is the sum of the ranks in group ', iv('j'), ' (all values ranked together, ties given their average rank), and ', iv('C'), ' corrects for ties, with ', iv('t'), ' the size of each group of tied values. ', iv('H'), ' is compared with ', im(sq(M.i('χ'))), ' on ', im(M.r(M.i('k'), MIN, M.n('1'))), ' degrees of freedom.'] });
  out.push({ title: 'Levene’s test (Brown–Forsythe, median-centred)', ast: M.r(M.sub(M.i('z'), M.r(M.i('i'), M.i('j'))), EQ, M.abs(M.r(x_ij, MIN, M.sub(M.u('Mdn'), M.i('j')))), M.o(','), M.i('F'), EQ, M.n(R.levene.F)), note: ['A one-way ANOVA on the absolute deviations ', im(M.sub(M.i('z'), M.r(M.i('i'), M.i('j')))), ' from each group’s median ', im(M.sub(M.u('Mdn'), M.i('j'))), '.'] });
  if (Number.isFinite(R.normality.residuals.W)) out.push({ title: 'Shapiro–Wilk W (residuals)', ast: M.r(M.i('W'), EQ, M.frac(sq(M.p(M.sum(M.r(M.i('i'), EQ, M.n('1')), M.i('n'), M.r(M.sub(M.i('a'), M.i('i')), M.sub(M.i('x'), M.p(M.i('i'))))))), M.sum(M.r(M.i('i'), EQ, M.n('1')), M.i('n'), sq(M.p(M.r(M.sub(M.i('x'), M.i('i')), MIN, xbar))))), EQ, M.n(R.normality.residuals.W)), note: [im(M.sub(M.i('x'), M.p(M.i('i')))), ' are the ordered residuals and ', isub('a', 'i'), ' Royston’s (1995) coefficients.'] });
  if (R.posthoc) out.push(...posthocFormulas(R.posthoc.method, { msName: ms('W'), dfName: dfm('W'), rows: R.posthoc.rows, k, alpha: R.alpha, ms: a.msw, df: a.dfw }));
  out.push({ title: 'Cohen’s d for a pair', ast: M.r(M.i('d'), EQ, M.frac(M.r(M.sub(xbar, M.i('b')), MIN, M.sub(xbar, M.i('a'))), M.sub(M.i('s'), M.i('p'))), M.o(','), M.sub(M.i('s'), M.i('p')), EQ, M.sqrt(M.frac(M.r(M.p(M.r(M.sub(M.i('n'), M.i('a')), MIN, M.n('1'))), M.subsup(M.i('s'), M.i('a'), M.n('2')), PLUS, M.p(M.r(M.sub(M.i('n'), M.i('b')), MIN, M.n('1'))), M.subsup(M.i('s'), M.i('b'), M.n('2'))), M.r(M.sub(M.i('n'), M.i('a')), PLUS, M.sub(M.i('n'), M.i('b')), MIN, M.n('2'))))) });
  return out;
}
function posthocFormulas(method, { msName, dfName, rows, k, alpha, ms: msv, df }) {
  const out = [], xa = M.sub(xbar, M.i('a')), xb = M.sub(xbar, M.i('b')), na = M.sub(M.i('n'), M.i('a')), nb = M.sub(M.i('n'), M.i('b'));
  const level = String(1 - alpha);
  if (method === 'tukey') {
    out.push({ title: 'Tukey HSD (Tukey–Kramer) for a pair', ast: M.r(M.i('q'), EQ, M.frac(M.abs(M.r(xb, MIN, xa)), M.sqrt(M.r(M.frac(msName, M.n('2')), M.p(M.r(M.frac(M.n('1'), na), PLUS, M.frac(M.n('1'), nb)))))), M.o(','), M.i('p'), EQ, M.i('P'), M.p(M.r(M.sub(M.i('Q'), M.r(M.n(String(k)), M.o(','), M.n(String(df)))), M.o('≥'), M.i('q')))),
      note: [iv('Q'), ` is the studentized range distribution for ${k} means. The confidence interval is `, im(M.r(M.p(M.r(xb, MIN, xa)), M.o('±'), M.sub(M.i('q'), M.u('crit')), CDOT, M.u('SE'))), ' with ', im(M.r(M.sub(M.i('q'), M.u('crit')), EQ, M.sub(M.i('q'), M.r(M.n(level), M.o(';'), M.n(String(k)), M.o(','), M.n(dfText(df)))), EQ, M.n(rows[0] ? (rows[0].high - rows[0].diff) / rows[0].se : NaN))), `. The error mean square is ${num(msv)} on ${dfText(df)} degrees of freedom.`] });
  } else if (method === 'games-howell') {
    out.push({ title: 'Games–Howell for a pair', ast: M.r(M.i('q'), EQ, M.frac(M.abs(M.r(xb, MIN, xa)), M.sqrt(M.r(M.frac(M.n('1'), M.n('2')), M.p(M.r(M.frac(M.subsup(M.i('s'), M.i('a'), M.n('2')), na), PLUS, M.frac(M.subsup(M.i('s'), M.i('b'), M.n('2')), nb)))))), M.o(','), M.i('ν'), EQ, M.frac(sq(M.p(M.r(M.frac(M.subsup(M.i('s'), M.i('a'), M.n('2')), na), PLUS, M.frac(M.subsup(M.i('s'), M.i('b'), M.n('2')), nb)))), M.r(M.frac(sq(M.p(M.frac(M.subsup(M.i('s'), M.i('a'), M.n('2')), na))), M.r(na, MIN, M.n('1'))), PLUS, M.frac(sq(M.p(M.frac(M.subsup(M.i('s'), M.i('b'), M.n('2')), nb))), M.r(nb, MIN, M.n('1')))))),
      note: `p comes from the studentized range distribution for ${k} means with ν degrees of freedom (Welch–Satterthwaite), so equal variances are not assumed.` });
  } else {
    out.push({ title: `${POSTHOC_NAMES[method]}-adjusted t test for a pair`, ast: M.r(M.i('t'), EQ, M.frac(M.r(xb, MIN, xa), M.sqrt(M.r(msName, M.p(M.r(M.frac(M.n('1'), na), PLUS, M.frac(M.n('1'), nb)))))), M.o(','), M.sub(M.i('p'), M.u('adj')), EQ, method === 'bonferroni' ? M.r(M.u('min'), M.p(M.r(M.n('1'), M.o(','), M.i('m'), CDOT, M.i('p')))) : M.r(M.sub(M.u('max'), M.r(M.i('j'), M.o('≤'), M.i('r'))), M.u('min'), M.p(M.r(M.n('1'), M.o(','), M.p(M.r(M.i('m'), MIN, M.i('j'), PLUS, M.n('1'))), M.sub(M.i('p'), M.p(M.i('j'))))))),
      note: [iv('m'), ` = ${rows.length} comparisons; `, iv('t'), ` has ${dfText(df)} degrees of freedom`, method === 'holm' ? ['; Holm’s step-down uses the ', iv('r'), '-th smallest p-value ', im(M.sub(M.i('p'), M.p(M.i('r'))))] : '', '.'] });
  }
  return out;
}
function twoWayFormulas(R) {
  const out = [], [A, B] = R.names, e = R.error, [tA, tB, tAB] = R.table, type3 = R.type !== 2;
  const yijk = M.sub(M.i('y'), M.r(M.i('i'), M.i('j'), M.i('k')));
  out.push({ title: 'Model', ast: M.r(yijk, EQ, M.i('μ'), PLUS, M.sub(M.i('α'), M.i('i')), PLUS, M.sub(M.i('β'), M.i('j')), PLUS, M.sub(M.p(M.r(M.i('α'), M.i('β'))), M.r(M.i('i'), M.i('j'))), PLUS, M.sub(M.i('ε'), M.r(M.i('i'), M.i('j'), M.i('k')))),
    note: [isub('α', 'i'), ` is the effect of level `, iv('i'), ` of ${A}, `, isub('β', 'j'), ` of level `, iv('j'), ` of ${B} and `, im(M.sub(M.p(M.r(M.i('α'), M.i('β'))), M.r(M.i('i'), M.i('j')))), ' their interaction. The effects sum to zero (sum-to-zero contrasts) and the model is fitted by least squares.'] });
  const rss = (s) => M.sub(M.u('RSS'), M.tx(s));
  const termAst = (t, reduced, label) => M.r(M.sub(M.u('SS'), M.tx(label)), EQ, rss(reduced), MIN, rss('full'), EQ, M.n(t.ss + e.ss), MIN, M.n(e.ss), EQ, M.n(t.ss));
  out.push({ title: `Type ${type3 ? 'III' : 'II'} sums of squares`, ast: termAst(tA, type3 ? `${B}, ${A}×${B}` : B, A), note: `RSS is the residual sum of squares of a model with the named terms. Type ${type3 ? 'III compares the full model with one that drops the term, keeping every other term' : 'II compares models with and without the term, among the terms that do not contain it'}.` });
  out.push({ title: '', ast: termAst(tB, type3 ? `${A}, ${A}×${B}` : A, B) });
  out.push({ title: '', ast: termAst(tAB, `${A}, ${B}`, `${A}×${B}`) });
  out.push({ title: 'Error', ast: M.r(M.sub(M.u('SS'), M.u('E')), EQ, M.sum(M.r(M.i('i'), M.o(','), M.i('j'), M.o(','), M.i('k')), M.r(), sq(M.p(M.r(yijk, MIN, M.sub(M.bar(M.i('y')), M.r(M.i('i'), M.i('j'))))))), EQ, M.n(e.ss), M.o(','), M.sub(M.u('df'), M.u('E')), EQ, M.i('N'), MIN, M.i('a'), M.i('b'), EQ, M.n(String(e.df))) });
  out.push({ title: 'Degrees of freedom', ast: M.r(M.sub(M.u('df'), M.tx(A)), EQ, M.i('a'), MIN, M.n('1'), EQ, M.n(String(tA.df)), M.o(','), M.sub(M.u('df'), M.tx(B)), EQ, M.i('b'), MIN, M.n('1'), EQ, M.n(String(tB.df)), M.o(','), M.sub(M.u('df'), M.tx(`${A}×${B}`)), EQ, M.p(M.r(M.i('a'), MIN, M.n('1'))), M.p(M.r(M.i('b'), MIN, M.n('1'))), EQ, M.n(String(tAB.df))) });
  for (const t of R.table) out.push({ title: t === tA ? 'F ratios' : '', ast: M.r(M.sub(M.i('F'), M.tx(t.label.replace(' × ', '×'))), EQ, M.frac(M.sub(M.u('MS'), M.tx(t.label.replace(' × ', '×'))), M.sub(M.u('MS'), M.u('E'))), EQ, M.frac(M.n(t.ms), M.n(e.ms)), EQ, M.n(t.F), M.o(','), M.i('p'), EQ, M.n(t.p)) });
  out.push({ title: 'Effect sizes', ast: M.r(M.subsup(M.i('η'), M.i('p'), M.n('2')), EQ, M.frac(M.sub(M.u('SS'), M.tx('effect')), M.r(M.sub(M.u('SS'), M.tx('effect')), PLUS, M.sub(M.u('SS'), M.u('E')))), M.o(','), M.subsup(M.i('ω'), M.i('p'), M.n('2')), EQ, M.frac(M.r(M.u('df'), M.p(M.r(M.sub(M.u('MS'), M.tx('effect')), MIN, M.sub(M.u('MS'), M.u('E'))))), M.r(M.u('df'), CDOT, M.sub(M.u('MS'), M.tx('effect')), PLUS, M.p(M.r(M.i('N'), MIN, M.u('df'))), M.sub(M.u('MS'), M.u('E'))))),
    note: `For ${A}: ηp² = ${num(tA.ss)} / (${num(tA.ss)} + ${num(e.ss)}) = ${num(tA.partialEta2)}.` });
  if (R.posthoc) out.push(...posthocFormulas(R.posthoc.method, { msName: M.sub(M.u('MS'), M.u('E')), dfName: M.sub(M.u('df'), M.u('E')), rows: R.posthoc.A, k: R.levelsA.length, alpha: R.alpha, ms: e.ms, df: e.df }));
  return out;
}
function repeatedFormulas(R) {
  const out = [], a = R.anova, n = R.n, k = R.k, sph = R.sphericity;
  const xbar_c = M.sub(M.bar(M.i('x')), M.r(M.o('·'), M.i('j'))), xbar_s = M.sub(M.bar(M.i('x')), M.r(M.i('i'), M.o('·')));
  out.push({ title: 'Sums of squares', ast: M.r(ss('cond'), EQ, M.i('n'), M.sum(M.r(M.i('j'), EQ, M.n('1')), M.i('k'), sq(M.p(M.r(xbar_c, MIN, xbar)))), EQ, M.n(a.ssCond), M.o(','), ss('subj'), EQ, M.i('k'), M.sum(M.r(M.i('i'), EQ, M.n('1')), M.i('n'), sq(M.p(M.r(xbar_s, MIN, xbar)))), EQ, M.n(a.ssSubj)) });
  out.push({ title: '', ast: M.r(ss('T'), EQ, M.sum(M.i('i'), M.r(), M.sum(M.i('j'), M.r(), sq(M.p(M.r(x_ij, MIN, xbar))))), EQ, M.n(a.ssTotal), M.o(','), ss('err'), EQ, ss('T'), MIN, ss('cond'), MIN, ss('subj'), EQ, M.n(a.ssErr)) });
  out.push({ title: 'Degrees of freedom', ast: M.r(dfm('cond'), EQ, M.i('k'), MIN, M.n('1'), EQ, M.n(String(a.dfCond)), M.o(','), dfm('err'), EQ, M.p(M.r(M.i('k'), MIN, M.n('1'))), M.p(M.r(M.i('n'), MIN, M.n('1'))), EQ, M.n(String(a.dfErr))) });
  out.push({ title: 'F ratio', ast: M.r(M.i('F'), EQ, M.frac(ms('cond'), ms('err')), EQ, M.frac(M.frac(M.n(a.ssCond), M.n(String(a.dfCond))), M.frac(M.n(a.ssErr), M.n(String(a.dfErr)))), EQ, M.frac(M.n(a.msCond), M.n(a.msErr)), EQ, M.n(a.F)) });
  if (sph.applies) {
    const V = M.i('V'), d = M.p(M.r(M.i('k'), MIN, M.n('1')));
    out.push({ title: 'Greenhouse–Geisser epsilon', ast: M.r(M.sub(M.i('ε'), M.u('GG')), EQ, M.frac(sq(M.p(M.r(M.u('tr'), V))), M.r(d, M.u('tr'), M.p(sq(V)))), EQ, M.n(sph.gg)), note: [im(M.r(V, EQ, M.sup(M.i('C'), M.u('T')), M.i('S'), M.i('C'))), ', where ', iv('S'), ` is the ${k} × ${k} covariance matrix of the conditions and `, iv('C'), ' has ', im(M.r(M.i('k'), MIN, M.n('1'))), ' orthonormal contrasts as its columns. The lower bound is ', im(M.r(M.frac(M.n('1'), d), EQ, M.n(sph.lowerBound))), '.'] });
    out.push({ title: 'Huynh–Feldt epsilon', ast: M.r(M.sub(M.i('ε'), M.u('HF')), EQ, M.frac(M.r(M.i('n'), d, M.sub(M.i('ε'), M.u('GG')), MIN, M.n('2')), M.r(d, M.p(M.r(M.i('n'), MIN, M.n('1'), MIN, d, M.sub(M.i('ε'), M.u('GG')))))), EQ, M.n(sph.hf)), note: 'Capped at 1. Corrected degrees of freedom are ε(k − 1) and ε(k − 1)(n − 1).' });
    if (Number.isFinite(sph.chi2)) {
      const trV = M.r(M.u('tr'), V), corr = M.frac(M.r(M.n('2'), sq(M.i('d')), PLUS, M.i('d'), PLUS, M.n('2')), M.r(M.n('6'), M.i('d')));
      const W = M.r(M.i('W'), EQ, M.frac(M.r(M.u('det'), V), M.sup(M.p(M.frac(trV, d)), d)), EQ, M.n(sph.W));
      const chi = M.r(sq(M.i('χ')), EQ, MIN, M.p(M.r(M.i('n'), MIN, M.n('1'), MIN, corr)), M.u('ln'), M.i('W'), EQ, M.n(sph.chi2));
      out.push({ title: 'Mauchly’s test of sphericity', ast: M.r(W, M.o(','), chi), note: `d = k − 1 = ${k - 1}; χ² has d(d + 1)/2 − 1 = ${sph.df} degrees of freedom.` });
    }
  }
  const f = R.friedman, Rj = M.sub(M.i('R'), M.i('j'));
  out.push({ title: 'Friedman test', ast: M.r(M.subsup(M.i('χ'), M.i('F'), M.n('2')), EQ, M.frac(M.r(M.frac(M.n('12'), M.r(M.i('n'), M.i('k'), M.p(M.r(M.i('k'), PLUS, M.n('1'))))), M.sum(M.r(M.i('j'), EQ, M.n('1')), M.i('k'), sq(Rj)), MIN, M.n('3'), M.i('n'), M.p(M.r(M.i('k'), PLUS, M.n('1')))), M.i('C')), EQ, M.frac(M.n(f.chi0), M.n(f.C)), EQ, M.n(f.chi2)), note: ['Each subject’s values are ranked across the conditions; ', isub('R', 'j'), ' is the rank sum of condition ', iv('j'), ' and ', iv('C'), ' corrects for ties. Kendall’s ', im(M.r(M.i('W'), EQ, M.frac(M.subsup(M.i('χ'), M.i('F'), M.n('2')), M.r(M.i('n'), M.p(M.r(M.i('k'), MIN, M.n('1'))))), EQ, M.n(f.kendallW))), '.'] });
  out.push({ title: 'Effect sizes', ast: M.r(M.subsup(M.i('η'), M.i('p'), M.n('2')), EQ, M.frac(ss('cond'), M.r(ss('cond'), PLUS, ss('err'))), EQ, M.n(R.effect.partialEta2), M.o(','), M.subsup(M.i('η'), M.i('G'), M.n('2')), EQ, M.frac(ss('cond'), M.r(ss('cond'), PLUS, ss('subj'), PLUS, ss('err'))), EQ, M.n(R.effect.generalizedEta2)), note: 'Generalized η² (Olejnik & Algina, 2003; Bakeman, 2005) is comparable across between- and within-subject designs.' });
  if (R.posthoc) {
    const dbar = M.bar(M.i('d'));
    out.push({ title: `Paired t test for a pair (${POSTHOC_NAMES[R.posthoc.method]}-adjusted)`, ast: M.r(M.i('t'), EQ, M.frac(dbar, M.r(M.sub(M.i('s'), M.i('d')), M.o('/'), M.sqrt(M.i('n')))), M.o(','), M.sub(M.i('d'), M.i('z')), EQ, M.frac(dbar, M.sub(M.i('s'), M.i('d')))), note: [im(dbar), ' and ', isub('s', 'd'), ' are the mean and SD of the subjects’ differences between the two conditions; ', iv('t'), ` has n − 1 = ${n - 1} degrees of freedom; `, iv('m'), ` = ${R.posthoc.rows.length} comparisons.`] });
  }
  return out;
}

// ── The report ───────────────────────────────────────────────────────────────────────────
const DESIGN_NAMES = { 'one-way': 'One-way ANOVA', 'two-way': 'Two-way ANOVA', repeated: 'Repeated-measures ANOVA' };
function buildReport(model, S) {
  const R = model.result, meta = model.meta || {}, ds = model.dataset || {}, al = R.alpha;
  const L = { dv: 'value', factor: 'group', within: 'condition', ...(model.labels || {}) };
  const sec = { summary: true, dataset: true, descriptives: true, anova: true, alternatives: true, assumptions: true, posthoc: true, charts: true, formulas: true, method: true, references: true, appendix: false, ...(model.sections || {}) };
  const level = `${Math.round((1 - al) * 100)}%`, date = new Date(meta.date || Date.now());
  const dateText = Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
  const appText = `${meta.appName || 'ANOVA'} ${meta.appVersion || ''}`.trim();
  const designName = DESIGN_NAMES[R.design];
  const subject = R.design === 'one-way' ? `${L.dv} by ${L.factor}` : R.design === 'two-way' ? `${L.dv} by ${R.names[0]} and ${R.names[1]}` : `${L.dv} across ${L.within}`;
  const title = (meta.title || '').trim() || `${designName} of ${subject}`;
  const sum = R.design === 'one-way' ? oneWaySummary(R, L) : R.design === 'two-way' ? twoWaySummary(R, L) : repeatedSummary(R, L);
  const cite = citation(meta, ds);
  const blocks = [];
  const refs = new Set(['fisher', 'cohen']);
  const ciCell = (lo, hi) => (Number.isFinite(lo) ? `[${fixed(lo, 2)}, ${fixed(hi, 2)}]` : '—');

  blocks.push({ k: 'header', title, subtitle: (meta.title || '').trim() ? `${designName} of ${subject}` : '', byline: [
    [meta.author, meta.author && meta.institution ? ' · ' : '', meta.institution].filter(Boolean),
    [dateText, dateText ? ' · ' : '', `${designName}, α = ${nz(al, 2)}`],
  ].filter((l) => l.length) });

  // Summary
  if (sec.summary) {
    blocks.push({ k: 'summary', title: 'Summary', blocks: [
      { k: 'apa', lines: sum.apa },
      { k: 'p', parts: [{ apa: sum.plain.join(' ') }] },
      { k: 'advice', items: sum.advice.map((t, i) => (i ? [{ apa: t }] : [{ b: 'Assumptions. ' }, { apa: t }])) },
    ] });
  }

  // Data and citation
  if (sec.dataset) {
    blocks.push({ k: 'h2', id: 'data', text: 'Data and citation' });
    const rows = [];
    rows.push(['Data', [ds.fileName || 'Pasted data']]);
    if (ds.path) rows.push(['Location', [{ code: ds.path }]]);
    if (ds.sheet) rows.push(['Sheet', [ds.sheet]]);
    if (ds.format || ds.bytes) rows.push(['Format', [[ds.format, bytesText(ds.bytes)].filter(Boolean).join(', ')]]);
    if (ds.layout) rows.push(['Layout', [ds.layout === 'wide' ? (R.design === 'repeated' ? 'Wide: one row per subject, one column per condition' : 'Wide: one column per group') : (R.design === 'repeated' ? 'Long: one row per measurement (subject, condition, value)' : 'Long: one row per observation')]]);
    for (const [role, name] of ds.variables || []) rows.push([role, [String(name)]]);
    if (Number.isFinite(ds.rowsRead)) rows.push(['Rows', [`${ds.rowsRead} read, ${ds.rowsUsed} analysed${ds.excluded ? `, ${ds.excluded} left out (${ds.excludedNote || 'missing or non-numeric values'})` : ''}`]]);
    rows.push(['File SHA-256', ds.fileSha256 ? [{ hash: ds.fileSha256 }, ds.fileHashNote ? ` (${ds.fileHashNote})` : ''] : ['—']]);
    rows.push(['Data SHA-256', [{ hash: ds.dataSha256 || '—' }]]);
    blocks.push({ k: 'kv', rows });
    blocks.push({ k: 'p', cls: 'note', parts: [
      'The ', { b: 'file' }, ' hash identifies the file exactly as it was opened. The ', { b: 'data' }, ' hash identifies the analysed values whatever the file format: it is the SHA-256 of a UTF-8 CSV with the header ',
      { code: (ds.header || []).join(',') }, ', one row per analysed observation in file order, numbers in their shortest exact form (as JavaScript prints them), fields quoted only when they contain a comma, quote or line break, and every line ending in a line feed. Save it from the app with ',
      { b: 'Save › Analysed data (CSV)' }, ' and check it with ', { code: 'shasum -a 256 file.csv' }, ' (macOS, Linux) or ', { code: 'certutil -hashfile file.csv SHA256' }, ' (Windows).',
    ] });
    blocks.push({ k: 'h3', text: 'Cite the data' });
    blocks.push({ k: 'quote', parts: [cite.apa] });
    blocks.push({ k: 'pre', text: cite.bibtex });
    blocks.push({ k: 'h3', text: 'Cite the analysis' });
    blocks.push({ k: 'quote', parts: [`${meta.appName || 'ANOVA'} (Version ${meta.appVersion || '1.0'}) [Computer software]. (${date.getFullYear() || ''}).${meta.platform ? ` ${meta.platform}.` : ''}`] });
  }

  // Descriptive statistics
  if (sec.descriptives) {
    blocks.push({ k: 'h2', id: 'descriptives', text: 'Descriptive statistics' });
    const descRow = (g, label = g.name) => [String(label), String(g.n), fixed(g.mean, 3), fixed(g.sd, 3), fixed(g.se, 3), ciCell(g.ciLow, g.ciHigh), fixed(g.median, 3), fixed(g.min, 3), fixed(g.max, 3)];
    const head = ['', 'n', 'M', 'SD', 'SE', `${level} CI`, 'Mdn', 'Min', 'Max'].map((h, i) => (i === 0 ? h : { i: h }));
    if (R.design === 'one-way') {
      const all = R.groups.flatMap((g) => g.values), tot = S.describe(all, al);
      blocks.push({ k: 'table', caption: `${L.dv} by ${L.factor}`, head: [L.factor, ...head.slice(1)], rows: [...R.groups.map((g) => descRow(g)), { cls: 'total', cells: descRow(tot, 'All') }], note: `CI is the ${level} confidence interval for the mean (t distribution).` });
    } else if (R.design === 'two-way') {
      blocks.push({ k: 'table', caption: `${L.dv} by ${R.names[0]} and ${R.names[1]} (cells)`, head: [R.names[0], R.names[1], { i: 'n' }, { i: 'M' }, { i: 'SD' }, { i: 'SE' }, `${level} CI`], rows: R.cells.map((c) => [String(c.a), String(c.b), String(c.n), fixed(c.mean, 3), fixed(c.sd, 3), fixed(c.se, 3), ciCell(c.ciLow, c.ciHigh)]) });
      for (const [nm, marg] of [[R.names[0], R.marginalA], [R.names[1], R.marginalB]]) {
        blocks.push({ k: 'table', caption: `${L.dv} by ${nm} (marginal)`, head: [nm, { i: 'n' }, { i: 'M' }, { i: 'SD' }, { i: 'SE' }, `${level} CI`], rows: marg.map((g) => [String(g.name), String(g.n), fixed(g.mean, 3), fixed(g.sd, 3), fixed(g.se, 3), ciCell(g.ciLow, g.ciHigh)]), note: R.balanced ? '' : 'Observed marginal means: with unequal cell sizes they weight each cell by its size.' });
      }
    } else {
      blocks.push({ k: 'table', caption: `${L.dv} by ${L.within} (n = ${R.n} subjects)`, head: [L.within, ...head.slice(1)], rows: R.conditions.map((g) => descRow(g)), note: `CI is the ${level} confidence interval for each condition’s mean. Subjects with a missing condition are left out.` });
    }
  }

  // ANOVA table
  if (sec.anova) {
    blocks.push({ k: 'h2', id: 'anova', text: 'Analysis of variance' });
    if (R.design === 'one-way') {
      const a = R.anova;
      blocks.push({ k: 'table', caption: `One-way ANOVA of ${L.dv}`, head: ['Source', { i: 'SS' }, { i: 'df' }, { i: 'MS' }, { i: 'F' }, { i: 'p' }, 'η²', 'ω²'], rows: [
        [`${L.factor} (between groups)`, fixed(a.ssb, 3), String(a.dfb), fixed(a.msb, 3), fixed(a.F, 3), pText(a.p, al), nz(R.effect.eta2, 3), nz(R.effect.omega2, 3)],
        ['Error (within groups)', fixed(a.ssw, 3), String(a.dfw), fixed(a.msw, 3), '', '', '', ''],
        { cls: 'total', cells: ['Total', fixed(a.sst, 3), String(a.N - 1), '', '', '', '', ''] },
      ], note: `Cohen’s f = ${fixed(R.effect.cohenF, 3)}. η² of .01, .06 and .14 are small, medium and large effects (Cohen, 1988).` });
    } else if (R.design === 'two-way') {
      blocks.push({ k: 'table', caption: `Two-way ANOVA of ${L.dv} (Type ${R.type === 2 ? 'II' : 'III'} sums of squares)`, head: ['Source', { i: 'SS' }, { i: 'df' }, { i: 'MS' }, { i: 'F' }, { i: 'p' }, 'ηp²', 'η²', 'ωp²'], rows: [
        ...R.table.map((t) => [t.label, fixed(t.ss, 3), String(t.df), fixed(t.ms, 3), fixed(t.F, 3), pText(t.p, al), nz(t.partialEta2, 3), nz(t.eta2, 3), nz(t.partialOmega2, 3)]),
        ['Error', fixed(R.error.ss, 3), String(R.error.df), fixed(R.error.ms, 3), '', '', '', '', ''],
        { cls: 'total', cells: ['Total', fixed(R.total.ss, 3), String(R.total.df), '', '', '', '', '', ''] },
      ], note: `${R.balanced ? 'Balanced design (equal cell sizes): Type I, II and III sums of squares agree.' : 'Unbalanced design: the effects’ sums of squares need not add up to the total.'} ηp² is partial eta squared, ωp² partial omega squared.` });
    } else {
      const a = R.anova;
      blocks.push({ k: 'table', caption: `Repeated-measures ANOVA of ${L.dv}`, head: ['Source', { i: 'SS' }, { i: 'df' }, { i: 'MS' }, { i: 'F' }, { i: 'p' }, 'ηp²', 'ηG²'], rows: [
        [L.within, fixed(a.ssCond, 3), String(a.dfCond), fixed(a.msCond, 3), fixed(a.F, 3), pText(a.p, al), nz(R.effect.partialEta2, 3), nz(R.effect.generalizedEta2, 3)],
        ['Subjects', fixed(a.ssSubj, 3), String(a.dfSubj), fixed(a.ssSubj / a.dfSubj, 3), '', '', '', ''],
        ['Error', fixed(a.ssErr, 3), String(a.dfErr), fixed(a.msErr, 3), '', '', '', ''],
        { cls: 'total', cells: ['Total', fixed(a.ssTotal, 3), String(R.n * R.k - 1), '', '', '', '', ''] },
      ], note: 'p in this table assumes sphericity; the corrected tests follow.' });
      if (R.sphericity.applies) {
        const rowsC = [['none', { eps: 1, df1: a.dfCond, df2: a.dfErr, p: a.p }], ['gg', R.gg], ['hf', R.hf]];
        blocks.push({ k: 'table', caption: 'Sphericity corrections', head: ['Correction', 'ε', { i: 'df' }, { i: 'df' }, { i: 'F' }, { i: 'p' }], rows: rowsC.map(([key, c]) => ({ cls: R.correction === key ? 'used' : '', cells: [`${key === 'none' ? 'Sphericity assumed' : CORRECTION_NAMES[key]}${R.correction === key ? ' (used)' : ''}`, nz(c.eps, 3), dfText(c.df1), dfText(c.df2), fixed(a.F, 3), pText(c.p, al)] })), note: 'The corrections multiply both degrees of freedom by ε; F is unchanged.' });
      }
    }
  }

  // Alternatives
  if (sec.alternatives && R.design !== 'two-way') {
    blocks.push({ k: 'h2', id: 'alternatives', text: R.design === 'one-way' ? 'Robust and nonparametric tests' : 'Nonparametric test' });
    if (R.design === 'one-way') {
      refs.add('welch').add('kruskal');
      const w = R.welch, kw = R.kruskal, a = R.anova;
      blocks.push({ k: 'table', caption: 'Tests of equal group centres', head: ['Test', 'Statistic', { i: 'df' }, { i: 'p' }, 'Effect size'], rows: [
        ['Classic ANOVA', `F = ${fixed(a.F, 3)}`, `${a.dfb}, ${a.dfw}`, pText(a.p, al), `η² = ${nz(R.effect.eta2, 3)}`],
        ['Welch’s ANOVA (unequal variances)', Number.isFinite(w.F) ? `F = ${fixed(w.F, 3)}` : '—', Number.isFinite(w.F) ? `${dfText(w.df1)}, ${dfText(w.df2)}` : '', pText(w.p, al), ''],
        ['Kruskal–Wallis (ranks)', `H = ${fixed(kw.H, 3)}`, String(kw.df), pText(kw.p, al), `η²H = ${nz(Math.max(0, kw.etaH), 3)}`],
      ], note: `${w.note ? `Welch’s test ${w.note}. ` : ''}Welch’s test doesn’t assume equal variances; Kruskal–Wallis compares mean ranks and doesn’t assume normality. η²H = (H − k + 1)/(N − k).` });
      blocks.push({ k: 'table', caption: 'Mean ranks (Kruskal–Wallis)', head: [L.factor, { i: 'n' }, 'Rank sum', 'Mean rank'], rows: R.groups.map((g, j) => [g.name, String(g.n), fixed(kw.rankSums[j], 1), fixed(kw.meanRanks[j], 2)]) });
    } else {
      refs.add('friedman');
      const f = R.friedman;
      blocks.push({ k: 'table', caption: 'Friedman test', head: [L.within, 'Rank sum', 'Mean rank'], rows: R.names.map((nm, j) => [nm, fixed(f.rankSums[j], 1), fixed(f.meanRanks[j], 2)]), note: `χ²(${f.df}) = ${fixed(f.chi2, 3)}, ${pEq(f.p, al)}, Kendall’s W = ${nz(f.kendallW, 3)} (${wSize(f.kendallW)} agreement between subjects).` });
    }
  }

  // Assumptions
  if (sec.assumptions) {
    blocks.push({ k: 'h2', id: 'assumptions', text: 'Assumptions' });
    refs.add('shapiro').add('royston');
    const verdict = (p, okText = 'Met', noText = 'Not met') => (Number.isFinite(p) ? { verdict: p < al ? noText : okText, ok: !(p < al) } : { verdict: '—', ok: null });
    const sw = R.normality.residuals, rows = [];
    rows.push(['Normality of residuals', 'Shapiro–Wilk', Number.isFinite(sw.W) ? `W = ${fixed(sw.W, 3)}` : (sw.note || '—'), pText(sw.p, al), verdict(sw.p)]);
    if (R.design === 'one-way') {
      refs.add('levene').add('brown');
      rows.push(['Equal variances', 'Levene (median, Brown–Forsythe)', `F(${R.levene.df1}, ${R.levene.df2}) = ${fixed(R.levene.F, 3)}`, pText(R.levene.p, al), verdict(R.levene.p)]);
      rows.push(['Equal variances', 'Levene (mean)', `F(${R.leveneMean.df1}, ${R.leveneMean.df2}) = ${fixed(R.leveneMean.F, 3)}`, pText(R.leveneMean.p, al), verdict(R.leveneMean.p)]);
    } else if (R.design === 'two-way') {
      refs.add('levene').add('brown');
      rows.push(['Equal variances (cells)', 'Levene (median, Brown–Forsythe)', `F(${R.levene.df1}, ${R.levene.df2}) = ${fixed(R.levene.F, 3)}`, pText(R.levene.p, al), verdict(R.levene.p)]);
      rows.push(['Balanced design', 'Cell sizes', R.balanced ? `all n = ${R.cells[0].n}` : `n from ${Math.min(...R.cells.map((c) => c.n))} to ${Math.max(...R.cells.map((c) => c.n))}`, '', { verdict: R.balanced ? 'Yes' : 'No', ok: R.balanced ? true : null }]);
    } else {
      const sph = R.sphericity;
      if (sph.applies) {
        refs.add('mauchly').add('greenhouse').add('huynh').add('girden');
        rows.push(['Sphericity', 'Mauchly', Number.isFinite(sph.chi2) ? `W = ${fixed(sph.W, 3)}, χ²(${sph.df}) = ${fixed(sph.chi2, 3)}` : 'needs more subjects than conditions', pText(sph.p, al), verdict(sph.p)]);
        rows.push(['Sphericity', 'ε (Greenhouse–Geisser, Huynh–Feldt, lower bound)', `${nz(sph.gg, 3)}, ${nz(sph.hf, 3)}, ${nz(sph.lowerBound, 3)}`, '', { verdict: sph.gg > 0.95 ? 'Close to 1' : sph.gg < 0.75 ? 'Below .75' : '.75 or above', ok: null }]);
      } else rows.push(['Sphericity', '—', 'holds with two conditions', '', { verdict: 'Met', ok: true }]);
    }
    blocks.push({ k: 'table', caption: 'Checks of the ANOVA assumptions', head: ['Assumption', 'Test', 'Statistic', { i: 'p' }, 'Verdict'], rows, note: `A check is “not met” when its p is below α = ${nz(al, 2)}. With large samples these tests flag small departures that don’t matter, and with small samples they miss large ones: read them with the Q–Q plot.` });
    if (R.design === 'one-way') {
      blocks.push({ k: 'table', caption: 'Normality and outliers by group', head: [L.factor, { i: 'n' }, { i: 'W' }, { i: 'p' }, 'Outliers (1.5 × IQR)'], rows: R.normality.byGroup.map((g, j) => [g.name, String(g.n), Number.isFinite(g.W) ? fixed(g.W, 3) : '—', pText(g.p, al), R.groups[j].outliers.length ? R.groups[j].outliers.slice(0, 12).map((v) => num(v)).join(', ') + (R.groups[j].outliers.length > 12 ? ` … (${R.groups[j].outliers.length})` : '') : 'none']) });
    }
    blocks.push({ k: 'advice', items: sum.advice.map((t) => [{ apa: t }]) });
  }

  // Post hoc
  const phTable = (rows, caption, method, extraNote) => {
    const statName = method === 'tukey' || method === 'games-howell' ? 'q' : 't';
    return { k: 'table', caption, head: ['Comparison', 'Difference', { i: 'SE' }, { i: statName }, { i: 'df' }, { i: 'p' }, `${level} CI`, { i: 'd' }], rows: rows.map((r) => [`${r.b} − ${r.a}`, fixed(r.diff, 3), fixed(r.se, 3), fixed(r.stat, 3), dfText(r.df), pText(r.p, al), ciCell(r.low, r.high), fixed(r.d, 2)]),
      note: [`${POSTHOC_NAMES[method]}${method === 'holm' ? ' adjusts the p-values but has no matching confidence interval' : ''}. Difference is the second group’s mean minus the first’s; p is adjusted for ${plural(rows.length, 'comparison')}.`, extraNote ? [' ', extraNote] : ''] };
  };
  if (sec.posthoc && R.posthoc) {
    blocks.push({ k: 'h2', id: 'posthoc', text: 'Post hoc comparisons' });
    const m = R.posthoc.method;
    refs.add(m === 'tukey' ? 'tukey' : m === 'games-howell' ? 'games' : m === 'holm' ? 'holm' : 'dunn');
    if (m === 'tukey') refs.add('kramer').add('copenhaver');
    if (m === 'games-howell') refs.add('copenhaver');
    if (R.design === 'one-way') blocks.push(phTable(R.posthoc.rows, `Pairwise comparisons of ${L.dv} by ${L.factor}`, m, 'd is Cohen’s d with the pooled SD of the pair.'));
    else if (R.design === 'two-way') {
      const note = `Comparisons of marginal means with the model’s error term (MS = ${num(R.error.ms)}, df = ${R.error.df}). d uses the pooled SD of the pair.`;
      if (R.levelsA.length > 1) blocks.push(phTable(R.posthoc.A, `Pairwise comparisons between levels of ${R.names[0]}`, R.posthoc.method, note));
      if (R.levelsB.length > 1) blocks.push(phTable(R.posthoc.B, `Pairwise comparisons between levels of ${R.names[1]}`, R.posthoc.method, note));
    } else blocks.push(phTable(R.posthoc.rows, `Paired comparisons of ${L.dv} by ${L.within}`, m, ['Paired t tests; ', iv('d'), ' is Cohen’s ', isub('d', 'z'), ' (the mean difference over the SD of the differences).']));
  }

  // Figures
  if (sec.charts) {
    blocks.push({ k: 'h2', id: 'figures', text: 'Figures' });
    if (R.design === 'one-way') {
      const c = meansChart(R.groups, { dv: L.dv, factor: L.factor, alpha: al });
      blocks.push({ k: 'figure', caption: `Mean ${L.dv} by ${L.factor} with ${level} confidence intervals`, svg: c.svg, note: `Large dots are group means and bars their ${level} confidence intervals; small dots are the individual values${c.capped ? ' (a sample of 400 per group)' : ''}.` });
    } else if (R.design === 'two-way') {
      const c = interactionChart(R, L.dv);
      blocks.push({ k: 'figure', caption: `Interaction plot: mean ${L.dv} by ${c.xName} and ${c.seriesName}`, svg: c.svg, note: `Bars are ${level} confidence intervals of the cell means. Parallel lines mean no interaction.${c.capped ? ` Only the first 8 levels of ${c.seriesName} are drawn.` : ''}` });
    } else {
      const c = meansChart(R.conditions, { dv: L.dv, factor: L.within, alpha: al, subjects: R.subjects });
      blocks.push({ k: 'figure', caption: `Mean ${L.dv} by ${L.within} with ${level} confidence intervals`, svg: c.svg, note: `Gray lines are individual subjects${c.capped ? ' (a sample of 150)' : ''}; the dots and bars are the condition means and their ${level} confidence intervals (between-subject intervals, wider than the within-subject comparison).` });
    }
    if (R.residuals.length >= 3) {
      const q = qqChart(R.residuals, S, L.dv);
      blocks.push({ k: 'figure', caption: 'Normal Q–Q plot of the residuals', svg: q.svg, note: `Residuals close to the dashed line are consistent with normality; a bow means skew, and S-shapes mean heavy or light tails.${q.capped ? ' 1,500 evenly spaced residuals are drawn.' : ''}` });
    }
  }

  // Formulas
  if (sec.formulas) {
    blocks.push({ k: 'h2', id: 'formulas', text: 'Formulas used, with these data' });
    blocks.push({ k: 'p', cls: 'note', parts: ['Notation: ', iv('k'), ' groups (or conditions), ', isub('n', 'j'), ' values in group ', iv('j'), ', ', iv('N'), ' in all, and ', im(M.sub(M.i('x'), M.r(M.i('i'), M.i('j')))), ' the ', iv('i'), '-th value of group ', iv('j'), '. Numbers are rounded for display; every result was computed from the unrounded values. Each formula’s LaTeX source is under it.'] });
    const fs = R.design === 'one-way' ? oneWayFormulas(R) : R.design === 'two-way' ? twoWayFormulas(R) : repeatedFormulas(R);
    for (const f of fs) blocks.push({ k: 'formula', title: f.title, ast: f.ast, note: f.note ? (Array.isArray(f.note) ? f.note : [f.note]) : null });
    if (R.design === 'repeated') refs.add('olejnik').add('bakeman');
  }

  // Method
  if (sec.method) {
    blocks.push({ k: 'h2', id: 'method', text: 'Method and settings' });
    const rows = [['Analysis', [`${designName} (Fisher, 1925)`]], ['Significance level', [`α = ${nz(al, 2)}`]]];
    if (R.design === 'two-way') rows.push(['Sums of squares', [`Type ${R.type === 2 ? 'II' : 'III'} (sum-to-zero contrasts)`]]);
    if (R.design === 'repeated') rows.push(['Sphericity correction', [model.options?.correction === 'auto' || !model.options ? `automatic: ${CORRECTION_NAMES[R.correction]}` : CORRECTION_NAMES[R.correction]]]);
    rows.push(['Post hoc', [R.posthoc ? POSTHOC_NAMES[R.posthoc.method] + (model.options?.posthoc === 'games-howell' && R.design === 'two-way' ? ' (Games–Howell is for one-way designs)' : '') : 'none']]);
    rows.push(['Missing values', [R.design === 'repeated' ? 'Subjects without a numeric value in every condition were left out (listwise).' : 'Rows without a numeric dependent value or a factor level were left out (listwise).']]);
    rows.push(['Software', [`${appText}${meta.platform ? `, ${meta.platform}` : ''}. Runs in the browser; the data never leave the computer.`]]);
    rows.push(['Computation', ['p-values from the F, t and χ² distributions (regularized incomplete beta and gamma functions) and the studentized range distribution (Copenhaver & Holland, 1988, as R computes it). Results for the bundled sample data match R’s aov, oneway.test, kruskal.test, TukeyHSD, pairwise.t.test, shapiro.test and friedman.test.']]);
    if (meta.notes) rows.push(['Notes', [meta.notes]]);
    blocks.push({ k: 'kv', rows });
    refs.add('copenhaver');
  }

  // References
  if (sec.references) {
    blocks.push({ k: 'h2', id: 'references', text: 'References' });
    const items = [...refs].map((k) => REFS[k]).filter(Boolean).sort((a, b) => refKey(a).localeCompare(refKey(b)));
    blocks.push({ k: 'refs', items });
  }

  // Appendix: the analysed data
  if (sec.appendix && ds.header && ds.rows) {
    blocks.push({ k: 'h2', id: 'appendix', text: 'Appendix: the analysed data' });
    const shown = ds.rows.slice(0, 2000);
    blocks.push({ k: 'table', cls: 'data', caption: `Analysed data (${plural(ds.rows.length, 'row')})`, head: ds.header.map(String), rows: shown.map((r) => r.map((v) => (typeof v === 'number' ? String(v) : String(v ?? '')))), note: ds.rows.length > shown.length ? `The first ${shown.length} rows; Save data in the app writes all of them.` : 'This is the table whose SHA-256 is the data hash.' });
  }

  blocks.push({ k: 'footer', parts: [`Generated by ${appText}${dateText ? ` on ${dateText}` : ''}. Data SHA-256 `, { hash: ds.dataSha256 || '—' }, '.'] });

  const { html } = renderHtml(blocks, { title, embedded: !!model.embedded });
  return { html, markdown: renderMarkdown(blocks), apa: sum.apa.join(' '), citation: cite.apa, bibtex: cite.bibtex, title, plain: sum.plain.join(' ') };
}

Object.assign(exports, { buildReport, toLatex, toMathML, M, esc, mdEsc, pText, fixed, nz, citation, niceTicks, SLOTS });
