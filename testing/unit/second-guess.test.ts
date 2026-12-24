// Second Guess (docs/public/mount/opt/apps/second-guess): the game (game.js), the brain that learns
// where the player goes (brain.js) and the pilot that learns to play (pilot.js), with the real
// nn.api (nn-builder/api.js) underneath.
// All are CommonJS files the app loads through execString, so they're evaluated that way.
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
const G = load('docs/public/mount/opt/apps/second-guess/game.js')
const B = load('docs/public/mount/opt/apps/second-guess/brain.js')
const P = load('docs/public/mount/opt/apps/second-guess/pilot.js')

const memFs = () => {
    const files = new Map<string, string>()
    return {
        existsSync: (p: string) => files.has(p),
        mkdirSync: () => {},
        writeFileSync: (p: string, s: string) => { files.set(p, String(s)) },
        readFileSync: (p: string) => { if (!files.has(p)) throw new Error(`ENOENT ${p}`); return files.get(p) },
        statSync: (p: string) => ({ size: (files.get(p) || '').length }),
    }
}
const makeNN = () => createApi(C, {
    fs: memFs(), pathPolicy: { normalizePath: (p: string) => p, isKernelOwned: () => false },
    now: () => performance.now(), yieldTask: () => new Promise((r) => setImmediate(r)),
}).forApp('Second Guess')

const steps = (s: number) => Math.round(s / G.DT)
// Plays until the game is over or `seconds` have passed.
const play = (game: any, bot: (g: any) => any, seconds: number, each?: (g: any) => void) => {
    for (let i = 0, n = steps(seconds); i < n && !game.over; i++) { game.step(bot(game)); if (each) each(game) }
}
const still = () => ({ x: 0, y: 0 })
// A bullet that stays where it's put.
const bulletAt = (x: number, y: number, extra: any = {}) => ({ x, y, vx: 0, vy: 0, r: 6, kind: 'ring', grazed: false, ...extra })

describe('the game', () => {
    it('is seeded: the same seed and the same moves give the same run', () => {
        const run = () => {
            const g = G.createGame(42), bot = G.BOTS.random(G.rngFrom(9))
            play(g, bot, 30)
            return { t: g.t, score: g.score, over: g.over, hp: g.boss.hp, x: g.player.x, y: g.player.y, bullets: g.bullets.length, events: g.events.length, stats: g.stats }
        }
        expect(run()).toEqual(run())
        const other = G.createGame(43)
        play(other, G.BOTS.random(G.rngFrom(9)), 30)
        expect(other.bullets.length !== run().bullets.length || other.score !== run().score).toBe(true)
    })

    it('features() lists INPUTS in order, each within its range', () => {
        expect(G.INPUTS.length).toBe(21)
        expect(G.OUTPUTS.map((o: any) => o.name)).toEqual(['swerve x 0.3 s', 'swerve y 0.3 s', 'swerve x 0.6 s', 'swerve y 0.6 s', 'swerve x 0.9 s', 'swerve y 0.9 s'])
        const g = G.createGame(5), bot = G.BOTS.random(G.rngFrom(2))
        let checked = 0
        play(g, bot, 60, (game) => {
            if (game.steps % 12) return
            const f = game.features()
            expect(f.length).toBe(G.INPUTS.length)
            f.forEach((v: number, i: number) => {
                expect(Number.isFinite(v)).toBe(true)
                expect(v).toBeGreaterThanOrEqual(G.INPUTS[i].min - 1e-9)
                expect(v).toBeLessThanOrEqual(G.INPUTS[i].max + 1e-9)
            })
            checked++
        })
        expect(checked).toBeGreaterThan(100)
    })

    it('room() is how close the bullets come each way: all of it in the open, little toward a bullet', () => {
        const g = G.createGame(1)
        g.step(still())
        expect(g.room()).toEqual(G.WAYS.map(() => 120))
        const p = g.player
        g.bullets.push(bulletAt(p.x + 60, p.y))
        g.step(still())
        const room = g.room()
        expect(room[0]).toBeLessThan(40)          // → runs into it
        expect(room[4]).toBeCloseTo(60 + 320 * 0.06 - 6, 6) // ← away from it: as close as it gets
        expect(g.room()).toBe(room)               // once per step
    })

    it('the straight-line guess carries the speed on and stays inside the arena', () => {
        const g = G.createGame(1)
        Object.assign(g.player, { x: 300, y: 300, vx: 200, vy: -100 })
        expect(G.straightGuess(g, 0.5)).toEqual({ x: 400, y: 250 })
        Object.assign(g.player, { x: 900, y: 40, vx: 320, vy: -320 })
        expect(G.straightGuess(g, 0.9)).toEqual({ x: G.ARENA.W - G.PLAYER.margin, y: G.PLAYER.margin })
    })

    it('a bullet on the player takes a shield, clears the bullets around it and gives a moment of safety', () => {
        const g = G.createGame(1), p = g.player
        g.bullets.push(bulletAt(p.x, p.y), bulletAt(p.x + 50, p.y + 40), bulletAt(p.x + 400, p.y - 300))
        g.step(still())
        expect(p.shields).toBe(2)
        expect(g.stats.hits).toBe(1)
        expect(g.events.find((e: any) => e.type === 'hit')).toMatchObject({ kind: 'ring', shields: 2 })
        expect(g.events.find((e: any) => e.type === 'clear').bullets.length).toBe(1)
        expect(g.bullets.length).toBe(1)
        // Safe while it blinks.
        g.bullets.push(bulletAt(p.x, p.y))
        play(g, still, 1)
        expect(p.shields).toBe(2)
        expect(g.grazes).toBe(0)
    })

    it('loses with the last shield, and then stands still', () => {
        const g = G.createGame(1), p = g.player
        p.shields = 1
        g.bullets.push(bulletAt(p.x, p.y))
        g.step(still())
        expect(g.over).toBe('lost')
        expect(g.events.find((e: any) => e.type === 'lost')).toMatchObject({ x: p.x, y: p.y })
        const t = g.t
        g.step(still())
        expect(g.t).toBe(t)
    })

    it('grazing a bullet scores once per bullet', () => {
        const g = G.createGame(1), p = g.player
        g.bullets.push(bulletAt(p.x + 14, p.y))
        play(g, still, 0.5)
        expect(g.grazes).toBe(1)
        expect(p.shields).toBe(3)
        expect(g.score).toBe(5)
    })

    it('a shard gives points and triple shots for a while', () => {
        const g = G.createGame(1), p = g.player
        g.shards.push({ x: p.x, y: p.y, life: G.SHARD.life, born: 0 })
        g.step(still())
        expect(g.shardsTaken).toBe(1)
        expect(g.score).toBe(G.SHARD.score)
        expect(p.overdrive).toBe(G.SHARD.overdrive)
        expect(g.shots.every((o: any) => o.vx === 0)).toBe(true)
        play(g, still, 0.4) // it first fires at 0.2 s, then every 0.1 s
        const side = g.shots.filter((o: any) => o.vx !== 0)
        expect(side.length).toBeGreaterThanOrEqual(4) // three at a time: two of them slant
        expect(side.some((o: any) => o.vx < 0) && side.some((o: any) => o.vx > 0)).toBe(true)
        // Two shards in a row stack up to the most.
        g.shards.push({ x: p.x, y: p.y, life: 5, born: 0 })
        g.step(still())
        expect(p.overdrive).toBeLessThanOrEqual(G.SHARD.maxOverdrive)
        expect(p.overdrive).toBeGreaterThan(G.SHARD.overdrive)
        // Shards come by themselves too, and go if nobody takes them.
        const h = G.createGame(2)
        const safe = (game: any) => { game.player.inv = 9 } // nothing hits it meanwhile
        Object.assign(h.player, { x: 30, y: 30 })
        play(h, still, G.SHARD.first + 0.1, safe)
        expect(h.shards.length).toBe(1)
        play(h, still, G.SHARD.life, safe)
        expect(h.events.some((e: any) => e.type === 'shardGone')).toBe(true)
    })

    it('changes phase at two thirds and one third of its health, and pauses between', () => {
        const g = G.createGame(1)
        g.boss.hp = 199
        g.step(still())
        expect(g.boss.phase).toBe(1)
        expect(g.events.filter((e: any) => e.type === 'phase').map((e: any) => e.name)).toEqual(['Visions'])
        expect(g.boss.pause).toBeGreaterThan(0.8)
        g.boss.hp = 99
        g.step(still())
        expect(g.boss.phase).toBe(2)
        expect(G.PHASES[2].name).toBe('Prophecy')
    })

    it('shots under the boss wear it down, and the last one wins with a bonus for shields left', () => {
        const g = G.createGame(1), b = g.boss
        b.hp = 3
        g.player.shields = 2
        for (let i = 0; i < steps(5) && !g.over; i++) { g.player.x = b.x; g.player.y = b.y + 70; g.step(still()) }
        expect(g.over).toBe('won')
        expect(b.hp).toBe(0)
        expect(g.score).toBe(3 * 10 + 1500 + 2 * 500)
        expect(g.events.find((e: any) => e.type === 'won')).toMatchObject({ x: b.x, y: b.y })
        // While it changes phase its shots pass through.
        expect(g.t).toBeGreaterThan(0.9)
    })

    it('aims at the place opts.guess gives, and with the straight line otherwise', () => {
        const target = { x: 120, y: 480 }
        const g = G.createGame(1, { guess: () => target })
        play(g, still, 2.7)
        expect(g.stats.aimed).toBeGreaterThan(0)
        expect(g.stats.aimedNet).toBe(g.stats.aimed)
        expect(g.boss.aimAt).toMatchObject({ ...target, source: 'net' })
        expect(g.stats.foresightNet).toBe(1)
        expect(g.boss.foresight).toMatchObject({ ...target, source: 'net' })
        const bolts = g.bullets.filter((o: any) => o.kind === 'foresight')
        expect(bolts.length).toBe(G.PHASES[0].foresight)
        bolts.forEach((o: any) => expect(Math.hypot(o.x - target.x, o.y - target.y)).toBeCloseTo(G.FORESIGHT.R, 6))

        for (const guess of [() => null, () => ({ x: NaN, y: 1 }), () => { throw new Error('no') }]) {
            const h = G.createGame(1, { guess })
            play(h, still, 1.5)
            expect(h.stats.aimed).toBe(1)
            expect(h.stats.aimedNet).toBe(0)
            expect(h.boss.aimAt.source).toBe('line')
        }
    })

    it('foresight counts as close when it closes in on the player', () => {
        const g = G.createGame(1, { guess: (game: any) => ({ x: game.player.x, y: game.player.y }) })
        play(g, still, 3.6)
        expect(g.stats.foresight).toBe(1)
        const end = g.events.find((e: any) => e.type === 'foresightEnd')
        expect(end).toMatchObject({ close: true, source: 'net' })
        expect(g.stats.foresightNetClose).toBe(1)
    })

    it('keeps at most 400 events when nobody reads them', () => {
        const g = G.createGame(3)
        play(g, G.BOTS.hunter(G.rngFrom(1)), 60)
        expect(g.events.length).toBeLessThanOrEqual(400)
    })

    it('the bots play: the hunter wins, the creature of habit at least hurts it', () => {
        const hunter = G.createGame(1001)
        play(hunter, G.BOTS.hunter(G.rngFrom(1)), 240)
        expect(hunter.over).toBe('won')
        const habit = G.createGame(1002)
        play(habit, G.BOTS.habit(G.rngFrom(1)), 240)
        expect(habit.boss.hp).toBeLessThan(habit.boss.maxHp)
        expect(habit.shardsTaken).toBeGreaterThan(0)
    })
})

// A model that records what the brain gives it and guesses `out`.
const fakeModel = (out = [0, 0, 0, 0, 0, 0]) => {
    const added: any[] = []
    const m: any = {
        kind: 'model', disposed: false, problem: '', rows: 0, steps: 0, added, resets: 0,
        add(X: any, Y: any) { added.push([X, Y]); return ++m.rows },
        predict: () => out.slice(),
        trainOn: () => { m.steps++; return 0.5 },
        clear() { m.rows = 0 }, reset() { m.resets++ },
    }
    return m
}

describe('the brain', () => {
    it('learns from rows whose target is how far the player went from the straight line', () => {
        const brain = B.createBrain(G, { seed: 1 }), model = fakeModel()
        brain.setModel(model)
        const g = G.createGame(1)
        brain.begin(g)
        // A steady glide: the straight line is right, so every target is 0.
        Object.assign(g.player, { x: 60, y: 400, vx: 320, vy: 0 })
        for (let i = 0; i < steps(1.4); i++) { g.player.inv = 9; g.step({ x: 1, y: 0 }); brain.observe(g) }
        expect(model.added.length).toBeGreaterThan(3)
        for (const [X, Y] of model.added) {
            expect(X.length).toBe(G.INPUTS.length)
            expect(Y.length).toBe(G.OUTPUTS.length)
            Y.forEach((v: number) => expect(Math.abs(v)).toBeLessThan(1e-6))
        }
        // A turn the straight line can't see: it learns the swerve.
        const h = G.createGame(1), m2 = fakeModel(), b2 = B.createBrain(G, { seed: 1 })
        b2.setModel(m2); b2.begin(h)
        Object.assign(h.player, { x: 300, y: 300, vx: 320, vy: 0 })
        for (let i = 0; i < steps(0.95); i++) { h.player.inv = 9; h.step(i < steps(0.05) ? { x: 1, y: 0 } : { x: 0, y: 1 }); b2.observe(h) }
        const [, Y] = m2.added[0]
        expect(Y[0]).toBeLessThan(-30)   // it went less far right than the line said…
        expect(Y[5]).toBeGreaterThan(150) // …and well down
    })

    it("doesn't join rows across runs, and scores the straight line without a model", () => {
        const brain = B.createBrain(G, { seed: 1 })
        const g = G.createGame(1)
        brain.begin(g)
        play(g, G.BOTS.habit(G.rngFrom(1)), 0.6, (game) => brain.observe(game))
        brain.begin(G.createGame(2))
        expect(brain.rows).toBe(0)
        const h = G.createGame(3)
        brain.begin(h)
        play(h, G.BOTS.habit(G.rngFrom(1)), 10, (game) => brain.observe(game))
        const s = brain.stats()
        expect(s.model).toBe(false)
        expect(s.rows).toBe(Math.round((10 - 0.9) / B.SAMPLE))
        expect(s.net).toBeNull()
        expect(s.line.err).toBeGreaterThan(0)
        expect(brain.train(5)).toBeNull()
        expect(brain.guess(h, 0.6)).toBeNull()
        expect(brain.path(h).net).toBeNull()
    })

    it('aims with the network only once it guesses better than the straight line', () => {
        const brain = B.createBrain(G, { seed: 1 })
        // A model that always says "where the straight line says": as good as the line, never better.
        brain.setModel(fakeModel())
        const g = G.createGame(4)
        brain.begin(g)
        play(g, G.BOTS.habit(G.rngFrom(1)), 25, (game) => brain.observe(game))
        expect(brain.rows).toBeGreaterThan(B.TRUST_ROWS)
        expect(brain.trusted).toBe(false)
        expect(brain.guess(g, 0.6)).toBeNull()
        const path = brain.path(g)
        expect(path.net).toEqual(path.line)
        // A diverged network starts again with new weights.
        const m = fakeModel(), b2 = B.createBrain(G, { seed: 1 })
        m.trainOn = () => { throw new Error('Training diverged') }
        b2.setModel(m)
        b2.begin(g)
        const h = G.createGame(5)
        play(h, G.BOTS.habit(G.rngFrom(1)), 6, (game) => b2.observe(game))
        expect(b2.train(1)).toBeNull()
        expect(m.resets).toBe(1)
        expect(b2.note).toMatch(/diverged/)
    })

    it('learns a habit with the real network, and then reads it better than a straight line', () => {
        const nn = makeNN(), brain = B.createBrain(G, { seed: 3 })
        const model = B.newModel(nn, G, 11)
        expect(B.fits(model, G)).toBe(true)
        brain.setModel(model)
        // The boss aims with the line here, so the bot's habits don't change while it learns them.
        let run = 0, game: any = null, played = 0
        const bot = G.BOTS.habit(G.rngFrom(77))
        const next = () => { game = G.createGame(1000 + ++run); brain.begin(game) }
        next()
        const playFor = (seconds: number, each?: () => void) => {
            for (let i = 0, n = steps(seconds); i < n; i++) {
                if (game.over) { played += game.t; next() }
                game.step(bot(game)); brain.observe(game); game.events.length = 0
                if (game.steps % 2 === 0) brain.train(1) // as in the window: a step a frame
                if (each) each()
            }
        }
        playFor(16)
        // Then each guess of where it'll be 0.6 s on, against where it is then.
        const open: any[] = [], err = { line: [] as number[], net: [] as number[] }
        let everTrusted = false
        playFor(10, () => {
            everTrusted ||= brain.trusted
            const due = open.filter((o) => o.game === game && game.steps >= o.at)
            for (const o of due) {
                err.line.push(Math.hypot(o.line.x - game.player.x, o.line.y - game.player.y))
                err.net.push(Math.hypot(o.net.x - game.player.x, o.net.y - game.player.y))
                open.splice(open.indexOf(o), 1)
            }
            if (game.steps % 6) return
            const p = brain.path(game)
            if (p.net) open.push({ game, at: game.steps + steps(0.6), line: p.line[1], net: p.net[1] })
        })
        const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length
        expect(err.net.length).toBeGreaterThan(150)
        expect(mean(err.net)).toBeLessThan(mean(err.line) * 0.8)
        expect(everTrusted).toBe(true)
        expect(model.rows).toBe(brain.rows)
        expect(model.steps).toBeGreaterThan(1200)
    }, 60000)

    it('a saved brain loads with the same guesses, keeps at most RING rows, and the wrong one is refused', async () => {
        const nn = makeNN(), model = B.newModel(nn, G, 4), brain = B.createBrain(G, { seed: 2 })
        brain.setModel(model)
        const g = G.createGame(6)
        brain.begin(g)
        play(g, G.BOTS.habit(G.rngFrom(1)), 8, (game) => { brain.observe(game); if (game.steps % 2 === 0) brain.train(1) })
        const json = JSON.parse(JSON.stringify(model.toJSON()))
        const back = await nn.load(json, { maxRows: B.RING, trainPct: B.SPEC.trainPct })
        expect(B.fits(back, G)).toBe(true)
        const f = g.features()
        // Saved weights are rounded to 6 decimals; guesses are in arena units.
        back.predict(f).forEach((v: number, i: number) => expect(v).toBeCloseTo(model.predict(f)[i], 2))
        expect(back.rows).toBe(0)
        const b2 = B.createBrain(G, { seed: 2 })
        b2.setModel(back)
        const h = G.createGame(7)
        b2.begin(h)
        play(h, G.BOTS.habit(G.rngFrom(2)), 3, (game) => b2.observe(game))
        expect(back.rows).toBe(b2.rows)

        const other = nn.create({ inputs: G.INPUTS.slice(0, 5), outputs: G.OUTPUTS, hidden: [4] })
        expect(B.fits(other, G)).toBe(false)
        expect(B.fits(null, G)).toBe(false)
    })

    it('forget() starts over: new weights, no rows, no scores', () => {
        const nn = makeNN(), model = B.newModel(nn, G, 4), brain = B.createBrain(G, { seed: 2 })
        brain.setModel(model)
        const g = G.createGame(6)
        brain.begin(g)
        play(g, G.BOTS.habit(G.rngFrom(1)), 6, (game) => { brain.observe(game); if (game.steps % 2 === 0) brain.train(1) })
        expect(brain.rows).toBeGreaterThan(0)
        expect(model.steps).toBeGreaterThan(0)
        brain.forget()
        const s = brain.stats()
        expect([s.rows, s.seen, s.steps, model.rows, model.steps]).toEqual([0, 0, 0, 0, 0])
        expect(s.trusted).toBe(false)
    })
})

// A stand-in for the pilot's agent: takes the moves choose(n) gives (stay without it), and notes
// what it's told.
const fakeAgent = (choose?: (n: number) => number) => {
    const calls: any[] = []
    let n = 0
    return {
        calls, disposed: false, model: { problem: '' },
        inputs: P.inputsFor(G).map((i: any) => i.name), actions: P.actionsFor(G),
        act(s: number[]) { calls.push(['act', s.length]); return choose ? choose(n++) : 0 },
        reward(r: number, opts?: any) { calls.push(['reward', r, opts || null]) },
        endEpisode(opts?: any) { calls.push(['end', opts || null]) },
    }
}
const rewardsOf = (a: any) => a.calls.filter((c: any) => c[0] === 'reward')

describe('the pilot', () => {
    it('senses inputsFor in order, each within its range, the Oracle\'s bolts and foresight included', () => {
        const ins = P.inputsFor(G)
        expect(P.actionsFor(G)).toEqual(['stay', '→', '↘', '↓', '↙', '←', '↖', '↑', '↗'])
        expect(P.movesFor(G)[0]).toEqual({ x: 0, y: 0 })
        expect(P.movesFor(G).slice(1)).toEqual(G.WAYS.map((w: any) => ({ x: w.x, y: w.y })))
        const at = (name: string) => ins.findIndex((i: any) => i.name === name)
        const g = G.createGame(5), bot = G.BOTS.random(G.rngFrom(2))
        g.player.shields = 1e9 // it plays the whole time
        let checked = 0, bad: string[] = [], bolts = 0, foresights = 0
        play(g, bot, 90, (game) => {
            if (game.steps % 6) return
            const v = P.senses(game)
            if (v.length !== ins.length) bad.push(`length ${v.length}`)
            v.forEach((x: number, k: number) => { if (!(x >= ins[k].min - 1e-9 && x <= ins[k].max + 1e-9)) bad.push(`${ins[k].name} ${x}`) })
            if (v[at('bolt in')] > 0) bolts++
            if (v[at('foresight in')] > 0) foresights++
            checked++
        })
        expect(bad.slice(0, 5)).toEqual([])
        expect(checked).toBeGreaterThan(1000)
        expect(bolts).toBeGreaterThan(50)
        expect(foresights).toBeGreaterThan(50)
    })

    it('decides every STEPS game steps and holds its move in between; without an agent it stays put', () => {
        const pilot = P.createPilot(G), g = G.createGame(3), M = pilot.MOVES
        expect(pilot.STEPS).toBe(Math.round(P.DECIDE / G.DT))
        pilot.begin(g)
        expect(pilot.control(g)).toEqual(M[0])
        const a = fakeAgent((n) => 1 + (n % 8))
        pilot.setAgent(a)
        pilot.begin(g)
        const moves: any[] = []
        for (let i = 0; i < pilot.STEPS * 3; i++) { const m = pilot.control(g); moves.push(m); g.step(m) }
        expect(a.calls.filter((c: any) => c[0] === 'act')).toEqual([['act', P.inputsFor(G).length], ['act', P.inputsFor(G).length], ['act', P.inputsFor(G).length]])
        expect(rewardsOf(a)).toHaveLength(2)
        expect(moves.slice(0, pilot.STEPS).every((m) => m === M[1])).toBe(true)
        expect(moves[pilot.STEPS]).toBe(M[2])
        expect(moves[pilot.STEPS * 3 - 1]).toBe(M[3])
        expect([pilot.action, pilot.run.decisions]).toEqual([3, 3])
    })

    it('earns for damage, shards, being under the Oracle and a win; hits and close bullets cost', () => {
        const only = (k: string, v: number) => ({ damage: 0, aligned: 0, shard: 0, won: 0, hit: 0, danger: 0, [k]: v })
        // One decision, then what it earned by the next one (or by the end of the run, over).
        const earned = (k: string, between: (g: any) => void, over?: string) => {
            const pilot = P.createPilot(G, { reward: only(k, P.REWARD[k]) }), a = fakeAgent(), g = G.createGame(8)
            pilot.setAgent(a)
            pilot.begin(g)
            g.step(pilot.control(g))
            between(g)
            for (let i = 1; i < pilot.STEPS; i++) g.step(pilot.control(g))
            if (over) { g.over = over; pilot.finish(g) } else pilot.control(g)
            const r = rewardsOf(a)
            expect(r).toHaveLength(1)
            return { r: r[0][1], opts: r[0][2], ret: pilot.run.ret }
        }
        const none = () => {}
        expect(earned('damage', (g) => { g.damage += 10 }).r).toBeCloseTo(10 * P.REWARD.damage, 9)
        expect(earned('shard', (g) => { g.shardsTaken += 1 }).r).toBeCloseTo(P.REWARD.shard, 9)
        expect(earned('hit', (g) => { g.stats.hits += 1 }).r).toBe(P.REWARD.hit)
        // It starts under the Oracle; off to the side it earns nothing for that.
        expect(earned('aligned', none).r).toBe(P.REWARD.aligned)
        expect(earned('aligned', (g) => { g.player.x = 100 }).r).toBe(0)
        // A bullet 25 units away (it stays still): danger, unless it's safe after a hit.
        const close = earned('danger', (g) => { g.bullets.push(bulletAt(g.player.x + 25, g.player.y)) })
        expect(close.r).toBeLessThan(0)
        expect(close.r).toBeGreaterThan(P.REWARD.danger)
        expect(earned('danger', (g) => { g.bullets.push(bulletAt(g.player.x + 25, g.player.y)); g.player.inv = 1 }).r).toBe(0)
        expect(earned('danger', none).r).toBe(0)
        // The end: a win pays and ends the episode; a loss ends it; anything else cuts it short.
        expect(earned('won', none, 'won')).toEqual({ r: P.REWARD.won, opts: { done: true }, ret: P.REWARD.won })
        expect(earned('hit', none, 'lost')).toEqual({ r: 0, opts: { done: true }, ret: 0 })
        expect(earned('hit', none, 'time').opts).toEqual({ truncated: true })
        expect(earned('hit', none, 'ended').opts).toEqual({ truncated: true })
    })

    it('a run left open ends, cut short, when the next one begins or the agent changes', () => {
        const pilot = P.createPilot(G), a = fakeAgent(), g = G.createGame(2)
        pilot.setAgent(a)
        pilot.begin(g)
        pilot.control(g)
        pilot.begin(G.createGame(3))
        expect(a.calls[a.calls.length - 1]).toEqual(['end', { truncated: true }])
        const n = a.calls.length
        g.over = 'lost'
        pilot.finish(g) // nothing open, nothing to finish
        expect(a.calls.length).toBe(n)
        pilot.control(G.createGame(4))
        pilot.setAgent(null)
        expect(a.calls[a.calls.length - 1]).toEqual(['end', { truncated: true }])
    })

    it('a real agent fits; bestMove reads its network without exploring, storing or learning', () => {
        const nn = makeNN(), agent = P.newAgent(nn, G, 5)
        expect(P.fits(agent, G)).toBe(true)
        expect(P.fits(null, G)).toBe(false)
        expect(P.fits(nn.agent({ inputs: P.inputsFor(G).slice(0, 5), actions: P.actionsFor(G), hidden: [4] }), G)).toBe(false)
        expect(P.fits(B.newModel(nn, G, 1), G)).toBe(false)
        const g = G.createGame(4), before = agent.stats
        const k = P.bestMove(agent, g), q = agent.q(P.senses(g))
        expect(k).toBeGreaterThanOrEqual(0)
        expect(k).toBeLessThan(9)
        expect(q[k]).toBe(Math.max(...q))
        expect([agent.stats.steps, agent.stats.memory]).toEqual([before.steps, before.memory])
        expect(P.bestMove({ q: () => { throw new Error('gone') } }, g)).toBe(-1)
    })

    it('a saved pilot loads as an agent that fits, with the same moves and where it was in exploring', async () => {
        const nn = makeNN(), agent = P.newAgent(nn, G, 6), pilot = P.createPilot(G)
        pilot.setAgent(agent)
        for (let r = 0; agent.stats.steps < 1500; r++) {
            const g = G.createGame(100 + r)
            pilot.begin(g)
            while (!g.over && g.t < 20) { g.step(pilot.control(g)); g.events.length = 0 }
            if (!g.over) g.over = 'ended'
            pilot.finish(g)
        }
        expect(agent.stats.learnSteps).toBeGreaterThan(0)
        const back = await nn.load(JSON.parse(JSON.stringify(agent.toJSON())))
        expect(P.fits(back, G)).toBe(true)
        expect([back.stats.steps, back.stats.episodes]).toEqual([agent.stats.steps, agent.stats.episodes])
        expect(back.epsilon).toBeCloseTo(agent.epsilon, 9)
        const g = G.createGame(9)
        play(g, G.BOTS.random(G.rngFrom(3)), 5)
        const s = P.senses(g), q = agent.q(s)
        back.q(s).forEach((v: number, i: number) => expect(v).toBeCloseTo(q[i], 3))
        expect(P.bestMove(back, g)).toBe(P.bestMove(agent, g))
    })

    it('learns to dodge with the real network: hit far less often than when it moves at random', () => {
        const nn = makeNN(), pilot = P.createPilot(G)
        const agent = nn.agent({ ...P.SPEC, epsilon: { start: 1, end: 0.03, steps: 6000 }, inputs: P.inputsFor(G), actions: P.actionsFor(G), seed: 3 })
        pilot.setAgent(agent)
        for (let r = 0; agent.stats.steps < 12000; r++) {
            const g = G.createGame(2000 + r)
            pilot.begin(g)
            while (!g.over && g.t < P.MAX_RUN) { g.step(pilot.control(g)); g.events.length = 0 }
            if (!g.over) g.over = 'time'
            pilot.finish(g)
        }
        expect(agent.stats.learnSteps).toBeGreaterThan(10000)
        // Hits a minute on the same six seeds: its best moves, then random ones.
        const hitsPerMin = (a: any) => {
            pilot.setAgent(a)
            let hits = 0, t = 0
            for (let i = 0; i < 6; i++) {
                const g = G.createGame(90000 + i)
                pilot.begin(g)
                while (!g.over && g.t < 60) { g.step(pilot.control(g)); g.events.length = 0 }
                hits += g.stats.hits; t += g.t
            }
            return (hits / t) * 60
        }
        agent.training = false
        const learned = hitsPerMin(agent), rnd = G.rngFrom(4), random = hitsPerMin(fakeAgent(() => Math.floor(rnd() * 9)))
        expect(learned).toBeLessThan(random * 0.75)
    }, 90000)
})
