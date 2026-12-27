// A small video site for YouTube Player's download tests: a DASH manifest with separate video (two
// sizes) and audio, so yt-dlp (its generic extractor) offers qualities, downloads two parts and the app
// joins them, just as it does for YouTube. The media are made once with this computer's ffmpeg.
//
//   const site = await startFakeVideoSite();   // { origin, url (the manifest), close(), requests }
//
// Paths: /video.mpd, /v360.mp4, /v180.mp4, /a.m4a (Range requests supported), /gone.mpd (404),
// /slow.mpd (the same, but media trickle out slowly: for cancel tests).
// For the relay's own checks: /redirect (302 to /video.mpd), /gzip (a gzip-encoded body), /echo (the
// request's method, headers and body as JSON), /cookies (two Set-Cookie headers).
import http from 'node:http';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CACHE = join(ROOT, 'testing', '.cache', 'fake-video-site');
const SECONDS = 3;

function make(file, args) {
  const out = join(CACHE, file);
  if (existsSync(out)) return out;
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, out], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg failed making ${file}: ${r.stderr || r.error}`);
  return out;
}

export function makeMedia() {
  mkdirSync(CACHE, { recursive: true });
  const video = (h) => ['-f', 'lavfi', '-i', `testsrc2=duration=${SECONDS}:size=${Math.round(h * 16 / 9)}x${h}:rate=25`,
    '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '25', '-movflags', '+faststart'];
  return {
    'v360.mp4': make('v360.mp4', video(360)),
    'v180.mp4': make('v180.mp4', video(180)),
    'a.m4a': make('a.m4a', ['-f', 'lavfi', '-i', `sine=frequency=440:duration=${SECONDS}`, '-vn', '-c:a', 'aac', '-b:a', '96k']),
  };
}

function manifest(media) {
  const size = (f) => statSync(media[f]).size;
  const bw = (f) => Math.round(size(f) * 8 / SECONDS);
  return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT${SECONDS}S" minBufferTime="PT1S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">
  <Period>
    <AdaptationSet mimeType="video/mp4" contentType="video">
      <Representation id="v360" bandwidth="${bw('v360.mp4')}" width="640" height="360" codecs="avc1.64001e"><BaseURL>v360.mp4</BaseURL></Representation>
      <Representation id="v180" bandwidth="${bw('v180.mp4')}" width="320" height="180" codecs="avc1.64000d"><BaseURL>v180.mp4</BaseURL></Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" contentType="audio" lang="en">
      <Representation id="a" bandwidth="${bw('a.m4a')}" codecs="mp4a.40.2" audioSamplingRate="44100"><BaseURL>a.m4a</BaseURL></Representation>
    </AdaptationSet>
  </Period>
</MPD>
`;
}

export function startFakeVideoSite({ port = 0 } = {}) {
  const media = makeMedia();
  const mpd = manifest(media);
  const requests = [];
  const server = http.createServer((req, res) => {
    const path = req.url.split('?')[0];
    requests.push({ method: req.method, path, range: req.headers.range || null, ua: req.headers['user-agent'] || null });
    if (path === '/redirect') { res.writeHead(302, { location: '/video.mpd' }); res.end(); return; }
    if (path === '/gzip') { res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' }); res.end(zlib.gzipSync('hello, gzip')); return; }
    if (path === '/cookies') { res.writeHead(200, [['Set-Cookie', 'a=1; Path=/'], ['Set-Cookie', 'b=2; Path=/'], ['Content-Type', 'text/plain']]); res.end('ok'); return; }
    if (path === '/echo') {
      const chunks = [];
      req.on('data', (d) => chunks.push(d));
      req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })); });
      return;
    }
    const slow = path.startsWith('/slow/');
    const name = path.replace(/^\/(slow\/)?/, '');
    if (name === 'video.mpd' || name === 'slow.mpd') {
      res.writeHead(200, { 'content-type': 'application/dash+xml' });
      res.end(name === 'slow.mpd' ? mpd.replace(/<BaseURL>/g, '<BaseURL>slow/') : mpd);
      return;
    }
    const file = media[name];
    if (!file) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not here.'); return; }
    const data = readFileSync(file);
    let start = 0, end = data.length - 1, status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      start = m[1] ? Number(m[1]) : Math.max(0, data.length - Number(m[2]));
      end = m[1] && m[2] ? Math.min(Number(m[2]), data.length - 1) : data.length - 1;
      status = 206;
    }
    const body = data.subarray(start, end + 1);
    res.writeHead(status, {
      'content-type': name.endsWith('.m4a') ? 'audio/mp4' : 'video/mp4', 'content-length': String(body.length), 'accept-ranges': 'bytes',
      ...(status === 206 ? { 'content-range': `bytes ${start}-${end}/${data.length}` } : {}),
    });
    if (req.method === 'HEAD') { res.end(); return; }
    if (!slow) { res.end(body); return; }
    // Trickle: 2 KB every 100 ms.
    let at = 0;
    const timer = setInterval(() => {
      if (res.destroyed) { clearInterval(timer); return; }
      res.write(body.subarray(at, at + 2048));
      at += 2048;
      if (at >= body.length) { clearInterval(timer); res.end(); }
    }, 100);
    res.on('close', () => clearInterval(timer));
  });
  return new Promise((ok) => server.listen(port, '127.0.0.1', () => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    ok({ origin, url: `${origin}/video.mpd`, media, requests, close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }) });
  }));
}
