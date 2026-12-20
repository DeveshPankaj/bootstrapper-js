// Spike: can Pyodide run in a Web Worker here, and can input() block through JSPI (run_sync)?
// Usage: node testing/scripts/debug/spike-pyodide-worker.mjs [version]   (needs network to jsdelivr)
import { chromium } from 'playwright';

const VERSION = process.argv[2] || '0.29.5';
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto('about:blank');
const out = await page.evaluate(async (version) => {
  const src = `
    importScripts('https://cdn.jsdelivr.net/pyodide/v${version}/full/pyodide.js');
    let pending = null;
    self.getInput = (p) => new Promise((res) => { pending = res; postMessage({ t: 'input', p }); });
    self.onmessage = async (e) => {
      if (e.data.t === 'answer') { pending(e.data.v); return; }
      const t0 = performance.now();
      try {
        const py = await loadPyodide({ indexURL: 'https://cdn.jsdelivr.net/pyodide/v${version}/full/' });
        const loadMs = Math.round(performance.now() - t0);
        const can = py.runPython('from pyodide.ffi import can_run_sync; can_run_sync()');
        let got = null, err = null;
        try {
          got = await py.runPythonAsync(\`
import js
from pyodide.ffi import run_sync
def f():
    return run_sync(js.getInput("name? "))
f().upper()
\`);
        } catch (x) { err = String(x).slice(-300); }
        postMessage({ t: 'done', loadMs, can, got, err, ver: py.version, pyver: py.runPython('import sys; sys.version.split()[0]') });
      } catch (x) { postMessage({ t: 'done', fatal: String(x) }); }
    };`;
  const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
  return await new Promise((resolve) => {
    w.onmessage = (e) => {
      if (e.data.t === 'input') w.postMessage({ t: 'answer', v: 'ada' });
      else resolve(e.data);
    };
    w.onerror = (e) => resolve({ workerError: e.message });
    w.postMessage({ t: 'go' });
    setTimeout(() => resolve({ timeout: true }), 90000);
  });
}, VERSION);
console.log(VERSION, JSON.stringify(out));
console.log('chromium', browser.version());
await browser.close();
