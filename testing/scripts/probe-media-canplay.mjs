// What this Playwright Chromium says it can play (canPlayType), and whether it really plays an H.264/AAC
// MP4 and a VP9/Opus WebM: YouTube Player's tests depend on it (a downloaded copy plays in the window).
// Usage: node testing/scripts/probe-media-canplay.mjs [file ...]   (default: the fake video site's media)
import { chromium } from 'playwright';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const CACHE = 'testing/.cache/fake-video-site';
const files = process.argv.slice(2).length ? process.argv.slice(2)
    : existsSync(CACHE) ? readdirSync(CACHE).filter((f) => /\.(mp4|m4a|webm|mp3)$/.test(f)).map((f) => join(CACHE, f)) : [];
const TYPES = { mp4: 'video/mp4', m4a: 'audio/mp4', webm: 'video/webm', mp3: 'audio/mpeg' };
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage();
await page.setContent('<video muted></video>');
console.log(await page.evaluate(() => {
    const v = document.createElement('video');
    return Object.fromEntries(['video/mp4', 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"', 'video/webm', 'video/webm; codecs="vp9, opus"', 'video/x-matroska', 'audio/mp4', 'audio/mpeg', 'audio/ogg'].map((t) => [t, v.canPlayType(t)]));
}));
for (const file of files) {
    const ext = file.split('.').pop();
    const result = await page.evaluate(async ([b64, type]) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const v = document.querySelector('video');
        v.src = URL.createObjectURL(new Blob([bytes], { type }));
        return new Promise((resolve) => {
            const t = setTimeout(() => resolve({ timeout: true, time: v.currentTime }), 8000);
            v.onerror = () => { clearTimeout(t); resolve({ error: v.error && v.error.code, message: v.error && v.error.message }); };
            v.ontimeupdate = () => { if (v.currentTime > 0.2) { clearTimeout(t); resolve({ played: v.currentTime, video: v.videoWidth + 'x' + v.videoHeight }); } };
            v.play().catch((e) => resolve({ play: e.name }));
        });
    }, [readFileSync(file).toString('base64'), TYPES[ext] || 'application/octet-stream']);
    console.log(file, JSON.stringify(result));
}
await browser.close();
