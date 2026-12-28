// Dev Utils' Diff: the comparison itself, without UI (loaded by main.js through execString; unit-tested in
// testing/unit/dev-utils-diff.test.ts).
//   compare(a, b, options) → { linesA, linesB, ops, rows, stats, approx, eol }
//     ops: ['same' | 'del' | 'add', indexInA, indexInB] (-1 where a side has no line), in order.
//     rows: what a side-by-side view shows: { kind: 'same' | 'change' | 'del' | 'add', a, b, partsA?, partsB? }
//       (a / b are line indexes or -1; a 'change' row pairs a removed line with an added one, and its
//       parts are [text, changed] runs: the words that differ).
//   unifiedRows(rows) → the same rows for a unified view: a change's removed lines, then its added ones.
//   patch(result, nameA, nameB, context = 3) → a unified diff (what `diff -u` / `git diff` print).
// Lines are compared by Myers' algorithm (the shortest edit script, as git and GNU diff use), after the
// common start and end are taken off. Past MAX_EDITS differing lines the middle is shown as replaced
// (approx: true) instead of aligned, so a huge unrelated pair can't take the window's memory.

const MAX_EDITS = 2500;        // line edits Myers may need before giving up (memory grows as its square)
const MAX_TOKENS = 800;        // words per line compared inside a changed line
const MAX_TOKEN_EDITS = 300;

/** Lines of a text, and whether it ends with a line break. "\r\n", "\n" and "\r" all end a line. */
function splitLines(text) {
  const s = String(text == null ? '' : text);
  if (!s) return { lines: [], eol: true };
  const lines = s.split(/\r\n|\n|\r/);
  const eol = lines[lines.length - 1] === '';
  if (eol) lines.pop();
  return { lines, eol };
}

/** What a line is compared by. */
function keyOf(line, opts) {
  let k = line;
  if (opts.ignoreWhitespace) k = k.replace(/\s+/g, ' ').trim();
  if (opts.ignoreCase) k = k.toLowerCase();
  return k;
}

/**
 * Myers' O(ND) diff of two arrays of comparable values (numbers here). Returns the edit script as
 * [op, i, j] or null when it needs more than maxD edits.
 */
function myers(a, b, maxD) {
  const n = a.length, m = b.length;
  const max = n + m;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    if (d > maxD) return null;
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = true; break; }
    }
    trace.push(v.slice(off - d, off + d + 1));   // the furthest x on each diagonal after d edits
  }
  const edits = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    const prev = trace[d - 1];
    const at = (k) => prev[k + d - 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK), prevY = prevX - prevK;
    while (x > prevX && y > prevY) { edits.push(['same', x - 1, y - 1]); x--; y--; }
    if (x === prevX) edits.push(['add', -1, y - 1]); else edits.push(['del', x - 1, -1]);
    x = prevX; y = prevY;
  }
  while (x > 0 && y > 0) { edits.push(['same', x - 1, y - 1]); x--; y--; }
  return edits.reverse();
}

/** The edit script of two arrays of keys: common start and end taken off, then Myers (or "all replaced"). */
function script(ka, kb, maxD) {
  let start = 0;
  while (start < ka.length && start < kb.length && ka[start] === kb[start]) start++;
  let endA = ka.length, endB = kb.length;
  while (endA > start && endB > start && ka[endA - 1] === kb[endB - 1]) { endA--; endB--; }
  // Keys as small numbers, so the inner loop compares integers.
  const ids = new Map();
  const id = (k) => { let n = ids.get(k); if (n === undefined) { n = ids.size; ids.set(k, n); } return n; };
  const midA = Int32Array.from(ka.slice(start, endA), id);
  const midB = Int32Array.from(kb.slice(start, endB), id);
  let mid = myers(midA, midB, maxD);
  let approx = false;
  if (!mid) {
    approx = true;
    mid = [];
    for (let i = 0; i < midA.length; i++) mid.push(['del', i, -1]);
    for (let j = 0; j < midB.length; j++) mid.push(['add', -1, j]);
  }
  const ops = [];
  for (let i = 0; i < start; i++) ops.push(['same', i, i]);
  for (const [op, i, j] of mid) ops.push([op, i < 0 ? -1 : i + start, j < 0 ? -1 : j + start]);
  for (let i = endA, j = endB; i < ka.length; i++, j++) ops.push(['same', i, j]);
  return { ops, approx };
}

/** Words, runs of spaces and single symbols: what a changed line is compared by. */
const tokenize = (s) => s.match(/[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu) || [];

/** The runs of two lines that differ: { a: [[text, changed]], b: [[text, changed]] }. */
function inlineParts(lineA, lineB, opts = {}) {
  const ta = tokenize(lineA), tb = tokenize(lineB);
  const whole = () => ({ a: lineA ? [[lineA, true]] : [], b: lineB ? [[lineB, true]] : [] });
  if (ta.length > MAX_TOKENS || tb.length > MAX_TOKENS) return whole();
  const key = (t) => (opts.ignoreCase ? t.toLowerCase() : t);
  const ka = ta.map(key), kb = tb.map(key);
  if (opts.ignoreWhitespace) {   // spaces count as equal to each other
    for (let i = 0; i < ka.length; i++) if (/^\s+$/.test(ka[i])) ka[i] = ' ';
    for (let i = 0; i < kb.length; i++) if (/^\s+$/.test(kb[i])) kb[i] = ' ';
  }
  const { ops, approx } = script(ka, kb, MAX_TOKEN_EDITS);
  if (approx) return whole();
  const a = [], b = [];
  const push = (list, text, changed) => {
    const last = list[list.length - 1];
    if (last && last[1] === changed) last[0] += text; else list.push([text, changed]);
  };
  for (const [op, i, j] of ops) {
    if (op === 'same') { push(a, ta[i], false); push(b, tb[j], false); }
    else if (op === 'del') push(a, ta[i], true);
    else push(b, tb[j], true);
  }
  // A changed run that is only spaces between unchanged words reads as noise when spaces are ignored.
  if (opts.ignoreWhitespace) for (const list of [a, b]) for (const p of list) if (p[1] && /^\s+$/.test(p[0])) p[1] = false;
  return { a, b };
}

/** Side-by-side rows from the edit script: removed and added lines of one change are paired. */
function buildRows(ops, linesA, linesB, opts) {
  const rows = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i][0] === 'same') { rows.push({ kind: 'same', a: ops[i][1], b: ops[i][2] }); i++; continue; }
    const dels = [], adds = [];
    while (i < ops.length && ops[i][0] !== 'same') { if (ops[i][0] === 'del') dels.push(ops[i][1]); else adds.push(ops[i][2]); i++; }
    const pairs = Math.min(dels.length, adds.length);
    for (let p = 0; p < Math.max(dels.length, adds.length); p++) {
      if (p < pairs) {
        const parts = inlineParts(linesA[dels[p]], linesB[adds[p]], opts);
        rows.push({ kind: 'change', a: dels[p], b: adds[p], partsA: parts.a, partsB: parts.b });
      } else if (p < dels.length) rows.push({ kind: 'del', a: dels[p], b: -1 });
      else rows.push({ kind: 'add', a: -1, b: adds[p] });
    }
  }
  return rows;
}

/** Compares two texts. */
function compare(textA, textB, opts = {}) {
  const A = splitLines(textA), B = splitLines(textB);
  const ka = A.lines.map((l) => keyOf(l, opts)), kb = B.lines.map((l) => keyOf(l, opts));
  // A last line without its line break is another line than the same text with one (as in diff -u and git):
  // it only matches the other side's last line, and only if that one has no break either.
  if (!A.eol && ka.length) ka[ka.length - 1] += '\u0000';
  if (!B.eol && kb.length) kb[kb.length - 1] += '\u0000';
  const eolDiffers = A.eol !== B.eol && A.lines.length > 0 && B.lines.length > 0;
  const { ops, approx } = script(ka, kb, MAX_EDITS);
  const rows = buildRows(ops, A.lines, B.lines, opts);
  let added = 0, removed = 0, changes = 0, inChange = false;
  for (const [op] of ops) {
    if (op === 'add') added++;
    if (op === 'del') removed++;
    if (op !== 'same' && !inChange) changes++;
    inChange = op !== 'same';
  }
  return {
    linesA: A.lines, linesB: B.lines, ops, rows, approx,
    eol: { a: A.eol, b: B.eol, differs: eolDiffers },
    stats: { added, removed, changes, same: ops.length - added - removed, identical: !added && !removed },
  };
}

/** Rows for a unified view: each change's removed lines first, then its added ones (pairs keep their parts). */
function unifiedRows(rows) {
  const out = [];
  let i = 0;
  while (i < rows.length) {
    if (rows[i].kind === 'same') { out.push({ kind: 'same', a: rows[i].a, b: rows[i].b }); i++; continue; }
    const block = [];
    while (i < rows.length && rows[i].kind !== 'same') block.push(rows[i++]);
    for (const r of block) if (r.a >= 0) out.push({ kind: 'del', a: r.a, b: -1, parts: r.partsA });
    for (const r of block) if (r.b >= 0) out.push({ kind: 'add', a: -1, b: r.b, parts: r.partsB });
  }
  return out;
}

/** A unified diff of a comparison (as diff -u prints it). Empty when the texts are the same. */
function patch(result, nameA = 'a', nameB = 'b', context = 3) {
  const { ops, linesA, linesB, eol } = result;
  if (result.stats.identical) return '';
  const NO_EOL = '\\ No newline at end of file';
  // Hunks: changes closer than 2 × context lines go together, with context lines around them.
  const hunks = [];
  ops.forEach((o, k) => {
    if (o[0] === 'same') return;
    const last = hunks[hunks.length - 1];
    if (last && k - last.end <= 2 * context) last.end = k; else hunks.push({ start: k, end: k });
  });
  // Lines of a and of b before op k.
  const before = [];
  let na = 0, nb = 0;
  for (const o of ops) { before.push([na, nb]); if (o[0] !== 'add') na++; if (o[0] !== 'del') nb++; }
  const range = (s, c) => (c === 1 ? `${s + 1}` : `${c ? s + 1 : s},${c}`);
  const out = [`--- ${nameA}`, `+++ ${nameB}`];
  for (const h of hunks) {
    const from = Math.max(0, h.start - context), to = Math.min(ops.length - 1, h.end + context);
    let countA = 0, countB = 0;
    const body = [];
    for (let k = from; k <= to; k++) {
      const [op, i, j] = ops[k];
      if (op === 'same') { body.push(` ${linesA[i]}`); countA++; countB++; }
      else if (op === 'del') { body.push(`-${linesA[i]}`); countA++; }
      else { body.push(`+${linesB[j]}`); countB++; }
      if (op !== 'add' && i === linesA.length - 1 && !eol.a) body.push(NO_EOL);
      else if (op === 'add' && j === linesB.length - 1 && !eol.b) body.push(NO_EOL);
    }
    const [sa, sb] = before[from];
    out.push(`@@ -${range(sa, countA)} +${range(sb, countB)} @@`, ...body);
  }
  return `${out.join('\n')}\n`;
}

Object.assign(exports, { compare, unifiedRows, patch, splitLines, inlineParts, myers, tokenize, MAX_EDITS });
