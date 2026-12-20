// Browser facts for the Claude app's screen feature: can a page capture its own tab
// (getDisplayMedia with preferCurrentTab) under Playwright, are the frames the real page, and does
// Region Capture (CropTarget + track.cropTo) confirm that the capture is this tab?
// Tries the default headless shell and the new headless mode, each with and without
// --auto-accept-this-tab-capture.
// Usage: node testing/scripts/spike-tab-capture.mjs
import { chromium } from 'playwright';
import http from 'node:http';

const PAGE = `<!doctype html><html><body style="margin:0;background:rgb(255,0,0)">
<div id="box" style="position:fixed;left:100px;top:100px;width:200px;height:200px;background:rgb(0,0,255)"></div>
<button id="go" style="position:fixed;left:400px;top:20px">capture</button>
<script>
window.result = null;
document.getElementById('go').onclick = async () => {
  const out = {};
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: 'browser' }, audio: false, preferCurrentTab: true, selfBrowserSurface: 'include', surfaceSwitching: 'exclude' });
    const track = stream.getVideoTracks()[0];
    out.settings = track.getSettings();
    out.label = track.label;
    out.hasCropTo = typeof track.cropTo === 'function';
    out.hasCropTarget = typeof window.CropTarget === 'function';
    if (out.hasCropTo && out.hasCropTarget) {
      try { await track.cropTo(await CropTarget.fromElement(document.documentElement)); out.crop = 'ok'; } catch (e) { out.crop = String(e); }
      try { await track.cropTo(null); } catch (_) {}
    }
    const video = document.createElement('video');
    video.muted = true; video.srcObject = stream; await video.play();
    await new Promise((r) => setTimeout(r, 500));
    const c = document.createElement('canvas'); c.width = video.videoWidth; c.height = video.videoHeight;
    const g = c.getContext('2d'); g.drawImage(video, 0, 0);
    const sx = c.width / innerWidth;
    const px = (x, y) => Array.from(g.getImageData(Math.round(x * sx), Math.round(y * sx), 1, 1).data.slice(0, 3));
    out.frame = [c.width, c.height]; out.viewport = [innerWidth, innerHeight, devicePixelRatio];
    out.atBox = px(200, 200); out.atBg = px(600, 400);
    track.stop();
  } catch (e) { out.error = String(e); }
  window.result = out;
};
</script></body></html>`;

const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); }).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const url = `http://localhost:${server.address().port}/`;

const variants = [
    { name: 'headless shell, auto-accept', opts: { args: ['--auto-accept-this-tab-capture'] } },
    { name: 'headless shell, fake UI', opts: { args: ['--use-fake-ui-for-media-stream'] } },
    { name: 'new headless, auto-accept', opts: { channel: 'chromium', args: ['--auto-accept-this-tab-capture'] } },
    { name: 'new headless, fake UI', opts: { channel: 'chromium', args: ['--use-fake-ui-for-media-stream'] } },
];
for (const v of variants) {
    let browser;
    try {
        browser = await chromium.launch(v.opts);
        const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
        await page.goto(url);
        await page.click('#go');
        await page.waitForFunction(() => window.result, null, { timeout: 15000 });
        const r = await page.evaluate(() => window.result);
        const real = r.atBox && r.atBox[2] > 200 && r.atBox[0] < 60 && r.atBg[0] > 200 && r.atBg[2] < 60;
        console.log(`${v.name}: ${r.error ? 'ERROR ' + r.error : real ? 'REAL TAB PIXELS' : 'frames are not the page'}  ${JSON.stringify(r)}`);
    } catch (e) {
        console.log(`${v.name}: FAILED ${String(e.message || e).split('\n')[0]}`);
    } finally {
        await browser?.close();
    }
}
server.close();
