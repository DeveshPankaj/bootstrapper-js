// Second Guess's drawing: the arena, the Oracle, bullets, shards, the player, sparks and the HUD, in
// neon on a dark field. Glowing things are drawn on a layer of their own (fx), which is then laid
// over the background twice: as it is, and blurred at a quarter of the size (bloom).
// createRenderer(canvas, G) → { draw(view), burst(events) }. view: { game, guess (brain.path() or
// null), trusted, showGuess, pilot (what the pilot senses and does, or null), hud, dim, now,
// reducedMotion }. Plain canvas 2D, nothing from the vfs.

const TAU = Math.PI * 2;
const COLORS = {
  bg: '#04050c', glow: [24, 28, 72], grid: 'rgba(120, 150, 255, 0.055)', grid2: 'rgba(120, 150, 255, 0.1)', rim: [90, 190, 255],
  player: [94, 242, 255], shot: [170, 250, 255], shard: [77, 255, 154],
  boss: [255, 79, 216], bossTrim: [255, 179, 71], ring: [255, 160, 64], spiral: [176, 124, 255], read: [255, 59, 122], foresight: [255, 120, 230],
  net: [255, 90, 209], line: [255, 193, 77], text: 'rgba(235, 240, 255, 0.92)', text2: 'rgba(200, 210, 240, 0.6)', danger: [255, 77, 106],
};
const rgba = (c, a) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, "Segoe UI", Helvetica, Arial, sans-serif';
const MONO = 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace';
const MAX_SPARKS = 700;

function createRenderer(canvas, G) {
  const doc = canvas.ownerDocument, win = doc.defaultView;
  const fx = doc.createElement('canvas'), bloom = doc.createElement('canvas');
  const fxg = fx.getContext('2d'), bg = bloom.getContext('2d');
  const blurOK = typeof bg.filter === 'string';
  const sparks = [], rings = [], popups = [];
  let shake = 0, flash = null, lastNow = 0, phasePulse = 0;
  // A slow starfield in three depths, in arena units.
  const stars = [];
  for (let i = 0; i < 140; i++) stars.push({ x: Math.random() * G.ARENA.W, y: Math.random() * G.ARENA.H, z: 0.25 + Math.random() * 0.75, tw: Math.random() * TAU });

  const spark = (x, y, color, n, speed, life, size = 2) => {
    for (let i = 0; i < n && sparks.length < MAX_SPARKS; i++) {
      const a = Math.random() * TAU, v = speed * (0.3 + Math.random() * 0.7);
      sparks.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: life * (0.6 + Math.random() * 0.4), max: life, color, size: size * (0.6 + Math.random() * 0.6) });
    }
  };
  const ring = (x, y, color, from, to, life, width = 2) => rings.push({ x, y, color, from, to, life, max: life, width });
  const popup = (x, y, text, color, life = 1.1) => popups.push({ x, y, text, color, life, max: life });

  // Sparks, rings and shakes for what happened (game.events).
  const burst = (events, reducedMotion) => {
    for (const e of events) {
      switch (e.type) {
        case 'bossHit': spark(e.x, e.y, Math.random() < 0.5 ? COLORS.shot : COLORS.boss, 2, 160, 0.35, 1.6); break;
        case 'graze': spark(e.x, e.y, [255, 255, 255], 3, 120, 0.3, 1.4); break;
        case 'shard': spark(e.x, e.y, COLORS.shard, 26, 260, 0.7, 2.2); ring(e.x, e.y, COLORS.shard, 10, 70, 0.5, 2.5); popup(e.x, e.y - 18, '+50 · triple shot', COLORS.shard); break;
        case 'shardGone': ring(e.x, e.y, COLORS.shard, 18, 4, 0.35, 1.5); break;
        case 'hit':
          spark(e.x, e.y, COLORS.player, 40, 320, 0.9, 2.6); spark(e.x, e.y, COLORS.danger, 24, 220, 0.7, 2.2);
          ring(e.x, e.y, COLORS.danger, 8, 130, 0.55, 3);
          if (!reducedMotion) { shake = Math.max(shake, 10); flash = { color: COLORS.danger, a: 0.28, life: 0.3, max: 0.3 }; }
          if (e.kind === 'foresight' || e.kind === 'read') popup(e.x, e.y - 24, e.source === 'net' ? e.text || 'it read you' : 'hit', e.source === 'net' ? COLORS.net : COLORS.danger);
          break;
        case 'clear': for (const b of e.bullets) spark(b.x, b.y, COLORS.ring, 3, 90, 0.35, 1.4); break;
        case 'phase': ring(G.ARENA.W / 2, 140, COLORS.boss, 20, 700, 1.1, 4); phasePulse = 1; if (!reducedMotion) { shake = Math.max(shake, 7); flash = { color: [255, 255, 255], a: 0.18, life: 0.4, max: 0.4 }; } break;
        case 'foresight': ring(e.x, e.y, e.source === 'net' ? COLORS.net : COLORS.line, 46, 10, 0.4, 1.5); break;
        case 'foresightEnd': if (e.close) { ring(e.x, e.y, e.source === 'net' ? COLORS.net : COLORS.line, 8, 60, 0.45, 2.5); } break;
        case 'won': spark(e.x, e.y, COLORS.boss, 120, 520, 1.6, 3); spark(e.x, e.y, COLORS.bossTrim, 80, 380, 1.4, 2.6); spark(e.x, e.y, [255, 255, 255], 40, 600, 1.2, 2); ring(e.x, e.y, COLORS.boss, 20, 520, 1.2, 5); if (!reducedMotion) { shake = 16; flash = { color: [255, 255, 255], a: 0.45, life: 0.7, max: 0.7 }; } break;
        case 'lost': spark(e.x || 0, e.y || 0, COLORS.player, 60, 380, 1.4, 2.6); break;
        case 'trusted': popup(e.x, e.y, e.text || 'it reads you now', COLORS.net, 1.8); ring(e.x, e.y - 92, COLORS.net, 30, 140, 0.8, 2.5); break;
        case 'untrusted': popup(e.x, e.y, e.text || 'you shook it off', COLORS.line, 1.8); break;
        default:
      }
    }
  };

  // The arena, as large as fits between the HUD's bands (top: health, shields, score; bottom: how it
  // aims), centred.
  const HUD_TOP = 46, HUD_BOTTOM = 30;
  const fit = (W, H) => {
    const A = G.ARENA, pad = Math.max(10, Math.min(W, H) * 0.02);
    const s = Math.max(0.05, Math.min((W - pad * 2) / A.W, (H - HUD_TOP - HUD_BOTTOM) / A.H));
    return { s, ox: (W - A.W * s) / 2, oy: HUD_TOP + (H - HUD_TOP - HUD_BOTTOM - A.H * s) / 2 };
  };

  // ── Pieces, in arena units (the context is already scaled) ──
  const drawShip = (g, p, now, alpha, ghost) => {
    const tilt = Math.max(-0.35, Math.min(0.35, p.vx / 900));
    g.save(); g.translate(p.x, p.y); g.rotate(tilt); g.globalAlpha = alpha;
    const c = COLORS.player, S = G.PLAYER.ship;
    if (!ghost) {
      // Engine.
      const fl = 6 + Math.sin(now * 60) * 2 + (p.vy < -50 ? 5 : 0);
      g.fillStyle = rgba([120, 200, 255], 0.75);
      g.beginPath(); g.moveTo(-4, S * 0.55); g.lineTo(0, S * 0.55 + fl); g.lineTo(4, S * 0.55); g.closePath(); g.fill();
    }
    g.beginPath(); g.moveTo(0, -S); g.lineTo(S * 0.78, S * 0.62); g.lineTo(0, S * 0.3); g.lineTo(-S * 0.78, S * 0.62); g.closePath();
    if (ghost) { g.setLineDash([3, 3]); g.strokeStyle = rgba(COLORS.net, 0.7); g.lineWidth = 1.2; g.stroke(); g.setLineDash([]); g.restore(); return; }
    g.fillStyle = rgba(c, 0.16); g.fill();
    g.strokeStyle = rgba(c, 1); g.lineWidth = 2; g.lineJoin = 'round'; g.stroke();
    if (p.overdrive > 0) { g.strokeStyle = rgba(COLORS.shard, 0.55 + 0.25 * Math.sin(now * 12)); g.lineWidth = 1.5; g.beginPath(); g.arc(0, 0, S + 7, 0, TAU); g.stroke(); }
    if (p.focus) { g.fillStyle = '#ffffff'; g.beginPath(); g.arc(0, 0, G.PLAYER.r, 0, TAU); g.fill(); g.strokeStyle = rgba(c, 0.5); g.lineWidth = 1; g.beginPath(); g.arc(0, 0, G.PLAYER.r + 5, 0, TAU); g.stroke(); }
    g.restore();
  };

  const drawBoss = (game, g, now, trusted) => {
    const b = game.boss, frac = b.hp / b.maxHp, c = COLORS.boss, t = COLORS.bossTrim;
    const flashOn = b.hitFlash > 0, eyeC = trusted ? COLORS.net : COLORS.line;
    g.save(); g.translate(b.x, b.y);
    // Health ring.
    g.lineCap = 'round';
    g.strokeStyle = 'rgba(255,255,255,0.08)'; g.lineWidth = 4; g.beginPath(); g.arc(0, 0, 62, 0, TAU); g.stroke();
    g.strokeStyle = rgba(frac > 1 / 3 ? c : COLORS.danger, 0.95); g.lineWidth = 4;
    g.beginPath(); g.arc(0, 0, 62, -Math.PI / 2, -Math.PI / 2 + TAU * frac); g.stroke();
    // Two shells turning opposite ways, faster as it weakens.
    const spin = now * (0.6 + b.phase * 0.35);
    for (const [r, n, dir, col, w] of [[48, 6, 1, c, 2.4], [33, 3, -1.6, t, 2], [20, 4, 2.2, c, 1.6]]) {
      g.beginPath();
      for (let i = 0; i <= n; i++) { const a = spin * dir + (i / n) * TAU; i ? g.lineTo(Math.cos(a) * r, Math.sin(a) * r) : g.moveTo(Math.cos(a) * r, Math.sin(a) * r); }
      g.strokeStyle = flashOn ? '#ffffff' : rgba(col, 0.95); g.lineWidth = w; g.lineJoin = 'round'; g.stroke();
    }
    // Spokes.
    g.strokeStyle = rgba(c, 0.35); g.lineWidth = 1;
    for (let i = 0; i < 6; i++) { const a = -spin * 0.5 + (i / 6) * TAU; g.beginPath(); g.moveTo(Math.cos(a) * 22, Math.sin(a) * 22); g.lineTo(Math.cos(a) * 46, Math.sin(a) * 46); g.stroke(); }
    // The eye looks at where it last aimed, or at the player.
    const look = (b.foresight && !b.foresight.done) ? b.foresight : b.aimAt && game.t - b.aimAt.t < 0.6 ? b.aimAt : game.player;
    const ang = Math.atan2(look.y - b.y, look.x - b.x), charge = b.charging ? 1 : 0;
    g.fillStyle = 'rgba(8,6,20,0.9)'; g.beginPath(); g.arc(0, 0, 12, 0, TAU); g.fill();
    g.strokeStyle = rgba(eyeC, 0.9); g.lineWidth = 1.6; g.beginPath(); g.arc(0, 0, 12, 0, TAU); g.stroke();
    g.fillStyle = rgba(eyeC, 1); g.beginPath(); g.arc(Math.cos(ang) * 5, Math.sin(ang) * 5, 4.5 + charge * 2 + Math.sin(now * 8) * 0.5, 0, TAU); g.fill();
    g.fillStyle = '#ffffff'; g.beginPath(); g.arc(Math.cos(ang) * 5.5, Math.sin(ang) * 5.5, 1.6, 0, TAU); g.fill();
    if (b.charging) { g.strokeStyle = rgba(COLORS.read, 0.7); g.lineWidth = 2; g.beginPath(); g.arc(0, 0, 16 + (Math.sin(now * 30) + 1) * 3, 0, TAU); g.stroke(); }
    if (b.pause > 0) { g.strokeStyle = rgba([255, 255, 255], 0.5 * Math.min(1, b.pause)); g.lineWidth = 2; g.beginPath(); g.arc(0, 0, 70 + (1 - b.pause) * 40, 0, TAU); g.stroke(); }
    g.restore();
  };

  const bulletColor = (o) => (o.kind === 'ring' ? COLORS.ring : o.kind === 'spiral' ? COLORS.spiral : o.kind === 'read' ? COLORS.read : COLORS.foresight);
  const drawBullets = (game, g, now) => {
    // Glow and body by color, then white cores: few state changes.
    for (const o of game.bullets) {
      const c = bulletColor(o);
      if (o.kind === 'read') {
        const v = Math.hypot(o.vx, o.vy) || 1, ux = o.vx / v, uy = o.vy / v, L = o.r * 3.2;
        g.strokeStyle = rgba(c, 0.95); g.lineWidth = o.r * 1.7; g.lineCap = 'round';
        g.beginPath(); g.moveTo(o.x - ux * L, o.y - uy * L); g.lineTo(o.x, o.y); g.stroke();
        continue;
      }
      if (o.hold > 0) {
        const k = 1 - o.hold / G.FORESIGHT.hold;
        g.strokeStyle = rgba(c, 0.4 + 0.5 * k); g.lineWidth = 1.5; g.beginPath(); g.arc(o.x, o.y, o.r + 8 * (1 - k), 0, TAU); g.stroke();
      }
      g.fillStyle = rgba(c, 0.95); g.beginPath(); g.arc(o.x, o.y, o.r, 0, TAU); g.fill();
    }
    g.fillStyle = 'rgba(255,255,255,0.92)';
    for (const o of game.bullets) { g.beginPath(); g.arc(o.x, o.y, o.r * (o.kind === 'read' ? 0.5 : 0.45), 0, TAU); g.fill(); }
  };

  const drawShards = (game, g, now) => {
    for (const s of game.shards) {
      const blink = s.life < 1.5 && Math.sin(now * 22) < 0 ? 0.35 : 1, a = now * 2 + s.born;
      g.save(); g.translate(s.x, s.y); g.rotate(a); g.globalAlpha = blink;
      const r = 10 + Math.sin(now * 5 + s.born) * 1.2;
      g.beginPath(); g.moveTo(0, -r); g.lineTo(r * 0.62, 0); g.lineTo(0, r); g.lineTo(-r * 0.62, 0); g.closePath();
      g.fillStyle = rgba(COLORS.shard, 0.25); g.fill(); g.strokeStyle = rgba(COLORS.shard, 1); g.lineWidth = 2; g.stroke();
      g.rotate(-a * 2); g.strokeStyle = rgba(COLORS.shard, 0.35); g.lineWidth = 1; g.beginPath(); g.arc(0, 0, r + 8, 0, TAU); g.stroke();
      g.restore();
    }
  };

  // Where its guesses put the player 0.3, 0.6 and 0.9 s ahead.
  const drawGuess = (game, g, guess, now) => {
    const p = game.player;
    if (guess.line) {
      const L = guess.line[guess.line.length - 1];
      g.setLineDash([4, 6]); g.strokeStyle = rgba(COLORS.line, 0.45); g.lineWidth = 1.2;
      g.beginPath(); g.moveTo(p.x, p.y); g.lineTo(L.x, L.y); g.stroke(); g.setLineDash([]);
      g.strokeStyle = rgba(COLORS.line, 0.5); g.beginPath(); g.arc(L.x, L.y, 5, 0, TAU); g.stroke();
    }
    if (guess.net) {
      const pts = [{ x: p.x, y: p.y }, ...guess.net], a = guess.trusted ? 0.95 : 0.5;
      g.strokeStyle = rgba(COLORS.net, a * 0.8); g.lineWidth = 1.8; g.setLineDash([2, 5]); g.lineCap = 'round';
      g.beginPath(); g.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length - 1; i++) { const mx = (pts[i].x + pts[i + 1].x) / 2, my = (pts[i].y + pts[i + 1].y) / 2; g.quadraticCurveTo(pts[i].x, pts[i].y, mx, my); }
      g.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y); g.stroke(); g.setLineDash([]);
      guess.net.forEach((q, i) => { g.fillStyle = rgba(COLORS.net, a * (1 - i * 0.22)); g.beginPath(); g.arc(q.x, q.y, 3.6 - i * 0.6, 0, TAU); g.fill(); });
      const mid = guess.net[1];
      drawShip(g, { x: mid.x, y: mid.y, vx: p.vx, vy: p.vy }, now, a * 0.8, true);
    }
  };

  // What the pilot senses: a ray each way, as long as the room that way (red where a bullet would
  // come close), and the move it chose.
  const drawPilot = (game, g, pilot) => {
    const p = game.player, R = G.ROOM;
    g.save(); g.lineCap = 'round';
    G.WAYS.forEach((w, i) => {
      const room = Math.max(0, Math.min(R, pilot.room[i])), k = room / R, len = 16 + room * 0.55;
      const c = [COLORS.danger[0] + (COLORS.player[0] - COLORS.danger[0]) * k, COLORS.danger[1] + (COLORS.player[1] - COLORS.danger[1]) * k, COLORS.danger[2] + (COLORS.player[2] - COLORS.danger[2]) * k];
      g.strokeStyle = rgba(c, 0.75 - 0.5 * k); g.lineWidth = 1.3;
      g.beginPath(); g.moveTo(p.x + w.x * 11, p.y + w.y * 11); g.lineTo(p.x + w.x * len, p.y + w.y * len); g.stroke();
    });
    const m = pilot.action > 0 ? G.WAYS[pilot.action - 1] : null;
    g.strokeStyle = rgba([255, 255, 255], 0.9); g.lineWidth = 2;
    if (m) {
      const tx = p.x + m.x * 30, ty = p.y + m.y * 30, ax = -m.y * 5, ay = m.x * 5;
      g.beginPath(); g.moveTo(tx - m.x * 7 + ax, ty - m.y * 7 + ay); g.lineTo(tx, ty); g.lineTo(tx - m.x * 7 - ax, ty - m.y * 7 - ay); g.stroke();
    } else { g.beginPath(); g.arc(p.x, p.y, 19, 0, TAU); g.stroke(); }
    g.restore();
  };

  const drawForesightMark = (game, g, now) => {
    const f = game.boss.foresight;
    if (!f || f.done) return;
    const k = Math.min(1, (game.t - f.t) / G.FORESIGHT.h), c = f.source === 'net' ? COLORS.net : COLORS.line;
    g.save(); g.translate(f.x, f.y); g.rotate(now * 1.5);
    g.strokeStyle = rgba(c, 0.35 + 0.45 * k); g.lineWidth = 1.5;
    for (let i = 0; i < 4; i++) { const a = (i / 4) * TAU; g.beginPath(); g.arc(0, 0, 14 + (1 - k) * 10, a + 0.25, a + TAU / 4 - 0.25); g.stroke(); }
    g.beginPath(); g.moveTo(-4, 0); g.lineTo(4, 0); g.moveTo(0, -4); g.lineTo(0, 4); g.stroke();
    g.restore();
  };

  const drawHud = (g, W, H, game, hud) => {
    const b = game.boss, p = game.player;
    g.save();
    g.textBaseline = 'middle';
    // Boss health across the top.
    const bw = Math.min(420, W * 0.42), bx = (W - bw) / 2, by = 22;
    g.fillStyle = 'rgba(255,255,255,0.08)'; g.fillRect(bx, by, bw, 5);
    const frac = b.hp / b.maxHp;
    g.fillStyle = rgba(frac > 1 / 3 ? COLORS.boss : COLORS.danger, 0.95); g.fillRect(bx, by, bw * frac, 5);
    g.fillStyle = 'rgba(255,255,255,0.35)'; for (const m of [1 / 3, 2 / 3]) g.fillRect(bx + bw * m - 0.5, by - 2, 1, 9);
    g.font = `600 10.5px ${FONT}`; g.textAlign = 'center'; g.fillStyle = COLORS.text2;
    g.fillText(`THE ORACLE · ${G.PHASES[b.phase].name.toUpperCase()}`, W / 2, by + 16);
    // Shields, top left.
    g.textAlign = 'left';
    for (let i = 0; i < G.PLAYER.shields; i++) {
      const x = 22 + i * 20, y = 24, on = i < p.shields;
      g.beginPath(); for (let k = 0; k <= 6; k++) { const a = (k / 6) * TAU + Math.PI / 6; k ? g.lineTo(x + Math.cos(a) * 7, y + Math.sin(a) * 7) : g.moveTo(x + Math.cos(a) * 7, y + Math.sin(a) * 7); }
      g.fillStyle = on ? rgba(COLORS.player, 0.85) : 'rgba(255,255,255,0.08)'; g.fill();
      g.strokeStyle = on ? rgba(COLORS.player, 1) : 'rgba(255,255,255,0.25)'; g.lineWidth = 1.2; g.stroke();
    }
    if (p.overdrive > 0) {
      g.fillStyle = 'rgba(255,255,255,0.08)'; g.fillRect(14, 40, 60, 3);
      g.fillStyle = rgba(COLORS.shard, 0.95); g.fillRect(14, 40, 60 * Math.min(1, p.overdrive / G.SHARD.maxOverdrive), 3);
      g.font = `600 9.5px ${FONT}`; g.fillStyle = rgba(COLORS.shard, 0.9); g.fillText('TRIPLE SHOT', 80, 41.5);
    }
    // Score and time, top right.
    g.textAlign = 'right';
    g.font = `600 15px ${MONO}`; g.fillStyle = COLORS.text; g.fillText(String(game.score).padStart(6, '0'), W - 18, 22);
    g.font = `500 10.5px ${FONT}`; g.fillStyle = COLORS.text2;
    g.fillText(`${Math.floor(game.t / 60)}:${String(Math.floor(game.t % 60)).padStart(2, '0')}`, W - 18, 40);
    // How it aims, bottom left.
    if (hud && hud.aim) {
      g.textAlign = 'left'; g.font = `600 10.5px ${FONT}`;
      const c = hud.trusted ? COLORS.net : COLORS.line;
      g.fillStyle = rgba(c, 1); g.beginPath(); g.arc(20, H - 20, 4, 0, TAU); g.fill();
      g.fillStyle = rgba(c, 0.92); g.fillText(hud.aim, 30, H - 19.5);
    }
    // Who flies, bottom right, when it's the pilot.
    if (hud && hud.pilot) {
      g.textAlign = 'right'; g.font = `600 10.5px ${FONT}`;
      g.fillStyle = rgba(COLORS.player, 0.95); g.fillText(hud.pilot, W - 18, H - 19.5);
    }
    g.restore();
  };

  const draw = (view) => {
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (!W || !H) return;
    const dpr = Math.min(2, win.devicePixelRatio || 1), PW = Math.round(W * dpr), PH = Math.round(H * dpr);
    for (const c of [canvas, fx]) if (c.width !== PW || c.height !== PH) { c.width = PW; c.height = PH; }
    const BW = Math.max(1, Math.round(PW / 4)), BH = Math.max(1, Math.round(PH / 4));
    if (bloom.width !== BW || bloom.height !== BH) { bloom.width = BW; bloom.height = BH; }
    const now = view.now, dt = Math.min(0.1, Math.max(0, now - (lastNow || now)));
    lastNow = now;
    const game = view.game, g = canvas.getContext('2d'), { s, ox, oy } = fit(W, H), A = G.ARENA;

    // Effects age.
    for (const p of sparks) { p.life -= dt; p.x += p.vx * dt; p.y += p.vy * dt; p.vx *= 1 - dt * 2.2; p.vy *= 1 - dt * 2.2; }
    for (let i = sparks.length - 1; i >= 0; i--) if (sparks[i].life <= 0) sparks.splice(i, 1);
    for (const r of rings) r.life -= dt;
    for (let i = rings.length - 1; i >= 0; i--) if (rings[i].life <= 0) rings.splice(i, 1);
    for (const p of popups) { p.life -= dt; p.y -= dt * 26; }
    for (let i = popups.length - 1; i >= 0; i--) if (popups[i].life <= 0) popups.splice(i, 1);
    shake = Math.max(0, shake - dt * 40);
    if (flash && (flash.life -= dt) <= 0) flash = null;
    phasePulse = Math.max(0, phasePulse - dt);
    const sx = view.reducedMotion ? 0 : (Math.random() - 0.5) * shake, sy = view.reducedMotion ? 0 : (Math.random() - 0.5) * shake;

    // Background.
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = COLORS.bg; g.fillRect(0, 0, W, H);
    const grad = g.createRadialGradient(W / 2, H * 0.3, 0, W / 2, H * 0.3, Math.max(W, H) * 0.75);
    grad.addColorStop(0, rgba(COLORS.glow, 0.9)); grad.addColorStop(1, rgba(COLORS.glow, 0));
    g.fillStyle = grad; g.fillRect(0, 0, W, H);
    g.save(); g.translate(ox + sx, oy + sy); g.scale(s, s);
    g.save(); g.beginPath(); g.rect(0, 0, A.W, A.H); g.clip();
    for (const st of stars) {
      st.y += dt * 14 * st.z; if (st.y > A.H) { st.y -= A.H; st.x = Math.random() * A.W; }
      const tw = 0.5 + 0.5 * Math.sin(now * 2 + st.tw);
      g.fillStyle = `rgba(190,205,255,${(0.12 + 0.4 * st.z * tw).toFixed(3)})`; g.fillRect(st.x, st.y, st.z * 1.6, st.z * 1.6);
    }
    g.lineWidth = 1 / s;
    for (let x = 0; x <= A.W; x += 40) { g.strokeStyle = x % 200 ? COLORS.grid : COLORS.grid2; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, A.H); g.stroke(); }
    for (let y = 0; y <= A.H; y += 40) { g.strokeStyle = y % 200 ? COLORS.grid : COLORS.grid2; g.beginPath(); g.moveTo(0, y); g.lineTo(A.W, y); g.stroke(); }
    g.restore();
    g.restore();

    // Glowing things on their own layer.
    fxg.setTransform(1, 0, 0, 1, 0, 0); fxg.clearRect(0, 0, PW, PH);
    fxg.setTransform(dpr * s, 0, 0, dpr * s, dpr * (ox + sx), dpr * (oy + sy));
    fxg.strokeStyle = rgba(COLORS.rim, 0.55 + phasePulse * 0.4); fxg.lineWidth = 2; fxg.strokeRect(0, 0, A.W, A.H);
    if (game) {
      drawShards(game, fxg, now);
      if (view.showGuess && view.guess) drawGuess(game, fxg, view.guess, now);
      if (view.pilot && game.over !== 'lost') drawPilot(game, fxg, view.pilot);
      drawForesightMark(game, fxg, now);
      for (const sh of game.shots) { fxg.strokeStyle = rgba(COLORS.shot, 0.9); fxg.lineWidth = 2.2; fxg.lineCap = 'round'; fxg.beginPath(); fxg.moveTo(sh.x, sh.y); fxg.lineTo(sh.x - sh.vx * 0.014, sh.y - sh.vy * 0.014); fxg.stroke(); }
      if (game.over !== 'won') drawBoss(game, fxg, now, view.trusted);
      drawBullets(game, fxg, now);
      const p = game.player;
      if (game.over !== 'lost') drawShip(fxg, p, now, p.inv > 0 && Math.sin(now * 40) < 0 ? 0.25 : 1, false);
    }
    fxg.globalCompositeOperation = 'lighter';
    for (const r of rings) { const k = 1 - r.life / r.max; fxg.strokeStyle = rgba(r.color, (1 - k) * 0.9); fxg.lineWidth = r.width; fxg.beginPath(); fxg.arc(r.x, r.y, Math.max(0.5, r.from + (r.to - r.from) * k), 0, TAU); fxg.stroke(); }
    for (const p of sparks) { const a = Math.max(0, p.life / p.max); fxg.fillStyle = rgba(p.color, a); fxg.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size); }
    fxg.globalCompositeOperation = 'source-over';
    for (const p of popups) { const a = Math.min(1, p.life / p.max * 1.6); fxg.font = `650 13px ${FONT}`; fxg.textAlign = 'center'; fxg.fillStyle = rgba(p.color, a); fxg.fillText(p.text, p.x, p.y); }

    // Lay it on: as it is, then blurred and brightened (bloom).
    g.setTransform(1, 0, 0, 1, 0, 0);
    if (view.dim) g.globalAlpha = view.dim;
    g.drawImage(fx, 0, 0);
    bg.setTransform(1, 0, 0, 1, 0, 0); bg.clearRect(0, 0, BW, BH);
    if (blurOK) bg.filter = `blur(${Math.max(2, Math.round(3 * dpr))}px)`;
    bg.drawImage(fx, 0, 0, BW, BH);
    if (blurOK) bg.filter = 'none';
    g.globalCompositeOperation = 'lighter';
    g.globalAlpha = (view.dim || 1) * 0.95;
    g.drawImage(bloom, 0, 0, PW, PH);
    g.globalAlpha = (view.dim || 1) * 0.5;
    g.drawImage(bloom, 0, 0, PW, PH);
    g.globalCompositeOperation = 'source-over'; g.globalAlpha = 1;

    // Vignette, flash, HUD.
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const vg = g.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.35, W / 2, H / 2, Math.max(W, H) * 0.75);
    vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,0.55)');
    g.fillStyle = vg; g.fillRect(0, 0, W, H);
    if (flash) { g.fillStyle = rgba(flash.color, flash.a * (flash.life / flash.max)); g.fillRect(0, 0, W, H); }
    if (game && view.hud) drawHud(g, W, H, game, view.hud);
  };

  return { draw, burst };
}

exports.COLORS = COLORS;
exports.createRenderer = createRenderer;
