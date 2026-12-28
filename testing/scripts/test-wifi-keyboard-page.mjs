// The Wi-Fi keyboard example's page (examples/usb_keyboard_web.py's PAGE) in a browser, against a fake board:
// the typing field, the keys and modifiers, shortcuts, the touchpad, the key check. Screenshots of a phone
// and a computer, light and dark, go to testing/screenshots/wifi-keyboard-*.png.
//   node testing/scripts/test-wifi-keyboard-page.mjs
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SRC = fs.readFileSync(path.join(ROOT, 'docs/public/mount/opt/apps/esp-workbench/examples/usb_keyboard_web.py'), 'utf8')
const PAGE = SRC.match(/PAGE = r"""([^]*?)"""/)[1]
const SHOTS = path.join(ROOT, 'testing/screenshots')
const KEY = 'k3y'
let events = [], caps = false, keyboard = true
const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
        if (req.url === '/') return res.end(PAGE)
        if (req.headers['x-wb'] !== '1' || req.headers['x-key'] !== KEY) { res.statusCode = 403; return res.end('Wrong key') }
        if (req.url === '/api/in') for (const e of JSON.parse(body)) { events.push(e); if (e[0] === 'k' && e[2] === 0x39) caps = !caps }
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ keyboard, mouse: true, caps, skipped: /é/.test(body) ? 1 : 0 }))
    })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}/`

let failures = 0
const check = (ok, what, extra = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : ' ' + extra}`); if (!ok) failures++ }
const settle = async (page) => { for (let i = 0; i < 50; i++) { await page.waitForTimeout(40); if (await page.evaluate(() => !busy && !queue.length)) return } }
const take = async (page) => { await settle(page); const e = events; events = []; return e }
const typed = (ev) => ev.filter((e) => e[0] === 't').map((e) => e[1]).join('')

const browser = await chromium.launch()
try {
    // A phone.
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })
    const page = await ctx.newPage()
    await page.goto(base + '#' + KEY)
    await page.waitForFunction(() => document.querySelector('#link').textContent === 'Connected')
    check(true, 'the page reaches the board with the key')

    // The typing field: new text is typed, a deletion is Backspace, autocorrect deletes and types again.
    const field = page.locator('#field')
    await field.click()
    await page.keyboard.type('helo')
    let ev = await take(page)
    check(typed(ev) === 'helo', 'typing in the field types it', JSON.stringify(ev))
    await page.keyboard.press('Backspace')
    ev = await take(page)
    check(JSON.stringify(ev) === '[["k",0,42]]', 'Backspace deletes one', JSON.stringify(ev))
    await field.evaluate((el) => { el.value = 'Hello'; el.dispatchEvent(new Event('input')) }) // an autocorrect: "hel" becomes "Hello"
    ev = await take(page)
    check(JSON.stringify(ev) === '[["k",0,42],["k",0,42],["k",0,42],["t","Hello"]]', 'a replaced word is deleted and typed again', JSON.stringify(ev))
    await page.keyboard.press('Enter')
    ev = await take(page)
    check(JSON.stringify(ev) === '[["k",0,40]]' && (await field.inputValue()) === '', 'Enter presses Return and empties the field', JSON.stringify(ev))
    await page.keyboard.press('Backspace')
    ev = await take(page)
    check(JSON.stringify(ev) === '[["k",0,42]]', 'Backspace in an empty field still deletes on the computer', JSON.stringify(ev))
    await page.keyboard.press('ArrowLeft')
    ev = await take(page)
    check(JSON.stringify(ev) === '[["k",0,80]]', 'arrows are pressed, not moved in the field', JSON.stringify(ev))

    // The keys: a tap sends the key; Shift for the next key only (labels change), twice keeps it.
    const k = (label) => page.locator(`#kb .k[title="${label}"]`).or(page.locator('#kb .k', { hasText: new RegExp(`^${label.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}$`) })).first()
    await k('q').tap()
    ev = await take(page)
    check(JSON.stringify(ev) === '[["k",0,20]]', 'a key sends its code', JSON.stringify(ev))
    await k('Shift').tap()
    check((await page.locator('#kb .k[data-up]').first().textContent()) === '~', 'Shift shows the shifted labels')
    await k('Q').tap()
    await k('w').tap()
    ev = await take(page)
    check(JSON.stringify(ev) === '[["k",2,20],["k",0,26]]', 'Shift once holds for one key', JSON.stringify(ev))
    await k('⌘ Cmd').tap(); await k('⌘ Cmd').tap()
    await k('c').tap(); await k('v').tap()
    await k('⌘ Cmd').tap()
    await k('a').tap()
    ev = await take(page)
    check(JSON.stringify(ev) === '[["k",8,6],["k",8,25],["k",0,4]]', 'Cmd tapped twice stays until tapped again', JSON.stringify(ev))
    await k('Caps').tap()
    await page.waitForFunction(() => document.querySelector('#pcaps').classList.contains('on'))
    check(true, "Caps Lock's light shows what the board says")
    await take(page)
    const bs = k('⌫'), box = await bs.boundingBox()
    await page.mouse.move(box.x + 10, box.y + 10); await page.mouse.down(); await page.waitForTimeout(800); await page.mouse.up()
    ev = await take(page)
    check(ev.length >= 4 && ev.every((e) => e[2] === 0x2a), 'holding ⌫ repeats it', JSON.stringify(ev))

    // Shortcuts follow the Mac / PC choice.
    await page.locator('#os').selectOption('pc')
    await page.locator('#tools .k', { hasText: /^Copy$/ }).tap()
    await page.locator('#tools .k', { hasText: /^Switch app$/ }).tap()
    await page.locator('#os').selectOption('mac')
    await page.locator('#tools .k', { hasText: /^Copy$/ }).tap()
    await page.locator('#tools .k', { hasText: /^Search$/ }).tap()
    ev = await take(page)
    check(JSON.stringify(ev) === '[["k",1,6],["k",4,43],["k",8,6],["k",8,44]]', 'shortcuts for a PC and a Mac', JSON.stringify(ev))

    // The touchpad: a drag moves, a tap clicks; the buttons hold for dragging.
    const pad = await page.locator('#pad').boundingBox()
    const touch = async (points) => page.locator('#pad').evaluate((el, pts) => {
        for (const [type, id, x, y] of pts) el.dispatchEvent(new PointerEvent(type, { pointerId: id, clientX: x, clientY: y, bubbles: true, pointerType: 'touch', isPrimary: id === 1 }))
    }, points)
    const cx = pad.x + 100, cy = pad.y + 100
    await touch([['pointerdown', 1, cx, cy], ...Array.from({ length: 10 }, (_, i) => ['pointermove', 1, cx + (i + 1) * 5, cy + (i + 1) * 2]), ['pointerup', 1, cx + 50, cy + 20]])
    ev = await take(page)
    const dx = ev.filter((e) => e[0] === 'm').reduce((a, e) => a + e[1], 0), dy = ev.filter((e) => e[0] === 'm').reduce((a, e) => a + e[2], 0)
    check(dx > 100 && dy > 40 && !ev.some((e) => e[0] === 'c'), 'a drag on the touchpad moves the mouse', JSON.stringify(ev))
    await touch([['pointerdown', 1, cx, cy], ['pointerup', 1, cx, cy]])
    ev = await take(page)
    check(JSON.stringify(ev) === '[["c",1]]', 'a tap clicks', JSON.stringify(ev))
    await touch([['pointerdown', 1, cx, cy], ['pointerdown', 2, cx + 40, cy], ['pointerup', 1, cx, cy], ['pointerup', 2, cx + 40, cy]])
    ev = await take(page)
    check(JSON.stringify(ev) === '[["c",2]]', 'a two-finger tap right-clicks', JSON.stringify(ev))
    await touch([['pointerdown', 1, cx, cy], ['pointerdown', 2, cx + 40, cy], ...Array.from({ length: 8 }, (_, i) => [['pointermove', 1, cx, cy + (i + 1) * 8], ['pointermove', 2, cx + 40, cy + (i + 1) * 8]]).flat(),
        ['pointerup', 1, cx, cy + 64], ['pointerup', 2, cx + 40, cy + 64]])
    ev = await take(page)
    const wheel = ev.filter((e) => e[0] === 'w').reduce((a, e) => a + e[1], 0)
    check(wheel > 0 && !ev.some((e) => e[0] === 'm' || e[0] === 'c'), 'two fingers scroll', JSON.stringify(ev))
    const left = await page.locator('#bl').boundingBox()
    await page.mouse.move(left.x + 20, left.y + 20); await page.mouse.down(); await page.waitForTimeout(100); await page.mouse.up()
    ev = await take(page)
    check(JSON.stringify(ev) === '[["b",1],["b",0]]', 'Left holds the button until let go', JSON.stringify(ev))

    // What the board says.
    await field.click(); await page.keyboard.type('é'); await settle(page)
    check(/left out/.test(await page.locator('#msg').textContent()), 'characters a US keyboard lacks are reported')
    keyboard = false
    await page.waitForFunction(() => /not open/.test(document.querySelector('#pkb').textContent), null, { timeout: 5000 })
    check(/USB port plugged in/.test(await page.locator('#msg').textContent()), "it says when the computer hasn't opened the keyboard")
    keyboard = true
    await page.waitForFunction(() => document.querySelector('#pkb').textContent === 'Keyboard', null, { timeout: 5000 })

    for (const scheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: scheme })
        await page.screenshot({ path: path.join(SHOTS, `wifi-keyboard-phone-${scheme}.png`), fullPage: true })
    }
    const wide = await ctx.newPage()
    await wide.setViewportSize({ width: 1100, height: 760 })
    await wide.goto(base + '#' + KEY)
    await wide.waitForFunction(() => document.querySelector('#link').textContent === 'Connected')
    const overflow = await wide.evaluate(() => document.documentElement.scrollWidth > innerWidth)
    check(!overflow, 'nothing sticks out sideways on a computer')
    check(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)), 'nothing sticks out sideways on a phone')
    for (const scheme of ['light', 'dark']) {
        await wide.emulateMedia({ colorScheme: scheme })
        await wide.screenshot({ path: path.join(SHOTS, `wifi-keyboard-computer-${scheme}.png`) })
    }

    // Without the key, nothing is typed.
    events = []
    const bad = await ctx.newPage()
    await bad.goto(base + '#wrong')
    await bad.waitForFunction(() => /Wrong key/.test(document.querySelector('#msg').textContent))
    await bad.locator('#kb .k', { hasText: /^q$/ }).first().tap()
    await bad.waitForTimeout(300)
    check(events.length === 0, 'a page without the key types nothing', JSON.stringify(events))
} finally {
    await browser.close()
    server.close()
}
console.log(failures ? `${failures} FAILED` : 'ALL PASSED')
process.exit(failures ? 1 : 0)
