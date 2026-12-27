// Probe: does a board's WebREPL take raw-paste mode in a way a browser can follow? A browser
// accepts only text frames that are whole UTF-8, and raw-paste's answer carries the window size as
// two raw bytes ("R\x01" + little-endian). This logs in, enters the raw REPL, asks for raw-paste,
// prints the bytes of each frame and whether it is valid UTF-8, runs one print through raw-paste,
// then checks characters beyond ASCII in plain raw mode and at the friendly prompt, and leaves the
// raw REPL (no reset, nothing written to the board).
// Usage: node testing/scripts/probe-webrepl-paste.mjs <host> <password> [port]
import { openWebRepl } from './lib/webrepl-client.mjs';

const [host, password, port = '8266'] = process.argv.slice(2);
if (!host || !password) { console.log('Usage: node testing/scripts/probe-webrepl-paste.mjs <host> <password> [port]'); process.exit(2); }
const strict = new TextDecoder('utf-8', { fatal: true });
const valid = (b) => { try { strict.decode(b); return true; } catch (_) { return false; } };
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join(' ');
const r = await openWebRepl(host, Number(port), password);
let mark = r.payloads.length;
const framesSince = () => { const out = r.payloads.slice(mark); mark = r.payloads.length; return out; };
r.send('\r\x03\x03');
await r.waitFor(/>>> $/, 5000);
let at = r.text.length;
r.send('\x01');
await r.waitFor(/raw REPL; CTRL-B to exit\r\n>/, 5000, at);
framesSince();
r.send('\x05A\x01');
await new Promise((res) => setTimeout(res, 800));
const answer = framesSince();
const bytes = Buffer.concat(answer.map((f) => f.bytes));
console.log('raw-paste answer:', answer.map((f) => `[op ${f.op}: ${hex(f.bytes)}${valid(f.bytes) ? '' : '  NOT valid UTF-8'}]`).join(' '));
let ok = false;
if (bytes[0] === 0x52 && bytes[1] === 0x01) {
  const win = bytes[2] | (bytes[3] << 8);
  console.log(`raw-paste supported, window ${win} bytes`);
  at = r.text.length;
  r.send('print("wb paste ok", 21 * 2)\x04');
  try { await r.waitFor(/wb paste ok 42/, 5000, at); ok = true; } catch (e) { console.log(String(e.message)); }
} else if (bytes[0] === 0x52 && bytes[1] === 0x00) console.log('raw-paste not supported (plain raw REPL)');
else { console.log('unexpected answer: leaving the raw REPL'); r.send('\x02'); await new Promise((res) => setTimeout(res, 300)); await r.close(); process.exit(1); }
const run = framesSince();
console.log('frames while running:', run.length, run.every((f) => valid(f.bytes)) ? 'all valid UTF-8' : `INVALID: ${run.filter((f) => !valid(f.bytes)).map((f) => hex(f.bytes)).join(' | ')}`);
// Plain raw mode (what ESP Workbench uses over WebREPL) with characters beyond ASCII in the code,
// then the same at the friendly prompt, whose line editor may drop them.
let rawUtf8 = false, lineUtf8 = false;
// Never send Ctrl-D to an empty raw REPL: that's a soft reset, after which the board runs boot.py
// but not main.py. The raw-paste run above already ended with its own Ctrl-D; wait for its prompt.
await r.waitFor(/\x04>$/, 5000, at).catch(() => {});
at = r.text.length;
r.send('print("raw", "°C ✓ 😀")\x04');
try { await r.waitFor(/raw °C ✓ 😀/, 5000, at); rawUtf8 = true; } catch (_) { /* reported below */ }
console.log(`plain raw mode, UTF-8 in the code: ${rawUtf8 ? 'arrives intact' : `LOST (${JSON.stringify(r.text.slice(at).slice(-80))})`}`);
r.send('\x02');
await r.waitFor(/>>> $/, 5000, at).catch(() => {});
at = r.text.length;
r.send('print("line", "°C")\r');
await r.waitFor(/>>> $/, 5000, at).catch(() => {});
lineUtf8 = /line °C/.test(r.text.slice(at));
console.log(`friendly prompt, UTF-8 typed: ${lineUtf8 ? 'kept' : `dropped by the line editor (${JSON.stringify(r.text.slice(at).slice(0, 80))})`}`);
await new Promise((res) => setTimeout(res, 300));
await r.close();
const allValid = answer.concat(run).every((f) => valid(f.bytes));
console.log(ok && allValid ? 'RESULT: raw-paste works in text frames a browser accepts' : `RESULT: ${ok ? '' : 'raw-paste run failed; '}${allValid ? '' : 'a frame is not valid UTF-8 (a browser would drop the connection)'}`);
process.exit(ok && allValid ? 0 : 1);
