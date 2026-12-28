// Neural Network Builder's core (docs/public/mount/opt/apps/nn-builder/core.js): autodiff,
// activations, edge functions, formulas, the transformer's ops, loops and gates, datasets and the
// file parsers, the compiler, the trainer and saved files.
// It's a CommonJS file the app loads through execString, so it's evaluated here the same way.
import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'
import zlib from 'zlib'

const src = fs.readFileSync(path.resolve(__dirname, '../../docs/public/mount/opt/apps/nn-builder/core.js'), 'utf8')
const mod: any = { exports: {} }
new Function('module', 'exports', src)(mod, mod.exports)
const C = mod.exports

// sandbox.js, whose worker runs a Data loader's code. Here the worker is a function call.
const box: any = { exports: {} }
new Function('module', 'exports', fs.readFileSync(path.resolve(__dirname, '../../docs/public/mount/opt/apps/nn-builder/sandbox.js'), 'utf8'))(box, box.exports)
const S = box.exports
function runLoader(code: string, files: { name: string; bytes: Uint8Array }[] = [], seed = 7): Promise<any> {
    return new Promise((resolve, reject) => {
        const self: any = { postMessage: (m: any) => { if (typeof m.progress === 'number') return; try { resolve(S.readOutcome(m)) } catch (e) { reject(e) } } }
        new Function('self', S.WORKER_SOURCE)(self)
        self.onmessage({ data: { code, files, seed } })
    })
}
const loaderCode = (id: string) => C.LOADER_EXAMPLES.find((e: any) => e.id === id).code
const bytes = (s: string) => new TextEncoder().encode(s)

// Checks the gradient of sum(w ⊙ f(inputs)) against central differences, for every input.
function gradCheck(f: (...xs: any[]) => any, inputs: number[][], shapes?: number[][], tol = 1e-4) {
    const make = () => inputs.map((d, i) => { const t = C.tensor(d, shapes?.[i]); t.rg = true; return t })
    const ts = make()
    const { value: out, tape } = C.record(() => f(...ts))
    const weights = Array.from({ length: out.size }, (_, i) => 0.3 + ((i * 7) % 5) / 4)
    const { value: loss, tape: t2 } = C.record(() => {
        const w = C.tensor(weights, out.shape)
        return C.sumAll(C.mul(out, w))
    })
    // sumAll(mul(out, w)) was recorded after out, so run both tapes: the second one first.
    C.backward(loss, [...tape, ...t2])
    const value = (xs: any[]) => { const o = f(...xs); let s = 0; for (let i = 0; i < o.size; i++) s += o.data[i] * weights[i]; return s }
    inputs.forEach((d, k) => {
        for (let i = 0; i < d.length; i++) {
            const h = 1e-6
            const plus = make(), minus = make()
            plus[k].data[i] += h; minus[k].data[i] -= h
            const num = (value(plus) - value(minus)) / (2 * h)
            const ana = ts[k].grad ? ts[k].grad[i] : 0
            expect(Math.abs(num - ana), `input ${k}[${i}]: numeric ${num} vs autodiff ${ana}`).toBeLessThan(tol * Math.max(1, Math.abs(num)))
        }
    })
}

const xs = [-2.1, -0.7, -0.15, 0.35, 1.3, 2.4]

describe('autodiff', () => {
    it('gets the arithmetic gradients right, with broadcasting', () => {
        gradCheck(C.add, [xs, [0.4]])
        gradCheck(C.sub, [[0.5], xs])
        gradCheck(C.mul, [xs, xs.map((v) => v * 0.5 + 0.1)])
        gradCheck(C.div, [xs, xs.map((v) => v * v + 0.5)])
        gradCheck(C.pow, [[0.4, 1.2, 2.5], [1.7, 0.5, 2]])
        gradCheck(C.max2, [xs, [0.1]])
        // a [B] value spread over each sample's 2×2 map
        gradCheck(C.mul, [[1, 2], [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]], [[2], [2, 2, 2]])
    })

    it('gets every plain function right', () => {
        for (const name of Object.keys(C.F)) {
            const input = name === 'log' || name === 'sqrt' ? xs.map((v) => Math.abs(v) + 0.2) : name === 'tan' ? xs.map((v) => v * 0.4) : xs
            gradCheck(C.F[name], [input])
        }
    })

    it('gets convolution, pooling, weight maps and splines right', () => {
        const img = Array.from({ length: 2 * 5 * 5 }, (_, i) => Math.sin(i * 1.7))
        const k = [0.2, -0.5, 0.1, 0.7, 0.3, -0.2, 0.05, 0.4, -0.6]
        gradCheck((x: any, kk: any) => C.conv2d(x, kk, 1, 1), [img, k], [[2, 5, 5], [3, 3]])
        gradCheck((x: any, kk: any) => C.conv2d(x, kk, 0, 2), [img, k], [[2, 5, 5], [3, 3]])
        gradCheck((x: any) => C.pool2(x, 'avg'), [img], [[2, 5, 5]])
        gradCheck((x: any) => C.pool2(x, 'max'), [img.map((v, i) => v + i * 1e-3)], [[2, 5, 5]])
        gradCheck((x: any) => C.rowReduce(x, 'mean'), [img], [[2, 5, 5]])
        gradCheck((x: any, w: any) => C.dotMap(x, w), [img, img.slice(0, 25).map((v) => v * 0.3)], [[2, 5, 5], [5, 5]])
        gradCheck((x: any, c: any) => C.spline(x, c), [[-3.5, -1.1, 0.2, 1.9, 3.6], [0.1, -0.4, 0.8, 0.3, -0.2, 0.6, 1]])
    })

    it('gets the losses right', () => {
        const y = Float64Array.from([0.5, -1, 2])
        gradCheck((p: any) => C.mse(p, y), [[0.2, 0.1, 1.5]])
        gradCheck((z: any) => C.bceLogits(z, Float64Array.from([1, 0, 1])), [[0.3, -1.2, 2]])
        gradCheck((a: any, b: any, c: any) => C.softmaxCE([a, b, c], Int32Array.from([0, 2])), [[0.1, 1], [0.5, -0.3], [-0.2, 0.4]])
    })

    it('gets every activation right, its learnable parameters included', () => {
        for (const a of C.ACTIVATIONS) {
            if (a.group === 'gated' || a.id === 'formula') continue
            const names = (a.params || []).map((p: any) => p.name)
            const inits = (a.params || []).map((p: any) => (p.knots ? C.splineKnots(p.knots).map((k: number) => Math.tanh(k) + 0.05 * k * k) : [p.init + 0.13]))
            gradCheck((z: any, ...ps: any[]) => C.activate(a.id, z, Object.fromEntries(names.map((n: string, i: number) => [n, ps[i]]))), [xs, ...inits])
        }
    })

    it("gets the transformer's ops right", () => {
        const r = (n: number, k = 1) => Array.from({ length: n }, (_, i) => Math.sin(i * 1.3 + k) * 0.8)
        // x [2, 3, 4] · W [4, 5] + b [5]
        gradCheck((x: any, W: any, b: any) => C.linearLast(x, W, b), [r(24), r(20, 2), r(5, 3)], [[2, 3, 4], [4, 5], [5]])
        gradCheck((x: any, W: any) => C.linearLast(x, W), [r(12), r(8, 2)], [[3, 4], [4, 2]])
        gradCheck((x: any, g: any, b: any) => C.layerNorm(x, g, b), [r(24), r(4, 4).map((v) => v + 1), r(4, 5)], [[2, 3, 4], [4], [4]])
        // q, k, v [2, 3, 4] with 2 heads, causal and not
        for (const causal of [true, false]) gradCheck((q: any, k: any, v: any) => C.attend(q, k, v, 2, causal), [r(24), r(24, 2), r(24, 3)], [[2, 3, 4], [2, 3, 4], [2, 3, 4]])
        // embeddings: token ids are data, E and the positions learn
        const tok = C.tensor([0, 2, 1, 2, 2, 0], [2, 3])
        gradCheck((E: any, P: any) => C.embedTokens(tok, E, P), [r(12), r(8, 2)], [[3, 4], [2, 4]])
        // next-token loss: positions with target -1 don't count
        gradCheck((z: any) => C.seqCE(z, Int32Array.from([1, -1, 0, 2, 2, -1])), [r(18)], [[2, 3, 3]])
    })

    it('a causal position sees only itself and the positions before it', () => {
        const q = C.tensor(Array.from({ length: 12 }, (_, i) => Math.cos(i)), [1, 3, 4])
        const out = C.attend(q, q, q, 1, true)
        const { P, T } = out.attn
        for (let i = 0; i < T; i++) {
            let s = 0
            for (let j = 0; j < T; j++) { if (j > i) expect(P[i * T + j]).toBe(0); s += P[i * T + j] }
            expect(s).toBeCloseTo(1, 12)
        }
    })

    it("steps a hard gate forward and lets the sigmoid's slope through backward", () => {
        const z = C.tensor([-2, -0.1, 0.3, 4]); z.rg = true
        const { value: out, tape } = C.record(() => C.hardStep(z))
        expect(Array.from(out.data)).toEqual([0, 0, 1, 1])
        const { value: loss, tape: t2 } = C.record(() => C.sumAll(out))
        C.backward(loss, [...tape, ...t2])
        const s = (v: number) => 1 / (1 + Math.exp(-v))
        Array.from(z.data as Float64Array).forEach((v, i) => expect(z.grad[i]).toBeCloseTo(s(v) * (1 - s(v)), 12))
    })

    it("adds up a neuron's w·x edges in one op exactly as mul and add do, gradients included", () => {
        const rnd = C.rngFrom(4), B = 5, n = 7
        const t = (d: number[]) => { const x = C.tensor(d); x.rg = true; return x }
        const xs = Array.from({ length: n }, () => Array.from({ length: B }, () => rnd.normal()))
        const ws = Array.from({ length: n }, () => [rnd.normal()])
        const up = Array.from({ length: B }, (_, i) => (i % 3) - 0.7)
        const run = (f: (a: any[], b: any[]) => any) => {
            const a = xs.map(t), b = ws.map(t)
            const { value, tape } = C.record(() => f(a, b))
            const { value: loss, tape: t2 } = C.record(() => C.sumAll(C.mul(value, C.tensor(up))))
            C.backward(loss, [...tape, ...t2])
            return { out: [...value.data], gx: a.map((x) => [...x.grad]), gw: b.map((w) => [...w.grad]) }
        }
        const fused = run((a, b) => C.weightedSum(a, b))
        const plain = run((a, b) => a.map((x, i) => C.mul(x, b[i])).reduce((s, v) => C.add(s, v)))
        expect(fused).toEqual(plain)
        expect(C.weightedSum([C.tensor([1, 2]), C.tensor([3])], [C.scalar(1), C.scalar(2)])).toBe(null)
    })

    it('gets every edge function right', () => {
        const P: Record<string, string[]> = { linear: ['w'], affine: ['w', 'b'], poly: ['c1', 'c2', 'c3'], sine: ['a', 'w', 'p'], rbf: ['a', 'mu', 's'], spline: ['c'] }
        for (const [fn, names] of Object.entries(P)) {
            const inits = names.map((n) => (n === 'c' ? [0.2, -0.1, 0.5, 0.3, 0.9] : [n === 's' ? 1.3 : 0.4 + n.length * 0.1]))
            gradCheck((x: any, ...ps: any[]) => C.edgeApply(fn, x, Object.fromEntries(names.map((n, i) => [n, ps[i]])), null, false), [xs, ...inits])
        }
    })
})

describe('formulas', () => {
    it('reads arithmetic with the usual precedence and finds the parameters', () => {
        const f = C.parseFormula('m*x + b', ['x'])
        expect(f.params).toEqual(['m', 'b'])
        expect(f.inputs).toEqual(['x'])
        const out = C.evalFormula(f.ast, { x: C.tensor([1, 2]) }, { m: C.scalar(3), b: C.scalar(-1) })
        expect(Array.from(out.data)).toEqual([2, 5])
        const g = C.parseFormula('-2^2 + 3*(1 - x)^2 / 2', ['x'])
        expect(C.evalFormula(g.ast, { x: C.scalar(0) }, {}).data[0]).toBeCloseTo(-4 + 1.5)
        expect(C.evalFormula(C.parseFormula('2^3^2', []).ast, {}, {}).data[0]).toBe(512)
        expect(C.evalFormula(C.parseFormula('max(pi, e) + sin(0)', []).ast, {}, {}).data[0]).toBeCloseTo(Math.PI)
    })

    it('learns through a formula', () => {
        const f = C.parseFormula('a*sin(b*x + c)', ['x'])
        gradCheck((x: any, a: any, b: any, c: any) => C.evalFormula(f.ast, { x }, { a, b, c }), [xs, [0.8], [1.3], [0.2]])
    })

    it('refuses what it cannot read, with a message', () => {
        expect(() => C.parseFormula('', ['x'])).toThrow(/Type a formula/)
        expect(() => C.parseFormula('x +', ['x'])).toThrow(/ends too early/)
        expect(() => C.parseFormula('alert(1)', ['x'])).toThrow(/isn't a function/)
        expect(() => C.parseFormula('x; y', ['x'])).toThrow(/Unexpected “;”/)
        expect(() => C.parseFormula('sin', ['x'])).toThrow(/needs brackets/)
        expect(() => C.parseFormula('max(x)', ['x'])).toThrow(/takes 2 arguments/)
        expect(() => C.parseFormula('x'.repeat(301), ['x'])).toThrow(/at most 300/)
        expect(() => C.parseFormula('('.repeat(60) + 'x' + ')'.repeat(60), ['x'])).toThrow(/nested too deeply/)
        expect(() => C.parseFormula('a+b+c+d+e1+f+g+h+i+j+k+l+m', ['x'])).toThrow(/At most 12 parameters/)
        // constructor, __proto__ and friends are just parameter names
        expect(C.parseFormula('constructor*x + __proto__', ['x']).params).toEqual(['constructor', '__proto__'])
    })
})

describe('datasets', () => {
    it('makes the same data from the same seed, split into train and test', () => {
        for (const p of C.PROBLEMS) for (const d of C.DATASETS[p.id]) {
            const a = C.makeData({ problem: p.id, dataset: d.id, seed: 3, trainPct: 60 })
            const b = C.makeData({ problem: p.id, dataset: d.id, seed: 3, trainPct: 60 })
            expect(Array.from(a.y)).toEqual(Array.from(b.y))
            if (a.raw?.ids) expect(Array.from(a.raw.ids)).toEqual(Array.from(b.raw.ids))
            expect(a.train.length + a.test.length, d.id).toBe(a.N)
            expect(new Set([...a.train, ...a.test]).size).toBe(a.N)
            if (a.labels) for (let c = 0; c < a.classes; c++) expect(Array.from(a.labels).filter((l) => l === c).length).toBeGreaterThan(a.N / a.classes - 2)
        }
    })

    it('waits for a download or a file instead of making something up', () => {
        for (const [problem, dataset] of [['image', 'mnist'], ['image', 'fashion'], ['table', 'housing'], ['table', 'file'], ['text', 'file']]) {
            const d = C.makeData({ problem, dataset })
            expect(d.pending, dataset).toBe(true)
            expect(d.train.length + d.test.length).toBe(0)
            expect(d.features).toEqual([])
        }
        for (const id of ['mnist', 'fashion', 'housing']) for (const f of Object.values(C.REMOTE[id].files) as any[]) {
            expect(f.url).toMatch(/^https:\/\/raw\.githubusercontent\.com\/[\w-]+\/[\w-]+\/[0-9a-f]{40}\//)
            expect(f.sha256).toMatch(/^[0-9a-f]{64}$/)
            expect(f.size).toBeGreaterThan(1000)
        }
    })

    it('reads a table: number columns standardized, text columns one-hot, the target chosen', () => {
        const src = C.parseCSV('size,colour,price\n1,red,10.5\n2,blue,20.25\n3,red,30\n4,blue,40.75\n5,red,50\n6,blue,60.5\n', 'shop.csv')
        const d = C.makeData({ problem: 'table', dataset: 'file', trainPct: 50 }, src)
        expect(d.task).toBe('regression')
        expect(d.target).toBe('price')
        expect(d.features).toEqual(['size', 'colour=red', 'colour=blue'])
        const b = C.batchOf(d, d.train)
        const size = Array.from(b.feature('size').data as Float64Array)
        expect(size.reduce((s, v) => s + v, 0) / size.length).toBeCloseTo(0, 10)
        expect(Array.from(b.feature('colour=red').data as Float64Array).every((v) => v === 0 || v === 1)).toBe(true)
        // the same file with colour as the target is a classification
        const c = C.makeData({ problem: 'table', dataset: 'file', target: 'colour' }, src)
        expect(c.task).toBe('classify')
        expect(c.classNames).toEqual(['blue', 'red'])
        expect(c.features).toEqual(['size', 'price'])
        expect(() => C.makeData({ problem: 'table', dataset: 'file' }, C.parseCSV('a\n1\n2\n'))).toThrow(/at least two columns/)
    })

    it('pictures a small table with all its rows (test rows first), a large one with its test rows', () => {
        // 5 rows leave one test row at the default split: the pictures used to show that one point.
        const small = C.parseCSV('city\ttemp_c\thumidity_pct\trainy_days\nNew York\t22\t65\t121\nLondon\t18\t72\t164\nTokyo\t29\t80\t107\nParis\t20\t68\t111\nSydney\t17\t60\t140\n', 'cities.tsv')
        const d = C.makeData({ problem: 'table', dataset: 'file', target: 'humidity_pct', task: 'regression' }, small)
        expect([d.train.length, d.test.length]).toEqual([4, 1])
        const v = C.vizBatch(d)
        expect([v.B, v.nTest]).toEqual([5, 1])
        expect(Array.from(v.idx)).toEqual([...Array.from(d.test), ...Array.from(d.train)])
        expect(Array.from(v.y).every(Number.isFinite)).toBe(true)
        // 400 rows leave 80 test rows: those are enough on their own.
        let csv = 'x,y\n'
        for (let i = 0; i < 400; i++) csv += `${i},${2 * i + 1}\n`
        const big = C.makeData({ problem: 'table', dataset: 'file', trainPct: 80 }, C.parseCSV(csv))
        const vb = C.vizBatch(big)
        expect([vb.B, vb.nTest]).toEqual([80, 80])
        // An app's rows: the newest of each list, capped.
        expect(C.plotRows([1, 2, 3], [4, 5, 6, 7], 5, true)).toEqual({ idx: Int32Array.from([1, 2, 3, 6, 7]), nTest: 3 })
        expect(C.plotRows([], [4, 5], 200, true)).toEqual({ idx: Int32Array.from([4, 5]), nTest: 0 })
        const many = Array.from({ length: 40 }, (_, i) => i)
        expect(C.plotRows(many, [99], 10, true)).toEqual({ idx: Int32Array.from(many.slice(30)), nTest: 10 })
    })

    it('reads text: a vocabulary, windows before the cut for training and after it for testing', () => {
        const text = 'the cat sat on the mat. '.repeat(20)
        const d = C.makeData({ problem: 'text', dataset: 'file', context: 8, trainPct: 75 }, { text, name: 'cat.txt' })
        expect(d.vocab.join('')).toBe(' .acehmnost')
        expect(C.decodeText(d, C.encodeText(d, 'the mat.'))).toBe('the mat.')
        expect(C.encodeText(d, 'the dog')).toEqual(C.encodeText(d, 'the og'))
        const cut = Math.round(text.length * 0.75)
        expect(Math.max(...d.train) + d.T).toBeLessThan(cut)
        expect(Math.min(...d.test)).toBeGreaterThanOrEqual(cut)
        const b = C.batchOf(d, d.train.slice(0, 2))
        expect(b.feature('tokens').shape).toEqual([2, 8])
        expect(Array.from(b.targets.slice(0, 8))).toEqual(Array.from(d.raw.ids.slice(1, 9)))
        // the reverse puzzle only scores the answer
        const r = C.makeData({ problem: 'text', dataset: 'reverse' })
        const rb = C.batchOf(r, [0])
        expect(Array.from<number>(rb.targets).filter(t => t >= 0).length).toBe(5)
        expect(() => C.makeData({ problem: 'text', dataset: 'file' }, { text: 'too short' })).toThrow(/too short/)
    })

    it('writes tales that keep to their own characters', () => {
        const t = C.makeTales(C.rngFrom(5), 3000)
        expect(t.length).toBeGreaterThanOrEqual(3000)
        expect(C.makeTales(C.rngFrom(5), 3000)).toBe(t)
        for (const tale of t.trim().split('\n\n')) {
            const heroes = new Set((tale.match(/\b(mira|tomas|ada|leo|nia|sami|ruth|olek)\b/g) || []))
            expect(heroes.size, tale).toBe(1)
        }
    })

    it('gives batches the features of their data only', () => {
        const d = C.makeData({ problem: 'image', dataset: 'digits' })
        const b = C.batchOf(d, d.train.slice(0, 4))
        expect(b.feature('image').shape).toEqual([4, 8, 8])
        expect(b.feature('x1')).toBeNull()
        expect(b.labels.length).toBe(4)
    })
})

describe('compiling and training', () => {
    // Examples whose data must be downloaded (MNIST) are left out; text ones get fewer steps.
    const local = C.TEMPLATES.filter((t: any) => !C.DATASETS[t.data.problem].find((d: any) => d.id === t.data.dataset).remote)
    const trains = (t: any, steps: number, factor: number, acc: number, src: any = null) => {
        const built = C.buildTemplate(t.id)
        const data = C.makeData({ ...built.data, seed: 7 }, src)
        const net = C.compile(built.graph, data, C.rngFrom(3))
        expect([...net.info].filter(([, v]: any) => v.error), t.id).toEqual([])
        const trainer = new C.Trainer(1)
        const before = trainer.evaluate(net, data)
        for (let i = 0; i < steps; i++) expect(Number.isFinite(trainer.step(net, data, built.train)), t.id).toBe(true)
        const after = trainer.evaluate(net, data)
        expect(after.train, t.id).toBeLessThan(before.train * factor)
        if (data.task !== 'regression') expect(after.trainAcc, t.id).toBeGreaterThan(acc)
    }

    it('trains every example network well past where it starts', () => {
        for (const t of local.filter((x: any) => !['text', 'code'].includes(x.data.problem) && x.id !== 'jepa')) trains(t, 1200, 0.5, 0.9)
    }, 30000)

    it('trains the example whose samples come from its own loader', async () => {
        const t = local.find((x: any) => x.id === 'loader-rings')
        const code = C.loaderNode(C.buildTemplate(t.id).graph).cfg.code
        trains(t, 1200, 0.3, 0.95, await runLoader(code))
    }, 30000)

    it('trains the transformers', () => {
        trains(local.find((t: any) => t.id === 'reverse'), 300, 0.1, 0.95)
        trains(local.find((t: any) => t.id === 'tiny-gpt'), 200, 0.6, 0.4)
    }, 120000)

    it("trains exactly the same whether a neuron's w·x edges are added in one op or edge by edge", () => {
        const train = (id: string, plain: boolean) => {
            C.usePlainSums(plain)
            try {
                const built = C.buildTemplate(id)
                const data = C.makeData({ ...built.data, seed: 7 })
                const net = C.compile(built.graph, data, C.rngFrom(3))
                const trainer = new C.Trainer(1), losses: number[] = []
                for (let i = 0; i < 40; i++) losses.push(trainer.step(net, data, built.train))
                const params = [...built.graph.nodes, ...built.graph.edges].map((o: any) => Object.entries(o.params || {}).map(([k, r]: any) => [k, [...r.data]]))
                const res = net.run(C.batchOf(data, data.test.slice(0, 8)), { loss: true })
                return { losses, params, out: [...res.outs.get(net.output).data], test: res.loss.data[0] }
            } finally { C.usePlainSums(true) }
        }
        for (const id of ['mlp-circle', 'learnable-acts', 'swiglu', 'loop-gate', 'two-lines', 'mixed-edges', 'kan']) expect(train(id, true), id).toEqual(train(id, false))
    })

    it('learns m and b of y = m·x + b', () => {
        const built = C.buildTemplate('line')
        const data = C.makeData({ ...built.data, noise: 0 })
        const net = C.compile(built.graph, data, C.rngFrom(3))
        const trainer = new C.Trainer(1)
        for (let i = 0; i < 1500; i++) trainer.step(net, data, built.train)
        const neuron = built.graph.nodes.find((n: any) => n.type === 'neuron')
        const edge = built.graph.edges.find((e: any) => e.to === neuron.id)
        expect(edge.params.w.data[0]).toBeCloseTo(0.6, 2)
        expect(neuron.params.b.data[0]).toBeCloseTo(0.4, 2)
    })

    it('leaves frozen parameters alone', () => {
        const built = C.buildTemplate('line')
        const data = C.makeData(built.data)
        const net = C.compile(built.graph, data, C.rngFrom(3))
        const neuron = built.graph.nodes.find((n: any) => n.type === 'neuron')
        neuron.params.b.learnable = false
        const net2 = C.compile(built.graph, data, C.rngFrom(3))
        const trainer = new C.Trainer(1)
        for (let i = 0; i < 200; i++) trainer.step(net2, data, built.train)
        expect(neuron.params.b.data[0]).toBe(0)
        expect(net.params.length).toBe(2)
    })

    it('explains what is wrong with a node', () => {
        const data = C.makeData({ problem: 'classify', dataset: 'blobs3' })
        const g = C.blankGraph('classify')
        const err = (graph: any, id: string) => C.compile(graph, data).info.get(id).error
        expect(err(g, 'n3')).toMatch(/Connect what the network predicts/)
        g.edges.push({ id: 'e9', from: 'n1', to: 'n3', fn: 'linear', cfg: {}, params: {} })
        expect(err(g, 'n3')).toMatch(/Connect 3 nodes, one per class \(1 now\)/)
        g.nodes.push({ id: 'n4', type: 'input', x: 0, y: 0, cfg: { feature: 'image' }, params: {} })
        expect(err(g, 'n4')).toMatch(/isn't part of this dataset/)
        g.nodes.push({ id: 'n5', type: 'conv', x: 0, y: 0, cfg: C.defaultCfg('conv'), params: {} })
        g.edges.push({ id: 'e1', from: 'n1', to: 'n5', fn: 'linear', cfg: {}, params: {} })
        expect(err(g, 'n5')).toMatch(/reads images/)
        g.nodes.push({ id: 'n6', type: 'formula', x: 0, y: 0, cfg: { expr: 'x1 + x2' }, params: {} })
        g.edges.push({ id: 'e2', from: 'n1', to: 'n6', fn: 'linear', cfg: {}, params: {} })
        expect(err(g, 'n6')).toMatch(/x2 isn't connected/)
    })

    it('refuses edges that make no sense, and tells loop edges apart', () => {
        const g = C.buildTemplate('two-lines').graph
        // n4 is downstream of n2, so n4 → n2 closes a loop: allowed, drawn as a loop edge
        expect(C.canConnect(g, 'n4', 'n2')).toBe('')
        expect(C.closesLoop(g, 'n4', 'n2')).toBe(true)
        expect(C.closesLoop(g, 'n2', 'n2')).toBe(true)
        expect(C.closesLoop(g, 'n1', 'n4')).toBe(false)
        expect(C.canConnect(g, 'n2', 'n2')).toBe('')
        const out = g.nodes.find((n: any) => n.type === 'output').id
        expect(C.canConnect(g, out, out)).toMatch(/feeds graphs|itself/)
        expect(C.canConnect(g, 'n2', 'n1')).toMatch(/Inputs come from the dataset/)
        expect(C.canConnect(g, 'n1', 'n2')).toMatch(/already connected/)
        expect(C.canConnect(g, 'n6', 'n2')).toMatch(/graph has no output/)
        expect(C.canConnect(g, 'n1', 'n4')).toBe('')
    })

    it('starts parameters over at their starting values, frozen ones still frozen', () => {
        const built = C.buildTemplate('formula')
        const data = C.makeData(built.data)
        const f = built.graph.nodes.find((n: any) => n.type === 'formula')
        let net = C.compile(built.graph, data, C.rngFrom(3))
        f.params['f.c'].learnable = false
        const trainer = new C.Trainer(1)
        for (let i = 0; i < 100; i++) trainer.step(net, data, built.train)
        expect(f.params['f.b'].data[0]).not.toBe(1)
        net = C.reinitialize(built.graph, data, 9)
        expect(f.params['f.b'].data[0]).toBe(1)
        expect(f.params['f.a'].data[0]).toBe(0.5)
        expect(f.params['f.c'].learnable).toBe(false)
    })
})

describe('saved networks', () => {
    it('round-trips a network with its learned values', () => {
        const built = C.buildTemplate('cnn-shapes')
        const data = C.makeData(built.data)
        C.compile(built.graph, data, C.rngFrom(3))
        const json = JSON.parse(JSON.stringify(C.writeGraph(built.graph)))
        const back = C.readGraph(json)
        expect(back.nodes.length).toBe(built.graph.nodes.length)
        expect(back.edges.length).toBe(built.graph.edges.length)
        const e = built.graph.edges.find((x: any) => x.params.k)
        const e2 = back.edges.find((x: any) => x.id === e.id)
        expect(Array.from(e2.params.k.data)).toEqual(Array.from(e.params.k.data, (v: number) => Math.round(v * 1e6) / 1e6))
        expect(C.compile(back, data).output).toBeTruthy()
    })

    it('treats a file as data: bad fields are dropped, sizes capped', () => {
        expect(() => C.readGraph({})).toThrow(/isn't a saved network/)
        expect(() => C.readGraph({ nodes: new Array(401).fill({}), edges: [] })).toThrow(/too large/)
        const g = C.readGraph({
            nodes: [
                { id: 'n1', type: 'input', x: 1e9, y: 'a', cfg: { feature: 'x', evil: '<img>' }, params: { w: { shape: [100, 100], data: [1] } } },
                { id: 'n1', type: 'input' },
                { id: 'x9', type: 'neuron' },
                { id: 'n2', type: 'script' },
                { id: 'n3', type: 'formula', cfg: { expr: 'm*x' } },
            ],
            edges: [{ id: 'e1', from: 'n1', to: 'n3', fn: 'eval' }, { id: 'e2', from: 'n1', to: 'n3' }, { id: 'e3', from: 'n3', to: 'n3' }],
        })
        expect(g.nodes.map((n: any) => n.id)).toEqual(['n1', 'n3'])
        expect(g.nodes[0].x).toBe(1e5)
        expect(g.nodes[0].y).toBe(0)
        expect(g.nodes[0].cfg.evil).toBeUndefined()
        expect(g.nodes[0].params).toEqual({})
        expect(g.edges.map((e: any) => [e.id, e.fn])).toEqual([['e1', 'linear']])
    })

    it('keeps loop edges, gate ports and passes, within limits', () => {
        const g = C.readGraph({
            nodes: [{ id: 'n1', type: 'input', cfg: { feature: 'x' } }, { id: 'n2', type: 'neuron' }, { id: 'n3', type: 'gate' }],
            edges: [
                { id: 'e1', from: 'n1', to: 'n3', cfg: { port: 'if' } },
                { id: 'e2', from: 'n2', to: 'n2', loop: true, cfg: { passes: 99 } },
                { id: 'e3', from: 'n3', to: 'n2', loop: true, cfg: { passes: 'a' } },
                { id: 'e4', from: 'n2', to: 'n3', cfg: { port: '<b>' } },
            ],
        })
        expect(g.edges.map((e: any) => [e.id, !!e.loop, e.cfg.passes, e.cfg.port])).toEqual([
            ['e1', false, undefined, 'if'], ['e2', true, 20, undefined], ['e3', true, 4, undefined], ['e4', false, undefined, undefined],
        ])
        const back = C.readGraph(JSON.parse(JSON.stringify(C.writeGraph(g))))
        expect(back.edges.map((e: any) => !!e.loop)).toEqual([false, true, true, false])
    })
})

describe('loops and gates', () => {
    const E = (id: string, from: string, to: string, extra: any = {}) => ({ id, from, to, fn: 'linear', cfg: {}, params: {}, ...extra })

    it('finds the loops, and the cycles that can never run', () => {
        const ins = new Map([['a', [E('e3', 'c', 'a', { loop: true })]], ['b', [E('e1', 'a', 'b')]], ['c', [E('e2', 'b', 'c')]], ['d', [E('e4', 'c', 'd')]]])
        const { groups, delayed } = C.loopGroups(['a', 'b', 'c', 'd'], ins)
        expect([...delayed]).toEqual(['e3'])
        expect(groups.map((g: any) => [g.nodes, g.loop])).toEqual([[['a', 'b', 'c'], true], [['d'], false]])
        // the same cycle with no loop edge is stuck
        ins.set('a', [E('e3', 'c', 'a')])
        const stuck = C.loopGroups(['a', 'b', 'c', 'd'], ins).groups[0]
        expect(stuck.stuck.sort()).toEqual(['a', 'b', 'c'])
        const data = C.makeData({ problem: 'regression', dataset: 'line' })
        const g = C.blankGraph('regression')
        g.nodes.push({ id: 'n3', type: 'neuron', x: 0, y: 0, cfg: C.defaultCfg('neuron'), params: {} }, { id: 'n4', type: 'neuron', x: 0, y: 0, cfg: C.defaultCfg('neuron'), params: {} })
        g.edges.push(E('e1', 'n1', 'n3'), E('e2', 'n3', 'n4'), E('e3', 'n4', 'n3'), E('e4', 'n4', 'n2'))
        expect(C.compile(g, data).info.get('n3').error).toMatch(/loop without a loop edge/)
    })

    it('feeds a node its own value from the pass before', () => {
        const data = C.makeData({ problem: 'regression', dataset: 'line' })
        const g = C.blankGraph('regression')
        g.nodes.push({ id: 'n3', type: 'neuron', x: 0, y: 0, cfg: { act: 'linear', agg: 'sum', bias: false }, params: {} })
        const one = (v: number) => ({ shape: [1], data: Float64Array.from([v]), learnable: true })
        g.edges.push(E('e1', 'n1', 'n3', { params: { w: one(1) } }), E('e2', 'n3', 'n3', { loop: true, cfg: { passes: 3 }, params: { w: one(0.5) } }), E('e3', 'n3', 'n2'))
        const net = C.compile(g, data)
        const batch = C.batchOf(data, data.train.slice(0, 3))
        const res = net.run(batch, {})
        // h1 = x, h2 = x + 0.5·h1, h3 = x + 0.5·h2 = 1.75·x
        const x = Array.from(batch.feature('x').data as Float64Array)
        expect(Array.from(res.outs.get('n3').data as Float64Array).map((v, i) => v / x[i])).toEqual([1.75, 1.75, 1.75].map((v) => expect.closeTo(v, 12)))
        expect(res.loops[0].ran).toBe(3)
        // gradients through the loop edge match finite differences
        const lossOf = () => net.run(batch, { loss: true }).loss.data[0]
        for (const p of net.params) p.t.grad = null
        const { value, tape } = C.record(() => net.run(batch, { loss: true }))
        C.backward(value.loss, tape)
        for (const p of net.params) {
            const w = p.rec.data, o = w[0]
            w[0] = o + 1e-6; const a = lossOf(); w[0] = o - 1e-6; const b = lossOf(); w[0] = o
            expect(p.t.grad[0]).toBeCloseTo((a - b) / 2e-6, 5)
        }
    })

    it('stops looping where the gate closes, and charges for each pass', () => {
        const data = C.makeData({ problem: 'regression', dataset: 'line' })
        const make = (c: number, cost: number) => {
            const g = C.blankGraph('regression')
            g.nodes.push({ id: 'n3', type: 'neuron', x: 0, y: 0, cfg: C.defaultCfg('neuron', { act: 'tanh' }), params: {} })
            g.nodes.push({ id: 'n4', type: 'gate', x: 0, y: 0, cfg: C.defaultCfg('gate', { cost }), params: { c: { shape: [1], data: Float64Array.from([c]), learnable: true } } })
            g.edges.push(E('e1', 'n1', 'n3'), E('e2', 'n3', 'n4'), E('e3', 'n1', 'n4', { cfg: { port: 'if' } }), E('e4', 'n4', 'n3', { loop: true, cfg: { passes: 5 } }), E('e5', 'n4', 'n2'))
            const net = C.compile(g, data, C.rngFrom(2))
            expect([...net.info].filter(([, v]: any) => v.error)).toEqual([])
            return net
        }
        const batch = C.batchOf(data, data.train.slice(0, 8))
        const closed = make(-30, 0).run(batch, { loss: true })
        expect(closed.loops[0].ran).toBe(1)
        expect(Array.from(closed.passes.get('n4').data as Float64Array).every((v) => Math.abs(v - 1) < 1e-6)).toBe(true)
        const open = make(30, 0).run(batch, { loss: true })
        expect(open.loops[0].ran).toBe(5)
        expect(Array.from(open.passes.get('n4').data as Float64Array).every((v) => Math.abs(v - 5) < 1e-6)).toBe(true)
        const charged = make(30, 0.1).run(batch, { loss: true })
        expect(charged.loss.data[0] - open.loss.data[0]).toBeCloseTo(0.5, 6)
    })

    it('learns where to stop: the loop example uses a different number of passes across the plane', () => {
        const built = C.buildTemplate('loop-gate')
        const data = C.makeData({ ...built.data, seed: 7 })
        const net = C.compile(built.graph, data, C.rngFrom(3))
        const trainer = new C.Trainer(3)
        for (let i = 0; i < 1500; i++) trainer.step(net, data, built.train)
        expect(trainer.evaluate(net, data).testAcc).toBeGreaterThan(0.9)
        const used = Array.from(net.run(C.vizBatch(data), {}).loops[0].used.data as Float64Array)
        expect(Math.max(...used) - Math.min(...used)).toBeGreaterThan(1.5)
    })
})

describe('text generation', () => {
    it('continues a prompt with the most likely characters at temperature 0, and samples otherwise', () => {
        const built = C.buildTemplate('reverse')
        const data = C.makeData(built.data)
        const net = C.compile(built.graph, data, C.rngFrom(3))
        const trainer = new C.Trainer(1)
        for (let i = 0; i < 300; i++) trainer.step(net, data, built.train)
        expect(C.decodeText(data, C.generate(net, data, C.encodeText(data, 'hgabc>'), 5, 0))).toBe('hgabc>cbagh')
        const a = C.generate(net, data, C.encodeText(data, 'ab'), 6, 1.5, C.rngFrom(4))
        expect(a.length).toBe(8)
        expect(C.generate(net, data, C.encodeText(data, 'ab'), 6, 1.5, C.rngFrom(4))).toEqual(a)
    }, 60000)
})

// A zip of { name: bytes }, deflated (or stored when store is set), the way spreadsheets and NumPy
// write them. CRCs are left at 0: the reader doesn't check them.
function makeZip(files: Record<string, Uint8Array>, store = false) {
    const parts: Buffer[] = [], central: Buffer[] = []
    let offset = 0
    for (const [name, data] of Object.entries(files)) {
        const body = store ? Buffer.from(data) : zlib.deflateRawSync(data), nm = Buffer.from(name)
        const local = Buffer.alloc(30)
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(store ? 0 : 8, 8)
        local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nm.length, 26)
        const cd = Buffer.alloc(46)
        cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(store ? 0 : 8, 10)
        cd.writeUInt32LE(body.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(nm.length, 28); cd.writeUInt32LE(offset, 42)
        parts.push(local, nm, body); central.push(cd, nm)
        offset += 30 + nm.length + body.length
    }
    const cdBuf = Buffer.concat(central), end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10)
    end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(offset, 16)
    return new Uint8Array(Buffer.concat([...parts, cdBuf, end]))
}
// An .npy file (format 1.0) of the given dtype and shape.
function makeNpy(descr: string, shape: number[], data: ArrayBufferView) {
    let header = `{'descr': '${descr}', 'fortran_order': False, 'shape': (${shape.join(', ')}${shape.length === 1 ? ',' : ''}), }`
    while ((10 + header.length + 1) % 64) header += ' '
    header += '\n'
    const head = Buffer.alloc(10)
    head[0] = 0x93; head.write('NUMPY', 1, 'latin1'); head[6] = 1; head[7] = 0; head.writeUInt16LE(header.length, 8)
    return new Uint8Array(Buffer.concat([head, Buffer.from(header, 'latin1'), Buffer.from(data.buffer, data.byteOffset, data.byteLength)]))
}
// An IDX file of bytes (MNIST's format).
function makeIdx(dims: number[], data: number[]) {
    const head = Buffer.alloc(4 + 4 * dims.length)
    head[2] = 0x08; head[3] = dims.length
    dims.forEach((d, i) => head.writeUInt32BE(d, 4 + 4 * i))
    return new Uint8Array(Buffer.concat([head, Buffer.from(data)]))
}

describe('file parsers', () => {
    it('reads CSV with quotes, other delimiters, a byte order mark and no header', () => {
        const t = C.parseCSV('\uFEFFname,note\r\n"Smith, J","said ""hi""\non two lines"\r\nLee,\r\n', 'a.csv')
        expect(t.columns.map((c: any) => c.name)).toEqual(['name', 'note'])
        expect(t.columns[0].values).toEqual(['Smith, J', 'Lee'])
        expect(t.columns[1].values).toEqual(['said "hi"\non two lines', ''])
        expect(C.parseCSV('a;b;c\n1;2;3\n4;5;6').columns.map((c: any) => c.values)).toEqual([['1', '4'], ['2', '5'], ['3', '6']])
        expect(C.parseCSV('a\tb\n1\t2\n').columns[1].values).toEqual(['2'])
        const bare = C.parseCSV('1,2\n3,4\n')
        expect(bare.columns.map((c: any) => c.name)).toEqual(['column 1', 'column 2'])
        expect(bare.columns[0].values).toEqual(['1', '3'])
        expect(C.parseCSV('x,x,\n1,2,3\n').columns.map((c: any) => c.name)).toEqual(['x', 'x (2)', 'column 3'])
        expect(() => C.parseCSV('only one row')).toThrow(/fewer than two rows/)
    })

    it('reads JSON rows, arrays and columns', () => {
        expect(C.parseJSONTable([{ a: 1, b: 'x' }, { a: 2, c: true }]).columns).toEqual([
            { name: 'a', values: [1, 2] }, { name: 'b', values: ['x', ''] }, { name: 'c', values: ['', '1'] },
        ])
        expect(C.parseJSONTable([['a', 'b'], [1, 2], [3, 4]]).columns[1]).toEqual({ name: 'b', values: [2, 4] })
        expect(C.parseJSONTable({ a: [1, 2], b: [3, 4] }).columns[0]).toEqual({ name: 'a', values: [1, 2] })
        expect(C.parseJSONTable({ rows: [{ a: 1 }, { a: 2 }] }).columns[0].name).toBe('a')
        expect(() => C.parseJSONTable({ a: 1 })).toThrow(/isn't a table/)
        expect(() => C.parseJSONTable([])).toThrow(/no rows/)
    })

    it('reads the first sheet of a spreadsheet out of its zip', async () => {
        const shared = '<sst><si><t>name</t></si><si><r><t>Ri</t></r><r><t>ver &amp; sea</t></r><rPh><t>x</t></rPh></si></sst>'
        const sheet = '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>depth</t></is></c></row>' +
            '<row r="3"><c r="A3" t="s"><v>1</v></c><c r="B3" t="b"><v>1</v></c><c r="C3"><f>1+1</f><v>2.5</v></c><c r="D3" t="e"><v>#DIV/0!</v></c></row></sheetData></worksheet>'
        const enc = (s: string) => new Uint8Array(Buffer.from(s))
        for (const store of [false, true]) {
            const zip = makeZip({ 'xl/sharedStrings.xml': enc(shared), 'xl/worksheets/sheet1.xml': enc(sheet) }, store)
            const entries = C.zipEntries(zip)
            expect(entries.map((e: any) => e.name)).toEqual(['xl/sharedStrings.xml', 'xl/worksheets/sheet1.xml'])
            const inflate = async (b: Uint8Array) => new Uint8Array(zlib.inflateRawSync(b))
            const text = async (name: string) => Buffer.from(await C.zipRead(zip, entries.find((e: any) => e.name === name), inflate)).toString()
            const strings = C.xlsxSharedStrings(await text('xl/sharedStrings.xml'))
            expect(strings).toEqual(['name', 'River & sea'])
            const rows = C.parseXlsxSheet(await text('xl/worksheets/sheet1.xml'), strings)
            expect(rows).toEqual([['name', '', 'depth'], [], ['River & sea', '1', '2.5', '']])
            expect(C.tableFromRows(rows).columns.map((c: any) => c.name)).toEqual(['name', 'column 2', 'depth', 'column 4'])
        }
        expect(() => C.zipEntries(new Uint8Array(40))).toThrow(/isn't a zip/)
    })

    it('reads NumPy arrays of each common type, and .npz images and tables', () => {
        const f4 = C.parseNPY(makeNpy('<f4', [2, 3], Float32Array.from([0.5, 1, 1.5, 2, 2.5, 3])))
        expect(f4.shape).toEqual([2, 3])
        expect(Array.from(f4.data)).toEqual([0.5, 1, 1.5, 2, 2.5, 3])
        expect(Array.from(C.parseNPY(makeNpy('|u1', [3], Uint8Array.from([1, 2, 255]))).data)).toEqual([1, 2, 255])
        expect(Array.from(C.parseNPY(makeNpy('<i8', [2], BigInt64Array.from([BigInt(-3), BigInt(7)]))).data)).toEqual([-3, 7])
        expect(Array.from(C.parseNPY(makeNpy('<i2', [2], Int16Array.from([-300, 300]))).data)).toEqual([-300, 300])
        expect(() => C.parseNPY(makeNpy('<c16', [1], new Float64Array(2)))).toThrow(/not supported/)
        expect(() => C.parseNPY(new Uint8Array(20))).toThrow(/isn't a NumPy array/)
        // images 0–1, with a test part
        const x = C.parseNPY(makeNpy('<f8', [2, 2, 2], Float64Array.from([0, 0.5, 1, 0.25, 1, 1, 0, 0])))
        const y = C.parseNPY(makeNpy('<i8', [2], BigInt64Array.from([BigInt(1), BigInt(0)])))
        const img = C.imagesFromNpz({ x_train: x, y_train: y, x_test: x, y_test: y }, 'tiny')
        expect([img.H, img.W, img.train.n, img.test.n]).toEqual([2, 2, 2, 2])
        expect(Array.from(img.train.x)).toEqual([0, 128, 255, 64, 255, 255, 0, 0])
        expect(Array.from(img.train.y)).toEqual([1, 0])
        // [N, F] → a table with x1…xF and y
        const tx = C.parseNPY(makeNpy('<f8', [3, 2], Float64Array.from([1, 2, 3, 4, 5, 6])))
        const ty = C.parseNPY(makeNpy('<f8', [3], Float64Array.from([7, 8, 9])))
        const tab = C.tableFromNpz({ x: tx, y: ty })
        expect(tab.columns).toEqual([{ name: 'x1', values: [1, 3, 5] }, { name: 'x2', values: [2, 4, 6] }, { name: 'y', values: [7, 8, 9] }])
        expect(tab.target).toBe('y')
        expect(() => C.imagesFromNpz({ x: tx, y: ty })).toThrow(/\[N, height, width\]/)
    })

    it("reads MNIST's IDX files into an image set the network can train on", () => {
        const pix = (n: number) => Array.from({ length: n * 4 * 4 }, (_, i) => (i * 37) % 256)
        const src = C.idxImages(makeIdx([6, 4, 4], pix(6)), makeIdx([6], [0, 1, 0, 1, 0, 1]), makeIdx([2, 4, 4], pix(2)), makeIdx([2], [1, 0]), ['a', 'b'])
        expect([src.H, src.W, src.train.n, src.test.n]).toEqual([4, 4, 6, 2])
        const d = C.makeData({ problem: 'image', dataset: 'mnist' }, src)
        expect(d.pending).toBeFalsy()
        expect(d.classNames).toEqual(['a', 'b'])
        expect(d.train.length + d.test.length).toBe(8)
        const b = C.batchOf(d, d.train.slice(0, 2))
        expect(b.feature('image').shape).toEqual([2, 4, 4])
        expect(Math.max(...(b.feature('image').data as Float64Array))).toBeLessThanOrEqual(1)
        expect(() => C.parseIDX(new Uint8Array([0, 0, 9, 1, 0, 0, 0, 1, 5]))).toThrow(/isn't an IDX file/)
        expect(() => C.idxImages(makeIdx([2, 4, 4], pix(2)), makeIdx([3], [0, 1, 0]), makeIdx([2, 4, 4], pix(2)), makeIdx([2], [1, 0]), [])).toThrow(/don't fit together/)
    })
})

describe('edge formulas', () => {
    it('trains a formula on an edge, with its own parameters', () => {
        const data = C.makeData({ problem: 'regression', dataset: 'parabola', noise: 0 })
        const g = C.blankGraph('regression')
        g.nodes.push({ id: 'n3', type: 'neuron', x: 0, y: 0, cfg: { act: 'linear', agg: 'sum', bias: false }, params: {} })
        g.edges.push({ id: 'e1', from: 'n1', to: 'n3', fn: 'formula', cfg: { expr: 'a*x^2 + c' }, params: {} })
        g.edges.push({ id: 'e2', from: 'n3', to: 'n2', fn: 'linear', cfg: {}, params: {} })
        const net = C.compile(g, data, C.rngFrom(2))
        expect(Object.keys(g.edges[0].params).sort()).toEqual(['f.a', 'f.c'])
        const trainer = new C.Trainer(1)
        for (let i = 0; i < 2000; i++) trainer.step(net, data, { ...C.DEFAULT_TRAIN, lr: 0.05 })
        expect(trainer.evaluate(net, data).train).toBeLessThan(1e-3)
        expect(g.edges[0].params['f.a'].data[0]).toBeCloseTo(0.3, 2)
        expect(g.edges[0].params['f.c'].data[0]).toBeCloseTo(-1, 2)
    })
})

describe('JEPA: latent loss, followers and hidden quarters', () => {
    const build = (weight = 1) => {
        const t = C.buildTemplate('jepa')
        t.graph.nodes.find((n: any) => n.type === 'latent').cfg.weight = weight
        const data = C.makeData({ ...t.data, seed: 7 })
        return { ...t, data, net: C.compile(t.graph, data, C.rngFrom(3)), latent: t.graph.nodes.find((n: any) => n.type === 'latent') }
    }
    const errorsOf = (net: any) => [...net.info].filter(([, v]: any) => v.error).map(([id, v]: any) => `${id}: ${v.error}`)
    // two inputs → a prediction and a target neuron → a latent loss
    const small = (cfg: any = {}, follow = false) => {
        const node = (id: string, type: string, c: any) => ({ id, type, x: 0, y: 0, cfg: C.defaultCfg(type, c), params: {} as any })
        const edge = (id: string, from: string, to: string, c: any = {}) => ({ id, from, to, fn: 'linear', cfg: c, params: {} as any })
        const graph = {
            nodes: [node('n1', 'input', { feature: 'x1' }), node('n2', 'input', { feature: 'x2' }), node('n3', 'neuron', { act: 'tanh' }),
                node('n4', 'neuron', { act: 'tanh', ...(follow ? { follow: 'n3', ema: 0.9 } : {}) }), node('n5', 'latent', { norm: false, ...cfg })],
            edges: [edge('e1', 'n1', 'n3'), edge('e2', 'n2', 'n4'), edge('e3', 'n3', 'n5'), edge('e4', 'n4', 'n5', { port: 'if' })],
        }
        const data = C.makeData({ problem: 'classify', dataset: 'circle', seed: 1 })
        return { graph, data, net: C.compile(graph, data, C.rngFrom(2)) }
    }

    it('hides one quarter, the one the 2×2 map names, and the same one when measuring', () => {
        const { data } = build()
        const idx = data.train.slice(0, 40), b = C.batchOf(data, idx), H = data.raw.H, W = data.raw.W
        const img = b.feature('image').data, seen = b.feature('masked').data, map = b.feature('hidden').data
        const used = new Set()
        for (let s = 0; s < idx.length; s++) {
            const q = [0, 1, 2, 3].filter((k) => map[s * 4 + k] === 1)
            expect(q.length).toBe(1)
            used.add(q[0])
            for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
                const inside = (r >= H / 2 ? 2 : 0) + (c >= W / 2 ? 1 : 0) === q[0], at = s * H * W + r * W + c
                expect(seen[at]).toBe(inside ? 0 : img[at])
            }
        }
        expect(used.size).toBe(4)
        expect([...C.batchOf(data, idx).feature('hidden').data]).toEqual([...map])
        expect([...C.batchOf(data, idx, C.rngFrom(5)).feature('hidden').data]).not.toEqual([...map])
        expect(C.defaultInputs(data)).toEqual(['image'])
    })

    it('has the right gradient for predictions, and none for targets', () => {
        for (const cfg of [{}, { norm: true }, { spread: 0.7 }, { weight: 2.5, spread: 1 }]) {
            const { graph, data, net } = small(cfg)
            graph.edges[1].params.w.data[0] = 0.3
            const batch = C.batchOf(data, data.train.slice(0, 12))
            const { value: res, tape } = C.record(() => net.run(batch, { loss: true }))
            C.backward(res.loss, tape)
            const loss = () => net.run(batch, { loss: true }).loss.data[0]
            for (const p of net.params) {
                if (p.owner === 'n4' || p.owner === 'e2') { expect(p.t.grad ? [...p.t.grad].every((v: number) => v === 0) : true).toBe(true); continue }
                const w = p.t.data, was = w[0], h = 1e-6
                w[0] = was + h; const up = loss(); w[0] = was - h; const down = loss(); w[0] = was
                expect(p.t.grad[0], `${JSON.stringify(cfg)} ${p.owner}.${p.key}`).toBeCloseTo((up - down) / (2 * h), 4)
            }
        }
    })

    it('trains without an output node, and a follower is the moving average of what it follows', () => {
        const { graph, data, net } = small({}, true)
        expect([net.output, net.trainable, errorsOf(net)]).toEqual([null, true, []])
        const src = graph.edges[0].params.w.data, own = graph.edges[1].params.w.data
        expect(own[0]).toBe(src[0])
        const tr = new C.Trainer(1)
        let want = own[0]
        for (let i = 0; i < 5; i++) { expect(Number.isFinite(tr.step(net, data, C.DEFAULT_TRAIN))).toBe(true); want = 0.9 * want + 0.1 * src[0] }
        expect(src[0]).not.toBe(own[0])
        expect(own[0]).toBeCloseTo(want, 12)
        const p = tr.evaluate(net, data)
        expect(Number.isFinite(p.testLatent)).toBe(true)
        expect(p.testAcc).toBeNaN()
    })

    it('says what is wrong with a follower or a latent loss', () => {
        const why = (change: (g: any) => void, id: string) => { const { graph, data } = small({}, true); change(graph); return C.compile(graph, data, C.rngFrom(1)).info.get(id).error }
        expect(why((g) => { g.nodes[3].cfg.follow = 'n9' }, 'n4')).toMatch(/gone/)
        expect(why((g) => { g.nodes[3].cfg.follow = 'n4' }, 'n4')).toMatch(/itself/)
        expect(why((g) => { g.nodes[3].cfg.act = 'relu' }, 'n4')).toMatch(/same settings/)
        expect(why((g) => { g.edges.push({ id: 'e5', from: 'n1', to: 'n4', fn: 'linear', cfg: {}, params: {} }) }, 'n4')).toMatch(/2 inputs/)
        expect(why((g) => { g.nodes[3].cfg.follow = 'n9' }, 'n5')).toMatch(/input has a problem/)
        expect(why((g) => { delete g.edges[3].cfg.port }, 'n5')).toMatch(/bottom one/)
        // An output fed by a broken follower isn't trained on.
        const { graph, data } = build()
        const t = graph.nodes.find((n: any) => n.cfg.label === 'target 1')
        t.cfg.follow = 'n999'
        const net = C.compile(graph, data, C.rngFrom(1))
        expect([net.output, net.trainable]).toEqual([null, false])
        expect(new C.Trainer(1).step(net, data, C.DEFAULT_TRAIN)).toBeNull()
    })

    it('keeps the loss, its ports and the followers in a saved file', () => {
        const { graph } = build(0.5)
        const back = C.readGraph(JSON.parse(JSON.stringify(C.writeGraph(graph))))
        const pick = (g: any) => [g.nodes.map((n: any) => [n.id, n.type, n.cfg.follow, n.cfg.ema, n.cfg.weight, n.cfg.norm, n.cfg.spread]), g.edges.map((e: any) => [e.id, e.from, e.to, e.cfg.port])]
        expect(pick(back)).toEqual(pick(graph))
        const bad = C.writeGraph(graph)
        const f = bad.nodes.find((n: any) => n.cfg.follow)
        f.cfg.follow = '__proto__'
        expect(C.readGraph(bad).nodes.find((n: any) => n.id === f.id).cfg.follow).toBeUndefined()
    })

    it('has a network for Fashion-MNIST: ten named classes, shrunk photos, a loss that goes down', () => {
        // Stand-in photos (nothing is downloaded): each class lights up its own patch.
        const part = (n: number, seed: number) => {
            const rng = C.rngFrom(seed), x = new Uint8Array(n * 784), y = Uint8Array.from({ length: n }, (_, i) => i % 10)
            for (let i = 0; i < n; i++) for (let p = 0; p < 784; p++) {
                const r = Math.floor(p / 28), c = p % 28, k = y[i]
                x[i * 784 + p] = (Math.floor(r / 6) === k % 5 && Math.floor(c / 14) === Math.floor(k / 5) ? 200 : 20) + rng() * 40
            }
            return { x, y, n, H: 28, W: 28 }
        }
        const names = C.REMOTE.fashion.classNames
        const t = C.buildTemplate('jepa-fashion')
        const data = C.makeData({ ...t.data, seed: 7 }, { H: 28, W: 28, classNames: names, train: part(300, 1), test: part(100, 2) })
        const net = C.compile(t.graph, data, C.rngFrom(3))
        expect(errorsOf(net)).toEqual([])
        expect([data.raw.H, data.raw.W, data.classes, net.outputLoss]).toEqual([14, 14, 10, 'softmax'])
        const out = t.graph.nodes.find((n: any) => n.type === 'output')
        expect(t.graph.edges.filter((e: any) => e.to === out.id).map((e: any) => t.graph.nodes.find((n: any) => n.id === e.from).cfg.label)).toEqual(names)
        expect(net.follows.length).toBe(12)
        const tr = new C.Trainer(1), before = tr.evaluate(net, data)
        for (let i = 0; i < 150; i++) expect(Number.isFinite(tr.step(net, data, t.train))).toBe(true)
        const after = tr.evaluate(net, data)
        expect(after.train).toBeLessThan(before.train * 0.6)
        expect(after.testAcc).toBeGreaterThan(0.5)
    }, 30000)

    it('learns more about digits without labels than an encoder that stays random', () => {
        const probe = (weight: number) => {
            const { data, net, train, graph } = build(weight)
            expect(errorsOf(net)).toEqual([])
            const conv = graph.edges.find((e: any) => e.params.k && e.to === graph.nodes.find((n: any) => n.type === 'conv').id).params.k.data
            const before = [...conv], tr = new C.Trainer(1)
            for (let i = 0; i < 1200; i++) tr.step(net, data, train)
            return { acc: tr.evaluate(net, data).testAcc, moved: before.some((v, i) => v !== conv[i]) }
        }
        const jepa = probe(1), random = probe(0)
        expect([jepa.moved, random.moved]).toEqual([true, false])
        expect(jepa.acc).toBeGreaterThan(0.85)
        expect(jepa.acc).toBeGreaterThan(random.acc + 0.05)
    }, 60000)
})

describe('resizing a picture', () => {
    const at = (t: any, r: number, c: number) => t.data[r * t.shape[2] + c]

    it('has the right gradient, smaller and larger, for every fit', () => {
        const img = Array.from({ length: 2 * 5 * 7 }, (_, i) => Math.sin(i * 1.3))
        for (const fit of ['fit', 'crop', 'stretch']) for (const [H, W] of [[3, 3], [8, 6], [5, 7]]) gradCheck((x: any) => C.resizeMap(x, H, W, fit), [img], [[2, 5, 7]])
    })

    it('averages when it shrinks, keeps flat areas flat, and pads or cuts to keep proportions', () => {
        const flat = C.tensor(new Array(20 * 40).fill(0.6), [1, 20, 40])
        for (const fit of ['stretch', 'crop']) for (const v of C.resizeMap(flat, 8, 8, fit).data) expect(v).toBeCloseTo(0.6, 9)
        // Twice as wide as high: padded above and below.
        const padded = C.resizeMap(flat, 8, 8, 'fit')
        expect([at(padded, 0, 4), at(padded, 1, 4), at(padded, 2, 4), at(padded, 5, 4), at(padded, 6, 4)].map((v) => +v.toFixed(9))).toEqual([0, 0, 0.6, 0.6, 0])
        // One-pixel stripes average to grey instead of vanishing.
        const stripes = C.resizeMap(C.tensor(Array.from({ length: 32 * 32 }, (_, i) => i % 2), [1, 32, 32]), 8, 8, 'stretch')
        for (const v of stripes.data) expect(Math.abs(v - 0.5)).toBeLessThan(0.07)
        // Cut: the left and right quarters are gone.
        const sides = C.tensor(Array.from({ length: 16 * 32 }, (_, i) => (i % 32 < 6 || i % 32 >= 26 ? 1 : 0)), [1, 16, 32])
        expect(Math.max(...C.resizeMap(sides, 8, 8, 'crop').data)).toBe(0)
        expect(Math.max(...C.resizeMap(sides, 8, 8, 'fit').data)).toBe(1)
    })

    // Image → (Resize) → a neuron per class → output.
    const network = (size: string | null) => {
        const g: any = { nodes: [], edges: [] }
        const add = (type: string, cfg = {}) => { const n = { id: `n${g.nodes.length + 1}`, type, x: 0, y: 0, cfg: C.defaultCfg(type, cfg), params: {} as any }; g.nodes.push(n); return n }
        const link = (from: any, to: any) => g.edges.push({ id: `e${g.edges.length + 1}`, from: from.id, to: to.id, fn: 'linear', cfg: {}, params: {} })
        const inp = add('input', { feature: 'image' }), rz = size ? add('resize', { size, fit: 'fit' }) : null
        const cells = [0, 1, 2].map(() => add('neuron', { act: 'linear' })), out = add('output')
        if (rz) link(inp, rz)
        for (const c of cells) { link(rz || inp, c); link(c, out) }
        return { g, inp, rz, out }
    }

    it('lets a picture of any size in through a Resize node; without one it is resized first', () => {
        const data = C.makeData({ problem: 'image', dataset: 'shapes', n: 60, seed: 7 })
        const pic = { H: 40, W: 40, data: Float32Array.from({ length: 1600 }, (_, i) => (i % 40) / 40) }
        for (const size of [null, 'input']) {
            const { g, inp, rz } = network(size), net = C.compile(g, data, C.rngFrom(3))
            expect([...net.info].filter(([, v]: any) => v.error)).toEqual([])
            expect(net.anySize.has(inp.id)).toBe(!!size)
            const res = net.run(C.imageBatch(data, net, pic, 'fit'))
            expect(res.outs.get(inp.id).shape).toEqual(size ? [1, 40, 40] : [1, 8, 8])
            if (rz) expect(res.outs.get(rz.id).shape).toEqual([1, 8, 8])
            const p = C.readPrediction(net, data, res)
            expect(p.probs.length).toBe(3)
            expect(p.probs.reduce((a: number, b: number) => a + b, 0)).toBeCloseTo(1, 9)
            expect(p.probs[p.best]).toBe(Math.max(...p.probs))
        }
    })
})

describe('data loaders', () => {
    it('runs every example: a list, a window of a signal, an image, the rows of a file', async () => {
        const make = async (id: string, files: any[] = []) => C.makeData({ problem: 'code', dataset: 'loader', seed: 7 }, await runLoader(loaderCode(id), files))
        const rings = await make('rings')
        expect([rings.N, rings.kind, rings.task, rings.classNames, rings.features]).toEqual([600, 'table', 'classify', ['lying', 'standing'], ['x1', 'x2', 'x3']])
        const signal = await make('signal')
        expect([signal.task, signal.features.length, signal.raw.K]).toEqual(['regression', 16, 16])
        const images = await make('images')
        expect([images.kind, images.raw.H, images.raw.W, images.classNames]).toEqual(['image', 16, 16, ['disc', 'square']])
        const csv = await make('csv', [{ name: 'p.csv', bytes: bytes('a,b,kind\n' + Array.from({ length: 12 }, (_, i) => `${i},${i * 2},${i % 2 ? 'odd' : 'even'}`).join('\n')) }])
        expect([csv.N, csv.features.length, csv.classNames]).toEqual([12, 2, ['even', 'odd']])
    })

    it('gives the same items for the same seed, and stops at null without a length', async () => {
        const [a, b, c] = await Promise.all([runLoader(loaderCode('rings')), runLoader(loaderCode('rings')), runLoader(loaderCode('rings'), [], 8)])
        expect(a.x).toEqual(b.x)
        expect(a.x).not.toEqual(c.x)
        const open = await runLoader('class A extends Dataset { index(i) { return i < 9 ? [i, i % 2 ? "b" : "a"] : null } }')
        expect([open.n, open.shape, open.y[1]]).toEqual([9, [], 'b'])
        const none = C.makeData({ problem: 'code', dataset: 'loader' }, await runLoader('class A extends Dataset { init() { this.length = 20 } index(i) { return { x: [i, 1] } } }'))
        expect([none.task, none.N]).toEqual(['none', 20])
    })

    it('says what is wrong and on which line', async () => {
        const fails = async (body: string) => runLoader(body).then(() => 'ran', (e) => e.message)
        expect(await fails('const a = 1')).toMatch(/Write a class/)
        expect(await fails('class A extends Dataset { init( { } }')).toMatch(/SyntaxError/)
        expect(await fails('class A extends Dataset {\n  init() {\n    nope()\n  }\n}')).toMatch(/^line 3: ReferenceError: nope/)
        const item = (x: string) => `class A extends Dataset { init() { this.length = 8 } index(i) { return ${x} } }`
        expect(await fails(item('undefined'))).toMatch(/index\(0\) returns nothing/)
        expect(await fails(item('{ x: "hi", y: 1 }'))).toMatch(/a string/)
        expect(await fails(item('{ x: [1, NaN], y: 1 }'))).toMatch(/every value must be a number/)
        expect(await fails(item('{ x: i ? [1, 2] : [1], y: 1 }'))).toMatch(/needs the same shape/)
        expect(await fails(item('{ x: [this.text("no.csv")], y: 1 }'))).toMatch(/no file no\.csv/)
        expect(await fails('class A extends Dataset { init() { this.length = -1 } }')).toMatch(/this\.length is -1/)
    })

    it('believes nothing the sandbox sends back', () => {
        const ok = { ok: true, n: 2, shape: [2], x: Float32Array.of(1, 2, 3, 4).buffer, y: ['a', 'b'], logs: ['hi', 5, {}], cut: 0, ms: 3 }
        expect(S.readOutcome(ok)).toMatchObject({ n: 2, shape: [2], y: ['a', 'b'], logs: ['hi'] })
        const bad: any[] = [
            { n: 3 }, { n: 1e9 }, { n: '2' }, { shape: [2, 2, 2] }, { shape: [-1] }, { shape: 'x' }, { shape: [1e9] }, { x: 'abc' }, { x: null }, { y: ['a'] }, { y: 'ab' }, { y: [{}, 1] },
            { x: Float32Array.of(1, 2, 3, Infinity).buffer },
        ]
        for (const b of bad) expect(() => S.readOutcome({ ...ok, ...b }), JSON.stringify(b)).toThrow()
        for (const b of [null, 5, {}, { ok: false }, { ok: 'yes' }]) expect(() => S.readOutcome(b)).toThrow()
        expect(() => S.readOutcome({ ok: false, error: 'x'.repeat(9999), line: '<b>' })).toThrow(/^x{500}$/)
    })

    it('wants enough items, and images of a size it can use', async () => {
        const make = (n: number, x: string) => runLoader(`class A extends Dataset { init() { this.length = ${n} } index(i) { return { x: ${x}, y: i % 2 ? "a" : "b" } } }`).then((s) => C.makeData({ problem: 'code', dataset: 'loader' }, s))
        await expect(make(3, '[i]')).rejects.toThrow(/only 3 items: 4 at least/)
        await expect(make(8, '[[1, 2, 3]]')).rejects.toThrow(/1×3/)
        // Pixels from 0 to 255 are scaled to 0–1.
        expect((await make(8, '[[0, 255], [128, 64]]')).raw.scale).toBeCloseTo(1 / 255, 9)
    })

    it('keeps the code and the files in a saved network, capped, and only absolute paths', () => {
        const g = C.readGraph({ nodes: [{ id: 'n1', type: 'loader', cfg: { code: 'x'.repeat(30000), files: ['/a.csv', 'b.csv', 5, ...Array.from({ length: 20 }, (_, i) => `/f${i}`)] } }], edges: [] })
        expect(g.nodes[0].cfg.code.length).toBe(20000)
        expect(g.nodes[0].cfg.files.slice(0, 2)).toEqual(['/a.csv', '/f0'])
        expect(g.nodes[0].cfg.files.length).toBe(8)
    })
})

describe('trying a network on typed values', () => {
    it('fills the fields from a sample and gives back that very sample', () => {
        for (const cfg of [{ problem: 'regression', dataset: 'sine' }, { problem: 'classify', dataset: 'circle' }, { problem: 'table', dataset: 'fruit' }, { problem: 'table', dataset: 'prices' }]) {
            const data = C.makeData({ ...cfg, seed: 7, n: 80 }), fields = C.tryFields(data)
            for (const i of [0, 5, 40]) {
                const values = C.sampleValues(data, i)
                expect(fields.every((f: any) => f.key in values)).toBe(true)
                const one = C.tryBatch(data, values), many = C.batchOf(data, Int32Array.of(i))
                for (const id of data.features) expect(one.feature(id).data[0], `${data.dataset} ${id}`).toBeCloseTo(many.feature(id).data[0], 6)
            }
        }
    })

    it("offers a text column's own values, and nothing to type for pictures and text", () => {
        const rows = Array.from({ length: 30 }, (_, i) => [i, ['red', 'green', 'blue'][i % 3], i * 2])
        const data = C.makeData({ problem: 'table', dataset: 'file', target: 'price', task: 'regression' }, C.tableFromRows([['size', 'color', 'price'], ...rows], 't'))
        const fields = C.tryFields(data)
        expect(fields.map((f: any) => [f.key, f.cats && [...f.cats].sort()])).toEqual([['size', undefined], ['color', ['blue', 'green', 'red']]])
        expect(C.tryFields(C.makeData({ problem: 'image', dataset: 'bars' }))).toBeNull()
        expect(C.tryFields(C.makeData({ problem: 'text', dataset: 'verse' }))).toBeNull()
    })

    it("answers in the data's own units", () => {
        const built = C.buildTemplate('line'), data = C.makeData({ ...built.data, noise: 0 }), net = C.compile(built.graph, data, C.rngFrom(3)), tr = new C.Trainer(1)
        for (let i = 0; i < 2500; i++) tr.step(net, data, { ...built.train, lr: 0.05 })
        const say = (x: any) => C.readPrediction(net, data, net.run(C.tryBatch(data, { x }))).values[0].value
        for (const x of [-2, 0.5, 2]) expect(say(String(x))).toBeCloseTo(data.truth(x), 1)
        expect(say('')).toBeCloseTo(data.truth(0), 1)
    })
})

describe('a latent space in 3-D', () => {
    // Points spread 5, 2 and 0.5 along three known directions of a 6-number space.
    const rng = C.rngFrom(5), dirs = [[1, 1, 0, 0, 0, 0], [0, 0, 1, -1, 0, 0], [0, 0, 0, 0, 1, 0]].map((v) => v.map((x) => x / Math.hypot(...v)))
    const cloud = (n: number, spread: number[]) => {
        const X = new Float64Array(n * 6)
        for (let i = 0; i < n; i++) dirs.forEach((d, k) => { const s = rng.normal() * spread[k]; d.forEach((v, j) => { X[i * 6 + j] += s * v + (k ? 0 : 3) }) })
        return X
    }

    it('finds the directions of the largest spread, in order, and their shares', () => {
        const X = cloud(400, [5, 2, 0.5]), r = C.pca(X, 400, 6)
        dirs.forEach((d, k) => expect(Math.abs(d.reduce((s, v, j) => s + v * r.comps[k][j], 0))).toBeGreaterThan(0.99))
        expect(r.share[0] + r.share[1] + r.share[2]).toBeCloseTo(1, 6)
        expect(r.share[0]).toBeGreaterThan(r.share[1])
        expect(r.share[1]).toBeGreaterThan(r.share[2])
        expect(r.scores.length).toBe(1200)
        expect(Math.abs(r.scores.filter((_: number, i: number) => i % 3 === 0).reduce((a: number, b: number) => a + b, 0) / 400)).toBeLessThan(1e-9)
    })

    it('keeps facing the same way when the points move a little', () => {
        const X = cloud(300, [5, 2, 0.5]), a = C.pca(X, 300, 6), moved = X.map((v) => v + 0.01 * rng.normal())
        const flipped = a.comps.map((c: any) => c.map((v: number) => -v)), b = C.pca(moved, 300, 6, 3, flipped)
        for (let k = 0; k < 3; k++) expect(b.comps[k].reduce((s: number, v: number, j: number) => s + v * flipped[k][j], 0)).toBeGreaterThan(0.99)
    })

    it('copes with one number, identical points and very few of them', () => {
        const one = C.pca(Float64Array.of(1, 2, 3, 4), 4, 1)
        expect([one.comps.length, one.share[0]]).toEqual([1, 1])
        const same = C.pca(new Float64Array(30).fill(2), 10, 3)
        expect([...same.share, ...same.scores].every((v) => v === 0)).toBe(true)
        expect(C.pca(Float64Array.of(1, 2, 3, 4, 5, 6), 2, 3).comps.length).toBe(1)
    })

    it('reads any node: numbers, maps, several together, a point per character', () => {
        const values = (id: string, pick: (g: any, net: any) => string[]) => {
            const built = C.buildTemplate(id), data = C.makeData({ ...built.data, seed: 7 }), net = C.compile(built.graph, data, C.rngFrom(3))
            const batch = C.latentBatch(data), res = net.run(batch), L = C.latentOf(net, res, pick(built.graph, net), batch.B)
            return { L, B: batch.B, data }
        }
        const type = (t: string) => (g: any) => g.nodes.filter((n: any) => n.type === t).map((n: any) => n.id)
        const layer = values('mlp-circle', (g) => type('neuron')(g).slice(0, 3))
        expect([layer.L.n, layer.L.d]).toEqual([layer.B, 3])
        const maps = values('digits', (g) => type('conv')(g).slice(0, 2))
        expect([maps.L.n, maps.L.d, maps.L.full]).toEqual([maps.B, 128, 128])
        const text = values('tiny-gpt', (g) => type('attention')(g).slice(0, 1))
        expect(text.L.n).toBe(text.B * text.data.T)
        expect(text.L.n).toBeLessThanOrEqual(400)
        // The output gives what it predicts: a chance per class, or one number.
        expect(values('mlp-circle', (_g, net) => [net.output]).L.d).toBe(2)
        expect(values('line', (_g, net) => [net.output]).L.d).toBe(1)
        const chances = values('digits', (_g, net) => [net.output]).L
        expect(chances.d).toBe(5)
        for (let i = 0; i < chances.n; i += 50) expect(chances.X.slice(i * 5, i * 5 + 5).reduce((a: number, b: number) => a + b, 0)).toBeCloseTo(1, 9)
    })

    it('flattens exactly the nodes it is given: as many numbers as they have together', () => {
        const built = C.buildTemplate('digits'), data = C.makeData({ ...built.data, seed: 7 }), net = C.compile(built.graph, data, C.rngFrom(3))
        const batch = C.latentBatch(data), res = net.run(batch), ids = (t: string) => built.graph.nodes.filter((n: any) => n.type === t).map((n: any) => n.id)
        const [conv] = ids('conv'), [pool] = ids('pool'), [d0, d1] = ids('neuron'), size = (...of: string[]) => { const L = C.latentOf(net, res, of, batch.B); return [L.full, L.d, L.parts.map((p: any) => p.d)] }
        expect(size(d0)).toEqual([1, 1, [1]])
        expect(size(d0, d1)).toEqual([2, 2, [1, 1]])
        expect(size(conv)).toEqual([64, 64, [64]])
        expect(size(d0, conv, pool)).toEqual([81, 81, [1, 64, 16]])
        const L = C.latentOf(net, res, [d0, conv], batch.B), map = res.outs.get(conv), one = res.outs.get(d0)
        for (const i of [0, 7]) { expect(L.X[i * 65]).toBe(one.data[i]); expect(L.X[i * 65 + 5]).toBe(map.data[i * 64 + 4]) }
    })

    it('draws up to three numbers as they are and only more by PCA', () => {
        const of = (d: number, n = 50) => ({ n, d, X: Float64Array.from({ length: n * d }, (_, i) => 10 * (i % d) + rng.normal() * (1 + (i % d))) })
        for (const d of [1, 2, 3]) {
            const lat = of(d), s = C.latentSpace(lat)
            expect([s.raw, s.comps, s.scores.length]).toEqual([true, null, 150])
            for (let i = 0; i < lat.n; i++) for (let j = 0; j < 3; j++) expect(s.scores[i * 3 + j]).toBeCloseTo(j < d ? lat.X[i * d + j] - s.mid[j] : 0, 12)
            // In the middle: as far to one side as to the other.
            const xs = Array.from({ length: lat.n }, (_, i) => s.scores[i * 3])
            expect(Math.max(...xs)).toBeCloseTo(-Math.min(...xs), 9)
        }
        const four = C.latentSpace(of(4))
        expect([four.raw, four.comps.length]).toEqual([false, 3])
    })
})
