// The wheels YouTube Player's download engine pins (WHEELS in engine-worker.js) are served by the site:
// each `url` is a file in docs/public/vendor with exactly the pinned size and SHA-256, next to its
// LICENSE.txt, and `pypi` is PyPI's copy of the same file, the fallback. scripts/pin-yt-dlp.mjs --write
// keeps them in step; this catches a block edited by hand or a wheel that wasn't vendored.
import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

type Wheel = { name: string; version: string; size: number; url: string; pypi: string; integrity: string }

const ROOT = path.resolve(__dirname, '../..')
const worker = fs.readFileSync(path.join(ROOT, 'docs/public/mount/opt/apps/youtube-player/engine-worker.js'), 'utf8')
const block = /const WHEELS = \[[\s\S]*?\n\];/.exec(worker)
const WHEELS: Wheel[] = block ? new Function(`${block[0]}\nreturn WHEELS`)() : []

describe('YouTube Player engine wheels', () => {
    it('pins yt-dlp and the yt-dlp-ejs it needs', () => {
        expect(WHEELS.map((w) => w.name)).toEqual(['yt-dlp', 'yt-dlp-ejs'])
    })

    for (const w of WHEELS) {
        it(`${w.name} ${w.version}: the site serves the pinned bytes, with its license`, () => {
            const fileName = w.pypi.split('/').pop()
            expect(w.url).toBe(`/public/vendor/${w.name}/${w.version}/${fileName}`)
            const file = path.join(ROOT, 'docs', w.url)
            expect(fs.existsSync(file)).toBe(true)
            const bytes = fs.readFileSync(file)
            expect(bytes.length).toBe(w.size)
            expect(`sha256-${createHash('sha256').update(bytes).digest('base64')}`).toBe(w.integrity)
            expect(fs.readFileSync(path.join(path.dirname(file), 'LICENSE.txt'), 'utf8').length).toBeGreaterThan(100)
        })

        it(`${w.name}: PyPI's copy is the fallback, and no other version is vendored`, () => {
            expect(w.pypi).toMatch(/^https:\/\/files\.pythonhosted\.org\/packages\/[0-9a-f/]+\/[\w.-]+-py3-none-any\.whl$/)
            expect(fs.readdirSync(path.join(ROOT, 'docs/public/vendor', w.name))).toEqual([w.version])
        })
    }
})
