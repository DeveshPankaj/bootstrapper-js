// ANOVA app (opt/apps/anova): from a table and the user's choices to an analysis, without any UI.
//   guessSetup(table, T)  → a first setup from the columns' contents;
//   runAnalysis(table, setup, S, T) → { result, labels, dataset } where dataset holds the analysed
//   rows in their canonical form (header + rows, for the data hash and the appendix).
// S is stats.js and T is table.js. Unit-tested in testing/unit/anova.test.ts.

const SUBJECT_NAME = /^(id|ids|subject|subjects|subj|participant|participants|person|player|student|case|pid|sid|respondent)(\s*(id|no|number|#))?$/i;
const MAX_LEVELS = 50;

function columnSummary(table, T) {
  return table.columns.map((c) => ({ name: c.name, ...T.columnInfo(c.values) }));
}

// A setup to start from: a numeric outcome and the factors that look like groups.
function guessSetup(table, T) {
  const info = columnSummary(table, T);
  const nums = info.filter((c) => c.kind === 'number' && c.present > 0);
  const isSubject = (c) => SUBJECT_NAME.test(c.name.trim()) || (c.kind === 'text' && c.distinct === c.present && c.present > 2);
  const factorLike = (c) => !isSubject(c) && c.distinct >= 2 && c.distinct <= MAX_LEVELS && c.levels &&
    (c.kind === 'text' || (c.distinct <= 10 && c.distinct * 2 <= c.present));
  const factors = info.filter(factorLike);
  const outcome = nums.find((c) => !factors.includes(c) && !isSubject(c));
  const subject = info.find(isSubject);
  if (outcome && factors.length >= 2) return { design: 'two-way', layout: 'long', dv: outcome.name, factor: factors[0].name, factorB: factors[1].name };
  if (outcome && factors.length === 1) {
    if (subject && subject.distinct < subject.present) return { design: 'repeated', layout: 'long', dv: outcome.name, condition: factors[0].name, subject: subject.name };
    return { design: 'one-way', layout: 'long', dv: outcome.name, factor: factors[0].name };
  }
  const measures = nums.filter((c) => !isSubject(c));
  if (measures.length >= 2) {
    const columns = measures.slice(0, 12).map((c) => c.name);
    if (subject) return { design: 'repeated', layout: 'wide', columns, subject: subject.name };
    return { design: 'one-way', layout: 'wide', columns };
  }
  return { design: 'one-way', layout: 'long', dv: outcome ? outcome.name : (nums[0] || info[0] || {}).name, factor: (info.find((c) => c.kind === 'text') || info[1] || {}).name };
}

// Roles for a design the user switched to: keep what still fits, fill the rest from the columns.
function defaultsFor(table, T, design, layout, prev = {}) {
  const info = columnSummary(table, T), names = info.map((c) => c.name), has = (n) => n && names.includes(n);
  const isSubject = (c) => SUBJECT_NAME.test(c.name.trim()) || (c.kind === 'text' && c.distinct === c.present && c.present > 2);
  const factorLike = (c) => !isSubject(c) && c.distinct >= 2 && c.distinct <= MAX_LEVELS && c.levels && (c.kind === 'text' || (c.distinct <= 10 && c.distinct * 2 <= c.present));
  const facs = info.filter(factorLike).map((c) => c.name);
  const nums = info.filter((c) => c.kind === 'number' && !isSubject(c)).map((c) => c.name);
  const subj = (info.find(isSubject) || {}).name || '';
  const pick = (want, pool, avoid = []) => (has(want) && !avoid.includes(want) ? want : pool.find((n) => !avoid.includes(n)) || names.find((n) => !avoid.includes(n)) || '');
  const base = { ...prev, design, layout };
  if (design === 'two-way') {
    const dv = pick(prev.dv, nums.filter((n) => !facs.includes(n)).concat(nums));
    const factor = pick(prev.factor, facs, [dv]);
    return { ...base, layout: 'long', dv, factor, factorB: pick(prev.factorB, facs, [dv, factor]) };
  }
  if (layout === 'wide') {
    const columns = (prev.columns || []).filter(has).length >= 2 ? prev.columns.filter(has) : nums.filter((n) => !facs.includes(n) || nums.length <= 3).slice(0, 12);
    return design === 'repeated' ? { ...base, columns, subject: has(prev.subject) && !columns.includes(prev.subject) ? prev.subject : (columns.includes(subj) ? '' : subj) } : { ...base, columns };
  }
  const dv = pick(prev.dv, nums.filter((n) => !facs.includes(n)).concat(nums));
  if (design === 'repeated') {
    const subject = pick(prev.subject, [subj, ...names].filter(Boolean), [dv]);
    return { ...base, dv, subject, condition: pick(prev.condition || prev.factor, facs, [dv, subject]) };
  }
  return { ...base, dv, factor: pick(prev.factor, facs, [dv]) };
}

const describeLeftOut = (counts) => Object.entries(counts).filter(([, n]) => n > 0).map(([why, n]) => `${n} ${why}`).join(', ');

function runAnalysis(table, setup, S, T) {
  const col = (name) => {
    const c = table.columns.find((x) => x.name === name);
    if (!c) throw new Error(name ? `There is no column “${name}” in this table` : 'Choose a column for every role');
    return c;
  };
  const distinct = (names) => { if (new Set(names).size !== names.length) throw new Error('Choose a different column for each role'); };
  const alpha = Number(setup.alpha) > 0 && Number(setup.alpha) < 0.5 ? Number(setup.alpha) : 0.05;
  const N = table.rows, design = setup.design || 'one-way', layout = setup.layout || 'long';
  const toNum = T.toNumber, missing = T.isMissing, label = (v) => String(v ?? '').trim();
  let result, labels, header, rows = [], variables = [], counts = {};

  if (design === 'one-way' && layout === 'long') {
    const y = col(setup.dv), f = col(setup.factor);
    distinct([y.name, f.name]);
    counts = { [`without a numeric ${y.name}`]: 0, [`without a ${f.name}`]: 0 };
    const keys = Object.keys(counts);
    for (let i = 0; i < N; i++) {
      const v = toNum(y.values[i]), g = label(f.values[i]);
      if (!Number.isFinite(v)) counts[keys[0]]++;
      else if (missing(g)) counts[keys[1]]++;
      else rows.push([v, g]);
    }
    const levels = S.levelsOf(rows.map((r) => r[1]));
    if (levels.length > MAX_LEVELS) throw new Error(`${f.name} has ${levels.length} different values: choose a column that names a few groups`);
    const groups = levels.map((l) => ({ name: l, values: rows.filter((r) => r[1] === l).map((r) => r[0]) }));
    result = S.runOneWay(groups, { alpha, posthoc: setup.posthoc || 'tukey' });
    labels = { dv: y.name, factor: f.name };
    header = [y.name, f.name];
    variables = [['Dependent variable', y.name], ['Factor', `${f.name} (${plural(levels.length, 'group')})`]];
  } else if (design === 'one-way') {
    const cols = (setup.columns || []).map(col);
    if (cols.length < 2) throw new Error('Choose at least two columns, one per group');
    distinct(cols.map((c) => c.name));
    counts = { 'with no numeric value': 0 };
    for (let i = 0; i < N; i++) {
      const vals = cols.map((c) => toNum(c.values[i]));
      if (vals.some(Number.isFinite)) rows.push(vals.map((v) => (Number.isFinite(v) ? v : '')));
      else counts['with no numeric value']++;
    }
    const groups = cols.map((c, j) => ({ name: c.name, values: rows.map((r) => r[j]).filter((v) => v !== '') }));
    result = S.runOneWay(groups, { alpha, posthoc: setup.posthoc || 'tukey' });
    labels = { dv: (setup.dvLabel || '').trim() || 'Value', factor: (setup.factorLabel || '').trim() || 'Group' };
    header = cols.map((c) => c.name);
    variables = [['Dependent variable', labels.dv], ['Groups (columns)', cols.map((c) => c.name).join(', ')]];
  } else if (design === 'two-way') {
    const y = col(setup.dv), a = col(setup.factor), b = col(setup.factorB);
    distinct([y.name, a.name, b.name]);
    counts = { [`without a numeric ${y.name}`]: 0, [`without a ${a.name} or ${b.name}`]: 0 };
    const keys = Object.keys(counts);
    for (let i = 0; i < N; i++) {
      const v = toNum(y.values[i]), la = label(a.values[i]), lb = label(b.values[i]);
      if (!Number.isFinite(v)) counts[keys[0]]++;
      else if (missing(la) || missing(lb)) counts[keys[1]]++;
      else rows.push([v, la, lb]);
    }
    for (const [c, j] of [[a, 1], [b, 2]]) {
      const n = new Set(rows.map((r) => r[j])).size;
      if (n > MAX_LEVELS) throw new Error(`${c.name} has ${n} different values: choose a column that names a few groups`);
    }
    result = S.runTwoWay(rows.map((r) => ({ y: r[0], a: r[1], b: r[2] })), { alpha, type: Number(setup.ssType) === 2 ? 2 : 3, posthoc: setup.posthoc || 'tukey', names: [a.name, b.name] });
    labels = { dv: y.name, factor: a.name, factorB: b.name };
    header = [y.name, a.name, b.name];
    variables = [['Dependent variable', y.name], ['Factor A', `${a.name} (${result.levelsA.length} levels)`], ['Factor B', `${b.name} (${result.levelsB.length} levels)`]];
  } else if (design === 'repeated' && layout === 'wide') {
    const cols = (setup.columns || []).map(col), subj = setup.subject ? col(setup.subject) : null;
    if (cols.length < 2) throw new Error('Choose at least two columns, one per condition');
    distinct([...cols.map((c) => c.name), ...(subj ? [subj.name] : [])]);
    counts = { 'without a value in every condition': 0 };
    const matrix = [], ids = [];
    for (let i = 0; i < N; i++) {
      const vals = cols.map((c) => toNum(c.values[i]));
      if (vals.every(Number.isFinite)) {
        matrix.push(vals);
        const id = subj ? label(subj.values[i]) : String(i + 1);
        ids.push(id);
        rows.push(subj ? [id, ...vals] : vals);
      } else if (vals.some(Number.isFinite) || (subj && !missing(subj.values[i]))) counts['without a value in every condition']++;
    }
    result = S.runRepeated(matrix, cols.map((c) => c.name), { alpha, posthoc: rmPosthoc(setup.posthoc), correction: setup.correction || 'auto' });
    result.subjectIds = ids;
    labels = { dv: (setup.dvLabel || '').trim() || 'Value', within: (setup.within || '').trim() || 'Condition' };
    header = subj ? [subj.name, ...cols.map((c) => c.name)] : cols.map((c) => c.name);
    variables = [['Dependent variable', labels.dv], [`Within-subject factor (${labels.within})`, cols.map((c) => c.name).join(', ')]];
    if (subj) variables.push(['Subject', subj.name]);
  } else if (design === 'repeated') {
    const s = col(setup.subject), c = col(setup.condition), y = col(setup.dv);
    distinct([s.name, c.name, y.name]);
    const bySubject = new Map(), order = [];
    let bad = 0;
    for (let i = 0; i < N; i++) {
      const id = label(s.values[i]), cond = label(c.values[i]), v = toNum(y.values[i]);
      if (missing(id) || missing(cond) || !Number.isFinite(v)) { bad++; continue; }
      if (!bySubject.has(id)) { bySubject.set(id, new Map()); order.push(id); }
      const m = bySubject.get(id);
      if (m.has(cond)) throw new Error(`${s.name} “${id}” has more than one ${y.name} for ${c.name} “${cond}”: repeated measures need one value per subject and condition`);
      m.set(cond, { v, i });
    }
    const conds = S.levelsOf([...bySubject.values()].flatMap((m) => [...m.keys()]));
    if (conds.length > MAX_LEVELS) throw new Error(`${c.name} has ${conds.length} different values: choose the column that names the conditions`);
    const complete = order.filter((id) => conds.every((k) => bySubject.get(id).has(k)));
    const keep = new Set(complete), matrix = complete.map((id) => conds.map((k) => bySubject.get(id).get(k).v));
    counts = { [`without a ${s.name}, ${c.name} or numeric ${y.name}`]: bad, [`from ${plural(order.length - complete.length, 'subject')} missing a condition`]: 0 };
    const keys = Object.keys(counts);
    for (let i = 0; i < N; i++) {
      const id = label(s.values[i]), cond = label(c.values[i]), v = toNum(y.values[i]);
      if (missing(id) || missing(cond) || !Number.isFinite(v)) continue;
      if (keep.has(id)) rows.push([id, cond, v]);
      else counts[keys[1]]++;
    }
    result = S.runRepeated(matrix, conds, { alpha, posthoc: rmPosthoc(setup.posthoc), correction: setup.correction || 'auto' });
    result.subjectIds = complete;
    labels = { dv: y.name, within: c.name };
    header = [s.name, c.name, y.name];
    variables = [['Dependent variable', y.name], ['Within-subject factor', `${c.name} (${conds.length} conditions)`], ['Subject', `${s.name} (${complete.length} complete)`]];
  } else throw new Error(`Unknown design “${design}”`);

  const used = rows.length, excluded = Object.values(counts).reduce((a, b) => a + b, 0);
  return {
    result, labels,
    dataset: { header, rows, rowsRead: N, rowsUsed: used, excluded, excludedNote: describeLeftOut(counts), layout, variables },
  };
}
const rmPosthoc = (p) => (p === 'holm' || p === 'none' ? p : 'bonferroni');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

Object.assign(exports, { guessSetup, defaultsFor, runAnalysis, columnSummary, SUBJECT_NAME });
