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
    const trains = (t: any, steps: number, factor: number, acc: number) => {
        const built = C.buildTemplate(t.id)
        const data = C.makeData({ ...built.data, seed: 7 })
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
        for (const t of local.filter((x: any) => x.data.problem !== 'text')) trains(t, 1200, 0.5, 0.9)
    })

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
