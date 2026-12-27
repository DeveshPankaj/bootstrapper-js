// Probe: what does a connected WebREPL client receive when a second client tries to connect? The
// board rejects the second one and prints a note to the terminal, i.e. into the first client's
// stream. This logs in (A), lets a second client knock (B), and prints A's frames meanwhile.
// Nothing is written to the board; A only sits at the friendly prompt.
// Usage: node testing/scripts/probe-webrepl-concurrent.mjs <host> <password> [port]
import { openWebRepl } from './lib/webrepl-client.mjs';

const [host, password, port = '8266'] = process.argv.slice(2);
if (!host || !password) { console.log('Usage: node testing/scripts/probe-webrepl-concurrent.mjs <host> <password> [port]'); process.exit(2); }
const a = await openWebRepl(host, Number(port), password);
await new Promise((r) => setTimeout(r, 500));
const mark = a.payloads.length;
let b = null;
try { b = await openWebRepl(host, Number(port), password, { timeout: 3000 }); console.log('B got in (unexpected)'); } catch (e) { console.log(`B: ${e.message}`); }
await new Promise((r) => setTimeout(r, 1500));
const frames = a.payloads.slice(mark);
console.log(`A received ${frames.length} frame(s) meanwhile:`);
for (const f of frames) console.log(`  op ${f.op}: ${JSON.stringify(f.bytes.toString('utf8'))}`);
if (b) await b.close();
await a.close();
