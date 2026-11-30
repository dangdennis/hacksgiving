// Remy's robots: a procedural 3D robot per account, drawn with three.js, in four bodies
// you can switch between (the choice is kept in this browser):
//   radio: a machine built from 1930s audio gear. A walnut radio cabinet for a chest,
//          tape reels fanned behind the head, vacuum tubes on the shoulders, a VU meter,
//          and a tuning dial for a visor.
//   scrap: a battle-worn machine of mismatched, salvaged plates, with exposed cables,
//          one bare arm and a cracked eye that flickers.
//   armour: clean hard-edged plates in metallic paint, with a visored helmet.
//   dome:  the first Remy, round and enamelled, its gears under a glass dome on its head.
// A robot's seed chooses the body it is born with (different accounts start in different bodies).
// Every part maps to something real (see src/Remy/Robot.fs):
//   tape reels / gears     = recordings Remy has spoken from for you (size = how much);
//                            the one that is speaking spins and glows
//   tubes, VU meter, vents = the voice itself (they follow the live loudness)
//   bolts                  = words you taught Remy
//   plates, pistons, eyes  = Remy's sound gestures (transform, warble, glitch, scan...)
// Both bodies share one animation core: speaking (synced to the splicer's timeline),
// listening (leans in, follows your voice) and thinking (eyes or needle sweep, wheels turn).
// When idle (desktop only) it path-traces itself into a photoreal portrait
// (three-gpu-pathtracer, loaded lazily).
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Reflector } from 'three/addons/objects/Reflector.js';
import { paintWorld, worldFor, rarity, rank, kit, MOTION, DAYLIT, LIGHTS, REFLECT } from './worlds.js?v=8';

// wet streets, water and polished floors mirror the robot: only the robot (the painted world shows through), fading with distance
const MIRROR = {
  name: 'RemyMirror', uniforms: { color: { value: null }, tDiffuse: { value: null }, textureMatrix: { value: null }, strength: { value: 0.5 } },
  vertexShader: 'uniform mat4 textureMatrix; varying vec4 vUv; varying vec2 vP; void main() { vUv = textureMatrix * vec4(position, 1.0); vP = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: 'uniform sampler2D tDiffuse; uniform float strength; varying vec4 vUv; varying vec2 vP; void main() { vec4 base = texture2DProj(tDiffuse, vUv); float fade = 1.0 - smoothstep(0.9, 2.7, length(vP)); gl_FragColor = vec4(base.rgb, base.a * strength * fade); }',
};
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export const STYLES = [{ key: 'radio', name: 'Radio' }, { key: 'scrap', name: 'Scrap' }, { key: 'armour', name: 'Armour' }, { key: 'dome', name: 'Dome' }];
/** The body a robot is born with: its seed chooses, and it keeps it. */
export function styleFor(seed) { return STYLES[((seed >>> 0) % 9973) % STYLES.length].key; }

// ---------- seeded randomness ----------
function rng(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];

// ---------- textures, painted on a canvas (no image files) ----------
function canvasTexture(size, draw, colour = true) {
  const c = document.createElement('canvas'); c.width = c.height = size;
  draw(c.getContext('2d'), size);
  const t = new THREE.CanvasTexture(c);
  if (colour) t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8;   // stays sharp, not shimmery, at a slant
  return t;
}
/** Wood grain: long streaks of lighter and darker brown. */
function woodTexture(r, base, dark) {
  return canvasTexture(512, (g, s) => {
    g.fillStyle = base; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 110; i++) {
      const y = r() * s, wob = 4 + r() * 10;
      g.strokeStyle = r() < 0.6 ? dark : base; g.globalAlpha = 0.06 + r() * 0.16; g.lineWidth = 2 + r() * 5;
      g.beginPath(); g.moveTo(0, y);
      for (let x = 0; x <= s; x += 32) g.lineTo(x, y + Math.sin(x / 70 + i) * wob);
      g.stroke();
    }
    g.globalAlpha = 1;
  });
}
/** Speaker cloth: a fine weave. */
function clothTexture() {
  return canvasTexture(128, (g, s) => {
    g.fillStyle = '#b89a62'; g.fillRect(0, 0, s, s);
    for (let i = 0; i < s; i += 8) {             // a coarse, soft weave: fine lines shimmer when the robot moves
      g.fillStyle = 'rgba(60,40,15,.2)'; g.fillRect(i, 0, 2, s); g.fillRect(0, i, s, 2);
      g.fillStyle = 'rgba(255,240,200,.1)'; g.fillRect(i + 4, 0, 2, s);
    }
  });
}
/** A lit scale with tick marks: the tuning dial and the VU meter's face. */
function scaleTexture(kind) {
  return canvasTexture(512, (g, s) => {
    if (kind === 'dial') {
      g.fillStyle = '#2a1403'; g.fillRect(0, 0, s, s);
      g.fillStyle = '#ffb347';
      for (let i = 0; i <= 40; i++) { const x = 16 + i * (s - 32) / 40, tall = i % 5 === 0; g.fillRect(x - 1, tall ? s * 0.25 : s * 0.4, tall ? 3 : 2, tall ? s * 0.5 : s * 0.2); }
    } else {
      g.fillStyle = '#efe2bf'; g.fillRect(0, 0, s, s);
      g.lineWidth = 6; g.strokeStyle = '#2b2118'; g.beginPath(); g.arc(s / 2, s * 0.95, s * 0.62, Math.PI * 1.2, Math.PI * 1.62); g.stroke();
      g.strokeStyle = '#c0261c'; g.beginPath(); g.arc(s / 2, s * 0.95, s * 0.62, Math.PI * 1.62, Math.PI * 1.8); g.stroke();
      g.strokeStyle = '#2b2118'; g.lineWidth = 4;
      for (let i = 0; i <= 10; i++) { const a = Math.PI * (1.2 + 0.06 * i); g.beginPath(); g.moveTo(s / 2 + Math.cos(a) * s * 0.62, s * 0.95 + Math.sin(a) * s * 0.62); g.lineTo(s / 2 + Math.cos(a) * s * 0.7, s * 0.95 + Math.sin(a) * s * 0.7); g.stroke(); }
      g.fillStyle = '#2b2118'; g.font = `bold ${s * 0.11}px sans-serif`; g.textAlign = 'center'; g.fillText('VU', s / 2, s * 0.8);
    }
  });
}
/** Wear: scratches, chips and rust on a pale base (multiplied over a plate's colour). */
function wornTexture(r) {
  return canvasTexture(512, (g, s) => {
    g.fillStyle = '#d9d9d9'; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 26; i++) {                       // rust and grime patches, soft-edged
      const x = r() * s, y = r() * s, rad = 20 + r() * 90;
      const grad = g.createRadialGradient(x, y, 0, x, y, rad);
      const rust = r() < 0.6;
      grad.addColorStop(0, rust ? 'rgba(120,62,26,.3)' : 'rgba(30,30,34,.22)'); grad.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = grad; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
    }
    for (let i = 0; i < 90; i++) {                       // scratches down to bare metal (few and soft: fine detail shimmers)
      const x = r() * s, y = r() * s, len = 8 + r() * 70, a = r() * Math.PI;
      g.strokeStyle = r() < 0.6 ? 'rgba(255,255,255,.4)' : 'rgba(20,20,22,.35)'; g.lineWidth = 1.5 + r() * 2;
      g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * len, y + Math.sin(a) * len); g.stroke();
    }
    for (let i = 0; i < 26; i++) {                       // streaks running down from the top
      const x = r() * s, grad = g.createLinearGradient(0, 0, 0, s * (0.3 + r() * 0.5));
      grad.addColorStop(0, 'rgba(70,40,20,.3)'); grad.addColorStop(1, 'rgba(70,40,20,0)');
      g.fillStyle = grad; g.fillRect(x, 0, 1 + r() * 4, s);
    }
  });
}
/** Yellow and black hazard stripes. */
function hazardTexture() {
  return canvasTexture(128, (g, s) => {
    g.fillStyle = '#d9a514'; g.fillRect(0, 0, s, s);
    g.fillStyle = '#17171a';
    for (let i = -s; i < s * 2; i += 44) { g.beginPath(); g.moveTo(i, 0); g.lineTo(i + 22, 0); g.lineTo(i + 22 - s, s); g.lineTo(i - s, s); g.fill(); }
  });
}

// ---------- geometry helpers ----------
function gearShape(radius, teeth) {
  const s = new THREE.Shape(), depth = Math.min(0.06, radius * 0.18), inner = radius - depth;
  for (let i = 0; i < teeth; i++) {
    const a0 = (i / teeth) * Math.PI * 2, step = (Math.PI * 2) / teeth;
    const pts = [[inner, a0], [radius, a0 + step * 0.18], [radius, a0 + step * 0.5], [inner, a0 + step * 0.68]];
    pts.forEach(([rr, a], j) => { const x = Math.cos(a) * rr, y = Math.sin(a) * rr; (i === 0 && j === 0) ? s.moveTo(x, y) : s.lineTo(x, y); });
  }
  s.closePath();
  const hole = new THREE.Path(); hole.absarc(0, 0, radius * 0.22, 0, Math.PI * 2, true); s.holes.push(hole);
  for (let k = 0; k < 4 && radius > 0.16; k++) {     // spoke windows on bigger gears
    const a = (k / 4) * Math.PI * 2 + Math.PI / 4, cx = Math.cos(a) * radius * 0.55, cy = Math.sin(a) * radius * 0.55;
    const w = new THREE.Path(); w.absarc(cx, cy, radius * 0.16, 0, Math.PI * 2, true); s.holes.push(w);
  }
  return s;
}
/** A tape reel's flange: a disc with three windows. */
function flangeShape(radius, windows = 3) {
  const s = new THREE.Shape(); s.absarc(0, 0, radius, 0, Math.PI * 2, false);
  const hub = new THREE.Path(); hub.absarc(0, 0, radius * 0.1, 0, Math.PI * 2, true); s.holes.push(hub);
  for (let k = 0; k < windows; k++) {
    const a0 = (k / windows) * Math.PI * 2 + 0.25, a1 = a0 + Math.PI * 2 / windows - 0.5, w = new THREE.Path();
    w.absarc(0, 0, radius * 0.84, a0, a1, false); w.absarc(0, 0, radius * 0.4, a1, a0, true); w.closePath(); s.holes.push(w);
  }
  return s;
}

const MOODS = {
  curious: { eye: 0x7fe7ff, scaleY: 1.0, tilt: 0.18 },
  happy:   { eye: 0x9dffb0, scaleY: 0.55, tilt: 0.0 },
  shy:     { eye: 0xffb0d8, scaleY: 0.7, tilt: -0.1, look: -0.18 },
  proud:   { eye: 0xffd76a, scaleY: 0.9, tilt: 0.0, look: 0.12 },
  confused:{ eye: 0xc9a0ff, scaleY: 1.0, tilt: -0.22, odd: true },
  sleepy:  { eye: 0x8aa6ff, scaleY: 0.32, tilt: 0.05, look: -0.1 },
  excited: { eye: 0xffffff, scaleY: 1.2, tilt: 0.0 },
};

// One audio graph for the page: an <audio> element can only ever be wired to one
// AudioContext, and robots are rebuilt when you switch bodies or sign in.
const audioGraph = { ctx: null, nodes: new WeakMap() };

// Each body builds its meshes into `k.robot` and returns a rig: the standard moving
// parts the animation core drives, plus `extra(s)` for anything of its own.
//   head, eyes[] (userData.x = rest position), eyeMat, glowMat, light,
//   arms[] { side, pauldron, upper, fore }, pistons[], antenna, knobs[],
//   wheels: Map(recording id -> { mesh, mat, rad, spin, dir }), spinFrame?, sweepEyes, palette

// ---------- body 1: built from radio parts ----------
function buildRadio(k) {
  const { r, add, plate, spec, robot, t } = k;
  // This robot's own traits, drawn from its seed (t is a separate stream, so they never shift).
  const hue = t();
  const tone = pick(t, [['#5a3620', '#2c170b'], ['#6b2f1c', '#30120a'], ['#7a5a30', '#3d2a12'], ['#2f2622', '#120d0a'], ['#8a4526', '#3f190c'], ['#a98552', '#5f4421']]);   // walnut, mahogany, oak, ebony, cherry, maple
  const shellColour = pick(t, [0x1c1310, 0x3a1210, 0x12251c, 0x141c30, 0x2c2824, 0x4a3a1a]);   // bakelite: brown-black, oxblood, green, navy, grey, amber
  const metal = pick(t, [[0xc9a14a, 0.24], [0xd6dae0, 0.2], [0xc47a4f, 0.26], [0x8f96a3, 0.34]]);   // brass, chrome, copper, pewter
  const grille = pick(t, ['bars', 'rings', 'sun', 'slats']);
  const tubesPer = pick(t, [1, 2, 2, 3]);
  const topper = pick(t, ['handle', 'horn', 'lamp', 'none']);
  const eyeStyle = pick(t, ['slit', 'slit', 'round', 'bar']);
  const aerial = pick(t, ['whip', 'ears', 'loop']);
  const knobCount = pick(t, [1, 2, 2, 3]);
  const meterSide = pick(t, [-1, 1]);
  const reelWindows = pick(t, [3, 3, 4, 5]);
  const headScale = 1.12 + t() * 0.34;
  const woodMap = woodTexture(r, tone[0], tone[1]);
  const wood = new THREE.MeshPhysicalMaterial({ map: woodMap, metalness: 0, roughness: 0.42, clearcoat: 0.7, clearcoatRoughness: 0.25 });
  const bakelite = new THREE.MeshPhysicalMaterial({ color: shellColour, metalness: 0.1, roughness: 0.28, clearcoat: 1, clearcoatRoughness: 0.1 });
  const brass = new THREE.MeshStandardMaterial({ color: metal[0], metalness: 1, roughness: metal[1] });
  const enamel = new THREE.MeshPhysicalMaterial({ color: new THREE.Color().setHSL(hue, 0.5, 0.3), metalness: 0.3, roughness: 0.35, clearcoat: 1, clearcoatRoughness: 0.15 });
  const cream = new THREE.MeshStandardMaterial({ map: scaleTexture('vu'), roughness: 0.6 });
  const cloth = new THREE.MeshStandardMaterial({ map: clothTexture(), roughness: 0.95 });
  cloth.map.repeat.set(3, 3);
  const alu = new THREE.MeshStandardMaterial({ color: 0xa9aeb6, metalness: 0.9, roughness: 0.48 });
  const tapeMat = new THREE.MeshStandardMaterial({ color: 0x2a1a12, metalness: 0.3, roughness: 0.5 });
  const glass = new THREE.MeshPhysicalMaterial({ color: 0xffffff, metalness: 0, roughness: 0.03, transmission: 1, thickness: 0.03, ior: 1.45, transparent: true });
  const eyeMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: new THREE.Color(MOODS.curious.eye), emissiveIntensity: 0, side: THREE.DoubleSide });
  const glowMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: new THREE.Color(0xffa040), emissiveIntensity: 2 });
  const dialMat = new THREE.MeshStandardMaterial({ color: 0x120a02, emissive: 0xffffff, emissiveMap: scaleTexture('dial'), emissiveIntensity: 1.3 });
  const red = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xff3a2a, emissiveIntensity: 2.2 });

  // plinth: a turned wooden base with a brass band and a lit ring
  add(new THREE.CylinderGeometry(1.1, 1.2, 0.1, pick(t, [48, 48, 8, 12])), wood).position.y = 0.05;
  const band = add(new THREE.TorusGeometry(1.12, 0.018, 8, 64), brass); band.rotation.x = Math.PI / 2; band.position.y = 0.09;
  const ring = add(new THREE.TorusGeometry(0.96, 0.012, 8, 64), glowMat, robot, false); ring.rotation.x = Math.PI / 2; ring.position.y = 0.105;

  // pelvis and waist
  plate(0.72, 0.28, 0.5, bakelite, robot, [0, 0.25, 0]);
  plate(0.3, 0.3, 0.14, enamel, robot, [0, 0.25, 0.26], [-0.15, 0, 0]);
  for (const side of [-1, 1]) plate(0.3, 0.36, 0.5, enamel, robot, [side * 0.45, 0.27, 0], [0, 0, side * 0.28]);
  [0.47, 0.585, 0.7].forEach((y, i) => plate(0.6 - i * 0.03, 0.1, 0.42 - i * 0.02, i === 1 ? brass : bakelite, robot, [0, y, 0]));
  for (const side of [-1, 1]) { const strut = add(new THREE.CylinderGeometry(0.028, 0.028, 0.42, 10), brass); strut.position.set(side * 0.36, 0.58, 0.05); strut.rotation.z = side * -0.22; }

  // chest: a cathedral radio cabinet, arched on top
  // the cabinet's own proportions: wide and low, tall and narrow, a steep arch or a shallow one
  const cw = 1.28 + t() * 0.44, hs = 0.4 + t() * 0.2, ha = 0.2 + t() * 0.28, D = 0.7, y0 = 0.76, front = D / 2 + 0.035;
  const cabH = hs + ha;
  const outline = new THREE.Shape();
  outline.moveTo(-cw / 2, 0); outline.lineTo(cw / 2, 0); outline.lineTo(cw / 2, hs); outline.absellipse(0, hs, cw / 2, ha, 0, Math.PI, false, 0); outline.closePath();
  const cabinet = new THREE.ExtrudeGeometry(outline, { depth: D, bevelEnabled: true, bevelThickness: 0.035, bevelSize: 0.035, bevelSegments: 3, curveSegments: 24 });
  cabinet.translate(0, 0, -D / 2);
  add(cabinet, wood).position.y = y0;
  // a brass arch around the face
  const arch = add(new THREE.TorusGeometry(1, 0.016, 8, 48, Math.PI), brass); arch.scale.set((cw / 2 - 0.07), ha - 0.06, 1); arch.position.set(0, y0 + hs, front);
  // the speaker: cloth behind brass fretwork
  const gr = Math.min(0.2 + t() * 0.1, cw * 0.2, (cabH - 0.32) * 0.5), gy = y0 + 0.3 + (cabH - 0.3) * 0.5;
  add(new THREE.CircleGeometry(gr, 48), cloth, robot, false).position.set(0, gy, front - 0.012);
  add(new THREE.TorusGeometry(gr + 0.015, 0.028, 12, 48), brass).position.set(0, gy, front);
  const chord = (d) => Math.sqrt(Math.max(0.0001, gr * gr - d * d)) * 2;
  if (grille === 'bars') {
    for (const f of [-0.62, -0.31, 0, 0.31, 0.62]) plate(0.018, chord(f * gr), 0.02, brass, robot, [f * gr, gy, front]);
    plate(gr * 2, 0.018, 0.02, brass, robot, [0, gy, front]);
  } else if (grille === 'slats') {
    for (const f of [-0.66, -0.33, 0, 0.33, 0.66]) plate(chord(f * gr), 0.018, 0.02, brass, robot, [0, gy + f * gr, front]);
  } else if (grille === 'rings') {
    for (const f of [0.66, 0.36]) add(new THREE.TorusGeometry(gr * f, 0.012, 8, 40), brass).position.set(0, gy, front);
    add(new THREE.CylinderGeometry(gr * 0.12, gr * 0.12, 0.03, 20), brass).rotateX(Math.PI / 2).position.set(0, gy, front);
  } else {
    for (let i = 0; i < 8; i++) plate(gr * 2, 0.014, 0.02, brass, robot, [0, gy, front], [0, 0, i * Math.PI / 8]);
    add(new THREE.CylinderGeometry(gr * 0.2, gr * 0.2, 0.03, 20), brass).rotateX(Math.PI / 2).position.set(0, gy, front + 0.004);
  }
  const speakerGlow = new THREE.PointLight(0xffb070, 0.25, 1.6); speakerGlow.position.set(0, gy, front + 0.25); robot.add(speakerGlow);
  // the VU meter and two knobs under it
  const vu = new THREE.Group(); vu.position.set(meterSide * cw * 0.21, y0 + 0.14, front); robot.add(vu);
  plate(0.5, 0.25, 0.03, bakelite, vu);
  const face = add(new THREE.PlaneGeometry(0.44, 0.19), cream, vu, false); face.position.z = 0.018;
  const needle = new THREE.Group(); needle.position.set(0, -0.085, 0.024); vu.add(needle);
  plate(0.008, 0.17, 0.004, red, needle, [0, 0.085, 0]);
  const knobR = knobCount === 3 ? 0.055 : 0.075;
  const chestKnobs = Array.from({ length: knobCount }, (_, i) => {
    const x = -meterSide * (0.1 + (cw * 0.5 - 0.22) * (knobCount === 1 ? 0.5 : i / (knobCount - 1)));
    const kn = add(new THREE.CylinderGeometry(knobR, knobR + 0.01, 0.07, 14), bakelite); kn.rotation.x = Math.PI / 2; kn.position.set(x, y0 + 0.14, front + 0.03);
    plate(0.012, 0.004, 0.06, brass, kn, [0, 0.037, -0.02]); return kn;
  });
  // taught-word bolts: brass nuts along the bottom of the cabinet
  (spec.taught || []).slice(0, 8).forEach((word, i) => {
    const nut = add(new THREE.CylinderGeometry(0.035, 0.035, 0.04, 6), new THREE.MeshStandardMaterial({ color: new THREE.Color().setHSL((hue + 0.5 + i * 0.07) % 1, 0.6, 0.55), metalness: 0.9, roughness: 0.25 }));
    nut.rotation.x = Math.PI / 2; nut.position.set((-cw / 2 + 0.13) + (i % 4) * 0.09, y0 + hs - 0.08 - Math.floor(i / 4) * 0.09, front);
  });

  // shoulders: bakelite blocks carrying vacuum tubes that glow with the voice
  const shoulderY = y0 + Math.min(hs, 0.5) - 0.02 + ha * 0.1, filaments = [];
  const tubeZ = tubesPer === 1 ? [0] : tubesPer === 2 ? [-0.16, 0.16] : [-0.2, 0, 0.2], tubeScale = (tubesPer === 3 ? 1.1 : 1.45) * (0.85 + t() * 0.4);
  const arms = [-1, 1].map(side => {
    const shoulder = new THREE.Group(); shoulder.position.set(side * (cw / 2 + 0.08), shoulderY, 0); robot.add(shoulder);
    const joint = add(new THREE.CylinderGeometry(0.15, 0.15, 0.2, 20), brass, shoulder); joint.rotation.z = Math.PI / 2;
    const pauldron = new THREE.Group(); pauldron.position.set(side * 0.16, 0.08, 0); shoulder.add(pauldron);
    plate(0.44, 0.26, 0.62, bakelite, pauldron, [0, 0, 0], [0, 0, side * -0.14]);
    plate(0.46, 0.05, 0.64, enamel, pauldron, [side * -0.01, 0.15, 0], [0, 0, side * -0.14]);
    for (const z of tubeZ) {
      const tube = new THREE.Group(); tube.position.set(side * 0.02, 0.17, z + 0.06); tube.rotation.z = side * -0.14; tube.scale.setScalar(tubeScale); pauldron.add(tube);
      add(new THREE.CylinderGeometry(0.075, 0.085, 0.06, 16), brass, tube).position.y = 0.03;
      add(new THREE.CapsuleGeometry(0.065, 0.2, 8, 16), glass, tube, false).position.y = 0.22;
      const fil = add(new THREE.CylinderGeometry(0.018, 0.018, 0.2, 8), new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xff8a3a, emissiveIntensity: 0 }), tube, false); fil.position.y = 0.2;
      add(new THREE.CylinderGeometry(0.035, 0.035, 0.012, 12), alu, tube, false).position.y = 0.31;
      filaments.push(fil.material);
    }
    const upper = new THREE.Group(); upper.position.set(side * 0.16, -0.12, 0); shoulder.add(upper);
    plate(0.2, 0.4, 0.24, bakelite, upper, [0, -0.2, 0]);
    const elbow = add(new THREE.CylinderGeometry(0.1, 0.1, 0.26, 16), brass, upper); elbow.rotation.z = Math.PI / 2; elbow.position.y = -0.44;
    const fore = new THREE.Group(); fore.position.y = -0.44; upper.add(fore);
    plate(0.27, 0.44, 0.32, wood, fore, [0, -0.26, 0.02]);
    plate(0.08, 0.36, 0.34, enamel, fore, [side * 0.15, -0.24, 0.02]);
    plate(0.21, 0.17, 0.25, bakelite, fore, [0, -0.58, 0.03]);
    plate(0.23, 0.05, 0.27, brass, fore, [0, -0.5, 0.03]);
    return { side, pauldron, upper, fore };
  });

  // neck + pistons
  const neckY = y0 + hs + ha;
  add(new THREE.CylinderGeometry(0.13, 0.17, 0.22, 12), bakelite).position.y = neckY + 0.05;
  const pistons = [-1, 1].map(side => {
    const outer = add(new THREE.CylinderGeometry(0.04, 0.04, 0.2, 12), bakelite); outer.position.set(side * 0.22, neckY + 0.03, -0.08);
    const rod = add(new THREE.CylinderGeometry(0.022, 0.022, 0.22, 10), brass); rod.position.set(side * 0.22, neckY + 0.12, -0.08); rod.userData.y = neckY + 0.12; return rod;
  });

  // head: a bakelite set with a tuning dial for a visor, slit eyes on the dial, a brass grille mask and a carrying handle
  const head = new THREE.Group(); head.position.y = neckY + 0.15; head.scale.setScalar(headScale); robot.add(head);
  const headW = 0.56 + t() * 0.2, headH = 0.46 + t() * 0.12, headD = 0.58, hz = headD / 2;
  const shell = add(new RoundedBoxGeometry(headW, headH, headD, 4, 0.09), bakelite, head); shell.position.y = headH / 2;
  const eyeY = headH * 0.63;
  const dial = add(new THREE.PlaneGeometry(headW * 0.84, 0.15), dialMat, head, false); dial.position.set(0, eyeY, hz + 0.006);
  plate(headW * 0.9, 0.022, 0.03, brass, head, [0, eyeY + 0.088, hz + 0.008]);
  plate(headW * 0.9, 0.022, 0.03, brass, head, [0, eyeY - 0.088, hz + 0.008]);
  plate(headW * 0.98, 0.07, 0.14, bakelite, head, [0, eyeY + 0.13, hz + 0.02], [0.3, 0, 0]);       // brow
  const dialNeedle = plate(0.012, 0.15, 0.008, red, head, [0, eyeY, hz + 0.014]);
  const eyeOutline = new THREE.Shape();
  [[-0.075, 0.002], [0.075, 0.034], [0.075, -0.018], [-0.075, -0.03]].forEach(([x, y], i) => i ? eyeOutline.lineTo(x, y) : eyeOutline.moveTo(x, y));
  const eyeGeo = eyeStyle === 'round' ? new THREE.CircleGeometry(0.045, 24) : eyeStyle === 'bar' ? new THREE.PlaneGeometry(0.15, 0.03) : new THREE.ShapeGeometry(eyeOutline);
  const eyes = [-1, 1].map(side => { const e = add(eyeGeo, eyeMat, head, false); e.position.set(side * headW * 0.2, eyeY, hz + 0.02); e.scale.x = side; e.userData.x = side * headW * 0.2; return e; });
  plate(headW * 0.46, headH * 0.26, 0.05, brass, head, [0, headH * 0.22, hz]);                       // grille mask
  for (const k2 of [0, 1, 2, 3]) plate(headW * 0.38, 0.012, 0.02, bakelite, head, [0, headH * 0.13 + k2 * 0.034, hz + 0.022]);
  if (topper === 'handle') add(new THREE.TorusGeometry(0.2, 0.022, 10, 32, Math.PI), brass, head).position.set(0, headH - 0.01, 0);
  else if (topper === 'horn') {            // a little gramophone horn
    const horn = add(new THREE.ConeGeometry(0.16, 0.26, 24, 1, true), new THREE.MeshStandardMaterial({ color: metal[0], metalness: 1, roughness: metal[1], side: THREE.DoubleSide }), head);
    horn.rotation.x = -Math.PI / 2 - 0.5; horn.position.set(0, headH + 0.13, 0.04);
    add(new THREE.CylinderGeometry(0.03, 0.03, 0.1, 10), brass, head).position.set(0, headH + 0.04, -0.08);
  } else if (topper === 'lamp') {          // a pilot lamp under a cage
    add(new THREE.SphereGeometry(0.07, 20, 14), glowMat, head, false).position.set(0, headH + 0.05, 0);
    add(new THREE.TorusGeometry(0.09, 0.012, 8, 24), brass, head).position.set(0, headH + 0.05, 0);
    const hoop = add(new THREE.TorusGeometry(0.09, 0.012, 8, 24), brass, head); hoop.position.set(0, headH + 0.05, 0); hoop.rotation.y = Math.PI / 2;
  }
  // ear knobs (they turn with the radio dial) and a telescopic antenna
  const knobs = [-1, 1].map(side => {
    const kn = new THREE.Group(); kn.position.set(side * (headW / 2 + 0.035), headH * 0.5, 0); head.add(kn);
    const body = add(new THREE.CylinderGeometry(0.13, 0.15, 0.09, 14), bakelite, kn); body.rotation.z = Math.PI / 2;
    const cap = add(new THREE.CylinderGeometry(0.07, 0.07, 0.1, 20), brass, kn); cap.rotation.z = Math.PI / 2;
    plate(0.1, 0.02, 0.02, brass, kn, [0, 0.11, 0]);
    return kn;
  });
  const antenna = new THREE.Group(); antenna.position.set(headW * 0.36, headH - 0.02, -headD * 0.3); antenna.rotation.z = -0.2; antenna.userData.z = -0.2; head.add(antenna);
  if (aerial === 'loop') {                 // a loop aerial
    add(new THREE.CylinderGeometry(0.012, 0.012, 0.14, 8), alu, antenna).position.y = 0.07;
    add(new THREE.TorusGeometry(0.13, 0.012, 8, 32), alu, antenna).position.y = 0.27;
    add(new THREE.SphereGeometry(0.026, 16, 12), glowMat, antenna, false).position.y = 0.41;
  } else {
    add(new THREE.CylinderGeometry(0.014, 0.014, 0.26, 8), alu, antenna).position.y = 0.13;
    add(new THREE.CylinderGeometry(0.009, 0.009, 0.26, 8), alu, antenna).position.y = 0.38;
    add(new THREE.SphereGeometry(0.028, 16, 12), glowMat, antenna, false).position.y = 0.52;
    if (aerial === 'ears') {               // rabbit ears: a second rod leaning the other way
      const other = new THREE.Group(); other.position.set(-headW * 0.36, headH - 0.02, -headD * 0.3); other.rotation.z = 0.32; head.add(other);
      add(new THREE.CylinderGeometry(0.014, 0.014, 0.26, 8), alu, other).position.y = 0.13;
      add(new THREE.CylinderGeometry(0.009, 0.009, 0.2, 8), alu, other).position.y = 0.35;
    }
  }

  // the recordings: tape reels fanned out behind the head on a brass rail
  const rackY = y0 + cabH - 0.06, rackZ = -0.42, rackR = 1.08 + t() * 0.22;
  const rail = add(new THREE.TorusGeometry(rackR, 0.022, 8, 48, Math.PI * 0.86), brass); rail.position.set(0, rackY, rackZ - 0.05); rail.rotation.z = Math.PI * 0.07;
  for (const side of [-1, 1]) { const post = add(new THREE.CylinderGeometry(0.03, 0.03, 0.7, 10), brass); post.position.set(side * 0.72, y0 + 0.9, rackZ - 0.05); post.rotation.z = side * -0.75; }
  const wheels = new Map();
  const list = (spec.gears || []).slice(0, 8), n = list.length;
  // biggest in the middle, then alternating outwards
  const order = list.map((_, i) => i).sort((a, b) => list[b].weight - list[a].weight);
  const slots = Array.from({ length: n }, (_, i) => i).sort((a, b) => Math.abs(a - (n - 1) / 2) - Math.abs(b - (n - 1) / 2));
  order.forEach((gi, j) => {
    const g = list[gi], slot = slots[j];
    const a = n === 1 ? Math.PI / 2 : Math.PI * (0.1 + 0.8 * (1 - slot / (n - 1)));
    const maxR = n <= 1 ? 0.34 : Math.min(0.34, rackR * Math.PI * 0.8 / (n - 1) * 0.56);
    const rad = Math.min(maxR, maxR * (0.72 + 0.5 * Math.sqrt(Math.max(0.01, g.weight))));
    const reel = new THREE.Group(); reel.position.set(Math.cos(a) * rackR, rackY + Math.sin(a) * rackR, rackZ + (slot % 2) * 0.05); robot.add(reel);
    const flange = new THREE.ExtrudeGeometry(flangeShape(rad, reelWindows), { depth: 0.01, bevelEnabled: false, curveSegments: 20 });
    add(flange, alu, reel).position.z = 0.03;
    add(flange, alu, reel).position.z = -0.04;
    const pack = add(new THREE.CylinderGeometry(rad * (0.5 + 0.38 * Math.min(1, g.weight * 3)), rad * (0.5 + 0.38 * Math.min(1, g.weight * 3)), 0.06, 32), tapeMat, reel); pack.rotation.x = Math.PI / 2;
    const color = new THREE.Color().setHSL(g.hue / 360, 0.75, 0.5);
    const mat = new THREE.MeshStandardMaterial({ color, metalness: 0.4, roughness: 0.4, emissive: color, emissiveIntensity: 0 });
    const hub = add(new THREE.CylinderGeometry(rad * 0.32, rad * 0.32, 0.09, 24), mat, reel); hub.rotation.x = Math.PI / 2;
    for (let s = 0; s < 3; s++) plate(rad * 0.12, rad * 0.5, 0.095, alu, reel, [Math.cos(s * 2.094) * rad * 0.2, Math.sin(s * 2.094) * rad * 0.2, 0], [0, 0, s * 2.094 - Math.PI / 2]);
    wheels.set(g.source, { mesh: reel, mat, rad: rad * 1.6, spin: 0, dir: j % 2 ? -1 : 1 });
  });

  return {
    head, eyes, eyeMat, glowMat, light: speakerGlow, arms, pistons, antenna, knobs, wheels, sweepEyes: false, headW,
    palette: [[255, 170, 70], [255, 110, 50], [255, 224, 170], enamel.color.clone().offsetHSL(0, 0.2, 0.25).toArray().map(v => Math.round(v * 255)), [150, 80, 40]],
    extra(s) {
      // tubes warm up and follow the voice; the VU needle swings; the dial needle hunts while thinking
      filaments.forEach((m, i) => { m.emissiveIntensity = s.power * (0.9 + s.voice * 3.5 + (s.thinking ? 0.5 + 0.4 * Math.sin(s.T * 5 + i) : 0) + 0.08 * Math.sin(s.T * 13 + i * 2)); });
      const swing = s.thinking ? 0.3 + 0.2 * Math.sin(s.T * 6) : s.voice;
      needle.rotation.z += ((0.75 - Math.min(1, swing * 1.25) * 1.5) - needle.rotation.z) * 0.3;
      const want = s.thinking ? Math.sin(s.T * 2.2) * 0.24 : s.g === 'scan' || s.g === 'tune' ? Math.sin(s.p * Math.PI * 2) * 0.24 : s.station != null ? ((s.station - 98) / 10) * 0.24 : Math.sin(s.T * 0.25) * 0.2;
      dialNeedle.position.x += (want - dialNeedle.position.x) * 0.2;
      dialMat.emissiveIntensity = (1.1 + s.voice * 1.2) * s.power;
      chestKnobs.forEach((kn, i) => { kn.rotation.y = s.shift * 2.5 * (i ? -1 : 1) + dialNeedle.position.x * 3; });
    },
  };
}

// ---------- body 2: battle-worn scrap ----------
function buildScrap(k) {
  const { r, add, plate, spec, robot, t } = k;
  // This robot's own traits, drawn from its seed (t is a separate stream, so they never shift).
  const hue = t();
  const paintSat = 0.4 + t() * 0.3, paintLight = 0.28 + t() * 0.16, secondHue = (hue + 0.22 + t() * 0.5) % 1;
  const metalTone = pick(t, [0xaab0b8, 0xb89a6a, 0x7d8794, 0xc0b8a8]);
  const bare = pick(t, [-1, 1]);                       // which arm is stripped to its frame
  const hazardOn = pick(t, ['forearm', 'forearm', 'shoulder', 'none']);
  const windowSides = pick(t, [6, 6, 4, 8, 32]);       // hex, diamond, octagon or round window
  const lensSide = pick(t, [-1, 1]);                   // which eye is the salvaged lens
  const eyeSet = pick(t, ['lens', 'lens', 'lens', 'slits', 'visor']);
  const crest = pick(t, ['fin', 'fin', 'horns', 'none']);
  const snapped = pick(t, [-1, 1]);                    // which ear fin is snapped short
  const stacks = pick(t, [0, 1, 2, 2]);                // exhaust stacks behind the shoulders
  const patchCount = 2 + Math.floor(t() * 4);
  const headScale = 1.15 + t() * 0.34;
  const worn = wornTexture(r);
  const paintOf = (h, s, l) => new THREE.MeshStandardMaterial({ color: new THREE.Color().setHSL(h, s, l), map: worn, metalness: 0.55, roughness: 0.62 });
  const paint = paintOf(hue, paintSat, paintLight);            // what's left of the original colour
  const faded = paintOf(secondHue, 0.22, 0.36);                // plates from another machine
  const primer = paintOf(0.08, 0.06, 0.45);
  const rusty = new THREE.MeshStandardMaterial({ color: 0x74452a, map: worn, metalness: 0.7, roughness: 0.8 });
  const armour = new THREE.MeshStandardMaterial({ color: 0x3a3d44, map: worn, metalness: 0.8, roughness: 0.55 });
  const trim = new THREE.MeshStandardMaterial({ color: metalTone, map: worn, metalness: 1, roughness: 0.45 });
  const rubber = new THREE.MeshStandardMaterial({ color: 0x15161a, roughness: 0.85, metalness: 0.1 });
  const hazard = new THREE.MeshStandardMaterial({ map: hazardTexture(), metalness: 0.4, roughness: 0.7 });
  const visorMat = new THREE.MeshPhysicalMaterial({ color: 0x05070b, metalness: 0.2, roughness: 0.12, clearcoat: 1, clearcoatRoughness: 0.1 });
  const glass = new THREE.MeshPhysicalMaterial({ color: 0xffffff, metalness: 0, roughness: 0.12, transmission: 1, thickness: 0.04, ior: 1.45, transparent: true });
  const eyeMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: new THREE.Color(MOODS.curious.eye), emissiveIntensity: 0, side: THREE.DoubleSide });
  const brokenEye = eyeMat.clone();
  const glowMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: new THREE.Color(0xff7a3d), emissiveIntensity: 2 });
  const sparkMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xbfe6ff, emissiveIntensity: 0 });
  const some = () => pick(r, [paint, paint, paint, faded, primer, rusty]);
  const tilt = () => (r() - 0.5) * 0.09;
  // a plate that doesn't quite sit straight any more
  const scrap = (x, y, z, mat, parent, at, rot = [0, 0, 0]) => plate(x, y, z, mat, parent, at, [rot[0] + tilt(), rot[1] + tilt(), rot[2] + tilt()]);
  const bolt = (parent, x, y, z) => { const b = add(new THREE.CylinderGeometry(0.018, 0.018, 0.02, 6), trim, parent); b.rotation.x = Math.PI / 2; b.position.set(x, y, z); };
  const cable = (pts, radius = 0.022, parent = robot) => add(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts.map(p => new THREE.Vector3(...p))), 24, radius, 6), rubber, parent);

  // plinth
  add(new THREE.CylinderGeometry(1.12, 1.22, 0.1, pick(t, [6, 6, 8, 5])), armour).position.y = 0.05;
  const ring = add(new THREE.TorusGeometry(0.98, 0.012, 8, 6, Math.PI * 1.7), glowMat, robot, false); ring.rotation.x = Math.PI / 2; ring.rotation.z = Math.PI / 6; ring.position.y = 0.105;

  // pelvis and waist
  plate(0.72, 0.28, 0.5, armour, robot, [0, 0.25, 0]);
  scrap(0.3, 0.3, 0.14, some(), robot, [0, 0.25, 0.26], [-0.15, 0, 0]);
  scrap(0.3, 0.36, 0.5, some(), robot, [-0.45, 0.27, 0], [0, 0, -0.28]);
  scrap(0.3, 0.3, 0.5, some(), robot, [0.45, 0.29, 0], [0, 0, 0.34]);
  [0.47, 0.585, 0.7].forEach((y, i) => plate(0.6 - i * 0.03, 0.1, 0.42 - i * 0.02, i === 1 ? trim : armour, robot, [0, y, 0]));
  for (const side of [-1, 1]) { const strut = add(new THREE.CylinderGeometry(0.028, 0.028, 0.42, 10), trim); strut.position.set(side * 0.36, 0.58, 0.05); strut.rotation.z = side * -0.22; }
  cable([[0.2, 0.42, 0.24], [0.3, 0.6, 0.3], [0.22, 0.82, 0.38]]);
  cable([[-0.26, 0.4, 0.2], [-0.4, 0.62, 0.22], [-0.3, 0.84, 0.3]], 0.016);

  // chest: a wedge with a six-sided window onto the gears, patched and re-patched
  // its own build: broad or narrow shoulders, a deep or shallow chest
  const tw = 1.38 + t() * 0.5, bw = 0.68 + t() * 0.28, H = 0.86 + t() * 0.2, D = 0.7, y0 = 0.76, winY = H * 0.52, winR = 0.26 + t() * 0.07;
  const outline = new THREE.Shape();
  [[-bw / 2, 0], [bw / 2, 0], [tw / 2, H * 0.5], [tw / 2, H - 0.14], [tw / 2 - 0.16, H], [-(tw / 2 - 0.16), H], [-tw / 2, H - 0.14], [-tw / 2, H * 0.5]]
    .forEach(([x, y], i) => i ? outline.lineTo(x, y) : outline.moveTo(x, y));
  outline.closePath();
  const hex = new THREE.Path();
  const spin = windowSides === 4 ? Math.PI / 2 : 0;
  for (let i = 0; i < windowSides; i++) { const a = spin - i * Math.PI * 2 / windowSides, x = Math.cos(a) * winR, y = winY + Math.sin(a) * winR; i ? hex.lineTo(x, y) : hex.moveTo(x, y); }
  hex.closePath(); outline.holes.push(hex);
  const chestGeo = new THREE.ExtrudeGeometry(outline, { depth: D, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.03, bevelSegments: 2 });
  chestGeo.translate(0, 0, -D / 2);
  add(chestGeo, paint).position.y = y0;
  const front = D / 2 + 0.03;
  const chamber = new THREE.Group(); chamber.position.set(0, y0 + winY, 0); robot.add(chamber);
  add(new THREE.CylinderGeometry(winR + 0.05, winR + 0.05, 0.04, 32), rubber, chamber, false).rotation.x = Math.PI / 2;
  const chamberLight = new THREE.PointLight(0xffb070, 0.25, 1.6); chamberLight.position.z = 0.3; chamber.add(chamberLight);
  const pane = add(new THREE.CylinderGeometry(winR + 0.01, winR + 0.01, 0.015, 32), glass, chamber, false); pane.rotation.x = Math.PI / 2; pane.position.z = front - 0.02;
  const winFrame = add(new THREE.TorusGeometry(winR + 0.03, 0.035, 8, windowSides), trim, chamber); winFrame.position.z = front; winFrame.rotation.z = spin; winFrame.userData = { rest: spin, sides: Math.min(windowSides, 8) };
  // welded patches, each with its bolts
  const patches = Array.from({ length: patchCount }, (_, i) => {
    const side = i % 2 ? 1 : -1, high = t() < 0.4;
    return high ? [side * t() * 0.3, H - 0.08, 0.2 + t() * 0.18, 0.09, (t() - 0.5) * 0.2, pick(t, [rusty, primer, faded])]
                : [side * (winR + 0.12 + t() * (tw * 0.5 - winR - 0.3)), 0.22 + t() * 0.2, 0.18 + t() * 0.14, 0.16 + t() * 0.12, (t() - 0.5) * 0.7, pick(t, [rusty, primer, faded])];
  });
  for (const [px, py, pw, ph, rot, mat] of patches) {
    const patch = new THREE.Group(); patch.position.set(px, y0 + py, front); patch.rotation.z = rot; robot.add(patch);
    plate(pw, ph, 0.03, mat, patch);
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) bolt(patch, sx * (pw / 2 - 0.03), sy * (ph / 2 - 0.03), 0.02);
  }
  // chest vents: the voice. One slat is dead
  const vents = [];
  for (const side of [-1, 1]) {
    const vx = side * (tw / 2 - 0.24), vy = y0 + H * 0.74;
    plate(0.26, 0.2, 0.03, rubber, robot, [vx, vy, front - 0.02], [0, 0, side * -0.22]);
    for (let i = 0; i < 3; i++) {
      const dead = side < 0 && i === 0;
      const v = plate(0.2, 0.024, 0.02, dead ? rubber : glowMat, robot, [vx + side * i * 0.012, vy + (i - 1) * 0.058, front], [0, 0, side * -0.22 + (dead ? 0.12 : 0)]);
      if (!dead) vents.push(v);
    }
  }
  scrap(0.2, 0.3, 0.06, armour, robot, [-0.27, y0 + 0.13, front - 0.01], [0, 0, -0.42]);
  scrap(0.2, 0.3, 0.06, rusty, robot, [0.27, y0 + 0.13, front - 0.01], [0, 0, 0.42]);
  plate(tw - 0.5, 0.1, D * 0.8, armour, robot, [0, y0 + H + 0.03, -0.02]);
  // taught-word bolts: hex nuts along the collar
  (spec.taught || []).slice(0, 8).forEach((word, i) => {
    const nut = add(new THREE.CylinderGeometry(0.04, 0.04, 0.04, 6), new THREE.MeshStandardMaterial({ color: new THREE.Color().setHSL((hue + 0.5 + i * 0.07) % 1, 0.6, 0.55), metalness: 0.9, roughness: 0.3 }));
    nut.rotation.x = Math.PI / 2; nut.position.set((i - 3.5) * 0.11, y0 + H - 0.07, front);
  });

  // shoulders and arms: the right one armoured, the left stripped to its frame
  const shoulderY = y0 + H - 0.2;
  const spark = add(new THREE.SphereGeometry(0.03, 8, 6), sparkMat, robot, false);
  const arms = [-1, 1].map(side => {
    const shoulder = new THREE.Group(); shoulder.position.set(side * (tw / 2 + 0.06), shoulderY, 0); robot.add(shoulder);
    const joint = add(new THREE.CylinderGeometry(0.15, 0.15, 0.2, 20), trim, shoulder); joint.rotation.z = Math.PI / 2;
    const pauldron = new THREE.Group(); pauldron.position.set(side * 0.16, 0.08, 0); shoulder.add(pauldron);
    const upper = new THREE.Group(); upper.position.set(side * 0.16, -0.12, 0); shoulder.add(upper);
    const fore = new THREE.Group(); fore.position.y = -0.44; upper.add(fore);
    const elbow = add(new THREE.CylinderGeometry(0.1, 0.1, 0.26, 16), trim, upper); elbow.rotation.z = Math.PI / 2; elbow.position.y = -0.44;
    if (side !== bare) {
      scrap(0.48, 0.34, 0.7, paint, pauldron, [0, 0, 0], [0, 0, side * -0.2]);
      scrap(0.54, 0.06, 0.76, hazardOn === 'shoulder' ? hazard : armour, pauldron, [side * -0.02, 0.19, 0], [0, 0, side * -0.2]);
      scrap(0.06, 0.26, 0.5, trim, pauldron, [side * 0.24, -0.04, 0], [0, 0, side * -0.2]);
      for (const z of [-0.24, 0, 0.24]) { const b = add(new THREE.CylinderGeometry(0.025, 0.025, 0.03, 6), trim, pauldron); b.position.set(side * 0.05, 0.225, z); }
      plate(0.2, 0.4, 0.24, armour, upper, [0, -0.2, 0]);
      plate(0.28, 0.44, 0.33, hazardOn === 'forearm' ? hazard : faded, fore, [0, -0.26, 0.02]);
      scrap(0.08, 0.36, 0.34, armour, fore, [side * 0.15, -0.24, 0.02]);
      plate(0.21, 0.17, 0.25, rubber, fore, [0, -0.58, 0.03]);
      plate(0.23, 0.05, 0.27, trim, fore, [0, -0.5, 0.03]);
    } else {
      // the plate is long gone: a bent scrap of it, a bare frame, cables, a three-pronged claw
      scrap(0.3, 0.05, 0.4, rusty, pauldron, [side * -0.02, 0.1, 0.02], [0.1, 0, side * -0.5]);
      for (const z of [-0.07, 0.07]) { const s = add(new THREE.CylinderGeometry(0.03, 0.03, 0.42, 8), trim, upper); s.position.set(0, -0.22, z); }
      for (const z of [-0.08, 0.08]) { const s = add(new THREE.CylinderGeometry(0.026, 0.026, 0.44, 8), trim, fore); s.position.set(0, -0.24, z); }
      plate(0.1, 0.08, 0.26, armour, fore, [0, -0.2, 0]);
      cable([[0.02, -0.02, 0.1], [side * 0.1, -0.2, 0.16], [0.02, -0.42, 0.13]], 0.018, upper);
      cable([[0, -0.04, 0.12], [0.07, -0.22, 0.16], [0, -0.44, 0.1]], 0.014, fore);
      plate(0.2, 0.08, 0.22, armour, fore, [0, -0.48, 0.02]);
      for (const a of [0, 2.094, 4.188]) { const c = plate(0.035, 0.2, 0.05, trim, fore, [Math.cos(a) * 0.07, -0.6, 0.02 + Math.sin(a) * 0.07], [Math.sin(a) * 0.25, 0, -Math.cos(a) * 0.25]); c.userData.a = a; }
    }
    return { side, pauldron, upper, fore };
  });
  spark.position.set(bare * (tw / 2 + 0.16), shoulderY + 0.06, 0.12);
  // exhaust stacks behind the shoulders
  for (let i = 0; i < stacks; i++) {
    const sx = (i ? -1 : 1) * bare * -1 * (tw / 2 - 0.12), sh = 0.5 + t() * 0.3;
    const pipe = add(new THREE.CylinderGeometry(0.06, 0.07, sh, 12), armour); pipe.position.set(sx, shoulderY + sh / 2, -D / 2 - 0.05); pipe.rotation.x = -0.12;
    add(new THREE.CylinderGeometry(0.075, 0.075, 0.06, 12), rusty).position.set(sx, shoulderY + sh, -D / 2 - 0.11);
  }

  // neck + pistons, and cables up into the head
  const neckY = y0 + H + 0.08;
  add(new THREE.CylinderGeometry(0.13, 0.17, 0.2, 12), rubber).position.y = neckY + 0.06;
  const pistons = [-1, 1].map(side => {
    const outer = add(new THREE.CylinderGeometry(0.04, 0.04, 0.2, 12), armour); outer.position.set(side * 0.24, neckY + 0.06, -0.08);
    const rod = add(new THREE.CylinderGeometry(0.022, 0.022, 0.22, 10), trim); rod.position.set(side * 0.24, neckY + 0.16, -0.08); rod.userData.y = neckY + 0.16; return rod;
  });
  cable([[0.3, neckY - 0.02, -0.2], [0.34, neckY + 0.2, -0.26], [0.2, neckY + 0.42, -0.3]], 0.024);
  cable([[-0.34, neckY - 0.02, -0.16], [-0.42, neckY + 0.16, -0.2], [-0.24, neckY + 0.36, -0.28]], 0.018);

  // head: a dented helmet. One slit eye, one salvaged lens that flickers; one cheek guard missing
  const head = new THREE.Group(); head.position.y = neckY + 0.14; head.scale.setScalar(headScale); robot.add(head);
  const headW = 0.54 + t() * 0.2, headH = 0.48 + t() * 0.12, headD = 0.6, hz = headD / 2;
  plate(headW, headH, headD, paint, head, [0, headH / 2, 0]);
  plate(headW * 0.8, headH * 0.7, 0.06, armour, head, [0, headH * 0.42, hz]);
  const eyeY = headH * 0.63;
  plate(headW * 0.86, 0.13, 0.05, visorMat, head, [0, eyeY, hz + 0.035]);
  scrap(headW * 0.98, 0.08, 0.16, paint, head, [0, eyeY + 0.1, hz + 0.03], [0.3, 0, 0.03]);       // brow, knocked askew
  plate(headW * 0.5, headH * 0.32, 0.1, armour, head, [0, headH * 0.25, hz + 0.02]);                  // mask
  plate(0.03, headH * 0.3, 0.04, trim, head, [0, headH * 0.25, hz + 0.075]);
  for (const side of [-1, 1]) for (const i of [0, 1, 2]) plate(0.07, 0.012, 0.02, rubber, head, [side * 0.07, headH * 0.17 + i * 0.035, hz + 0.072]);
  plate(headW * 0.34, 0.1, 0.16, paint, head, [0, 0.045, hz - 0.01]);
  scrap(0.1, headH * 0.5, 0.18, faded, head, [-lensSide * headW * 0.43, headH * 0.26, hz - 0.03], [0, 0, lensSide * 0.14]);  // the one cheek guard left
  if (crest === 'fin') scrap(0.09, 0.18, headD * 0.9, paint, head, [0.02, headH + 0.04, -0.03], [-0.12, 0, (t() - 0.5) * 0.5]);         // crest, bent
  else if (crest === 'horns') for (const side of [-1, 1]) scrap(0.06, 0.22 + t() * 0.1, 0.1, trim, head, [side * headW * 0.3, headH + 0.08, 0.05], [0, 0, side * -0.3]);
  const patch = new THREE.Group(); patch.position.set(lensSide * headW * 0.22, headH * 0.92, hz + 0.01); patch.rotation.z = (t() - 0.5) * 0.6; head.add(patch);
  plate(0.2, 0.12, 0.03, rusty, patch); for (const sx of [-1, 1]) for (const sy of [-1, 1]) bolt(patch, sx * 0.075, sy * 0.035, 0.02);
  const eyeOutline = new THREE.Shape();
  [[-0.075, 0.002], [0.075, 0.034], [0.075, -0.018], [-0.075, -0.03]].forEach(([x, y], i) => i ? eyeOutline.lineTo(x, y) : eyeOutline.moveTo(x, y));
  const slitGeo = new THREE.ShapeGeometry(eyeOutline);
  const slitAt = (side, mat) => { const e = add(slitGeo, mat, head, false); e.position.set(side * headW * 0.21, eyeY, hz + 0.062); e.scale.x = side; e.userData.x = side * headW * 0.21; return e; };
  let eyes;
  if (eyeSet === 'visor') {                 // one band of light, the damaged half dimmer
    const whole = add(new THREE.PlaneGeometry(headW * 0.36, 0.035), eyeMat, head, false); whole.position.set(-lensSide * headW * 0.19, eyeY, hz + 0.062); whole.userData.x = -lensSide * headW * 0.19;
    const dim = add(new THREE.PlaneGeometry(headW * 0.3, 0.035), brokenEye, head, false); dim.position.set(lensSide * headW * 0.2, eyeY, hz + 0.062); dim.userData.x = lensSide * headW * 0.2;
    eyes = [dim, whole];
  } else if (eyeSet === 'slits') {          // two slits, one of them failing
    eyes = [slitAt(lensSide, brokenEye), slitAt(-lensSide, eyeMat)];
  } else {                                  // a slit, and a salvaged round lens with a cracked glass
    const lens = new THREE.Group(); lens.position.set(lensSide * headW * 0.2, eyeY, hz + 0.062); lens.userData.x = lensSide * headW * 0.2; head.add(lens);
    const lr = 0.05 + t() * 0.025;
    add(new THREE.TorusGeometry(lr + 0.012, 0.016, 8, 20), trim, lens);
    add(new THREE.CircleGeometry(lr, 20), brokenEye, lens, false);
    for (const a of [0.5, 2.2, 3.9]) plate(lr * 2, 0.006, 0.004, rubber, lens, [Math.cos(a) * 0.012, Math.sin(a) * 0.012, 0.004], [0, 0, a]);   // cracks
    eyes = [lens, slitAt(-lensSide, eyeMat)];
  }
  // ear fins (they turn with the radio dial), one snapped short; a bent antenna
  const knobs = [-1, 1].map(side => {
    const kn = new THREE.Group(); kn.position.set(side * (headW / 2 + 0.03), headH * 0.5, -0.02); head.add(kn);
    const hub = add(new THREE.CylinderGeometry(0.1, 0.1, 0.06, 16), trim, kn); hub.rotation.z = Math.PI / 2;
    const len = side === snapped ? 0.2 + t() * 0.12 : 0.44 + t() * 0.16;
    scrap(0.045, len, 0.2, armour, kn, [side * 0.03, len / 2 - 0.06, -0.02], [0, 0, side * -0.1]);
    if (side !== snapped) plate(0.05, 0.1, 0.21, paint, kn, [side * 0.052, len - 0.09, -0.02], [0, 0, side * -0.1]);
    return kn;
  });
  const antenna = new THREE.Group(); antenna.position.set(-snapped * 0.04, 0.4, -0.06); knobs[snapped > 0 ? 0 : 1].add(antenna);
  add(new THREE.CylinderGeometry(0.008, 0.012, 0.16, 8), trim, antenna).position.y = 0.08;
  const bent = new THREE.Group(); bent.position.y = 0.16; bent.rotation.z = (t() < 0.5 ? -1 : 1) * (0.4 + t() * 0.6); antenna.add(bent);
  add(new THREE.CylinderGeometry(0.008, 0.008, 0.16, 8), trim, bent).position.y = 0.08;
  add(new THREE.SphereGeometry(0.03, 16, 12), glowMat, bent, false).position.y = 0.17;

  // the recordings: gears behind the chest window, a few teeth short
  const gearGroup = new THREE.Group(); gearGroup.position.z = 0.2; chamber.add(gearGroup);
  const wheels = new Map(), placed = [];
  (spec.gears || []).slice(0, 8).forEach((g, i) => {
    const rad = Math.min(winR * 0.55, 0.075 + 0.2 * Math.sqrt(Math.max(0.01, g.weight)));
    const geo = new THREE.ExtrudeGeometry(gearShape(rad, Math.max(8, Math.round(rad * 70))), { depth: 0.04, bevelEnabled: true, bevelThickness: 0.005, bevelSize: 0.005, bevelSegments: 2, curveSegments: 6 });
    geo.center();
    const color = new THREE.Color().setHSL(g.hue / 360, 0.7, 0.42);
    const mat = new THREE.MeshStandardMaterial({ color, map: worn, metalness: 0.85, roughness: 0.5, emissive: color, emissiveIntensity: 0 });
    const m = add(geo, mat, gearGroup);
    let pos = [0, 0, 0];
    if (i > 0) {
      for (let tries = 0; tries < 80; tries++) {
        const a = r() * Math.PI * 2, d = (0.35 + 0.65 * r()) * winR;
        const cand = [Math.cos(a) * d, Math.sin(a) * d, (i % 3) * 0.035];
        pos = cand;
        if (placed.every(p => Math.hypot(p.x - cand[0], p.y - cand[1]) > (p.r + rad) * 0.8) && Math.hypot(cand[0], cand[1]) + rad * 0.5 < winR) break;
      }
    }
    m.position.set(...pos); placed.push({ x: pos[0], y: pos[1], r: rad });
    wheels.set(g.source, { mesh: m, mat, rad, spin: 0, dir: i % 2 ? -1 : 1 });
  });

  let flickerUntil = 0, nextFlicker = 2 + r() * 3, sparkUntil = 0, nextSpark = 3 + r() * 4;
  return {
    head, eyes, eyeMat, glowMat, light: chamberLight, arms, pistons, antenna, knobs, wheels, spinFrame: winFrame, sweepEyes: true, headW,
    palette: [[255, 122, 61], paint.color.clone().offsetHSL(0, 0.2, 0.2).toArray().map(v => Math.round(v * 255)), [127, 231, 255], [190, 110, 60], [120, 130, 150]],
    extra(s) {
      vents.forEach((v, i) => { v.scale.x = 1 + s.voice * (0.25 + 0.1 * (i % 3)); });
      // the salvaged eye copies the good one, but dimmer, and cuts out now and then
      if (s.T > nextFlicker) { flickerUntil = s.T + 0.12 + Math.random() * 0.3; nextFlicker = s.T + 2 + Math.random() * 6; }
      brokenEye.emissive.copy(eyeMat.emissive).lerp(new THREE.Color(0xff5a2a), 0.35);
      brokenEye.emissiveIntensity = eyeMat.emissiveIntensity * (s.T < flickerUntil ? (Math.random() < 0.5 ? 0.05 : 1.1) : 0.7);
      // a loose wire at the bare shoulder sparks, more when the plates move
      if (s.T > nextSpark || (s.shift > 0.5 && Math.random() < 0.08)) { sparkUntil = s.T + 0.07; nextSpark = s.T + 3 + Math.random() * 7; }
      sparkMat.emissiveIntensity = s.T < sparkUntil ? 6 + Math.random() * 6 : 0;
      spark.scale.setScalar(s.T < sparkUntil ? 0.6 + Math.random() : 0.01);
    },
  };
}

// ---------- body 3: clean armour ----------
// Hard-edged plates in metallic paint: a wedge chest with a window onto the gears, shoulder
// plates, a visored helmet with slit eyes and a battle mask.
function buildArmour(k) {
  const { add, plate, spec, robot } = k;
  const r = k.t;   // every choice here comes from the robot's own trait stream
  // materials: metallic paint, dark armour, bare-metal trim, black glass visor
  const hue = r();
  const headScale = 1.15 + r() * 0.34, windowSides = pick(r, [6, 6, 8, 32]);
  const paint = new THREE.MeshPhysicalMaterial({ color: new THREE.Color().setHSL(hue, 0.72, 0.36), metalness: 0.55, roughness: 0.34, clearcoat: 1, clearcoatRoughness: 0.12 });
  const armour = new THREE.MeshStandardMaterial({ color: 0x2b2f37, metalness: 0.85, roughness: 0.42 });
  const trimKind = pick(r, ['steel', 'bronze', 'titanium']);
  const trim = new THREE.MeshStandardMaterial({ color: { steel: 0xd3d8df, bronze: 0xb8924a, titanium: 0x8b95a3 }[trimKind], metalness: 1, roughness: trimKind === 'titanium' ? 0.34 : 0.2 });
  const rubber = new THREE.MeshStandardMaterial({ color: 0x15161a, roughness: 0.8, metalness: 0.2 });
  const visorMat = new THREE.MeshPhysicalMaterial({ color: 0x05070b, metalness: 0.2, roughness: 0.05, clearcoat: 1, clearcoatRoughness: 0.02 });
  const glass = new THREE.MeshPhysicalMaterial({ color: 0xffffff, metalness: 0, roughness: 0.03, transmission: 1, thickness: 0.04, ior: 1.45, transparent: true });
  const mood0 = MOODS.curious;
  const eyeMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: new THREE.Color(mood0.eye), emissiveIntensity: 0, side: THREE.DoubleSide });
  const glowMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: new THREE.Color(0xff7a3d), emissiveIntensity: 2.0 });


  // plinth: a six-sided base with a lit ring
  add(new THREE.CylinderGeometry(1.12, 1.22, 0.1, 6), armour).position.y = 0.05;
  const ring = add(new THREE.TorusGeometry(0.98, 0.012, 8, 6), glowMat, robot, false); ring.rotation.x = Math.PI / 2; ring.rotation.z = Math.PI / 6; ring.position.y = 0.105;

  // pelvis and a segmented waist with side struts
  plate(0.72, 0.28, 0.5, armour, robot, [0, 0.25, 0]);
  plate(0.3, 0.3, 0.14, paint, robot, [0, 0.25, 0.26], [-0.15, 0, 0]);
  for (const side of [-1, 1]) plate(0.3, 0.36, 0.5, paint, robot, [side * 0.45, 0.27, 0], [0, 0, side * 0.28]);
  [0.47, 0.585, 0.7].forEach((y, i) => plate(0.6 - i * 0.03, 0.1, 0.42 - i * 0.02, i === 1 ? trim : armour, robot, [0, y, 0]));
  for (const side of [-1, 1]) { const strut = add(new THREE.CylinderGeometry(0.028, 0.028, 0.42, 10), trim); strut.position.set(side * 0.36, 0.58, 0.05); strut.rotation.z = side * -0.22; }

  // chest: a wedge, wide at the shoulders, with a six-sided window onto the gears
  const tw = 1.38 + r() * 0.5, bw = 0.68 + r() * 0.28, H = 0.86 + r() * 0.2, D = 0.7, y0 = 0.76;
  const winY = 0.5, winR = 0.32;
  const outline = new THREE.Shape();
  [[-bw / 2, 0], [bw / 2, 0], [tw / 2, H * 0.5], [tw / 2, H - 0.14], [tw / 2 - 0.16, H], [-(tw / 2 - 0.16), H], [-tw / 2, H - 0.14], [-tw / 2, H * 0.5]]
    .forEach(([x, y], i) => i ? outline.lineTo(x, y) : outline.moveTo(x, y));
  outline.closePath();
  const hex = new THREE.Path();
  for (let k = 0; k < windowSides; k++) { const a = -k * Math.PI * 2 / windowSides; const x = Math.cos(a) * winR, y = winY + Math.sin(a) * winR; k ? hex.lineTo(x, y) : hex.moveTo(x, y); }
  hex.closePath(); outline.holes.push(hex);
  const chestGeo = new THREE.ExtrudeGeometry(outline, { depth: D, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.03, bevelSegments: 2 });
  chestGeo.translate(0, 0, -D / 2);
  const chest = add(chestGeo, paint); chest.position.y = y0;
  const front = D / 2 + 0.03;
  // the chamber behind the window: dark back wall, the gears, a light, the glass and its frame
  const chamber = new THREE.Group(); chamber.position.set(0, y0 + winY, 0); robot.add(chamber);
  add(new THREE.CylinderGeometry(winR + 0.05, winR + 0.05, 0.04, 32), rubber, chamber, false).rotation.x = Math.PI / 2;
  const chamberLight = new THREE.PointLight(0xffb070, 0.25, 1.6); chamberLight.position.z = 0.3; chamber.add(chamberLight);
  const pane = add(new THREE.CylinderGeometry(winR + 0.01, winR + 0.01, 0.015, 32), glass, chamber, false); pane.rotation.x = Math.PI / 2; pane.position.z = front - 0.02;
  const winFrame = add(new THREE.TorusGeometry(winR + 0.03, 0.035, 8, windowSides), trim, chamber); winFrame.position.z = front; winFrame.userData = { rest: 0, sides: Math.min(windowSides, 8) };
  // chest vents: the voice. Three lit slats on each side, in a dark recess
  const vents = [];
  for (const side of [-1, 1]) {
    const vx = side * (tw / 2 - 0.24), vy = y0 + H * 0.74;
    plate(0.26, 0.2, 0.03, rubber, robot, [vx, vy, front - 0.02], [0, 0, side * -0.22]);
    for (let k = 0; k < 3; k++) vents.push(plate(0.2, 0.024, 0.02, glowMat, robot, [vx + side * k * 0.012, vy + (k - 1) * 0.058, front], [0, 0, side * -0.22]));
  }
  // lower chest plates and collar
  for (const side of [-1, 1]) plate(0.2, 0.3, 0.06, armour, robot, [side * 0.27, y0 + 0.13, front - 0.01], [0, 0, side * 0.42]);
  plate(tw - 0.5, 0.1, D * 0.8, armour, robot, [0, y0 + H + 0.03, -0.02]);
  // taught-word bolts: hex nuts along the collar
  (spec.taught || []).slice(0, 8).forEach((word, i) => {
    const nut = add(new THREE.CylinderGeometry(0.04, 0.04, 0.04, 6), new THREE.MeshStandardMaterial({ color: new THREE.Color().setHSL((hue + 0.5 + i * 0.07) % 1, 0.6, 0.55), metalness: 0.9, roughness: 0.25 }));
    nut.rotation.x = Math.PI / 2; nut.position.set((i - 3.5) * 0.11, y0 + H - 0.07, front);
  });

  // shoulders and arms: plates that lift and turn when Remy transforms
  const shoulderY = y0 + H - 0.2;
  const arms = [-1, 1].map(side => {
    const shoulder = new THREE.Group(); shoulder.position.set(side * (tw / 2 + 0.06), shoulderY, 0); robot.add(shoulder);
    const joint = add(new THREE.CylinderGeometry(0.15, 0.15, 0.2, 20), trim, shoulder); joint.rotation.z = Math.PI / 2;
    const pauldron = new THREE.Group(); pauldron.position.set(side * 0.16, 0.08, 0); shoulder.add(pauldron);
    plate(0.44, 0.32, 0.66, paint, pauldron, [0, 0, 0], [0, 0, side * -0.2]);
    plate(0.5, 0.06, 0.72, armour, pauldron, [side * -0.02, 0.18, 0], [0, 0, side * -0.2]);
    plate(0.06, 0.26, 0.5, trim, pauldron, [side * 0.22, -0.04, 0], [0, 0, side * -0.2]);
    const upper = new THREE.Group(); upper.position.set(side * 0.16, -0.12, 0); shoulder.add(upper);
    plate(0.2, 0.4, 0.24, armour, upper, [0, -0.2, 0]);
    const elbow = add(new THREE.CylinderGeometry(0.1, 0.1, 0.26, 16), trim, upper); elbow.rotation.z = Math.PI / 2; elbow.position.y = -0.44;
    const fore = new THREE.Group(); fore.position.y = -0.44; upper.add(fore);
    plate(0.27, 0.44, 0.32, paint, fore, [0, -0.26, 0.02]);
    plate(0.08, 0.36, 0.34, armour, fore, [side * 0.15, -0.24, 0.02]);
    plate(0.21, 0.17, 0.25, rubber, fore, [0, -0.58, 0.03]);
    plate(0.23, 0.05, 0.27, trim, fore, [0, -0.5, 0.03]);
    return { side, pauldron, upper, fore };
  });

  // neck + pistons
  const neckY = y0 + H + 0.08;
  add(new THREE.CylinderGeometry(0.13, 0.17, 0.2, 12), rubber).position.y = neckY + 0.06;
  const pistons = [-1, 1].map(side => {
    const outer = add(new THREE.CylinderGeometry(0.04, 0.04, 0.2, 12), armour); outer.position.set(side * 0.24, neckY + 0.06, -0.08);
    const rod = add(new THREE.CylinderGeometry(0.022, 0.022, 0.22, 10), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.1 }));
    rod.position.set(side * 0.24, neckY + 0.16, -0.08); rod.userData.y = neckY + 0.16; return rod;
  });

  // head: a helmet with a brow, a narrow visor, slit eyes and a battle mask (pivot at the neck)
  const head = new THREE.Group(); head.position.y = neckY + 0.14; head.scale.setScalar(headScale); robot.add(head);
  const headW = 0.6 + r() * 0.08, headH = 0.54, headD = 0.6, hz = headD / 2;
  plate(headW, headH, headD, paint, head, [0, headH / 2, 0]);
  plate(headW * 0.8, headH * 0.7, 0.06, armour, head, [0, headH * 0.42, hz]);
  const eyeY = headH * 0.63;
  plate(headW * 0.86, 0.13, 0.05, visorMat, head, [0, eyeY, hz + 0.035]);
  plate(headW * 0.98, 0.08, 0.16, paint, head, [0, eyeY + 0.1, hz + 0.03], [0.3, 0, 0]);          // brow
  const mask = plate(headW * 0.5, headH * 0.32, 0.1, armour, head, [0, headH * 0.25, hz + 0.02]);       // mouth plate
  plate(0.03, headH * 0.3, 0.04, trim, head, [0, headH * 0.25, hz + 0.075]);                          // centre ridge
  for (const side of [-1, 1]) for (const k of [0, 1, 2]) plate(0.07, 0.012, 0.02, rubber, head, [side * 0.07, headH * 0.17 + k * 0.035, hz + 0.072]);   // breather slits
  plate(headW * 0.34, 0.1, 0.16, paint, head, [0, 0.045, hz - 0.01]);                                  // chin
  for (const side of [-1, 1]) plate(0.1, headH * 0.5, 0.18, paint, head, [side * headW * 0.43, headH * 0.26, hz - 0.03], [0, 0, side * -0.14]);
  plate(0.09, 0.2, headD * 0.9, paint, head, [0, headH + 0.05, -0.03], [-0.12, 0, 0]);               // crest
  for (const side of [-1, 1]) plate(0.2, 0.034, 0.03, trim, head, [side * 0.085, headH * 0.93, hz + 0.01], [0, 0, side * 0.5]);
  // eyes: slanted slits, higher at the outer edge
  const eyeOutline = new THREE.Shape();
  [[-0.075, 0.002], [0.075, 0.034], [0.075, -0.018], [-0.075, -0.03]].forEach(([x, y], i) => i ? eyeOutline.lineTo(x, y) : eyeOutline.moveTo(x, y));
  const eyeGeo = new THREE.ShapeGeometry(eyeOutline);
  const eyes = [-1, 1].map(side => { const e = add(eyeGeo, eyeMat, head, false); e.position.set(side * headW * 0.21, eyeY, hz + 0.062); e.scale.x = side; e.userData.x = side * headW * 0.21; return e; });
  // ear fins (they turn with the radio dial) and an antenna on one of them
  const knobs = [-1, 1].map(side => {
    const k = new THREE.Group(); k.position.set(side * (headW / 2 + 0.03), headH * 0.5, -0.02); head.add(k);
    const hub = add(new THREE.CylinderGeometry(0.1, 0.1, 0.06, 16), trim, k); hub.rotation.z = Math.PI / 2;
    plate(0.045, 0.52, 0.2, armour, k, [side * 0.03, 0.2, -0.02], [0, 0, side * -0.1]);
    plate(0.05, 0.1, 0.21, paint, k, [side * 0.052, 0.43, -0.02], [0, 0, side * -0.1]);
    return k;
  });
  const antenna = new THREE.Group(); antenna.position.set(0.04, 0.46, -0.06); knobs[1].add(antenna);
  add(new THREE.CylinderGeometry(0.008, 0.012, 0.3, 8), trim, antenna).position.y = 0.15;
  const tip = add(new THREE.SphereGeometry(0.03, 16, 12), glowMat, antenna, false); tip.position.y = 0.31;

  // the recording-gears, behind the chest window
  const gearGroup = new THREE.Group(); gearGroup.position.z = 0.2; chamber.add(gearGroup);
  const gears = new Map();
  const list = (spec.gears || []).slice(0, 8);
  const placed = [];
  list.forEach((g, i) => {
    const rad = Math.min(winR * 0.55, 0.075 + 0.2 * Math.sqrt(Math.max(0.01, g.weight)));
    const teeth = Math.max(8, Math.round(rad * 70));
    const geo = new THREE.ExtrudeGeometry(gearShape(rad, teeth), { depth: 0.04, bevelEnabled: true, bevelThickness: 0.005, bevelSize: 0.005, bevelSegments: 2, curveSegments: 6 });
    geo.center();
    const color = new THREE.Color().setHSL(g.hue / 360, 0.75, 0.45);
    const mat = new THREE.MeshPhysicalMaterial({ color, metalness: 0.9, roughness: 0.35, emissive: color, emissiveIntensity: 0.0, clearcoat: 0.6 });
    const m = add(geo, mat, gearGroup);
    // pack the gears inside the window: biggest first near the centre, then around it
    let pos = [0, 0, 0];
    if (i > 0) {
      for (let tries = 0; tries < 80; tries++) {
        const a = r() * Math.PI * 2, d = (0.35 + 0.65 * r()) * winR;
        const cand = [Math.cos(a) * d, Math.sin(a) * d, (i % 3) * 0.035];
        const ok = placed.every(p => Math.hypot(p.x - cand[0], p.y - cand[1]) > (p.r + rad) * 0.8);
        const inside = Math.hypot(cand[0], cand[1]) + rad * 0.5 < winR;
        if (ok && inside) { pos = cand; break; }
        if (tries === 79) pos = cand;
      }
    }
    m.position.set(...pos); placed.push({ x: pos[0], y: pos[1], r: rad });
    gears.set(g.source, { mesh: m, mat, color, rad, spin: 0, dir: i % 2 ? -1 : 1 });
  });

  return {
    head, eyes, eyeMat, glowMat, light: chamberLight, arms, pistons, antenna, knobs, wheels: gears, spinFrame: winFrame, sweepEyes: true, headW,
    palette: [[255, 122, 61], paint.color.clone().offsetHSL(0, 0.1, 0.25).toArray().map(v => Math.round(v * 255)), [127, 231, 255], [200, 210, 225], [90, 110, 160]],
    extra(s) { vents.forEach((v, i) => { v.scale.x = 1 + s.voice * (0.25 + 0.1 * (i % 3)); }); },
  };
}

// ---------- body 4: the dome ----------
// The first Remy: a round enamel robot with a glass dome on its head, the gears inside it.
function buildDome(k) {
  const { add, spec, robot } = k;
  const r = k.t;   // every choice here comes from the robot's own trait stream
  // materials: enamel body, metal trim, dark glass visor, clear dome
  const hue = r();
  const enamel = new THREE.MeshPhysicalMaterial({ color: new THREE.Color().setHSL(hue, 0.68, 0.46), metalness: 0.1, roughness: 0.3, clearcoat: 1, clearcoatRoughness: 0.06 });
  const trimKind = pick(r, ['chrome', 'brass', 'gunmetal']);
  const trim = new THREE.MeshStandardMaterial({ color: { chrome: 0xf2f4f7, brass: 0xd9b25a, gunmetal: 0x5c6470 }[trimKind], metalness: 1, roughness: trimKind === 'gunmetal' ? 0.38 : 0.16 });
  const rubber = new THREE.MeshStandardMaterial({ color: 0x23211f, roughness: 0.85 });
  const visorMat = new THREE.MeshPhysicalMaterial({ color: 0x0b0d12, metalness: 0.1, roughness: 0.05, clearcoat: 1, clearcoatRoughness: 0.02 });
  const glass = new THREE.MeshPhysicalMaterial({ color: 0xffffff, metalness: 0, roughness: 0.02, transmission: 1, thickness: 0.12, ior: 1.45, transparent: true });
  const mood0 = MOODS.curious;
  const eyeMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: new THREE.Color(mood0.eye), emissiveIntensity: 0, side: THREE.DoubleSide });
  const glowMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: new THREE.Color(0xff7a3d), emissiveIntensity: 2.0 });


  // plinth
  add(new THREE.CylinderGeometry(1.05, 1.15, 0.12, 64), trim).position.y = 0.06;
  // torso
  const bodyW = 1.35 + r() * 0.35, bodyH = 1.0 + r() * 0.25;
  const torso = add(new RoundedBoxGeometry(bodyW, bodyH, 0.9, 6, 0.2), enamel); torso.position.y = 0.2 + bodyH / 2;
  // chest speaker grille: chrome ring, glowing core, perforations
  const grille = new THREE.Group(); grille.position.set(0, torso.position.y + 0.02, 0.46); robot.add(grille);
  add(new THREE.TorusGeometry(0.3, 0.035, 16, 64), trim, grille);
  const core = add(new THREE.CircleGeometry(0.28, 48), glowMat, grille, false); core.position.z = -0.01;
  // perforations: merged into one mesh (the path tracer doesn't support instancing)
  const holeGeos = [];
  for (let ring = 0; ring <= 3; ring++) {
    const count = ring === 0 ? 1 : ring * 6;
    for (let k = 0; k < count; k++) {
      const a = (k / count) * Math.PI * 2, rr = ring * 0.075;
      const g = new THREE.CylinderGeometry(0.022, 0.022, 0.03, 10);
      g.applyMatrix4(new THREE.Matrix4().makeRotationX(Math.PI / 2).setPosition(Math.cos(a) * rr, Math.sin(a) * rr, 0.005));
      holeGeos.push(g);
    }
  }
  add(mergeGeometries(holeGeos), rubber, grille, false);
  // taught-word badges: hex nuts on the chest
  (spec.taught || []).slice(0, 8).forEach((word, i) => {
    const nut = add(new THREE.CylinderGeometry(0.06, 0.06, 0.05, 6), new THREE.MeshStandardMaterial({ color: new THREE.Color().setHSL((hue + 0.5 + i * 0.07) % 1, 0.6, 0.55), metalness: 0.9, roughness: 0.25 }));
    nut.rotation.x = Math.PI / 2; nut.position.set(bodyW / 2 - 0.16 - (i % 2) * 0.15, torso.position.y + bodyH / 2 - 0.16 - Math.floor(i / 2) * 0.15, 0.46);
  });
  // arms
  for (const side of [-1, 1]) {
    const shoulder = add(new THREE.SphereGeometry(0.13, 24, 16), trim); shoulder.position.set(side * (bodyW / 2 + 0.08), torso.position.y + bodyH / 2 - 0.15, 0);
    const arm = add(new THREE.CapsuleGeometry(0.09, 0.55, 8, 16), enamel); arm.position.set(side * (bodyW / 2 + 0.12), torso.position.y - 0.05, 0); arm.rotation.z = side * 0.08;
    const hand = add(new THREE.TorusGeometry(0.08, 0.035, 12, 24, Math.PI * 1.4), trim); hand.position.set(side * (bodyW / 2 + 0.14), torso.position.y - 0.42, 0); hand.rotation.set(Math.PI / 2, 0, side > 0 ? 0 : Math.PI);
  }
  // neck + pistons
  const neckY = torso.position.y + bodyH / 2;
  add(new THREE.CylinderGeometry(0.16, 0.2, 0.18, 32), trim).position.y = neckY + 0.06;
  const pistons = [-1, 1].map(side => {
    const outer = add(new THREE.CylinderGeometry(0.05, 0.05, 0.22, 16), trim); outer.position.set(side * 0.38, neckY + 0.1, 0);
    const rod = add(new THREE.CylinderGeometry(0.028, 0.028, 0.22, 12), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.1 }));
    rod.position.set(side * 0.38, neckY + 0.2, 0); rod.userData.y = neckY + 0.2; return rod;
  });

  // head (pivot at the neck so it can tilt)
  const head = new THREE.Group(); head.position.y = neckY + 0.16; robot.add(head);
  const headW = 1.15 + r() * 0.3, headH = 0.72 + r() * 0.18;
  add(new RoundedBoxGeometry(headW, headH, 0.85, 6, 0.18), enamel, head).position.y = headH / 2;
  const visor = add(new RoundedBoxGeometry(headW * 0.82, headH * 0.5, 0.06, 4, 0.05), visorMat, head); visor.position.set(0, headH * 0.5, 0.42);
  const eyeShape = pick(r, ['round', 'pill', 'square']);
  const eyeGeo = eyeShape === 'round' ? new THREE.CircleGeometry(0.075, 32) : eyeShape === 'pill' ? new THREE.CapsuleGeometry(0.045, 0.06, 6, 16) : new THREE.PlaneGeometry(0.13, 0.11);
  const eyes = [-1, 1].map(side => { const e = add(eyeGeo, eyeMat, head, false); e.position.set(side * headW * 0.18, headH * 0.5, 0.455); e.userData.x = side * headW * 0.18; if (eyeShape === 'pill') e.rotation.z = Math.PI / 2; return e; });
  // ear knobs (they turn with the radio dial) and antenna
  const knobs = [-1, 1].map(side => {
    const k = add(new THREE.CylinderGeometry(0.13, 0.13, 0.08, 32), trim, head); k.rotation.z = Math.PI / 2; k.position.set(side * (headW / 2 + 0.04), headH * 0.5, 0);
    const mark = add(new THREE.BoxGeometry(0.03, 0.02, 0.11), rubber, k); mark.position.set(0, 0.045, 0.05); return k;
  });
  const antenna = new THREE.Group(); antenna.position.set(headW * 0.32, headH, -0.15); head.add(antenna);
  add(new THREE.CylinderGeometry(0.012, 0.018, 0.5, 8), trim, antenna).position.y = 0.25;
  const tip = add(new THREE.SphereGeometry(0.05, 20, 14), glowMat, antenna, false); tip.position.y = 0.52;

  // the glass dome with the recording-gears inside
  const domeR = Math.min(0.66, headW * 0.47);
  const dome = new THREE.Group(); dome.position.set(-headW * 0.06, headH, 0); head.add(dome);
  add(new THREE.CylinderGeometry(domeR + 0.03, domeR + 0.05, 0.06, 48), trim, dome).position.y = 0.03;
  const domeGlass = add(new THREE.SphereGeometry(domeR, 48, 24, 0, Math.PI * 2, 0, Math.PI / 2), glass, dome, false); domeGlass.position.y = 0.06;
  const gearGroup = new THREE.Group(); gearGroup.position.y = 0.06; dome.add(gearGroup);
  const gears = new Map();
  const list = (spec.gears || []).slice(0, 8);
  const placed = [];
  list.forEach((g, i) => {
    const rad = Math.min(domeR * 0.46, 0.11 + 0.26 * Math.sqrt(Math.max(0.01, g.weight)));
    const teeth = Math.max(8, Math.round(rad * 70));
    const geo = new THREE.ExtrudeGeometry(gearShape(rad, teeth), { depth: 0.05, bevelEnabled: true, bevelThickness: 0.006, bevelSize: 0.006, bevelSegments: 2, curveSegments: 6 });
    geo.center();
    const color = new THREE.Color().setHSL(g.hue / 360, 0.6, 0.55);
    const mat = new THREE.MeshPhysicalMaterial({ color, metalness: 1, roughness: 0.28, emissive: color, emissiveIntensity: 0.0, clearcoat: 0.6 });
    const m = add(geo, mat, gearGroup);
    // pack gears upright inside the dome: biggest first near the centre, then around it
    let pos = [0, rad, 0];
    if (i > 0) {
      for (let tries = 0; tries < 60; tries++) {
        const a = r() * Math.PI, d = (0.3 + 0.7 * r()) * (domeR - rad);
        const cand = [Math.cos(a) * d, rad + Math.sin(a) * d * 0.9, (r() - 0.5) * 0.25];
        const ok = placed.every(p => Math.hypot(p.x - cand[0], p.y - cand[1]) > (p.r + rad) * 0.82);
        const inside = Math.hypot(cand[0], cand[1]) + rad < domeR * 0.98;
        if (ok && inside) { pos = cand; break; }
      }
    }
    m.position.set(...pos); placed.push({ x: pos[0], y: pos[1], r: rad });
    gears.set(g.source, { mesh: m, mat, color, rad, spin: 0, dir: i % 2 ? -1 : 1 });
  });

  const inner = new THREE.PointLight(0xffb070, 0.25, 1.8); inner.position.set(0, 0, 0.3); grille.add(inner);
  return {
    head, eyes, eyeMat, glowMat, light: inner, arms: [], pistons, antenna, knobs, wheels: gears, sweepEyes: true, headW,
    palette: [[255, 122, 61], enamel.color.clone().offsetHSL(0, 0.1, 0.15).toArray().map(v => Math.round(v * 255)), [127, 231, 255], [255, 230, 190], [120, 200, 160]],
    extra(s) { core.scale.setScalar(1 + s.voice * 0.12); },
  };
}

const BUILDERS = { radio: buildRadio, scrap: buildScrap, armour: buildArmour, dome: buildDome };

// ---------- the robot ----------
export async function createRobot(container, spec, opts = {}) {
  const style = BUILDERS[opts.style] ? opts.style : styleFor(spec.seed || 1);
  const r = rng((spec.seed || 1) ^ (style === 'scrap' ? 0x5c4a9 : 0));
  const w = container.clientWidth || 320, h = container.clientHeight || 260;
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  const phone = matchMedia('(pointer: coarse)').matches;   // phones and tablets get lighter settings
  renderer.setPixelRatio(Math.min(devicePixelRatio, phone ? 1.25 : 2));
  renderer.setSize(w, h);
  renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 0.85;
  renderer.shadowMap.enabled = !phone;   // shadows redraw the whole robot every frame: too much for a phone
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  container.classList.remove('ready', 'leaving');
  container.replaceChildren(renderer.domElement);
  renderer.domElement.style.display = 'block'; renderer.domElement.style.borderRadius = 'inherit';

  const scene = new THREE.Scene();
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--stage').trim() || '#101116';
  scene.background = new THREE.Color(bg);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.5;

  const camera = new THREE.PerspectiveCamera(30, w / h, 0.1, 50);
  const controls = new OrbitControls(camera, renderer.domElement);
  // how each body is framed: where the camera looks, and how far back it stands (the Radio's reels rise above its head)
  const framing = { radio: [1.72, 7.1], scrap: [1.58, 6.3], armour: [1.58, 6.3], dome: [1.62, 6.6] }[style];
  controls.target.set(0, framing[0], 0); controls.enableZoom = false; controls.enablePan = false; controls.enableDamping = true;
  controls.minPolarAngle = Math.PI * 0.34; controls.maxPolarAngle = Math.PI * 0.56;
  controls.minAzimuthAngle = -0.9; controls.maxAzimuthAngle = 0.9;
  // stand far enough back that the shoulders fit a narrow (phone) stage
  function fitCamera(W, H) {
    const aspect = W / H, tan = Math.tan(THREE.MathUtils.degToRad(15));
    const dist = Math.max(framing[1], 3.45 / (2 * tan * aspect));
    const dir = camera.position.clone().sub(controls.target);
    if (dir.lengthSq() < 0.01) dir.set(0.16, 0.1, 1);
    camera.position.copy(controls.target).add(dir.normalize().multiplyScalar(dist));
    camera.aspect = aspect; camera.updateProjectionMatrix();
  }
  fitCamera(w, h);

  // lights: warm key with soft shadows, a strong cool rim and a warm kicker for the edges
  const key = new THREE.DirectionalLight(0xfff1e0, 1.45); key.position.set(3, 5, 4); key.castShadow = true;
  key.shadow.mapSize.set(phone ? 1024 : 2048, phone ? 1024 : 2048); key.shadow.radius = 5; key.shadow.bias = -0.0004; key.shadow.normalBias = 0.03;   // bias: no speckled self-shadowing
  key.shadow.camera.near = 1; key.shadow.camera.far = 15;
  Object.assign(key.shadow.camera, { left: -3, right: 3, top: 4.5, bottom: -1 });
  const rim = new THREE.DirectionalLight(0x8fd0ff, 2.4); rim.position.set(-4, 3, -3);
  const rim2 = new THREE.DirectionalLight(0xffa46b, 0.9); rim2.position.set(4, 2, -3);
  scene.add(key, rim, rim2, new THREE.AmbientLight(0xffffff, 0.12));
  const floor = new THREE.Mesh(new THREE.CircleGeometry(4, 64), new THREE.ShadowMaterial({ opacity: 0.3 }));
  floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; scene.add(floor);

  // the world behind: painted layers (worlds.js) fixed to the camera, which slide by different amounts as the view turns
  scene.add(camera);
  const worldKey = opts.world || worldFor(spec.seed || 1), backdrop = [];
  let paintedAspect = 0;
  // worlds with a sun follow the visitor's clock: full colour by day, warm at dawn and dusk, blue at night
  const hour = new Date().getHours() + new Date().getMinutes() / 60;
  const daylight = !DAYLIT[worldKey] || (hour >= 7.5 && hour < 16.5) ? new THREE.Color(1, 1, 1)
    : (hour >= 5.5 && hour < 19.5) ? new THREE.Color(1, 0.84, 0.74) : new THREE.Color(0.42, 0.5, 0.8);
  function paintBackdrop(aspect) {
    for (const b of backdrop) { camera.remove(b.mesh); b.mesh.material.map.dispose(); b.mesh.material.dispose(); b.mesh.geometry.dispose(); }
    backdrop.length = 0; paintedAspect = aspect;
    const painted = paintWorld(worldKey, spec.seed || 1, aspect, false, phone ? { scale: 0.6, flat: true } : null);
    [...painted.layers, painted.front].forEach((cv, i) => {
      const front = i === painted.layers.length, D = front ? 1.2 : 30 - i;
      const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.generateMipmaps = false; tex.minFilter = THREE.LinearFilter;
      if (front || cv.fx?.scroll) tex.wrapS = tex.wrapT = THREE.RepeatWrapping;   // the weather and some layers drift (see frame)
      const span = 2 * D * Math.tan(THREE.MathUtils.degToRad(15)) * 1.12;   // a little larger than the view, so it can slide
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(span * aspect, span), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, depthTest: !front }));
      mesh.position.z = -D; mesh.renderOrder = front ? 20 : -20 + i; camera.add(mesh);
      mesh.material.color.copy(front ? new THREE.Color(1, 1, 1) : daylight);
      backdrop.push({ mesh, span, aspect, front, i, fx: front ? null : cv.fx, k: front ? 1 : painted.layers.length > 1 ? 0.12 + 0.88 * i / (painted.layers.length - 1) : 0.3 });
    });
  }
  paintBackdrop(w / h);
  // the world lights the robot: its own colours on the main light and the two edge lights
  const lit = LIGHTS[worldKey] || LIGHTS.alpine, night = daylight.r < 0.6 ? 0.6 : 1;
  // light on black: little light from the front, so the body falls into shadow; the two edge lights draw its outline in the world's colours
  const white = new THREE.Color(0xffffff);
  key.color.setHex(0xffffff); key.intensity = 0.5; rim.color.setHex(lit.rim[0]).lerp(white, 0.1); rim.intensity = 3.4; rim2.color.setHex(lit.rim2[0]).lerp(white, 0.1); rim2.intensity = 2.4;
  scene.environmentIntensity = 0.22;
  if (night < 1) rim.color.lerp(new THREE.Color(0x6f8cff), 0.5);
  const keyBase = key.intensity, stormy = worldKey === 'storm', indoors = worldKey === 'reef' || worldKey === 'workshop';
  let flash = 0, nextFlash = 3 + Math.random() * 5, flashOK = 0, dim = 1;
  // a mirror on the ground, where the world's ground would have one (not on phones: it draws the robot twice)
  if (REFLECT[worldKey] && !phone) {
    const mirror = new Reflector(new THREE.CircleGeometry(2.7, 48), { textureWidth: 512, textureHeight: 512, clipBias: 0.003, shader: MIRROR });
    mirror.rotation.x = -Math.PI / 2; mirror.position.y = 0.004; mirror.renderOrder = -5;
    mirror.material.transparent = true; mirror.material.depthWrite = false; mirror.material.uniforms.strength.value = REFLECT[worldKey];
    const inner = mirror.onBeforeRender;
    mirror.onBeforeRender = (rn, sc, cam) => {
      const bg = scene.background, alpha = rn.getClearAlpha(), was = camera.children.map(c => c.visible);
      camera.children.forEach(c => { c.visible = false; }); floor.visible = false; scene.background = null; rn.setClearAlpha(0);
      inner.call(mirror, rn, sc, cam);
      rn.setClearAlpha(alpha); scene.background = bg; floor.visible = true; camera.children.forEach((c, i) => { c.visible = was[i]; });
    };
    scene.add(mirror);
  }

  const robot = new THREE.Group(); scene.add(robot);
  const add = (geo, mat, parent = robot, shadow = true) => { const m = new THREE.Mesh(geo, mat); m.castShadow = shadow; m.receiveShadow = shadow; parent.add(m); return m; };
  // a hard-edged plate: a box with a small chamfer
  const plate = (x, y, z, mat, parent = robot, at = [0, 0, 0], rot = [0, 0, 0]) => {
    const m = add(new RoundedBoxGeometry(x, y, z, 2, Math.min(0.03, x / 4, y / 4, z / 4)), mat, parent);
    m.position.set(...at); m.rotation.set(...rot); return m;
  };
  const rig = BUILDERS[style]({ r, add, plate, spec, robot, t: rng(((spec.seed || 1) * 2654435761) >>> 0) });
  const { head, eyes, eyeMat, glowMat, arms, pistons, antenna, knobs, wheels } = rig;
  for (const arm of arms) arm.restY = arm.pauldron.position.y;

  // what it carries: an extra that changes its outline (worlds.js picks it from the seed)
  const carried = kit(spec.seed || 1), box = new THREE.Box3().setFromObject(robot), size = box.getSize(new THREE.Vector3());
  const accent = rig.palette?.[0] || [255, 170, 90], accentCol = new THREE.Color(accent[0] / 255, accent[1] / 255, accent[2] / 255);
  const kitMat = new THREE.MeshStandardMaterial({ color: 0x2b2e38, metalness: 0.85, roughness: 0.35 });
  const kitGlow = new THREE.MeshStandardMaterial({ color: 0x111111, emissive: accentCol, emissiveIntensity: 2.2 });
  const backZ = Math.max(box.min.z, -0.8), shoulderY = box.min.y + size.y * 0.6, topY = Math.min(box.max.y, 2.98);
  let drone = null, halo = null, cape = null, flag = null; const flames = [];
  if (carried?.key === 'drone') {
    drone = new THREE.Group();
    add(new THREE.SphereGeometry(0.13, 20, 14), kitMat, drone); add(new THREE.SphereGeometry(0.05, 12, 10), kitGlow, drone).position.z = 0.11;
    const hoop = add(new THREE.TorusGeometry(0.2, 0.014, 8, 40), kitGlow, drone); hoop.rotation.x = Math.PI / 2;
    for (const sx of [-1, 1]) { const fin = add(new THREE.BoxGeometry(0.12, 0.02, 0.07), kitMat, drone); fin.position.set(sx * 0.19, 0.03, 0); }
    scene.add(drone);
  } else if (carried?.key === 'jetpack') {
    const pack = new THREE.Group(); pack.position.set(0, shoulderY, backZ - 0.1); robot.add(pack);
    for (const sx of [-1, 1]) {
      const tank = add(new THREE.CapsuleGeometry(0.17, 0.62, 6, 16), kitMat, pack); tank.position.set(sx * size.x * 0.24, 0.1, 0);
      const band = add(new THREE.TorusGeometry(0.175, 0.02, 8, 24), kitGlow, pack); band.rotation.x = Math.PI / 2; band.position.set(sx * size.x * 0.24, 0.25, 0);
      const nozzle = add(new THREE.ConeGeometry(0.15, 0.2, 16, 1, true), kitMat, pack); nozzle.position.set(sx * size.x * 0.24, -0.45, 0);
      const flame = add(new THREE.ConeGeometry(0.09, 0.5, 12), new THREE.MeshStandardMaterial({ color: 0x111111, emissive: 0x6fd0ff, emissiveIntensity: 3, transparent: true, opacity: 0.85 }), pack, false);
      flame.rotation.x = Math.PI; flame.position.set(sx * size.x * 0.24, -0.78, 0); flames.push(flame);
    }
  } else if (carried?.key === 'halo') {
    halo = new THREE.Group(); halo.position.set(0, topY + 0.16, 0); robot.add(halo);
    add(new THREE.TorusGeometry(0.5, 0.022, 10, 64), kitGlow, halo, false).rotation.x = Math.PI / 2;
    const second = add(new THREE.TorusGeometry(0.62, 0.01, 8, 64), kitMat, halo, false); second.rotation.x = Math.PI / 2 + 0.3;
  } else if (carried?.key === 'cape') {
    cape = new THREE.Group(); cape.position.set(0, shoulderY + 0.15, backZ - 0.05); robot.add(cape);
    for (let i = 0; i < 7; i++) {
      const u = i / 6 - 0.5, reach = size.x * (0.5 + Math.abs(u) * 0.5);
      const curve = new THREE.CatmullRomCurve3([new THREE.Vector3(u * size.x * 0.5, 0, 0), new THREE.Vector3(u * reach * 1.1, -0.5, -0.22), new THREE.Vector3(u * reach * 1.5, -(shoulderY - 0.25) * 0.75, -0.12 - r() * 0.2), new THREE.Vector3(u * reach * 1.7, -(shoulderY - 0.2), 0.05)]);
      add(new THREE.TubeGeometry(curve, 20, 0.022 + r() * 0.014, 6), kitMat, cape);
      const tip = add(new THREE.SphereGeometry(0.04, 10, 8), kitGlow, cape, false); tip.position.copy(curve.getPoint(1));
    }
  } else if (carried?.key === 'pennant') {
    const mast = new THREE.Group(); mast.position.set(-size.x * 0.3, shoulderY, backZ - 0.05); robot.add(mast);
    const h = topY - shoulderY + 0.55; add(new THREE.CylinderGeometry(0.014, 0.014, h, 8), kitMat, mast).position.y = h / 2;
    const shape = new THREE.Shape(); shape.moveTo(0, 0); shape.lineTo(0.55, -0.13); shape.lineTo(0, -0.28);
    flag = add(new THREE.ShapeGeometry(shape), new THREE.MeshStandardMaterial({ color: accentCol, emissive: accentCol, emissiveIntensity: 0.35, side: THREE.DoubleSide, roughness: 0.8 }), mast, false); flag.position.y = h;
  }

  // a rare roll plates the whole body in chrome or gold; the rarest runs with molten seams
  const roll = rarity(spec.seed || 1);
  let lava = null; const lavaMats = [];
  if (roll.finish === 'molten') {
    lava = canvasTexture(256, (g, sz) => {
      g.fillStyle = '#000'; g.fillRect(0, 0, sz, sz); g.lineJoin = 'round';
      for (const [w, c, blur] of [[9, '#7a1c00', 10], [3.5, '#ff7a1a', 6], [1.2, '#fff0b0', 0]]) {
        const rr = rng(77); g.strokeStyle = c; g.lineWidth = w; g.shadowColor = '#ff5a14'; g.shadowBlur = blur;
        for (let i = 0; i < 9; i++) { let x = rr() * sz, y = rr() * sz; g.beginPath(); g.moveTo(x, y); for (let k = 0; k < 7; k++) { x += (rr() - 0.5) * 90; y += (rr() - 0.5) * 90; g.lineTo(x, y); } g.stroke(); }
      }
    });
    lava.wrapS = lava.wrapT = THREE.RepeatWrapping;
    robot.traverse(o => {
      const m = o.material;
      if (!m || !m.isMeshStandardMaterial || lavaMats.includes(m) || m.transparent || m.emissiveIntensity > 0.2 && m.emissive.getHex()) return;
      lavaMats.push(m); m.color.lerp(new THREE.Color(0x14100e), 0.9); m.metalness = 0.55; m.roughness = 0.4; m.emissive.setHex(0xff5a14); m.emissiveMap = lava; m.emissiveIntensity = 2; m.needsUpdate = true;
    });
  } else if (roll.finish) {
    const tint = new THREE.Color(roll.finish === 'gold' ? 0xffc64a : 0xdfe6f0), done = new Set();
    robot.traverse(o => {
      const m = o.material;
      if (!m || !m.isMeshStandardMaterial || done.has(m) || m.transparent || m.emissiveIntensity > 0.2 && m.emissive.getHex()) return;
      done.add(m); m.color.lerp(tint, 0.88); m.metalness = 1; m.roughness = Math.min(m.roughness, roll.finish === 'gold' ? 0.28 : 0.16); m.envMapIntensity = 1.6;
    });
  }
  // light on black: the body goes dark and every hard edge is drawn as a thin line of light. Its glowing parts keep the robot's own colour.
  const lineCol = roll.finish === 'gold' ? new THREE.Color(1.5, 1.1, 0.5) : roll.finish === 'molten' ? new THREE.Color(1.5, 0.6, 0.25) : roll.finish === 'chrome' ? new THREE.Color(1.5, 1.6, 1.8) : accentCol.clone().lerp(new THREE.Color(1, 1, 1), 0.25).multiplyScalar(1.5);   // its own colour, bright enough to glow
  const lineMat = new THREE.LineBasicMaterial({ color: lineCol, transparent: true, opacity: roll.finish ? 0.9 : 0.8 });
  const dark = new Set(), meshes = [];
  robot.traverse(o => { if (o.isMesh) meshes.push(o); });
  for (const o of meshes) {
    const m = o.material; if (!m || !m.isMeshStandardMaterial || m.transparent || m.emissiveIntensity > 0.2 && m.emissive.getHex()) continue;
    if (!dark.has(m)) { dark.add(m); if (!roll.finish) { { const hsl = {}; m.color.getHSL(hsl); m.color.setHSL(hsl.h, Math.min(1, hsl.s * 1.6 + 0.1), hsl.l * 0.3); } m.metalness = Math.max(m.metalness, 0.55); m.roughness = Math.min(m.roughness, 0.5); } }
    if (phone) { if (!o.geometry.boundingSphere) o.geometry.computeBoundingSphere(); if (o.geometry.boundingSphere.radius < 0.14) continue; }   // phones skip the smallest parts' outlines
    const lines = new THREE.LineSegments(new THREE.EdgesGeometry(o.geometry, 32), lineMat); lines.raycast = () => {}; o.add(lines);
  }

  // the build reveal: each top-level part sits in a holder that can drop it into place, lowest first
  const parts = robot.children.slice().map(c => {
    const y = new THREE.Box3().setFromObject(c).getCenter(new THREE.Vector3()).y, hold = new THREE.Group();
    robot.add(hold); hold.add(c); return { hold, y };
  }).sort((a, b) => a.y - b.y);
  let revealAt = -1, revealDone = null;
  // thinking routines (see frame)
  let thinkMode = '', thinkAt = -9, thinkDur = 0, thinkSide = 1;
  // idle life
  const temper = spec.temper?.key;
  let gazeX = 0, gazeY = 0, gx = 0, gy = 0, nextGlance = 2, ptr = null, ptrAt = -1e9, act = 'wave', actAt = 1.2, nextAct = 10 + Math.random() * 8, wave = 0;
  const onPtr = (e) => { const b = container.getBoundingClientRect(); if (!b.width) return; ptr = [(e.clientX - (b.left + b.width / 2)) / (b.width / 2), (e.clientY - (b.top + b.height / 2)) / (b.height / 2)]; ptrAt = performance.now(); };
  addEventListener('pointermove', onPtr, { passive: true });
  // it grows with use: a ring of light round its feet for each step up in standing
  const rings = [];
  for (let i = 0; i < rank(spec.replies)[0]; i++) {
    const c = rig.palette?.[i % (rig.palette.length || 1)] || [255, 170, 90];
    const ring = new THREE.Mesh(new THREE.TorusGeometry(1.42 + i * 0.13, 0.012, 8, 96), new THREE.MeshStandardMaterial({ color: 0x111111, emissive: new THREE.Color(c[0] / 255, c[1] / 255, c[2] / 255), emissiveIntensity: 2.4 }));
    ring.rotation.x = Math.PI / 2; ring.position.y = 0.02; scene.add(ring); rings.push(ring);
  }
  // a shooting star crosses the sky when Remy starts to speak, and now and then on its own
  const starTex = canvasTexture(128, (g, sz) => {
    const gr = g.createLinearGradient(0, 0, sz, 0); gr.addColorStop(0, 'rgba(255,255,255,0)'); gr.addColorStop(0.85, 'rgba(210,235,255,.9)'); gr.addColorStop(1, '#fff');
    g.clearRect(0, 0, sz, sz); g.fillStyle = gr; g.beginPath(); g.moveTo(0, sz / 2); g.lineTo(sz, sz / 2 - 3); g.lineTo(sz, sz / 2 + 3); g.fill();
  });
  const star = new THREE.Mesh(new THREE.PlaneGeometry(3.2, 3.2), new THREE.MeshBasicMaterial({ map: starTex, transparent: true, depthWrite: false, opacity: 0, blending: THREE.AdditiveBlending }));
  star.position.z = -29.5; star.renderOrder = -19.5; star.rotation.z = -0.5; camera.add(star);
  let starAt = -1, starFrom = [0, 0], nextStar = 6 + r() * 10, wasPlaying = false;
  const antennaRest = antenna.userData.z || 0;

  // bloom for the eyes, lights and glowing parts
  // The glow pass draws into its own buffer, which would skip the browser's edge smoothing and leave
  // jagged, crawling edges; a multisampled buffer keeps them smooth.
  const smooth = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, samples: phone ? 2 : 4 });
  const composer = new EffectComposer(renderer, smooth);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(phone ? w / 2 : w, phone ? h / 2 : h), 0.45, 0.5, 0.95); composer.addPass(bloom);
  composer.addPass(new OutputPass());

  // ---------- ray-traced idle portrait ----------
  // After a few seconds with no audio and no dragging, freeze the pose and let a
  // GPU path tracer render the scene properly: glass refracts, the eyes light the
  // visor, shadows soften. Any interaction returns to real time.
  let canTrace = opts.portrait === true && !matchMedia('(pointer: coarse)').matches && innerWidth >= 700;
  const SETTLED = 60;     // samples before the ray-traced picture is shown
  let tracer = null, tracing = false, lastActive = performance.now(), saved = null;
  const badge = document.createElement('div');
  Object.assign(badge.style, { position: 'absolute', left: '14px', bottom: '10px', font: '12px ui-sans-serif, system-ui', color: '#8d93a0', pointerEvents: 'none', display: 'none', zIndex: 1 });
  container.style.position = container.style.position || 'relative'; container.append(badge);
  const activity = () => { lastActive = performance.now(); if (tracing) stopTracing(); };
  renderer.domElement.addEventListener('pointerdown', activity);
  renderer.domElement.addEventListener('wheel', activity, { passive: true });
  async function startTracing() {
    tracing = true;
    try {
      if (!tracer) {
        const { WebGLPathTracer, GradientEquirectTexture } = await import('three-gpu-pathtracer');
        tracer = new WebGLPathTracer(renderer);
        // Early passes of a path tracer are pure grain, so nothing is shown until it has settled:
        // the last real-time frame stays up, then the finished picture fades in.
        tracer.tiles.set(2, 2); tracer.bounces = 5; tracer.transmissiveBounces = 6; tracer.filterGlossyFactor = 0.6;
        tracer.minSamples = SETTLED; tracer.rasterizeScene = false; tracer.fadeDuration = 900;
        const sky = new GradientEquirectTexture();
        sky.topColor.set(0xfff6ea); sky.bottomColor.set(scene.background); sky.update();
        saved = { sky };
      }
      if (!tracing) return;
      // the tracer wants a real equirect environment and a matte floor that catches light
      saved.env = scene.environment; saved.floorMat = floor.material;
      scene.environment = saved.sky;
      floor.material = new THREE.MeshStandardMaterial({ color: scene.background, roughness: 1 });
      tracer.setScene(scene, camera);
    } catch (e) { console.warn('path tracing unavailable', e); tracing = false; tracer = null; canTrace = false; }   // don't keep retrying
  }
  function stopTracing() {
    tracing = false; badge.style.display = 'none';
    if (saved?.env) { scene.environment = saved.env; floor.material = saved.floorMat; saved.env = null; }
  }

  // ---------- animation state ----------
  let audio = null, timeline = [], analyser = null, buf = null, mood = MOODS.curious, energy = 0.6, station = null;
  let listening = false, micLevel = null, thinking = false, heard = 0;
  const clock = new THREE.Clock();
  let blinkAt = 2 + r() * 3, power = 0, shiftAt = 0.2, lean = 0;   // shiftAt: when the last plate-shift began (boot-up on load)

  function level() {
    if (!analyser) return 0;
    analyser.getFloatTimeDomainData(buf);
    let s = 0; for (const v of buf) s += v * v;
    return Math.min(1, Math.sqrt(s / buf.length) * 5);
  }
  function current(t) { return timeline.find(seg => t >= seg.start && t < seg.end); }
  let out = 0;   // Remy's own loudness, for the page (the orb follows it)

  function frame() {
    const playing = audio && !audio.paused && !audio.ended;
    const busy = playing || listening || thinking;
    if (busy) lastActive = performance.now();
    if (tracing) {
      if (busy) stopTracing();
      else {
        if (tracer && saved?.env !== undefined && saved.env !== null && tracer.samples < 400) {
          tracer.renderSample();
          if (tracer.samples >= SETTLED) { badge.style.display = 'block'; badge.textContent = 'ray-traced'; }
        }
        clock.getDelta();
        raf = requestAnimationFrame(frame); return;
      }
    } else if (canTrace && !busy && performance.now() - lastActive > 8000 && !document.hidden) {
      startTracing(); raf = requestAnimationFrame(frame); return;
    }
    // nothing happening: draw every other frame (the world still drifts); off screen: draw nothing
    if (offscreen || (!busy && revealAt < 0 && frames > 90 && performance.now() - lastActive > 1500 && (frames & 1))) { frames++; raf = requestAnimationFrame(frame); return; }
    frames++;
    if (frames === 30) measured = performance.now();
    if (frames === 90 && (performance.now() - measured) / 60 > 30 && renderer.getPixelRatio() > 1) { renderer.setPixelRatio(1); composer.setPixelRatio(1); resize(); }   // a slow device: draw fewer pixels
    const dt = Math.min(0.05, clock.getDelta()), T = clock.elapsedTime;
    const seg = playing ? current(audio.currentTime) : null;
    const g = seg?.kind === 'gesture' ? seg.gesture : null;
    const p = seg ? (audio.currentTime - seg.start) / Math.max(0.01, seg.end - seg.start) : 0;   // progress in segment
    const lvl = playing ? level() : 0;
    out = lvl;
    heard += ((listening && micLevel ? Math.min(1, micLevel()) : 0) - heard) * 0.3;
    lean += ((listening ? 1 : 0) - lean) * 0.08;
    // a plate-shift: shoulders lift, forearms turn (boot-up, transform, starting to listen)
    // thinking: a run of different routines, a new one every couple of seconds, so it is plain that it is working
    if (thinking && T - thinkAt > thinkDur) {
      const modes = ['scan', 'ponder', 'compute', 'tune', 'pace', 'lookup', 'nod'].filter(m => m !== thinkMode);
      thinkMode = modes[Math.floor(Math.random() * modes.length)]; thinkAt = T; thinkDur = 1.7 + Math.random() * 1.5; thinkSide = Math.random() < 0.5 ? -1 : 1;
    }
    if (!thinking) { thinkMode = ''; thinkAt = -9; }
    if (thinkMode === 'compute' && T - shiftAt > 1.0) shiftAt = T;   // plates shift, again and again
    const since = T - shiftAt;
    const shift = Math.max(since >= 0 && since < 0.9 ? Math.sin((since / 0.9) * Math.PI) : 0, g === 'transform' || g === 'bootup' ? Math.sin(p * Math.PI) : 0);

    // body: slow idle sway; a little lift while speaking; leaning in to listen
    robot.position.y = Math.sin(T * 1.3) * 0.01 + (seg?.kind === 'speech' ? lvl * 0.02 : 0);
    robot.rotation.x = lean * 0.05;
    // head: mood tilt, small nods with the voice, gesture moves
    let tiltZ = (mood.tilt || 0) * 0.7, tiltX = -(mood.look || 0), turnY = Math.sin(T * 0.4) * 0.05;
    if (seg?.kind === 'speech') tiltX += lvl * 0.06;
    if (g === 'transform') turnY += Math.sin(p * Math.PI) * 0.4;
    if (g === 'glitch') { head.position.x = (Math.random() - 0.5) * 0.02; } else head.position.x = 0;
    if (g === 'powerdown' || g === 'winddown') tiltX += p * 0.25;
    // idle life: it looks about, follows your pointer (the shy one looks away), and now and then does something in character
    const calm = !playing && !listening && !thinking && revealAt < 0;
    if (ptr && performance.now() - ptrAt < 2500) { const way = temper === 'shy' ? -0.6 : 1; gx = Math.max(-1, Math.min(1, ptr[0])) * 0.42 * way; gy = Math.max(-1, Math.min(1, ptr[1])) * 0.16 * way; }
    else if (T > nextGlance) {
      nextGlance = T + (2.5 + Math.random() * 4) * (temper === 'deadpan' ? 2.5 : 1);
      gx = (Math.random() - 0.5) * (temper === 'deadpan' ? 0.2 : 0.7); gy = (Math.random() - 0.5) * 0.2 + (temper === 'wistful' ? -0.2 : temper === 'shy' ? 0.1 : 0);
    }
    gazeX += (gx - gazeX) * 0.06; gazeY += (gy - gazeY) * 0.06;
    if (calm && T > nextAct) { nextAct = T + 9 + Math.random() * 10; actAt = T; act = { theatrical: 'bow', cheerful: 'wave', grumpy: 'shake', wistful: 'sigh', shy: 'duck' }[temper] || (Math.random() < 0.4 ? 'wave' : 'none'); }
    const au = (T - actAt) / 1.9, swell = au >= 0 && au < 1 ? Math.sin(au * Math.PI) : 0;
    wave = act === 'wave' ? swell : 0;
    if (calm || swell) {
      turnY += gazeX; tiltX += gazeY;
      if (act === 'bow') { robot.rotation.x += swell * 0.3; tiltX += swell * 0.3; }
      if (act === 'shake') turnY += Math.sin(au * Math.PI * 5) * 0.3 * swell;
      if (act === 'sigh') { tiltX -= swell * 0.3; robot.position.y += swell * 0.03; }
      if (act === 'duck') { tiltX += swell * 0.25; tiltZ += swell * 0.15; }
      if (act === 'wave') robot.position.y += Math.abs(Math.sin(au * Math.PI * 4)) * 0.03 * swell;
    }
    if (listening) { tiltZ = 0.1; tiltX = 0.1 + heard * 0.05; turnY = 0; }
    let chin = 0, antFast = 0, sway = 0;
    if (thinking) {
      const e = T - thinkAt, u = Math.min(1, e / 0.35), k = thinkSide; tiltZ = 0;
      switch (thinkMode) {
        case 'scan': tiltX -= 0.05; turnY = Math.sin(e * 2.2) * 0.5; break;                                   // sweeps the room
        case 'ponder': tiltX -= 0.22 * u; turnY = k * 0.3 * u; tiltZ = k * 0.16 * u; chin = u; break;          // hand to chin, eyes up
        case 'compute': tiltX += 0.12 * u; turnY = Math.sin(T * 7) * 0.04; robot.position.y += Math.abs(Math.sin(T * 6)) * 0.025; break;   // head down, plates shifting
        case 'tune': turnY = k * 0.18 * u; tiltZ = Math.sin(T * 3) * 0.1; antFast = 1; break;                  // fiddles with its aerial
        case 'pace': sway = Math.sin(e * 2.6) * 0.07; turnY = Math.sin(e * 2.6) * 0.25; break;                 // rocks from foot to foot
        case 'lookup': tiltX -= 0.34 * u; turnY = Math.sin(T * 0.9) * 0.12; break;                             // stares at the sky
        default: tiltX += Math.sin(e * 7) * 0.14; turnY = k * 0.1; break;                                      // nods to itself
      }
    }
    robot.rotation.z += (sway - robot.rotation.z) * 0.2;
    head.rotation.x += (tiltX - head.rotation.x) * 0.15; head.rotation.y += (turnY - head.rotation.y) * 0.15; head.rotation.z += (tiltZ - head.rotation.z) * 0.15;

    // shoulders and arms
    for (const arm of arms) {
      arm.pauldron.rotation.z = arm.side * -(shift * 0.4 + lean * 0.06);
      arm.pauldron.position.y = arm.restY + shift * 0.07;
      arm.upper.rotation.x = -lean * 0.12 - shift * 0.1;
      arm.fore.rotation.x = -shift * 0.6 - lean * 0.25 - (seg?.kind === 'speech' ? lvl * 0.08 : 0);
      arm.fore.rotation.y = arm.side * shift * 0.9;
    }
    { const hand = arms[1] || arms[0]; if (hand) { hand.upper.rotation.x -= wave * 0.9; hand.fore.rotation.x -= wave * 1.3; hand.fore.rotation.z = Math.sin(T * 10) * 0.4 * wave; } }
    if (thinking) {
      const e = T - thinkAt, hand = thinkSide > 0 ? (arms[1] || arms[0]) : arms[0];
      if (thinkMode === 'ponder' && hand) { hand.upper.rotation.x -= 0.7 * chin; hand.fore.rotation.x -= 1.5 * chin; }
      if (thinkMode === 'tune' && hand) { hand.upper.rotation.x -= 0.5; hand.fore.rotation.x -= 0.9; hand.fore.rotation.z = Math.sin(T * 8) * 0.25; }
      if (thinkMode === 'pace') arms.forEach((a, i) => { a.upper.rotation.x += Math.sin(e * 2.6 + i * Math.PI) * 0.35; });
      if (thinkMode === 'compute') for (const a of arms) a.fore.rotation.x -= 0.3 + Math.abs(Math.sin(T * 6)) * 0.2;
    }
    if (rig.spinFrame) rig.spinFrame.rotation.z = (rig.spinFrame.userData.rest || 0) + shift * Math.PI * 2 / (rig.spinFrame.userData.sides || 6);

    // pistons: transform and hydraulic push them out
    const push = Math.max(shift, g === 'hydraulic' ? Math.sin(p * Math.PI) : 0);
    pistons.forEach((rod, i) => { rod.position.y = rod.userData.y + push * 0.1 + (i ? 0.01 : 0) * Math.sin(T * 9) * push; });

    // antenna: warble wobbles it, static flickers the tip
    antenna.rotation.z = antennaRest + Math.sin(T * (g === 'warble' ? 22 : 1.6)) * (g === 'warble' ? 0.25 : 0.04) + antFast * Math.sin(T * 18) * 0.3;
    // the glowing parts and the inner light: the voice (or, while listening, yours)
    const voice = listening ? heard : lvl;
    glowMat.emissiveIntensity = g === 'static' ? 1 + Math.random() * 2.5 : thinking ? 1.2 + Math.sin(T * 4) * 0.6 : 1.3 + voice * 3.2;
    rig.light.intensity = 0.2 + voice * 1.2 + (thinking ? 0.3 + Math.sin(T * 3) * 0.2 : 0);

    // eyes: mood shape and colour, blinking, glitch flicker, scan sweep, power up/down
    if (g === 'tune' || g === 'bootup') power = Math.min(1, p * 1.2);
    else if (g === 'powerdown' || g === 'winddown') power = Math.max(0.15, 1 - p);
    else if (!playing) power += (1 - power) * 0.04; else power = Math.max(power, 0.95);
    blinkAt -= dt; let blink = 1;
    if (blinkAt < 0) { blink = 0.1; if (blinkAt < -0.12) blinkAt = 2.5 + Math.random() * 3.5; }
    eyeMat.emissive.setHex(listening ? 0xbdf3ff : thinking ? 0xffc46b : mood.eye);
    eyeMat.emissiveIntensity = (g === 'glitch' ? (Math.random() < 0.5 ? 0.3 : 3.4) : listening ? 2.4 + heard * 2 : 2.6) * power;
    const sweep = !rig.sweepEyes ? 0 : g === 'scan' ? Math.sin(p * Math.PI * 2) * 0.05 : thinking ? Math.sin(T * 2.2) * 0.035 : 0;
    eyes.forEach((e, i) => {
      e.scale.y = (listening ? 1.25 : mood.scaleY) * blink * (mood.odd && i ? 0.6 : 1) * (g === 'warble' ? 1 + Math.sin(T * 30) * 0.2 : 1);
      e.position.x = e.userData.x + sweep;
    });

    // reels or gears: the speaking recording's wheel spins and glows; while thinking they all turn
    for (const [src, wheel] of wheels) {
      const active = seg?.kind === 'speech' && seg.source === src;
      const target = active ? 5 + 6 * energy : thinking ? 2.2 : 0.25;
      wheel.spin += (target - wheel.spin) * 0.08;
      wheel.mesh.rotation.z += wheel.dir * wheel.spin * dt * (0.12 / wheel.rad);
      wheel.mat.emissiveIntensity += ((active ? 0.9 + lvl * 1.6 : 0) - wheel.mat.emissiveIntensity) * 0.15;
    }

    // ears: perk forward to listen, twitch on a shift, follow the radio dial
    knobs.forEach((kn, i) => { kn.rotation.x = (station != null ? (station - 88) * 0.35 * (i ? 1 : -1) : 0) + lean * 0.3 + shift * 0.35 * (i ? 1 : -1); });

    rig.extra({ T, dt, g, p, seg, lvl, voice, heard, lean, shift, power, listening, thinking, station, energy });

    // the world: weather drifts, the rings breathe, a star crosses
    const drift = MOTION[worldKey] || [0, 0];
    for (const b of backdrop) if (b.front) { b.mesh.material.map.offset.x = (T * drift[0]) % 1; b.mesh.material.map.offset.y = (T * drift[1]) % 1; }
    rings.forEach((ring, i) => { ring.material.emissiveIntensity = 1.8 + Math.sin(T * 1.6 + i * 1.3) * 0.7 + lvl * 3; });
    if (!indoors && ((playing && !wasPlaying) || T > nextStar || (thinking && starAt < 0))) { starAt = T; nextStar = T + 9 + Math.random() * 14; starFrom = [(Math.random() - 0.3) * 7, 3 + Math.random() * 2.5]; }
    wasPlaying = playing;
    if (starAt >= 0) {
      const u = (T - starAt) / (thinking ? 0.45 : 0.8);
      if (u >= 1) { starAt = -1; star.material.opacity = 0; }
      else { star.position.x = starFrom[0] + u * 6; star.position.y = starFrom[1] - u * 3.3; star.material.opacity = Math.sin(u * Math.PI); }
    }
    if (revealAt === Infinity) { revealAt = T; shiftAt = T + 2.4; }
    if (revealAt >= 0) {
      const e = T - revealAt, step = Math.min(0.13, 1.7 / parts.length);
      parts.forEach((part, i) => {
        const u = Math.max(0, Math.min(1, (e - 0.7 - i * step) / 0.42)), back = 1 + 2.2 * Math.pow(u - 1, 3) + 1.2 * Math.pow(u - 1, 2);   // lands with a small bounce
        part.hold.visible = u > 0; part.hold.position.y = (1 - back) * 3.2;
      });
      const world = backdrop.filter(b => !b.front);
      world.forEach((b, i) => { b.mesh.material.opacity = Math.max(0, Math.min(1, (e - i * 0.22) / 0.5)); });
      if (e > 0.7 + parts.length * step + 0.5) { revealAt = -1; for (const part of parts) { part.hold.visible = true; part.hold.position.y = 0; } for (const b of backdrop) b.mesh.material.opacity = 1; revealDone?.(); }
    }
    controls.update();
    const az = controls.getAzimuthalAngle() / 0.9, tilt = (controls.getPolarAngle() - Math.PI / 2) / 0.4;
    // the sky dims while Remy thinks; lightning strikes in the storm, and on a loud word elsewhere
    dim += ((thinking ? 0.5 : 1) - dim) * 0.06;
    if ((stormy && T > nextFlash) || (lvl > 0.7 && T > flashOK && !indoors)) { flash = 1; nextFlash = T + 3 + Math.random() * 7; flashOK = T + 3; }
    flash *= Math.exp(-dt * (flash > 0.5 && Math.random() < 0.2 ? 0 : 6));
    key.intensity = keyBase * (1 + flash * 1.4);
    if (lit.cycle) { rim.color.setHSL((T * 0.07) % 1, 1, 0.6); rim2.color.setHSL((T * 0.07 + 0.5) % 1, 1, 0.6); }
    for (const b of backdrop) {
      const fx = b.fx, mat = b.mesh.material; let x = az * 0.05 * b.k * b.span * b.aspect, y = Math.max(-1, Math.min(1, tilt)) * 0.05 * b.k * b.span;
      if (!b.front) {
        let m = dim;
        if (fx) {
          if (fx.scroll) { mat.map.offset.x = (T * fx.scroll[0]) % 1; mat.map.offset.y = (T * fx.scroll[1]) % 1; }
          if (fx.bob) { x += Math.sin(T * fx.bob[2] + b.i) * fx.bob[0] * b.span * b.aspect; y += Math.sin(T * fx.bob[2] + b.i) * fx.bob[1] * b.span; }
          if (fx.pulse) m *= 1 - fx.pulse[0] * (0.5 + 0.5 * Math.sin(T * fx.pulse[1] * 2 + b.i));
          if (fx.voice) m *= 1 + fx.voice * lvl * 1.4;
          if (fx.flash) m *= 1 + fx.flash * flash * 1.6;
          if (fx.breathe) b.mesh.scale.setScalar(1 + fx.breathe * (0.5 + 0.5 * Math.sin(T * 0.3)));
          if (fx.bolt && revealAt < 0) mat.opacity = Math.min(1, flash * 1.5);
        }
        if (fx?.hue) mat.color.setHSL((((T * fx.hue) % 1) + 1) % 1, 0.6, 0.72).multiplyScalar(m * 1.25); else mat.color.copy(daylight).multiplyScalar(m);
      }
      b.mesh.position.x = x; b.mesh.position.y = y;
    }
    // what it carries
    if (drone) { const a = T * 0.7; drone.position.set(Math.sin(a) * 1.5, topY * 0.78 + Math.sin(T * 1.9) * 0.08, Math.cos(a) * 0.9); drone.rotation.y = a + Math.PI / 2; drone.rotation.z = Math.sin(T * 1.9) * 0.15; drone.visible = revealAt < 0; }
    if (halo) { halo.rotation.y = T * 0.6; halo.rotation.x = Math.sin(T * 0.8) * 0.12; halo.position.y = topY + 0.16 + Math.sin(T * 1.4) * 0.03; }
    if (cape) { cape.rotation.z = Math.sin(T * 1.1) * 0.03; cape.rotation.x = Math.sin(T * 0.8) * 0.04 - lvl * 0.05; }
    if (flag) flag.rotation.y = Math.sin(T * 2.4) * 0.35 + 0.2;
    for (const f of flames) { f.scale.y = 0.7 + Math.random() * 0.35 + lvl * 1.2; f.material.emissiveIntensity = 2.5 + lvl * 4; }
    kitGlow.emissiveIntensity = 2 + Math.sin(T * 2.2) * 0.5 + lvl * 3;
    if (lava) { lava.offset.y = (T * 0.025) % 1; lava.offset.x = Math.sin(T * 0.2) * 0.05; const e = 1.7 + Math.sin(T * 1.3) * 0.5 + lvl * 3; for (const m of lavaMats) m.emissiveIntensity = e; }
    composer.render();
    if (!shownOnce) { shownOnce = true; container.classList.add('ready'); }   // the page fades the canvas in (remy.css)
    raf = requestAnimationFrame(frame);
  }
  let shownOnce = false;
  let raf = requestAnimationFrame(frame);

  let repaint = 0, frames = 0, measured = 0, offscreen = false;
  const seen = new IntersectionObserver(es => { offscreen = !es[0].isIntersecting; }); seen.observe(container);
  function resize() {
    const W = container.clientWidth, H = container.clientHeight; if (!W || !H) return;
    renderer.setSize(W, H); composer.setSize(W, H); fitCamera(W, H);
    if (Math.abs(W / H - paintedAspect) / paintedAspect > 0.06) { clearTimeout(repaint); repaint = setTimeout(() => paintBackdrop(container.clientWidth / container.clientHeight), 180); }
  }
  const ro = new ResizeObserver(resize); ro.observe(container);

  return {
    /** Play along with an <audio> element, following the splicer's timeline. */
    play(el, segs, m) {
      activity();
      audio = el; timeline = segs || []; thinking = false; listening = false;
      if (m && MOODS[m.mood]) { mood = MOODS[m.mood]; energy = m.energy ?? energy; }
      try {
        const actx = audioGraph.ctx = audioGraph.ctx || new AudioContext();
        let node = audioGraph.nodes.get(el);
        if (!node) {
          const source = actx.createMediaElementSource(el);
          const an = actx.createAnalyser(); an.fftSize = 1024;
          source.connect(an).connect(actx.destination);
          node = { an, buf: new Float32Array(an.fftSize) }; audioGraph.nodes.set(el, node);
        }
        analyser = node.an; buf = node.buf;
        if (actx.state === 'suspended') actx.resume();
      } catch { analyser = null; }   // no live loudness: the timeline still drives everything else
    },
    /** Call from a tap: lets audio play later without another tap (browsers require a gesture). */
    unlock() { try { audioGraph.ctx = audioGraph.ctx || new AudioContext(); if (audioGraph.ctx.state === 'suspended') audioGraph.ctx.resume(); } catch {} },
    /** Lean in and follow the visitor's voice; `getLevel` returns the microphone's loudness, 0-1. */
    setListening(on, getLevel) { activity(); if (on && !listening) shiftAt = clock.elapsedTime; listening = !!on; micLevel = on ? getLevel : null; if (on) thinking = false; },
    /** Working on a reply: eyes or needle sweep, wheels turn. */
    setThinking(on) { activity(); thinking = !!on; if (on) listening = false; },
    /** A picture of the robot as it stands (a PNG data URL), for share cards. */
    snapshot() { composer.render(); return renderer.domElement.toDataURL('image/png'); },
    /** Build the robot in front of the visitor: the world fades up layer by layer and the parts drop into place. Resolves when it stands complete. */
    reveal() {
      for (const part of parts) part.hold.visible = false;
      for (const b of backdrop) if (!b.front) b.mesh.material.opacity = 0;
      if (drone) drone.visible = false;
      revealAt = Infinity;   // starts on the next frame drawn (the clock may be stale if the page was in the background)
      return new Promise(res => { revealDone = res; });
    },
    /** What this robot rolled (worlds.js): its rarity and the world it stands in. */
    get rarity() { return roll; }, get world() { return worldKey; }, get kit() { return carried; },
    /** Remy's own loudness right now, 0-1. */
    get level() { return out; },
    /** Which body this is, and its colours as [r, g, b] (the page's orb borrows them). */
    get style() { return style; }, get palette() { return rig.palette; },
    setMood(m) { if (MOODS[m?.mood]) { mood = MOODS[m.mood]; energy = m.energy ?? energy; } },
    setStation(f) { station = f; },
    get scene() { return scene; }, get camera() { return camera; }, get renderer() { return renderer; },
    pause(on) { if (on) cancelAnimationFrame(raf); else raf = requestAnimationFrame(frame); },
    dispose() { cancelAnimationFrame(raf); ro.disconnect(); seen.disconnect(); removeEventListener('pointermove', onPtr); controls.dispose(); tracer?.dispose?.(); renderer.dispose(); badge.remove(); },
  };
}

/** WebGL available? (Otherwise pages keep the simple face.) */
export function webglAvailable() {
  try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); } catch { return false; }
}
