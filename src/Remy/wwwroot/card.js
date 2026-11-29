// Remy's trading card: this account's robot, cut out and stood in a painted world, inside a
// card frame with a holographic foil that shifts as the card tilts.
// The world is painted here, on canvases, in layers (sky, far, middle, ground, and weather in
// front of the robot); the layers slide by different amounts as the card tilts, which gives depth.
// Everything is seeded, so a robot's card is the same on every visit.

const LW = 880, LH = 660;   // each layer, in pixels (the art window is 4:3)

export const WORLDS = [
  { key: 'nebula', name: 'Deep space' }, { key: 'lunar', name: 'Lunar' }, { key: 'alpine', name: 'Alpine' },
  { key: 'canyon', name: 'Red rock' }, { key: 'ocean', name: 'Open ocean' }, { key: 'neon', name: 'Neon city' },
  { key: 'prism', name: 'Holo foil' }];
const FOILS = [{ key: 'prism', name: 'Prism' }, { key: 'lattice', name: 'Lattice' }, { key: 'stardust', name: 'Stardust' }];
const WORLD_KEY = 'remy-world';

function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function layer(draw) { const c = document.createElement('canvas'); c.width = LW; c.height = LH; draw(c.getContext('2d')); return c; }
function lin(g, y0, y1, stops) { const gr = g.createLinearGradient(0, y0, 0, y1); for (const [p, c] of stops) gr.addColorStop(p, c); return gr; }
function sky(g, stops) { g.fillStyle = lin(g, 0, LH, stops); g.fillRect(0, 0, LW, LH); }
/** A soft round light; `rgb` is "r,g,b". */
function glow(g, x, y, rad, rgb, alpha = 1) {
  const gr = g.createRadialGradient(x, y, 0, x, y, rad);
  gr.addColorStop(0, `rgba(${rgb},${alpha})`); gr.addColorStop(1, `rgba(${rgb},0)`);
  g.fillStyle = gr; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
}
function stars(g, r, n, maxY = LH) {
  for (let i = 0; i < n; i++) {
    const x = r() * LW, y = r() * maxY, s = 0.4 + r() ** 3 * 1.9;
    g.globalAlpha = 0.35 + r() * 0.65; g.fillStyle = ['#fff', '#cfe0ff', '#ffe9c9'][i % 3];
    g.beginPath(); g.arc(x, y, s, 0, 7); g.fill();
    if (s > 1.8) { g.globalAlpha = 0.5; g.fillRect(x - s * 4, y - 0.4, s * 8, 0.8); g.fillRect(x - 0.4, y - s * 4, 0.8, s * 8); }
  }
  g.globalAlpha = 1;
}
function sparkle(g, x, y, s, colour = '#fff', alpha = 1) {
  g.save(); g.globalAlpha = alpha; g.fillStyle = colour; g.translate(x, y);
  g.beginPath();
  for (let i = 0; i < 8; i++) { const a = i * Math.PI / 4, d = i % 2 ? s * 0.16 : s; g.lineTo(Math.cos(a) * d, Math.sin(a) * d); }
  g.fill(); g.restore();
}
/** Rough 1D terrain by midpoint displacement: n (a power of two) steps, values around -1..1. */
function fractal(r, n, rough) {
  const a = new Float32Array(n + 1); a[0] = r() * 2 - 1; a[n] = r() * 2 - 1;
  for (let step = n, amp = 1; step > 1; step >>= 1, amp *= rough)
    for (let i = step >> 1; i < n; i += step) a[i] = (a[i - (step >> 1)] + a[i + (step >> 1)]) / 2 + (r() * 2 - 1) * amp;
  return a;
}
/** A filled skyline of land across the layer; returns its top edge. */
function ridge(g, r, y0, amp, rough, fill, n = 128) {
  const f = fractal(r, n, rough), pts = [];
  g.beginPath(); g.moveTo(0, LH);
  for (let i = 0; i <= n; i++) { const x = i / n * LW, y = y0 + f[i] * amp; pts.push([x, y]); g.lineTo(x, y); }
  g.lineTo(LW, LH); g.closePath(); g.fillStyle = fill; g.fill();
  return pts;
}
function edge(g, pts, colour, width = 2, alpha = 1) {
  g.save(); g.globalAlpha = alpha; g.strokeStyle = colour; g.lineWidth = width; g.lineJoin = 'round';
  g.beginPath(); pts.forEach(([x, y], i) => i ? g.lineTo(x, y) : g.moveTo(x, y)); g.stroke(); g.restore();
}
/** The robot's shadow on the ground it stands on. */
function shadow(g, alpha = 0.55) {
  g.save(); g.translate(LW / 2, LH * 0.915); g.scale(1, 0.16);
  const gr = g.createRadialGradient(0, 0, 0, 0, 0, 250); gr.addColorStop(0, `rgba(0,0,0,${alpha})`); gr.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = gr; g.fillRect(-250, -250, 500, 500); g.restore();
}
function clouds(g, r, n, y0, y1, rgb, alpha) {
  for (let i = 0; i < n; i++) {
    const x = r() * LW, y = y0 + r() * (y1 - y0), w = 90 + r() * 200;
    g.save(); g.translate(x, y); g.scale(1, 0.16 + r() * 0.1);
    for (let k = 0; k < 4; k++) glow(g, (r() - 0.5) * w, (r() - 0.5) * 40, w * (0.4 + r() * 0.4), rgb, alpha);
    g.restore();
  }
}
function rock(g, r, x, y, s, fill) {
  g.beginPath();
  const n = 7 + Math.floor(r() * 4);
  for (let i = 0; i < n; i++) { const a = i / n * Math.PI * 2, d = s * (0.6 + r() * 0.5); g.lineTo(x + Math.cos(a) * d * 1.3, y + Math.sin(a) * d * 0.8); }
  g.closePath(); g.fillStyle = fill; g.fill();
}
function planet(g, x, y, rad, light, dark, ringRgb, r) {
  const ring = (front) => {
    if (!ringRgb) return;
    g.save(); g.translate(x, y); g.rotate(-0.38); g.scale(1, 0.26);
    for (let i = 0; i < 5; i++) {
      g.strokeStyle = `rgba(${ringRgb},${0.55 - i * 0.08})`; g.lineWidth = 5 - i * 0.5;
      g.beginPath(); g.arc(0, 0, rad * (1.45 + i * 0.12), front ? 0 : Math.PI, front ? Math.PI : Math.PI * 2); g.stroke();
    }
    g.restore();
  };
  ring(false);
  g.save(); g.beginPath(); g.arc(x, y, rad, 0, 7); g.clip();
  const gr = g.createRadialGradient(x - rad * 0.45, y - rad * 0.45, rad * 0.1, x, y, rad * 1.15);
  gr.addColorStop(0, light); gr.addColorStop(1, dark); g.fillStyle = gr; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  for (let i = 0; i < 9; i++) { g.fillStyle = `rgba(${i % 2 ? '255,255,255' : '0,0,0'},${0.05 + r() * 0.09})`; g.fillRect(x - rad, y - rad + r() * rad * 2, rad * 2, 4 + r() * 16); }
  const sh = g.createRadialGradient(x - rad * 0.5, y - rad * 0.5, rad * 0.5, x - rad * 0.2, y - rad * 0.2, rad * 1.5);
  sh.addColorStop(0, 'rgba(0,0,0,0)'); sh.addColorStop(1, 'rgba(0,0,10,.9)'); g.fillStyle = sh; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  g.restore();
  ring(true);
}

// ---------- the worlds: each returns [sky, far, middle, ground] and a layer for in front of the robot ----------
const PAINT = {
  nebula(r) {
    const pal = [['255,70,190', '70,190,255'], ['255,140,60', '150,90,255'], ['60,230,200', '255,90,150']][Math.floor(r() * 3)];
    return {
      layers: [
        layer(g => { sky(g, [[0, '#04030d'], [0.6, '#0a0a26'], [1, '#150830']]); stars(g, r, 300); }),
        layer(g => {
          g.globalCompositeOperation = 'lighter';
          const tilt = 0.25 + r() * 0.5;
          for (let i = 0; i < 34; i++) {
            const u = r(), x = u * LW + (r() - 0.5) * 160, y = LH * (0.72 - u * tilt) + (r() - 0.5) * 220;
            glow(g, x, y, 70 + r() * 170, pal[i % 2], 0.08 + r() * 0.14);
          }
          for (let i = 0; i < 5; i++) glow(g, r() * LW, r() * LH * 0.7, 30 + r() * 40, '255,255,255', 0.12);
          g.globalCompositeOperation = 'source-over';
          for (let i = 0; i < 9; i++) glow(g, r() * LW, r() * LH * 0.8, 50 + r() * 90, '3,2,12', 0.35);
          stars(g, r, 60);
        }),
        layer(g => {
          planet(g, LW * 0.78, LH * 0.27, 92, '#ffd9a8', '#7a2f5a', '255,225,190', r);
          planet(g, LW * 0.17, LH * 0.2, 26, '#cfe6ff', '#28406e', null, r);
        }),
        layer(g => {
          for (let i = 0; i < 7; i++) { const side = i % 2 ? 1 : -1; rock(g, r, LW / 2 + side * (250 + r() * 170), LH * (0.6 + r() * 0.3), 10 + r() * 24, lin(g, LH * 0.6, LH, [[0, '#4a4266'], [1, '#12101f']])); }
          const top = ridge(g, r, LH * 0.845, 12, 0.55, lin(g, LH * 0.8, LH, [[0, '#3d3657'], [1, '#090712']]));
          edge(g, top, `rgb(${pal[1]})`, 2, 0.55); shadow(g);
        })],
      front: layer(g => { for (let i = 0; i < 26; i++) sparkle(g, r() * LW, r() * LH, 2 + r() * 7, '#fff', 0.25 + r() * 0.5); }),
    };
  },
  lunar(r) {
    return {
      layers: [
        layer(g => { sky(g, [[0, '#000'], [1, '#080b16']]); stars(g, r, 380, LH * 0.8); }),
        layer(g => {
          // the Earth, a crescent of it in shadow
          const x = LW * 0.23, y = LH * 0.24, rad = 68;
          glow(g, x, y, rad * 2.1, '90,160,255', 0.28);
          g.save(); g.beginPath(); g.arc(x, y, rad, 0, 7); g.clip();
          g.fillStyle = '#1d5fc4'; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
          for (let i = 0; i < 9; i++) rock(g, r, x + (r() - 0.5) * rad * 1.8, y + (r() - 0.5) * rad * 1.8, 8 + r() * 22, i % 3 ? '#3f9a56' : '#b99b62');
          for (let i = 0; i < 12; i++) { g.save(); g.translate(x + (r() - 0.5) * rad * 2, y + (r() - 0.5) * rad * 2); g.scale(1, 0.3); glow(g, 0, 0, 16 + r() * 34, '255,255,255', 0.8); g.restore(); }
          const sh = g.createRadialGradient(x - rad * 0.55, y - rad * 0.4, rad * 0.55, x - rad * 0.3, y - rad * 0.2, rad * 1.55);
          sh.addColorStop(0, 'rgba(0,0,0,0)'); sh.addColorStop(1, 'rgba(0,0,8,.96)'); g.fillStyle = sh; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
          g.restore();
          ridge(g, r, LH * 0.69, 20, 0.5, lin(g, LH * 0.62, LH, [[0, '#8f929c'], [1, '#4d5059']]));
        }),
        layer(g => {
          const top = ridge(g, r, LH * 0.755, 15, 0.48, lin(g, LH * 0.7, LH, [[0, '#a3a6ae'], [1, '#3b3e47']]));
          edge(g, top, '#e9ebf0', 1.5, 0.5);
          for (let i = 0; i < 6; i++) rock(g, r, r() * LW, LH * (0.77 + r() * 0.04), 5 + r() * 9, '#2c2e36');
        }),
        layer(g => {
          ridge(g, r, LH * 0.835, 5, 0.4, lin(g, LH * 0.8, LH, [[0, '#c5c7ce'], [1, '#5c5f68']]));
          for (let i = 0; i < 11; i++) {
            const x = r() * LW, y = LH * (0.865 + r() * 0.12), w = 18 + r() * 52, h = w * 0.24;
            g.fillStyle = 'rgba(40,42,50,.75)'; g.beginPath(); g.ellipse(x, y, w, h, 0, 0, 7); g.fill();
            g.strokeStyle = 'rgba(240,242,248,.75)'; g.lineWidth = 2; g.beginPath(); g.ellipse(x, y + 1, w, h, 0, 0.1, Math.PI - 0.1); g.stroke();
          }
          shadow(g, 0.7);
        })],
      front: layer(g => { for (let i = 0; i < 16; i++) glow(g, r() * LW, LH * (0.7 + r() * 0.3), 3 + r() * 5, '255,255,255', 0.35); }),
    };
  },
  alpine(r) {
    return {
      layers: [
        layer(g => {
          sky(g, [[0, '#182a5e'], [0.38, '#5c74b8'], [0.62, '#f3ab7c'], [0.75, '#ffdca6'], [1, '#ffdca6']]);
          glow(g, LW * 0.7, LH * 0.6, 260, '255,236,190', 0.9); stars(g, r, 40, LH * 0.25);
          clouds(g, r, 7, LH * 0.12, LH * 0.5, '255,225,215', 0.34);
        }),
        layer(g => {
          const top = ridge(g, r, LH * 0.5, 105, 0.62, lin(g, LH * 0.3, LH * 0.85, [[0, '#8799c9'], [1, '#c3cbe3']]));
          // snow on the heights, thinning lower down
          g.save(); g.beginPath(); g.moveTo(0, LH); top.forEach(([x, y]) => g.lineTo(x, y)); g.lineTo(LW, LH); g.clip();
          g.fillStyle = lin(g, LH * 0.34, LH * 0.56, [[0, 'rgba(255,255,255,.95)'], [0.7, 'rgba(255,255,255,.5)'], [1, 'rgba(255,255,255,0)']]); g.fillRect(0, 0, LW, LH);
          g.globalAlpha = 0.22; g.fillStyle = '#31406e';
          for (let i = 0; i < 26; i++) { const x = r() * LW; g.beginPath(); g.moveTo(x, LH * 0.3); g.lineTo(x + 40 + r() * 60, LH * 0.8); g.lineTo(x + 10 + r() * 20, LH * 0.8); g.fill(); }
          g.restore();
        }),
        layer(g => {
          ridge(g, r, LH * 0.67, 55, 0.58, lin(g, LH * 0.58, LH, [[0, '#4f6396'], [1, '#27345c']]));
          g.fillStyle = lin(g, LH * 0.66, LH * 0.84, [[0, 'rgba(255,240,225,0)'], [0.5, 'rgba(255,240,225,.5)'], [1, 'rgba(255,240,225,0)']]); g.fillRect(0, 0, LW, LH);
        }),
        layer(g => {
          const pine = (x, base, h) => { g.fillStyle = '#0c1a17'; for (let k = 0; k < 4; k++) { const y = base - h * (k / 4), w = h * 0.3 * (1 - k / 5); g.beginPath(); g.moveTo(x - w, y); g.lineTo(x, y - h * 0.42); g.lineTo(x + w, y); g.fill(); } };
          for (let i = 0; i < 26; i++) { const side = i % 2 ? 1 : -1, x = LW / 2 + side * (LW * 0.2 + r() * LW * 0.32); pine(x, LH * (0.84 + r() * 0.04), 55 + r() * 80); }
          const top = ridge(g, r, LH * 0.84, 8, 0.42, lin(g, LH * 0.8, LH, [[0, '#24362f'], [1, '#080f0d']]));
          edge(g, top, '#ffd9a8', 1.5, 0.4); shadow(g);
        })],
      front: layer(g => { for (let i = 0; i < 46; i++) glow(g, r() * LW, r() * LH, 2 + r() * 4, '255,255,255', 0.6); }),
    };
  },
  canyon(r) {
    const butte = (g, x, w, top, base, fill) => {
      const ledge = top + (base - top) * (0.35 + r() * 0.2);
      g.beginPath(); g.moveTo(x - w * 0.75, base); g.lineTo(x - w * 0.6, ledge); g.lineTo(x - w * 0.46, ledge - 6); g.lineTo(x - w * 0.4, top + 8);
      for (let k = 0; k <= 6; k++) g.lineTo(x - w * 0.38 + k / 6 * w * 0.76, top + (r() - 0.5) * 7);
      g.lineTo(x + w * 0.42, top + 10); g.lineTo(x + w * 0.5, ledge); g.lineTo(x + w * 0.64, ledge + 5); g.lineTo(x + w * 0.8, base); g.closePath(); g.fillStyle = fill; g.fill();
    };
    return {
      layers: [
        layer(g => {
          sky(g, [[0, '#24194a'], [0.35, '#a8416c'], [0.58, '#ff9450'], [0.72, '#ffd581'], [1, '#ffd581']]);
          stars(g, r, 50, LH * 0.22); glow(g, LW * 0.29, LH * 0.6, 240, '255,230,160', 0.85);
          g.fillStyle = '#fff3cf'; g.beginPath(); g.arc(LW * 0.29, LH * 0.6, 56, 0, 7); g.fill();
          clouds(g, r, 5, LH * 0.2, LH * 0.5, '255,170,140', 0.3);
        }),
        layer(g => {
          for (let i = 0; i < 6; i++) butte(g, LW * (0.04 + i * 0.19) + (r() - 0.5) * 60, 90 + r() * 130, LH * (0.44 + r() * 0.13), LH * 0.78, lin(g, LH * 0.44, LH * 0.78, [[0, '#b65a48'], [1, '#d98a5e']]));
          g.fillStyle = lin(g, LH * 0.7, LH, [[0, '#c9744f'], [1, '#8b3e33']]); g.fillRect(0, LH * 0.76, LW, LH);
        }),
        layer(g => {
          const fill = lin(g, LH * 0.3, LH * 0.86, [[0, '#7c2f2c'], [1, '#431722']]);
          butte(g, LW * 0.12, 200, LH * 0.34, LH * 0.88, fill); butte(g, LW * 0.9, 170, LH * 0.4, LH * 0.88, fill);
          for (let i = 0; i < 4; i++) { const x = LW * (i < 2 ? 0.26 + i * 0.05 : 0.72 + (i - 2) * 0.05); butte(g, x, 34 + r() * 20, LH * (0.5 + r() * 0.1), LH * 0.88, fill); }
          ridge(g, r, LH * 0.8, 10, 0.5, lin(g, LH * 0.78, LH, [[0, '#6b2a27'], [1, '#33121a']]));
        }),
        layer(g => {
          const top = ridge(g, r, LH * 0.84, 8, 0.5, lin(g, LH * 0.8, LH, [[0, '#5e2a20'], [1, '#190a0c']]));
          edge(g, top, '#ffb469', 2, 0.6);
          for (let i = 0; i < 9; i++) { const side = i % 2 ? 1 : -1; rock(g, r, LW / 2 + side * (220 + r() * 210), LH * (0.87 + r() * 0.1), 10 + r() * 22, '#2a1012'); }
          shadow(g);
        })],
      front: layer(g => { for (let i = 0; i < 40; i++) glow(g, r() * LW, LH * (0.4 + r() * 0.6), 2 + r() * 5, '255,200,140', 0.4); }),
    };
  },
  ocean(r) {
    const hz = LH * 0.56, sunX = LW * 0.64;
    return {
      layers: [
        layer(g => {
          sky(g, [[0, '#10224e'], [0.3, '#3f6fb5'], [0.5, '#ffc38a'], [0.57, '#ffe8b8'], [1, '#ffe8b8']]);
          glow(g, sunX, hz - 26, 230, '255,235,190', 0.9); g.fillStyle = '#fff6dc'; g.beginPath(); g.arc(sunX, hz - 26, 34, 0, 7); g.fill();
          clouds(g, r, 8, LH * 0.1, LH * 0.46, '255,215,200', 0.36);
        }),
        layer(g => {
          g.fillStyle = lin(g, hz, LH, [[0, '#3a7ea6'], [0.3, '#12466e'], [1, '#051729']]); g.fillRect(0, hz, LW, LH - hz);
          g.globalCompositeOperation = 'lighter';
          for (let i = 0; i < 260; i++) {
            const t = r() ** 1.4, y = hz + 3 + t * (LH - hz), spread = 14 + t * 190, x = sunX + (r() + r() + r() - 1.5) * spread, w = 5 + t * 34;
            g.fillStyle = `rgba(255,232,190,${0.12 + r() * 0.35})`; g.fillRect(x - w / 2, y, w, 1 + t * 2.4);
          }
          g.globalCompositeOperation = 'source-over';
        }),
        layer(g => {
          for (const [x, w, h] of [[LW * 0.13, 150, 46], [LW * 0.9, 110, 70], [LW * 0.33, 40, 22]]) {
            g.beginPath(); g.moveTo(x - w / 2, hz + 3);
            for (let k = 0; k <= 10; k++) g.lineTo(x - w / 2 + k / 10 * w, hz + 3 - Math.sin(k / 10 * Math.PI) ** 0.6 * h * (0.75 + r() * 0.3));
            g.lineTo(x + w / 2, hz + 3); g.fillStyle = '#1c3d55'; g.fill();
          }
          g.strokeStyle = '#132b3d'; g.lineWidth = 2;
          for (let i = 0; i < 4; i++) { const x = LW * (0.2 + r() * 0.3), y = LH * (0.2 + r() * 0.16), s = 7 + r() * 6; g.beginPath(); g.moveTo(x - s, y - s * 0.4); g.quadraticCurveTo(x - s * 0.4, y - s * 0.8, x, y); g.quadraticCurveTo(x + s * 0.4, y - s * 0.8, x + s, y - s * 0.4); g.stroke(); }
          for (let i = 0; i < 16; i++) {
            const t = i / 16, y = hz + 14 + t * t * (LH - hz), ph = r() * 7, f = 0.012 + r() * 0.01;
            g.strokeStyle = `rgba(255,255,255,${0.1 + t * 0.2})`; g.lineWidth = 1 + t * 2.2; g.beginPath();
            for (let x = 0; x <= LW; x += 12) g.lineTo(x, y + Math.sin(x * f + ph) * (2 + t * 7));
            g.stroke();
          }
        }),
        layer(g => {
          const top = ridge(g, r, LH * 0.85, 9, 0.5, lin(g, LH * 0.8, LH, [[0, '#33404d'], [1, '#080d13']]));
          edge(g, top.map(([x, y]) => [x, y + 2]), '#ffffff', 5, 0.55); edge(g, top, '#ffe2b8', 1.5, 0.7);
          for (let i = 0; i < 60; i++) { const [x, y] = top[Math.floor(r() * top.length)]; glow(g, x + (r() - 0.5) * 14, y - r() * 12, 2 + r() * 5, '255,255,255', 0.7); }
          shadow(g);
        })],
      front: layer(g => { for (let i = 0; i < 44; i++) glow(g, r() * LW, LH * (0.72 + r() * 0.28), 1.5 + r() * 4, '255,255,255', 0.55); }),
    };
  },
  neon(r) {
    const lit = ['#31f5ff', '#ff3ec8', '#ffe45c', '#8a7dff'];
    const towers = (g, base, minH, maxH, body, windows) => {
      for (let x = -10; x < LW;) {
        const w = 34 + r() * 62, h = minH + r() * (maxH - minH), y = base - h;
        g.fillStyle = body; g.fillRect(x, y, w, h + 60);
        if (r() < 0.4) { g.fillRect(x + w * 0.45, y - 26 - r() * 30, 3, 60); if (windows) glow(g, x + w * 0.45 + 1, y - 30, 9, '255,60,60', 0.9); }
        const tint = lit[Math.floor(r() * lit.length)];
        for (let wy = y + 9; wy < base - 6; wy += 11) for (let wx = x + 6; wx < x + w - 8; wx += 9)
          if (r() < windows) { g.globalAlpha = 0.45 + r() * 0.55; g.fillStyle = r() < 0.75 ? tint : '#fff5d6'; g.fillRect(wx, wy, 5, 6); }
        g.globalAlpha = 1;
        if (windows > 0.2 && r() < 0.45) {
          const c = lit[Math.floor(r() * lit.length)], sx = x + 4 + r() * (w - 16), sy = y + 14 + r() * h * 0.4, sh = 34 + r() * 60;
          g.shadowColor = c; g.shadowBlur = 16; g.fillStyle = c; g.fillRect(sx, sy, 7, sh); g.shadowBlur = 0;
        }
        x += w + (r() < 0.3 ? 8 + r() * 20 : 1);
      }
    };
    return {
      layers: [
        layer(g => {
          sky(g, [[0, '#090220'], [0.38, '#3b1066'], [0.62, '#c3267c'], [0.76, '#ff7c5a'], [1, '#ff7c5a']]);
          stars(g, r, 70, LH * 0.35);
          // a banded sun, low over the city
          const x = LW * 0.71, y = LH * 0.48, rad = 128;
          glow(g, x, y, rad * 2, '255,90,170', 0.5);
          g.save(); g.beginPath(); g.arc(x, y, rad, 0, 7); g.clip();
          g.fillStyle = lin(g, y - rad, y + rad, [[0, '#fff27a'], [0.55, '#ff7b54'], [1, '#ff2e9a']]); g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
          g.globalCompositeOperation = 'destination-out';
          for (let i = 0; i < 7; i++) g.fillRect(x - rad, y + 8 + i * 19, rad * 2, 3 + i * 1.6);
          g.restore();
        }),
        layer(g => { towers(g, LH * 0.8, 110, 270, '#4b2a82', 0.1); g.fillStyle = lin(g, LH * 0.55, LH * 0.82, [[0, 'rgba(255,90,170,0)'], [1, 'rgba(255,110,150,.45)']]); g.fillRect(0, 0, LW, LH); }),
        layer(g => { towers(g, LH * 0.84, 150, 400, '#140a2e', 0.42); }),
        layer(g => {
          const y0 = LH * 0.835;
          g.fillStyle = lin(g, y0, LH, [[0, '#150a2c'], [1, '#04020a']]); g.fillRect(0, y0, LW, LH - y0);
          g.save(); g.beginPath(); g.rect(0, y0, LW, LH - y0); g.clip(); g.globalCompositeOperation = 'lighter';
          for (let i = 0; i < 9; i++) { g.save(); g.translate(r() * LW, y0 + 8); g.scale(0.35, 1.6); glow(g, 0, 0, 80, i % 2 ? '49,245,255' : '255,62,200', 0.4); g.restore(); }
          g.strokeStyle = 'rgba(255,62,200,.75)'; g.lineWidth = 1.5;
          for (let i = -14; i <= 14; i++) { g.beginPath(); g.moveTo(LW / 2 + i * 26, y0); g.lineTo(LW / 2 + i * 130, LH); g.stroke(); }
          for (let k = 0; k < 7; k++) { const y = y0 + (k / 7) ** 1.8 * (LH - y0); g.beginPath(); g.moveTo(0, y); g.lineTo(LW, y); g.stroke(); }
          g.restore();
          g.fillStyle = '#31f5ff'; g.shadowColor = '#31f5ff'; g.shadowBlur = 14; g.fillRect(0, y0 - 2, LW, 3); g.shadowBlur = 0;
          shadow(g, 0.8);
        })],
      front: layer(g => {
        g.strokeStyle = 'rgba(190,225,255,.3)'; g.lineWidth = 1.2;
        for (let i = 0; i < 110; i++) { const x = r() * LW * 1.1, y = r() * LH, l = 16 + r() * 34; g.beginPath(); g.moveTo(x, y); g.lineTo(x - l * 0.22, y + l); g.stroke(); }
      }),
    };
  },
  prism(r) {
    return {
      layers: [
        layer(g => {
          g.fillStyle = '#07070c'; g.fillRect(0, 0, LW, LH);
          const c = g.createConicGradient(r() * 6, LW * 0.5, LH * 0.46);
          for (let i = 0; i <= 12; i++) c.addColorStop(i / 12, `hsla(${(i * 60) % 360},85%,58%,.5)`);
          g.fillStyle = c; g.fillRect(0, 0, LW, LH);
          const v = g.createRadialGradient(LW / 2, LH * 0.46, 60, LW / 2, LH * 0.46, LW * 0.62);
          v.addColorStop(0, 'rgba(7,7,12,.1)'); v.addColorStop(1, 'rgba(7,7,12,.92)'); g.fillStyle = v; g.fillRect(0, 0, LW, LH);
        }),
        layer(g => {
          // facets: a jittered mesh of triangles, each catching a different colour
          const nx = 9, ny = 7, P = [];
          for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) P.push([(i + (r() - 0.5) * 0.7) / nx * LW * 1.1 - LW * 0.05, (j + (r() - 0.5) * 0.7) / ny * LH * 0.95 - 20]);
          g.globalCompositeOperation = 'lighter';
          const tri = (a, b, c) => { const h = (a[0] / LW * 300 + a[1] / LH * 200 + r() * 70) % 360; g.fillStyle = `hsla(${h},90%,${45 + r() * 25}%,${0.05 + r() * 0.3})`; g.beginPath(); g.moveTo(...a); g.lineTo(...b); g.lineTo(...c); g.fill(); };
          for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const a = P[j * (nx + 1) + i], b = P[j * (nx + 1) + i + 1], c = P[(j + 1) * (nx + 1) + i], d = P[(j + 1) * (nx + 1) + i + 1]; tri(a, b, c); tri(b, d, c); }
        }),
        layer(g => {
          g.globalCompositeOperation = 'lighter';
          for (let i = 0; i < 9; i++) { g.strokeStyle = `hsla(${(i * 42 + 180) % 360},95%,65%,${0.5 - i * 0.04})`; g.lineWidth = 2 + (i % 3) * 2; g.beginPath(); g.arc(LW / 2, LH * 0.47, 120 + i * 34, 0, 7); g.stroke(); }
          for (let i = 0; i < 14; i++) { const a = r() * 7; g.save(); g.translate(LW / 2, LH * 0.47); g.rotate(a); g.fillStyle = lin(g, 0, 520, [[0, 'rgba(255,255,255,.22)'], [1, 'rgba(255,255,255,0)']]); g.beginPath(); g.moveTo(-3, 90); g.lineTo(3, 90); g.lineTo(16, 520); g.lineTo(-16, 520); g.fill(); g.restore(); }
        }),
        layer(g => {
          const y0 = LH * 0.835;
          g.fillStyle = lin(g, y0, LH, [[0, '#23232f'], [1, '#040406']]); g.fillRect(0, y0, LW, LH - y0);
          const sheen = g.createLinearGradient(0, 0, LW, 0); for (let i = 0; i <= 6; i++) sheen.addColorStop(i / 6, `hsla(${i * 60},90%,65%,.4)`);
          g.fillStyle = sheen; g.fillRect(0, y0, LW, 5);
          g.strokeStyle = 'rgba(255,255,255,.2)'; g.lineWidth = 1;
          for (let i = -14; i <= 14; i++) { g.beginPath(); g.moveTo(LW / 2 + i * 26, y0); g.lineTo(LW / 2 + i * 130, LH); g.stroke(); }
          shadow(g, 0.75);
        })],
      front: layer(g => { for (let i = 0; i < 30; i++) sparkle(g, r() * LW, r() * LH, 3 + r() * 10, `hsl(${r() * 360},100%,88%)`, 0.4 + r() * 0.5); }),
    };
  },
};

/** The layers of one world, back to front, for a seed. */
export function paintWorld(key, seed) { return PAINT[key](rng((seed ^ 0x77a1) >>> 0)); }
export function worldFor(seed) { return WORLDS[((seed >>> 0) % 7919) % WORLDS.length].key; }

const CSS = `
.card-veil { position:fixed; inset:0; z-index:50; display:grid; place-items:center; align-content:center; gap:16px; background:rgba(1,2,3,.86); backdrop-filter:blur(10px); opacity:0; transition:opacity .25s; perspective:1100px; touch-action:none; }
.card-veil.on { opacity:1; }
.tcard { --w:min(380px, 88vw, 56dvh); --tx:0; --ty:0; --px:50%; --py:50%; --h:210; width:var(--w); aspect-ratio:5/7; font-size:calc(var(--w) / 27); position:relative; box-sizing:border-box;
  padding:4.2% 4.2% 3%; border-radius:1.2em; display:flex; flex-direction:column; gap:.55em; color:#1c1a17; user-select:none; -webkit-user-select:none;
  background:linear-gradient(150deg, hsl(var(--h) 28% 30%), hsl(var(--h) 34% 10%) 45%, hsl(var(--h) 30% 22%) 75%, hsl(var(--h) 34% 9%));
  box-shadow:0 0 0 1px rgba(255,255,255,.14) inset, 0 0 0 .35em #0a0a0d, 0 2.2em 4em rgba(0,0,0,.7);
  transform:rotateY(calc(var(--tx) * 13deg)) rotateX(calc(var(--ty) * -10deg)); will-change:transform; }
.tcard > * { position:relative; z-index:1; }
.tc-holo, .tc-glare { position:absolute !important; inset:0; border-radius:inherit; pointer-events:none; }
.tc-holo { z-index:0 !important; mix-blend-mode:color-dodge; opacity:.62;
  background-image:repeating-linear-gradient(115deg, #ff3d6e 0%, #ffd23d 7%, #3dffb0 14%, #3db8ff 21%, #b05cff 28%, #ff3d6e 35%);
  background-size:260% 260%; background-position:var(--px) var(--py); filter:brightness(.5) contrast(1.4) saturate(1.2); }
.tc-holo.prism { -webkit-mask-image:repeating-linear-gradient(115deg, #000 0 .9em, rgba(0,0,0,.3) 1.5em 2.6em, #000 3.2em); mask-image:repeating-linear-gradient(115deg, #000 0 .9em, rgba(0,0,0,.3) 1.5em 2.6em, #000 3.2em); }
.tc-holo.lattice { -webkit-mask-image:repeating-linear-gradient(45deg, #000 0 .3em, transparent .3em .62em), repeating-linear-gradient(-45deg, #000 0 .3em, transparent .3em .62em); mask-image:repeating-linear-gradient(45deg, #000 0 .3em, rgba(0,0,0,.25) .3em .62em), repeating-linear-gradient(-45deg, #000 0 .3em, rgba(0,0,0,.25) .3em .62em); -webkit-mask-composite:source-in; mask-composite:intersect; }
.tc-holo.stardust { -webkit-mask-image:radial-gradient(circle at 30% 30%, #000 0 .1em, rgba(0,0,0,.3) .16em), radial-gradient(circle at 70% 65%, #000 0 .07em, rgba(0,0,0,.3) .12em); mask-image:radial-gradient(circle at 30% 30%, #000 0 .1em, rgba(0,0,0,.3) .16em), radial-gradient(circle at 70% 65%, #000 0 .07em, rgba(0,0,0,.3) .12em); -webkit-mask-size:.75em .75em, .5em .5em; mask-size:.75em .75em, .5em .5em; }
.tc-glare { z-index:3 !important; mix-blend-mode:soft-light; background:radial-gradient(circle at var(--px) var(--py), rgba(255,255,255,.75), rgba(255,255,255,.12) 32%, rgba(0,0,0,.25) 75%); }
.tc-plate { background:linear-gradient(#f6eedd, #dccfb3); border-radius:.55em; box-shadow:0 0 0 1px rgba(0,0,0,.55), 0 .12em 0 rgba(255,255,255,.5) inset, 0 .25em .6em rgba(0,0,0,.4); }
.tc-title { display:flex; align-items:center; justify-content:space-between; padding:.3em .4em .3em .8em; border-radius:999px; }
.tc-title b { font:600 1.5em/1.1 var(--display, Georgia, serif); letter-spacing:.01em; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.tc-dial { flex:none; display:grid; place-items:center; width:3.3em; height:3.3em; margin:-.5em 0; border-radius:50%; font:700 .82em/1 ui-monospace, Menlo, monospace; color:#ffe9c4; text-align:center;
  background:radial-gradient(circle at 35% 30%, hsl(var(--h) 45% 42%), hsl(var(--h) 50% 14%)); box-shadow:0 0 0 .14em #1a1712, 0 0 0 .26em #cbb26a, 0 .2em .5em rgba(0,0,0,.5); }
.tc-dial small { display:block; font-size:.62em; opacity:.75; letter-spacing:.08em; margin-top:.15em; }
.tc-art { aspect-ratio:7/5; flex:none; border-radius:.5em; overflow:hidden; background:#000; box-shadow:0 0 0 1px #000, 0 0 0 .16em rgba(215,190,120,.85), 0 .3em .8em rgba(0,0,0,.55); }
.tc-art canvas, .tc-art .tc-bot { position:absolute; left:-6%; top:-6%; width:112%; height:112%; transform:translate3d(calc(var(--tx) * var(--d) * -1px), calc(var(--ty) * var(--d) * -1px), 0); will-change:transform; }
.tc-bot img { position:absolute; left:50%; bottom:11.5%; height:76%; max-width:86%; object-fit:contain; object-position:bottom; transform:translateX(-50%); filter:drop-shadow(0 .3em .5em rgba(0,0,0,.45)); }
.tc-artfoil { position:absolute; inset:0; pointer-events:none; mix-blend-mode:color-dodge; opacity:var(--foil, .22);
  background-image:repeating-linear-gradient(115deg, #ff3d6e 0%, #ffd23d 7%, #3dffb0 14%, #3db8ff 21%, #b05cff 28%, #ff3d6e 35%); background-size:300% 300%; background-position:var(--px) var(--py); filter:brightness(.6) contrast(1.4);
  -webkit-mask-image:linear-gradient(115deg, transparent 20%, #000 45%, transparent 70%); mask-image:linear-gradient(115deg, transparent 20%, #000 45%, transparent 70%); -webkit-mask-size:250% 250%; mask-size:250% 250%; -webkit-mask-position:var(--px) var(--py); mask-position:var(--px) var(--py); }
.tc-type { display:flex; justify-content:space-between; align-items:center; gap:.6em; padding:.34em .8em; border-radius:999px; font-weight:650; font-size:.95em; white-space:nowrap; }
.tc-type span:last-child { font-weight:500; opacity:.7; font-size:.9em; overflow:hidden; text-overflow:ellipsis; }
.tc-text { flex:1; min-height:0; overflow:hidden; padding:.6em .85em; font-size:.88em; line-height:1.3; display:flex; flex-direction:column; gap:.4em;
  background:linear-gradient(#f4ecda, #e4d8bd); }
.tc-text p { margin:0; } .tc-text b { font-weight:700; }
.tc-text .flavour { margin-top:auto; padding-top:.4em; border-top:1px solid rgba(0,0,0,.18); font:italic 400 .98em/1.3 var(--display, Georgia, serif); opacity:.85; }
.tc-foot { display:flex; justify-content:space-between; gap:1em; white-space:nowrap; color:rgba(255,255,255,.72); font:500 .68em/1 ui-monospace, Menlo, monospace; letter-spacing:.06em; padding:0 .4em; text-transform:uppercase; }
.card-tools { display:flex; gap:10px; flex-wrap:wrap; justify-content:center; }
.card-tools button { font:inherit; cursor:pointer; border-radius:999px; border:1px solid rgba(255,255,255,.22); background:rgba(20,22,28,.8); color:#f1ece2; padding:8px 16px; }
.card-tools button:hover { border-color:rgba(255,255,255,.5); }
@media (prefers-reduced-motion: reduce) { .tcard { transform:none; } }
`;
const FLAVOUR = {
  radio: 'It has never said a word of its own. It has said millions of other people\'s.',
  scrap: 'Built from what was left over. Speaks the same way.',
  armour: 'Factory fresh, and already quoting the dead.',
  dome: 'Small, round, and word for word.',
};
const BODY = { radio: 'Radio', scrap: 'Scrap', armour: 'Armour', dome: 'Dome' };

function hueOf([r, g, b]) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn || 1;
  const h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return Math.round((h * 60 + 360) % 360);
}
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

/** What a seed is called: a station call sign, a frequency and a foil. */
export function identity(seed) {
  const r = rng((seed >>> 0) ^ 0xca4d), letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const call = (r() < 0.5 ? 'K' : 'W') + [0, 0, 0].map(() => letters[Math.floor(r() * letters.length)]).join('');
  return { call, freq: (88.1 + Math.floor(r() * 100) * 0.2).toFixed(1), foil: FOILS[Math.floor(r() * FOILS.length)] };
}
/** One flat picture of a robot (a cut-out canvas) standing in its world, w pixels wide, 7:5. */
export function scene(key, seed, cut, w = 560) {
  const c = document.createElement('canvas'); c.width = w; c.height = Math.round(w * 5 / 7);
  const g = c.getContext('2d'), world = paintWorld(key, seed), sh = LW * 5 / 7, sy = (LH - sh) * 0.7;
  const put = (l) => g.drawImage(l, 0, sy, LW, sh, 0, 0, c.width, c.height);
  world.layers.forEach(put);
  if (cut) { const h = c.height * 0.8, bw = Math.min(c.width * 0.86, cut.width * h / cut.height), bh = bw * cut.height / cut.width; g.drawImage(cut, (c.width - bw) / 2, c.height * 0.9 - bh, bw, bh); }
  put(world.front);
  return c;
}
/** Show the card for this robot. `robot` is the live robot (robot.js); `spec` is what /api/robot returned. */
export function openCard({ robot, spec, fixed = false }) {
  if (!document.getElementById('card-css')) { const st = el('style'); st.id = 'card-css'; st.textContent = CSS; document.head.append(st); }
  const seed = (spec.seed || 1) >>> 0, { call, freq, foil } = identity(seed);
  let world = null; if (!fixed) try { world = localStorage.getItem(WORLD_KEY); } catch {}
  if (!PAINT[world]) world = worldFor(seed);

  const veil = el('div', 'card-veil'); veil.setAttribute('role', 'dialog'); veil.setAttribute('aria-label', "Remy's card");
  const card = el('div', 'tcard'); card.style.setProperty('--h', hueOf(robot.palette?.[0] || [90, 140, 220]));
  const holo = el('div', 'tc-holo ' + foil.key), glare = el('div', 'tc-glare');
  const title = el('div', 'tc-plate tc-title'); title.append(el('b', null, 'Remy ' + call));
  const dial = el('div', 'tc-dial'); dial.append(freq, el('small', null, 'FM')); title.append(dial);
  const art = el('div', 'tc-art');
  const type = el('div', 'tc-plate tc-type'), typeWorld = el('span');
  type.append(el('span', null, 'Talking Machine · ' + (BODY[robot.style] || 'Robot')), typeWorld);
  const text = el('div', 'tc-plate tc-text');
  const line = (label, body) => { const p = el('p'); p.append(el('b', null, label + ' '), body); return p; };
  const voices = (spec.gears || []).map(g => g.name), taught = spec.taught || [];
  text.append(line('Splice.', 'Speaks only in snippets of old recordings.'));
  text.append(line('Voices.', voices.length ? voices.slice(0, 2).join(', ') + (voices.length > 2 ? ` and ${voices.length - 2} more` : '') + '.' : 'None yet. Ask it something and it will find some.'));
  if (taught.length) text.append(line('Taught.', taught.slice(0, 4).join(', ') + '.'));
  text.append(el('p', 'flavour', FLAVOUR[robot.style] || FLAVOUR.radio));
  const foot = el('div', 'tc-foot'); foot.append(el('span', null, `No. ${String(seed % 10000).padStart(4, '0')} · ${foil.name} foil`), el('span', null, `${voices.length} voices · ${taught.length} taught`));
  card.append(holo, title, art, type, text, foot, glare);

  // the robot alone, on a clear background
  const bot = el('div', 'tc-bot'); bot.style.setProperty('--d', 13);
  const img = el('img'); img.alt = ''; img.draggable = false; bot.append(img);
  try { img.src = robot.cutout().toDataURL('image/png'); } catch (e) { console.warn('card cutout', e); }
  function setWorld(key) {
    world = key;
    const w = paintWorld(key, seed), depth = [2, 5, 8, 11];
    w.layers.forEach((c, i) => c.style.setProperty('--d', depth[i])); w.front.style.setProperty('--d', 18);
    const artFoil = el('div', 'tc-artfoil'); art.style.setProperty('--foil', key === 'prism' ? 0.6 : 0.22);
    art.replaceChildren(...w.layers, bot, w.front, artFoil);
    typeWorld.textContent = WORLDS.find(x => x.key === key).name;
  }
  setWorld(world);

  const tools = el('div', 'card-tools');
  const next = el('button', null, 'Change scene'), close = el('button', null, 'Close');
  next.onclick = (e) => { e.stopPropagation(); const i = WORLDS.findIndex(x => x.key === world); setWorld(WORLDS[(i + 1) % WORLDS.length].key); if (!fixed) try { localStorage.setItem(WORLD_KEY, world); } catch {} };
  tools.append(next, close);
  veil.append(card, tools); document.body.append(veil);
  requestAnimationFrame(() => veil.classList.add('on'));

  // tilt: follow the pointer; with no pointer, sway gently so the foil keeps moving
  let tx = 0, ty = 0, gx = 0, gy = 0, last = -1e9, raf = 0;
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const onMove = (e) => {
    const b = card.getBoundingClientRect();
    gx = Math.max(-1, Math.min(1, (e.clientX - (b.left + b.width / 2)) / (b.width * 0.6)));
    gy = Math.max(-1, Math.min(1, (e.clientY - (b.top + b.height / 2)) / (b.height * 0.6)));
    last = performance.now();
  };
  veil.addEventListener('pointermove', onMove); veil.addEventListener('pointerdown', onMove);
  function tick(now) {
    if (now - last > 2200 && !still) { gx = Math.sin(now / 1300) * 0.7; gy = Math.cos(now / 1700) * 0.45; }
    tx += (gx - tx) * 0.09; ty += (gy - ty) * 0.09;
    card.style.setProperty('--tx', tx.toFixed(4)); card.style.setProperty('--ty', ty.toFixed(4));
    card.style.setProperty('--px', (50 + tx * 50).toFixed(2) + '%'); card.style.setProperty('--py', (50 + ty * 50).toFixed(2) + '%');
    raf = requestAnimationFrame(tick);
  }
  raf = requestAnimationFrame(tick);

  function shut() { cancelAnimationFrame(raf); removeEventListener('keydown', onKey); veil.classList.remove('on'); setTimeout(() => veil.remove(), 260); }
  function onKey(e) { if (e.key === 'Escape') shut(); }
  addEventListener('keydown', onKey);
  close.onclick = shut;
  veil.addEventListener('click', (e) => { if (e.target === veil) shut(); });
  return { close: shut, setWorld };
}
