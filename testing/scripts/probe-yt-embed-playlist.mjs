// What YouTube's embed player reports about a playlist over its postMessage API, and what
// oEmbed answers for a playlist link (YouTube Player's "Import playlist" relies on both).
// Contacts YouTube. Usage: node testing/scripts/probe-yt-embed-playlist.mjs [listId] [--headed]
import { chromium } from 'playwright';

const list = process.argv.slice(2).find(a => !a.startsWith('--')) || 'UU_x5XG1OV2P6uZZ5FSM9Ttw';
const ORIGIN = 'https://probe.test';
const browser = await chromium.launch({ headless: !process.argv.includes('--headed'), args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage();
await page.route(`${ORIGIN}/**`, route => route.fulfill({ status: 200, contentType: 'text/html', body: `<!doctype html><body>
<iframe id="f" width="480" height="270" allow="autoplay" src="https://www.youtube-nocookie.com/embed/videoseries?list=${list}&enablejsapi=1&autoplay=0&mute=1&origin=${encodeURIComponent(ORIGIN)}"></iframe>
<script>
  window.msgs = [];
  addEventListener('message', e => { if (e.origin.includes('youtube')) try { window.msgs.push(JSON.parse(e.data)); } catch (_) {} });
  const f = document.getElementById('f');
  f.addEventListener('load', () => { const t = setInterval(() => f.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }), '*'), 250); setTimeout(() => clearInterval(t), 8000); });
</script></body>` }));
await page.goto(`${ORIGIN}/`);
await page.waitForTimeout(9000);
const msgs = await page.evaluate(() => window.msgs);
console.log('messages:', msgs.length, [...new Set(msgs.map(m => m.event))].join(', '));
const withList = msgs.filter(m => m.info && Array.isArray(m.info.playlist));
console.log('messages with info.playlist:', withList.length);
if (withList.length) {
    const last = withList[withList.length - 1].info;
    console.log('playlist length:', last.playlist.length, 'first ids:', last.playlist.slice(0, 5).join(' '), '| playlistIndex:', last.playlistIndex);
}
const keys = new Set(); for (const m of msgs) if (m.info && typeof m.info === 'object') Object.keys(m.info).forEach(k => keys.add(k));
console.log('info keys seen:', [...keys].sort().join(' '));
const errors = msgs.filter(m => m.event === 'onError'); if (errors.length) console.log('errors:', JSON.stringify(errors));

// oEmbed for the playlist link: status, CORS header, title.
for (const url of [`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/playlist?list=${list}`)}`, `https://noembed.com/embed?url=${encodeURIComponent(`https://www.youtube.com/playlist?list=${list}`)}`]) {
    const r = await page.evaluate(async u => { try { const res = await fetch(u, { credentials: 'omit' }); return { status: res.status, body: (await res.text()).slice(0, 200) }; } catch (e) { return { error: String(e) }; } }, url);
    console.log(new URL(url).host, JSON.stringify(r));
}
await browser.close();
