// ESP Workbench › Flash: esptool-js on the chosen port.
//   - Identify: chip, revision, features, crystal, MAC, flash size.
//   - Flash: MicroPython for the detected chip (vendored image, integrity-checked), or firmware
//     files from the vfs (.bin with offsets; an ESP-IDF build's flasher_args.json; an ESP Web Tools
//     manifest.json). Each file is recognised (esp.js describeImage) and its offset suggested.
//   - Erase the whole flash; back the flash up to a .bin; reset the board.
// The Device closes its own link for this (takePort) and reopens it for the Console afterwards.
const React = platform.getService('React');
const { useState, useEffect, useRef } = React;

const BAUDS = [115200, 230400, 460800, 921600, 1500000, 2000000];
const FLASH_SIZES = ['keep', '1MB', '2MB', '4MB', '8MB', '16MB', '32MB'];
const BACKUP_PIECE = 0x80000; // Back up reads 512 KB per readFlash, so a failure costs one piece
const SIZE_BYTES = { '256KB': 256 * 1024, '512KB': 512 * 1024, '1MB': 1 << 20, '2MB': 2 << 20, '4MB': 4 << 20, '8MB': 8 << 20, '16MB': 16 << 20, '32MB': 32 << 20, '64MB': 64 << 20, '128MB': 128 << 20 };
let nextId = 1;

function FlashTab({ ctx }) {
  const E = ctx.load('esp'), fs = ctx.fs, host = ctx.platform.host, device = ctx.device;
  const saved = ctx.readState().flash || {};
  const [source, setSource] = useState(saved.source === 'files' ? 'files' : 'micropython');
  const [board, setBoard] = useState(saved.board && E.MICROPYTHON.boards[saved.board] ? saved.board : 'auto');
  const [files, setFiles] = useState([]);
  const [build, setBuild] = useState(null); // { path, kind, builds?, index }
  const [baud, setBaud] = useState(BAUDS.includes(saved.baud) ? saved.baud : 921600);
  const [erase, setErase] = useState(saved.erase !== false);
  const [compress, setCompress] = useState(true);
  const [flashMode, setFlashMode] = useState('keep');
  const [flashFreq, setFlashFreq] = useState('keep');
  const [flashSize, setFlashSize] = useState('keep');
  const [busy, setBusy] = useState(null);
  const [progress, setProgress] = useState(null); // { label, value 0..1 }
  const [info, setInfo] = useState(null);
  const [lines, setLines] = useState([]);
  const partial = useRef('');
  const logRef = useRef(null);
  const [, bump] = useState(0);
  useEffect(() => device.subscribe(() => bump((v) => v + 1)), []);
  useEffect(() => { ctx.saveState({ flash: { source, board, baud, erase } }); }, [source, board, baud, erase]);
  useEffect(() => { const el = logRef.current; if (el) el.scrollTop = el.scrollHeight; }, [lines]);

  const log = (text, cls = '') => setLines((l) => { const next = l.concat(String(text).split('\n').map((t) => ({ t, cls }))); return next.length > 3000 ? next.slice(-3000) : next; });
  const terminal = {
    clean: () => {},
    writeLine: (t) => { const s = partial.current + t; partial.current = ''; log(s); },
    write: (t) => { partial.current += t; const i = partial.current.lastIndexOf('\n'); if (i >= 0) { log(partial.current.slice(0, i)); partial.current = partial.current.slice(i + 1); } },
  };
  const chip = info && info.chipName;
  const mpBoard = board !== 'auto' ? board : chip && E.CHIPS[chip] && E.CHIPS[chip].micropython;

  // ── Files ───────────────────────────────────────────────────────────────────────────────
  const describe = (path, offsetText) => {
    let bytes;
    try { bytes = new Uint8Array(fs.readFileSync(path)); } catch (e) { return { id: nextId++, path, offset: offsetText || '', size: 0, error: `Can't read it: ${ctx.errMsg(e)}` }; }
    const d = E.describeImage(bytes, chip || null);
    return { id: nextId++, path, offset: offsetText != null ? offsetText : d.offset != null ? E.hex(d.offset) : '', size: bytes.length, desc: d };
  };
  const addFiles = async () => {
    const picked = await host.showFileDialog({ title: 'Add Firmware Files', multiple: true, start: (files[0] && dirOf(files[0].path)) || ctx.HOME, extensions: ['bin', 'img'], typeLabel: 'Firmware images (.bin)', anchor: ctx.anchor() });
    if (!picked) return;
    const list = (Array.isArray(picked) ? picked : [picked]).map((p) => describe(p));
    setFiles((f) => f.concat(list));
    setSource('files');
    setBuild(null);
  };
  const openBuild = async () => {
    const p = await host.showFileDialog({ title: 'Open a Build', message: "An ESP-IDF build's flasher_args.json, or an ESP Web Tools manifest.json", start: ctx.HOME, extensions: ['json'], typeLabel: 'Build descriptions (.json)', anchor: ctx.anchor() });
    if (!p) return;
    try {
      const text = fs.readFileSync(p, 'utf8');
      const j = JSON.parse(text);
      if (j && j.flash_files) {
        const fa = E.parseFlasherArgs(text);
        useBuild({ path: p, kind: 'flasher_args.json', chip: fa.chip, files: fa.files, settings: fa.settings });
      } else {
        const m = E.parseManifest(text);
        const index = Math.max(0, chip ? m.builds.findIndex((b) => b.chip === chip) : 0);
        useBuild({ path: p, kind: 'manifest', name: m.name, version: m.version, erase: m.erase, builds: m.builds, index });
      }
      setSource('files');
    } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); }
  };
  const useBuild = (b) => {
    const dir = dirOf(b.path);
    const list = b.builds ? b.builds[b.index].files : b.files;
    const rows = [];
    for (const f of list) {
      let path;
      try { path = host.pathPolicy.safeJoin(dir, f.path); } catch (e) { rows.push({ id: nextId++, path: f.path, offset: E.hex(f.offset), size: 0, error: `Not inside the build folder: ${f.path}` }); continue; }
      rows.push(describe(path, E.hex(f.offset)));
    }
    setFiles(rows);
    setBuild(b);
    if (b.settings) { setFlashMode(b.settings.flashMode); setFlashFreq(b.settings.flashFreq); setFlashSize(b.settings.flashSize); }
    if (b.erase) setErase(true);
  };
  const setRow = (id, patch) => setFiles((f) => f.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const chooseRow = async (row) => {
    const p = await host.showFileDialog({ title: 'Choose a Firmware File', start: dirOf(row.path) || ctx.HOME, extensions: ['bin', 'img'], typeLabel: 'Firmware images (.bin)', anchor: ctx.anchor() });
    if (p) setFiles((f) => f.map((r) => (r.id === row.id ? describe(p, null) : r)));
  };
  const layout = files.map((r) => ({ name: baseOf(r.path), offset: E.parseOffset(r.offset), size: r.size }));
  const issues = [
    ...files.filter((r) => r.error).map((r) => `${baseOf(r.path)}: ${r.error}`),
    ...files.filter((r) => !r.error && E.parseOffset(r.offset) == null).map((r) => `${baseOf(r.path)}: give it an offset (like 0x10000).`),
    ...files.flatMap((r) => (r.desc ? r.desc.warnings.map((w) => `${baseOf(r.path)}: ${w}`) : [])),
    ...E.checkLayout(layout, info && SIZE_BYTES[info.flashSize]),
  ];

  // ── esptool-js ──────────────────────────────────────────────────────────────────────────
  // Connects, identifies the chip, runs fn(loader), and leaves the board running its firmware.
  const withLoader = async (what, fn, { reset = true } = {}) => {
    if (busy) return;
    setBusy(what); setProgress(null);
    log(`── ${what} ──`, 'dim');
    try {
      await device.takePort('Flash', async (port) => {
        const esptool = await ctx.loadEsptool();
        const transport = new esptool.Transport(port, false);
        const loader = new esptool.ESPLoader({ transport, baudrate: baud, romBaudrate: 115200, terminal, debugLogging: false });
        try {
          const description = await loader.main();
          const chipName = loader.chip.CHIP_NAME;
          let flashSizeText = null;
          try { flashSizeText = await loader.detectFlashSize(); } catch (_) { /* unknown flash chip */ }
          const next = { chipName, description, flashSize: flashSizeText || null, features: [], mac: '', crystal: null };
          try { next.features = await loader.chip.getChipFeatures(loader); } catch (_) { /* optional */ }
          try { next.crystal = await loader.chip.getCrystalFreq(loader); } catch (_) { /* optional */ }
          try { next.mac = await loader.chip.readMac(loader); } catch (_) { /* optional */ }
          setInfo(next);
          device.chip = chipName; device.emit();
          await fn(loader, next, esptool);
          if (reset) { try { await loader.after('hard_reset'); } catch (e) { log(`Reset: ${ctx.errMsg(e)}`, 'err'); } }
        } finally {
          try { await transport.disconnect(); } catch (_) { /* gone */ }
        }
      });
      return true;
    } catch (e) {
      const m = ctx.errMsg(e);
      log(m, 'err');
      ctx.toast(/Failed to connect/i.test(m) ? "The board didn't answer. Hold BOOT, tap RESET (or EN), release BOOT, and try again." : m, 'error');
      return false;
    } finally { setBusy(null); setProgress(null); }
  };

  const identify = () => withLoader('Identify', async () => {});

  const flash = () => withLoader('Flash', async (loader, chipInfo) => {
    const chipName = chipInfo.chipName;
    let fileArray;
    if (source === 'micropython') {
      const b = board !== 'auto' ? board : E.CHIPS[chipName] && E.CHIPS[chipName].micropython;
      if (!b) throw new Error(`There's no MicroPython build here for the ${chipName}. Use firmware files instead.`);
      const mp = E.micropythonFor(E.MICROPYTHON.boards[b].chip);
      if (mp.chip !== chipName) throw new Error(`The board is an ${chipName}, but ${b} is for the ${mp.chip}. Pick Automatic or the right build.`);
      setProgress({ label: `Fetching MicroPython ${mp.version} for ${mp.chip}`, value: 0 });
      const data = await ctx.fetchChecked(mp.url, mp.sri, 'bytes');
      log(`MicroPython ${mp.version} (${b}, ${E.sizeText(data.length)}), integrity checked, at ${E.hex(mp.offset)}`);
      fileArray = [{ data, address: mp.offset, name: `${b}.bin` }];
    } else {
      if (!files.length) throw new Error('Add the firmware files first.');
      fileArray = files.map((r) => {
        const address = E.parseOffset(r.offset);
        if (address == null || r.error) throw new Error(`${baseOf(r.path)}: ${r.error || 'no offset'}`);
        const data = new Uint8Array(fs.readFileSync(r.path));
        const d = E.describeImage(data, chipName);
        if (d.chip && d.chip !== chipName && chipName !== 'ESP8266') throw new Error(`${baseOf(r.path)} is for the ${d.chip}, but the board is an ${chipName}.`);
        return { data, address, name: baseOf(r.path) };
      });
      const problems = E.checkLayout(fileArray.map((f) => ({ name: f.name, offset: f.address, size: f.data.length })), SIZE_BYTES[chipInfo.flashSize]);
      if (problems.some((p) => /overlaps|past the end/.test(p))) throw new Error(problems.join(' '));
    }
    const total = fileArray.reduce((s, f) => s + f.data.length, 0);
    if (erase) setProgress({ label: 'Erasing the flash (this can take a while)', value: 0 });
    await loader.writeFlash({
      fileArray: fileArray.map((f) => ({ data: f.data, address: f.address })),
      flashMode, flashFreq, flashSize, eraseAll: erase, compress,
      reportProgress: (i, written, compressedTotal) => {
        const before = fileArray.slice(0, i).reduce((s, f) => s + f.data.length, 0);
        const frac = compressedTotal ? written / compressedTotal : 0;
        setProgress({ label: `Writing ${fileArray[i].name} at ${E.hex(fileArray[i].address)}`, value: (before + frac * fileArray[i].data.length) / total });
      },
    });
    log(`Done: ${fileArray.length} file${fileArray.length === 1 ? '' : 's'}, ${E.sizeText(total)}, verified.`, 'ok');
    ctx.toast(source === 'micropython' ? 'MicroPython installed. Its REPL is in the Console and the MicroPython tab.' : 'Flashed and verified. The board is restarting.');
    device.console.note(`flashed ${fileArray.map((f) => f.name).join(', ')}`);
  });

  const eraseAll = async () => {
    if (!ctx.win.confirm('Erase the whole flash? The firmware and every file on the board are lost.')) return;
    await withLoader('Erase flash', async (loader) => {
      setProgress({ label: 'Erasing the flash', value: null });
      await loader.eraseFlash();
      log('The flash is erased.', 'ok');
    });
  };

  const backup = async () => {
    let target = null;
    await withLoader('Back up flash', async (loader, chipInfo) => {
      const size = SIZE_BYTES[chipInfo.flashSize] || 4 << 20;
      target = await host.showFileDialog({ mode: 'save', title: 'Save the Flash Backup', start: ctx.HOME, name: `${chipInfo.chipName.toLowerCase()}-flash-${chipInfo.flashSize || '4MB'}.bin`, extensions: ['bin'], anchor: ctx.anchor() });
      if (!target) { log('Backup cancelled.', 'dim'); return; }
      // In 512 KB pieces, each checked by the stub's MD5 (readFlash). A stream that goes wrong
      // (a lost byte on the USB link: "Invalid head of packet") costs one piece: reconnect, read it again.
      const data = new Uint8Array(size);
      for (let addr = 0, tries = 0; addr < size;) {
        const len = Math.min(BACKUP_PIECE, size - addr);
        try {
          const piece = await loader.readFlash(addr, len, (_packet, got) => setProgress({ label: `Reading the flash: ${E.sizeText(addr + got)} of ${E.sizeText(size)}`, value: (addr + got) / size }));
          data.set(piece.subarray(0, len), addr);
          addr += len; tries = 0;
        } catch (e) {
          if (++tries > 3) throw e;
          log(`Reading at ${E.hex(addr)} failed (${ctx.errMsg(e)}): reconnecting to read that part again.`, 'dim');
          try { await loader.transport.disconnect(); } catch (_) { /* gone */ }
          await ctx.sleep(300);
          loader.IS_STUB = false; loader.baudrate = baud; // the reset ends the stub
          await loader.main();
        }
      }
      ctx.mkdirp(dirOf(target));
      fs.writeFileSync(target, Buffer.from(data));
      ctx.announce(dirOf(target));
      log(`Saved ${E.sizeText(data.length)} to ${target}`, 'ok');
      ctx.toast(`Flash saved to ${baseOf(target)}`);
    });
  };

  const resetBoard = async () => {
    try { const link = await device.ensureLink(); await link.reset(); device.console.note('reset'); ctx.toast('The board is restarting.'); } catch (e) { ctx.toast(ctx.errMsg(e), 'error'); }
  };

  const noDevice = !device.port;
  const canFlash = !noDevice && !busy && (source === 'micropython' ? true : files.length > 0 && !issues.some((m) => /overlaps|past the end|Can't read|offset|Not inside/.test(m)));
  const mpInfo = mpBoard ? E.micropythonFor(E.MICROPYTHON.boards[mpBoard].chip) : null;
  return (
    <div className="ew-split">
      <div className="ew-side">
        <div className="ew-section">
          <header>Board</header>
          {info ? (
            <div className="ew-grid" data-role="chip-info">
              <span>Chip</span><b>{info.description || info.chipName}</b>
              {info.features && info.features.length ? <><span>Features</span><b>{info.features.join(', ')}</b></> : null}
              {info.crystal ? <><span>Crystal</span><b>{info.crystal} MHz</b></> : null}
              {info.mac ? <><span>MAC</span><b className="mono">{info.mac}</b></> : null}
              <span>Flash</span><b>{info.flashSize || 'unknown size'}</b>
            </div>
          ) : <p className="ew-text">{device.wifi ? 'This board is connected over Wi-Fi (WebREPL). Flashing, backups and erasing need it on USB.' : noDevice ? 'Choose the board’s USB serial port above, then identify it.' : 'Identify reads the chip, its MAC address and its flash size.'}</p>}
          <div className="ew-row">
            <button className="ew-btn" data-action="identify" onClick={identify} disabled={noDevice || !!busy}><span className="ms">memory</span>Identify</button>
            <button className="ew-btn" data-action="reset" onClick={resetBoard} disabled={noDevice || !!busy || !!device.owner}><span className="ms">restart_alt</span>Reset</button>
          </div>
        </div>
        <div className="ew-section">
          <header>Firmware</header>
          <div className="ew-seg small" role="tablist">
            <button className={source === 'micropython' ? 'on' : ''} data-source="micropython" onClick={() => setSource('micropython')}>MicroPython</button>
            <button className={source === 'files' ? 'on' : ''} data-source="files" onClick={() => setSource('files')}>Files</button>
          </div>
          {source === 'micropython' ? (
            <>
              <label className="ew-field">Build
                <select className="ew-select" data-role="mp-board" value={board} onChange={(e) => setBoard(e.target.value)}>
                  <option value="auto">Automatic (the detected chip)</option>
                  {Object.keys(E.MICROPYTHON.boards).map((b) => <option key={b} value={b}>{`${b} (${E.MICROPYTHON.boards[b].chip})`}</option>)}
                </select>
              </label>
              <p className="ew-muted">{mpInfo ? `MicroPython ${mpInfo.version} for the ${mpInfo.chip}, ${E.sizeText(mpInfo.size)}, written at ${E.hex(mpInfo.offset)}.` : `MicroPython ${E.MICROPYTHON.version} for the ESP32, S2, S3, C3 and C6. The build is picked when the board is identified.`} Erasing first is best for a first install; it also removes the board’s files.</p>
            </>
          ) : (
            <>
              {build ? (
                <div className="ew-card" data-role="build">
                  <div className="ew-text"><b>{build.kind === 'manifest' ? (build.name || 'Manifest') : 'ESP-IDF build'}</b>{build.version ? ` ${build.version}` : ''} · {baseOf(build.path)}</div>
                  {build.builds && build.builds.length > 1 ? (
                    <select className="ew-select" value={build.index} onChange={(e) => useBuild({ ...build, index: Number(e.target.value) })}>
                      {build.builds.map((b, i) => <option key={i} value={i}>{b.family || b.chip}</option>)}
                    </select>
                  ) : null}
                </div>
              ) : null}
              <div className="ew-files" data-role="files">
                {files.map((r) => (
                  <div key={r.id} className="ew-file" data-path={r.path}>
                    <button className="ew-file-name" title={r.path} onClick={() => chooseRow(r)}><span className="ms">description</span><span>{baseOf(r.path)}</span></button>
                    <input className="ew-input mono ew-offset" value={r.offset} placeholder="0x10000" aria-label="Offset" onChange={(e) => setRow(r.id, { offset: e.target.value })} />
                    <button className="ew-btn small icon" title="Remove" data-action="remove-file" onClick={() => setFiles((f) => f.filter((x) => x.id !== r.id))}><span className="ms">close</span></button>
                    <div className="ew-file-meta">
                      {r.error ? <span className="ew-badge err">unreadable</span> : <span className={`ew-badge${r.desc.kind === 'data' ? ' warn' : ''}`}>{r.desc.label}</span>}
                      {r.size ? <span>{E.sizeText(r.size)}</span> : null}
                      {r.desc && r.desc.app && (r.desc.app.project || r.desc.app.version) ? <span>{[r.desc.app.project, r.desc.app.version].filter(Boolean).join(' ')}</span> : null}
                      {r.desc && r.desc.app && r.desc.app.idf ? <span>IDF {r.desc.app.idf}</span> : null}
                      {r.desc && r.desc.chip ? <span>{r.desc.chip}</span> : null}
                    </div>
                  </div>
                ))}
                {!files.length ? <p className="ew-muted">Add .bin files (each with its offset), or open an ESP-IDF build’s <span className="mono">flasher_args.json</span> or an ESP Web Tools <span className="mono">manifest.json</span>.</p> : null}
              </div>
              <div className="ew-row">
                <button className="ew-btn small" data-action="add-files" onClick={addFiles}><span className="ms">add</span>Add files…</button>
                <button className="ew-btn small" data-action="open-build" onClick={openBuild}><span className="ms">folder_open</span>Open build…</button>
                {files.length ? <button className="ew-btn small" onClick={() => { setFiles([]); setBuild(null); }}>Clear</button> : null}
              </div>
              {issues.length ? <ul className="ew-issues" data-role="issues">{issues.map((m, i) => <li key={i}>{m}</li>)}</ul> : null}
            </>
          )}
        </div>
        <div className="ew-section">
          <header>Options</header>
          <label className="ew-field">Baud rate while flashing
            <select className="ew-select" value={baud} onChange={(e) => setBaud(Number(e.target.value))}>{BAUDS.map((b) => <option key={b} value={b}>{b.toLocaleString()}</option>)}</select>
          </label>
          <label className="ew-check"><input type="checkbox" checked={erase} onChange={(e) => setErase(e.target.checked)} data-role="erase" />Erase the whole flash first</label>
          <label className="ew-check"><input type="checkbox" checked={compress} onChange={(e) => setCompress(e.target.checked)} />Compress while sending</label>
          <details className="ew-details">
            <summary>Flash mode, speed and size</summary>
            <div className="ew-three">
              <label className="ew-field">Mode<select className="ew-select" value={flashMode} onChange={(e) => setFlashMode(e.target.value)}>{['keep', 'qio', 'qout', 'dio', 'dout'].map((v) => <option key={v}>{v}</option>)}</select></label>
              <label className="ew-field">Speed<select className="ew-select" value={flashFreq} onChange={(e) => setFlashFreq(e.target.value)}>{['keep', '80m', '40m', '26m', '20m'].map((v) => <option key={v}>{v}</option>)}</select></label>
              <label className="ew-field">Size<select className="ew-select" value={flashSize} onChange={(e) => setFlashSize(e.target.value)}>{FLASH_SIZES.map((v) => <option key={v}>{v}</option>)}</select></label>
            </div>
            <p className="ew-muted">“keep” leaves what the image says. Change them only for a board whose flash differs.</p>
          </details>
        </div>
        <div className="ew-section ew-actions">
          <button className="ew-btn primary ew-big" data-action="flash" onClick={flash} disabled={!canFlash}><span className="ms">bolt</span>{source === 'micropython' ? 'Install MicroPython' : 'Flash'}</button>
          <div className="ew-row">
            <button className="ew-btn small" data-action="erase" onClick={eraseAll} disabled={noDevice || !!busy}><span className="ms">delete_sweep</span>Erase flash</button>
            <button className="ew-btn small" data-action="backup" onClick={backup} disabled={noDevice || !!busy}><span className="ms">download</span>Back up flash…</button>
          </div>
        </div>
      </div>
      <div className="ew-main">
        <div className="ew-status-bar">
          <div className="ew-status-text" data-status="flash">{busy ? (progress ? progress.label : `${busy}…`) : lines.length ? 'Ready' : 'The esptool log shows here.'}</div>
          {progress && progress.value != null ? <span className="mono">{Math.round(progress.value * 100)}%</span> : null}
          <button className="ew-btn small" onClick={() => setLines([])} disabled={!lines.length}>Clear</button>
        </div>
        {busy ? <div className="ew-progress ew-flash-progress"><i style={{ width: progress && progress.value != null ? `${Math.round(progress.value * 100)}%` : '35%' }} className={progress && progress.value != null ? '' : 'indeterminate'} /></div> : null}
        <pre className="ew-log" ref={logRef} data-role="flash-log">{lines.map((l, i) => <div key={i} className={l.cls}>{l.t || ' '}</div>)}</pre>
        <div className="ew-footnote">Board not answering? Hold <b>BOOT</b>, tap <b>RESET</b>, release <b>BOOT</b>: the chip then waits in its download mode. Boards with a native USB port (S2, S3, C3, C6) may show up as a new port after that.</div>
      </div>
    </div>
  );
}

const dirOf = (p) => (p && p.includes('/') ? p.slice(0, p.lastIndexOf('/')) || '/' : '');
const baseOf = (p) => (p ? p.slice(p.lastIndexOf('/') + 1) : '');

exports.default = FlashTab;
exports.css = `
.ew-files { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; }
.ew-file { display: grid; grid-template-columns: 1fr 92px 26px; gap: 6px; align-items: center; padding: 7px 8px; border-radius: 10px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.ew-file-name { display: inline-flex; align-items: center; gap: 6px; min-width: 0; border: 0; padding: 0; background: none; cursor: pointer; text-align: left; font-weight: 600; }
.ew-file-name span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ew-file-name .ms { font-size: 16px; color: var(--vs-text-3); }
.ew-offset { width: 100%; height: 26px; }
.ew-file-meta { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: center; font-size: 10.5px; color: var(--vs-text-3); }
.ew-issues { margin: 10px 0 0; padding: 8px 10px 8px 26px; border-radius: 10px; background: rgba(255, 159, 10, 0.12); color: var(--vs-text-2); font-size: 11px; line-height: 1.45; }
.ew-details { margin-top: 10px; color: var(--vs-text-2); }
.ew-details summary { cursor: pointer; font-size: 11.5px; }
.ew-three { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
.ew-actions { border-bottom: 0; }
.ew-big { width: 100%; height: 38px; font-size: 13.5px; }
.ew-status-bar { display: flex; align-items: center; gap: 10px; padding: 8px 14px; border-bottom: 1px solid var(--vs-separator); min-height: 42px; }
.ew-status-text { flex: 1; min-width: 0; color: var(--vs-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ew-flash-progress { margin: 0 14px; border-radius: 3px; }
.ew-progress i.indeterminate { animation: ew-indet 1.2s ease-in-out infinite; }
@keyframes ew-indet { 0% { margin-left: -35%; } 100% { margin-left: 100%; } }
.ew-footnote { padding: 9px 14px; border-top: 1px solid var(--vs-separator); font-size: 11px; line-height: 1.45; color: var(--vs-text-3); }
.ew-footnote b { color: var(--vs-text-2); }
`;
