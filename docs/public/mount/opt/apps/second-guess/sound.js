// Second Guess's sounds, made in the browser with Web Audio (no files). createSound(win) →
// { unlock(), play(name), setMuted(bool), dispose() }. The audio context starts on unlock(), which
// main.js calls from a click or a key (browsers start audio only after the user did something).
// Each sound has a shortest gap, so a burst of events doesn't pile up.

const GAP = { bossHit: 0.07, graze: 0.06, aim: 0.05, telegraph: 0.2, foresight: 0.2, read: 0.4, ring: 0.3, shard: 0.1, hit: 0.2, phase: 0.5, won: 1, lost: 1, start: 0.3, click: 0.05 };

function createSound(win) {
  let ctx = null, master = null, noise = null, muted = false;
  const last = {};
  const unlock = () => {
    const AC = win.AudioContext || win.webkitAudioContext;
    if (!AC) return null;
    if (!ctx) {
      try { ctx = new AC(); } catch (_) { return null; }
      master = ctx.createGain(); master.gain.value = 0.32; master.connect(ctx.destination);
      noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
      const d = noise.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  };
  // A tone: freq (→ to over dur), type, volume, attack.
  const tone = (at, freq, dur, { type = 'sine', vol = 0.1, to = null, attack = 0.005, filter = null } = {}) => {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type; o.frequency.setValueAtTime(freq, at);
    if (to) o.frequency.exponentialRampToValueAtTime(Math.max(20, to), at + dur);
    g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(vol, at + attack); g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    let out = g;
    o.connect(g);
    if (filter) { const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.setValueAtTime(filter[0], at); f.frequency.exponentialRampToValueAtTime(filter[1], at + dur); g.connect(f); out = f; }
    out.connect(master);
    o.start(at); o.stop(at + dur + 0.02);
  };
  const hiss = (at, dur, { vol = 0.1, from = 4000, to = 300, q = 0.7 } = {}) => {
    const s = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
    s.buffer = noise; f.type = 'lowpass'; f.Q.value = q;
    f.frequency.setValueAtTime(from, at); f.frequency.exponentialRampToValueAtTime(Math.max(40, to), at + dur);
    g.gain.setValueAtTime(vol, at); g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    s.connect(f); f.connect(g); g.connect(master);
    s.start(at, Math.random() * 0.5); s.stop(at + dur + 0.02);
  };
  const play = (name) => {
    if (muted || !ctx || ctx.state !== 'running') return;
    const now = ctx.currentTime;
    if (last[name] != null && now - last[name] < (GAP[name] || 0.05)) return;
    last[name] = now;
    try {
      switch (name) {
        case 'bossHit': hiss(now, 0.05, { vol: 0.05, from: 5000, to: 1500 }); break;
        case 'graze': tone(now, 1900, 0.05, { vol: 0.04, to: 2600 }); break;
        case 'aim': tone(now, 900, 0.09, { type: 'triangle', vol: 0.05, to: 320 }); break;
        case 'telegraph': tone(now, 260, 0.28, { vol: 0.045, to: 820, attack: 0.05 }); break;
        case 'foresight': tone(now, 990, 0.6, { vol: 0.045, attack: 0.12 }); tone(now, 1485, 0.6, { vol: 0.03, attack: 0.16 }); break;
        case 'read': tone(now, 196, 0.5, { type: 'sawtooth', vol: 0.06, filter: [1200, 300] }); tone(now, 233, 0.5, { type: 'sawtooth', vol: 0.05, filter: [1200, 300] }); break;
        case 'ring': hiss(now, 0.12, { vol: 0.03, from: 1800, to: 600, q: 4 }); break;
        case 'shard': [660, 880, 1320].forEach((f, i) => tone(now + i * 0.06, f, 0.14, { vol: 0.09 })); break;
        case 'hit': hiss(now, 0.4, { vol: 0.28, from: 2400, to: 160 }); tone(now, 130, 0.42, { vol: 0.25, to: 40 }); break;
        case 'phase': [110, 165, 220].forEach((f) => tone(now, f, 1.0, { type: 'sawtooth', vol: 0.05, attack: 0.15, filter: [300, 2400] })); break;
        case 'won': [523, 659, 784, 1047].forEach((f, i) => tone(now + i * 0.12, f, 0.32, { type: 'triangle', vol: 0.12 })); break;
        case 'lost': tone(now, 392, 0.9, { type: 'sawtooth', vol: 0.1, to: 130, filter: [1600, 200] }); break;
        case 'start': tone(now, 220, 0.28, { vol: 0.07, to: 880, attack: 0.02 }); break;
        case 'click': tone(now, 1400, 0.03, { vol: 0.03 }); break;
        default:
      }
    } catch (_) { /* a closed context */ }
  };
  return {
    unlock,
    play,
    setMuted(m) { muted = !!m; },
    get muted() { return muted; },
    dispose() { try { if (ctx) ctx.close(); } catch (_) { /* already closed */ } ctx = null; },
  };
}

exports.createSound = createSound;
