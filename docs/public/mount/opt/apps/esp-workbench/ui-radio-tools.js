// ESP Workbench › Radio: the parts around the spectrum. No radio in here: ui-radio.js runs the
// samples (radio.js) and hands these what they show.
//   Recordings   the sidebar when a recording is the source: open a file, the examples, the own ones
//   AskForm      the rate, frequency and format of a file that doesn't say
//   Transport    play, pause, the place in the recording
//   ListenBar    mode, frequency, width, squelch over the level, volume, the station's name
//   AnalysePanel what was found: one card per signal, with how it's known and what was tried
//   TvPanel      the picture, the channel list
// SECURITY: names, texts and bits come off the air or out of files: they are shown as text only.
const React = platform.getService('React');
const { useState, useEffect, useRef } = React;

let load = null;
const setDeps = (loader) => { load = loader; };
const MHZ = 1e6;
const freqText = (hz) => `${(hz / MHZ).toFixed(hz % 1e3 ? 4 : 3)} MHz`;
const rateText = (r) => (r >= MHZ ? `${+(r / MHZ).toFixed(3)} MS/s` : `${+(r / 1e3).toFixed(1)} kS/s`);
const sizeText = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const timeText = (s) => (s < 1 ? `${(s * 1000).toFixed(s < 0.1 ? 1 : 0)} ms` : s < 60 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`);

// ── Recordings ──────────────────────────────────────────────────────────────────────────────
function Recordings({ rec, busy, list, ask, onOpen, onChange, onExample, onPath, onDelete }) {
  const { EXAMPLES } = load('signals');
  return (
    <>
      <div className="ew-row">
        <button className="ew-btn small" data-action="open-recording" onClick={onOpen} disabled={!!busy}><span className="ms">folder_open</span>Open…</button>
        {busy ? <span className="ew-muted" data-status="recording">{busy}</span> : null}
      </div>
      {ask}
      {rec ? (
        <div className="ew-grid ew-radio-info" data-role="recording-info">
          <span>Name</span><b>{rec.name}</b>
          <span>At</span><b>{rec.hz ? freqText(rec.hz) : 'not said'}</b>
          <span>Samples</span><b>{`${rateText(rec.fs)}, ${load('recording').FORMATS[rec.format].label}`}</b>
          <span>Length</span><b>{`${timeText(rec.seconds)}${rec.pieces ? ` in ${rec.segments.length.toLocaleString()} pieces` : ''}`}</b>
          {rec.note ? <><span>Note</span><b>{rec.note}</b></> : null}
          {rec.bare && !ask ? <><span /><span><button className="ew-link" data-action="change-recording" onClick={onChange}>Change rate or frequency</button></span></> : null}
        </div>
      ) : null}
      <div className="ew-reclist" data-role="examples">
        <i>Examples</i>
        {EXAMPLES.map((e) => (
          <button key={e.id} className={`ew-rec${rec && rec.example === e.id ? ' on' : ''}`} data-example={e.id} onClick={() => onExample(e.id)} disabled={!!busy}>
            <span className="ms">{e.tries === 'listen' ? 'radio' : e.tries === 'tv' ? 'tv' : 'manage_search'}</span>
            <span><b>{e.name}</b><em>{e.detail}</em></span>
          </button>
        ))}
        {list.length ? <i>My recordings</i> : null}
        {list.map((r) => (
          <div key={r.path} className={`ew-rec${rec && rec.path === r.path ? ' on' : ''}`} data-recording={r.path}>
            <button onClick={() => onPath(r.path)} disabled={!!busy} title={r.path}>
              <span className="ms">graphic_eq</span>
              <span><b>{r.name}</b><em>{sizeText(r.size)}</em></span>
            </button>
            <button className="ew-rec-x" aria-label={`Delete ${r.name}`} title="Delete" onClick={() => onDelete(r)}><span className="ms">delete</span></button>
          </div>
        ))}
      </div>
    </>
  );
}

// What a file of bare samples doesn't say.
function AskForm({ ask, onDone, onCancel }) {
  const { FORMATS } = load('recording'), [rate, setRate] = useState(ask.fs ? String(ask.fs / MHZ) : ''), [mhz, setMhz] = useState(ask.hz ? String(ask.hz / MHZ) : ''), [format, setFormat] = useState(ask.format || 'cu8');
  const num = (t) => Number(String(t).replace(',', '.')), ok = num(rate) >= 0.001 && num(rate) <= 4000;
  return (
    <form className="ew-ask" data-role="ask" onSubmit={(e) => { e.preventDefault(); if (ok) onDone({ fs: Math.round(num(rate) * MHZ), hz: num(mhz) > 0 ? Math.round(num(mhz) * MHZ) : 0, format }); }}>
      <b>{ask.name}</b>
      <p className="ew-muted">The file holds bare samples, so it can’t say what they are.</p>
      <label className="ew-field">Samples a second, in millions<input className="ew-input mono" autoFocus value={rate} placeholder="2.4" data-role="ask-rate" onChange={(e) => setRate(e.target.value)} /></label>
      <label className="ew-field">Center (MHz), if you know it<input className="ew-input mono" value={mhz} placeholder="433.92" data-role="ask-mhz" onChange={(e) => setMhz(e.target.value)} /></label>
      <label className="ew-field">Each sample is<select className="ew-select" value={format} data-role="ask-format" onChange={(e) => setFormat(e.target.value)}>{Object.entries(FORMATS).map(([k, f]) => <option key={k} value={k}>{f.label}</option>)}</select></label>
      <div className="ew-row"><button type="submit" className="ew-btn small primary" disabled={!ok}>Open</button><button type="button" className="ew-btn small" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function Transport({ player, playing, seconds, onToggle, onSeek }) {
  const { rec } = player, [loop, setLoop] = useState(player.loop), [drag, setDrag] = useState(null);
  useEffect(() => { setLoop(player.loop); }, [player]);
  const at = drag == null ? Math.min(seconds, rec.seconds) : drag;
  return (
    <div className="ew-transport" data-role="transport">
      <button className="ew-icon" data-action="play-pause" title={playing ? 'Pause' : 'Play'} onClick={onToggle}><span className="ms">{playing ? 'pause' : 'play_arrow'}</span></button>
      <span className="mono">{timeText(at)}</span>
      <input type="range" min={0} max={rec.seconds} step={rec.seconds / 1000} value={at} aria-label="Place in the recording" data-role="seek"
        onChange={(e) => { const v = Number(e.target.value); setDrag(v); onSeek(v); }} onPointerUp={() => setDrag(null)} onKeyUp={() => setDrag(null)} onBlur={() => setDrag(null)} />
      <span className="mono">{timeText(rec.seconds)}</span>
      <button className={`ew-icon${loop ? ' on' : ''}`} title="Again from the start when it ends" aria-pressed={loop} onClick={() => { player.loop = !loop; setLoop(!loop); }}><span className="ms">repeat</span></button>
    </div>
  );
}

// ── Listening ───────────────────────────────────────────────────────────────────────────────
const NO_SQUELCH = -110;
function ListenBar({ listen, onChange, sound, volume, onVolume, deemphasis, onDeemphasis, silent, taping, onTape, onTuneThere, onClose }) {
  const { MODES } = load('demod'), [text, setText] = useState('');
  useEffect(() => { setText((listen.hz / MHZ).toFixed(3)); }, [listen.hz]);
  const commit = () => { const f = Number(text.replace(',', '.')); if (Number.isFinite(f) && f > 0 && f < 7000) onChange({ hz: Math.round(f * 1e6) }); else setText((listen.hz / MHZ).toFixed(3)); };
  const step = listen.mode === 'wfm' ? 100e3 : listen.mode === 'nfm' ? 12.5e3 : 1e3;
  const level = sound ? sound.level : -120, pct = (v) => `${Math.max(0, Math.min(100, ((v + 110) / 105) * 100))}%`;
  const quiet = listen.squelch != null && sound && !sound.open;
  return (
    <div className="ew-listen" data-role="listen-bar">
      <div className="ew-seg small" role="radiogroup" aria-label="Mode">
        {Object.entries(MODES).map(([k, m]) => <button key={k} className={listen.mode === k ? 'on' : ''} data-mode={k} title={m.title} onClick={() => onChange({ mode: k, width: null })}>{m.label}</button>)}
      </div>
      <label className="ew-inline" title="The frequency you hear. Click the spectrum, or use the arrow keys here.">
        <input className="ew-input mono" value={text} data-role="listen-mhz" aria-label="Listening at (MHz)" onChange={(e) => setText(e.target.value)} onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') commit(); else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); onChange({ hz: Math.round((listen.hz + (e.key === 'ArrowUp' ? step : -step)) / 100) * 100 }); } }} />MHz
      </label>
      <select className="ew-select" value={listen.width || MODES[listen.mode].width} title="How wide the channel is" aria-label="Channel width" onChange={(e) => onChange({ width: Number(e.target.value) })}>
        {MODES[listen.mode].widths.map((w) => <option key={w} value={w}>{`${w / 1e3} kHz`}</option>)}
      </select>
      {listen.mode === 'wfm' ? (
        <select className="ew-select" value={deemphasis} title="How much stations raise the high tones: 75 µs in the Americas and South Korea, 50 µs elsewhere" aria-label="De-emphasis" onChange={(e) => onDeemphasis(Number(e.target.value))}>
          <option value={50e-6}>50 µs</option><option value={75e-6}>75 µs</option>
        </select>
      ) : null}
      <label className="ew-meter" title={listen.squelch == null ? 'The channel’s strength. Drag the knob: silent below it (squelch).' : `Silent below ${listen.squelch} dBFS (squelch)`}>
        <i style={{ width: pct(level) }} className={quiet ? 'quiet' : ''} data-role="level" />
        <input type="range" min={NO_SQUELCH} max={-5} value={listen.squelch == null ? NO_SQUELCH : listen.squelch} aria-label="Squelch" data-role="squelch" onChange={(e) => { const v = Number(e.target.value); onChange({ squelch: v <= NO_SQUELCH ? null : v }); }} />
      </label>
      <label className="ew-inline" title="Volume"><span className="ms">{volume ? 'volume_up' : 'volume_off'}</span><input type="range" min={0} max={1} step={0.02} value={volume} aria-label="Volume" data-role="volume" onChange={(e) => onVolume(Number(e.target.value))} /></label>
      <button className={`ew-btn small${taping != null ? ' live' : ''}`} data-action="record-sound" onClick={onTape} disabled={!!silent && taping == null} title={taping != null ? 'Stop and save the sound' : 'Record the sound as a WAV file'}><span className="ms">{taping != null ? 'stop' : 'mic'}</span>{taping != null ? timeText(taping) : 'Sound'}</button>
      <button className="ew-icon" data-action="close-listen" title="Stop listening" onClick={onClose}><span className="ms">close</span></button>
      <div className="ew-station" data-status="listen">
        {silent || (sound && sound.outside ? <>Outside of what {onTuneThere ? 'the radio hears now' : 'this recording holds'}. {onTuneThere ? <button className="ew-link" data-action="tune-there" onClick={onTuneThere}>Tune there</button> : null}</>
          : quiet ? 'Quiet: below the squelch'
            : sound && listen.mode === 'wfm' ? <>{sound.stereo ? <em title="The station sends stereo">stereo</em> : null}{sound.name ? <b>{sound.name}</b> : 'No station name so far'}{sound.text ? ` ${sound.text}` : ''}</> : null)}
      </div>
    </div>
  );
}

// ── Analyse ─────────────────────────────────────────────────────────────────────────────────
const VERDICT_CLASS = { decoded: 'ok', recognised: 'known', unknown: '' };
function SignalCard({ s, selected, onSelect, onListen, onTv }) {
  const A = load('analyse'), [open, setOpen] = useState(false), [more, setMore] = useState(false), details = more ? s.details : s.details.slice(0, 6);
  return (
    <div className={`ew-card ew-signal${selected ? ' selected' : ''}`} data-signal={s.id} data-verdict={s.verdict} onMouseEnter={() => onSelect(s.id)} onMouseLeave={() => onSelect(null)}>
      <div className="ew-signal-head">
        <span className="ew-signal-no">{s.id}</span>
        <b>{s.what}</b>
        <span className={`ew-badge ${VERDICT_CLASS[s.verdict]}`}>{A.VERDICTS[s.verdict]}</span>
      </div>
      <div className="ew-signal-where">{`${A.where(s)}, ${A.when(s)}`}{s.band ? <em>{s.band}</em> : null}</div>
      {details.length ? <ul className="mono">{details.map((d, i) => <li key={i}>{d}</li>)}</ul> : null}
      {s.details.length > 6 ? <button className="ew-link" onClick={() => setMore(!more)}>{more ? 'Fewer' : `${s.details.length - 6} more`}</button> : null}
      {s.evidence.length ? <p>{`How it’s known: ${s.evidence.join('. ')}.`}</p> : null}
      {s.tried.length ? (
        <>
          <button className="ew-link" aria-expanded={open} onClick={() => setOpen(!open)}>{`${open ? 'Hide what' : 'What'} was tried (${s.tried.length})`}</button>
          {open ? <ul className="tried">{s.tried.map(([name, why], i) => <li key={i}><b>{name}</b>{`: ${why}`}</li>)}</ul> : null}
        </>
      ) : null}
      {(s.listen && onListen) || (s.tv && onTv) ? (
        <div className="ew-row">
          {s.listen && onListen ? <button className="ew-btn small" data-action="listen-signal" onClick={() => onListen(s)}><span className="ms">headphones</span>Listen</button> : null}
          {s.tv && onTv ? <button className="ew-btn small" data-action="tv-signal" onClick={() => onTv(s)}><span className="ms">tv</span>Show the picture</button> : null}
        </div>
      ) : null}
    </div>
  );
}

function AnalysePanel({ report, busy, selected, onSelect, onStop, onAgain, onListen, onTv, onAdd, onCopy, onClose }) {
  const counts = report ? { n: report.records.length, nets: report.networks.length } : null;
  return (
    <div className="ew-tool" data-role="analyse-panel">
      <header>
        <span className="ms">manage_search</span><b>Analyse</b>
        <span className="ew-muted" data-status="analyse">{busy ? `${busy.text}… ${Math.round(busy.v * 100)}%` : report ? report.recordings.map((r, i, all) => `${i && all[i - 1].name === r.name ? '' : `${r.name}, `}${timeText(r.looked)} at ${rateText(r.fs)}`).join(' and ') : ''}</span>
        <span className="ew-spacer" />
        {busy ? <button className="ew-btn small" data-action="stop-analyse" onClick={onStop}>Stop</button> : null}
        {!busy && report && counts.n ? <button className="ew-btn small" data-action="add-records" onClick={onAdd} disabled={report.added}><span className="ms">playlist_add</span>{report.added ? 'Added' : `Add ${counts.n.toLocaleString()} to Packets`}</button> : null}
        {!busy && report && report.signals.length ? <button className="ew-btn small" data-action="copy-report" onClick={onCopy}><span className="ms">content_copy</span>Copy</button> : null}
        {!busy ? <button className="ew-btn small" data-action="analyse-again" onClick={onAgain}><span className="ms">refresh</span>Again</button> : null}
        <button className="ew-icon" title="Close" data-action="close-analyse" onClick={onClose}><span className="ms">close</span></button>
      </header>
      {busy ? <div className="ew-progress"><i style={{ width: `${Math.round(busy.v * 100)}%` }} /></div> : null}
      <div className="ew-tool-body">
        {report && !busy ? (
          report.signals.length ? <div className="ew-signals" data-role="signals">{report.signals.map((s) => <SignalCard key={s.id} s={s} selected={selected === s.id} onSelect={onSelect} onListen={onListen} onTv={onTv} />)}</div>
            : <p className="ew-tool-empty" data-role="no-signals"><b>Nothing but noise.</b> Try more gain, another frequency, or press Again while the device sends.</p>
        ) : null}
        {report && !busy ? report.notes.map((n, i) => <p key={i} className="ew-muted">{n}</p>) : null}
        {busy ? <p className="ew-tool-empty">Looking for signals, then trying what usually sends like them.</p> : null}
      </div>
    </div>
  );
}

// ── TV ──────────────────────────────────────────────────────────────────────────────────────
function TvPanel({ ctx, desk, hz, tv, onChange, running, why, channel, onChannel, onSound, onExample, onClose }) {
  const T = load('tv'), canvas = useRef(null), [state, setState] = useState(null), began = useRef(0);
  useEffect(() => { began.current = performance.now(); }, [running, hz, tv.modulation, tv.invert]);
  useEffect(() => {
    if (!running || why) return undefined;
    const { win } = ctx;
    let raf = 0, last = 0, image = null, shown = -1, stop = false;
    const draw = (t) => {
      if (stop) return;
      raf = win.requestAnimationFrame(draw);
      const c = canvas.current, s = desk.screen;
      if (!c || !s || t - last < 38 || s.fields === shown) return;
      last = t; shown = s.fields;
      if (c.width !== s.width || c.height !== s.height) { c.width = s.width; c.height = s.height; image = null; }
      const g = c.getContext('2d');
      if (!image) { image = g.createImageData(s.width, s.height); image.data.fill(255); }
      const { data } = image, { gray } = s;
      for (let i = 0, k = 0; i < gray.length; i++, k += 4) { data[k] = gray[i]; data[k + 1] = gray[i]; data[k + 2] = gray[i]; }
      g.putImageData(image, 0, 0);
    };
    raf = win.requestAnimationFrame(draw);
    const t = setInterval(() => { const s = desk.screen; setState(s ? { locked: s.locked, standard: s.standard, quality: s.quality, fields: s.fields, lineHz: s.lineHz } : null); }, 400);
    return () => { stop = true; win.cancelAnimationFrame(raf); clearInterval(t); };
  }, [running, why, desk]);
  const save = async () => {
    const c = canvas.current;
    if (!c || !desk.screen) return;
    // Points in these pictures aren't square: saved as a 4:3 picture.
    const o = c.ownerDocument.createElement('canvas');
    o.height = c.height; o.width = Math.round((c.height * 4) / 3);
    o.getContext('2d').drawImage(c, 0, 0, o.width, o.height);
    const target = await ctx.platform.host.showFileDialog({ mode: 'save', title: 'Save the Picture', start: ctx.HOME, name: `${load('recording').fileName(channel ? channel.f * MHZ : hz)}.png`, extensions: ['png'], anchor: ctx.anchor() });
    if (!target) return;
    o.toBlob(async (b) => { try { ctx.fs.writeFileSync(target, Buffer.from(await b.arrayBuffer())); ctx.announce(target); ctx.toast(`Saved ${target}`); } catch (e) { ctx.toast(`Couldn't save: ${ctx.errMsg(e)}`, 'error'); } }, 'image/png');
  };
  const waiting = performance.now() - began.current;
  const status = why ? '' : !running ? 'Stopped' : state && state.locked ? `Locked: ${T.STANDARDS[state.standard].label}` : waiting < 5000 ? 'Looking for a picture…' : 'No picture: no TV lines in this signal';
  return (
    <div className="ew-tool ew-tv" data-role="tv-panel">
      <header>
        <span className="ms">tv</span><b>TV</b>
        <span className="ew-muted" data-status="tv">{status}</span>
        <span className="ew-spacer" />
        <button className="ew-icon" title="Close" data-action="close-tv" onClick={onClose}><span className="ms">close</span></button>
      </header>
      {why ? <div className="ew-tool-body"><p className="ew-tool-empty" data-role="tv-why">{why}</p>{onExample ? <button className="ew-btn small" onClick={onExample}><span className="ms">tv</span>Show the example</button> : null}</div> : (
        <div className="ew-tv-body">
          <div className="ew-tv-frame"><canvas ref={canvas} data-role="tv" data-locked={state && state.locked ? 'yes' : 'no'} /></div>
          <div className="ew-tv-side">
            {onChannel ? (
              <label className="ew-field">Channel
                <select className="ew-select" value={channel ? channel.id : ''} data-role="tv-channel" onChange={(e) => onChannel(e.target.value)}>
                  <option value="">Where the radio is tuned</option>
                  {Object.entries(T.CHANNELS).map(([k, c]) => <optgroup key={k} label={`${k}: ${c.where}`}>{c.list.map(([n, f]) => <option key={n} value={`${k}|${n}`}>{`${n} (${f} MHz)`}</option>)}</optgroup>)}
                </select>
              </label>
            ) : null}
            <label className="ew-field">Sent as
              <select className="ew-select" value={tv.modulation} data-role="tv-modulation" onChange={(e) => onChange({ modulation: e.target.value })}>
                <option value="am">AM: broadcast, consoles, VCRs</option><option value="fm">FM: wireless cameras</option>
              </select>
            </label>
            <label className="ew-check"><input type="checkbox" checked={!!tv.invert} onChange={(e) => onChange({ invert: e.target.checked })} />Black and white the other way round</label>
            <div className="ew-row">
              <button className="ew-btn small" data-action="save-picture" onClick={save} disabled={!state}><span className="ms">photo_camera</span>Save picture</button>
              {onSound ? <button className="ew-btn small" onClick={onSound} title="The sound is sent beside the picture, too far away to receive both at once"><span className="ms">headphones</span>Its sound instead</button> : null}
            </div>
            <p className="ew-muted">Analogue TV only, in black and white: at about 2 MS/s the colour and the finest detail are out of reach. Digital TV (DVB-T, DVB-T2) needs three times the width of such a dongle; Analyse recognises it.</p>
          </div>
        </div>
      )}
    </div>
  );
}

exports.setDeps = setDeps;
exports.Recordings = Recordings;
exports.AskForm = AskForm;
exports.Transport = Transport;
exports.ListenBar = ListenBar;
exports.AnalysePanel = AnalysePanel;
exports.TvPanel = TvPanel;
exports.sizeText = sizeText;
exports.timeText = timeText;
exports.css = `
.ew-radio-tools { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.ew-reclist { display: flex; flex-direction: column; gap: 3px; margin-top: 12px; }
.ew-reclist > i { margin: 6px 0 2px; font-style: normal; font-size: 10.5px; font-weight: 650; color: var(--vs-text-3); }
.ew-rec { display: flex; align-items: center; width: 100%; padding: 0; border: 0; border-radius: 10px; background: transparent; color: inherit; text-align: left; min-width: 0; }
button.ew-rec, .ew-rec > button:first-child { gap: 9px; padding: 6px 8px; cursor: pointer; }
.ew-rec > button:first-child { display: flex; align-items: center; flex: 1; min-width: 0; border: 0; background: transparent; color: inherit; text-align: left; font: inherit; }
.ew-rec:hover { background: var(--vs-fill); } .ew-rec.on { background: var(--vs-fill-2); }
.ew-rec .ms { font-size: 18px; color: var(--vs-text-3); flex-shrink: 0; } .ew-rec.on .ms { color: var(--accent); }
.ew-rec span:not(.ms) { display: flex; flex-direction: column; min-width: 0; line-height: 1.3; }
.ew-rec b { font-weight: 600; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ew-rec em { font-style: normal; font-size: 10.5px; color: var(--vs-text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ew-rec .ew-rec-x { display: inline-flex; width: 26px; height: 26px; margin-right: 4px; align-items: center; justify-content: center; border: 0; border-radius: 7px; background: transparent; cursor: pointer; opacity: 0; }
.ew-rec .ew-rec-x .ms { font-size: 16px; color: var(--vs-text-2); }
.ew-rec:hover .ew-rec-x, .ew-rec-x:focus-visible { opacity: 1; } .ew-rec-x:hover { background: var(--vs-fill-3); }
.ew-rec:focus-visible, .ew-rec > button:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--vs-selected-rim); }
.ew-ask { margin-top: 10px; padding: 10px 12px 12px; border-radius: 12px; background: var(--vs-fill); box-shadow: inset 0 0 0 1px var(--vs-stroke); }
.ew-ask > b { overflow-wrap: anywhere; }
.ew-transport { display: flex; align-items: center; gap: 8px; padding: 5px 14px; border-bottom: 1px solid var(--vs-separator); font-size: 11px; color: var(--vs-text-2); }
.ew-transport input { flex: 1; min-width: 60px; accent-color: var(--accent); }
.ew-icon.on { color: var(--accent); }
.ew-listen { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; padding: 6px 14px; border-bottom: 1px solid var(--vs-separator); background: var(--vs-fill); }
.ew-listen .ew-input { width: 74px; height: 26px; padding: 0 8px; } .ew-listen .ew-select { height: 26px; font-size: 11.5px; max-width: 150px; }
.ew-listen .ew-inline { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--vs-text-2); }
.ew-listen .ew-inline .ms { font-size: 17px; } .ew-listen .ew-inline input[type=range] { width: 74px; accent-color: var(--accent); }
.ew-listen .ew-seg button { padding: 0 8px; }
.ew-meter { position: relative; display: block; width: 104px; height: 18px; border-radius: 9px; background: var(--vs-recessed); box-shadow: inset 0 0 0 1px var(--vs-stroke); overflow: hidden; }
.ew-meter i { position: absolute; left: 0; top: 0; bottom: 0; background: var(--ok); opacity: 0.55; transition: width 0.15s linear; } .ew-meter i.quiet { background: var(--vs-text-3); }
.ew-meter input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; background: transparent; -webkit-appearance: none; appearance: none; cursor: ew-resize; }
.ew-meter input::-webkit-slider-runnable-track { height: 18px; background: transparent; }
.ew-meter input::-webkit-slider-thumb { -webkit-appearance: none; width: 4px; height: 14px; margin-top: 2px; border-radius: 2px; background: var(--vs-text); }
.ew-meter input:focus-visible { outline: none; } .ew-meter:focus-within { box-shadow: inset 0 0 0 1px var(--accent); }
.ew-listen > .ew-btn { margin-left: auto; }
.ew-station { flex: 1 0 100%; min-width: 0; font-size: 11.5px; line-height: 1.4; color: var(--vs-text-2); overflow-wrap: anywhere; } .ew-station:empty { display: none; }
.ew-station b { margin-right: 4px; color: var(--vs-text); } .ew-station em { margin-right: 8px; padding: 1px 6px; border-radius: 7px; font-style: normal; font-size: 10px; background: var(--vs-fill-2); }
.ew-link { border: 0; padding: 0; background: transparent; color: var(--accent); font: inherit; cursor: pointer; } .ew-link:hover { text-decoration: underline; }
.ew-tool { display: flex; flex-direction: column; flex: 0 0 46%; min-height: 0; border-top: 1px solid var(--vs-separator); }
.ew-tool > header { display: flex; align-items: center; gap: 8px; padding: 6px 8px 6px 14px; flex-shrink: 0; min-width: 0; }
.ew-tool > header > .ms { font-size: 18px; color: var(--accent); } .ew-tool > header .ew-muted { margin: 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ew-tool > header .ew-btn { flex-shrink: 0; }
.ew-tool > .ew-progress { height: 3px; margin: 0 14px; flex-shrink: 0; }
.ew-tool-body { flex: 1; min-height: 0; overflow: auto; padding: 4px 14px 14px; }
.ew-tool-empty { margin: 14px 0; color: var(--vs-text-2); line-height: 1.5; max-width: 640px; } .ew-tool-empty b { color: var(--vs-text); }
.ew-signals { display: grid; grid-template-columns: repeat(auto-fill, minmax(290px, 1fr)); gap: 8px; align-items: start; }
.ew-signals .ew-card + .ew-card { margin-top: 0; }
.ew-signal { min-width: 0; line-height: 1.45; }
.ew-signal-head { display: flex; align-items: flex-start; gap: 8px; } .ew-signal-head b { flex: 1; min-width: 0; font-size: 12.5px; overflow-wrap: anywhere; }
.ew-signal-no { flex-shrink: 0; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px; background: var(--accent); color: #fff; font-size: 10.5px; font-weight: 700; line-height: 18px; text-align: center; }
.ew-signal .ew-badge { color: var(--vs-text); } .ew-signal .ew-badge.ok { background: rgba(48, 209, 88, 0.4); } .ew-signal .ew-badge.known { background: rgba(10, 132, 255, 0.4); }
.ew-signal-where { margin-top: 3px; font-size: 11px; color: var(--vs-text-2); } .ew-signal-where em { margin-left: 6px; font-style: normal; color: var(--vs-text-3); }
.ew-signal ul { margin: 6px 0 0; padding: 0; list-style: none; font-size: 11px; color: var(--vs-text); } .ew-signal li { overflow-wrap: anywhere; } .ew-signal ul.tried { color: var(--vs-text-2); } .ew-signal ul.tried b { font-weight: 600; }
.ew-signal p { margin: 6px 0 0; font-size: 11px; color: var(--vs-text-2); } .ew-signal .ew-link { margin-top: 4px; font-size: 11px; }
.ew-tv-body { flex: 1; min-height: 0; display: flex; gap: 14px; padding: 2px 14px 12px; }
.ew-tv-frame { flex: 1; min-width: 0; display: flex; align-items: center; justify-content: center; border-radius: 10px; background: #000; overflow: hidden; }
.ew-tv-frame canvas { display: block; height: 100%; max-width: 100%; aspect-ratio: 4 / 3; object-fit: fill; }
.ew-tv-side { width: 250px; flex-shrink: 0; overflow-y: auto; } .ew-tv-side .ew-select { width: 100%; }
@container (max-width: 900px) { .ew-radio-tools .ew-btn .lbl { display: none; } .ew-radio-tools .ew-btn { padding: 0 9px; } }
@container (max-width: 700px) { .ew-tv-side { width: 180px; } }
`;
