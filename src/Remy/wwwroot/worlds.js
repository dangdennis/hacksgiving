// The worlds Remy stands in: deep space, the Moon, mountains, red rock, open ocean, a neon city
// and a holographic one. Each is painted here, on canvases, in layers (sky, far, middle, ground,
// and weather in front of the robot); robot.js hangs the layers behind the robot and slides them
// by different amounts as the view turns, which gives depth. Everything is seeded, so a robot's
// world is the same on every visit.

let LW = 880; const LH = 660;   // each layer, in pixels; the width follows the stage's shape
let shadows = true;
let S = 1;   // how finely the layers are painted (phones paint smaller ones)

export const WORLDS = [
  { key: 'nebula', name: 'Deep space' }, { key: 'lunar', name: 'Lunar' }, { key: 'alpine', name: 'Alpine' },
  { key: 'canyon', name: 'Red rock' }, { key: 'ocean', name: 'Open ocean' }, { key: 'neon', name: 'Neon city' },
  { key: 'prism', name: 'Holo foil' }, { key: 'reef', name: 'Underwater' }, { key: 'volcano', name: 'Volcano' },
  { key: 'storm', name: 'Storm' }, { key: 'dunes', name: 'Desert night' }, { key: 'workshop', name: 'Workshop' }];

function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/** One painted layer. `fx` says how robot.js moves it: scroll [x, y] (widths a second; the layer must tile),
 *  bob [x, y, speed], pulse [depth, speed] of its brightness, hue (colour cycling speed), breathe (slow swell),
 *  voice (brightens with Remy's voice), flash (lit by lightning), bolt (only seen in a lightning flash). */
function layer(draw, fx = null) { const c = document.createElement('canvas'); c.width = Math.round(LW * S); c.height = Math.round(LH * S); const g = c.getContext('2d', { willReadFrequently: true }); g.scale(S, S); draw(g); nocturne(g); c.fx = fx; return c; }
/** The house look: light on black. A painted layer keeps its shapes, but only its brightest parts stay lit, in strong colour. */
function nocturne(g) {
  g.setTransform(1, 0, 0, 1, 0, 0);
  const img = g.getImageData(0, 0, g.canvas.width, g.canvas.height), d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    if (!d[i + 3]) continue;
    const r = d[i], gr = d[i + 1], b = d[i + 2], l = (r * 0.299 + gr * 0.587 + b * 0.114) / 255;
    if (l <= 0) continue;
    // dark stays dark (a steep curve), and what is lit keeps its colour, pushed further from grey
    const v = Math.pow(l, 2.1), k = v / l, sat = 1.9, L = l * 255;
    d[i] = Math.max(0, Math.min(255, (L + (r - L) * sat) * k)); d[i + 1] = Math.max(0, Math.min(255, (L + (gr - L) * sat) * k)); d[i + 2] = Math.max(0, Math.min(255, (L + (b - L) * sat) * k));
  }
  g.putImageData(img, 0, 0);
}
/** Draw the same thing three times, a layer's width apart, so the layer can scroll sideways without a seam. */
function tiled(g, seed, draw) { for (const dx of [-LW, 0, LW]) { g.save(); g.translate(dx, 0); draw(rng(seed)); g.restore(); } }
const drift = (seed, y0, y1, rgb, alpha, speed = 0.006, n = 5) => layer(g => tiled(g, seed, r => clouds(g, r, n, y0, y1, rgb, alpha)), { scroll: [speed, 0] });
const twinkle = (seed, n = 46, maxY = LH * 0.6) => layer(g => { const r = rng(seed); for (let i = 0; i < n; i++) sparkle(g, r() * LW, r() * maxY, 2 + r() * 5, '#fff', 0.5 + r() * 0.5); }, { pulse: [0.75, 1.1] });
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
  if (!shadows) return;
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
        }, { breathe: 0.035, voice: 0.5 }),
        twinkle(11, 40, LH * 0.75),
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
        twinkle(12, 50, LH * 0.6),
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
          clouds(g, r, 3, LH * 0.12, LH * 0.5, '255,225,215', 0.3);
        }, { flash: 0.4 }),
        drift(21, LH * 0.1, LH * 0.45, '255,225,215', 0.34),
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
          clouds(g, r, 2, LH * 0.2, LH * 0.5, '255,170,140', 0.3);
        }, { flash: 0.4 }),
        drift(22, LH * 0.14, LH * 0.48, '255,170,140', 0.3, 0.004),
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
          clouds(g, r, 3, LH * 0.1, LH * 0.46, '255,215,200', 0.36);
        }, { flash: 0.4 }),
        drift(23, LH * 0.08, LH * 0.42, '255,215,200', 0.36, 0.008),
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
          for (let i = 0; i < 9; i++) {
            const t = (i + 0.5) / 9, y = hz + 20 + t * t * (LH - hz), k = 2 + (i % 3), ph = i * 1.7;
            g.strokeStyle = `rgba(255,255,255,${0.14 + t * 0.22})`; g.lineWidth = 1.2 + t * 2.6; g.beginPath();
            for (let x = 0; x <= LW; x += 10) g.lineTo(x, y + Math.sin(x / LW * Math.PI * 2 * k + ph) * (2 + t * 8));
            g.stroke();
          }
        }, { scroll: [0.018, 0], bob: [0, 0.006, 0.9] }),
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
        layer(g => {
          const rr = rng(31);
          for (let i = 0; i < 16; i++) { const x = 30 + rr() * (LW - 60), y = LH * (0.2 + (i % 3) * 0.13) + rr() * 20, c = i % 2 ? '49,245,255' : '255,62,200'; glow(g, x, y, 9, c, 0.9); g.fillStyle = '#fff'; g.fillRect(x - 5, y - 1, 10, 2); glow(g, x + (i % 2 ? 14 : -14), y, 5, '255,60,60', 0.8); }
        }, { scroll: [0.035, 0], voice: 0.6 }),
        layer(g => { towers(g, LH * 0.84, 150, 400, '#140a2e', 0.42); }, { voice: 0.7 }),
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
        }, { hue: 0.05, voice: 0.5 }),
        layer(g => {
          g.globalCompositeOperation = 'lighter';
          for (let i = 0; i < 9; i++) { g.strokeStyle = `hsla(${(i * 42 + 180) % 360},95%,65%,${0.5 - i * 0.04})`; g.lineWidth = 2 + (i % 3) * 2; g.beginPath(); g.arc(LW / 2, LH * 0.47, 120 + i * 34, 0, 7); g.stroke(); }
          for (let i = 0; i < 14; i++) { const a = r() * 7; g.save(); g.translate(LW / 2, LH * 0.47); g.rotate(a); g.fillStyle = lin(g, 0, 520, [[0, 'rgba(255,255,255,.22)'], [1, 'rgba(255,255,255,0)']]); g.beginPath(); g.moveTo(-3, 90); g.lineTo(3, 90); g.lineTo(16, 520); g.lineTo(-16, 520); g.fill(); g.restore(); }
        }, { hue: -0.08, voice: 0.9, pulse: [0.25, 0.7] }),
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
  reef(r) {
    return {
      layers: [
        layer(g => {
          sky(g, [[0, '#1596b4'], [0.4, '#0a5f86'], [1, '#021a2e']]);
          g.globalCompositeOperation = 'lighter';
          for (let i = 0; i < 9; i++) { const x = r() * LW, w = 30 + r() * 80; g.fillStyle = lin(g, 0, LH * 0.85, [[0, 'rgba(190,255,250,.22)'], [1, 'rgba(190,255,250,0)']]); g.beginPath(); g.moveTo(x, 0); g.lineTo(x + w, 0); g.lineTo(x + w * 2.2 - 140, LH * 0.85); g.lineTo(x - 140, LH * 0.85); g.fill(); }
        }, { pulse: [0.12, 0.6] }),
        layer(g => { ridge(g, r, LH * 0.62, 60, 0.6, lin(g, LH * 0.5, LH, [[0, '#0d5778'], [1, '#063049']])); }),
        layer(g => tiled(g, 41, rr => {
          for (let i = 0; i < 16; i++) { const x = rr() * LW, y = LH * (0.2 + rr() * 0.45), sz = 6 + rr() * 9; g.fillStyle = `rgba(${i % 3 ? '10,40,60' : '255,170,90'},.85)`; g.beginPath(); g.ellipse(x, y, sz * 1.7, sz * 0.7, 0, 0, 7); g.fill(); g.beginPath(); g.moveTo(x + sz * 1.4, y); g.lineTo(x + sz * 2.5, y - sz * 0.8); g.lineTo(x + sz * 2.5, y + sz * 0.8); g.fill(); }
        }), { scroll: [-0.02, 0], bob: [0, 0.01, 0.5] }),
        layer(g => {
          for (let i = 0; i < 26; i++) {
            const side = i % 2 ? 1 : -1, x = LW / 2 + side * (LW * 0.16 + r() * LW * 0.36), h = 90 + r() * 200, ph = r() * 7;
            g.strokeStyle = ['#0c6b4f', '#128a5c', '#0a4f5c'][i % 3]; g.lineWidth = 5 + r() * 7; g.lineCap = 'round'; g.beginPath();
            for (let k = 0; k <= 12; k++) g.lineTo(x + Math.sin(k * 0.7 + ph) * 12, LH * 0.88 - k / 12 * h);
            g.stroke();
          }
          for (let i = 0; i < 10; i++) { const side = i % 2 ? 1 : -1, x = LW / 2 + side * (LW * 0.2 + r() * LW * 0.3), c = ['#ff6f91', '#ffb347', '#c86bff'][i % 3]; for (let b = 0; b < 6; b++) { g.strokeStyle = c; g.lineWidth = 6; g.lineCap = 'round'; g.beginPath(); g.moveTo(x, LH * 0.87); g.quadraticCurveTo(x + (b - 2.5) * 16, LH * 0.8, x + (b - 2.5) * 22, LH * (0.74 + r() * 0.04)); g.stroke(); } }
        }, { bob: [0.004, 0, 0.7] }),
        layer(g => {
          const top = ridge(g, r, LH * 0.845, 8, 0.45, lin(g, LH * 0.8, LH, [[0, '#c9b98a'], [1, '#3d4a4f']]));
          edge(g, top, '#e8fff8', 1.5, 0.5);
          for (let i = 0; i < 12; i++) rock(g, r, r() * LW, LH * (0.88 + r() * 0.1), 5 + r() * 12, '#27414b');
          shadow(g);
        })],
      front: layer(g => { g.strokeStyle = 'rgba(220,255,255,.7)'; g.lineWidth = 1.5; for (let i = 0; i < 40; i++) { g.beginPath(); g.arc(r() * LW, r() * LH, 2 + r() * 7, 0, 7); g.stroke(); } }),
    };
  },
  volcano(r) {
    const cx = LW * 0.3, top = LH * 0.3;
    return {
      layers: [
        layer(g => { sky(g, [[0, '#0c0508'], [0.5, '#3a0d10'], [0.78, '#a3301a'], [1, '#a3301a']]); stars(g, r, 40, LH * 0.25); glow(g, cx, top, 320, '255,110,40', 0.55); }, { flash: 0.5, pulse: [0.12, 0.8] }),
        layer(g => tiled(g, 51, rr => { for (let i = 0; i < 12; i++) glow(g, rr() * LW, LH * (0.05 + rr() * 0.3), 60 + rr() * 110, '35,22,24', 0.55); }), { scroll: [0.007, 0] }),
        layer(g => {
          g.beginPath(); g.moveTo(cx - LH * 0.62, LH * 0.82); g.lineTo(cx - 46, top); for (let k = 0; k <= 6; k++) g.lineTo(cx - 46 + k * 15.3, top + (k % 2 ? 9 : 0)); g.lineTo(cx + LH * 0.62, LH * 0.82); g.closePath();
          g.fillStyle = lin(g, top, LH * 0.82, [[0, '#2a1416'], [1, '#12090c']]); g.fill();
          g.globalCompositeOperation = 'lighter'; glow(g, cx, top - 4, 70, '255,160,60', 1);
          for (let i = 0; i < 5; i++) { let x = cx - 30 + i * 15, y = top + 6; g.strokeStyle = 'rgba(255,120,30,.9)'; g.lineWidth = 3 + r() * 3; g.shadowColor = '#ff5a1a'; g.shadowBlur = 14; g.beginPath(); g.moveTo(x, y); for (let k = 0; k < 9; k++) { x += (i - 2) * 9 + (r() - 0.5) * 22; y += 24 + r() * 16; g.lineTo(x, y); } g.stroke(); }
          g.shadowBlur = 0;
        }, { voice: 0.8, pulse: [0.2, 1.3] }),
        layer(g => {
          const t = ridge(g, r, LH * 0.74, 34, 0.62, lin(g, LH * 0.66, LH, [[0, '#1c0d10'], [1, '#080405']]));
          edge(g, t, '#ff7a3d', 2, 0.55);
        }),
        layer(g => {
          const t = ridge(g, r, LH * 0.84, 8, 0.5, lin(g, LH * 0.8, LH, [[0, '#231416'], [1, '#050203']]));
          g.shadowColor = '#ff5a1a'; g.shadowBlur = 12; g.strokeStyle = '#ffae4a'; g.lineWidth = 2.5;
          for (let i = 0; i < 12; i++) { let x = r() * LW, y = LH * (0.86 + r() * 0.1); g.beginPath(); g.moveTo(x, y); for (let k = 0; k < 5; k++) { x += (r() - 0.5) * 70; y += (r() - 0.3) * 14; g.lineTo(x, y); } g.stroke(); }
          g.shadowBlur = 0; edge(g, t, '#ff9a4a', 1.5, 0.6); shadow(g);
        }, { voice: 0.5 })],
      front: layer(g => { for (let i = 0; i < 60; i++) glow(g, r() * LW, r() * LH, 1.5 + r() * 4, '255,150,60', 0.9); }),
    };
  },
  storm(r) {
    return {
      layers: [
        layer(g => { sky(g, [[0, '#0b0f18'], [0.55, '#27313f'], [0.8, '#4a5560'], [1, '#4a5560']]); for (let i = 0; i < 14; i++) glow(g, r() * LW, LH * (0.05 + r() * 0.4), 90 + r() * 160, '14,18,26', 0.6); }, { flash: 1.6 }),
        layer(g => {
          // a fork of lightning: only seen in a flash
          g.strokeStyle = '#f4f8ff'; g.shadowColor = '#9db8ff'; g.shadowBlur = 22; g.lineJoin = 'round';
          for (const [x0, w] of [[LW * 0.24, 4], [LW * 0.8, 3]]) { let x = x0, y = 0; g.lineWidth = w; g.beginPath(); g.moveTo(x, y); while (y < LH * 0.7) { x += (r() - 0.5) * 60; y += 20 + r() * 34; g.lineTo(x, y); if (r() < 0.25) { g.moveTo(x, y); g.lineTo(x + (r() - 0.5) * 120, y + 50 + r() * 40); g.moveTo(x, y); } } g.stroke(); }
        }, { bolt: true }),
        layer(g => tiled(g, 61, rr => { for (let i = 0; i < 16; i++) glow(g, rr() * LW, LH * (0.02 + rr() * 0.36), 80 + rr() * 150, '20,25,36', 0.6); }), { scroll: [0.03, 0], flash: 0.9 }),
        layer(g => { ridge(g, r, LH * 0.66, 34, 0.5, lin(g, LH * 0.58, LH, [[0, '#2c3742'], [1, '#161c24']])); g.fillStyle = lin(g, LH * 0.5, LH * 0.85, [[0, 'rgba(120,135,150,0)'], [1, 'rgba(120,135,150,.4)']]); g.fillRect(0, 0, LW, LH); }, { flash: 0.5 }),
        layer(g => {
          ridge(g, r, LH * 0.76, 18, 0.5, lin(g, LH * 0.7, LH, [[0, '#141b20'], [1, '#090d10']]));
          const tree = (x, base, h, leanTo) => { g.strokeStyle = '#06090b'; g.lineCap = 'round'; const br = (x0, y0, len, a, w) => { if (w < 0.8) return; const x1 = x0 + Math.sin(a) * len, y1 = y0 - Math.cos(a) * len; g.lineWidth = w; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke(); br(x1, y1, len * 0.72, a - 0.5 + leanTo, w * 0.66); br(x1, y1, len * 0.7, a + 0.45 + leanTo, w * 0.62); }; br(x, base, h, leanTo, 9); };
          tree(LW * 0.14, LH * 0.8, 90, 0.16); tree(LW * 0.88, LH * 0.79, 70, 0.2);
        }),
        layer(g => {
          const t = ridge(g, r, LH * 0.84, 8, 0.45, lin(g, LH * 0.8, LH, [[0, '#1a2420'], [1, '#050807']]));
          g.strokeStyle = '#0c1410'; g.lineWidth = 2; for (let i = 0; i < 160; i++) { const [x, y] = t[Math.floor(r() * t.length)]; g.beginPath(); g.moveTo(x + (r() - 0.5) * 8, y + 4); g.lineTo(x + 8 + r() * 10, y - 8 - r() * 12); g.stroke(); }
          shadow(g, 0.7);
        }, { flash: 0.4 })],
      front: layer(g => { g.strokeStyle = 'rgba(200,220,255,.34)'; g.lineWidth = 1.3; for (let i = 0; i < 170; i++) { const x = r() * LW * 1.1, y = r() * LH, l = 22 + r() * 40; g.beginPath(); g.moveTo(x, y); g.lineTo(x - l * 0.3, y + l); g.stroke(); } }),
    };
  },
  dunes(r) {
    const dune = (g, y0, amp, k, ph, fill) => { g.beginPath(); g.moveTo(0, LH); for (let x = 0; x <= LW; x += 8) g.lineTo(x, y0 + Math.sin(x / LW * Math.PI * k + ph) * amp + Math.sin(x / LW * Math.PI * k * 2.3 + ph * 2) * amp * 0.3); g.lineTo(LW, LH); g.fillStyle = fill; g.fill(); };
    return {
      layers: [
        layer(g => {
          sky(g, [[0, '#050818'], [0.5, '#131c4a'], [0.78, '#2c5b78'], [1, '#2c5b78']]);
          g.save(); g.translate(LW * 0.5, LH * 0.2); g.rotate(-0.35); g.scale(1, 0.2); g.globalCompositeOperation = 'lighter'; for (let i = 0; i < 16; i++) glow(g, (r() - 0.5) * LW * 1.3, (r() - 0.5) * 300, 140 + r() * 160, i % 2 ? '120,140,255' : '255,200,230', 0.1); g.restore();
          stars(g, r, 340, LH * 0.7);
          const x = LW * 0.74, y = LH * 0.22; glow(g, x, y, 190, '220,230,255', 0.45); g.fillStyle = '#f4f1e4'; g.beginPath(); g.arc(x, y, 50, 0, 7); g.fill();
          for (let i = 0; i < 7; i++) { g.fillStyle = 'rgba(160,160,170,.4)'; g.beginPath(); g.arc(x + (r() - 0.5) * 60, y + (r() - 0.5) * 60, 4 + r() * 9, 0, 7); g.fill(); }
        }),
        twinkle(71, 50, LH * 0.55),
        layer(g => { dune(g, LH * 0.64, 26, 2.2, r() * 6, lin(g, LH * 0.58, LH, [[0, '#5d76a8'], [1, '#2a3a66']])); }),
        layer(g => {
          dune(g, LH * 0.73, 22, 3.1, r() * 6, lin(g, LH * 0.66, LH, [[0, '#33457a'], [1, '#141c3c']]));
          const cactus = (x, y, h) => { g.strokeStyle = '#0a1024'; g.lineCap = 'round'; g.lineWidth = h * 0.18; g.beginPath(); g.moveTo(x, y); g.lineTo(x, y - h); g.moveTo(x, y - h * 0.45); g.lineTo(x - h * 0.3, y - h * 0.45); g.lineTo(x - h * 0.3, y - h * 0.75); g.moveTo(x, y - h * 0.3); g.lineTo(x + h * 0.28, y - h * 0.3); g.lineTo(x + h * 0.28, y - h * 0.62); g.stroke(); };
          for (let i = 0; i < 7; i++) { const side = i % 2 ? 1 : -1; cactus(LW / 2 + side * (LW * 0.2 + r() * LW * 0.3), LH * (0.74 + r() * 0.04), 40 + r() * 50); }
        }),
        layer(g => { dune(g, LH * 0.845, 7, 4, r() * 6, lin(g, LH * 0.8, LH, [[0, '#3b4c7c'], [1, '#090d1f']])); g.fillStyle = 'rgba(190,210,255,.5)'; g.fillRect(0, LH * 0.838, LW, 1.5); shadow(g, 0.7); })],
      front: layer(g => { for (let i = 0; i < 44; i++) glow(g, r() * LW, LH * (0.5 + r() * 0.5), 1.5 + r() * 3.5, '210,220,255', 0.5); }),
    };
  },
  workshop(r) {
    return {
      layers: [
        layer(g => {
          sky(g, [[0, '#1c1612'], [0.8, '#3a2c22'], [1, '#3a2c22']]);
          g.strokeStyle = 'rgba(0,0,0,.28)'; g.lineWidth = 2; for (let y = 14; y < LH * 0.84; y += 30) { g.beginPath(); g.moveTo(0, y); g.lineTo(LW, y); g.stroke(); for (let x = (y / 30 % 2) * 34; x < LW; x += 68) { g.beginPath(); g.moveTo(x, y); g.lineTo(x, y + 30); g.stroke(); } }
          // a window with evening light
          const x = LW * 0.76, y = LH * 0.14, w = 150, h = 190; g.fillStyle = lin(g, y, y + h, [[0, '#28407a'], [1, '#f2a65e']]); g.fillRect(x, y, w, h); g.strokeStyle = '#120d0a'; g.lineWidth = 8; g.strokeRect(x, y, w, h); g.beginPath(); g.moveTo(x + w / 2, y); g.lineTo(x + w / 2, y + h); g.moveTo(x, y + h / 2); g.lineTo(x + w, y + h / 2); g.stroke();
          g.globalCompositeOperation = 'lighter'; g.fillStyle = lin(g, y, LH, [[0, 'rgba(255,200,140,.2)'], [1, 'rgba(255,200,140,0)']]); g.beginPath(); g.moveTo(x, y); g.lineTo(x + w, y); g.lineTo(x + w - 260, LH); g.lineTo(x - 420, LH); g.fill();
        }),
        layer(g => {
          for (const y of [LH * 0.24, LH * 0.44]) { g.fillStyle = '#17110d'; g.fillRect(0, y, LW * 0.42, 10); for (let x = 12; x < LW * 0.4;) { const w = 22 + r() * 46, h = 24 + r() * 60; g.fillStyle = ['#5a3d2a', '#2f4a52', '#6b2f2a', '#44402c'][Math.floor(r() * 4)]; g.fillRect(x, y - h, w, h); x += w + 6 + r() * 14; } }
          g.strokeStyle = '#0d0907'; g.lineWidth = 5; g.lineCap = 'round';
          for (let i = 0; i < 9; i++) { const x = LW * (0.46 + i * 0.03), y = LH * 0.2; g.beginPath(); g.moveTo(x, y); g.lineTo(x, y + 50 + r() * 60); g.stroke(); g.beginPath(); g.arc(x, y + 60 + r() * 50, 7 + r() * 8, 0, 7); g.stroke(); }
        }),
        layer(g => {
          for (const x of [LW * 0.16, LW * 0.5, LW * 0.86]) { g.strokeStyle = '#0a0705'; g.lineWidth = 3; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, LH * 0.16); g.stroke(); g.fillStyle = '#1a120d'; g.beginPath(); g.moveTo(x - 30, LH * 0.21); g.lineTo(x - 12, LH * 0.16); g.lineTo(x + 12, LH * 0.16); g.lineTo(x + 30, LH * 0.21); g.fill(); g.globalCompositeOperation = 'lighter'; glow(g, x, LH * 0.22, 150, '255,190,110', 0.5); glow(g, x, LH * 0.215, 18, '255,240,200', 1); g.globalCompositeOperation = 'source-over'; }
        }, { voice: 0.9, pulse: [0.1, 5] }),
        layer(g => {
          g.fillStyle = lin(g, LH * 0.66, LH * 0.86, [[0, '#4a3322'], [1, '#22160e']]); g.fillRect(0, LH * 0.68, LW * 0.3, LH); g.fillRect(LW * 0.72, LH * 0.7, LW * 0.3, LH);
          g.fillStyle = '#6b4a2f'; g.fillRect(0, LH * 0.67, LW * 0.31, 9); g.fillRect(LW * 0.71, LH * 0.69, LW * 0.3, 9);
          for (let i = 0; i < 8; i++) { const left = i % 2, x = left ? r() * LW * 0.26 : LW * 0.74 + r() * LW * 0.22, base = LH * (left ? 0.67 : 0.69), w = 20 + r() * 40, h = 18 + r() * 50; g.fillStyle = ['#7a2f2a', '#2e5560', '#8a6a2a', '#3c3c44'][i % 4]; g.fillRect(x, base - h, w, h); if (i % 3 === 0) glow(g, x + w / 2, base - h - 4, 10, '80,255,160', 0.9); }
        }),
        layer(g => {
          const y0 = LH * 0.835; g.fillStyle = lin(g, y0, LH, [[0, '#4b443d'], [1, '#14110f']]); g.fillRect(0, y0, LW, LH - y0);
          g.strokeStyle = 'rgba(0,0,0,.35)'; g.lineWidth = 1.5; for (let i = -14; i <= 14; i++) { g.beginPath(); g.moveTo(LW / 2 + i * 40, y0); g.lineTo(LW / 2 + i * 150, LH); g.stroke(); }
          for (let k = 1; k < 5; k++) { const y = y0 + (k / 5) ** 1.6 * (LH - y0); g.beginPath(); g.moveTo(0, y); g.lineTo(LW, y); g.stroke(); }
          shadow(g, 0.7);
        })],
      front: layer(g => { for (let i = 0; i < 46; i++) glow(g, r() * LW, r() * LH, 1.2 + r() * 3, '255,225,180', 0.45); }),
    };
  },
};

/** The layers of one world, back to front, for a seed. */
// rare skies: something extra overhead for the robots that rolled one
const EXTRAS = {
  aurora(g, r) {
    g.globalCompositeOperation = 'lighter';
    for (let band = 0; band < 3; band++) {
      const hue = [140, 170, 285][band], y0 = LH * (0.08 + band * 0.07), ph = r() * 7, f = Math.PI * 2 * (1 + band) / LW;   // whole waves across, so it can drift
      for (let x = 0; x < LW; x += 6) {
        const top = y0 + Math.sin(x * f + ph) * 40 + Math.sin(x * f * 2.7 + ph) * 14, len = 120 + Math.sin(x * f * 3 + ph * 2) * 50 + r() * 30;
        const gr = g.createLinearGradient(0, top, 0, top + len);
        gr.addColorStop(0, `hsla(${hue},95%,65%,0)`); gr.addColorStop(0.25, `hsla(${hue},95%,65%,.17)`); gr.addColorStop(1, `hsla(${hue + 40},95%,60%,0)`);
        g.fillStyle = gr; g.fillRect(x, top, 7, len);
      }
    }
  },
  comet(g, r) {
    const x = LW * (0.2 + r() * 0.25), y = LH * (0.14 + r() * 0.1), a = -0.5 - r() * 0.3, len = 300;
    g.globalCompositeOperation = 'lighter';
    g.save(); g.translate(x, y); g.rotate(a);
    for (const [w, rgb, al] of [[26, '120,200,255', 0.35], [12, '200,235,255', 0.6]]) {
      const gr = g.createLinearGradient(0, 0, len, 0); gr.addColorStop(0, `rgba(${rgb},${al})`); gr.addColorStop(1, `rgba(${rgb},0)`);
      g.fillStyle = gr; g.beginPath(); g.moveTo(0, -w / 6); g.lineTo(len, -w); g.lineTo(len, w); g.lineTo(0, w / 6); g.fill();
    }
    g.restore(); glow(g, x, y, 46, '200,235,255', 0.9); glow(g, x, y, 12, '255,255,255', 1);
  },
  lanterns(g, r) {
    g.globalCompositeOperation = 'lighter';
    for (let i = 0; i < 9; i++) { const x = LW * (0.06 + r() * 0.88), y = LH * (0.08 + r() * 0.34), c = ['255,200,120', '120,255,220', '255,140,200'][i % 3]; glow(g, x, y, 46, c, 0.55); glow(g, x, y, 9, '255,255,255', 1); }
  },
  moons(g, r) {
    planet(g, LW * 0.36, LH * 0.13, 30, '#ffe7c2', '#8a5a3c', null, r);
    planet(g, LW * 0.44, LH * 0.2, 15, '#d9f0ff', '#3c5f8a', null, r);
  },
};

const SKY_FX = { aurora: { scroll: [0.005, 0], pulse: [0.3, 0.45], voice: 1 }, lanterns: { bob: [0, 0.012, 0.6], pulse: [0.2, 1.4], voice: 0.8 } };
const NO_SKY = { reef: true, workshop: true };   // no open sky: these get lanterns instead

/** The layers of one world, back to front, for a seed, painted to the stage's shape. */
export function paintWorld(key, seed, aspect = 4 / 3, shadow = true, opts = null) {
  LW = Math.round(LH * Math.max(0.7, Math.min(3.2, aspect))); shadows = shadow; S = opts?.scale || 1;
  const world = PAINT[key](rng((seed ^ 0x77a1) >>> 0)), extra = rarity(seed).sky;
  if (extra) world.layers.splice(1, 0, layer(g => EXTRAS[extra](g, rng((seed ^ 0x51f7) >>> 0)), SKY_FX[extra] || null));
  if (opts?.flat) {
    // one picture instead of a stack: far less for a phone to draw each frame (no sliding layers, no layer motion)
    const flat = document.createElement('canvas'); flat.width = world.layers[0].width; flat.height = world.layers[0].height;
    const g = flat.getContext('2d'); for (const l of world.layers) if (!l.fx?.bolt) g.drawImage(l, 0, 0);
    flat.fx = null; world.layers = [flat];
  }
  S = 1;
  return world;
}
/** How the weather in front drifts (texture widths and heights a second). */
export const MOTION = { nebula: [0.004, 0.002], lunar: [0.003, 0], alpine: [0.006, 0.035], canyon: [0.014, 0.002], ocean: [0.008, -0.006], neon: [-0.05, 0.55], prism: [0.004, 0.004],
  reef: [0.004, -0.05], volcano: [0.012, -0.07], storm: [-0.14, 0.95], dunes: [0.02, 0.002], workshop: [0.004, -0.006] };
/** Worlds with a sun, which follow the visitor's clock. */
export const DAYLIT = {};   // every world is a night scene now
/** How each world lights the robot: [colour, strength] for the main light, the two edge lights, and how much the surroundings light it. `cycle`: the edge lights run through the rainbow. */
export const LIGHTS = {
  nebula: { key: [0xcfd8ff, 1.2], rim: [0xff5ad0, 2.6], rim2: [0x4ad0ff, 1.5] }, lunar: { key: [0xffffff, 1.8], rim: [0x6fa8ff, 1.5], rim2: [0x9fb4d8, 0.4], env: 0.28 },
  alpine: { key: [0xffe2c0, 1.45], rim: [0x8fb4ff, 2.2], rim2: [0xffb37a, 1.2] }, canyon: { key: [0xffc890, 1.5], rim: [0xff7a3d, 2.6], rim2: [0xb04a8a, 1.1] },
  ocean: { key: [0xffe6c4, 1.4], rim: [0x6fd0ff, 2.3], rim2: [0xffb880, 1.2] }, neon: { key: [0xd8c8ff, 1.0], rim: [0xff3ec8, 3.2], rim2: [0x31f5ff, 2.4], env: 0.4 },
  prism: { key: [0xffffff, 1.2], rim: [0xff3d6e, 2.6], rim2: [0x3db8ff, 2.2], cycle: true }, reef: { key: [0xbff4ff, 1.1], rim: [0x2fd6c8, 2.6], rim2: [0x3a7bff, 1.5] },
  volcano: { key: [0xffb38a, 1.0], rim: [0xff4a1a, 3.2], rim2: [0xffa040, 1.7], env: 0.35 }, storm: { key: [0xb8c4d8, 0.9], rim: [0x7f9cff, 2.0], rim2: [0x5a6a88, 0.8], env: 0.4 },
  dunes: { key: [0xcfdcff, 1.0], rim: [0x7fb0ff, 2.3], rim2: [0xffc890, 0.7], env: 0.4 }, workshop: { key: [0xffd9a0, 1.5], rim: [0xffa040, 1.7], rim2: [0x6fb0ff, 0.9] } };
/** Ground that mirrors the robot (how strongly): wet streets, water, polished floors. */
export const REFLECT = { neon: 0.55, prism: 0.6, ocean: 0.35, storm: 0.3, workshop: 0.22 };

/** What a seed rolled. Rarity is kept gentle: about two robots in three get something. */
export function rarity(seed) {
  const r = rng((seed >>> 0) ^ 0x9e3779b9), x = r() * 100, pick = ['aurora', 'comet', 'moons'][Math.floor(r() * 3)];
  const sky = NO_SKY[worldFor(seed)] ? 'lanterns' : pick, perk = { aurora: 'aurora', comet: 'comet', moons: 'twin moons', lanterns: 'lanterns' }[sky];
  if (x < 6) return { key: 'mythic', name: 'Mythic', odds: '1 in 16', finish: 'molten', sky, perk: 'molten body' };
  if (x < 16) return { key: 'legendary', name: 'Legendary', odds: '1 in 10', finish: 'gold', sky, perk: 'gold body' };
  if (x < 34) return { key: 'rare', name: 'Rare', odds: '1 in 6', finish: 'chrome', sky, perk: 'chrome body' };
  if (x < 66) return { key: 'uncommon', name: 'Uncommon', odds: '1 in 3', finish: null, sky, perk };
  return { key: 'common', name: 'Common', odds: null, finish: null, sky: null, perk: null };
}
/** The extra a robot carries, which changes its outline: about three robots in four have one. */
export function kit(seed) {
  const x = rng((seed >>> 0) ^ 0x1b873593)();
  return x < 0.2 ? { key: 'drone', name: 'companion drone' } : x < 0.36 ? { key: 'jetpack', name: 'jetpack' } : x < 0.5 ? { key: 'halo', name: 'halo' }
    : x < 0.63 ? { key: 'cape', name: 'cable cape' } : x < 0.75 ? { key: 'pennant', name: 'pennant' } : null;
}
/** A robot's standing, from how many replies it has given: [level 0-3, name]. */
export function rank(replies = 0) { return replies >= 50 ? [3, 'Old hand'] : replies >= 20 ? [2, 'Veteran'] : replies >= 5 ? [1, 'Regular'] : [0, 'Newly built']; }
export function worldFor(seed) { return WORLDS[((seed >>> 0) % 7919) % WORLDS.length].key; }

/** What a seed is called: every robot is Remy, with its own number. */
export function identity(seed) { return { name: 'Remy No. ' + String((seed >>> 0) % 10000).padStart(4, '0') }; }
