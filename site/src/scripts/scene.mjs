// The night watch in 3D: a watchkeeper robot and 12,500 documents, one instanced mesh, driven by the reader's scroll.
import {
  AdditiveBlending, BoxGeometry, CapsuleGeometry, CircleGeometry, Color, ConeGeometry, CylinderGeometry,
  DirectionalLight, DoubleSide, Euler, Group, HalfFloatType, HemisphereLight, InstancedBufferAttribute,
  InstancedBufferGeometry, Mesh, MeshBasicMaterial, MeshStandardMaterial, NeutralToneMapping, PerspectiveCamera,
  PlaneGeometry, PointLight, Quaternion, Scene, ShaderMaterial, SphereGeometry, TorusGeometry, Vector2, Vector3,
  WebGLRenderTarget, WebGLRenderer,
} from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { AFTER, DOCUMENTS, WALL, clamp, ramp } from "../data/story.mjs";

// The scattered documents keep to the right of the robot's back, clear of the words. Angles from straight ahead.
const CLOUD = { from: -0.4, to: 0.95 };
const lerp = (a, b, t) => a + (b - a) * t;

// The same night on every visit.
function seeded(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOWERS = [
  { x: 0.9, z: -4.6, radius: 1.12, height: 10.6, share: 0.46 },
  { x: -3.1, z: -5.6, radius: 0.86, height: 7.6, share: 0.27 },
  { x: 4.7, z: -5.4, radius: 0.86, height: 8.4, share: 0.27 },
];

// Where each document stands in the four pictures: towers, scattered cloud, sorted wall, morning sea.
function placeDocuments() {
  const random = seeded(7);
  const place = { towers: [], cloud: [], wall: [], sea: [] };
  const turn = { towers: [], cloud: [], wall: [], sea: [] };
  const chance = [];
  const quaternion = new Quaternion();
  const euler = new Euler();
  const put = (name, x, y, z, rx, ry, rz) => {
    place[name].push(x, y, z);
    quaternion.setFromEuler(euler.set(rx, ry, rz, "YXZ")).toArray(turn[name], turn[name].length);
  };
  const order = Array.from({ length: DOCUMENTS }, (_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const middle = Math.floor(WALL.rows * 0.46) * WALL.columns + Math.floor((WALL.columns - AFTER) / 2);

  for (let i = 0; i < DOCUMENTS; i++) {
    const pick = random();
    const tower = pick < TOWERS[0].share ? TOWERS[0] : pick < TOWERS[0].share + TOWERS[1].share ? TOWERS[1] : TOWERS[2];
    const level = Math.floor(random() * 120) / 120;
    const side = Math.floor(random() * 6);
    const along = random() - 0.5;
    const taper = Math.min(1, (1 - level) / 0.13);
    const reach = tower.radius * taper * (random() < 0.75 ? 0.86 : 0.3 + random() * 0.5);
    const angle = (side / 6) * Math.PI * 2 + along * 0.95;
    const flat = reach * (Math.cos(Math.PI / 6) / Math.cos(along * 0.95));
    put("towers", tower.x + Math.sin(angle) * flat, level * (tower.height + 3) - 3, tower.z + Math.cos(angle) * flat, 0, (side / 6) * Math.PI * 2 + (random() - 0.5) * 0.35, 0);

    const share = Math.pow(random(), 0.8);
    const around = lerp(CLOUD.from, CLOUD.to, share);
    const far = 4.5 + Math.pow(random(), 0.6) * 21;
    const high = -1.5 + Math.pow(random(), 0.9) * (5 + far * 0.42);
    put("cloud", Math.sin(around) * far, high, -Math.cos(around) * far, random() * 6.3, random() * 6.3, random() * 6.3);

    const slot = order[i];
    const column = slot % WALL.columns;
    const row = Math.floor(slot / WALL.columns);
    const lit = slot >= middle && slot < middle + AFTER;
    const bend = (column / (WALL.columns - 1) - 0.5) * 1.75;
    const depth = lit ? 8.4 : 12.5;
    const lift = lit ? 4.2 : 0.35 + row * 0.092;
    const swing = lit ? (slot - middle - (AFTER - 1) / 2) * 0.062 : bend;
    put("wall", Math.sin(swing) * depth, lift, -Math.cos(swing) * depth, Math.PI / 2, -swing, 0);

    put("sea", (column - 62) * 0.62 + (random() - 0.5) * 0.3, -0.16, 9 - row * 0.62 + (random() - 0.5) * 0.3, 0, (random() - 0.5) * 0.5, 0);
    chance.push(random(), random(), lit ? 1 : 0, share);
  }
  return { place, turn, chance };
}

const documentVertex = /* glsl */ `
  attribute vec3 pTower; attribute vec3 pCloud; attribute vec3 pWall; attribute vec3 pSea;
  attribute vec4 qTower; attribute vec4 qCloud; attribute vec4 qWall; attribute vec4 qSea;
  attribute vec4 chance;
  uniform float uLow, uTime, uCloud, uWall, uSea, uScan, uBeam;
  varying vec3 vNormal; varying vec2 vUv; varying vec4 vChance; varying float vAmber, vLit, vFog, vHot, vDeep;
  vec3 turned(vec3 v, vec4 q) { return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v); }
  vec4 blend(vec4 a, vec4 b, float t) { return normalize(mix(a, dot(a, b) < 0.0 ? -b : b, t)); }
  float mine(float m, float r) { float t = clamp(m * 1.6 - r * 0.6, 0.0, 1.0); return t * t * (3.0 - 2.0 * t); }
  void main() {
    float cloud = mine(uCloud, chance.x), wall = mine(uWall, chance.y), sea = mine(uSea, chance.x);
    vec3 drift = vec3(sin(uTime * 0.35 + chance.x * 40.0), cos(uTime * 0.28 + chance.y * 40.0), sin(uTime * 0.3 + chance.y * 25.0)) * 0.22;
    vec3 swell = vec3(0.0, sin(pSea.x * 0.35 + uTime * 0.7) * 0.16 + sin(pSea.z * 0.5 - uTime * 0.55) * 0.14, 0.0);
    vec3 at = mix(pTower, pCloud * vec3(1.0, uLow, 1.0) + drift, cloud);
    at = mix(at, pWall, wall);
    at = mix(at, pSea + swell, sea);
    at.y += (sin(cloud * 3.1416) * 1.6 + sin(wall * 3.1416) * 1.2 + sin(sea * 3.1416) * 1.4) * (chance.y - 0.25);
    vec4 q = blend(blend(blend(qTower, qCloud, cloud), qWall, wall), qSea, sea);
    vLit = chance.z * wall * (1.0 - sea);
    float size = mix(mix(mix(1.0, 0.55 + chance.y * 0.35, cloud), 0.56, wall), 1.35, sea);
    size *= 1.0 + vLit * 1.5;
    vAmber = step(chance.w, uScan) * (1.0 - wall) * cloud;
    // pow() of a negative number is undefined, and one undefined pixel spreads over the whole screen through the bloom.
    float off = (chance.w - uBeam) * 16.0;
    vHot = exp(-off * off) * cloud * (1.0 - wall) * (1.0 - sea);
    vec4 view = viewMatrix * vec4(at + turned(position * size, q), 1.0);
    vNormal = turned(normal, q); vUv = uv; vChance = chance;
    vFog = smoothstep(9.0, 46.0, -view.z);
    vDeep = cloud * (1.0 - wall) * smoothstep(8.0, 27.0, -view.z) + (1.0 - cloud) * (1.0 - smoothstep(-1.2, 2.6, at.y));
    gl_Position = projectionMatrix * view;
  }`;

const documentFragment = /* glsl */ `
  uniform float uDawn, uWall, uTime; uniform vec3 uMist;
  varying vec3 vNormal; varying vec2 vUv; varying vec4 vChance; varying float vAmber, vLit, vFog, vHot, vDeep;
  void main() {
    vec2 edge = abs(vUv - 0.5);
    float rim = smoothstep(0.36, 0.5, max(edge.x, edge.y));
    float light = 0.55 + 0.45 * dot(normalize(vNormal), normalize(vec3(0.35, 0.8, 0.45)));
    float glint = pow(clamp(0.5 + 0.5 * sin(uTime * 0.9 + vChance.x * 60.0), 0.0, 1.0), 18.0);
    vec3 night = mix(vec3(0.0, 0.10, 0.085), vec3(0.02, 0.62, 0.32), vChance.y * vChance.y) * (0.35 + light);
    night += vec3(0.03, 0.95, 0.42) * (rim * 0.42 + glint * 0.5);
    night *= mix(1.0, 0.34, uWall * (1.0 - vChance.z));
    vec3 amber = vec3(1.0, 0.27, 0.025) * (light * light * 0.5 + rim * 0.75 + glint * 0.5) + vec3(1.0, 0.45, 0.1) * vHot * 1.1;
    vec3 color = mix(night, amber, vAmber) + vec3(0.25, 1.9, 0.8) * vLit * (0.7 + rim);
    vec3 day = mix(vec3(0.52, 0.80, 0.70), vec3(1.0, 0.98, 0.93), light) * (0.82 + rim * 0.2);
    day = mix(day, vec3(1.0, 0.66, 0.34), vAmber * 0.55);
    color = mix(color, uMist, clamp(vDeep, 0.0, 1.0) * 0.94 * (1.0 - uDawn));
    color = mix(color, day, uDawn);
    gl_FragColor = vec4(mix(color, uMist, vFog * mix(0.75, 1.0, uDawn)), 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }`;

function documents(uniforms) {
  const { place, turn, chance } = placeDocuments();
  const page = new BoxGeometry(0.42, 0.028, 0.3);
  const geometry = new InstancedBufferGeometry();
  geometry.index = page.index;
  for (const name of ["position", "normal", "uv"]) geometry.setAttribute(name, page.getAttribute(name));
  const add = (name, values, size) => geometry.setAttribute(name, new InstancedBufferAttribute(new Float32Array(values), size));
  for (const [name, key] of [["Tower", "towers"], ["Cloud", "cloud"], ["Wall", "wall"], ["Sea", "sea"]]) {
    add("p" + name, place[key], 3);
    add("q" + name, turn[key], 4);
  }
  add("chance", chance, 4);
  geometry.instanceCount = DOCUMENTS;
  const mesh = new Mesh(geometry, new ShaderMaterial({ uniforms, vertexShader: documentVertex, fragmentShader: documentFragment }));
  mesh.frustumCulled = false;
  return mesh;
}

function sky(uniforms) {
  const material = new ShaderMaterial({
    uniforms, depthWrite: false, depthTest: false,
    vertexShader: "varying vec2 vAt; void main() { vAt = position.xy; gl_Position = vec4(position.xy, 1.0, 1.0); }",
    fragmentShader: /* glsl */ `
      uniform float uDawn, uTime, uHorizon, uAspect; uniform vec2 uSun; uniform vec2 uLook;
      varying vec2 vAt;
      float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      void main() {
        float up = clamp((vAt.y - uHorizon) * 0.62, -0.4, 1.0);
        vec3 night = mix(vec3(0.004, 0.046, 0.058), vec3(0.0, 0.009, 0.017), smoothstep(-0.05, 0.8, up));
        vec3 dawn = mix(vec3(1.0, 0.62, 0.36), vec3(0.95, 0.83, 0.68), smoothstep(-0.05, 0.22, up));
        dawn = mix(dawn, vec3(0.66, 0.86, 0.83), smoothstep(0.15, 0.75, up));
        vec2 grid = (vAt * vec2(uAspect, 1.0) + uLook) * 42.0;
        vec2 cell = floor(grid);
        float star = hash(cell);
        vec2 spot = fract(grid) - 0.2 - 0.6 * vec2(hash(cell + 3.1), hash(cell + 7.7));
        float shine = step(0.93, star) * (1.0 - smoothstep(0.0, 0.09, length(spot))) * (0.5 + 0.5 * sin(uTime * (0.6 + star) + star * 90.0));
        night += vec3(0.65, 0.95, 0.88) * shine * smoothstep(0.02, 0.3, up);
        float away = length((vAt - uSun) * vec2(uAspect, 1.0));
        dawn += vec3(1.0, 0.72, 0.36) * exp(-away * 3.2) * 0.55;
        dawn = mix(dawn, vec3(1.35, 1.2, 0.92), 1.0 - smoothstep(0.165, 0.172, away));
        dawn = mix(vec3(0.24, 0.55, 0.52), dawn, smoothstep(-0.035, -0.005, up));
        gl_FragColor = vec4(mix(night, dawn, uDawn), 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const mesh = new Mesh(new PlaneGeometry(2, 2), material);
  mesh.frustumCulled = false;
  mesh.renderOrder = -1;
  return mesh;
}

function watchkeeper() {
  const metal = new MeshStandardMaterial({ color: "#2b4766", metalness: 0.45, roughness: 0.36 });
  const dark = new MeshStandardMaterial({ color: "#0c1a26", metalness: 0.5, roughness: 0.4 });
  const wool = new MeshStandardMaterial({ color: "#13a35a", roughness: 0.95 });
  const glow = new MeshBasicMaterial({ color: new Color(0.12, 1.45, 0.62) });
  const paper = new MeshStandardMaterial({ color: "#fffaf0", roughness: 0.9, side: DoubleSide });
  const robot = new Group();
  const part = (geometry, material, [x, y, z], parent = robot, [rx, ry, rz] = [0, 0, 0]) => {
    const mesh = new Mesh(geometry, material);
    mesh.position.set(x, y, z);
    mesh.rotation.set(rx, ry, rz);
    parent.add(mesh);
    return mesh;
  };

  part(new CapsuleGeometry(0.5, 0.36, 8, 32), metal, [0, 0.78, 0]).scale.set(1, 1, 0.88);
  part(new CircleGeometry(0.17, 32), dark, [0, 0.76, 0.452]);
  for (const side of [-1, 1]) {
    part(new CapsuleGeometry(0.17, 0.46, 6, 20), metal, [side * 0.29, 0.2, 0.48], robot, [Math.PI / 2, 0, -side * 0.14]);
    part(new SphereGeometry(0.235, 24, 18), dark, [side * 0.35, 0.23, 0.92]).scale.set(1, 1.1, 0.72);
    part(new SphereGeometry(0.17, 20, 16), dark, [side * 0.55, 1.08, 0]);
  }
  const scarf = part(new TorusGeometry(0.4, 0.155, 16, 40), wool, [0, 1.3, 0], robot, [Math.PI / 2, 0, 0]);
  scarf.scale.set(1.05, 0.95, 1);
  const tail = part(new BoxGeometry(0.24, 0.62, 0.09, 1, 6, 1), wool, [0.27, 0.98, 0.45], robot, [-0.12, 0, 0.12]);

  const head = new Group();
  head.position.set(0, 1.92, 0);
  robot.add(head);
  part(new SphereGeometry(0.66, 48, 36), metal, [0, 0, 0], head);
  part(new TorusGeometry(0.665, 0.03, 10, 64), dark, [0, 0, 0], head, [0, Math.PI / 2, 0]);
  for (const side of [-1, 1]) {
    part(new CylinderGeometry(0.21, 0.24, 0.16, 28), dark, [side * 0.66, 0, 0], head, [0, 0, Math.PI / 2]);
    part(new CylinderGeometry(0.1, 0.1, 0.18, 20), metal, [side * 0.68, 0, 0], head, [0, 0, Math.PI / 2]);
  }
  part(new CylinderGeometry(0.44, 0.46, 0.2, 48), dark, [0, 0.03, 0.55], head, [Math.PI / 2, 0, 0]);
  part(new TorusGeometry(0.42, 0.055, 14, 56), metal, [0, 0.03, 0.655], head);
  const eye = new Group();
  eye.position.set(0, 0.03, 0.705);
  head.add(eye);
  part(new TorusGeometry(0.285, 0.022, 10, 48), glow, [0, 0, 0], eye);
  const iris = part(new CircleGeometry(0.215, 40), glow, [0, 0, 0.006], eye);
  part(new CircleGeometry(0.05, 20), new MeshBasicMaterial({ color: "#f4fff8" }), [0.08, 0.085, 0.012], eye);

  const arm = (side) => {
    const shoulder = new Group();
    shoulder.position.set(side * 0.57, 1.08, 0);
    robot.add(shoulder);
    part(new CapsuleGeometry(0.105, 0.44, 6, 16), metal, [side * 0.05, -0.3, 0], shoulder);
    part(new SphereGeometry(0.135, 18, 14), dark, [side * 0.06, -0.62, 0], shoulder);
    return shoulder;
  };
  const right = arm(1);
  const left = arm(-1);
  right.rotation.set(-0.5, 0, 0.2);
  left.rotation.set(-0.85, 0, -0.28);

  const lantern = new Group();
  lantern.position.set(-0.95, 0.02, 0.62);
  robot.add(lantern);
  part(new CylinderGeometry(0.17, 0.2, 0.07, 20), dark, [0, 0.04, 0], lantern);
  part(new CylinderGeometry(0.13, 0.13, 0.3, 20), glow, [0, 0.23, 0], lantern);
  part(new ConeGeometry(0.2, 0.16, 20), dark, [0, 0.46, 0], lantern);
  part(new TorusGeometry(0.12, 0.014, 8, 24), dark, [0, 0.58, 0], lantern);

  const letter = part(new PlaneGeometry(0.62, 0.8), paper, [0, 1.02, 0.86], robot, [-0.32, 0, 0]);
  const ink = new MeshBasicMaterial({ color: "#00684a" });
  for (let i = 0; i < 4; i++) part(new PlaneGeometry(i === 3 ? 0.24 : 0.44, 0.035), ink, [i === 3 ? -0.1 : 0, 0.2 - i * 0.13, 0.004], letter);

  const beam = part(
    new ConeGeometry(1.5, 13, 40, 1, true),
    new ShaderMaterial({
      transparent: true, depthWrite: false, side: DoubleSide, blending: AdditiveBlending, uniforms: { uPower: { value: 0 } },
      vertexShader: "varying vec2 vUv; varying vec3 vSide, vEye; void main() { vUv = uv; vec4 at = modelViewMatrix * vec4(position, 1.0); vSide = normalMatrix * normal; vEye = -at.xyz; gl_Position = projectionMatrix * at; }",
      fragmentShader: "uniform float uPower; varying vec2 vUv; varying vec3 vSide, vEye; void main() { float soft = dot(normalize(vSide), normalize(vEye)); soft *= soft; gl_FragColor = vec4(vec3(1.0, 0.5, 0.14) * pow(clamp(vUv.y, 0.0, 1.0), 1.6) * soft * uPower, 1.0); }",
    }),
    [0, 0.03, 7.2], head, [-Math.PI / 2, 0, 0],
  );
  return { robot, head, eye, iris, glow, letter, tail, right, left, beam, lantern };
}

// One camera and one turn of the robot for each beat; between beats they are mixed.
const SHOTS = [
  { eye: [-0.6, 2.5, 13.2], look: [0.6, 4.1, -2], turn: 0.28 },
  { eye: [1.5, 1.75, 5.2], look: [0, 1.62, 0], turn: 0.2 },
  { eye: [-1.3, 3.1, 7.6], look: [0.2, 4.3, -8], turn: Math.PI },
  { eye: [0.9, 2.9, 8.2], look: [0, 4.1, -8], turn: Math.PI },
  { eye: [0, 2.0, 8.6], look: [0, 2.5, -4], turn: Math.PI * 2 },
];

export function mountScene(canvas, { onLost }) {
  const small = matchMedia("(max-width: 56rem), (max-aspect-ratio: 1/1)");
  const renderer = new WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
  renderer.toneMapping = NeutralToneMapping;
  const scene = new Scene();
  const camera = new PerspectiveCamera(38, 1, 0.1, 120);
  const uniforms = Object.fromEntries(Object.entries({
    uTime: 0, uLow: 1, uCloud: 0, uWall: 0, uSea: 0, uScan: 0, uBeam: -1, uDawn: 0, uHorizon: 0, uAspect: 1,
    uSun: new Vector2(), uLook: new Vector2(), uMist: new Color(),
  }).map(([name, value]) => [name, { value }]));
  scene.add(sky(uniforms), documents(uniforms));

  const bot = watchkeeper();
  scene.add(bot.robot);
  const ledge = new Mesh(new CylinderGeometry(2.1, 2.3, 0.3, 64), new MeshStandardMaterial({ color: "#12303a", roughness: 0.85 }));
  ledge.position.y = -0.16;
  scene.add(ledge);
  const around = new HemisphereLight("#7fd8c4", "#02131a", 0.7);
  const key = new DirectionalLight("#cfeee6", 1.5);
  key.position.set(3, 6, 6);
  const rim = new DirectionalLight("#1fe58a", 2.4);
  rim.position.set(-4, 4, -6);
  const lamp = new PointLight("#2bff8f", 7, 9, 1.8);
  lamp.position.set(-0.95, 0.5, 1.15);
  bot.robot.add(lamp);
  scene.add(around, key, rim);

  let composer = null;
  let bloom = null;
  const state = { stage: 0, goal: 0, solve: 0, approved: false, time: 0, last: 0, paused: false, away: false, nextBlink: 2.5 };
  const pointer = { x: 0, y: 0, atX: 0, atY: 0 };
  const from = new Vector3();
  const to = new Vector3();
  const color = { night: new Color(0.004, 0.046, 0.058), day: new Color(0.97, 0.82, 0.66) };

  // The composer frees its own two targets and leaves each pass's to the caller.
  const dropGlow = () => {
    for (const pass of composer?.passes ?? []) pass.dispose();
    composer?.dispose();
    composer = null;
    bloom = null;
  };
  const resize = () => {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    const ratio = Math.min(devicePixelRatio, small.matches ? 1.5 : 1.75);
    renderer.setPixelRatio(ratio);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    // The words keep the left on a wide screen and the top on a phone, so the picture moves out of their way.
    if (small.matches) camera.setViewOffset(width, height, 0, -height * 0.17, width, height);
    else camera.setViewOffset(width, height, -width * 0.19, 0, width, height);
    camera.fov = small.matches ? 52 : 38;
    camera.updateProjectionMatrix();
    uniforms.uAspect.value = width / height;
    uniforms.uLow.value = small.matches ? 0.62 : 1;
    if (small.matches) dropGlow();
    else if (composer) {
      composer.setPixelRatio(ratio);
      composer.setSize(width, height);
    } else {
      composer = new EffectComposer(renderer, new WebGLRenderTarget(width * ratio, height * ratio, { type: HalfFloatType, samples: 4 }));
      composer.setPixelRatio(ratio);
      composer.setSize(width, height);
      composer.addPass(new RenderPass(scene, camera));
      bloom = new UnrealBloomPass(new Vector2(width / 2, height / 2), 0.4, 0.6, 1);
      composer.addPass(bloom);
      composer.addPass(new OutputPass());
    }
    draw();
  };

  const frame = (seconds) => {
    state.time += seconds;
    state.stage += (state.goal - state.stage) * (1 - Math.exp(-seconds * 5));
    state.solve = clamp(state.solve + (state.approved ? seconds / 2.6 : -seconds));
    pointer.atX += (pointer.x - pointer.atX) * (1 - Math.exp(-seconds * 6));
    pointer.atY += (pointer.y - pointer.atY) * (1 - Math.exp(-seconds * 6));
    if (state.time > state.nextBlink + 0.16) state.nextBlink = state.time + 2.6 + (Math.sin(state.time * 12.9) + 1) * 1.6;
  };

  const draw = () => {
    const { stage, time } = state;
    const index = Math.min(SHOTS.length - 2, Math.floor(stage));
    const between = ramp(stage - index, 0, 1);
    const a = SHOTS[index];
    const b = SHOTS[index + 1];
    const near = small.matches ? 1.12 : 1;
    camera.position.copy(from.fromArray(a.eye)).lerp(to.fromArray(b.eye), between).multiplyScalar(near);
    camera.position.x += pointer.atX * 0.35;
    camera.position.y += pointer.atY * 0.15 + Math.sin(time * 0.4) * 0.05;
    from.fromArray(a.look).lerp(to.fromArray(b.look), between);
    camera.lookAt(from);
    camera.updateMatrixWorld();

    const dawn = ramp(stage, 3.08, 3.5);
    const searching = ramp(stage, 1.4, 1.8) * (1 - ramp(stage, 3.05, 3.3)) * (1 - state.solve);
    const sweep = 0.5 + 0.5 * Math.sin(time * 0.75);
    Object.assign(uniforms.uTime, { value: time });
    uniforms.uCloud.value = ramp(stage, 1.05, 1.8);
    uniforms.uWall.value = state.solve;
    uniforms.uSea.value = ramp(stage, 3.05, 3.8);
    uniforms.uScan.value = clamp((stage - 1.35) / 0.65) * 1.001;
    uniforms.uBeam.value = searching > 0 ? (stage < 2 ? uniforms.uScan.value : sweep) : -1;
    uniforms.uDawn.value = dawn;
    uniforms.uMist.value.lerpColors(color.night, color.day, dawn);
    to.set(camera.position.x + (from.x - camera.position.x) * 40, camera.position.y, camera.position.z + (from.z - camera.position.z) * 40).project(camera);
    uniforms.uHorizon.value = to.y;
    uniforms.uSun.value.set(small.matches ? 0.42 : to.x + 0.36, to.y + lerp(-0.25, 0.2, ramp(stage, 3.4, 4)));
    uniforms.uLook.value.set(camera.position.x * 0.02, camera.position.y * 0.02);

    around.intensity = lerp(0.7, 2.1, dawn);
    around.color.setRGB(lerp(0.21, 1, dawn), lerp(0.69, 0.92, dawn), lerp(0.55, 0.8, dawn));
    key.intensity = lerp(1.5, 2.2, dawn);
    rim.color.setRGB(lerp(0.014, 1, dawn), lerp(0.78, 0.55, dawn), lerp(0.25, 0.25, dawn));
    lamp.intensity = lerp(7, 0.5, dawn);
    ledge.material.color.setRGB(lerp(0.006, 0.4, dawn), lerp(0.03, 0.55, dawn), lerp(0.042, 0.5, dawn));

    bot.robot.rotation.y = lerp(a.turn, b.turn, between);
    const facing = 1 - searching;
    bot.head.rotation.y = lerp(-lerp(CLOUD.from, CLOUD.to, uniforms.uBeam.value), pointer.atX * 0.62, facing) * (state.solve > 0.5 && stage < 3.4 ? 0.15 : 1);
    bot.head.rotation.x = lerp(-0.2, -pointer.atY * 0.32 + Math.sin(time * 0.8) * 0.02, facing);
    bot.eye.position.x = pointer.atX * 0.05 * facing;
    bot.iris.scale.y = time > state.nextBlink ? 0.08 : 1;
    bot.beam.material.uniforms.uPower.value = searching * 0.9;
    bot.beam.visible = searching > 0.01;
    bot.tail.rotation.z = 0.12 + Math.sin(time * 1.3) * 0.05;
    const amber = clamp(uniforms.uScan.value * 4) * (1 - state.solve) * (1 - ramp(stage, 2.9, 3.4)) * ramp(stage, 1.4, 1.6);
    bot.glow.color.setRGB(lerp(0.12, 1.9, amber), lerp(1.45, 0.7, amber), lerp(0.62, 0.1, amber));
    const holding = ramp(stage, 3.4, 3.9);
    bot.letter.visible = holding > 0.01;
    bot.letter.scale.setScalar(Math.max(0.01, holding));
    bot.right.rotation.set(lerp(-0.5, -1.05, holding), 0, lerp(0.2, -0.42, holding));
    bot.left.rotation.set(lerp(-0.85, -1.05, holding), 0, lerp(-0.28, 0.42, holding));

    if (bloom) bloom.strength = lerp(0.4, 0.06, dawn);
    if (composer) composer.render();
    else renderer.render(scene, camera);
  };

  const guarded = (task) => (...args) => {
    try {
      task(...args);
    } catch (error) {
      onLost(error);
    }
  };
  const tick = guarded((now) => {
    const seconds = Math.min(0.05, (now - (state.last || now)) / 1000);
    state.last = now;
    frame(seconds);
    draw();
  });
  const run = () => {
    state.last = 0;
    renderer.setAnimationLoop(state.paused || state.away || document.hidden ? null : tick);
  };
  const onPointer = (event) => {
    pointer.x = (event.clientX / innerWidth) * 2 - 1;
    pointer.y = 1 - (event.clientY / innerHeight) * 2;
  };
  const lost = (event) => {
    event.preventDefault();
    onLost(new Error("the graphics context was lost"));
  };
  const observer = new ResizeObserver(guarded(resize));
  const destroy = () => {
    renderer.setAnimationLoop(null);
    observer.disconnect();
    removeEventListener("pointermove", onPointer);
    document.removeEventListener("visibilitychange", run);
    canvas.removeEventListener("webglcontextlost", lost);
    dropGlow();
    scene.traverse((object) => {
      object.geometry?.dispose();
      object.material?.dispose();
    });
    renderer.dispose();
  };
  observer.observe(canvas);
  addEventListener("pointermove", onPointer, { passive: true });
  document.addEventListener("visibilitychange", run);
  canvas.addEventListener("webglcontextlost", lost);
  try {
    resize();
    run();
  } catch (error) {
    destroy();
    throw error;
  }

  // While paused nothing moves by itself, but the picture still follows the reader's scroll and answer.
  const settle = () => {
    if (!state.paused) return;
    state.stage = state.goal;
    state.solve = state.approved ? 1 : 0;
    draw();
  };
  return {
    to(stage) {
      state.goal = stage;
      settle();
    },
    approve() {
      state.approved = true;
      settle();
    },
    pause(paused) {
      state.paused = paused;
      run();
      settle();
    },
    away(away) {
      if (away === state.away) return;
      state.away = away;
      run();
    },
    destroy,
  };
}
