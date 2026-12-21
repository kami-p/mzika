// Pixel visualizers. Everything is drawn on a tiny 320x180 canvas and scaled up
// with nearest-neighbour, so every shape stays chunky and crisp.
//
// Memory/CPU notes:
//  - band arrays are pre-allocated and reused (no per-frame allocation)
//  - draw() is cheap: the caller throttles to ~30fps and skips when hidden
(() => {
  // Logical pixel grid. Width is fixed; height follows the window aspect ratio so
  // the visualizer always fills the screen without stretching pixels.
  const W = 320;
  let H = 180;

  const PALETTES = {
    arcade:  { bg: '#05050f', grid: '#151530', a: '#ffcc33', b: '#ff5ea0', c: '#50e6ff', text: '#f2f2ff' },
    gameboy: { bg: '#0f380f', grid: '#1f4f1f', a: '#9bbc0f', b: '#8bac0f', c: '#e0f8d0', text: '#e0f8d0' },
    sunset:  { bg: '#12040e', grid: '#2a0f22', a: '#ff9e3d', b: '#ff4f6d', c: '#ffd86b', text: '#fff0e6' },
    matrix:  { bg: '#020a05', grid: '#0d2515', a: '#39ff6a', b: '#00c853', c: '#b6ff9e', text: '#d5ffd5' },
    ice:     { bg: '#04101d', grid: '#0d2b41', a: '#62e7ff', b: '#5b8cff', c: '#f2ffff', text: '#e8faff' },
    cherry:  { bg: '#14050c', grid: '#320f20', a: '#ff5c8a', b: '#ff2d55', c: '#ffd1dc', text: '#fff0f5' },
    vapor:   { bg: '#0b0619', grid: '#1e1039', a: '#ff71ce', b: '#01cdfe', c: '#b967ff', text: '#f7eaff' },
    cyber:   { bg: '#040711', grid: '#101a33', a: '#00f0ff', b: '#ff2e88', c: '#ffe600', text: '#e6f0ff' },
    lava:    { bg: '#120603', grid: '#331207', a: '#ff6b00', b: '#ff2d00', c: '#ffd000', text: '#fff0df' },
    ocean:   { bg: '#020e13', grid: '#0a2c38', a: '#00e5c4', b: '#0077b6', c: '#caf7ff', text: '#e0fbff' },
    sakura:  { bg: '#170c14', grid: '#331a2a', a: '#ff9ebb', b: '#ff6b9d', c: '#ffe3ef', text: '#fff5f8' },
    retro:   { bg: '#100c05', grid: '#2a2012', a: '#ffb000', b: '#e4572e', c: '#f3e9b5', text: '#fff4d6' },
    darkmood:{ bg: '#030306', grid: '#12121c', a: '#a78bfa', b: '#f472b6', c: '#7dd3fc', text: '#e7e7f2' },
  };

  // Pre-allocated band buffers (max 64 bands) — reused every frame, zero garbage.
  const bandBuf = new Float32Array(64);
  // Map the FFT bins to `count` bands on a log scale (low notes get more bands, like our ears).
  function bands(freq, count) {
    const out = bandBuf;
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
  function initCity() {
    city.buildings.length = 0; city.stars.length = 0;
    let x = 0;
    while (x < W) {
      const w = 12 + Math.floor(Math.random() * 4) * 4;
      city.buildings.push({ x, w, base: (30 + Math.random() * 40) * H / 180, band: city.buildings.length, lit: [] });
      x += w + 2;
    }
    for (let i = 0; i < 70; i++) city.stars.push({ x: Math.random() * W, y: Math.random() * H / 2, s: Math.random() });
  }
  initCity();
  function drawCity(ctx, d, p, t) {
    px(ctx, 0, 0, W, H, p.bg);
    for (const s of city.stars) {
      const on = (Math.sin(t * 3 + s.s * 20) + d.treble * 3) > 0.6;
      if (on) px(ctx, s.x, s.y, s.s > 0.85 ? 2 : 1, s.s > 0.85 ? 2 : 1, p.text);
    }
    const r = (14 + d.bass * 10) * H / 180; // the moon breathes with the bass
    const moonX = W * 0.78, moonY = H * 0.22;
    ctx.fillStyle = p.a;
    for (let y = -r; y <= r; y += 2) {
      const half = Math.sqrt(Math.max(0, r * r - y * y));
      ctx.fillRect(Math.round(moonX - half), Math.round(moonY + y), Math.round(half * 2), 2);
    }
    const b = bands(d.freq, city.buildings.length);
    for (const bd of city.buildings) {
      const h = Math.round((bd.base + b[bd.band] * H / 2) / 4) * 4;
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
    const cx = W / 2, cy = H / 2, k = H / 180;
    // ring of spectrum dots
    const b = bands(d.freq, 48);
    for (let i = 0; i < 48; i++) {
      const ang = (i / 48) * Math.PI * 2 + t * 0.2;
      const rr = (46 + b[i] * 36) * k;
      px(ctx, cx + Math.cos(ang) * rr - k, cy + Math.sin(ang) * rr - k, 3 * k, 3 * k, i % 2 ? p.c : p.a);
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
    const scale = Math.round((4 + d.bass * 3) * k);
    const hw = HEART[0].length * scale, hh = HEART.length * scale;
    HEART.forEach((row, y) => {
      [...row].forEach((c, x) => {
        if (c === 'X') px(ctx, cx - hw / 2 + x * scale, cy - hh / 2 + y * scale, scale, scale, p.b);
      });
    });
    px(ctx, cx - hw / 2 + scale, cy - hh / 2 + scale, scale, scale, p.text); // shine
  }

  // ---------- 5. WAVE: mirrored waveform bars (new) ----------
  function drawWave(ctx, d, p) {
    px(ctx, 0, 0, W, H, p.bg);
    // faint centre line
    px(ctx, 0, H / 2, W, 1, p.grid);
    const n = 64, bw = W / n;
    const b = bands(d.freq, n);
    for (let i = 0; i < n; i++) {
      const h = Math.max(2, b[i] * (H - 30));
      const x = i * bw;
      const color = i % 3 === 0 ? p.b : i % 3 === 1 ? p.a : p.c;
      px(ctx, x + 1, H / 2 - h / 2, bw - 2, h, color);
    }
    // peak dots
    for (let i = 0; i < n; i++) {
      const h = Math.max(2, b[i] * (H - 30));
      px(ctx, i * bw + 1, H / 2 - h / 2 - 3, bw - 2, 2, p.text);
    }
  }

  // ---------- 6. ORBIT: circular spectrum (new) ----------
  function drawOrbit(ctx, d, p, t) {
    px(ctx, 0, 0, W, H, p.bg);
    const cx = W / 2, cy = H / 2, k = H / 180;
    const n = 64;
    const b = bands(d.freq, n);
    // outer ring
    for (let i = 0; i < n; i++) {
      const ang = (i / n) * Math.PI * 2 - Math.PI / 2 + t * 0.15;
      const r0 = 34 * k, r1 = (34 + b[i] * 44) * k;
      const steps = Math.max(1, Math.round((r1 - r0) / 3));
      for (let s = 0; s < steps; s++) {
        const r = r0 + (s / steps) * (r1 - r0);
        const color = s / steps > 0.75 ? p.b : s / steps > 0.4 ? p.a : p.c;
        px(ctx, cx + Math.cos(ang) * r - 1, cy + Math.sin(ang) * r - 1, 3, 3, color);
      }
    }
    // core that breathes with the bass
    const cr = (10 + d.bass * 12) * k;
    ctx.fillStyle = p.b;
    for (let y = -cr; y <= cr; y += 2) {
      const half = Math.sqrt(Math.max(0, cr * cr - y * y));
      ctx.fillRect(Math.round(cx - half), Math.round(cy + y), Math.round(half * 2), 2);
    }
    px(ctx, cx - 2, cy - 2, 4, 4, p.text);
  }

  // ---------- 7. MATRIX: falling spectrum columns (new) ----------
  const matrixCols = new Float32Array(40);
  function drawMatrix(ctx, d, p) {
    px(ctx, 0, 0, W, H, p.bg);
    const n = 40, cw = W / n;
    const b = bands(d.freq, n);
    for (let i = 0; i < n; i++) {
      matrixCols[i] = Math.max(matrixCols[i] - 0.06, b[i] * 1.2);
      const h = matrixCols[i] * (H - 20);
      const x = i * cw;
      // column body
      px(ctx, x + 1, H - h, cw - 2, h, p.grid);
      // bright head
      px(ctx, x + 1, H - h - 4, cw - 2, 4, p.c);
      // mid glow
      if (h > 20) px(ctx, x + 1, H - h / 2, cw - 2, 2, p.a);
    }
    px(ctx, 0, H - 2, W, 2, p.b);
  }

  // ---------- 8. NEBULA: starfield particles reacting to the beat (new) ----------
  const neb = [];
  function initNebula() {
    neb.length = 0;
    for (let i = 0; i < 90; i++) neb.push({ x: Math.random() * W, y: Math.random() * H, z: 0.3 + Math.random() * 0.7, s: Math.random() });
  }
  initNebula();
  function drawNebula(ctx, d, p, t) {
    px(ctx, 0, 0, W, H, p.bg);
    const speed = 0.4 + d.bass * 2.2 + d.mid * 0.8;
    for (const s of neb) {
      s.y += speed * s.z;
      if (s.y > H) { s.y = -2; s.x = Math.random() * W; }
      const tw = 0.5 + 0.5 * Math.sin(t * 4 + s.s * 30);
      const color = s.s > 0.8 ? p.b : s.s > 0.5 ? p.a : p.c;
      ctx.globalAlpha = 0.35 + tw * 0.65;
      px(ctx, s.x, s.y, s.z > 0.8 ? 2 : 1, 2 + s.z * 3, color);
    }
    ctx.globalAlpha = 1;
    // beat flash ring
    if (d.beat) {
      ctx.globalAlpha = 0.25;
      px(ctx, 0, 0, W, 3, p.b);
      px(ctx, 0, H - 3, W, 3, p.b);
      ctx.globalAlpha = 1;
    }
    // bass glow at the bottom
    const gh = d.bass * 26;
    px(ctx, 0, H - gh, W, gh, p.grid);
    px(ctx, 0, H - gh, W, 2, p.a);
  }

  function drawTunnel(ctx, d, p, t) {
    px(ctx, 0, 0, W, H, p.bg);
    const b = bands(d.freq, 20);
    const k = Math.min(1, H / 180);
    for (let i = 0; i < 20; i++) {
      const z = (i + (t * 3) % 1) / 20;
      const r = (4 + 195*z*z + b[i]*9) * k;
      const x = W/2 + Math.sin(t + z*4)*42*k*(1-z), y = H/2 + Math.cos(t*1.4 + z*5)*24*k*(1-z);
      ctx.strokeStyle = i % 3 ? p.c : p.b;
      ctx.lineWidth = 1 + d.bass * z * 3;
      ctx.beginPath();
      for (let j = 0; j < 8; j++) {
        const a = j*Math.PI/4 + t*0.4 + z*2;
        ctx.lineTo(x + r*Math.cos(a), y + r*Math.sin(a));
      }
      ctx.closePath(); ctx.stroke();
    }
    ctx.lineWidth = 1;
  }

  // Recycle the previous frame as a rotating feedback field behind the waveform.
  function drawMilk(ctx, d, p, t) {
    ctx.save();
    ctx.translate(W/2,H/2);
    ctx.rotate(Math.sin(t * 0.7) * 0.035);
    const zoom = 1.015 + d.bass * 0.055;
    ctx.scale(zoom, zoom);
    ctx.drawImage(ctx.canvas, -W/2, -H/2, W, H);
    ctx.globalAlpha = 0.11;
    px(ctx, -W/2, -H/2, W, H, p.bg);
    ctx.globalAlpha = 0.85;
    ctx.globalCompositeOperation = 'lighter';
    for (let j = 0; j < 3; j++) {
      ctx.strokeStyle = j === 0 ? p.c : j === 1 ? p.b : p.a;
      ctx.beginPath();
      for (let i = 0; i <= 180; i++) {
        const a = i*Math.PI/90;
        const wave = (d.wave[i*5] - 128) / 128;
        const r = (25 + d.bass*22 + Math.sin(5*a+t*2+j)*14 + wave*28) * H/180;
        ctx.lineTo(r*Math.cos(a+t*.3) * 1.5, r*Math.sin(a+t*.3) + Math.sin(a*3-t)*12*H/180);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  // Cache the pixel sunset; only the stars and water move while idle.
  const sky = document.createElement('canvas');
  sky.width = W; sky.height = H;
  let skyPalette;
  function drawIdle(ctx, p, t) {
    if (skyPalette !== p) {
      skyPalette = p;
      const g = sky.getContext('2d');
      const horizon = Math.round(H * 0.67), sunY = H * 0.43, r = W * 0.1;
      const gradient = g.createLinearGradient(0,0,0,H);
      gradient.addColorStop(0,p.bg); gradient.addColorStop(.32,p.grid);
      gradient.addColorStop(.62,p.b); gradient.addColorStop(1,p.bg);
      px(g,0,0,W,H,gradient);
      for (let y = -r; y <= r; y += 2) {
        const w = Math.round(Math.sqrt(Math.max(0, r*r - y*y)));
        if (y < 0 || y%6 > y/10) px(g,W/2-w,sunY+y,w*2,1,p.a);
      }
      for (let layer = 0; layer < 3; layer++) {
        for (let x = 0; x < W; x++) {
          const h = (Math.abs(x-W/2)*.32 + 13*Math.sin(x*.065+layer*3) + 4*Math.cos(x*.19) + 2*Math.sin(x*.7)) * H/180;
          const y = Math.floor(H*.53 + layer*H*.067 - h);
          g.globalAlpha = .55 + layer*.22;
          px(g,x,y,1,Math.max(0,horizon-y),layer === 2 ? p.bg : p.grid);
        }
      }
      g.globalAlpha = .68; px(g,0,horizon,W,H-horizon,p.bg); g.globalAlpha = 1;
    }
    ctx.drawImage(sky,0,0,W,H);
    const horizon = H * 0.67;
    for (const s of city.stars) {
      ctx.globalAlpha = .54 + .44*Math.sin(t*2+s.x);
      px(ctx,s.x,s.y*.55,1,1,p.text);
      const y = s.y*.64;
      px(ctx,W/2+(s.x-W/2)*(.08+y*.009)+Math.sin(t*2+s.x)*4,horizon+1+y,2+s.s*9,1,s.s>.75?p.a:p.b);
    }
    ctx.globalAlpha = 1;
  }

  // Rebuild the pixel grid whenever the visible screen changes size.
  function resize(canvas) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(2, Math.round(rect.width * dpr));
    const h = Math.max(2, Math.round(rect.height * dpr));
    const nextH = Math.min(360, Math.max(90, Math.round(W * rect.height / rect.width)));
    const aspectChanged = nextH !== H;
    if (canvas.width === w && canvas.height === h && !aspectChanged) return false;
    canvas.width = w; canvas.height = h;
    if (aspectChanged) {
      H = nextH;
      sky.height = H;
      skyPalette = null;
      initCity(); initNebula();
    }
    return true;
  }

  const MODES = { BARS: drawBars, ORBIT: drawOrbit, SCOPE: drawScope, NEBULA: drawNebula, TUNNEL: drawTunnel, MILKDROP: drawMilk, CITY: drawCity, PULSE: drawPulse, WAVE: drawWave, MATRIX: drawMatrix };

  window.Visualizers = {
    names: Object.keys(MODES),
    palettes: Object.keys(PALETTES),
    resize,
    draw(ctx, mode, data, t, theme) {
      const p = PALETTES[theme] || PALETTES.arcade;
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.imageSmoothingEnabled = false;
      ctx.setTransform(ctx.canvas.width / W, 0, 0, ctx.canvas.height / H, 0, 0);
      if (!data) drawIdle(ctx, p, t);
      else (MODES[mode] || drawBars)(ctx, data, p, t);
      scanlines(ctx);
    },
  };
})();
