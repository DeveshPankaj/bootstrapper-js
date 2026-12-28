#!/usr/bin/env node
// ytdl-proxy.mjs: the network half of the web OS's YouTube Player downloads. Node 18 or newer, no
// dependencies, nothing else to install.
//
// The app runs yt-dlp and ffmpeg inside the browser (Python in WebAssembly). What a web page can't do is
// read YouTube's servers: they don't send the CORS headers a browser needs. So the app sends each request
// here, and this script passes it on to YouTube and hands the answer back. It downloads nothing by itself
// and keeps no files.
//
//   the app (browser: yt-dlp, ffmpeg) ──HTTP, pairing code──▶ this proxy (127.0.0.1) ──HTTPS──▶ YouTube
//
//   node ytdl-proxy.mjs          run it; it prints the pairing line to paste into the app
//   node ytdl-proxy.mjs help     the options
//
// Only YouTube's own servers can be reached (youtube.com, youtu.be, googlevideo.com, ytimg.com and a few
// more, over HTTPS, at public addresses), so the proxy can't be used to reach anything else, your home
// network included. It listens on 127.0.0.1 only, and every request must carry the pairing code it prints
// (kept in ~/.wos-ytdl-proxy.json, readable by you only), so other web pages can't use it.

import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, chmodSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERSION = '1.0.0';
const PROTOCOL = 1;
export const DEFAULT_PORT = 7824;
const MAX_BODY = 2 * 1024 * 1024;   // request bodies (YouTube's API calls are a few KB)
const MAX_INFLIGHT = 24;
const TIMEOUT = 30e3;               // no answer, or no data, for this long ends a request

// The hosts yt-dlp talks to for a YouTube video. `sub`: subdomains too.
const HOSTS = [
  { host: 'youtube.com', sub: true },
  { host: 'youtu.be', sub: true },
  { host: 'youtube-nocookie.com', sub: true },
  { host: 'googlevideo.com', sub: true },       // the video and audio streams
  { host: 'ytimg.com', sub: true },             // thumbnails
  { host: 'ggpht.com', sub: true },
  { host: 'googleusercontent.com', sub: true },
  { host: 'youtubei.googleapis.com', sub: false }, // the API some YouTube apps use
];

// Request headers never passed on (the proxy sets its own, or they belong to this hop).
const DROP_REQUEST = new Set(['host', 'connection', 'keep-alive', 'proxy-authorization', 'proxy-connection', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'content-length', 'accept-encoding', 'expect', 'http2-settings']);
// Response headers never passed back: this hop's, and page policies yt-dlp has no use for.
const DROP_RESPONSE = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-security-policy',
  'content-security-policy-report-only', 'report-to', 'reporting-endpoints', 'nel', 'permissions-policy',
  'cross-origin-opener-policy', 'cross-origin-opener-policy-report-only', 'cross-origin-resource-policy',
  'cross-origin-embedder-policy', 'origin-trial', 'alt-svc', 'accept-ch', 'strict-transport-security', 'p3p']);

// ── Options ──────────────────────────────────────────────────────────────────
export function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) fail(`${a} needs a value.`); return argv[++i]; };
    if (a === '--port') opts.port = Number(val());
    else if (a === '--state') opts.state = val();
    else if (a === '--origin') (opts.origins = opts.origins || []).push(val().replace(/\/$/, ''));
    else if (a === '--new-code') opts.newCode = true;
    else if (a === '--verbose' || a === '-v') opts.verbose = true;
    else if (a === '-h' || a === '--help') opts._.unshift('help');
    else opts._.push(a);
  }
  opts.state = resolve(opts.state || process.env.WOS_YTDL_STATE || join(homedir(), '.wos-ytdl-proxy.json'));
  const saved = readState(opts.state) || {};
  opts.port = opts.port || Number(process.env.WOS_YTDL_PORT) || saved.port || DEFAULT_PORT;
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) fail('--port must be a port number.');
  // Tests only: one more origin the proxy may reach (http on 127.0.0.1), e.g. a fake video server.
  opts.testOrigin = parseTestOrigin(process.env.WOS_YTDL_PROXY_TEST_ORIGIN);
  return opts;
}
function parseTestOrigin(text) {
  if (!text) return null;
  try {
    const u = new URL(text);
    if (u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.port) return u.origin;
  } catch (_) { /* below */ }
  fail('WOS_YTDL_PROXY_TEST_ORIGIN must be http://127.0.0.1:PORT.');
}
function fail(message, code = 1) {
  process.stderr.write(`ytdl-proxy: ${message}\n`);
  process.exit(code);
}

export const HELP = `ytdl-proxy.mjs ${VERSION}: lets the web OS's YouTube Player download from YouTube.

  node ytdl-proxy.mjs [options]     run it, then paste the pairing line it prints into the app

Options:
  --port N         the port (default ${DEFAULT_PORT}, or the one it ran on last)
  --origin URL     only accept the app from this site (e.g. https://you.github.io); repeatable
  --new-code       make a new pairing code (the app then needs the new line)
  --verbose        print each request

It reaches only YouTube's servers, over HTTPS. yt-dlp and ffmpeg run in the browser, so there is
nothing else to install. Download only videos you have the right to keep.
`;

// ── State: the port and the pairing code ─────────────────────────────────────
function readState(path) { try { return JSON.parse(readFileSync(path, 'utf8')); } catch (_) { return null; } }
function ensureState(opts) {
  const old = readState(opts.state) || {};
  const token = !opts.newCode && /^ytp_[\w-]{20,}$/.test(old.token || '') ? old.token : `ytp_${randomBytes(18).toString('base64url')}`;
  const state = { ...old, port: opts.port, token };
  if (state.token !== old.token || state.port !== old.port) {
    writeFileSync(opts.state, JSON.stringify(state, null, 2), { mode: 0o600 });
    try { chmodSync(opts.state, 0o600); } catch (_) { /* not on this system */ }
  }
  return state;
}

// ── Where requests may go ────────────────────────────────────────────────────
// The target as a URL, or an Error saying why not.
export function checkTarget(text, testOrigin = null) {
  let u;
  try { u = new URL(String(text || '')); } catch (_) { return new Error('Not a URL.'); }
  if (u.username || u.password) return new Error('Not allowed: a URL with a user name.');
  if (testOrigin && u.origin === testOrigin) return u;
  if (u.protocol !== 'https:') return new Error('Not allowed: HTTPS only.');
  if (u.port && u.port !== '443') return new Error('Not allowed: another port.');
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (net.isIP(host)) return new Error('Not allowed: an address, not a YouTube host.');
  if (!HOSTS.some((h) => host === h.host || (h.sub && host.endsWith(`.${h.host}`)))) return new Error(`Not allowed: ${host} isn't one of YouTube's servers.`);
  return u;
}

// Addresses a public host never has: this computer, the home network, and the like.
export function isPrivateAddress(address) {
  const a = String(address || '').toLowerCase();
  if (net.isIPv4(a)) {
    const [p, q] = a.split('.').map(Number);
    return p === 0 || p === 10 || p === 127 || (p === 100 && q >= 64 && q <= 127) || (p === 169 && q === 254)
      || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168) || (p === 198 && (q === 18 || q === 19)) || p >= 224;
  }
  if (net.isIPv6(a)) {
    const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return a === '::' || a === '::1' || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^ff/.test(a);
  }
  return true;
}
// A DNS lookup that refuses private answers, so a name can't be pointed at the home network.
function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, list) => {
    if (err) return callback(err);
    const ok = list.filter((r) => !isPrivateAddress(r.address));
    if (!ok.length) return callback(Object.assign(new Error(`${hostname} has no public address.`), { code: 'EPRIVATE' }));
    if (options && options.all) return callback(null, ok);
    callback(null, ok[0].address, ok[0].family);
  });
}

// Header lists cross as base64url JSON [[name, value], ...]: names and values of any text, repeats kept.
export const encodeHeaders = (pairs) => Buffer.from(JSON.stringify(pairs), 'utf8').toString('base64url');
export function decodeHeaders(text) {
  if (!text) return [];
  let list;
  try { list = JSON.parse(Buffer.from(String(text), 'base64url').toString('utf8')); } catch (_) { throw Object.assign(new Error('Bad X-Headers.'), { status: 400 }); }
  if (!Array.isArray(list) || list.length > 100) throw Object.assign(new Error('Bad X-Headers.'), { status: 400 });
  return list.filter((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === 'string' && typeof p[1] === 'string');
}

// ── Serve ────────────────────────────────────────────────────────────────────
// The request handler, for serve() and for wos-proxy.mjs (which mounts it under /ytdl on its own
// port, with its own pairing code). state: { port, token }: the port the Host header must name, and
// the code the app must send.
export function createHandler(opts, state) {
  const expected = Buffer.from(`Bearer ${state.token}`);
  let inflight = 0;

  return (req, res) => {
    const origin = req.headers.origin;
    const cors = origin ? {
      'access-control-allow-origin': origin, vary: 'Origin',
      'access-control-expose-headers': 'x-upstream-status, x-upstream-headers, x-proxy-error',
    } : {};
    const send = (status, body, headers = {}) => {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
      res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json', 'cache-control': 'no-store', ...cors, ...headers });
      res.end(status === 204 ? undefined : text);
    };
    const refuse = (status, error, code) => send(status, { error }, { 'x-proxy-error': code });

    // A page on another site can't reach us through a DNS name pointing at 127.0.0.1.
    const host = String(req.headers.host || '');
    if (![`127.0.0.1:${state.port}`, `localhost:${state.port}`].includes(host)) return refuse(421, 'Wrong host.', 'host');
    if (opts.origins && origin && !opts.origins.includes(origin)) return refuse(403, 'This site isn\'t allowed (--origin).', 'origin');
    if (req.method === 'OPTIONS') {
      return send(204, '', {
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type, x-target, x-method, x-headers',
        'access-control-max-age': '600',
        // Chrome asks before a public site talks to this computer (Private Network Access).
        ...(req.headers['access-control-request-private-network'] ? { 'access-control-allow-private-network': 'true' } : {}),
      });
    }
    const path = String(req.url || '/').split('?')[0];
    if (req.method === 'GET' && path === '/') return send(200, `ytdl-proxy ${VERSION}. Paste the pairing line it printed into YouTube Player (Download, under the video).\n`);
    const auth = Buffer.from(String(req.headers.authorization || ''));
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return refuse(401, 'The pairing code doesn\'t match this proxy.', 'auth');

    if (req.method === 'GET' && path === '/v1/status') {
      return send(200, { name: 'wos-ytdl-proxy', version: VERSION, protocol: PROTOCOL, hosts: HOSTS.map((h) => (h.sub ? `*.${h.host}` : h.host)) });
    }
    if (req.method !== 'POST' || path !== '/v1/fetch') return refuse(404, 'Not found.', 'path');

    // ── POST /v1/fetch: X-Target, X-Method, X-Headers; the body is the upstream body ──
    const target = checkTarget(req.headers['x-target'], opts.testOrigin);
    if (target instanceof Error) return refuse(403, target.message, 'target');
    const method = String(req.headers['x-method'] || 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'POST'].includes(method)) return refuse(400, 'Only GET, HEAD and POST.', 'method');
    let pairs;
    try { pairs = decodeHeaders(req.headers['x-headers']); } catch (e) { return refuse(400, e.message, 'headers'); }
    if (inflight >= MAX_INFLIGHT) return refuse(503, 'Too many requests at once.', 'busy');

    const chunks = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size > MAX_BODY) { refuse(413, 'The request body is too big.', 'size'); req.destroy(); return; }
      chunks.push(d);
    });
    req.on('end', () => {
      if (res.headersSent || res.destroyed) return;
      const body = method === 'POST' ? Buffer.concat(chunks) : null;
      const headers = {};
      for (const [k, v] of pairs) {
        const name = k.toLowerCase().trim();
        if (!name || DROP_REQUEST.has(name) || name.startsWith('proxy-') || /[\r\n]/.test(v) || !/^[!#$%&'*+.^_`|~\w-]+$/.test(name)) continue;
        headers[name] = headers[name] ? `${headers[name]}, ${v}` : v;
      }
      headers['accept-encoding'] = 'gzip, deflate, br';
      if (!headers['user-agent']) headers['user-agent'] = 'Mozilla/5.0';
      if (body) headers['content-length'] = String(body.length);

      inflight++;
      let done = false;
      const finish = () => { if (!done) { done = true; inflight--; } };
      res.on('close', finish);
      const isTest = opts.testOrigin && target.origin === opts.testOrigin;
      const lib = isTest ? http : https;
      let up;
      try {
        up = lib.request(target, { method, headers, lookup: isTest ? undefined : publicLookup, timeout: TIMEOUT }, (upRes) => {
          const enc = String(upRes.headers['content-encoding'] || '').trim().toLowerCase();
          const decoder = method === 'HEAD' ? null
            : enc === 'gzip' || enc === 'x-gzip' ? zlib.createGunzip()
            : enc === 'deflate' ? zlib.createInflate()
            : enc === 'br' ? zlib.createBrotliDecompress() : null;
          const out = [];
          for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
            const name = upRes.rawHeaders[i];
            const lower = name.toLowerCase();
            if (DROP_RESPONSE.has(lower)) continue;
            if (decoder && (lower === 'content-encoding' || lower === 'content-length')) continue;
            out.push([name, upRes.rawHeaders[i + 1]]);
          }
          if (opts.verbose) process.stdout.write(`${upRes.statusCode} ${method} ${target.host}${target.pathname.slice(0, 60)}\n`);
          res.writeHead(200, {
            ...cors, 'content-type': 'application/octet-stream', 'cache-control': 'no-store',
            'x-upstream-status': String(upRes.statusCode), 'x-upstream-headers': encodeHeaders(out),
          });
          const stream = decoder ? upRes.pipe(decoder) : upRes;
          if (decoder) upRes.on('error', (e) => decoder.destroy(e));
          pipeline(stream, res, () => { finish(); });
        });
      } catch (e) {
        finish();
        return refuse(400, `Bad request: ${e.message}`, 'request');
      }
      up.on('timeout', () => up.destroy(Object.assign(new Error('YouTube didn\'t answer in time.'), { code: 'ETIMEDOUT' })));
      up.on('error', (e) => {
        finish();
        if (opts.verbose) process.stdout.write(`ERR ${method} ${target.host}: ${e.code || e.message}\n`);
        if (!res.headersSent) refuse(e.code === 'ETIMEDOUT' ? 504 : 502, e.code === 'EPRIVATE' ? e.message : `Couldn't reach ${target.host}: ${e.code || e.message}`, 'upstream');
        else res.destroy();
      });
      // The app went away (cancelled, or closed): stop the request to YouTube too.
      res.on('close', () => { if (!res.writableFinished) up.destroy(); });
      up.end(body || undefined);
    });
    req.on('error', () => res.destroy());
  };
}

// onError(error, state): the server couldn't start (e.g. the port is taken); without it, the process
// ends. quiet: print no banner and leave Ctrl-C to the caller.
export function serve(opts, { onListening, onError, quiet = false } = {}) {
  const state = ensureState(opts);
  const server = http.createServer(createHandler(opts, state));
  server.on('error', (e) => {
    if (onError) return onError(e, state);
    return fail(e.code === 'EADDRINUSE' ? `Port ${state.port} is taken (the proxy is already running?). Try --port.` : e.message);
  });
  server.listen(state.port, '127.0.0.1', () => {
    if (!quiet) {
      process.stdout.write(`ytdl-proxy ${VERSION} on 127.0.0.1:${state.port}\n`);
      process.stdout.write('It reaches only YouTube\'s servers. yt-dlp and ffmpeg run in the browser.\n');
      process.stdout.write(`\nPaste this line into the app:\n\n  http://127.0.0.1:${state.port}#${state.token}\n\n`);
    }
    if (onListening) onListening(server, state);
  });
  if (!quiet) {
    const stop = () => process.exit(0);
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }
  return server;
}

// Run as a script, not as part of wos-proxy.mjs (the one helper for every app, built from this file).
const isMain = !globalThis.__WOS_PROXY__ && !!process.argv[1] && (() => {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch (_) { return false; }
})();
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts._[0] === 'help') process.stdout.write(HELP);
  else if (opts._.length && opts._[0] !== 'serve') fail(`Unknown: ${opts._[0]}. Run: node ytdl-proxy.mjs help`);
  else serve(opts);
}
