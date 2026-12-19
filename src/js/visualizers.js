// Pixel visualizers. Everything is drawn on a tiny 320x180 canvas and scaled up
// with nearest-neighbour, so every shape stays chunky and crisp.
(() => {
  const W = 320, H = 180;

  const PALETTES = {
    arcade:  { bg: '#05050f', grid: '#151530', a: '#ffcc33', b: '#ff5ea0', c: '#50e6ff', text: '#f2f2ff' },
    gameboy: { bg: '#0f380f', grid: '#1f4f1f', a: '#9bbc0f', b: '#8bac0f', c: '#e0f8d0', text: '#e0f8d0' },
    sunset:  { bg: '#12040e', grid: '#2a0f22', a: '#ff9e3d', b: '#ff4f6d', c: '#ffd86b', text: '#fff0e6' },
  };

  // Map the FFT bins to `count` bands on a log scale (low notes get more bands, like our ears).
  function bands(freq, count) {
    const out = new Array(count);
    const max = freq.length * 0.75; // the top quarter is mostly empty for music
    for (let i = 0; i < count; i++) {
      const lo = Math.floor(Math.pow(max, i / count));
      const hi = Math.max(lo + 1, Math.floor(Math.pow(max, (i + 1) / count)));
      let sum = 0;
      for (let j = lo; j < hi; j++) sum += freq[j];
      out[i] = sum / (hi - lo) / 255;
    }
    return out;
  }

  const px = (ctx, x, y, w, h, color) => { ctx.fillStyle = color; ctx.fillRect(x | 0, y | 0, w | 0, h | 0); };

  function scanlines(ctx) {
    ctx.fillStyle = 'rgba(0,0,0,0.18)';
    for (let y = 0; y < H; y += 2) ctx.fillRect(0, y, W, 1);
  }

  // ---------- 1. BARS: segmented equalizer with falling peak caps ----------
  const peaks = new Array(40).fill(0);
  function drawBars(ctx, d, p) {
    px(ctx, 0, 0, W, H, p.bg);
    const n = 40, gap = 2, bw = (W - 20 - gap * (n - 1)) / n, cell = 4, base = H - 14;
    const b = bands(d.freq, n);
    for (let i = 0; i < n; i++) {
      const v = Math.min(1, b[i] * 1.15);
      const cells = Math.round((v * (base - 14)) / cell);
      const x = 10 + i * (bw + gap);
      for (let c = 0; c < cells; c++) {
        const ratio = c / ((base - 14) / cell);
        const color = ratio > 0.8 ? p.b : ratio > 0.5 ? p.a : p.c;
        px(ctx, x, base - (c + 1) * cell, bw, cell - 1, color);
      }
      const top = cells * cell;
      peaks[i] = Math.max(peaks[i] - 0.9, top);
      px(ctx, x, base - peaks[i] - 3, bw, 2, p.text);
    }
    px(ctx, 10, base + 2, W - 20, 2, p.grid);
  }

  // ---------- 2. SCOPE: oscilloscope on a CRT grid ----------
  function drawScope(ctx, d, p) {
    px(ctx, 0, 0, W, H, p.bg);
    for (let x = 0; x < W; x += 20) px(ctx, x, 0, 1, H, p.grid);
    for (let y = 0; y < H; y += 20) px(ctx, 0, y, W, 1, p.grid);
    const wave = d.wave, step = wave.length / (W / 2);
    let prev = H / 2;
    const gain = 1.4 + d.bass;
    for (let i = 0; i < W / 2; i++) {
      const v = (wave[Math.floor(i * step)] - 128) / 128;
      const y = Math.round(H / 2 + v * (H / 2 - 12) * gain / 2);
      const top = Math.min(prev, y), h = Math.abs(prev - y) + 2;
      ctx.globalAlpha = 0.35;
      px(ctx, i * 2 - 1, top - 1, 4, h + 2, p.b); // glow
      ctx.globalAlpha = 1;
      px(ctx, i * 2, top, 2, h, p.c);
      prev = y;
    }
  }

  // ---------- 3. CITY: skyline that dances, stars that twinkle on the highs ----------
  const city = { buildings: [], stars: [] };
  (function initCity() {
    let x = 0;
    while (x < W) {
      const w = 12 + Math.floor(Math.random() * 4) * 4;
      city.buildings.push({ x, w, base: 30 + Math.random() * 40, band: city.buildings.length, lit: [] });
      x += w + 2;
    }
    for (let i = 0; i < 70; i++) city.stars.push({ x: Math.random() * W, y: Math.random() * 90, s: Math.random() });
  })();
  function drawCity(ctx, d, p, t) {
    px(ctx, 0, 0, W, H, p.bg);
    for (const s of city.stars) {
      const on = (Math.sin(t * 3 + s.s * 20) + d.treble * 3) > 0.6;
      if (on) px(ctx, s.x, s.y, s.s > 0.85 ? 2 : 1, s.s > 0.85 ? 2 : 1, p.text);
    }
    const r = 14 + d.bass * 10; // the moon breathes with the bass
    ctx.fillStyle = p.a;
    for (let y = -r; y <= r; y += 2) {
      const half = Math.sqrt(r * r - y * y);
      ctx.fillRect(Math.round(250 - half), Math.round(40 + y), Math.round(half * 2), 2);
    }
    const b = bands(d.freq, city.buildings.length);
    for (const bd of city.buildings) {
      const h = Math.round((bd.base + b[bd.band] * 90) / 4) * 4;
      const top = H - h;
      px(ctx, bd.x, top, bd.w, h, p.grid);
      px(ctx, bd.x, top, bd.w, 2, p.b);
      for (let wy = top + 6; wy < H - 6; wy += 8) {
        for (let wx = bd.x + 3; wx < bd.x + bd.w - 3; wx += 5) {
          const seed = Math.sin(wx * 12.9898 + wy * 78.233) * 43758.5453;
          const lit = (seed - Math.floor(seed)) < 0.25 + d.mid * 0.6;
          if (lit) px(ctx, wx, wy, 2, 3, p.c);
        }
      }
    }
  }

  // ---------- 4. PULSE: a pixel heart that beats, with sparks on each kick ----------
  const HEART = [
    '.XX...XX.',
    'XXXX.XXXX',
    'XXXXXXXXX',
    'XXXXXXXXX',
    '.XXXXXXX.',
    '..XXXXX..',
    '...XXX...',
    '....X....',
  ];
  const sparks = [];
  function drawPulse(ctx, d, p, t) {
    ctx.globalAlpha = 0.35; // leave trails
    px(ctx, 0, 0, W, H, p.bg);
    ctx.globalAlpha = 1;
    const cx = W / 2, cy = H / 2;
    // ring of spectrum dots
    const b = bands(d.freq, 48);
    for (let i = 0; i < 48; i++) {
      const ang = (i / 48) * Math.PI * 2 + t * 0.2;
      const rr = 46 + b[i] * 36;
      px(ctx, cx + Math.cos(ang) * rr - 1, cy + Math.sin(ang) * rr - 1, 3, 3, i % 2 ? p.c : p.a);
    }
    if (d.beat) {
      for (let i = 0; i < 14; i++) {
        const ang = Math.random() * Math.PI * 2, sp = 1 + Math.random() * 2.5;
        sparks.push({ x: cx, y: cy, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp, life: 40 });
      }
    }
    for (let i = sparks.length - 1; i >= 0; i--) {
      const s = sparks[i];
      s.x += s.vx; s.y += s.vy; s.life--;
      if (s.life <= 0) { sparks.splice(i, 1); continue; }
      px(ctx, s.x, s.y, 2, 2, s.life > 20 ? p.text : p.b);
    }
    const scale = 4 + Math.round(d.bass * 3);
    const hw = HEART[0].length * scale, hh = HEART.length * scale;
    HEART.forEach((row, y) => {
      [...row].forEach((c, x) => {
        if (c === 'X') px(ctx, cx - hw / 2 + x * scale, cy - hh / 2 + y * scale, scale, scale, p.b);
      });
    });
    px(ctx, cx - hw / 2 + scale, cy - hh / 2 + scale, scale, scale, p.text); // shine
  }

  // ---------- idle screen (nothing playing) ----------
  function drawIdle(ctx, p, t) {
    px(ctx, 0, 0, W, H, p.bg);
    for (let i = 0; i < 40; i++) {
      const x = 10 + i * 7.5;
      const h = 4 + Math.round((Math.sin(t * 2 + i * 0.4) + 1) * 3) * 2;
      px(ctx, x, H - 14 - h, 5, h, p.grid);
    }
  }

  const MODES = { BARS: drawBars, SCOPE: drawScope, CITY: drawCity, PULSE: drawPulse };

  window.Visualizers = {
    names: Object.keys(MODES),
    palettes: Object.keys(PALETTES),
    draw(ctx, mode, data, t, theme) {
      const p = PALETTES[theme] || PALETTES.arcade;
      ctx.imageSmoothingEnabled = false;
      if (!data) drawIdle(ctx, p, t);
      else (MODES[mode] || drawBars)(ctx, data, p, t);
      scanlines(ctx);
    },
  };
})();
