// Media Player (docs/public/mount/opt/apps/audio-player, ui.audioplayer), in the OS:
//   - the seek and volume thumbs sit on the middle of their tracks (measured in a screenshot),
//     and the track is filled up to the thumb;
//   - the playlist can be hidden and shown again;
//   - a video can be expanded to the whole window (button, F, double-click; Esc goes back), with
//     the controls over the video that fade while the mouse rests and come back when it moves;
//   - an audio file has no Expand, and opening one leaves Expand.
// Needs ffmpeg (makes a short WebM in testing/.cache). Screenshots: testing/screenshots/media-player/
// Usage: BASE_URL=http://localhost:8080 node testing/scripts/test-media-player.mjs
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { readPng } from './lib/png.mjs';

const BASE = (process.env.BASE_URL || process.env.OS_URL || 'http://localhost:8080').replace(/\/$/, '');
const OUT = 'testing/screenshots/media-player', CACHE = 'testing/.cache';
mkdirSync(OUT, { recursive: true });
mkdirSync(CACHE, { recursive: true });
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) { const v = await fn().catch(() => null); if (v) return v; }
  return null;
};

// A 6 s video and a 6 s tone.
const VIDEO = `${CACHE}/media-test.webm`;
if (!existsSync(VIDEO)) execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=24:duration=6', '-c:v', 'libvpx', '-b:v', '300k', VIDEO]);
function wav(seconds = 6, rate = 8000) {
  const n = seconds * rate, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 3000), 44 + i * 2);
  return b;
}

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 })).newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(BASE + '/');
await page.waitForSelector('.vfs-desktop-icon', { timeout: 120000 });
await until(() => page.evaluate(() => !document.querySelector('#wos-background-spinner.active')), 90000);
check('Media Player is installed (a default app)', !!(await until(() => page.evaluate(() => !!window.platform.host.getCommand('ui.audioplayer')), 30000)));

await page.evaluate(({ files }) => {
  const fs = window.platform.host.getFS();
  for (const d of ['/home/user1/Music', '/home/user1/Music/media-test']) if (!fs.existsSync(d)) fs.mkdirSync(d);
  for (const [p, b64] of files) fs.writeFileSync(p, Buffer.from(b64, 'base64'));
}, { files: [['/home/user1/Music/media-test/tone.wav', wav().toString('base64')], ['/home/user1/Music/media-test/clip.webm', readFileSync(VIDEO).toString('base64')]] });
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'light'));
await page.evaluate(() => window.platform.host.openWindow('ui.audioplayer', '/home/user1/Music/media-test/tone.wav'));
const win = page.locator('.window[data-name="ui.audioplayer"]').last();
const f = await until(async () => page.frames().find((x) => x.url().includes('/opt/apps/audio-player/player.html')));
check('the player page loads', !!f);
await until(() => f.evaluate(() => document.getElementById('playerVideo').duration > 0));
await win.evaluate((w) => { w.style.width = '760px'; w.style.height = '480px'; });
await sleep(300);

// ── Thumbs on the middle of the track ──
await f.evaluate(async () => {
  const v = document.getElementById('playerVideo');
  v.pause();
  v.currentTime = v.duration / 2;
  await new Promise((r) => v.addEventListener('timeupdate', r, { once: true }));
});
await sleep(200);
const isThumb = ([r, g, b]) => r + g + b < 200; // light mode: the thumb is #1c1c1e on a pale glass
async function thumbOffset(sel, frac, thumbW) {
  const box = await f.locator(sel).boundingBox();
  const clip = { x: Math.round(box.x), y: Math.round(box.y) - 14, width: Math.round(box.width), height: Math.round(box.height) + 28 };
  const img = readPng(await page.screenshot({ clip }));
  const cx = Math.round(thumbW / 2 + (box.width - thumbW) * frac);
  // The thumb is the unbroken run of dark rows through the track (the play button below is dark too).
  const trackMid = box.y + box.height / 2, trackRow = Math.round(trackMid - clip.y);
  if (!isThumb(img.at(cx, trackRow))) return { offset: NaN };
  let top = trackRow, bottom = trackRow;
  while (top > 0 && isThumb(img.at(cx, top - 1))) top--;
  while (bottom < img.height - 1 && isThumb(img.at(cx, bottom + 1))) bottom++;
  const rows = { length: bottom - top + 1 };
  const thumbMid = (top + bottom + 1) / 2 + clip.y;
  return {
    offset: thumbMid - trackMid, span: rows.length, img, trackRow,
    filledAt: (fx) => isThumb(img.at(Math.round(box.width * fx), trackRow)),
  };
}
const seek = await thumbOffset('#seekBar', 0.5, 14);
check('seek thumb is on the middle of the track', Math.abs(seek.offset) <= 1, `offset ${seek.offset}px, thumb ${seek.span}px tall`);
check('seek track is filled up to the thumb', seek.filledAt && seek.filledAt(0.25) && !seek.filledAt(0.8));
const vol = await thumbOffset('#volBar', 1, 12);
check('volume thumb is on the middle of the track', Math.abs(vol.offset) <= 1, `offset ${vol.offset}px, thumb ${vol.span}px tall`);
await win.screenshot({ path: `${OUT}/audio-light.png` });
check('an audio file has no Expand button', !(await f.locator('#btnExpand').isVisible()));

// ── Sidebar ──
await f.locator('#btnSidebar').click();
check('the playlist can be hidden', !(await f.locator('.playlist').isVisible()) && (await f.locator('#btnSidebar').getAttribute('aria-pressed')) === 'true');
await f.locator('#btnSidebar').click();
check('…and shown again', await f.locator('.playlist').isVisible());

// ── Video: Expand ──
await f.evaluate(() => window.__playerAddTrack('/home/user1/Music/media-test/clip.webm'));
await until(() => f.evaluate(() => document.getElementById('playerRight').classList.contains('video-mode') && document.getElementById('playerVideo').videoWidth > 0));
await f.evaluate(() => { const v = document.getElementById('playerVideo'); v.muted = true; return v.play().catch(() => {}); });
check('a video shows the Expand button', await f.locator('#btnExpand').isVisible());
await win.screenshot({ path: `${OUT}/video-light.png` });
await f.locator('#btnExpand').click();
const geo = () => f.evaluate(() => {
  const r = (el) => el.getBoundingClientRect();
  const v = r(document.getElementById('playerVideo')), m = r(document.getElementById('mainArea'));
  return { expanded: document.body.classList.contains('expanded'), idle: document.body.classList.contains('idle'), vw: v.width, vh: v.height, ww: innerWidth, wh: innerHeight, controlsBottom: m.bottom, opacity: getComputedStyle(document.getElementById('mainArea')).opacity, playlist: getComputedStyle(document.querySelector('.playlist')).display };
});
let g = await geo();
check('Expand: the video fills the window', g.expanded && g.playlist === 'none' && Math.abs(g.vw - g.ww) <= 1 && Math.abs(g.vh - g.wh) <= 1, JSON.stringify(g));
check('Expand: the controls lie over the video', Math.abs(g.controlsBottom - g.wh) <= 1);
await win.screenshot({ path: `${OUT}/video-expanded-light.png` });
await page.mouse.move(5, 5);
g = await until(async () => { const x = await geo(); return x.idle && x.opacity === '0' ? x : null; }, 6000);
check('Expand: the controls fade while the mouse rests', !!g);
const vbox = await f.locator('#playerVideo').boundingBox();
await page.mouse.move(vbox.x + vbox.width / 2, vbox.y + vbox.height / 2);
await page.mouse.move(vbox.x + vbox.width / 2 + 10, vbox.y + vbox.height / 2);
g = await until(async () => { const x = await geo(); return !x.idle ? x : null; }, 2000);
check('…and come back when it moves', !!g);
await page.mouse.click(vbox.x + vbox.width / 2, vbox.y + 40);
await page.keyboard.press('Escape');
check('Esc goes back', !(await geo()).expanded);
await page.mouse.click(vbox.x + vbox.width / 2, vbox.y + 40);
await page.keyboard.press('f');
check('F expands', (await geo()).expanded);
await f.locator('#playerVideo').dblclick();
check('a double-click on the video goes back', !(await geo()).expanded);
await f.locator('#btnExpand').click();
await page.evaluate(() => window.platform.host.callCommand('set-appearance-mode', 'dark'));
await sleep(400);
await f.locator('#playerVideo').hover();
await win.screenshot({ path: `${OUT}/video-expanded-dark.png` });
await f.evaluate(() => window.__playerAddTrack('/home/user1/Music/media-test/tone.wav'));
await until(() => f.evaluate(() => !document.getElementById('playerRight').classList.contains('video-mode')));
check('opening an audio file leaves Expand', !(await geo()).expanded && (await f.locator('.playlist').isVisible()));

check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
