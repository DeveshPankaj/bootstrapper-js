// The ANOVA app's modules (docs/public/mount/opt/apps/anova): the distributions against
// high-precision values, statistics against R's results, file parsing (CSV, XLSX, ODS), the canonical data and its hash, the analysis setup, and the
// report's escaping of names that come from the data. They are CommonJS files the app loads
// through execString, so they're evaluated here the same way.
// R reference values: R 4.x, datasets::PlantGrowth / ToothGrowth, and the RoundingTimes data
// (Hollander & Wolfe 1973) as in the app's samples.js.
import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'
import zlib from 'zlib'
import crypto from 'crypto'
// @ts-ignore: a plain .mjs helper shared with the browser test
import { xlsx, ods } from '../scripts/lib/make-spreadsheet.mjs'

const APP = path.resolve(__dirname, '../../docs/public/mount/opt/apps/anova')
const load = (f: string): any => {
    const mod: any = { exports: {} }
    mod.exports = mod
    new Function('module', 'exports', fs.readFileSync(path.join(APP, f), 'utf8'))(mod, mod)
    return mod
}
const S = load('stats.js'), T = load('table.js'), A = load('analysis.js'), Rp = load('report.js')
const SAMPLES: any[] = load('samples.js').SAMPLES
const sample = (id: string) => SAMPLES.find((s) => s.id === id)
const tableOf = (csv: string) => T.tableFromRows(T.rowsFromText(csv))
const inflate = async (u8: Uint8Array) => new Uint8Array(zlib.inflateRawSync(u8))
const sha = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex')
const close = (got: number, want: number, digits = 5) => expect(got).toBeCloseTo(want, digits)

const PLANT = [4.17, 5.58, 5.18, 6.11, 4.50, 4.61, 5.17, 4.53, 5.33, 5.14, 4.81, 4.17, 4.41, 3.59, 5.87, 3.83, 6.03, 4.89, 4.32, 4.69, 6.31, 5.12, 5.54, 5.50, 5.37, 5.29, 4.92, 6.15, 5.80, 5.26]
const plantRows = PLANT.map((w, i) => [w, ['ctrl', 'trt1', 'trt2'][Math.floor(i / 10)]])

function analyse(id: string, patch: any = {}) {
    const smp = sample(id)
    return A.runAnalysis(tableOf(smp.csv), { ...smp.setup, ...patch }, S, T)
}
function reportOf(run: any, name = 'data.csv', meta: any = {}) {
    const csv = T.canonicalCsv(run.dataset.header, run.dataset.rows)
    return Rp.buildReport({
        result: run.result, labels: run.labels, options: {}, sections: {},
        meta: { date: '2026-12-27T10:00:00Z', appName: 'ANOVA', appVersion: '1.0.0', platform: 'test', ...meta },
        dataset: { fileName: name, format: 'CSV', bytes: csv.length, fileSha256: sha(csv), dataSha256: sha(csv), ...run.dataset },
    }, S)
}

describe('distributions', () => {
    it('match R', () => {
        close(S.qt(0.025, 10), 2.228139)          // qt(.975, 10)
        close(S.qnorm(0.975), 1.959964)           // qnorm(.975)
        close(S.pfUpper(4.84609, 2, 27), 0.01591, 4)
        close(S.pchisqUpper(7.98823, 2), 0.01842, 4)
        close(S.qrange(0.05, 3, 27), 3.50642605, 6) // qtukey(.95, 3, 27)
    })
    // Worked out from the definitions with mpmath at 17 to 40 digits, not with this code or R.
    const VALUES: [string, number[], number][] = [
        ['logGamma', [0.5], 0.5723649429247001], ['logGamma', [170.5], 704.0044277342047],
        ['pnormUpper', [-1], 0.8413447460685429], ['pnormUpper', [0.3], 0.3820885778110474],
        ['pnormUpper', [8.7], 1.6594208699647842e-18], ['pnormUpper', [37], 5.725571222524577e-300],
        ['qnorm', [1e-300], -37.0470962993612], ['qnorm', [0.025], -1.9599639845400542], ['qnorm', [0.6], 0.25334710313579974],
        ['ptTwo', [2.1, 1], 0.28292605624301793], ['ptTwo', [0.3, 3.3], 0.7820967566891293],
        ['ptTwo', [12, 100.5], 4.070588424052801e-21], ['ptTwo', [2.1, 200000], 0.035730090374341517],
        ['pfUpper', [4.84609, 2, 27], 0.01590993329973753], ['pfUpper', [1.7, 1.647, 34.58], 0.20091487205953188],
        ['pfUpper', [90, 5, 200], 2.880242657491085e-49], ['pfUpper', [0.5, 49, 950], 0.9984604262708216],
        ['pchisqUpper', [0.5, 1], 0.47950012218695346], ['pchisqUpper', [25, 9], 0.002971180485917622],
        ['pchisqUpper', [120, 49], 6.876961427062865e-8], ['pchisqUpper', [1300, 1224], 0.06440928615637927],
        ['prangeUpper', [3.50642605, 3, 27], 0.05000000557678779], ['prangeUpper', [6, 3, 2], 0.0920938042464869],
        ['prangeUpper', [20, 25, 2], 0.0389933518191937], ['prangeUpper', [3.3, 10, 1000], 0.36814244861764575],
        ['prangeUpper', [14, 6, 27], 2.5397032437854715e-9], ['prangeUpper', [0.3, 4, 10], 0.9964009191558867],
        ['prangeUpper', [3.4, 4, 3.7], 0.2272305686796712], ['prangeUpper', [4.4, 50, 120], 0.5388856098766648],
    ]
    it.each(VALUES)('%s(%j) has the exact value to 11 digits', (name, args, want) => {
        expect(Math.abs(S[name](...args) - want) / Math.abs(want)).toBeLessThan(1e-11)
    })
    it('two groups: the studentized range is √2 |t|, for any df and into the far tail', () => {
        for (const df of [1, 1.7, 3, 27, 1000, 200000]) for (const q of [0.05, 1, 3, 7, 30]) {
            const t = S.ptTwo(q / Math.SQRT2, df)
            expect(Math.abs(S.prangeUpper(q, 2, df) - t)).toBeLessThan(1e-10 * t)
        }
    })
    it('a critical value gives its p back, and the ends are safe', () => {
        for (const [k, df] of [[2, 1], [3, 2], [5, 12.4], [50, 450]]) for (const p of [0.1, 0.05, 0.001]) {
            expect(S.prangeUpper(S.qrange(p, k, df), k, df)).toBeCloseTo(p, 11)
        }
        expect([S.prangeUpper(0, 3, 9), S.prangeUpper(Infinity, 3, 9), S.pfUpper(Infinity, 2, 9), S.ptTwo(0, 9), S.qnorm(0.5)]).toEqual([1, 0, 0, 1, 0])
    })
    it('adjusts p-values like p.adjust', () => {
        expect(S.adjustP([0.01, 0.04, 0.03], 'bonferroni').map((x: number) => +x.toFixed(6))).toEqual([0.03, 0.12, 0.09])
        expect(S.adjustP([0.01, 0.04, 0.03], 'holm').map((x: number) => +x.toFixed(6))).toEqual([0.03, 0.06, 0.06])
    })
})

describe('Shapiro–Wilk', () => {
    // SciPy 1.15.3, scipy.stats.shapiro: one sample for each way the p-value is worked out.
    const x = [4.1, 5.2, 3.3, 6.8, 5.0, 4.4, 7.9, 5.1, 4.9, 12.3, 5.5, 6.0]
    it.each([
        ['n = 3 (exact)', [1.1, 2.0, 4.5], 0.931256713, 0.493332875],
        ['n = 5', [2.1, 3.4, 1.9, 5.6, 2.2], 0.803297006, 0.086182841],
        ['n = 11', x.slice(0, 11), 0.788721971, 0.006685023],
        ['n = 12', x, 0.796543687, 0.00856067],
        ['n = 100', Array.from({ length: 100 }, (_, i) => (i + 1) ** 2), 0.896180054, 9.390246e-7],
    ])('%s', (_name, values, W, p) => {
        const r = S.shapiroWilk(values)
        close(r.W, W, 7)
        close(r.p, p, 7)
    })
    it('doesn’t depend on the unit or the order, and says why it can’t run', () => {
        const a = S.shapiroWilk(x), b = S.shapiroWilk([...x].reverse().map((v) => v * 1e-200))
        close(b.W, a.W, 12)
        close(b.p, a.p, 12)
        expect(S.shapiroWilk([1, 2]).note).toMatch(/at least 3/)
        expect(S.shapiroWilk([2, 2, 2]).note).toMatch(/all values are equal/)
    })
})

describe('one-way ANOVA (PlantGrowth)', () => {
    const r = analyse('plantgrowth').result
    it('aov', () => {
        close(r.anova.F, 4.84609)
        close(r.anova.p, 0.01591, 4)
        close(r.anova.ssb, 3.76634)
        close(r.anova.ssw, 10.49209)
        expect([r.anova.dfb, r.anova.dfw]).toEqual([2, 27])
    })
    it('Welch (oneway.test), Kruskal–Wallis, Levene (car, median), Shapiro–Wilk on residuals', () => {
        close(r.welch.F, 5.18097)
        close(r.welch.df2, 17.12842)
        close(r.welch.p, 0.01739, 4)
        close(r.kruskal.H, 7.98823)
        close(r.kruskal.p, 0.01842, 4)
        close(r.levene.F, 1.11919)
        close(r.levene.p, 0.34123, 4)
        close(r.normality.residuals.W, 0.96607)
        close(r.normality.residuals.p, 0.43790, 4)
    })
    it('TukeyHSD', () => {
        const ps = r.posthoc.rows.map((x: any) => x.p)
        close(ps[0], 0.3908711, 5)
        close(ps[1], 0.1979960, 5)
        close(ps[2], 0.0120064, 5)
        const t = r.posthoc.rows[2]
        expect([t.a, t.b]).toEqual(['trt1', 'trt2'])
        close(t.low, 0.1737840, 5)
        close(t.high, 1.5562160, 5)
    })
    it('pairwise t with pooled SD, Bonferroni and Holm (pairwise.t.test)', () => {
        const b = analyse('plantgrowth', { posthoc: 'bonferroni' }).result.posthoc.rows.map((x: any) => +x.p.toFixed(3))
        const h = analyse('plantgrowth', { posthoc: 'holm' }).result.posthoc.rows.map((x: any) => +x.p.toFixed(3))
        expect(b).toEqual([0.583, 0.263, 0.013])
        expect(h).toEqual([0.194, 0.175, 0.013])
    })
})

describe('two-way ANOVA (ToothGrowth, supp × dose)', () => {
    for (const type of [3, 2]) {
        it(`Type ${type === 3 ? 'III' : 'II'} sums of squares (balanced: the same)`, () => {
            const r = analyse('toothgrowth', { ssType: type }).result
            const [a, b, ab] = r.table
            close(a.ss, 205.350, 3); close(a.F, 15.572, 3); close(a.p, 0.0002312, 6)
            close(b.ss, 2426.434, 3); close(b.F, 92.000, 3)
            close(ab.ss, 108.319, 3); close(ab.F, 4.107, 3); close(ab.p, 0.02186, 4)
            close(r.error.ss, 712.106, 3)
            expect(r.error.df).toBe(54)
        })
    }
    it('Type II and III differ once the design is unbalanced', () => {
        const smp = sample('toothgrowth')
        const t = tableOf(smp.csv)
        const rows = T.rowsFromText(smp.csv).filter((_: any, i: number) => i !== 1 && i !== 2 && i !== 35)
        const tu = T.tableFromRows(rows)
        const r3 = A.runAnalysis(tu, { ...smp.setup, ssType: 3 }, S, T).result
        const r2 = A.runAnalysis(tu, { ...smp.setup, ssType: 2 }, S, T).result
        expect(t.rows).toBe(60)
        expect(r3.balanced).toBe(false)
        expect(Math.abs(r3.table[0].ss - r2.table[0].ss)).toBeGreaterThan(1e-6)
        close(r3.table[2].ss, r2.table[2].ss, 6) // the interaction is the same in both
    })
})

describe('repeated-measures ANOVA (RoundingTimes)', () => {
    const r = analyse('roundingtimes').result
    it('F, Mauchly, Greenhouse–Geisser and Huynh–Feldt (ez / afex)', () => {
        close(r.anova.F, 6.288308)
        close(r.sphericity.W, 0.7072, 4)
        close(r.sphericity.p, 0.0313, 4)
        close(r.sphericity.gg, 0.773501, 6)
        close(r.sphericity.hf, 0.8234, 4)
        expect(r.correction).toBe('hf') // automatic: Mauchly fails and ε ≥ .75
        close(r.hf.df1, 1.6467, 4)
        close(r.hf.df2, 34.5816, 4)
    })
    it('Friedman (friedman.test)', () => {
        close(r.friedman.chi2, 11.143, 3)
        close(r.friedman.p, 0.003805, 6)
    })
    it('two conditions: no sphericity to test', () => {
        const smp = sample('roundingtimes')
        const r2 = A.runAnalysis(tableOf(smp.csv), { ...smp.setup, columns: smp.setup.columns.slice(0, 2) }, S, T).result
        expect(r2.sphericity.applies).toBe(false)
        expect(r2.anova.dfCond).toBe(1)
    })
})

describe('files', () => {
    it('CSV: quotes, doubled quotes, newlines in fields', () => {
        const rows = T.parseDelimited('a,b\n"x, y","say ""hi"""\n"two\nlines",3\n', ',')
        expect(rows.slice(0, 3)).toEqual([['a', 'b'], ['x, y', 'say "hi"'], ['two\nlines', '3']])
    })
    it('detects tabs and semicolons; comma decimals are numbers', () => {
        expect(T.rowsFromText('a\tb\n1\t2\n')[1]).toEqual(['1', '2'])
        expect(T.rowsFromText('a;b\n1,5;2,25\n')[1]).toEqual(['1,5', '2,25'])
        expect(T.toNumber('1,5')).toBe(1.5)
        expect(T.isMissing('NA')).toBe(true)
        expect(T.isMissing('')).toBe(true)
    })
    it('XLSX: sheet names, shared strings, deflated entries', async () => {
        const book = xlsx([['Notes', [['About']]], ['Plants & <more>', [['weight', 'group'], ...plantRows]]])
        const sheets = await T.readFile('plants.xlsx', new Uint8Array(book), inflate)
        expect(sheets.map((s: any) => s.name)).toEqual(['Notes', 'Plants & <more>'])
        expect(sheets[1].rows.length).toBe(31)
        expect(sheets[1].rows[1].map(String)).toEqual(['4.17', 'ctrl'])
    })
    it('ODS', async () => {
        const sheets = await T.readFile('plants.ods', new Uint8Array(ods([['weight', 'group'], ...plantRows])), inflate)
        expect(sheets[0].name).toBe('Scores')
        expect(sheets[0].rows.length).toBe(31)
    })
    it('gives the same analysed-data hash from CSV, XLSX and ODS', async () => {
        const hashOf = async (name: string, bytes: Uint8Array) => {
            const sh = await T.readFile(name, bytes, inflate)
            const run = A.runAnalysis(T.tableFromRows(sh[0].rows), sample('plantgrowth').setup, S, T)
            return sha(T.canonicalCsv(run.dataset.header, run.dataset.rows))
        }
        const want = '152cdae1d16a99bb4c12a251d89be3eecd9856a27c857c1fa51848f15064e1ac'
        expect(await hashOf('PlantGrowth.csv', new TextEncoder().encode(sample('plantgrowth').csv))).toBe(want)
        expect(await hashOf('p.xlsx', new Uint8Array(xlsx([['P', [['weight', 'group'], ...plantRows]]])))).toBe(want)
        expect(await hashOf('p.ods', new Uint8Array(ods([['weight', 'group'], ...plantRows])))).toBe(want)
    })
})

describe('canonical CSV', () => {
    it('quotes what needs quoting, LF line ends, a final LF', () => {
        expect(T.canonicalCsv(['a', 'b,c'], [[1.5, 'say "hi"'], [2, 'two\nlines']])).toBe('a,"b,c"\n1.5,"say ""hi"""\n2,"two\nlines"\n')
    })
    it('the samples’ known hashes', () => {
        const h = (id: string) => { const run = analyse(id); return sha(T.canonicalCsv(run.dataset.header, run.dataset.rows)) }
        expect(h('plantgrowth')).toBe('152cdae1d16a99bb4c12a251d89be3eecd9856a27c857c1fa51848f15064e1ac')
        expect(h('toothgrowth').startsWith('5b96c211')).toBe(true)
        expect(h('roundingtimes').startsWith('eafeed8e')).toBe(true)
    })
})

describe('analysis setup', () => {
    it('guesses each sample’s design', () => {
        for (const id of ['plantgrowth', 'toothgrowth', 'roundingtimes']) {
            const smp = sample(id)
            expect(A.guessSetup(tableOf(smp.csv), T).design).toBe(smp.design)
        }
    })
    it('refuses the same column in two roles', () => {
        expect(() => analyse('plantgrowth', { factor: 'weight' })).toThrow(/different column/)
    })
    it('refuses a subject measured twice under one condition', () => {
        const csv = 's,c,y\n1,a,1\n1,a,2\n1,b,3\n2,a,4\n2,b,5\n'
        expect(() => A.runAnalysis(tableOf(csv), { design: 'repeated', layout: 'long', subject: 's', condition: 'c', dv: 'y' }, S, T)).toThrow()
    })
    it('refuses a factor with more than 50 levels', () => {
        const csv = 'y,g\n' + Array.from({ length: 120 }, (_, i) => `${i % 7},g${Math.floor(i / 2)}`).join('\n')
        expect(() => A.runAnalysis(tableOf(csv), { design: 'one-way', layout: 'long', dv: 'y', factor: 'g' }, S, T)).toThrow(/60 different values/)
    })
})

describe('report', () => {
    const evil = '<img src=x onerror=alert(1)>'
    const csv = `score,"${evil}"\n` + plantRows.map(([w, g]) => `${w},${g === 'ctrl' ? '<b>"ctrl" & co</b>' : g}`).join('\n') + '\n'
    const run = A.runAnalysis(tableOf(csv), { design: 'one-way', layout: 'long', dv: 'score', factor: evil, posthoc: 'tukey' }, S, T)
    const rep = reportOf(run, 'evil "name" <x>.csv', { title: '</title><script>alert(1)</script>', author: 'A & B' })
    it('escapes every name from the data in the HTML', () => {
        expect(rep.html).not.toMatch(/<img src=x/)
        expect(rep.html).not.toMatch(/<b>/)
        expect(rep.html).not.toMatch(/<script/i)
        expect(rep.html).toContain('&lt;img src=x onerror=alert(1)&gt;')
        expect(rep.html).toContain('A &amp; B')
    })
    it('allows no script, only inline styles and data: images', () => {
        expect(rep.html).toMatch(/Content-Security-Policy[^>]*default-src 'none'; style-src 'unsafe-inline'; img-src data:/)
    })
    it('escapes names in the Markdown (code spans keep text exactly)', () => {
        const text = rep.markdown.replace(/(`+)[^`][\s\S]*?\1/g, '')
        expect(text).not.toMatch(/(^|[^\\])<(img|b|script)\b/)
        expect(text).toContain('\\<img src=x onerror=alert(1)\\>')
        expect(rep.markdown).toContain('`score,<img src=x onerror=alert(1)>`')
    })
    it('a backtick in a name gets a longer code fence, not a changed name', () => {
        const run2 = A.runAnalysis(tableOf('y,`g`\n1,a\n2,a\n3,b\n5,b\n'), { design: 'one-way', layout: 'long', dv: 'y', factor: '`g`' }, S, T)
        expect(reportOf(run2).markdown).toContain('`` y,`g` ``')
    })
    it('the APA text and the citation carry the numbers and the hash', () => {
        expect(rep.apa).toMatch(/F\(2, 27\) = 4\.85, p = \.016/)
        expect(rep.citation).toContain(sha(T.canonicalCsv(run.dataset.header, run.dataset.rows)))
        expect(rep.bibtex).toMatch(/^@misc\{/)
    })
    it('LaTeX: text is escaped, < and > become \\textless / \\textgreater', () => {
        const ast = Rp.M.sub(Rp.M.u('SS'), Rp.M.tx('a<b & 50%_x'))
        expect(Rp.toLatex(ast)).toBe('\\mathrm{SS}_{\\text{a\\textless{}b \\& 50\\%\\_x}}')
        expect(Rp.toMathML(ast)).toBe('<msub><mi mathvariant="normal">SS</mi><mtext>a&lt;b &amp; 50%_x</mtext></msub>')
    })
    it('counts below ten in prose are words', () => {
        expect(reportOf(analyse('plantgrowth')).markdown).toMatch(/Two values lie beyond/)
        expect(reportOf(analyse('roundingtimes')).markdown).toMatch(/across the three levels of Method/)
    })
})
