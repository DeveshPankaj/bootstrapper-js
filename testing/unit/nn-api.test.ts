// Neural Network Builder's interface for other apps (docs/public/mount/opt/apps/nn-builder/api.js)
// and the parts of core.js it stands on: rows an app feeds (LiveData), schemas, row encoding,
// several outputs with weights, the generated networks; plus Agent Arcade's games (games.js).
// All three are CommonJS files the apps load through execString, so they're evaluated that way.
import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'

const load = (rel: string) => {
    const mod: any = { exports: {} }
    new Function('module', 'exports', fs.readFileSync(path.resolve(__dirname, '../..', rel), 'utf8'))(mod, mod.exports)
    return mod.exports
}
const C = load('docs/public/mount/opt/apps/nn-builder/core.js')
const { createApi } = load('docs/public/mount/opt/apps/nn-builder/api.js')
const G = load('docs/public/mount/opt/apps/agent-arcade/games.js')

// A file system in memory, with the calls api.js makes.
function memFs() {
    const files = new Map<string, string>()
    return {
        files,
        existsSync: (p: string) => files.has(p) || [...files.keys()].some((k) => k.startsWith(p + '/')),
        mkdirSync: () => {},
        writeFileSync: (p: string, s: string) => { files.set(p, String(s)) },
        readFileSync: (p: string) => { if (!files.has(p)) throw new Error(`ENOENT ${p}`); return files.get(p) },
        statSync: (p: string) => ({ size: (files.get(p) || '').length }),
    }
}
const policy = {
    normalizePath: (p: string) => p.replace(/\/+/g, '/'),
    isKernelOwned: (p: string) => /^\/(etc|opt|bin|usr|boot)(\/|$)/.test(p),
}
const makeApi = (extra: any = {}) => createApi(C, { fs: memFs(), pathPolicy: policy, now: () => performance.now(), yieldTask: () => new Promise((r) => setImmediate(r)), ...extra })

describe('several outputs, with weights', () => {
    it('mseMulti has the gradient of its definition, and weight 0 leaves a term out', () => {
        const preds = [[0.3, -1.2, 2], [1.1, 0.4, -0.6]], targets = [Float64Array.of(1, 0, 1), Float64Array.of(-1, 2, 0)]
        const weights = [Float64Array.of(1, 0, 2), Float64Array.of(0, 1, 1)]
        const value = (ps: number[][]) => {
            let s = 0, n = 0
            ps.forEach((p, j) => p.forEach((v, i) => { const w = weights[j][i]; s += w * (v - targets[j][i]) ** 2; n += w }))
            return s / n
        }
        const ts = preds.map((d) => { const t = C.tensor(d); t.rg = true; return t })
        const { value: loss, tape } = C.record(() => C.mseMulti(ts, targets, weights))
        expect(loss.data[0]).toBeCloseTo(value(preds), 12)
        C.backward(loss, tape)
        preds.forEach((p, j) => p.forEach((_, i) => {
            const h = 1e-6, plus = preds.map((q) => q.slice()), minus = preds.map((q) => q.slice())
            plus[j][i] += h; minus[j][i] -= h
            expect(ts[j].grad[i]).toBeCloseTo((value(plus) - value(minus)) / (2 * h), 6)
        }))
        expect(ts[0].grad[1]).toBe(0)
        expect(ts[1].grad[0]).toBe(0)
    })

    it('a regression with two outputs needs two connections, in order, and learns both', () => {
        const data = new C.LiveData({ task: 'regression', columns: [{ col: 'a' }, { col: 'b' }], outputs: [{ name: 'sum' }, { name: 'product' }] })
        const rng = C.rngFrom(3)
        for (let i = 0; i < 500; i++) { const a = rng.range(-1, 1), b = rng.range(-1, 1); data.put(C.encodeRow(data, { a, b }), C.encodeTarget(data, [a + b, a * b])) }
        data.sync()
        const graph = C.appGraph(data, { hidden: [10], activation: 'tanh' })
        const net = C.compile(graph, data, C.rngFrom(1))
        expect(net.outputLoss).toBe('mse')
        const broken = C.compile({ nodes: graph.nodes, edges: graph.edges.filter((e: any) => !(e.to === net.output && e === graph.edges.filter((x: any) => x.to === net.output)[1])) }, data, C.rngFrom(1))
        expect(broken.output).toBe(null)
        expect(broken.info.get(net.output).error).toMatch(/Connect 2 nodes, one per output \(sum, product\)/)
        const tr = new C.Trainer(1)
        for (let i = 0; i < 1200; i++) tr.step(net, data, { ...C.DEFAULT_TRAIN, lr: 0.01, batch: 32 })
        expect(tr.evaluate(net, data).test).toBeLessThan(0.01)
    })

    it('a batch made by hand trains with stepBatch; an empty dataset has nothing to train', () => {
        const data = new C.LiveData({ task: 'regression', columns: [{ col: 'x' }], outputs: [{ name: 'p' }, { name: 'q' }] })
        const net = C.compile(C.appGraph(data, { hidden: [] }), data, C.rngFrom(2))
        const tr = new C.Trainer(2)
        expect(tr.step(net, data, C.DEFAULT_TRAIN)).toBe(null)
        const batch = C.rowsBatch(data, [Float64Array.of(1), Float64Array.of(-1)], { ys: [Float64Array.of(3, 0), Float64Array.of(0, -3)], ws: [Float64Array.of(1, 0), Float64Array.of(0, 1)] })
        const first = tr.stepBatch(net, batch, { ...C.DEFAULT_TRAIN, lr: 0.05 })
        for (let i = 0; i < 300; i++) tr.stepBatch(net, batch, { ...C.DEFAULT_TRAIN, lr: 0.05 })
        expect(tr.stepBatch(net, batch, { ...C.DEFAULT_TRAIN, lr: 0.05 })).toBeLessThan(first * 0.01)
        expect(tr.steps).toBe(302)
    })
})

describe('rows an app feeds (LiveData)', () => {
    const schema = { task: 'regression', columns: [{ col: 'a' }], outputs: [{ name: 'y' }] }

    it('splits every fifth row off for testing at 80%, and keeps the split', () => {
        const d = new C.LiveData(schema)
        for (let i = 0; i < 20; i++) d.put(Float64Array.of(i), Float64Array.of(i))
        d.sync()
        expect(Array.from(d.test)).toEqual([4, 9, 14, 19])
        expect(d.train.length).toBe(16)
        expect(d.N).toBe(20)
        const all = new C.LiveData(schema, { trainPct: 100 })
        for (let i = 0; i < 10; i++) all.put(Float64Array.of(i), Float64Array.of(i))
        all.sync()
        expect(all.test.length).toBe(0)
        expect(all.put(Float64Array.of(1), Float64Array.of(1), 'test')).toBe(10)
    })

    it('past maxRows, a new row replaces the oldest', () => {
        const d = new C.LiveData(schema, { maxRows: 5 })
        for (let i = 0; i < 12; i++) d.put(Float64Array.of(i), Float64Array.of(i * 10))
        d.sync()
        expect(d.N).toBe(5)
        expect(d.added).toBe(12)
        expect(Array.from(d.raw.cols[0].subarray(0, 5))).toEqual([10, 11, 7, 8, 9])
        expect(Array.from(d.y.subarray(0, 5))).toEqual([100, 110, 70, 80, 90])
        d.clear()
        expect([d.N, d.train.length, d.test.length]).toEqual([0, 0, 0])
    })

    it('classes keep labels and y together', () => {
        const d = new C.LiveData({ task: 'classify', columns: [{ col: 'x' }], classNames: ['no', 'yes'] })
        d.put(Float64Array.of(0.5), C.encodeTarget(d, 'yes'))
        d.put(Float64Array.of(-0.5), C.encodeTarget(d, 0))
        d.sync()
        expect(Array.from(d.labels.subarray(0, 2))).toEqual([1, 0])
        expect(Array.from(d.y.subarray(0, 2))).toEqual([1, 0])
    })
})

describe('schemas and encoding', () => {
    it('readSchema checks names, counts and numbers', () => {
        expect(() => C.readSchema(null)).toThrow(/No model description/)
        expect(() => C.readSchema({ columns: [] })).toThrow(/at least one input/)
        expect(() => C.readSchema({ columns: [{ col: 'a' }, { col: 'a' }], outputs: [{ name: 'y' }] })).toThrow(/listed twice/)
        expect(() => C.readSchema({ columns: [{ col: 'a' }], outputs: [] })).toThrow(/at least one output/)
        expect(() => C.readSchema({ task: 'classify', columns: [{ col: 'a' }], classNames: ['one'] })).toThrow(/two classes/)
        expect(() => C.readSchema({ task: 'classify', columns: [{ col: 'a' }], classNames: ['x', 'x'] })).toThrow(/same name/)
        expect(() => C.readSchema({ columns: Array.from({ length: 65 }, (_, i) => ({ col: `c${i}` })), outputs: [{ name: 'y' }] })).toThrow(/at most 64 inputs/)
        const s = C.readSchema({ columns: [{ col: 'x', mean: 'no', sd: -2 }, { col: 'color', cat: 'red' }, { col: 'color', cat: 'blue' }], outputs: [{ name: 'y', mean: 5, sd: 2 }] })
        expect(s.columns[0]).toMatchObject({ col: 'x', mean: 0, sd: 1, at: 0 })
        expect(s.columns[0].id).not.toBe('x') // a built-in feature's id is never reused
        expect(s.inputs).toEqual(['x', 'color'])
        expect(s.columns[2].at).toBe(1)
        expect(C.readSchema(C.writeSchema(new C.LiveData(s)))).toEqual(s)
    })

    it('a table remembers each feature’s column and category, so a raw row can be encoded again', () => {
        const src = { name: 't', columns: [{ name: 'size', values: ['1', '2', '3', '4', '5', '6'] }, { name: 'color', values: ['red', 'blue', 'red', 'blue', 'red', 'green'] }, { name: 'price', values: ['10', '20', '30', '40', '50', '60'] }] }
        const data = C.makeData({ problem: 'table', dataset: 'file', target: 'price', task: 'regression', trainPct: 80 }, src)
        expect(data.columns.map((c: any) => [c.col, c.cat ?? null])).toEqual([['size', null], ['color', 'red'], ['color', 'blue'], ['color', 'green']])
        const s = C.writeSchema(data)
        expect(s.outputs[0].name).toBe('price')
        const live = new C.LiveData(s)
        const x = C.encodeRow(live, { size: 3, color: 'blue' })
        expect(x[0]).toBeCloseTo((3 - data.columns[0].mean) / data.columns[0].sd, 12)
        expect(Array.from(x.subarray(1))).toEqual([0, 1, 0])
        expect(Array.from(C.encodeRow(live, [null, 'purple']))).toEqual([0, 0, 0, 0])
    })

    it('encodeRow takes objects, arrays, true / false; encodeTarget takes names before indexes', () => {
        const d = new C.LiveData({ task: 'regression', columns: [{ col: 'a', mean: 10, sd: 5 }, { col: 'on' }], outputs: [{ name: 'u', mean: 1, sd: 2 }, { name: 'v' }] })
        expect(Array.from(C.encodeRow(d, { a: 20, on: true }))).toEqual([2, 1])
        expect(Array.from(C.encodeRow(d, [0, false]))).toEqual([-2, 0])
        expect(Array.from(C.encodeRow(d, { a: '', on: 'x' }))).toEqual([0, 0])
        expect(Array.from(C.encodeTarget(d, [5, 1]))).toEqual([2, 1])
        expect(Array.from(C.encodeTarget(d, { u: 1, v: -1 }))).toEqual([0, -1])
        expect(() => C.encodeTarget(d, { u: 1 })).toThrow(/v is missing/)
        const k = new C.LiveData({ task: 'classify', columns: [{ col: 'a' }], classNames: ['2', '0', 'cat'] })
        expect(C.encodeTarget(k, 2)).toBe(0) // the class named "2", not index 2
        expect(C.encodeTarget(k, 'cat')).toBe(2)
        expect(C.encodeTarget(k, 1)).toBe(1) // no class "1": an index
        expect(() => C.encodeTarget(k, 'dog')).toThrow(/isn't one of the classes/)
    })

    it('appGraph builds the layers asked for, names the outputs and refuses huge networks', () => {
        const d = new C.LiveData({ task: 'classify', columns: [{ col: 'a' }, { col: 'b' }, { col: 'c' }], classNames: ['left', 'stay', 'right'] })
        const g = C.appGraph(d, { hidden: [4, 5], activation: 'relu' })
        const count = (t: string) => g.nodes.filter((n: any) => n.type === t).length
        expect([count('input'), count('neuron'), count('output')]).toEqual([3, 4 + 5 + 3, 1])
        expect(g.edges.length).toBe(3 * 4 + 4 * 5 + 5 * 3 + 3)
        expect(g.nodes.filter((n: any) => n.cfg.label).map((n: any) => n.cfg.label)).toEqual(['left', 'stay', 'right'])
        expect(C.compile(g, d, C.rngFrom(1)).outputLoss).toBe('softmax')
        expect(C.appGraph(d, { hidden: [] }).edges.length).toBe(3 * 3 + 3)
        const wide = new C.LiveData({ columns: Array.from({ length: 64 }, (_, i) => ({ col: `c${i}` })), outputs: [{ name: 'y' }] })
        expect(() => C.appGraph(wide, { hidden: [64, 64] })).toThrow(/too large/)
    })

    it('cloneGraph copies parameters; copyParams refreshes a copy until the graphs differ', () => {
        const d = new C.LiveData({ columns: [{ col: 'a' }], outputs: [{ name: 'y' }] })
        const g = C.appGraph(d, { hidden: [3] })
        C.compile(g, d, C.rngFrom(4))
        const copy = C.cloneGraph(g)
        const w = (graph: any) => graph.edges[0].params.w.data
        expect(w(copy)).not.toBe(w(g))
        w(g)[0] = 42
        expect(w(copy)[0]).not.toBe(42)
        expect(C.copyParams(g, copy)).toBe(true)
        expect(w(copy)[0]).toBe(42)
        copy.edges.pop() // into the output: no parameters
        expect(C.copyParams(g, copy)).toBe(true)
        copy.edges.shift()
        expect(C.copyParams(g, copy)).toBe(false)
    })
})

describe('nn.api models', () => {
    it('learns a regression from rows, scaling inputs and target from them', async () => {
        const nn = makeApi().forApp('Test')
        const m = nn.create({ name: 'Prices', inputs: ['area', 'rooms'], outputs: ['price'], hidden: [8], seed: 3 })
        const rng = C.rngFrom(5), rows = []
        for (let i = 0; i < 400; i++) { const area = 40 + rng() * 160, rooms = 1 + Math.floor(rng() * 5); rows.push({ area, rooms, price: 1000 * area + 20000 * rooms }) }
        expect(m.add(rows)).toBe(400)
        const r = await m.fit({ epochs: 40 })
        expect(r.rmse).toBeLessThan(4000)
        expect(m.data.columns[0].mean).toBeGreaterThan(100) // scaled from the rows
        expect(m.predict({ area: 100, rooms: 3 })).toBeGreaterThan(150000)
        expect(m.predict({ area: 100, rooms: 3 })).toBeLessThan(170000)
        const two = m.predict([[50, 1], { area: 150, rooms: 4 }])
        expect(two.length).toBe(2)
        expect(two[1]).toBeGreaterThan(two[0])
        expect(m.evaluate([{ area: 100, rooms: 3, price: 160000 }]).rmse).toBeLessThan(8000)
    })

    it('classifies by class name, with probabilities', async () => {
        const nn = makeApi().forApp('Test')
        const m = nn.create({ inputs: [{ name: 'x', min: -2, max: 2 }, { name: 'y', min: -2, max: 2 }], classes: ['in', 'out'], target: 'where', hidden: [8], seed: 1, train: { lr: 0.03 } })
        const rng = C.rngFrom(9)
        for (let i = 0; i < 600; i++) { const x = rng.range(-2, 2), y = rng.range(-2, 2); m.add({ x, y, where: x * x + y * y < 1.5 ? 'in' : 'out' }) }
        const r = await m.fit({ epochs: 40 })
        expect(r.accuracy).toBeGreaterThan(0.9)
        const p = m.predict({ x: 0, y: 0 })
        expect(p.label).toBe('in')
        expect(p.index).toBe(0)
        expect(p.probs[0] + p.probs[1]).toBeCloseTo(1, 9)
        expect(m.predict([1.9, 1.9]).label).toBe('out')
        expect(m.outputs).toEqual(['in', 'out'])
    })

    it('trainOn learns from rows it doesn’t keep', () => {
        const m = makeApi().forApp('Test').create({ inputs: [{ name: 'x', min: -1, max: 1 }], outputs: [{ name: 'y', min: -3, max: 3 }], hidden: [], seed: 2, train: { lr: 0.05 } })
        const first = m.trainOn([[-1], [0], [1]], [-2, 1, 4])
        for (let i = 0; i < 400; i++) m.trainOn([[-1], [0], [1]], [-2, 1, 4])
        expect(m.trainOn([[-1], [0], [1]], [-2, 1, 4])).toBeLessThan(first / 100)
        expect(m.predict(0.5)).toBeCloseTo(2.5, 1)
        expect(m.rows).toBe(0)
    })

    it('reports mistakes with messages', async () => {
        const nn = makeApi().forApp('Test')
        const m = nn.create({ inputs: ['a', 'b'], outputs: ['y'] })
        expect(() => m.predict({ a: 1 })).toThrow('The row has no b')
        expect(() => m.predict([1])).toThrow(/lists 2 inputs \(a, b\); this one has 1 value/)
        expect(() => m.add({ a: 1, b: 2 })).toThrow('The row has no y')
        expect(() => m.add([{ a: 1, b: 2 }], [1, 2])).toThrow(/1 row but 2 targets/)
        expect(() => m.add({ a: 1, b: 2 }, 'many')).toThrow(/isn't a number/)
        await expect(m.fit()).rejects.toThrow(/No rows/)
        expect(() => nn.create({ inputs: ['a'], activation: 'magic' })).toThrow(/activation must be one of/)
        expect(() => nn.create({ inputs: ['a'], hidden: [0] })).toThrow(/hidden/)
        expect(() => nn.create({ inputs: ['a'], classes: ['x'] })).toThrow(/two classes/)
        expect(() => nn.create({ inputs: [{ name: 'a', min: 2, max: 1 }] })).toThrow(/min below max/)
        expect(() => nn.create({ inputs: ['a'], train: { lr: -1 } })).toThrow(/lr must be/)
        m.dispose()
        expect(() => m.predict([1, 2])).toThrow(/disposed/)
        expect(nn.models()).not.toContain(m)
    })

    it('a table becomes a model that encodes raw rows, categories included', async () => {
        const rng = C.rngFrom(4), rows: { area: number, city: string, price: number }[] = []
        for (let i = 0; i < 300; i++) { const area = 40 + rng() * 160, city = ['north', 'south'][i % 2]; rows.push({ area, city, price: 1000 * area + (city === 'north' ? 30000 : 0) }) }
        const nn = makeApi().forApp('Test')
        const t = nn.table(rows, { target: 'price', hidden: [8], seed: 2 })
        expect(t.inputs).toEqual(['area', 'city'])
        expect(t.data.features.length).toBe(3)
        expect(t.rows).toBe(300)
        await t.fit({ epochs: 40 })
        const north = t.predict({ area: 100, city: 'north' }), south = t.predict({ area: 100, city: 'south' })
        expect(north - south).toBeGreaterThan(15000)
        expect(() => nn.table(rows, { target: 'nope' })).toThrow(/no column nope/)
    })

    it('saves and loads: same predictions, no kernel-owned paths, only files with a schema', async () => {
        const api = makeApi(), nn = api.forApp('Test')
        const m = nn.create({ inputs: ['a', { name: 'kind', categories: ['p', 'q'] }], classes: ['lo', 'hi'], hidden: [4], seed: 5 })
        m.add([{ a: 1, kind: 'p', class: 'hi' }, { a: -1, kind: 'q', class: 'lo' }, { a: 2, kind: 'q', class: 'hi' }, { a: -2, kind: 'p', class: 'lo' }, { a: 0.5, kind: 'p', class: 'hi' }])
        await m.fit({ steps: 50 })
        const p = await m.save('/home/user1//models/m.nn.json')
        expect(p).toBe('/home/user1/models/m.nn.json')
        const back = await nn.load(p)
        expect(back.kind).toBe('model')
        expect(back.predict({ a: 0.7, kind: 'q' }).probs[1]).toBeCloseTo(m.predict({ a: 0.7, kind: 'q' }).probs[1], 5)
        expect(back.inputs).toEqual(['a', 'kind'])
        await expect(m.save('/etc/m.nn.json')).rejects.toThrow(/belongs to the system/)
        await expect(m.save('relative.json')).rejects.toThrow(/absolute path/)
        await expect(nn.load({ format: 'nn-builder', graph: { nodes: [], edges: [] } })).rejects.toThrow(/no description of its inputs/)
        const json = m.toJSON()
        // opts: how many rows the loaded model keeps (the oldest go first)
        const kept = await nn.load(json, { maxRows: 3 })
        for (let i = 0; i < 5; i++) kept.add({ a: i, kind: 'p' }, i % 2 ? 'hi' : 'lo')
        expect(kept.rows).toBe(3)
        expect((await nn.load(json)).rows).toBe(0)
        json.model.schema.columns = 'nope'
        await expect(nn.load(json)).rejects.toThrow(/at least one input/)
    })

    it('loads a table network saved by the builder (its model.schema), predicting as the builder does', async () => {
        const rng = C.rngFrom(4), rows = []
        for (let i = 0; i < 200; i++) { const area = 40 + rng() * 160, rooms = 1 + (i % 5); rows.push({ area, rooms, price: 1000 * area + 5000 * rooms }) }
        const data = C.makeData({ problem: 'table', dataset: 'file', target: 'price', task: 'regression', trainPct: 80, seed: 7 }, C.parseJSONTable(rows, 'houses'))
        // input nodes by feature id, as the builder's are
        const graph = C.appGraph(new C.LiveData(C.writeSchema(data)), { hidden: [6] })
        const net = C.compile(graph, data, C.rngFrom(2)), trainer = new C.Trainer(3)
        for (let i = 0; i < 400; i++) trainer.step(net, data, { ...C.DEFAULT_TRAIN, lr: 0.01 })
        // what main.js saveFile writes for a table network
        const saved = JSON.parse(JSON.stringify({ format: 'nn-builder', version: 1, graph: C.writeGraph(graph), data: { problem: 'table', dataset: 'file' }, train: C.DEFAULT_TRAIN, model: { name: 'houses', schema: C.writeSchema(data) } }))
        const m = await makeApi().forApp('Test').load(saved)
        const row = { area: 120, rooms: 3 }
        const own = net.run(C.rowsBatch(data, [C.encodeRow(data, row)]), {}).preds[0].data[0] * data.yScale.sd + data.yScale.mean
        expect(m.predict(row)).toBeCloseTo(own, 0)
        expect(m.inputs).toEqual(['area', 'rooms'])
        expect(m.outputs).toEqual(['price'])
    })

    it('size counts neurons, connections and learnable numbers, and follows edits', () => {
        const m = makeApi().forApp('Test').create({ inputs: ['a', 'b'], outputs: ['y'], hidden: [4], seed: 1 })
        expect(m.size).toEqual({ neurons: 5, connections: 13, parameters: 17 })
        const g = C.cloneGraph(m.graph)
        const n = g.nodes.find((x: any) => x.type === 'neuron'), id = C.nextId(g, 'n')
        g.nodes.push({ id, type: 'neuron', x: 0, y: 0, cfg: { ...n.cfg }, params: {} })
        g.edges.push({ id: C.nextId(g, 'e'), from: g.nodes.find((x: any) => x.type === 'input').id, to: id, fn: 'linear', cfg: {}, params: {} })
        m._setGraph(g)
        expect(m.size.neurons).toBe(6)
        expect(m.size.connections).toBe(14)
    })

    it('clone copies the network; events report data, training, changes and disposal', async () => {
        const nn = makeApi().forApp('Test')
        const m = nn.create({ inputs: ['x'], outputs: [{ name: 'y', scale: false }], hidden: [3], seed: 8 })
        const seen: string[] = []
        m.on('data', () => seen.push('data'))
        m.on('train', () => seen.push('train'))
        const offChange = m.on('change', () => seen.push('change'))
        m.on('dispose', () => seen.push('dispose'))
        m.add([[0], [1], [2], [3], [4]], [0, 2, 4, 6, 8])
        await m.fit({ steps: 10 })
        const c = m.clone()
        expect(c.predict(1.5)).toBeCloseTo(m.predict(1.5), 12)
        await m.fit({ steps: 30 })
        expect(c.predict(1.5)).not.toBeCloseTo(m.predict(1.5), 6)
        m.reset()
        offChange()
        m.reset()
        m.dispose()
        expect(seen[0]).toBe('data')
        expect(seen.filter((s) => s === 'change').length).toBe(1)
        expect(seen[seen.length - 1]).toBe('dispose')
        expect(seen).toContain('train')
    })

    it('fit stops when until() says so, and one fit at a time', async () => {
        const m = makeApi().forApp('Test').create({ inputs: ['x'], outputs: ['y'], seed: 1 })
        for (let i = 0; i < 100; i++) m.add({ x: i / 10, y: Math.sin(i / 10) })
        const stop = new AbortController()
        const run = m.fit({ steps: 1e6, budget: 2, signal: stop.signal })
        await expect(m.fit({ steps: 5 })).rejects.toThrow(/already training/)
        stop.abort()
        expect((await run).done).toBeLessThan(1e6)
        const r = await m.fit({ epochs: 1000, budget: 2, until: (p: any) => p.step >= 20 })
        expect(r.done).toBeLessThan(1000 * 13)
    })
})

describe('nn.api agents', () => {
    // A corridor of 6 cells: start in cell 2; cell 5 pays +1, cell 0 costs −1.
    function corridor(agent: any, episodes: number) {
        let wins = 0
        for (let e = 0; e < episodes; e++) {
            let pos = 2
            for (let t = 0; t < 30; t++) {
                const a = agent.act(Array.from({ length: 6 }, (_, i) => (i === pos ? 1 : 0)))
                pos += a === 1 ? 1 : -1
                if (pos === 5) { agent.reward(1, { done: true }); wins++; break }
                if (pos === 0) { agent.reward(-1, { done: true }); break }
                if (t === 29) agent.reward(0, { truncated: true }); else agent.reward(-0.01)
            }
        }
        return wins
    }

    it('learns to walk the right way', () => {
        const nn = makeApi().forApp('Test')
        const agent = nn.agent({ inputs: Array.from({ length: 6 }, (_, i) => ({ name: `cell ${i}`, scale: false })), actions: ['left', 'right'], hidden: [8], seed: 3, warmup: 64, learnEvery: 1, targetSync: 100, epsilon: { start: 1, end: 0.05, steps: 600 }, gamma: 0.9, lr: 0.005 })
        corridor(agent, 250)
        expect(agent.stats.episodes).toBe(250)
        expect(agent.stats.learnSteps).toBeGreaterThan(200)
        agent.training = false
        expect(corridor(agent, 5)).toBe(5)
        const q = agent.q([0, 0, 1, 0, 0, 0])
        expect(q.length).toBe(2)
        expect(q[1]).toBeGreaterThan(q[0])
        expect(agent.epsilon).toBeCloseTo(0.05, 9)
        agent.epsilon = 0.5
        expect(agent.epsilon).toBe(0.5)
        agent.epsilon = null
        expect(agent.actions).toEqual(['left', 'right'])
    })

    it('saves with its settings and steps, and loads as an agent', async () => {
        const api = makeApi(), nn = api.forApp('Test')
        const agent = nn.agent({ inputs: ['a', 'b'], actions: 3, seed: 2, gamma: 0.8, warmup: 10, epsilon: { start: 1, end: 0.1, steps: 100 } })
        for (let i = 0; i < 60; i++) { agent.act([i % 3, 1]); agent.reward(i % 2) }
        agent.endEpisode()
        const path = await agent.save('/home/user1/a.nn.json')
        const back = await nn.load(path)
        expect(back.model.kind).toBe('agent')
        expect(back.cfg.gamma).toBe(0.8)
        expect(back.actions).toEqual(['0', '1', '2'])
        expect(back.stats.steps).toBe(60)
        expect(back.epsilon).toBeCloseTo(agent.epsilon, 12)
        expect(back.q([1, 1])).toEqual(agent.q([1, 1]).map((v: number) => expect.closeTo(v, 5)))
    })

    it('keeps learning when the network is edited (a new target network), and stops when it diverges', () => {
        const nn = makeApi().forApp('Test')
        const agent = nn.agent({ inputs: ['x'], actions: ['a', 'b'], hidden: [4], seed: 4, warmup: 32, targetSync: 10 })
        for (let i = 0; i < 100; i++) { agent.act([Math.sin(i)]); agent.reward(Math.cos(i)) }
        expect(agent.stats.learnSteps).toBeGreaterThan(30)
        const g = agent.model.graph
        g.edges.pop() // the builder removes a connection
        agent.model._setGraph(g)
        for (let i = 0; i < 50; i++) { agent.act([Math.sin(i)]); agent.reward(1) }
        expect(Number.isFinite(agent.stats.loss)).toBe(true)
        agent.model.configure({ lr: 1e6 > 10 ? 10 : 1 })
        for (let i = 0; i < 400 && !agent.stats.diverged; i++) { agent.act([Math.sin(i) * 1e3]); agent.reward(1e6) }
        agent.reset()
        expect(agent.stats).toMatchObject({ steps: 0, episodes: 0, memory: 0, diverged: false })
    })

    it('checks its settings', () => {
        const nn = makeApi().forApp('Test')
        expect(() => nn.agent({ inputs: ['x'], actions: ['only'] })).toThrow(/two at least/)
        expect(() => nn.agent({ inputs: ['x'], actions: 2, gamma: 2 })).toThrow(/gamma must be/)
        expect(() => nn.agent({ inputs: Array.from({ length: 64 }, (_, i) => `i${i}`), actions: 2, memory: 1e6 })).toThrow(/memory: at most/)
        expect(nn.models().length).toBe(0) // nothing left behind by the failed ones
    })
})

describe('Agent Arcade games', () => {
    it('each game starts, observes within its ranges and ends', () => {
        for (const { id } of G.GAMES) {
            const game = G.createGame(id, C.rngFrom(1))
            const rng = C.rngFrom(2)
            let ended = 0
            for (let t = 0; t < 4000; t++) {
                const obs = game.observe()
                expect(obs.length).toBe(game.inputs.length)
                obs.forEach((v: number, i: number) => {
                    expect(v).toBeGreaterThanOrEqual(game.inputs[i].min - 1e-9)
                    expect(v).toBeLessThanOrEqual(game.inputs[i].max + 1e-9)
                })
                const r = game.step(rng.int(game.actions.length))
                expect(Number.isFinite(r.reward)).toBe(true)
                if (r.done || r.truncated) { ended++; game.reset() }
            }
            expect(ended, id).toBeGreaterThan(0)
        }
    })

    it('is the same game for the same seed', () => {
        const play = (id: string) => { const g = G.createGame(id, C.rngFrom(7)); const out = []; for (let t = 0; t < 200; t++) { const r = g.step(t % 3); out.push(r.reward); if (r.done) g.reset() } return out }
        for (const { id } of G.GAMES) expect(play(id)).toEqual(play(id))
    })
})
