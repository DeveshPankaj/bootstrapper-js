// ESP Workbench: RDS, the data FM stations send beside their sound (name, text, clock, programme
// type): 1187.5 bit/s on a 57 kHz subcarrier, as in IEC 62106 / EN 50067.
//   - Rds(rate).push(sub, marks): `sub` is the FM multiplex moved down by 57 kHz (three times the
//     pilot, demod.js), `marks` the places of its 8 samples per bit (every second pilot cycle: the
//     data clock is the pilot divided by 16). Then .pi, .name, .text, .type, .time, .groups.
//   - encode(...): the transmitter side, for the examples and the tests.
// Tests: testing/unit/esp-radio.test.ts.
// SECURITY: the text comes off the air: control characters are dropped, and it's only ever text.

let load = null;
const setDeps = (loader) => { load = loader; };

const POLY = 0x5b9; // x^10 + x^8 + x^7 + x^5 + x^4 + x^3 + 1
const OFFSETS = { A: 0x0fc, B: 0x198, C: 0x168, C2: 0x350, D: 0x1b4 };
const ORDER = ['A', 'B', 'C', 'D'];
const TYPES = ['', 'News', 'Current affairs', 'Information', 'Sport', 'Education', 'Drama', 'Culture', 'Science', 'Varied', 'Pop music', 'Rock music', 'Easy listening', 'Light classical', 'Serious classical', 'Other music', 'Weather', 'Finance', 'Children’s programmes', 'Social affairs', 'Religion', 'Phone-in', 'Travel', 'Leisure', 'Jazz', 'Country music', 'National music', 'Oldies', 'Folk music', 'Documentary', 'Alarm test', 'Alarm'];

// The 10 check bits of a 16-bit word: the remainder of word · x^10 by the generator.
function check(word) {
  let r = word << 10;
  for (let b = 25; b >= 10; b--) if (r & (1 << b)) r ^= POLY << (b - 10);
  return r & 0x3ff;
}
// A 26-bit block's remainder is its offset word when it arrived whole.
const offsetOf = (w) => check(w >>> 10) ^ (w & 0x3ff);
// One wrong symbol on the air is two wrong bits side by side here (the bits are sent as changes).
// The check bits find such an error, and which one it is: remainder → the bits to flip.
const REPAIR = new Map();
for (let i = 0; i < 26; i++) for (const e of [1, 3]) { const p = (e << i) & 0x3ffffff; REPAIR.set(offsetOf(p), p); }
function repair(w, offset) {
  const s = offsetOf(w) ^ offset, p = s ? REPAIR.get(s) : 0;
  return p === undefined ? null : (w ^ p) >>> 10;
}
const blockAt = (w) => { const o = offsetOf(w); return o === OFFSETS.A ? 0 : o === OFFSETS.B ? 1 : o === OFFSETS.C || o === OFFSETS.C2 ? 2 : o === OFFSETS.D ? 3 : -1; };

const charOf = (v) => (v >= 0x20 && v < 0x7f ? String.fromCharCode(v) : ' ');

// Bits in, groups of four blocks out.
class Groups {
  constructor(onGroup) { this.onGroup = onGroup; this.reset(); }
  reset() { this.reg = 0; this.n = 0; this.synced = false; this.seen = []; this.block = 0; this.left = 26; this.words = [null, null, null, null]; this.bad = 0; }
  push(bit) {
    this.reg = ((this.reg << 1) | bit) & 0x3ffffff;
    this.n++;
    if (!this.synced) {
      const b = blockAt(this.reg);
      if (b < 0) return;
      // In step once two whole blocks stand where the order says.
      const ok = this.seen.some((s) => { const d = this.n - s.n; return d % 26 === 0 && d <= 26 * 6 && (s.b + d / 26) % 4 === b; });
      this.seen = this.seen.filter((s) => this.n - s.n < 26 * 6).concat({ n: this.n, b });
      if (!ok) return;
      this.synced = true; this.bad = 0; this.words = [null, null, null, null];
      this.words[b] = this.reg >>> 10; this.block = (b + 1) % 4; this.left = 26;
      return;
    }
    if (--this.left) return;
    this.left = 26;
    const good = blockAt(this.reg) === this.block, b = this.words[1];
    this.words[this.block] = good ? this.reg >>> 10 : repair(this.reg, this.block === 2 && b != null && b & 0x800 ? OFFSETS.C2 : OFFSETS[ORDER[this.block]]);
    this.bad = good ? Math.max(0, this.bad - 1) : this.bad + 1;
    if (this.block === 3) { this.onGroup(this.words); this.words = [null, null, null, null]; }
    this.block = (this.block + 1) % 4;
    if (this.bad > 12) this.reset();
  }
}

// The matched filter for one bit: a cycle whose sign is the bit.
const SHAPE = Float32Array.from({ length: 8 }, (_, k) => Math.sin((2 * Math.PI * (k + 0.5)) / 8));

class Rds {
  constructor(rate) {
    this.rate = rate;
    this.taps = load('demod').lowpassTaps(rate, 2.2e3, 4.4e3, 48);
    this.hist = new Float32Array((this.taps.length - 1) * 2);
    this.zr = new Float32Array(8); this.zi = new Float32Array(8); this.count = 0;
    this.energy = new Float64Array(8); this.sqr = 0; this.sqi = 0;
    this.phase = 0; this.since = 0; this.last = 0;
    this.frames = new Groups((w) => this.group(w));
    this.reset();
  }
  // Another station: what the last one said no longer counts.
  reset() {
    this.pi = null; this.type = ''; this.traffic = false; this.time = null; this.groups = 0;
    this.nameChars = ['', '', '', '']; this.round = 0; this.same = [0, 0, 0, 0]; this.name = '';
    this.textChars = new Array(64).fill(null); this.textFlag = -1; this.text = '';
    this.frames.reset();
  }
  get synced() { return this.frames.synced; }

  push(sub, marks) {
    const { taps: h } = this, T = h.length, H = this.hist.length, b = new Float32Array(H + sub.length);
    b.set(this.hist); b.set(sub, H);
    for (const m of marks) {
      let re = 0, im = 0;
      for (let i = 0, j = 2 * m; i < T; i++, j += 2) { re += h[i] * b[j]; im += h[i] * b[j + 1]; }
      this.sample(re, im);
    }
    this.hist = b.slice(b.length - H);
  }

  sample(re, im) {
    const k = this.count++ & 7;
    this.zr[k] = re; this.zi[k] = im;
    // The bit that ends here, if bits end at this one of the eight places.
    let a = 0, c = 0;
    for (let i = 0; i < 8; i++) { const j = (k + 1 + i) & 7; a += SHAPE[i] * this.zr[j]; c += SHAPE[i] * this.zi[j]; }
    this.energy[k] += 0.02 * (a * a + c * c - this.energy[k]);
    this.since++;
    if (k !== this.phase) {
      // Another place holds clearly more: that's where bits end. Not every station keeps its data
      // clock on the pilot, so this moves now and then, by one place.
      if (this.count < 200 || this.energy[k] < this.energy[this.phase] * 1.25) return;
      if (Math.abs(((k - this.phase + 12) & 7) - 4) > 1) { this.sqr = 0; this.sqi = 0; }
      this.phase = k;
      if (this.since < 4) return; // later by one: this bit is taken already
    }
    this.since = 0;
    // Two-phase keying: squaring takes the bits away and leaves twice the carrier's angle.
    this.sqr += 0.03 * (a * a - c * c - this.sqr); this.sqi += 0.03 * (2 * a * c - this.sqi);
    const ang = Math.atan2(this.sqi, this.sqr) / 2, v = a * Math.cos(ang) + c * Math.sin(ang), s = v > 0 ? 1 : 0;
    this.frames.push(s ^ this.last);
    this.last = s;
  }

  group([a, b, c, d]) {
    if (a != null) { if (this.pi != null && a !== this.pi && a === this.nextPi) { this.reset(); } this.nextPi = a; if (this.pi == null) this.pi = a; }
    if (b == null) return;
    this.groups++;
    const kind = b >> 12, vb = (b >> 11) & 1;
    this.type = TYPES[(b >> 5) & 31]; this.traffic = !!((b >> 10) & 1);
    if (kind === 0 && d != null) {
      // Four parts of two letters. Many stations change the name as they go, so the parts count
      // together only from one round (0 1 2 3), or once every part came twice the same.
      const k = b & 3, v = charOf(d >> 8) + charOf(d & 0xff);
      this.same[k] = this.nameChars[k] === v ? this.same[k] + 1 : 0;
      this.nameChars[k] = v;
      this.round = k === 0 ? 1 : this.round === k ? k + 1 : 0;
      if (this.round === 4 || this.same.every((n) => n)) this.name = this.nameChars.join('').trim();
    } else if (kind === 2) {
      const flag = (b >> 4) & 1, seg = b & 15;
      if (flag !== this.textFlag) { this.textFlag = flag; this.textChars.fill(null); }
      const put = (o, v) => { if (v == null) return; this.textChars[o] = v >> 8; this.textChars[o + 1] = v & 0xff; };
      if (vb) put(seg * 2, d); else { put(seg * 4, c); put(seg * 4 + 2, d); }
      // Whole up to its end mark (a carriage return), or all 64 characters.
      const end = this.textChars.indexOf(0x0d), upTo = end >= 0 ? end : 64;
      if (this.textChars.slice(0, upTo).every((x) => x != null)) this.text = this.textChars.slice(0, upTo).map(charOf).join('').trim();
    } else if (kind === 4 && !vb && c != null && d != null) {
      const day = ((b & 3) << 15) | (c >> 1), hour = ((c & 1) << 4) | (d >> 12), minute = (d >> 6) & 63;
      const off = (d & 31) * 30 * (d & 32 ? -1 : 1);
      if (hour < 24 && minute < 60 && day > 40000) this.time = { utc: (day - 40587) * 86400e3 + (hour * 60 + minute) * 60e3, offset: off }; // 40587: 1 January 1970
    }
  }
  get piText() { return this.pi == null ? '' : this.pi.toString(16).toUpperCase().padStart(4, '0'); }
}

// ── Transmitter ─────────────────────────────────────────────────────────────────────────────
// The bits of `groups` ([a, b, c, d] words; group B versions aren't needed here).
function groupBits(groups) {
  const bits = [];
  for (const g of groups) g.forEach((w, i) => { const v = ((w << 10) | (check(w) ^ OFFSETS[ORDER[i]])) >>> 0; for (let b = 25; b >= 0; b--) bits.push((v >>> b) & 1); });
  return bits;
}
// A station's repeating programme: name (8 characters) and text.
function stationBits({ pi = 0xc0de, name = 'WORKBNCH', text = '', type = 10 } = {}) {
  const ps = name.padEnd(8).slice(0, 8), rt = text ? `${text.slice(0, 63)}\r` : '', groups = [];
  const two = (s, i) => ((s.charCodeAt(i) || 32) << 8) | (s.charCodeAt(i + 1) || 32);
  const nameGroup = (k) => [pi, (type << 5) | 8 | k, 0xe0e0, two(ps, 2 * k)];
  const segs = Math.ceil(rt.length / 4);
  for (let k = 0; k < Math.max(4, segs); k++) { groups.push(nameGroup(k & 3)); if (segs) groups.push([pi, (2 << 12) | (type << 5) | (k % segs), two(rt, 4 * (k % segs)), two(rt, 4 * (k % segs) + 2)]); }
  while (groups.length % 4) groups.push(nameGroup(groups.length & 3));
  return groupBits(groups);
}
// Differentially coded, as sent.
function lineBits(bits) { let s = 0; return bits.map((b) => (s ^= b)); }

exports.setDeps = setDeps;
exports.check = check;
exports.blockAt = blockAt;
exports.OFFSETS = OFFSETS;
exports.Groups = Groups;
exports.Rds = Rds;
exports.TYPES = TYPES;
exports.groupBits = groupBits;
exports.stationBits = stationBits;
exports.lineBits = lineBits;
