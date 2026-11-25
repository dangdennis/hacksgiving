// Remy's robots: a procedural 3D robot per account, drawn with three.js.
// Every part maps to something real (see src/Remy/Robot.fs):
//   gears in the glass dome  = recordings Remy has spoken from for you (size = how much)
//   chest grille             = the voice itself (pulses with the live loudness)
//   hex-nut badges           = words you taught Remy
//   pistons, antenna, eyes   = Remy's sound gestures (transform, warble, glitch, scan...)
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
  renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 0.88;
  renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  container.replaceChildren(renderer.domElement);
  renderer.domElement.style.display = 'block'; renderer.domElement.style.borderRadius = 'inherit';

  const scene = new THREE.Scene();
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--stage').trim() || '#e9e1d3';
  scene.background = new THREE.Color(bg);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.65;

  const camera = new THREE.PerspectiveCamera(30, w / h, 0.1, 50);
  camera.position.set(0.9, 2.3, 5.4);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 1.82, 0); controls.enableZoom = false; controls.enablePan = false; controls.enableDamping = true;
  controls.minPolarAngle = Math.PI * 0.32; controls.maxPolarAngle = Math.PI * 0.55;
  controls.minAzimuthAngle = -0.9; controls.maxAzimuthAngle = 0.9;

  // lights: warm key with soft shadows, cool rim
  const key = new THREE.DirectionalLight(0xfff1e0, 1.7); key.position.set(3, 5, 4); key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024); key.shadow.radius = 6; key.shadow.camera.near = 1; key.shadow.camera.far = 15;
  Object.assign(key.shadow.camera, { left: -3, right: 3, top: 4, bottom: -1 });
  const rim = new THREE.DirectionalLight(0x9fd8ff, 1.6); rim.position.set(-4, 3, -3);
  scene.add(key, rim, new THREE.AmbientLight(0xffffff, 0.15));
  const floor = new THREE.Mesh(new THREE.CircleGeometry(4, 64), new THREE.ShadowMaterial({ opacity: 0.22 }));
  floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; scene.add(floor);

  // materials: enamel body, metal trim, dark glass visor, clear dome
  const hue = r();
  const enamel = new THREE.MeshPhysicalMaterial({ color: new THREE.Color().setHSL(hue, 0.68, 0.46), metalness: 0.1, roughness: 0.3, clearcoat: 1, clearcoatRoughness: 0.06 });
  const trimKind = pick(r, ['chrome', 'brass', 'gunmetal']);
  const trim = new THREE.MeshStandardMaterial({ color: { chrome: 0xf2f4f7, brass: 0xd9b25a, gunmetal: 0x5c6470 }[trimKind], metalness: 1, roughness: trimKind === 'gunmetal' ? 0.38 : 0.16 });
  const rubber = new THREE.MeshStandardMaterial({ color: 0x23211f, roughness: 0.85 });
  const visorMat = new THREE.MeshPhysicalMaterial({ color: 0x0b0d12, metalness: 0.1, roughness: 0.05, clearcoat: 1, clearcoatRoughness: 0.02 });
  const glass = new THREE.MeshPhysicalMaterial({ color: 0xffffff, metalness: 0, roughness: 0.02, transmission: 1, thickness: 0.12, ior: 1.45, transparent: true });
  const mood0 = MOODS.curious;
  const eyeMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: new THREE.Color(mood0.eye), emissiveIntensity: 2.4 });
  const glowMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: new THREE.Color(0xff7a3d), emissiveIntensity: 2.0 });

  const robot = new THREE.Group(); scene.add(robot);
  const add = (geo, mat, parent = robot, shadow = true) => { const m = new THREE.Mesh(geo, mat); m.castShadow = shadow; m.receiveShadow = shadow; parent.add(m); return m; };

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
    rod.position.set(side * 0.38, neckY + 0.2, 0); return rod;
  });

  // head (pivot at the neck so it can tilt)
  const head = new THREE.Group(); head.position.y = neckY + 0.16; robot.add(head);
  const headW = 1.15 + r() * 0.3, headH = 0.72 + r() * 0.18;
  add(new RoundedBoxGeometry(headW, headH, 0.85, 6, 0.18), enamel, head).position.y = headH / 2;
  const visor = add(new RoundedBoxGeometry(headW * 0.82, headH * 0.5, 0.06, 4, 0.05), visorMat, head); visor.position.set(0, headH * 0.5, 0.42);
  const eyeShape = pick(r, ['round', 'pill', 'square']);
  const eyeGeo = eyeShape === 'round' ? new THREE.CircleGeometry(0.075, 32) : eyeShape === 'pill' ? new THREE.CapsuleGeometry(0.045, 0.06, 6, 16) : new THREE.PlaneGeometry(0.13, 0.11);
  const eyes = [-1, 1].map(side => { const e = add(eyeGeo, eyeMat, head, false); e.position.set(side * headW * 0.18, headH * 0.5, 0.455); if (eyeShape === 'pill') e.rotation.z = Math.PI / 2; return e; });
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

  // bloom for the eyes, lights and glowing gears
  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(w, h), 0.32, 0.4, 0.9); composer.addPass(bloom);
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
  const clock = new THREE.Clock();
  let blinkAt = 2 + r() * 3, power = 1;

  function level() {
    if (!analyser) return 0;
    analyser.getFloatTimeDomainData(buf);
    let s = 0; for (const v of buf) s += v * v;
    return Math.min(1, Math.sqrt(s / buf.length) * 5);
  }
  function current(t) { return timeline.find(seg => t >= seg.start && t < seg.end); }

  function frame() {
    const playing = audio && !audio.paused && !audio.ended;
    if (playing) lastActive = performance.now();
    if (tracing) {
      if (playing) stopTracing();
      else {
        if (tracer && saved?.env !== undefined && saved.env !== null && tracer.samples < 400) {
          tracer.renderSample();
          badge.textContent = `ray-traced · ${Math.floor(tracer.samples)} samples`;
        }
        clock.getDelta();
        raf = requestAnimationFrame(frame); return;
      }
    } else if (canTrace && !playing && performance.now() - lastActive > 3000 && !document.hidden) {
      startTracing(); raf = requestAnimationFrame(frame); return;
    }
    const dt = Math.min(0.05, clock.getDelta()), T = clock.elapsedTime;
    const seg = playing ? current(audio.currentTime) : null;
    const g = seg?.kind === 'gesture' ? seg.gesture : null;
    const p = seg ? (audio.currentTime - seg.start) / Math.max(0.01, seg.end - seg.start) : 0;   // progress in segment
    const lvl = playing ? level() : 0;

    // body: gentle idle bob; a little lift while speaking
    robot.position.y = Math.sin(T * 1.3) * 0.015 + (seg?.kind === 'speech' ? lvl * 0.02 : 0);
    // head: mood tilt, small nods with the voice, gesture moves
    let tiltZ = mood.tilt || 0, tiltX = -(mood.look || 0), turnY = Math.sin(T * 0.4) * 0.06;
    if (seg?.kind === 'speech') tiltX += lvl * 0.06;
    if (g === 'transform') turnY += Math.sin(p * Math.PI) * 0.35;
    if (g === 'glitch') { head.position.x = (Math.random() - 0.5) * 0.02; } else head.position.x = 0;
    if (g === 'powerdown' || g === 'winddown') tiltX += p * 0.25;
    head.rotation.set(tiltX, turnY, tiltZ);

    // pistons: transform and hydraulic push them out
    const push = (g === 'transform' || g === 'hydraulic' || g === 'bootup') ? Math.sin(p * Math.PI) : 0;
    pistons.forEach((rod, i) => { rod.position.y = neckY + 0.2 + push * 0.12 + (i ? 0.01 : 0) * Math.sin(T * 9) * push; });

    // antenna: warble wobbles it, static flickers the tip
    antenna.rotation.z = Math.sin(T * (g === 'warble' ? 22 : 1.6)) * (g === 'warble' ? 0.25 : 0.05);
    glowMat.emissiveIntensity = g === 'static' ? 1 + Math.random() * 2.5 : 1.6 + lvl * 2.5;

    // eyes: mood shape and colour, blinking, glitch flicker, scan sweep, power up/down
    if (g === 'tune' || g === 'bootup') power = Math.min(1, p * 1.2);
    else if (g === 'powerdown' || g === 'winddown') power = Math.max(0.15, 1 - p);
    else if (!playing) power += (1 - power) * 0.05; else power = Math.max(power, 0.95);
    blinkAt -= dt; let blink = 1;
    if (blinkAt < 0) { blink = 0.1; if (blinkAt < -0.12) blinkAt = 2.5 + Math.random() * 3.5; }
    eyeMat.emissive.setHex(mood.eye);
    eyeMat.emissiveIntensity = (g === 'glitch' ? (Math.random() < 0.5 ? 0.3 : 3.2) : 2.4) * power;
    eyes.forEach((e, i) => {
      e.scale.y = mood.scaleY * blink * (mood.odd && i ? 0.6 : 1) * (g === 'warble' ? 1 + Math.sin(T * 30) * 0.2 : 1);
      e.position.x = (i ? 1 : -1) * headW * 0.18 + (g === 'scan' ? Math.sin(p * Math.PI * 2) * 0.12 : 0);
    });

    // gears: the speaking recording's gear spins and glows; others idle
    for (const [src, gear] of gears) {
      const active = seg?.kind === 'speech' && seg.source === src;
      const target = active ? 5 + 6 * energy : 0.25;
      gear.spin += (target - gear.spin) * 0.08;
      gear.mesh.rotation.z += gear.dir * gear.spin * dt * (0.12 / gear.rad);
      gear.mat.emissiveIntensity += ((active ? 0.9 + lvl * 1.6 : 0) - gear.mat.emissiveIntensity) * 0.15;
    }
    // chest grille: pulses with the actual loudness
    core.scale.setScalar(1 + lvl * 0.12); glowMat.emissiveIntensity = Math.max(glowMat.emissiveIntensity, 0.6 + lvl * 3);

    // ear knobs follow the radio dial
    if (station != null) knobs.forEach((k, i) => { k.rotation.x = (station - 88) * 0.35 * (i ? 1 : -1); });

    controls.update();
    composer.render();
    raf = requestAnimationFrame(frame);
  }
  let raf = requestAnimationFrame(frame);

  function resize() {
    const W = container.clientWidth, H = container.clientHeight; if (!W || !H) return;
    renderer.setSize(W, H); composer.setSize(W, H); camera.aspect = W / H; camera.updateProjectionMatrix();
  }
  const ro = new ResizeObserver(resize); ro.observe(container);

  const elements = new WeakMap();
  let actx = null;
  return {
    /** Play along with an <audio> element, following the splicer's timeline. */
    play(el, segs, m) {
      activity();
      audio = el; timeline = segs || [];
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
