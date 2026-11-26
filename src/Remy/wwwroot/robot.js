// Remy's robots: a procedural 3D robot per account, drawn with three.js: an armoured
// machine with hard edges, a visored helmet and moving plates.
// Every part maps to something real (see src/Remy/Robot.fs):
//   gears behind the chest window = recordings Remy has spoken from for you (size = how much)
//   chest vents                   = the voice itself (glow with the live loudness)
//   collar bolts                  = words you taught Remy
//   shoulder plates, pistons, fins, eyes = Remy's sound gestures (transform, warble, glitch, scan...)
// It also listens (leans in, eyes and vents follow your voice) and thinks (eyes sweep, gears turn).
// Synced to the audio with the timeline from the splicer. When idle (desktop only),
// it path-traces itself into a photoreal portrait (three-gpu-pathtracer, loaded lazily).
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// ---------- seeded randomness ----------
function rng(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];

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

const MOODS = {
  curious: { eye: 0x7fe7ff, scaleY: 1.0, tilt: 0.18 },
  happy:   { eye: 0x9dffb0, scaleY: 0.55, tilt: 0.0 },
  shy:     { eye: 0xffb0d8, scaleY: 0.7, tilt: -0.1, look: -0.18 },
  proud:   { eye: 0xffd76a, scaleY: 0.9, tilt: 0.0, look: 0.12 },
  confused:{ eye: 0xc9a0ff, scaleY: 1.0, tilt: -0.22, odd: true },
  sleepy:  { eye: 0x8aa6ff, scaleY: 0.32, tilt: 0.05, look: -0.1 },
  excited: { eye: 0xffffff, scaleY: 1.2, tilt: 0.0 },
};

// ---------- the robot ----------
export async function createRobot(container, spec, opts = {}) {
  const r = rng(spec.seed || 1);
  const w = container.clientWidth || 320, h = container.clientHeight || 260;
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(w, h);
  renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 0.85;
  renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  container.replaceChildren(renderer.domElement);
  renderer.domElement.style.display = 'block'; renderer.domElement.style.borderRadius = 'inherit';

  const scene = new THREE.Scene();
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--stage').trim() || '#14161b';
  scene.background = new THREE.Color(bg);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.55;

  const camera = new THREE.PerspectiveCamera(30, w / h, 0.1, 50);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 1.5, 0); controls.enableZoom = false; controls.enablePan = false; controls.enableDamping = true;
  controls.minPolarAngle = Math.PI * 0.34; controls.maxPolarAngle = Math.PI * 0.56;
  controls.minAzimuthAngle = -0.9; controls.maxAzimuthAngle = 0.9;
  // stand far enough back that the shoulders fit a narrow (phone) stage
  function fitCamera(W, H) {
    const aspect = W / H, tan = Math.tan(THREE.MathUtils.degToRad(15));
    const dist = Math.max(5.9, 3.25 / (2 * tan * aspect));
    const dir = camera.position.clone().sub(controls.target);
    if (dir.lengthSq() < 0.01) dir.set(0.16, 0.1, 1);
    camera.position.copy(controls.target).add(dir.normalize().multiplyScalar(dist));
    camera.aspect = aspect; camera.updateProjectionMatrix();
  }
  fitCamera(w, h);

  // lights: warm key with soft shadows, strong cool rim for the edges of the armour
  const key = new THREE.DirectionalLight(0xfff1e0, 1.45); key.position.set(3, 5, 4); key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024); key.shadow.radius = 6; key.shadow.camera.near = 1; key.shadow.camera.far = 15;
  Object.assign(key.shadow.camera, { left: -3, right: 3, top: 4, bottom: -1 });
  const rim = new THREE.DirectionalLight(0x8fd0ff, 2.4); rim.position.set(-4, 3, -3);
  const rim2 = new THREE.DirectionalLight(0xffa46b, 0.9); rim2.position.set(4, 2, -3);
  scene.add(key, rim, rim2, new THREE.AmbientLight(0xffffff, 0.12));
  const floor = new THREE.Mesh(new THREE.CircleGeometry(4, 64), new THREE.ShadowMaterial({ opacity: 0.3 }));
  floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; scene.add(floor);

  // materials: metallic paint, dark armour, bare-metal trim, black glass visor
  const hue = r();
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

  const robot = new THREE.Group(); scene.add(robot);
  const add = (geo, mat, parent = robot, shadow = true) => { const m = new THREE.Mesh(geo, mat); m.castShadow = shadow; m.receiveShadow = shadow; parent.add(m); return m; };
  // a hard-edged plate: a box with a small chamfer
  const plate = (x, y, z, mat, parent = robot, at = [0, 0, 0], rot = [0, 0, 0]) => {
    const m = add(new RoundedBoxGeometry(x, y, z, 2, Math.min(0.03, x / 4, y / 4, z / 4)), mat, parent);
    m.position.set(...at); m.rotation.set(...rot); return m;
  };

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
  const tw = 1.5 + r() * 0.3, bw = 0.8, H = 0.95, D = 0.7, y0 = 0.76;
  const winY = 0.5, winR = 0.32;
  const outline = new THREE.Shape();
  [[-bw / 2, 0], [bw / 2, 0], [tw / 2, H * 0.5], [tw / 2, H - 0.14], [tw / 2 - 0.16, H], [-(tw / 2 - 0.16), H], [-tw / 2, H - 0.14], [-tw / 2, H * 0.5]]
    .forEach(([x, y], i) => i ? outline.lineTo(x, y) : outline.moveTo(x, y));
  outline.closePath();
  const hex = new THREE.Path();
  for (let k = 0; k < 6; k++) { const a = -k * Math.PI / 3; const x = Math.cos(a) * winR, y = winY + Math.sin(a) * winR; k ? hex.lineTo(x, y) : hex.moveTo(x, y); }
  hex.closePath(); outline.holes.push(hex);
  const chestGeo = new THREE.ExtrudeGeometry(outline, { depth: D, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.03, bevelSegments: 2 });
  chestGeo.translate(0, 0, -D / 2);
  const chest = add(chestGeo, paint); chest.position.y = y0;
  const front = D / 2 + 0.03;
  // the chamber behind the window: dark back wall, the gears, a light, the glass and its frame
  const chamber = new THREE.Group(); chamber.position.set(0, y0 + winY, 0); robot.add(chamber);
  add(new THREE.CylinderGeometry(winR + 0.05, winR + 0.05, 0.04, 6), rubber, chamber, false).rotation.x = Math.PI / 2;
  const chamberLight = new THREE.PointLight(0xffb070, 0.25, 1.6); chamberLight.position.z = 0.3; chamber.add(chamberLight);
  const pane = add(new THREE.CylinderGeometry(winR + 0.01, winR + 0.01, 0.015, 6), glass, chamber, false); pane.rotation.set(Math.PI / 2, Math.PI / 6, 0); pane.position.z = front - 0.02;
  const winFrame = add(new THREE.TorusGeometry(winR + 0.03, 0.035, 8, 6), trim, chamber); winFrame.position.z = front;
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
    rod.position.set(side * 0.24, neckY + 0.16, -0.08); return rod;
  });

  // head: a helmet with a brow, a narrow visor, slit eyes and a battle mask (pivot at the neck)
  const head = new THREE.Group(); head.position.y = neckY + 0.14; head.scale.setScalar(1.32); robot.add(head);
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
  const eyes = [-1, 1].map(side => { const e = add(eyeGeo, eyeMat, head, false); e.position.set(side * headW * 0.21, eyeY, hz + 0.062); e.scale.x = side; return e; });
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

  // bloom for the eyes, lights and glowing gears
  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(w, h), 0.24, 0.35, 1.0); composer.addPass(bloom);
  composer.addPass(new OutputPass());

  // ---------- ray-traced idle portrait ----------
  // After a few seconds with no audio and no dragging, freeze the pose and let a
  // GPU path tracer render the scene properly: the glass dome refracts the gears,
  // the eyes light the visor, shadows soften. Any interaction returns to real time.
  const canTrace = opts.portrait !== false && !matchMedia('(pointer: coarse)').matches && innerWidth >= 700;
  let tracer = null, tracing = false, lastActive = performance.now(), saved = null;
  const badge = document.createElement('div');
  Object.assign(badge.style, { position: 'absolute', left: '12px', bottom: '10px', font: '12px ui-sans-serif, system-ui', color: 'var(--muted, #888)', pointerEvents: 'none', display: 'none' });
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
        tracer.tiles.set(2, 2); tracer.bounces = 6; tracer.transmissiveBounces = 8; tracer.minSamples = 1; tracer.fadeDuration = 400;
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
      badge.style.display = 'block';
    } catch (e) { console.warn('path tracing unavailable', e); tracing = false; tracer = null; }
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
          badge.textContent = `ray-traced · ${Math.floor(tracer.samples)} samples`;
        }
        clock.getDelta();
        raf = requestAnimationFrame(frame); return;
      }
    } else if (canTrace && !busy && performance.now() - lastActive > 3000 && !document.hidden) {
      startTracing(); raf = requestAnimationFrame(frame); return;
    }
    const dt = Math.min(0.05, clock.getDelta()), T = clock.elapsedTime;
    const seg = playing ? current(audio.currentTime) : null;
    const g = seg?.kind === 'gesture' ? seg.gesture : null;
    const p = seg ? (audio.currentTime - seg.start) / Math.max(0.01, seg.end - seg.start) : 0;   // progress in segment
    const lvl = playing ? level() : 0;
    out = lvl;
    heard += ((listening && micLevel ? Math.min(1, micLevel()) : 0) - heard) * 0.3;
    lean += ((listening ? 1 : 0) - lean) * 0.08;
    // a plate-shift: shoulders lift, forearms turn, the window frame rotates (boot-up, transform, starting to listen)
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
    if (listening) { tiltZ = 0.1; tiltX = 0.1 + heard * 0.05; turnY = 0; }
    if (thinking) { tiltX -= 0.08; turnY = Math.sin(T * 1.1) * 0.22; tiltZ = 0; }
    head.rotation.x += (tiltX - head.rotation.x) * 0.15; head.rotation.y += (turnY - head.rotation.y) * 0.15; head.rotation.z += (tiltZ - head.rotation.z) * 0.15;

    // shoulders and arms
    for (const arm of arms) {
      arm.pauldron.rotation.z = arm.side * -(shift * 0.4 + lean * 0.06);
      arm.pauldron.position.y = 0.08 + shift * 0.07;
      arm.upper.rotation.x = -lean * 0.12 - shift * 0.1;
      arm.fore.rotation.x = -shift * 0.6 - lean * 0.25 - (seg?.kind === 'speech' ? lvl * 0.08 : 0);
      arm.fore.rotation.y = arm.side * shift * 0.9;
    }
    winFrame.rotation.z = shift * Math.PI / 3;

    // pistons: transform and hydraulic push them out
    const push = Math.max(shift, g === 'hydraulic' ? Math.sin(p * Math.PI) : 0);
    pistons.forEach((rod, i) => { rod.position.y = neckY + 0.16 + push * 0.1 + (i ? 0.01 : 0) * Math.sin(T * 9) * push; });

    // antenna: warble wobbles it, static flickers the tip
    antenna.rotation.z = Math.sin(T * (g === 'warble' ? 22 : 1.6)) * (g === 'warble' ? 0.25 : 0.04);
    // vents, tip and ring: the voice (or, while listening, yours)
    const voiceLvl = listening ? heard : lvl;
    glowMat.emissiveIntensity = g === 'static' ? 1 + Math.random() * 2.5 : thinking ? 1.2 + Math.sin(T * 4) * 0.6 : 1.3 + voiceLvl * 3.2;
    vents.forEach((v, i) => { v.scale.x = 1 + voiceLvl * (0.25 + 0.1 * (i % 3)); });
    chamberLight.intensity = 0.2 + voiceLvl * 1.2 + (thinking ? 0.3 + Math.sin(T * 3) * 0.2 : 0);

    // eyes: mood shape and colour, blinking, glitch flicker, scan sweep, power up/down
    if (g === 'tune' || g === 'bootup') power = Math.min(1, p * 1.2);
    else if (g === 'powerdown' || g === 'winddown') power = Math.max(0.15, 1 - p);
    else if (!playing) power += (1 - power) * 0.04; else power = Math.max(power, 0.95);
    blinkAt -= dt; let blink = 1;
    if (blinkAt < 0) { blink = 0.1; if (blinkAt < -0.12) blinkAt = 2.5 + Math.random() * 3.5; }
    eyeMat.emissive.setHex(listening ? 0xbdf3ff : thinking ? 0xffc46b : mood.eye);
    eyeMat.emissiveIntensity = (g === 'glitch' ? (Math.random() < 0.5 ? 0.3 : 3.4) : listening ? 2.4 + heard * 2 : 2.6) * power;
    const sweep = g === 'scan' ? Math.sin(p * Math.PI * 2) * 0.05 : thinking ? Math.sin(T * 2.2) * 0.035 : 0;
    eyes.forEach((e, i) => {
      e.scale.y = (listening ? 1.25 : mood.scaleY) * blink * (mood.odd && i ? 0.6 : 1) * (g === 'warble' ? 1 + Math.sin(T * 30) * 0.2 : 1);
      e.position.x = (i ? 1 : -1) * headW * 0.21 + sweep;
    });

    // gears: the speaking recording's gear spins and glows; while thinking they all turn
    for (const [src, gear] of gears) {
      const active = seg?.kind === 'speech' && seg.source === src;
      const target = active ? 5 + 6 * energy : thinking ? 2.2 : 0.25;
      gear.spin += (target - gear.spin) * 0.08;
      gear.mesh.rotation.z += gear.dir * gear.spin * dt * (0.12 / gear.rad);
      gear.mat.emissiveIntensity += ((active ? 0.9 + lvl * 1.6 : 0) - gear.mat.emissiveIntensity) * 0.15;
    }

    // ear fins: perk forward to listen, twitch on a shift, follow the radio dial
    knobs.forEach((k, i) => { k.rotation.x = (station != null ? (station - 88) * 0.35 * (i ? 1 : -1) : 0) + lean * 0.3 + shift * 0.35 * (i ? 1 : -1); });

    controls.update();
    composer.render();
    raf = requestAnimationFrame(frame);
  }
  let raf = requestAnimationFrame(frame);

  function resize() {
    const W = container.clientWidth, H = container.clientHeight; if (!W || !H) return;
    renderer.setSize(W, H); composer.setSize(W, H); fitCamera(W, H);
  }
  const ro = new ResizeObserver(resize); ro.observe(container);

  const elements = new WeakMap();
  let actx = null;
  return {
    /** Play along with an <audio> element, following the splicer's timeline. */
    play(el, segs, m) {
      activity();
      audio = el; timeline = segs || []; thinking = false; listening = false;
      if (m && MOODS[m.mood]) { mood = MOODS[m.mood]; energy = m.energy ?? energy; }
      try {
        actx = actx || new AudioContext();
        let node = elements.get(el);
        if (!node) {
          node = actx.createMediaElementSource(el);
          analyser = actx.createAnalyser(); analyser.fftSize = 1024; buf = new Float32Array(analyser.fftSize);
          node.connect(analyser).connect(actx.destination); elements.set(el, { node, analyser });
        } else analyser = node.analyser;
        if (actx.state === 'suspended') actx.resume();
      } catch { analyser = null; }   // no live loudness: the timeline still drives everything else
    },
    /** Call from a tap: lets audio play later without another tap (browsers require a gesture). */
    unlock() { try { actx = actx || new AudioContext(); if (actx.state === 'suspended') actx.resume(); } catch {} },
    /** Lean in and follow the visitor's voice; `getLevel` returns the microphone's loudness, 0-1. */
    setListening(on, getLevel) { activity(); if (on && !listening) shiftAt = clock.elapsedTime; listening = !!on; micLevel = on ? getLevel : null; if (on) thinking = false; },
    /** Working on a reply: eyes sweep, gears turn. */
    setThinking(on) { activity(); thinking = !!on; if (on) listening = false; },
    /** Remy's own loudness right now, 0-1. */
    get level() { return out; },
    setMood(m) { if (MOODS[m?.mood]) { mood = MOODS[m.mood]; energy = m.energy ?? energy; } },
    setStation(f) { station = f; },
    /** Scene, camera and the robot group, for the ray-traced portrait. */
    get scene() { return scene; }, get camera() { return camera; }, get renderer() { return renderer; },
    pause(on) { if (on) cancelAnimationFrame(raf); else raf = requestAnimationFrame(frame); },
    dispose() { cancelAnimationFrame(raf); ro.disconnect(); controls.dispose(); tracer?.dispose?.(); renderer.dispose(); badge.remove(); },
  };
}

/** WebGL available? (Otherwise pages keep the simple face.) */
export function webglAvailable() {
  try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); } catch { return false; }
}
