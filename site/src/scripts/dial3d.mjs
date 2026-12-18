import {
  BoxGeometry, Color, CylinderGeometry, Group, InstancedBufferAttribute, InstancedMesh, Mesh, MeshBasicNodeMaterial,
  Object3D, PerspectiveCamera, RingGeometry, Scene, WebGPURenderer,
} from "three/webgpu";
import { attribute, float, mix, step, uniform } from "three/tsl";
import { advisorMark, alertMarks, briefMark, colors, point, quietArc, radius, sweepMarks } from "../data/dial.mjs";

const SWEEP_MS = 3200;
const FOV = 20;
const HALF_VIEW = 230;
const TILT = 0.75;
const RAD = Math.PI / 180;

const flat = (hex) => {
  const material = new MeshBasicNodeMaterial();
  material.color.set(hex);
  return material;
};

// x, y in the SVG's coordinates (y down) placed in the scene (y up) at height z.
function place(object, r, angle, z) {
  const [x, y] = point(r, angle);
  object.position.set(x, -y, z);
  object.rotation.z = -angle * RAD;
  return object;
}

function marks(geometry, list, r, z, colorOf, swept) {
  const mesh = new InstancedMesh(geometry, new MeshBasicNodeMaterial({ transparent: true }), list.length);
  const angles = new Float32Array(list.length);
  const tints = new Float32Array(list.length * 3);
  const dummy = new Object3D();
  list.forEach((mark, i) => {
    place(dummy, r, mark.angle, z).updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
    angles[i] = mark.angle;
    new Color(colorOf(mark)).toArray(tints, i * 3);
  });
  geometry.setAttribute("aAngle", new InstancedBufferAttribute(angles, 1));
  geometry.setAttribute("aTint", new InstancedBufferAttribute(tints, 3));
  mesh.material.colorNode = attribute("aTint", "vec3");
  // A mark is faint until the load sweep has passed its minute.
  mesh.material.opacityNode = mix(float(0.12), float(1), step(attribute("aAngle", "float"), swept));
  return mesh;
}

function build(swept) {
  const face = new Group();

  const band = new RingGeometry(radius.bandIn, radius.bandOut, 120, 1, (90 - quietArc.from - quietArc.sweep) * RAD, quietArc.sweep * RAD);
  face.add(new Mesh(band, flat(colors.night)));
  for (const r of [radius.bandIn, radius.bandOut]) face.add(new Mesh(new RingGeometry(r - 0.6, r + 0.6, 180), flat(colors.line)));

  face.add(marks(new BoxGeometry(1.5, radius.tickOut - radius.tickIn, 9), alertMarks, (radius.tickIn + radius.tickOut) / 2, 4.5, (m) => (m.quiet ? colors.paper : colors.ink), swept));
  const peg = new CylinderGeometry(3.1, 3.1, 8, 18).rotateX(Math.PI / 2);
  face.add(marks(peg, sweepMarks, radius.dot, 4, (m) => (m.quiet ? colors.signal : colors.amber), swept));

  const diamond = place(new Mesh(new BoxGeometry(12, 12, 10), flat(colors.signal)), radius.advisor, advisorMark.angle, 5);
  diamond.rotation.z += Math.PI / 4;
  face.add(diamond);
  const spoke = new BoxGeometry(3.5, radius.briefOut - radius.bandIn, 6);
  face.add(place(new Mesh(spoke, flat(colors.amber)), (radius.briefOut + radius.bandIn) / 2, briefMark.angle, 3));
  face.add(place(new Mesh(new CylinderGeometry(6.5, 6.5, 12, 24).rotateX(Math.PI / 2), flat(colors.amber)), radius.briefOut, briefMark.angle, 6));

  const hand = new Group();
  const length = radius.bandOut + 3 - radius.handIn;
  // Ink edges carry the hand on paper; the signal core carries it across the night band.
  for (const [width, extra, z, hex] of [[8, 5, 14, colors.ink], [4.5, 0, 17, colors.signal]]) {
    const part = new Mesh(new BoxGeometry(width, length + extra, 3), flat(hex));
    part.position.set(0, radius.handIn + length / 2, z);
    hand.add(part);
  }
  face.add(hand);
  return { face, hand };
}

export async function mountDial(box, { forceWebGL, onLost, onShown }) {
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  const renderer = new WebGPURenderer({ canvas, antialias: true, alpha: true, forceWebGL });
  renderer.onDeviceLost = onLost;
  await renderer.init();

  const labels = box.querySelector(".dial");
  let observer;
  let onVisible;
  const destroy = () => {
    renderer.setAnimationLoop(null);
    observer?.disconnect();
    document.removeEventListener("visibilitychange", onVisible);
    canvas.remove();
    delete box.dataset.settled;
    labels.style.transform = "";
    renderer.dispose();
  };
  // A draw that fails after the dial is shown has no caller to catch it.
  const guarded = (task) => (...args) => {
    try {
      task(...args);
    } catch (error) {
      console.warn("The 3D dial stopped; the drawn dial stays.", error);
      onLost();
    }
  };

  try {
    box.append(canvas);
    const scene = new Scene();
    const camera = new PerspectiveCamera(FOV, 1, 10, 5000);
    camera.position.z = HALF_VIEW / Math.tan((FOV / 2) * RAD);
    const swept = uniform(0);
    const { face, hand } = build(swept);
    scene.add(face);

    const now = () => {
      const date = new Date();
      return ((date.getHours() * 60 + date.getMinutes()) / 1440) * 360;
    };
    let progress = 0;
    const draw = () => {
      const eased = 1 - (1 - progress) ** 3;
      const tilt = (1 - eased) * TILT;
      hand.rotation.z = -eased * now() * RAD;
      swept.value = eased * 360;
      face.rotation.x = -tilt;
      // The numerals and labels stay in the SVG. They lie in the face's plane, so the camera's distance in CSS pixels
      // and the face's angle put them on the tilted ring.
      const distance = (camera.position.z * box.clientWidth) / (2 * HALF_VIEW);
      labels.style.transform = tilt ? `perspective(${distance}px) rotateX(${tilt}rad)` : "";
      renderer.render(scene, camera);
      // r187's render() starts a requestAnimationFrame loop that outlives setAnimationLoop(null); only the private
      // Animation object stops it, and the next render() starts it again. test/dial3d.test.mjs counts the frames.
      if (progress === 1) renderer._animation?.stop?.();
      box.dataset.settled = String(progress === 1);
    };
    const resize = () => {
      const size = box.clientWidth;
      renderer.setPixelRatio(Math.min(devicePixelRatio, matchMedia("(max-width: 700px)").matches ? 1.5 : 2));
      renderer.setSize(size, size, false);
      draw();
    };
    observer = new ResizeObserver(guarded(resize));
    onVisible = guarded(() => document.visibilityState === "visible" && draw());

    resize();
    onShown(renderer.backend.isWebGPUBackend ? "webgpu" : "webgl2");
    observer.observe(box);
    document.addEventListener("visibilitychange", onVisible);

    let started;
    renderer.setAnimationLoop(
      guarded((time) => {
        started ??= time;
        progress = Math.min(1, (time - started) / SWEEP_MS);
        if (progress === 1) renderer.setAnimationLoop(null);
        draw();
      }),
    );
  } catch (error) {
    destroy();
    throw error;
  }

  return { destroy };
}
