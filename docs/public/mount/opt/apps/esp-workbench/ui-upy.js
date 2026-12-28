// ESP Workbench › MicroPython: the board's files beside a project folder in the vfs, the way
// mpremote and Thonny work.
//   - Board: info (version, free space) and its file tree, read through the raw REPL (upy.js).
//     Download, open in Notepad (a copy in the project), rename, delete, new folder.
//   - Project: a vfs folder (default ~/micropython/<name>). Sync uploads what differs from the
//     board (SHA-256 on both sides); Upload sends the selected file; Run runs it on the board
//     without saving it there and streams what it prints; Stop sends Ctrl-C. Files can be renamed
//     and deleted (buttons, right-click, F2 / Delete); the board's copies are left alone.
//     A click shows the file in the pane beside the list (CodeEdit: a textarea over the
//     highlighted text), where it can be edited; ⌘S saves, and unsaved edits are saved before
//     Run, Upload, Sync and Compare, and when the window closes. A double click opens Notepad.
//   - Examples: the programs in examples/ (index.json lists them; examples.js reads it). Each
//     offers settings (pins, Wi-Fi name…) that rewrite single lines of its code, and can be run
//     on the board, added to the project, or saved as the board's main.py. Settings are kept in
//     state.json except passwords, which stay in memory. An example can bring more files (a
//     package such as Mini OS's minios/): Run and main.py put those that differ on the board
//     first, and Add to project copies them too.
//   - While something runs, the box under the output types to it (input(), a shell): a line and
//     Enter, sent as the line and a carriage return.
// Each action claims the port for itself (device.exclusive), so the Console gets it back between.
// Board paths and file names come from the board: they're shown as text and only used as data.
const React = platform.getService('React');
const { useState, useEffect, useRef, useMemo } = React;

const MAX_FILE = 1 << 20; // per upload
const MAX_LOCAL = 500;
const SHOW_MAX = 512 * 1024; // the pane beside the project list shows files up to this size
const HIGHLIGHT_MAX = 200 * 1024; // and highlights them up to this size
const STARTER = `# main.py runs every time the board starts (after boot.py).
# Run sends this file to the board and runs it once; Sync saves it there.
import time
import sys

print("Hello from MicroPython on", sys.platform)

try:
    from machine import Pin
    # The LED pin differs between boards: 2 on many ESP32 DevKits, 8 on ESP32-C3 SuperMini.
    led = Pin(2, Pin.OUT)
    for i in range(10):
        led.value(not led.value())
        print("blink", i)
        time.sleep(0.5)
except Exception as e:
    print("No LED here:", e)
`;

// Saved example settings: { id: { NAME: value } }, plain values only.
const cleanSaved = (v) => {
  const out = {};
  if (!v || typeof v !== 'object') return out;
  for (const [id, vals] of Object.entries(v).slice(0, 200)) {
    if (!/^[a-z0-9_]{1,40}$/.test(id) || !vals || typeof vals !== 'object') continue;
    const o = {};
    for (const [k, x] of Object.entries(vals).slice(0, 20)) {
      if (/^[A-Z_][A-Z0-9_]{0,39}$/.test(k) && (x === null || typeof x === 'boolean' || typeof x === 'number' || (typeof x === 'string' && x.length <= 64))) o[k] = x;
    }
    out[id] = o;
  }
  return out;
};

const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) || '/' : '');
const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);
const hexOf = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');

// A code editor without a library: a textarea whose text is transparent, over the same text
// highlighted (both with the same font, padding and no wrapping), and line numbers. The
// highlighted copy and the numbers follow the textarea's scrolling. Edits go through the
// document's insertText command, so ⌘Z undoes Tab and Enter too.
function CodeEdit({ value, onChange, onSave, highlight, label }) {
  const ta = useRef(null), hl = useRef(null), gut = useRef(null);
  const lines = useMemo(() => (highlight && value.length <= HIGHLIGHT_MAX ? highlight(value)
    : value.split('\n').map((l) => (l ? [['', l]] : []))), [value, highlight]);
  const follow = () => {
    const t = ta.current;
    if (!t) return;
    if (hl.current) hl.current.style.transform = `translate(${-t.scrollLeft}px, ${-t.scrollTop}px)`;
    if (gut.current) gut.current.style.transform = `translateY(${-t.scrollTop}px)`;
  };
  useEffect(follow, [value]);
  const insert = (text) => { const t = ta.current; t.ownerDocument.execCommand('insertText', false, text); };
  const keys = (e) => {
    const t = e.currentTarget;
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 's') { e.preventDefault(); onSave(); return; }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'Tab') {
      e.preventDefault();
      const v = t.value, a = t.selectionStart, b = t.selectionEnd;
      const from = v.lastIndexOf('\n', a - 1) + 1;
      if (!e.shiftKey && a === b) { insert('    '); return; }
      // A selection (or Shift-Tab): indent or dedent its whole lines.
      const to = b > a && v[b - 1] === '\n' ? b - 1 : b;
      const block = v.slice(from, to);
      const next = block.split('\n').map((l) => (e.shiftKey ? l.replace(/^( {1,4}|\t)/, '') : `    ${l}`)).join('\n');
      t.setSelectionRange(from, to);
      insert(next);
      t.setSelectionRange(from, from + next.length);
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const v = t.value, a = t.selectionStart;
      const line = v.slice(v.lastIndexOf('\n', a - 1) + 1, a);
      const indent = line.match(/^[ \t]*/)[0];
      insert(`\n${indent}${/:\s*(#.*)?$/.test(line) ? '    ' : ''}`);
    }
  };
  return (
    <div className="ew-edit">
      <div className="ew-edit-gutter" aria-hidden="true"><div ref={gut}>{lines.map((_, i) => <div key={i}>{i + 1}</div>)}</div></div>
      <div className="ew-edit-code">
        <pre className="ew-edit-hl" ref={hl} aria-hidden="true">{lines.map((l, i) => (
          <React.Fragment key={i}>{l.map(([c, t], j) => (c ? <span key={j} className={`hl-${c}`}>{t}</span> : <React.Fragment key={j}>{t}</React.Fragment>))}{'\n'}</React.Fragment>
        ))}</pre>
        <textarea ref={ta} className="ew-edit-ta" value={value} wrap="off" spellCheck={false} autoCapitalize="off" autoComplete="off" autoCorrect="off"
          aria-label={label} data-role="file-editor" onChange={(e) => onChange(e.target.value)} onScroll={follow} onKeyDown={keys} />
      </div>
    </div>
  );
}

function UpyTab({ ctx, active }) {
  const fs = ctx.fs, host = ctx.platform.host, device = ctx.device, E = ctx.load('esp');
  const saved = ctx.readState().upy || {};
  const [project, setProject] = useState(typeof saved.project === 'string' && saved.project.startsWith('/') ? saved.project : `${ctx.HOME}/micropython/project`);
  const [local, setLocal] = useState([]); // [{ rel, path, size }]
  const [status, setStatus] = useState({}); // rel → 'same' | 'changed' | 'new'
  const [selLocal, setSelLocal] = useState(null);
  const [shown, setShown] = useState(null); // the selected file in the pane: { rel, path, kind: 'text' | 'binary' | 'big' | 'error', text, size }
  const [drafts, setDrafts] = useState({}); // rel → edited text not saved yet
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const [board, setBoard] = useState(null); // { info, files: [[path, isDir, size]] }
  const [selBoard, setSelBoard] = useState(null);
  const [busy, setBusy] = useState(null);
  const [noRepl, setNoRepl] = useState(false);
  const [out, setOut] = useState([]);
  const [running, setRunning] = useState(false);
  const [typed, setTyped] = useState(''); // the line for the running program
  const outRef = useRef(null);
  const [view, setView] = useState(saved.view === 'examples' ? 'examples' : 'project');
  const [exId, setExId] = useState(typeof saved.example === 'string' ? saved.example : 'hello_board');
  const [exSaved, setExSaved] = useState(() => cleanSaved(saved.examples)); // id → { NAME: value }
  const [secrets, setSecrets] = useState({}); // passwords: id → { NAME: value }, never saved
  const [exQuery, setExQuery] = useState('');
  const [, bump] = useState(0);
  useEffect(() => device.subscribe(() => bump((v) => v + 1)), []);
  useEffect(() => { ctx.saveState({ upy: { project, view, example: exId, examples: exSaved } }); }, [project, view, exId, exSaved]);
  useEffect(() => { const el = outRef.current; if (el) el.scrollTop = el.scrollHeight; }, [out]);

  const print = (t, cls = '') => setOut((o) => {
    const next = o.slice();
    // Streamed output continues the last line. As in a terminal, a carriage return that no
    // newline follows writes the line again (progress lines, prompts), and a backspace takes
    // back a character. cr is kept on the open line: \r and \n can come in separate pieces.
    const last = next.length && next[next.length - 1].open && next[next.length - 1].cls === cls ? next.pop() : null;
    let line = last ? last.t : '', cr = last ? !!last.cr : false;
    for (const ch of String(t)) {
      if (ch === '\n') { next.push({ t: line, cls, open: false }); line = ''; cr = false; continue; }
      if (cr) { line = ''; cr = false; }
      if (ch === '\r') cr = true;
      else if (ch === '\b') line = line.slice(0, -1);
      else line += ch;
    }
    next.push({ t: line, cls, open: cls === 'out', cr });
    return next.length > 4000 ? next.slice(-4000) : next;
  });
  const note = (t, cls = 'dim') => print(`${t}\n`, cls);

  // ── Project folder ──────────────────────────────────────────────────────────────────────
  const scan = () => {
    const list = [];
    const walk = (dir, rel) => {
      let names = [];
      try { names = fs.readdirSync(dir).sort(); } catch (_) { return; }
      for (const n of names) {
        if (list.length >= MAX_LOCAL || n.startsWith('.') || n === '__pycache__') continue;
        const p = `${dir}/${n}`, r = rel ? `${rel}/${n}` : n;
        let st;
        try { st = fs.statSync(p); } catch (_) { continue; }
        if (st.isDirectory()) walk(p, r); else list.push({ rel: r, path: p, size: st.size, mtime: +st.mtime });
      }
    };
    if (fs.existsSync(project)) walk(project, '');
    setLocal(list);
    return list;
  };
  useEffect(() => { scan(); }, [project]);
  useEffect(() => {
    if (!active) return undefined;
    const t = setInterval(scan, 2000);
    const onChange = (e) => { const p = e && e.detail && e.detail.path; if (!p || p === project || p.startsWith(`${project}/`)) scan(); };
    ctx.platform.window.addEventListener('vfs:changed', onChange);
    return () => { clearInterval(t); ctx.platform.window.removeEventListener('vfs:changed', onChange); };
  }, [active, project]);
  const exists = fs.existsSync(project);

  const createProject = () => {
    try {
      ctx.mkdirp(project);
      const main = `${project}/main.py`;
      if (!fs.existsSync(main)) fs.writeFileSync(main, STARTER);
      ctx.announce(project);
      scan();
      setSelLocal('main.py');
    } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); }
  };
  const chooseProject = async () => {
    const p = await host.showFileDialog({ mode: 'folder', title: 'Choose the Project Folder', start: exists ? project : ctx.HOME, anchor: ctx.anchor() });
    if (p) { setProject(p); setStatus({}); setSelLocal(null); }
  };
  const newFile = async () => {
    const p = await host.showFileDialog({ mode: 'save', title: 'New File', start: exists ? project : ctx.HOME, name: 'module.py', extensions: ['py'], anchor: ctx.anchor() });
    if (!p) return;
    try { ctx.mkdirp(dirOf(p)); if (!fs.existsSync(p)) fs.writeFileSync(p, ''); ctx.announce(dirOf(p)); host.openWindow('ui.notepad', p); scan(); } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); }
  };
  const edit = (path) => host.openWindow('ui.notepad', path);

  // ── The file beside the list ────────────────────────────────────────────────────────────
  // Read again when another file is selected or this one changes on disk (Notepad, a download).
  const selFile = local.find((x) => x.rel === selLocal);
  const selKey = selFile ? `${selFile.path}\n${selFile.size}\n${selFile.mtime}` : '';
  useEffect(() => {
    if (!selFile) { setShown(null); return; }
    const { rel, path, size } = selFile;
    if (size > SHOW_MAX) { setShown({ rel, path, kind: 'big', size }); return; }
    try {
      const bytes = fs.readFileSync(path);
      let text = null;
      try { text = new ctx.win.TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch (_) { text = null; }
      setShown(text == null || text.includes('\u0000') ? { rel, path, kind: 'binary', size } : { rel, path, kind: 'text', text, size });
    } catch (e) { setShown({ rel, path, kind: 'error', size, text: ctx.errMsg(e) }); }
  }, [selKey]);
  const setDraft = (rel, text) => setDrafts((d) => {
    const n = { ...d };
    if (shown && shown.rel === rel && shown.text === text) delete n[rel]; else n[rel] = text;
    return n;
  });
  // Writes edited files (all, or one); quiet when nothing was edited. Returns false on a failure.
  const saveDrafts = (only) => {
    const d = draftsRef.current;
    const rels = Object.keys(d).filter((r) => !only || r === only);
    if (!rels.length) return true;
    let ok = true;
    const left = { ...d };
    for (const rel of rels) {
      const path = `${project}/${rel}`;
      try {
        fs.writeFileSync(path, d[rel]);
        ctx.announce(dirOf(path));
        delete left[rel];
        setStatus((st) => { if (!st[rel]) return st; const n = { ...st }; delete n[rel]; return n; });
      } catch (e) { ok = false; ctx.toast(`${rel}: ${ctx.errMsg(e)}`, 'error'); }
    }
    draftsRef.current = left;
    setDrafts(left);
    scan();
    return ok;
  };
  const revert = (rel) => setDrafts((d) => { const n = { ...d }; delete n[rel]; return n; });
  // Closing the window keeps the edits: they're written then.
  useEffect(() => () => { saveDrafts(); }, [project]);
  // Deletes a project file (the board's copy stays). Folders it leaves empty go too, since the list
  // shows files only; the project folder itself is never removed.
  const removeLocal = (rel = selLocal) => {
    const i = local.findIndex((x) => x.rel === rel), f = local[i];
    if (!f || !ctx.win.confirm(`Delete ${f.rel} from the project folder?${status[f.rel] === 'same' || status[f.rel] === 'changed' ? ' The copy on the board stays there.' : ''}`)) return;
    try {
      fs.unlinkSync(f.path);
      revert(f.rel);
      for (let d = dirOf(f.path); d.startsWith(`${project}/`); d = dirOf(d)) {
        if (fs.readdirSync(d).length) break;
        fs.rmdirSync(d);
      }
      ctx.announce(dirOf(f.path));
      setStatus((s) => { const n = { ...s }; delete n[f.rel]; return n; });
      const next = scan();
      const near = next[Math.min(i, next.length - 1)];
      setSelLocal(near ? near.rel : null);
      note(`✕ ${f.rel}`);
    } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); }
  };
  const renameLocal = (rel = selLocal) => {
    const f = local.find((x) => x.rel === rel);
    if (!f) return;
    const name = ctx.win.prompt('New name', baseOf(f.rel));
    if (!name || name === baseOf(f.rel)) return;
    if (!host.pathPolicy.isValidName(name)) { ctx.toast('That name has characters a file name can’t have.', 'error'); return; }
    const to = `${dirOf(f.path)}/${name}`;
    if (fs.existsSync(to)) { ctx.toast(`There’s already a ${name} there.`, 'error'); return; }
    try {
      fs.renameSync(f.path, to);
      ctx.announce(dirOf(f.path));
      const toRel = dirOf(f.rel) ? `${dirOf(f.rel)}/${name}` : name;
      setDrafts((d) => { if (d[f.rel] == null) return d; const n = { ...d, [toRel]: d[f.rel] }; delete n[f.rel]; return n; });
      setStatus((s) => { const n = { ...s }; delete n[f.rel]; return n; });
      scan();
      setSelLocal(toRel);
      note(`${f.rel} → ${toRel}`);
    } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); }
  };
  // Right-click on a project file: the desktop draws the menu.
  const localMenu = (e, f) => {
    e.preventDefault();
    setSelLocal(f.rel);
    const open = host.getService('001-core.layout', 'show-context-menu');
    if (typeof open !== 'function') return;
    const r = ctx.win.frameElement ? ctx.win.frameElement.getBoundingClientRect() : { left: 0, top: 0 };
    let n = 0;
    const act = (title, icon, onSelect, disabled) => (disabled ? null : { type: 'action', id: `upy${n++}`, title, icon, onSelect });
    const divider = () => ({ type: 'divider', id: `upy${n++}`, title: '' });
    open(r.left + e.clientX, r.top + e.clientY, [
      act('Edit in Notepad', 'edit', () => edit(f.path)),
      act('Run on Board', 'play_arrow', () => run(f.rel), !/\.py$/.test(f.rel) || !device.port || !!busy || running),
      act('Upload to Board', 'upload', () => upload(f.rel), !device.port || !!busy),
      divider(),
      act('Reveal in Files', 'folder_open', () => host.openWindow('explorer', dirOf(f.path))),
      act('Rename…', 'drive_file_rename_outline', () => renameLocal(f.rel)),
      act('Delete', 'delete', () => removeLocal(f.rel)),
    ].filter(Boolean));
  };
  // Keys on the file list: ↑ ↓ select, Enter edits, Delete (or ⌘⌫) deletes, F2 renames.
  const localKeys = (e) => {
    if (e.target !== e.currentTarget || !local.length) return;
    const i = local.findIndex((x) => x.rel === selLocal);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const j = i < 0 ? 0 : Math.max(0, Math.min(local.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
      setSelLocal(local[j].rel);
    } else if (i >= 0 && e.key === 'Enter') { e.preventDefault(); edit(local[i].path); }
    else if (i >= 0 && (e.key === 'Delete' || (e.key === 'Backspace' && (e.metaKey || e.ctrlKey)))) { e.preventDefault(); removeLocal(local[i].rel); }
    else if (i >= 0 && e.key === 'F2') { e.preventDefault(); renameLocal(local[i].rel); }
  };

  // ── The board ───────────────────────────────────────────────────────────────────────────
  // Runs fn(mp) with the port to itself; the REPL is left as it was found.
  const withBoard = async (what, fn, { quiet = false } = {}) => {
    if (busy) return undefined;
    if (!device.port) { ctx.toast('Choose the board’s serial port first.'); return undefined; }
    setBusy(what);
    try {
      return await device.exclusive('MicroPython', device.link ? device.baud : 115200, async (link) => {
        const { MicroPython } = ctx.load('upy');
        const mp = new MicroPython(link);
        try { return await fn(mp); } finally { try { await mp.exitRaw(); } catch (_) { /* gone */ } }
      });
    } catch (e) {
      const m = ctx.errMsg(e);
      if (/No MicroPython REPL/.test(m)) setNoRepl(true);
      if (!quiet) { note(m, 'err'); if (e.traceback) print(e.traceback, 'err'); ctx.toast(m, 'error'); }
      return undefined;
    } finally { setBusy(null); }
  };
  const refreshBoard = (mp) => (async () => {
    const info = await mp.info();
    const files = (await mp.list('/')).filter((f) => Array.isArray(f) && typeof f[0] === 'string');
    setBoard({ info, files });
    setNoRepl(false);
    return files;
  })();
  const connect = () => withBoard('Reading the board', async (mp) => { await refreshBoard(mp); note('Board files read.'); });

  const localHash = async (bytes) => hexOf(await crypto.subtle.digest('SHA-256', bytes));
  const readLocal = (path) => new Uint8Array(fs.readFileSync(path));

  const uploadOne = async (mp, f, made) => {
    const bytes = readLocal(f.path);
    if (bytes.length > MAX_FILE) throw new Error(`${f.rel} is larger than ${E.sizeText(MAX_FILE)}.`);
    const target = `/${f.rel}`;
    const dir = dirOf(target);
    if (dir && dir !== '/' && !made.has(dir)) { await mp.mkdir(dir); made.add(dir); }
    await mp.write(target, bytes, (done, total) => setBusy(`Uploading ${f.rel} (${Math.round((done / total) * 100)}%)`));
    return bytes.length;
  };
  const sync = () => saveDrafts() && withBoard('Syncing', async (mp) => {
    const list = scan();
    if (!list.length) throw new Error('The project folder has no files.');
    const made = new Set(), next = {};
    let sent = 0, bytes = 0;
    for (const f of list) {
      setBusy(`Comparing ${f.rel}`);
      const mine = await localHash(readLocal(f.path));
      const theirs = await mp.sha256(`/${f.rel}`);
      if (mine === theirs) { next[f.rel] = 'same'; continue; }
      bytes += await uploadOne(mp, f, made);
      sent++;
      next[f.rel] = 'same';
      note(`↑ ${f.rel}`);
    }
    setStatus(next);
    await refreshBoard(mp);
    note(sent ? `Synced: ${sent} file${sent === 1 ? '' : 's'} uploaded (${E.sizeText(bytes)}).` : 'Synced: the board already has every file.', 'ok');
  });
  const compare = () => saveDrafts() && withBoard('Comparing', async (mp) => {
    const next = {};
    for (const f of scan()) {
      setBusy(`Comparing ${f.rel}`);
      const theirs = await mp.sha256(`/${f.rel}`);
      next[f.rel] = theirs == null ? 'new' : theirs === (await localHash(readLocal(f.path))) ? 'same' : 'changed';
    }
    setStatus(next);
  });
  const upload = (rel = selLocal) => {
    const f = local.find((x) => x.rel === rel);
    if (!f || !saveDrafts(rel)) return undefined;
    return withBoard(`Uploading ${f.rel}`, async (mp) => {
      const n = await uploadOne(mp, f, new Set());
      setStatus((s) => ({ ...s, [f.rel]: 'same' }));
      await refreshBoard(mp);
      note(`↑ ${f.rel} (${E.sizeText(n)})`, 'ok');
    });
  };
  // Runs code on the board without saving it there, streaming what it prints.
  const stopAsked = useRef(false);
  const runCode = (label, code, before) => withBoard(`Running ${label}`, async (mp) => {
    if (before) { await before(mp); setBusy(`Running ${label}`); }
    setRunning(true);
    stopAsked.current = false;
    note(`▶ ${label}`);
    try {
      const r = await mp.exec(code, { timeout: 24 * 3600 * 1000, stream: (t) => print(t, 'out') });
      const err = r.err.trim();
      // Stop is Ctrl-C: the KeyboardInterrupt it raises isn't an error, and a program that
      // catches it to tidy up still ended because of Stop.
      if (/KeyboardInterrupt:?\s*$/.test(err) || (stopAsked.current && !err)) note('Stopped.');
      else {
        if (err) print(`${err}\n`, 'err');
        note(err ? 'Stopped with an error.' : 'Done.', err ? 'err' : 'dim');
      }
    } finally { setRunning(false); }
  });
  const run = (rel = selLocal) => {
    const f = local.find((x) => x.rel === rel);
    if (!f || !saveDrafts(rel)) return undefined;
    let code;
    try { code = fs.readFileSync(f.path, 'utf8'); } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); return undefined; }
    return runCode(f.rel, code);
  };
  // Ctrl-C reaches the board while Run waits for its output (writes aren't claimed).
  const stop = async () => { stopAsked.current = true; try { if (device.link) await device.link.write('\x03'); } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); } };
  // A line for the running program, the same way: what it reads from stdin. Control characters
  // are left out, so a line can't stop the program (Ctrl-C) or end the raw REPL (Ctrl-D).
  const sendLine = async (e) => {
    e.preventDefault();
    const line = typed.replace(/[\x00-\x1f\x7f]/g, '');
    setTyped('');
    try { if (running && device.link) await device.link.write(`${line}\r`); } catch (err) { ctx.toast(ctx.errMsg(err), 'error'); }
  };
  const softReset = () => {
    // Over Wi-Fi a soft reset closes WebREPL too: it's back only if boot.py or main.py starts it.
    if (device.wifi && !ctx.win.confirm('A soft reset hangs up WebREPL. Connect again once the board has started (if boot.py or main.py starts WebREPL). Soft reset?')) return;
    withBoard('Soft reset', async (mp) => { await mp.softReset(); note(device.wifi ? 'Soft reset: WebREPL hung up. Connect again (Wi-Fi…) once the board is back.' : 'Soft reset: boot.py and main.py run again. Their output is in the Console.'); });
  };

  // ── Examples ────────────────────────────────────────────────────────────────────────────
  const X = ctx.load('examples');
  const index = useMemo(() => {
    try { return X.checkIndex(JSON.parse(fs.readFileSync(`${ctx.APP_DIR}/examples/index.json`, 'utf8'))); } catch (e) { return { categories: [], examples: [], problems: [ctx.errMsg(e)] }; }
  }, []);
  const ex = index.examples.find((e) => e.id === exId) || index.examples[0] || null;
  // The checked index only allows files named <id>.py, so this stays inside examples/.
  const exSource = useMemo(() => {
    if (!ex) return null;
    try { return fs.readFileSync(`${ctx.APP_DIR}/examples/${ex.file}`, 'utf8'); } catch (_) { return null; }
  }, [ex && ex.id]);
  const chip = X.chipOf((board && board.info && board.info.machine) || device.chip);
  const overrides = ex ? { ...(exSaved[ex.id] || {}), ...(secrets[ex.id] || {}) } : {};
  const defaults = useMemo(() => (ex && exSource != null ? X.settingValues(exSource, ex, chip) : {}), [exSource, chip, ex && ex.id]);
  const applied = useMemo(() => (ex && exSource != null ? X.applySettings(exSource, ex, overrides) : null), [exSource, ex && ex.id, JSON.stringify(overrides)]);
  const exErrors = applied ? Object.keys(applied.errors) : [];
  // The example's other files (index.json "files": checked paths inside examples/), all text.
  const exExtra = useMemo(() => (ex ? ex.files.map((rel) => {
    try { const text = fs.readFileSync(`${ctx.APP_DIR}/examples/${rel}`, 'utf8'); return { rel, text, bytes: new TextEncoder().encode(text) }; } catch (_) { return { rel, text: null, bytes: null }; }
  }) : []), [ex && ex.id]);
  const exMissing = exExtra.filter((f) => f.text == null).map((f) => f.rel);
  const exFolders = [...new Set(exExtra.map((f) => (f.rel.includes('/') ? `${f.rel.split('/')[0]}/` : f.rel)))].join(', ');
  const exReady = !!applied && !exErrors.length && !exMissing.length;
  const setSetting = (s, value) => {
    const secret = s.kind === 'password';
    const update = (all) => {
      const mine = { ...(all[ex.id] || {}) };
      // An emptied number goes back to the code's own value (which may depend on the chip).
      if (value === undefined || ((s.kind === 'pin' || s.kind === 'number') && value === '')) delete mine[s.name]; else mine[s.name] = value;
      return { ...all, [ex.id]: mine };
    };
    if (secret) setSecrets(update); else setExSaved(update);
  };
  const resetSettings = () => { setExSaved((a) => { const n = { ...a }; delete n[ex.id]; return n; }); setSecrets((a) => { const n = { ...a }; delete n[ex.id]; return n; }); };
  const chipsText = (e) => e.chips.map(X.chipLabel).join(', ');

  // Puts the example's other files on the board, only those whose SHA-256 differs.
  const installExtra = async (mp) => {
    const made = new Set();
    let sent = 0;
    for (const f of exExtra) {
      setBusy(`Comparing ${f.rel}`);
      if ((await mp.sha256(`/${f.rel}`)) === (await localHash(f.bytes))) continue;
      const dir = dirOf(`/${f.rel}`);
      if (dir !== '/' && !made.has(dir)) { await mp.mkdir(dir); made.add(dir); }
      await mp.write(`/${f.rel}`, f.bytes, (done, total) => setBusy(`Uploading ${f.rel} (${Math.round((done / total) * 100)}%)`));
      note(`↑ ${f.rel}`);
      sent++;
    }
    if (exExtra.length) note(sent ? `${sent} of its ${exExtra.length} files updated on the board.` : `The board has its ${exExtra.length} files already.`);
    if (sent) await refreshBoard(mp);
    return sent;
  };
  const runExample = () => {
    if (!exReady) return undefined;
    if (!X.compatible(ex, chip) && !ctx.win.confirm(`${ex.title} is for ${chipsText(ex)}, and this board is an ${X.chipLabel(chip)}. Run it anyway?`)) return undefined;
    if (ex.warn && !ctx.win.confirm(`${ex.warn}\n\nRun ${ex.title}?`)) return undefined;
    return runCode(ex.title, applied.code, exExtra.length ? installExtra : null);
  };
  const addExample = () => {
    if (!exReady) return;
    const items = [{ rel: ex.file, text: applied.code }, ...exExtra.map((f) => ({ rel: f.rel, text: f.text }))];
    try {
      const differ = items.filter((f) => { const p = `${project}/${f.rel}`; return fs.existsSync(p) && fs.readFileSync(p, 'utf8') !== f.text; }).map((f) => f.rel);
      const names = differ.length > 3 ? `${differ.slice(0, 3).join(', ')} and ${differ.length - 3} more` : differ.join(', ');
      if (differ.length && !ctx.win.confirm(differ.length === 1 ? `The project already has a different ${names}. Replace it?` : `The project already has different copies of ${names}. Replace them?`)) return;
      const dirs = new Set();
      for (const f of items) {
        const p = `${project}/${f.rel}`;
        ctx.mkdirp(dirOf(p));
        fs.writeFileSync(p, f.text);
        dirs.add(dirOf(p));
      }
      for (const d of dirs) ctx.announce(d);
      scan();
      setSelLocal(ex.file);
      setStatus((s) => { const n = { ...s }; for (const f of items) delete n[f.rel]; return n; });
      setView('project');
      note(exExtra.length ? `Added ${ex.file} and its ${exExtra.length} files (${exFolders}) to the project. Sync puts them on the board; Run runs the selected file.`
        : `Added ${ex.file} to the project. Edit opens it in Notepad; Run runs it.`, 'ok');
    } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); }
  };
  const saveAsMain = () => {
    if (!exReady) return undefined;
    const bytes = new TextEncoder().encode(applied.code);
    return withBoard('Saving main.py', async (mp) => {
      const theirs = await mp.sha256('/main.py');
      const same = theirs === (await localHash(bytes));
      if (same && !exExtra.length) { note(`The board’s main.py is already ${ex.title}.`); return; }
      if (!same) {
        const ask = `Save ${ex.title} as main.py on the board? The board runs main.py every time it starts.`
          + (exExtra.length ? `\n\nIts ${exExtra.length} other files go on the board too (${exFolders}).` : '')
          + (theirs != null ? '\n\nThe main.py there now is replaced: Download it from the board’s files first to keep it.' : '')
          + (ex.warn ? `\n\n${ex.warn}` : '');
        if (!ctx.win.confirm(ask)) return;
      }
      await installExtra(mp);
      if (same) { note(`The board’s main.py is already ${ex.title}.`); return; }
      await mp.write('/main.py', bytes, (done, total) => setBusy(`Saving main.py (${Math.round((done / total) * 100)}%)`));
      await refreshBoard(mp);
      note(`Saved ${ex.title} as /main.py. Soft reset (or press RESET) to start it; what it prints then is in the Console.`, 'ok');
    });
  };

  const exList = useMemo(() => {
    const q = exQuery.trim().toLowerCase();
    const hit = (e) => !q || `${e.title} ${e.summary} ${e.id} ${index.categories.find((c) => c.id === e.category).label}`.toLowerCase().includes(q);
    return index.categories.map((c) => ({ ...c, items: index.examples.filter((e) => e.category === c.id && hit(e)) })).filter((c) => c.items.length);
  }, [exQuery, index]);
  const codeLines = useMemo(() => (applied ? X.highlight(applied.code) : []), [applied && applied.code]);
  const changedLines = useMemo(() => new Set(applied ? applied.changed : []), [applied]);

  const settingField = (s) => {
    const d = defaults[s.name];
    const has = Object.prototype.hasOwnProperty.call(overrides, s.name);
    const value = has ? overrides[s.name] : d ? d.value : '';
    const err = applied && applied.errors[s.name];
    const auto = d && d.auto && !has;
    const label = (
      <span className="ew-ex-label">
        {s.label}
        {auto ? <i title="The code picks this for the board’s chip">{chip ? `for ${X.chipLabel(chip)}` : 'by chip'}</i> : null}
        {has ? <button className="ew-ex-reset" title="Back to the example’s value" onClick={() => setSetting(s, undefined)}><span className="ms">undo</span></button> : null}
      </span>
    );
    let input;
    if (s.kind === 'bool') {
      return (
        <label key={s.name} className="ew-check ew-ex-field" data-setting={s.name} title={s.hint || undefined}>
          <input type="checkbox" checked={value === true} onChange={(e) => setSetting(s, e.target.checked)} />{label}
        </label>
      );
    }
    if (s.kind === 'choice') {
      input = <select className="ew-select" value={String(value)} onChange={(e) => setSetting(s, s.options.find((o) => String(o) === e.target.value))}>{s.options.map((o) => <option key={String(o)} value={String(o)}>{String(o)}</option>)}</select>;
    } else if (s.kind === 'pin' || s.kind === 'number') {
      input = <input className="ew-input mono" type="number" value={value === null ? '' : String(value)} placeholder={value === null ? 'none' : ''} min={s.kind === 'pin' ? 0 : s.min} max={s.kind === 'pin' ? 56 : s.max} step={s.kind === 'pin' ? 1 : s.step || 'any'} onChange={(e) => setSetting(s, e.target.value)} />;
    } else {
      input = <input className={`ew-input${s.kind === 'uuid' || s.kind === 'url' ? ' mono' : ''}`} type={s.kind === 'password' ? 'password' : 'text'} autoComplete="off" spellCheck={false} maxLength={s.maxLength} value={typeof value === 'string' ? value : ''} onChange={(e) => setSetting(s, e.target.value)} />;
    }
    return (
      <label key={s.name} className="ew-field ew-ex-field" data-setting={s.name}>
        {label}
        {input}
        {err ? <span className="ew-ex-err" data-status="setting-error">{`Should be ${err}.`}</span> : s.hint ? <span className="ew-ex-hint">{s.hint}</span> : null}
      </label>
    );
  };

  const boardFile = board && selBoard ? board.files.find((f) => f[0] === selBoard) : null;
  // Copies a board file into the project folder (at the same relative path).
  const download = (andOpen, path = selBoard) => {
    const f = board && board.files.find((x) => x[0] === path);
    if (!f || f[1]) return undefined;
    return withBoard(`Downloading ${path}`, async (mp) => {
      const bytes = await mp.read(path);
      const rel = path.replace(/^\/+/, '');
      const target = host.pathPolicy.safeJoin(project, rel);
      ctx.mkdirp(dirOf(target));
      fs.writeFileSync(target, Buffer.from(bytes));
      ctx.announce(dirOf(target));
      scan();
      setStatus((s) => ({ ...s, [rel]: 'same' }));
      note(`↓ ${path} → ${target}`, 'ok');
      if (andOpen) edit(target);
    });
  };
  const removeBoard = () => {
    if (!boardFile) return undefined;
    if (!ctx.win.confirm(`Delete ${selBoard} from the board${boardFile[1] ? ' with everything in it' : ''}?`)) return undefined;
    return withBoard(`Deleting ${selBoard}`, async (mp) => { await mp.remove(selBoard); setSelBoard(null); await refreshBoard(mp); note(`✕ ${selBoard}`); });
  };
  const renameBoard = () => {
    if (!boardFile) return undefined;
    const name = ctx.win.prompt('New name', baseOf(selBoard));
    if (!name || name === baseOf(selBoard)) return undefined;
    if (!host.pathPolicy.isValidName(name)) { ctx.toast('That name has characters a file name can’t have.', 'error'); return undefined; }
    const to = `${dirOf(selBoard) === '/' ? '' : dirOf(selBoard)}/${name}`;
    return withBoard(`Renaming ${selBoard}`, async (mp) => { await mp.rename(selBoard, to); setSelBoard(to); await refreshBoard(mp); });
  };
  const mkdirBoard = () => {
    const name = ctx.win.prompt('Folder name on the board', 'lib');
    if (!name) return undefined;
    if (!host.pathPolicy.isValidName(name)) { ctx.toast('That name has characters a folder name can’t have.', 'error'); return undefined; }
    const base = boardFile && boardFile[1] ? selBoard : boardFile ? dirOf(selBoard) : '/';
    return withBoard('New folder', async (mp) => { await mp.mkdir(`${base === '/' ? '' : base}/${name}`); await refreshBoard(mp); });
  };

  const boardRows = useMemo(() => {
    if (!board) return [];
    return board.files.slice().sort((a, b) => {
      const pa = a[0].split('/'), pb = b[0].split('/');
      for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
        if (pa[i] === pb[i]) continue;
        const da = i < pa.length - 1 || a[1], db = i < pb.length - 1 || b[1];
        if (da !== db) return da ? -1 : 1;
        return pa[i] < pb[i] ? -1 : 1;
      }
      return pa.length - pb.length;
    });
  }, [board]);
  const info = board && board.info;
  const noDevice = !device.port;
  const wifi = ctx.load('ui-webrepl').useWifiConnect(ctx, 'upy');
  const selected = local.find((x) => x.rel === selLocal);
  return (
    <div className="ew-split">
      <div className="ew-side ew-upy-side">
        <div className="ew-section">
          <header>Board{busy ? <span className="ew-busy" data-status="upy-busy">{busy}</span> : null}</header>
          {info ? (
            <div className="ew-grid" data-role="upy-info">
              <span>MicroPython</span><b>{String(info.version || info.release || '').slice(0, 80)}</b>
              <span>Machine</span><b>{String(info.machine || '').slice(0, 80)}</b>
              {info.fs && info.fs[0] ? <><span>Storage</span><b>{`${E.sizeText(info.fs[1])} free of ${E.sizeText(info.fs[0])}`}</b></> : null}
            </div>
          ) : noRepl ? (
            <div className="ew-hint" data-role="no-repl">
              <span className="ms">info</span>
              <div>No MicroPython REPL answered. Install MicroPython on the board in the Flash tab, then read the board again.
                <div className="ew-row"><button className="ew-btn small primary" onClick={() => ctx.setTab('flash')}><span className="ms">bolt</span>Install MicroPython…</button></div>
              </div>
            </div>
          ) : <p className="ew-text">{noDevice ? 'Choose the board’s serial port above, or connect over Wi-Fi.' : 'Read the board to see its files.'}</p>}
          <div className="ew-row">
            <button className="ew-btn small" data-action="connect" onClick={connect} disabled={noDevice || !!busy}><span className="ms">refresh</span>{board ? 'Refresh' : 'Read board'}</button>
            <button className="ew-btn small" data-action="soft-reset" onClick={softReset} disabled={noDevice || !!busy} title="Ctrl-D: boot.py and main.py run again"><span className="ms">restart_alt</span>Soft reset</button>
            {wifi.button}
          </div>
          {wifi.form}
        </div>
        <div className="ew-section ew-board-files">
          <header>On the board{board ? <span className="ew-count">{board.files.length}</span> : null}</header>
          <div className="ew-tree" data-role="board-files">
            {board && !boardRows.length ? <p className="ew-muted">The board’s file system is empty.</p> : null}
            {boardRows.map(([p, isDir, size]) => {
              const depth = p.split('/').length - 2;
              return (
                <div key={p} className={`ew-tree-row${selBoard === p ? ' selected' : ''}`} style={{ paddingLeft: 8 + depth * 14 }} data-path={p}
                  onClick={() => setSelBoard(p)} onDoubleClick={() => { if (!isDir) { setSelBoard(p); download(true, p); } }}>
                  <span className="ms">{isDir ? 'folder' : /\.py$/.test(p) ? 'code' : 'description'}</span>
                  <span className="ew-tree-name">{baseOf(p)}</span>
                  {!isDir ? <span className="ew-tree-size">{E.sizeText(size)}</span> : null}
                </div>
              );
            })}
          </div>
          {board ? (
            <div className="ew-row">
              <button className="ew-btn small" data-action="download" onClick={() => download(false)} disabled={!boardFile || !!boardFile[1] || !!busy} title="Copy into the project folder"><span className="ms">download</span>Download</button>
              <button className="ew-btn small" data-action="open-board-file" onClick={() => download(true)} disabled={!boardFile || !!boardFile[1] || !!busy}><span className="ms">edit</span>Open</button>
              <button className="ew-btn small icon" title="Rename" onClick={renameBoard} disabled={!boardFile || !!busy}><span className="ms">drive_file_rename_outline</span></button>
              <button className="ew-btn small icon" title="New folder" onClick={mkdirBoard} disabled={!!busy}><span className="ms">create_new_folder</span></button>
              <button className="ew-btn small icon" data-action="delete-board-file" title="Delete" onClick={removeBoard} disabled={!boardFile || !!busy}><span className="ms">delete</span></button>
            </div>
          ) : null}
        </div>
      </div>
      <div className="ew-main">
        <div className="ew-upy-bar">
          <div className="ew-seg small" data-role="upy-view">
            <button className={view === 'project' ? 'on' : ''} data-view="project" onClick={() => setView('project')}><span className="ms">folder</span>Project</button>
            <button className={view === 'examples' ? 'on' : ''} data-view="examples" onClick={() => setView('examples')}><span className="ms">school</span>Examples</button>
          </div>
          {view === 'project' ? <>
            <button className="ew-path" onClick={chooseProject} title="Choose the project folder" data-action="choose-project"><span className="ms">folder</span><span className="mono">{project}</span></button>
            <span className="ew-spacer" />
            <button className="ew-btn small" onClick={newFile} disabled={!exists}><span className="ms">note_add</span>New file…</button>
            <button className="ew-btn small" data-action="compare" onClick={compare} disabled={noDevice || !!busy || !local.length}><span className="ms">difference</span>Compare</button>
            <button className="ew-btn small primary" data-action="sync" onClick={sync} disabled={noDevice || !!busy || !local.length}><span className="ms">sync</span>Sync to board</button>
          </> : <>
            <span className="ew-spacer" />
            <input className="ew-input ew-ex-search" type="search" placeholder="Search examples" value={exQuery} onChange={(e) => setExQuery(e.target.value)} data-role="example-search" />
          </>}
        </div>
        {view === 'examples' ? <>
          <div className="ew-ex" data-role="examples">
            <div className="ew-ex-list" data-role="example-list">
              {index.problems.length && !index.examples.length ? <p className="ew-muted">{`The examples couldn’t be read: ${index.problems[0]}`}</p> : null}
              {exList.map((c) => (
                <div key={c.id}>
                  <div className="ew-ex-cat">{c.label}</div>
                  {c.items.map((e) => {
                    const ok = X.compatible(e, chip);
                    return (
                      <div key={e.id} className={`ew-ex-item${ex && ex.id === e.id ? ' selected' : ''}${ok ? '' : ' off'}`} data-example={e.id} onClick={() => setExId(e.id)}
                        title={ok ? e.summary : `For ${chipsText(e)}, not this ${X.chipLabel(chip)}`}>
                        <span className="ms">{e.icon}</span><span className="ew-ex-name">{e.title}</span>
                      </div>
                    );
                  })}
                </div>
              ))}
              {!exList.length && index.examples.length ? <p className="ew-muted">No example matches.</p> : null}
            </div>
            {ex ? (
              <div className="ew-ex-detail" data-role="example-detail" data-example={ex.id}>
                <div className="ew-ex-head">
                  <span className="ms ew-ex-icon">{ex.icon}</span>
                  <div><h3>{ex.title}</h3><p>{ex.summary}</p></div>
                </div>
                <div className="ew-ex-meta">
                  <span className="ew-dim">Works on</span>
                  {ex.chips.length ? ex.chips.map((c) => <span key={c} className={`ew-badge${c === chip ? ' ok' : ''}`}>{X.chipLabel(c)}</span>) : <span className="ew-badge">every ESP32</span>}
                  {!X.compatible(ex, chip) ? <span className="ew-badge err" data-status="example-chip">{`not this ${X.chipLabel(chip)}`}</span> : null}
                </div>
                {ex.about ? <p className="ew-ex-about">{ex.about}</p> : null}
                {ex.needs.length ? <ul className="ew-ex-needs">{ex.needs.map((n) => <li key={n}><span className="ms">construction</span>{n}</li>)}</ul> : null}
                {ex.warn ? <div className="ew-hint ew-ex-warn" data-role="example-warn"><span className="ms">warning</span><div>{ex.warn}</div></div> : null}
                {exExtra.length ? (
                  <div className="ew-hint ew-ex-files" data-role="example-files"><span className="ms">folder_copy</span>
                    <div>{`It brings ${exExtra.length} more files (${exFolders}). Run on board and Make it main.py put any that differ on the board first; Add to project copies them too.`}
                      {exMissing.length ? <div className="ew-ex-err">{`Missing here: ${exMissing.join(', ')}`}</div> : null}
                      <details><summary>Files</summary><ul>{exExtra.map((f) => <li key={f.rel} className="mono">{f.text == null ? `${f.rel} (missing)` : `${f.rel} · ${E.sizeText(f.bytes.length)}`}</li>)}</ul></details>
                    </div>
                  </div>
                ) : null}
                {ex.tags.includes('devices') ? (
                  <div className="ew-hint ew-ex-tip"><span className="ms">radar</span>
                    <div>Another board can hear this one: open Devices, choose that board and Scan.
                      <div className="ew-row"><button className="ew-btn small" data-action="open-devices" onClick={() => ctx.setTab('devices')}><span className="ms">radar</span>Open Devices</button></div>
                    </div>
                  </div>
                ) : null}
                {ex.settings.length ? (
                  <div className="ew-ex-settings-wrap">
                    <header>Settings{Object.keys(overrides).length ? <button className="ew-btn small" data-action="reset-settings" onClick={resetSettings}>Reset</button> : null}</header>
                    <div className="ew-ex-settings" data-role="example-settings">{ex.settings.map(settingField)}</div>
                  </div>
                ) : null}
                {exSource == null ? <p className="ew-muted">{`${ex.file} couldn’t be read.`}</p> : (
                  <pre className="ew-code" data-role="example-code">
                    {codeLines.map((l, i) => (
                      <div key={i} className={changedLines.has(i) ? 'changed' : undefined}>
                        <span className="ln">{i + 1}</span>
                        {l.length ? l.map(([c, t], j) => (c ? <span key={j} className={`hl-${c}`}>{t}</span> : <React.Fragment key={j}>{t}</React.Fragment>)) : ' '}
                      </div>
                    ))}
                  </pre>
                )}
              </div>
            ) : null}
          </div>
          <div className="ew-upy-actions">
            <span className="ew-sel">{ex ? ex.title : 'Choose an example'}</span>
            <button className="ew-btn small" data-action="example-add" onClick={addExample} disabled={!exReady} title="Copy it into the project folder, to change it"><span className="ms">add</span>Add to project</button>
            <button className="ew-btn small" data-action="example-main" onClick={saveAsMain} disabled={!exReady || noDevice || !!busy} title="Save it on the board as main.py, which runs at every start"><span className="ms">save</span>Make it main.py</button>
            {running ? <button className="ew-btn small danger" data-action="stop" onClick={stop}><span className="ms">stop</span>Stop</button>
              : <button className="ew-btn small primary" data-action="example-run" onClick={runExample} disabled={!exReady || noDevice || !!busy} title="Run it on the board without saving it there"><span className="ms">play_arrow</span>Run on board</button>}
            <span className="ew-spacer" />
            <button className="ew-btn small" onClick={() => setOut([])} disabled={!out.length}>Clear</button>
          </div>
        </> : <>
        <div className="ew-proj"><div className="ew-proj-row">
        <div className="ew-local" data-role="project-files" tabIndex={0} onKeyDown={localKeys}>
          {!exists ? (
            <div className="ew-empty">
              <p>This folder doesn’t exist yet.</p>
              <button className="ew-btn primary" data-action="create-project" onClick={createProject}><span className="ms">create_new_folder</span>Create it with a main.py</button>
              <button className="ew-btn" data-action="browse-examples" onClick={() => setView('examples')}><span className="ms">school</span>Start from an example</button>
            </div>
          ) : !local.length ? <div className="ew-empty">The folder is empty. Add .py files with New file, download them from the board, or add an example.</div> : (
            <table className="ew-table">
              <thead><tr><th style={{ width: '60%' }}>File</th><th>Size</th><th>On the board</th></tr></thead>
              <tbody>
                {local.map((f) => (
                  <tr key={f.rel} className={selLocal === f.rel ? 'selected' : ''} data-rel={f.rel} onClick={() => setSelLocal(f.rel)} onDoubleClick={() => edit(f.path)} onContextMenu={(e) => localMenu(e, f)}>
                    <td><span className="ms ew-file-icon">{/\.py$/.test(f.rel) ? 'code' : 'description'}</span>{f.rel}{drafts[f.rel] != null ? <span className="ew-edited" title="Edited, not saved yet" data-status="edited">●</span> : null}</td>
                    <td className="mono">{E.sizeText(f.size)}</td>
                    <td>{status[f.rel] ? <span className={`ew-badge ${status[f.rel] === 'same' ? 'ok' : 'warn'}`}>{status[f.rel] === 'same' ? 'same' : status[f.rel] === 'new' ? 'not there' : 'differs'}</span> : <span className="ew-dim">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="ew-proj-file" data-role="project-file" data-file={shown ? shown.rel : undefined}>
          {!shown ? <div className="ew-empty">{local.length ? 'Select a file to see it here. A double click opens it in Notepad.' : ''}</div> : <>
            <div className="ew-proj-head">
              <span className="ms ew-file-icon">{/\.py$/.test(shown.rel) ? 'code' : 'description'}</span>
              <span className="mono ew-proj-name" title={shown.path}>{shown.rel}</span>
              {drafts[shown.rel] != null ? <span className="ew-badge warn" data-status="file-edited">Edited</span> : null}
              <span className="ew-spacer" />
              {drafts[shown.rel] != null ? <button className="ew-btn small" data-action="revert-file" onClick={() => revert(shown.rel)} title="Back to the saved file">Revert</button> : null}
              {shown.kind === 'text' ? <button className="ew-btn small primary" data-action="save-file" onClick={() => saveDrafts(shown.rel)} disabled={drafts[shown.rel] == null} title="Save (⌘S)"><span className="ms">save</span>Save</button> : null}
              <button className="ew-btn small icon" data-action="open-notepad" onClick={() => edit(shown.path)} title="Open in Notepad"><span className="ms">open_in_new</span></button>
            </div>
            {shown.kind === 'text' ? (
              <CodeEdit key={shown.rel} value={drafts[shown.rel] != null ? drafts[shown.rel] : shown.text} label={shown.rel}
                highlight={/\.py$/i.test(shown.rel) ? X.highlight : null} onChange={(v) => setDraft(shown.rel, v)} onSave={() => saveDrafts(shown.rel)} />
            ) : (
              <div className="ew-empty" data-status="file-note">{shown.kind === 'big' ? `${shown.rel} is ${E.sizeText(shown.size)}: too big to show here. Open it in Notepad.`
                : shown.kind === 'binary' ? `${shown.rel} isn’t a text file (${E.sizeText(shown.size)}).` : `${shown.rel} couldn’t be read: ${shown.text}`}</div>
            )}
          </>}
        </div>
        </div></div>
        <div className="ew-upy-actions">
          <span className="ew-sel">{selected ? selected.rel : 'Select a file'}</span>
          <button className="ew-btn small" onClick={() => selected && edit(selected.path)} disabled={!selected}><span className="ms">edit</span>Edit</button>
          <button className="ew-btn small icon" data-action="rename-local" title="Rename (F2)" onClick={() => renameLocal()} disabled={!selected}><span className="ms">drive_file_rename_outline</span></button>
          <button className="ew-btn small icon" data-action="delete-local" title="Delete from the project folder (Delete)" onClick={() => removeLocal()} disabled={!selected}><span className="ms">delete</span></button>
          <button className="ew-btn small" data-action="upload" onClick={() => upload()} disabled={!selected || noDevice || !!busy}><span className="ms">upload</span>Upload</button>
          {running ? <button className="ew-btn small danger" data-action="stop" onClick={stop}><span className="ms">stop</span>Stop</button>
            : <button className="ew-btn small primary" data-action="run" onClick={() => run()} disabled={!selected || !/\.py$/.test(selected.rel) || noDevice || !!busy}><span className="ms">play_arrow</span>Run</button>}
          <span className="ew-spacer" />
          <button className="ew-btn small" onClick={() => setOut([])} disabled={!out.length}>Clear</button>
        </div>
        </>}
        <pre className={`ew-log ew-upy-out${view === 'examples' ? ' short' : ''}`} ref={outRef} data-role="upy-output">{out.length ? out.map((l, i) => <div key={i} className={l.cls}>{l.t || ' '}</div>) : <div className="dim">Run prints here. The board’s own output (after a reset) is in the Console.</div>}</pre>
        {running ? (
          <form className="ew-upy-input" onSubmit={sendLine} data-role="run-input">
            <span className="ms">keyboard</span>
            <input className="ew-input mono" value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={512} spellCheck={false} autoComplete="off"
              placeholder="Type to the program (input(), a shell), then Enter" aria-label="Type to the running program" />
          </form>
        ) : null}
      </div>
    </div>
  );
}

exports.default = UpyTab;
exports.css = `
.ew-upy-side { display: flex; flex-direction: column; }
.ew-board-files { flex: 1; display: flex; flex-direction: column; min-height: 0; border-bottom: 0; }
.ew-busy { font-size: 10.5px; font-weight: 500; text-transform: none; letter-spacing: 0; color: var(--accent); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 200px; }
.ew-count { font-weight: 500; color: var(--vs-text-3); }
.ew-tree { flex: 1; min-height: 80px; overflow: auto; margin: 0 -6px; }
.ew-tree-row { display: flex; align-items: center; gap: 6px; height: 26px; padding-right: 8px; border-radius: 8px; cursor: default; }
.ew-tree-row:hover { background: var(--vs-fill); }
.ew-tree-row.selected { background: var(--vs-fill-3); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.ew-tree-row .ms { font-size: 16px; color: var(--vs-text-3); }
.ew-tree-name { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ew-tree-size { font-size: 10.5px; color: var(--vs-text-3); font-variant-numeric: tabular-nums; }
.ew-upy-bar, .ew-upy-actions { display: flex; align-items: center; gap: 6px; padding: 8px 12px; border-bottom: 1px solid var(--vs-separator); min-height: 44px; }
.ew-upy-actions { border-top: 1px solid var(--vs-separator); }
.ew-path { display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 55%; height: 28px; padding: 0 12px 0 8px; border: 0; border-radius: 999px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); cursor: pointer; }
.ew-path .ms { font-size: 16px; color: var(--accent); }
.ew-path .mono { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 11.5px; }
.ew-local { flex: 1; min-height: 0; overflow: auto; outline: none; }
/* The project: the file list, and the selected file beside it (below it in a narrow window). */
.ew-proj { flex: 1; min-height: 0; container-type: inline-size; }
.ew-proj-row { display: flex; height: 100%; }
.ew-proj .ew-local { flex: none; width: 38%; min-width: 230px; max-width: 420px; border-right: 1px solid var(--vs-separator); }
.ew-proj-file { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.ew-proj-head { display: flex; align-items: center; gap: 6px; min-height: 40px; padding: 5px 10px 5px 12px; border-bottom: 1px solid var(--vs-separator); }
.ew-proj-head .ew-file-icon { margin-right: 0; }
.ew-proj-name { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 11.5px; font-weight: 600; }
.ew-edited { margin-left: 6px; color: var(--accent); font-size: 10px; vertical-align: 1px; }
@container (max-width: 560px) {
  .ew-proj-row { flex-direction: column; }
  .ew-proj .ew-local { width: auto; max-width: none; min-width: 0; flex: 0 0 42%; border-right: 0; border-bottom: 1px solid var(--vs-separator); }
}
.ew-edit { flex: 1; min-height: 0; display: flex; overflow: hidden; font: 11.5px/1.55 var(--mono); background: var(--vs-recessed); }
.ew-edit-gutter { flex: none; min-width: 3.4em; padding: 8px 0.9em 8px 0.6em; overflow: hidden; text-align: right; color: var(--vs-text-3); user-select: none; font-variant-numeric: tabular-nums; }
.ew-edit-code { position: relative; flex: 1; min-width: 0; overflow: hidden; }
.ew-edit-hl, .ew-edit-ta { margin: 0; padding: 8px 12px 24px; border: 0; font: inherit; letter-spacing: normal; tab-size: 4; white-space: pre; }
.ew-edit-hl { position: absolute; top: 0; left: 0; min-width: 100%; pointer-events: none; color: var(--vs-text); will-change: transform; }
/* Same width for every glyph as the textarea: no bold keywords or italic comments here. */
.ew-edit-hl .hl-k { font-weight: inherit; } .ew-edit-hl .hl-c { font-style: normal; }
.ew-edit-ta { position: absolute; inset: 0; width: 100%; height: 100%; box-sizing: border-box; resize: none; overflow: auto; outline: none; background: transparent; color: transparent; caret-color: var(--vs-text); -webkit-text-fill-color: transparent; }
.ew-edit-ta::selection { background: var(--row-sel); }
.ew-local .ew-table td { max-width: none; }
.ew-local tr.selected td { background: var(--row-sel); }
.ew-local tr { cursor: default; }
.ew-file-icon { font-size: 15px; vertical-align: -3px; margin-right: 6px; color: var(--vs-text-3); }
.ew-dim { color: var(--vs-text-3); }
.ew-sel { min-width: 0; max-width: 40%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 600; }
.ew-upy-out { flex: 0.8; }
.ew-upy-out .out { color: var(--vs-text); }
.ew-empty .ew-btn { margin-top: 6px; }
.ew-empty .ew-btn + .ew-btn { margin-left: 6px; }
.ew-upy-out.short { flex: 0.5; }
.ew-upy-input { display: flex; align-items: center; gap: 6px; padding: 6px 12px; border-top: 1px solid var(--vs-separator); }
.ew-upy-input .ms { font-size: 16px; color: var(--vs-text-3); }
.ew-upy-input input { flex: 1; min-width: 0; height: 26px; font-size: 11.5px; }
.ew-ex-files details { margin-top: 4px; }
.ew-ex-files summary { cursor: default; color: var(--vs-text-3); font-size: 11px; }
.ew-ex-files ul { list-style: none; margin: 4px 0 0; padding: 0; font-size: 11px; color: var(--vs-text-2); columns: 2; }
.ew-ex-search { width: 180px; height: 26px; border-radius: 999px; -webkit-appearance: none; appearance: none; }
.ew-ex-search::placeholder { color: var(--vs-text-3); }
.ew-ex { flex: 1.5; min-height: 0; display: flex; container-type: inline-size; }
.ew-ex-list { width: 196px; flex: none; overflow: auto; padding: 4px 6px 10px; border-right: 1px solid var(--vs-separator); }
.ew-ex-cat { margin: 10px 8px 3px; font-size: 10.5px; font-weight: 650; letter-spacing: 0.05em; text-transform: uppercase; color: var(--vs-text-3); }
.ew-ex-item { display: flex; align-items: center; gap: 8px; height: 28px; padding: 0 8px; border-radius: 8px; cursor: default; }
.ew-ex-item:hover { background: var(--vs-fill); }
.ew-ex-item.selected { background: var(--vs-fill-3); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.ew-ex-item.off { opacity: 0.45; }
.ew-ex-item .ms { font-size: 17px; color: var(--accent); }
.ew-ex-name { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ew-ex-detail { flex: 1; min-width: 0; overflow: auto; padding: 14px 16px 16px; }
.ew-ex-head { display: flex; gap: 12px; align-items: flex-start; }
.ew-ex-icon { font-size: 22px; width: 40px; height: 40px; flex: none; display: grid; place-items: center; border-radius: 12px; background: var(--vs-fill-2); color: var(--accent); }
.ew-ex-head h3 { margin: 1px 0 3px; font-size: 15px; font-weight: 650; }
.ew-ex-head p { margin: 0; color: var(--vs-text-2); line-height: 1.45; }
.ew-ex-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; margin: 10px 0 0 52px; font-size: 11px; }
.ew-ex-about { margin: 10px 0 0 52px; color: var(--vs-text-2); line-height: 1.5; }
.ew-ex-needs { list-style: none; margin: 8px 0 0 52px; padding: 0; color: var(--vs-text-2); }
.ew-ex-needs li { display: flex; align-items: center; gap: 6px; margin-top: 3px; }
.ew-ex-needs .ms { font-size: 15px; color: var(--vs-text-3); }
.ew-ex-detail .ew-hint { margin: 12px 0 0 52px; }
.ew-ex-warn .ms { color: var(--warn); }
.ew-ex-settings-wrap { margin: 14px 0 0 52px; }
.ew-ex-settings-wrap header { display: flex; align-items: center; justify-content: space-between; font-size: 11px; font-weight: 650; letter-spacing: 0.05em; text-transform: uppercase; color: var(--vs-text-3); }
.ew-ex-settings { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 2px 14px; }
.ew-ex-field.ew-check { align-self: end; height: 28px; margin-top: 8px; }
.ew-ex-label { display: flex; align-items: center; gap: 6px; min-height: 16px; }
.ew-ex-label i { font-style: normal; font-size: 10px; color: var(--vs-text-3); }
.ew-ex-reset { display: inline-grid; place-items: center; width: 16px; height: 16px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--accent); cursor: pointer; }
.ew-ex-reset .ms { font-size: 14px; }
.ew-ex-err { color: var(--danger); font-size: 10.5px; }
.ew-ex-hint { color: var(--vs-text-3); font-size: 10.5px; }
.ew-code { margin: 14px 0 0 52px; padding: 8px 0; border-radius: 10px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); font: 11.5px/1.55 var(--mono); overflow: auto; white-space: pre; }
.ew-code > div { padding-right: 12px; }
.ew-code > div.changed { background: var(--row-sel); }
.ew-code .ln { display: inline-block; width: 3.4em; padding-right: 1.1em; text-align: right; color: var(--vs-text-3); user-select: none; }
@container (max-width: 560px) {
  .ew-ex-list { width: 150px; }
  .ew-ex-meta, .ew-ex-about, .ew-ex-needs, .ew-ex-detail .ew-hint, .ew-ex-settings-wrap, .ew-code { margin-left: 0; }
}
:root { --hl-k: #ff7ab2; --hl-s: #ff8170; --hl-n: #d9c97c; --hl-c: #84919e; --hl-b: #b281eb; --hl-f: #6bdfff; --hl-d: #ffa14f; }
:root[data-appearance="light"] { --hl-k: #9b2393; --hl-s: #c41a16; --hl-n: #1c00cf; --hl-c: #5d6c79; --hl-b: #6c36a9; --hl-f: #0f68a0; --hl-d: #643820; }
.hl-k { color: var(--hl-k); font-weight: 600; } .hl-s { color: var(--hl-s); } .hl-n { color: var(--hl-n); } .hl-c { color: var(--hl-c); font-style: italic; }
.hl-b { color: var(--hl-b); } .hl-f { color: var(--hl-f); } .hl-d { color: var(--hl-d); }
`;
