/*
 * Python for the Terminal (`/bin/python.run`): Pyodide in a dedicated worker.
 *
 * It runs in a worker so that a runaway loop never freezes the desktop: Ctrl+C in the
 * terminal terminates the worker. `python.run` loads it from the immutable static copy
 * (/public/mount/usr/lib/py/terminal-worker.js), never from the vfs (decisions.md D1).
 *
 * Messages in:  init {cwd, roots, files, dirs, removed} · sync {files, dirs, removed}
 *               push {line} · block {source} (a paste) · reset · complete {id, text}
 *               job {mode: 'file'|'code'|'module', argv, path|code|module}
 *               input-reply {v: 'v<text>' | 'c' (Ctrl+C) | 'd' (Ctrl+D)}
 * Messages out: ready {version, python} · fatal {msg} · out {chunks: [{s, text}]}
 *               (s: 1 stdout, 2 stderr, 3 status) · more · input {prompt}
 *               completions {id, list}
 *               done {status: 'ok'|'error'|'exit', code, changes}
 *
 * Files: python.run copies the folders it shares (`roots`) into MEMFS at the same
 * paths and sends changes before each run; after each run this worker reports what
 * Python changed under the roots, and python.run writes it back to the vfs.
 */
'use strict';

const PYODIDE_JS = 'https://cdn.jsdelivr.net/npm/pyodide@0.26.4/pyodide.js';
const PYODIDE_SRI = 'sha384-i3R37b3tF+HWudsUf1VSEOY2YxwSNMqY8DQa9Z0O3xh+NkJ9o+yjcGyIi5huj+nB';
const PYODIDE_INDEX = 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/';

// MEMFS folders that belong to Pyodide itself (the standard library lives in /lib).
const RESERVED = ['/lib', '/dev', '/proc', '/sys', '/home/pyodide'];
const MAX_DEPTH = 8;
const MAX_ENTRIES = 5000;

let py = null;
let roots = [];
let snapshot = new Map(); // path -> 'd' | 'mtime:size', as last synced with the vfs
let askResolve = null;

const post = (message, transfer) => self.postMessage(message, transfer || []);

// ---- output --------------------------------------------------------------------------
// Output is batched so that a print loop doesn't post one message per line. Python
// can hold the thread for a long time, so a batch is also sent from inside a write once
// it is old or large enough, not only from the timer.

let chunks = [];
let chunkSize = 0;
let lastFlush = 0;
let flushTimer = 0;

function emit(stream, text) {
  if (!text) return;
  const last = chunks[chunks.length - 1];
  if (last && last.s === stream) last.text += text;
  else chunks.push({ s: stream, text });
  chunkSize += text.length;
  const now = Date.now();
  if (chunkSize > 16384 || now - lastFlush > 40) flushOut();
  else if (!flushTimer) flushTimer = setTimeout(flushOut, 40);
}

function flushOut() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = 0; }
  lastFlush = Date.now();
  if (!chunks.length) return;
  post({ t: 'out', chunks });
  chunks = [];
  chunkSize = 0;
}

function streamWriter(stream) {
  const decoder = new TextDecoder();
  return {
    isatty: true,
    write(buffer) {
      emit(stream, decoder.decode(buffer, { stream: true }));
      return buffer.length;
    },
  };
}

// Called from Python (input(), sys.stdin) through run_sync: the worker waits here while
// the terminal edits the line. 'v<text>' is a line, 'c' Ctrl+C, 'd' Ctrl+D.
self.wosAsk = (prompt) => new Promise((resolve) => {
  askResolve = resolve;
  flushOut();
  post({ t: 'input', prompt: String(prompt) });
});
self.wosSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- MEMFS sync ----------------------------------------------------------------------

const join = (dir, name) => (dir === '/' ? '/' + name : dir + '/' + name);
const isReserved = (p) => RESERVED.some((r) => p === r || p.startsWith(r + '/'));

function signature(path) {
  try {
    const st = py.FS.stat(path);
    if (py.FS.isDir(st.mode)) return 'd';
    if (py.FS.isFile(st.mode)) return `${+st.mtime}:${st.size}`;
  } catch (_) { /* gone */ }
  return null;
}

function walk(root, out) {
  const visit = (dir, depth) => {
    let names;
    try { names = py.FS.readdir(dir); } catch (_) { return; }
    for (const name of names) {
      if (name === '.' || name === '..' || name === '__pycache__') continue;
      if (out.size >= MAX_ENTRIES) return;
      const p = join(dir, name);
      if (isReserved(p) || (dir === '/' && (name === 'mnt' || name === 'tmp'))) continue;
      let st;
      try { st = py.FS.lstat(p); } catch (_) { continue; }
      if (py.FS.isDir(st.mode)) {
        if (name.startsWith('.')) continue;
        out.set(p, 'd');
        if (depth < MAX_DEPTH) visit(p, depth + 1);
      } else if (py.FS.isFile(st.mode)) {
        out.set(p, `${+st.mtime}:${st.size}`);
      }
    }
  };
  if (signature(root) === 'd') { out.set(root, 'd'); visit(root, 0); }
}

function removeTree(path) {
  let st;
  try { st = py.FS.lstat(path); } catch (_) { return; }
  if (py.FS.isDir(st.mode)) {
    for (const name of py.FS.readdir(path)) {
      if (name !== '.' && name !== '..') removeTree(join(path, name));
    }
    try { py.FS.rmdir(path); } catch (_) { /* busy (cwd) */ }
  } else {
    try { py.FS.unlink(path); } catch (_) { /* gone */ }
  }
}

function forget(path) {
  for (const key of [...snapshot.keys()]) {
    if (key === path || key.startsWith(path + '/')) snapshot.delete(key);
  }
}

function applyFiles({ files = [], dirs = [], removed = [] }) {
  for (const { p } of removed) {
    if (isReserved(p)) continue;
    removeTree(p);
    forget(p);
  }
  for (const p of dirs) {
    if (isReserved(p)) continue;
    try { py.FS.mkdirTree(p); snapshot.set(p, 'd'); } catch (_) { /* a file is in the way */ }
  }
  for (const { p, d } of files) {
    if (isReserved(p)) continue;
    try {
      const parent = p.slice(0, p.lastIndexOf('/')) || '/';
      py.FS.mkdirTree(parent);
      py.FS.writeFile(p, d);
      snapshot.set(p, signature(p));
    } catch (_) { /* unwritable name */ }
  }
}

// What Python changed under the roots since the last sync.
function collectChanges() {
  const now = new Map();
  for (const root of roots) walk(root, now);
  const files = [];
  const dirs = [];
  const removed = [];
  const transfer = [];
  for (const [p, sig] of now) {
    const old = snapshot.get(p);
    if (old === sig) continue;
    if (sig === 'd') {
      if (old !== undefined) removed.push({ p, dir: false });
      dirs.push(p);
      continue;
    }
    if (old === 'd') removed.push({ p, dir: true });
    let data;
    try { data = py.FS.readFile(p); } catch (_) { continue; }
    files.push({ p, d: data });
    transfer.push(data.buffer);
  }
  for (const [p, sig] of snapshot) {
    if (!now.has(p)) removed.push({ p, dir: sig === 'd' });
  }
  snapshot = now;
  return { changes: { files, dirs, removed }, transfer };
}

// ---- Python side ---------------------------------------------------------------------
// Compiled with the file name '<wos>', so tracebacks can skip these frames.

const PY_SOURCE = String.raw`
import ast, builtins, codeop, io, linecache, os, sys, time, traceback, types
import js
from pyodide.ffi import run_sync, can_run_sync

_INTERNAL = '<wos>'
_CO_COROUTINE = 0x80

sys.dont_write_bytecode = True


def _flush():
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.flush()
        except Exception:
            pass


def _ask(prompt):
    _flush()
    if not can_run_sync():
        raise RuntimeError('input() is not available here: this browser cannot pause Python (it needs JavaScript Promise Integration, Chrome 137 or later)')
    reply = str(run_sync(js.wosAsk(str(prompt))))
    if reply == 'c':
        raise KeyboardInterrupt
    if reply == 'd':
        raise EOFError
    return reply[1:]


def _input(prompt=''):
    return _ask(prompt)


class _Stdin(io.TextIOBase):
    encoding = 'utf-8'
    errors = 'strict'

    def readable(self):
        return True

    def isatty(self):
        return True

    def readline(self, size=-1):
        try:
            return _ask('') + '\n'
        except EOFError:
            return ''

    def read(self, size=-1):
        lines = []
        while True:
            line = self.readline()
            if not line:
                break
            lines.append(line)
        return ''.join(lines)


builtins.input = _input
sys.stdin = _Stdin()

_busy_sleep = time.sleep


def _sleep(seconds):
    # Wait without holding the worker, so output keeps flowing during a sleep.
    if seconds > 0 and can_run_sync():
        _flush()
        run_sync(js.wosSleep(float(seconds) * 1000))
    else:
        _busy_sleep(seconds)


time.sleep = _sleep


def _print_exception(e):
    tb = e.__traceback__
    while tb is not None and tb.tb_frame.f_code.co_filename == _INTERNAL:
        tb = tb.tb_next
    sys.last_type, sys.last_value, sys.last_traceback = type(e), e, tb
    sys.last_exc = e
    sys.stderr.write(''.join(traceback.format_exception(type(e), e, tb)))


def _exit_code(e):
    code = e.code
    if code is None:
        return 0
    if isinstance(code, int):
        return code
    sys.stderr.write(str(code) + '\n')
    return 1


def _is_quitter(name, ns):
    value = ns.get(name, getattr(builtins, name, None))
    return type(value).__name__ == 'Quitter'


class Repl:
    def __init__(self):
        self.ns = {'__name__': '__main__', '__doc__': None, '__builtins__': builtins,
                   '__spec__': None, '__loader__': None, '__package__': None}
        self.buffer = []
        self.compile = codeop.CommandCompiler()
        self.compile.compiler.flags |= ast.PyCF_ALLOW_TOP_LEVEL_AWAIT
        self.count = 0
        self.codes = []
        self.coro = None
        self.source = ''

    def reset(self):
        self.buffer = []

    def _remember(self, source):
        name = '<python-input-%d>' % self.count
        self.count += 1
        linecache.cache[name] = (len(source), None, [l + '\n' for l in source.split('\n')], name)
        self.source = source
        return name

    def push(self, line):
        """One typed line: 'more', 'ready' (call run), 'done' (nothing to run) or 'exit'."""
        self.buffer.append(line)
        source = '\n'.join(self.buffer)
        try:
            code = self.compile(source, '<python-input-%d>' % self.count, 'single')
        except (OverflowError, SyntaxError, ValueError) as e:
            self.buffer = []
            _print_syntax_error(e)
            return 'done'
        if code is None:
            return 'more'
        self.buffer = []
        word = source.strip()
        if word in ('exit', 'quit') and _is_quitter(word, self.ns):
            return 'exit'
        self._remember(source)
        self.codes = [code]
        return 'ready'

    def block(self, source):
        """A pasted block: every statement runs in turn, and the last one shows its value."""
        self.buffer = []
        name = self._remember(source)
        flags = ast.PyCF_ALLOW_TOP_LEVEL_AWAIT
        try:
            tree = compile(source, name, 'exec', flags | ast.PyCF_ONLY_AST, dont_inherit=True)
            codes = []
            for i, stmt in enumerate(tree.body):
                last = i == len(tree.body) - 1
                item = ast.Interactive([stmt]) if last else ast.Module([stmt], [])
                codes.append(compile(item, name, 'single' if last else 'exec', flags, dont_inherit=True))
        except (OverflowError, SyntaxError, ValueError) as e:
            _print_syntax_error(e)
            return 'done'
        self.codes = codes
        return 'ready' if codes else 'done'

    def run(self):
        """'ok', 'exit:N', or 'async' (await run_async, then call run again on 'continue')."""
        try:
            while self.codes:
                code = self.codes.pop(0)
                if code.co_flags & _CO_COROUTINE:
                    self.coro = types.FunctionType(code, self.ns)()
                    return 'async'
                exec(code, self.ns)
        except SystemExit as e:
            self.codes = []
            return 'exit:%d' % _exit_code(e)
        except BaseException as e:
            self.codes = []
            _print_exception(e)
        finally:
            _flush()
        return 'ok'

    async def run_async(self):
        coro, self.coro = self.coro, None
        try:
            await coro
        except SystemExit as e:
            self.codes = []
            return 'exit:%d' % _exit_code(e)
        except BaseException as e:
            self.codes = []
            _print_exception(e)
        finally:
            _flush()
        return 'continue' if self.codes else 'ok'


def _print_syntax_error(e):
    sys.last_type, sys.last_value = type(e), e
    sys.stderr.write(''.join(traceback.format_exception_only(type(e), e)))


def complete(text):
    import rlcompleter
    completer = rlcompleter.Completer(repl.ns)
    found = []
    try:
        for state in range(1000):
            match = completer.complete(text, state)
            if match is None:
                break
            if match not in found:
                found.append(match)
    except Exception:
        pass
    return found


repl = Repl()


def setup(cwd):
    os.environ['HOME'] = '/home/user1'
    os.environ['PWD'] = cwd
    os.makedirs(cwd, exist_ok=True)
    os.chdir(cwd)
    if sys.path and sys.path[0] in ('', '/home/pyodide'):
        sys.path[0] = ''
    else:
        sys.path.insert(0, '')


def run_job(job):
    """Run a script, -c code or -m module in the REPL's namespace: 'ok', 'error' or 'exit:N'."""
    mode = job['mode']
    sys.argv = list(job['argv'])
    try:
        try:
            if mode == 'module':
                import runpy
                sys.path[0] = os.getcwd()
                runpy.run_module(job['module'], run_name='__main__', alter_sys=True)
                return 'ok'
            if mode == 'file':
                path = job['path']
                sys.path[0] = os.path.dirname(path) or '/'
                with open(path, 'rb') as f:
                    source = f.read()
                filename = path
                repl.ns['__file__'] = path
                repl.ns['__cached__'] = None
            else:
                source = job['code']
                filename = '<string>'
            code = compile(source, filename, 'exec', dont_inherit=True)
            exec(code, repl.ns)
            return 'ok'
        except SystemExit as e:
            return 'exit:%d' % _exit_code(e)
        except BaseException as e:
            _print_exception(e)
            return 'error'
    finally:
        _flush()
`;

async function loadPython(cwd) {
  const response = await fetch(PYODIDE_JS, { integrity: PYODIDE_SRI });
  if (!response.ok) throw new Error(`pyodide.js: HTTP ${response.status}`);
  const url = URL.createObjectURL(new Blob([await response.text()], { type: 'text/javascript' }));
  try { importScripts(url); } finally { URL.revokeObjectURL(url); }
  py = await self.loadPyodide({ indexURL: PYODIDE_INDEX });
  py.setStdout(streamWriter(1));
  py.setStderr(streamWriter(2));
  py.globals.set('_wos_src', PY_SOURCE);
  py.runPython([
    'import sys as _s, types as _t',
    "_m = _t.ModuleType('_wos')",
    "exec(compile(_wos_src, '<wos>', 'exec'), _m.__dict__)",
    "_s.modules['_wos'] = _m",
    '_wos = _m',
    'del _s, _t, _m, _wos_src',
  ].join('\n'));
  py.globals.get('_wos').setup(cwd);
}

async function loadImports(source) {
  if (!source || !/\bimport\b/.test(source)) return;
  try {
    await py.loadPackagesFromImports(source, {
      messageCallback: (msg) => emit(3, msg + '\n'),
      errorCallback: (msg) => emit(2, msg + '\n'),
    });
  } catch (_) { /* a syntax error shows when the code runs */ }
}

function finish(result) {
  const text = String(result);
  let status = 'ok';
  let code = 0;
  if (text.startsWith('exit:')) { status = 'exit'; code = Number(text.slice(5)) || 0; }
  else if (text === 'error') { status = 'error'; code = 1; }
  flushOut();
  const { changes, transfer } = collectChanges();
  post({ t: 'done', status, code, changes }, transfer);
}

async function handle(m) {
  switch (m.t) {
    case 'init': {
      roots = m.roots;
      try {
        await loadPython(m.cwd);
      } catch (err) {
        post({ t: 'fatal', msg: `couldn't load Pyodide from cdn.jsdelivr.net (${(err && err.message) || err})` });
        return;
      }
      applyFiles(m);
      post({ t: 'ready', version: py.version, python: py.runPython('import sys; sys.version.split()[0]') });
      return;
    }
    case 'sync':
      applyFiles(m);
      return;
    case 'reset':
      py.runPython('_wos.repl.reset()');
      return;
    case 'push':
    case 'block': {
      py.globals.set('_wos_text', m.t === 'push' ? m.line : m.source);
      const state = py.runPython(m.t === 'push' ? '_wos.repl.push(_wos_text)' : '_wos.repl.block(_wos_text)');
      if (state === 'more') { flushOut(); post({ t: 'more' }); return; }
      if (state === 'exit') { finish('exit:0'); return; }
      if (state === 'done') { finish('ok'); return; }
      await loadImports(py.runPython('_wos.repl.source'));
      // run() is called from runPythonAsync so that input() can pause (run_sync).
      let result = await py.runPythonAsync('_wos.repl.run()');
      while (result === 'async') {
        result = await py.runPythonAsync('await _wos.repl.run_async()');
        if (result === 'continue') result = await py.runPythonAsync('_wos.repl.run()');
      }
      finish(result);
      return;
    }
    case 'complete': {
      let list = [];
      try {
        const found = py.globals.get('_wos').complete(m.text);
        list = found.toJs();
        found.destroy();
      } catch (_) { /* nothing to offer */ }
      post({ t: 'completions', id: m.id, list });
      return;
    }
    case 'job': {
      if (m.mode === 'file') {
        try { await loadImports(py.FS.readFile(m.path, { encoding: 'utf8' })); } catch (_) { /* reported by the run */ }
      } else if (m.mode === 'code') {
        await loadImports(m.code);
      }
      py.globals.set('_wos_job', py.toPy(m));
      const result = await py.runPythonAsync('_wos.run_job(_wos_job)');
      finish(result);
      return;
    }
    default:
  }
}

let queue = Promise.resolve();
self.onmessage = (event) => {
  const m = event.data;
  if (m && m.t === 'input-reply') {
    const resolve = askResolve;
    askResolve = null;
    if (resolve) resolve(m.v);
    return;
  }
  queue = queue.then(() => handle(m)).catch((err) => {
    flushOut();
    post({ t: 'fatal', msg: String((err && err.stack) || err) });
  });
};
