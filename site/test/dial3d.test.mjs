// Drives the real dial3d.mjs and the real three.js WebGL 2 backend against a stand-in page and GL context, so the
// frames three itself requests are counted. Nothing is drawn; what the pixels look like is checked in a browser.
import assert from "node:assert/strict";
import test from "node:test";
import { Vector3, WebGPURenderer } from "three/webgpu";
import { point, radius } from "../src/data/dial.mjs";

const page = { frames: new Map(), requested: 0, id: 0, listeners: new Set(), observers: new Set() };
const frame = {
  requestAnimationFrame: (callback) => {
    page.requested += 1;
    page.frames.set(++page.id, callback);
    return page.id;
  },
  cancelAnimationFrame: (id) => page.frames.delete(id),
};

function pump(time) {
  const due = [...page.frames.values()];
  page.frames.clear();
  for (const callback of due) callback(time);
}

const gl = { broken: false };
function fakeContext(canvas) {
  const names = new Map();
  const numbers = new Map();
  const numberOf = (name) => {
    if (!numbers.has(name)) {
      numbers.set(name, 0x1000 + numbers.size);
      names.set(0x1000 + numbers.size - 1, name);
    }
    return numbers.get(name);
  };
  const answers = {
    getExtension: () => null,
    getSupportedExtensions: () => [],
    getContextAttributes: () => ({ antialias: true, alpha: true, depth: true, stencil: false }),
    getParameter: (id) => (/VERSION/.test(names.get(id)) ? "WebGL 2.0" : /VIEWPORT|SCISSOR/.test(names.get(id)) ? [0, 0, 1, 1] : 16),
    getShaderPrecisionFormat: () => ({ precision: 23, rangeMin: 127, rangeMax: 127 }),
    getShaderParameter: () => true,
    getProgramParameter: (_, id) => (/STATUS/.test(names.get(id)) ? true : 0),
    getShaderInfoLog: () => "",
    getProgramInfoLog: () => "",
    getShaderSource: () => "",
    getUniformBlockIndex: () => 0,
    getAttribLocation: () => 0,
    getUniformLocation: () => ({}),
    checkFramebufferStatus: () => numberOf("FRAMEBUFFER_COMPLETE"),
    getError: () => 0,
    isContextLost: () => false,
    clientWaitSync: () => numberOf("CONDITION_SATISFIED"),
    fenceSync: () => ({}),
  };
  return new Proxy(
    {},
    {
      get(_, key) {
        if (typeof key !== "string") return undefined;
        if (key === "canvas") return canvas;
        if (key === "drawingBufferWidth" || key === "drawingBufferHeight") return 1;
        if (/^[A-Z0-9_]+$/.test(key)) return numberOf(key);
        if (/^(draw|clear)/.test(key)) {
          return () => {
            if (gl.broken) throw new Error("the context broke");
          };
        }
        return answers[key] ?? (/^create/.test(key) ? () => ({}) : () => undefined);
      },
    },
  );
}

function fakeBox() {
  const label = { style: { transform: "" } };
  const box = {
    clientWidth: 560,
    dataset: {},
    children: [],
    label,
    querySelector: (selector) => (selector === ".dial" ? label : null),
    append(canvas) {
      this.children.push(canvas);
      canvas.remove = () => (this.children = this.children.filter((child) => child !== canvas));
    },
  };
  return box;
}

function fakeCanvas() {
  let context;
  const canvas = { style: {}, width: 300, height: 150, setAttribute() {}, addEventListener() {}, removeEventListener() {}, remove() {} };
  canvas.getContext = () => (context ??= fakeContext(canvas));
  return canvas;
}

Object.assign(globalThis, {
  self: frame,
  window: globalThis,
  requestAnimationFrame: frame.requestAnimationFrame,
  cancelAnimationFrame: frame.cancelAnimationFrame,
  devicePixelRatio: 2,
  // three asks whether a uniform's value is an image.
  ImageBitmap: class {},
  HTMLImageElement: class {},
  HTMLCanvasElement: class {},
  HTMLVideoElement: class {},
  matchMedia: () => ({ matches: false }),
  ResizeObserver: class {
    constructor(callback) {
      this.callback = callback;
    }
    observe() {
      page.observers.add(this);
    }
    disconnect() {
      page.observers.delete(this);
    }
  },
  document: {
    visibilityState: "visible",
    createElement: fakeCanvas,
    createElementNS: fakeCanvas,
    addEventListener: (_, listener) => page.listeners.add(listener),
    removeEventListener: (_, listener) => page.listeners.delete(listener),
  },
});

const seen = { renderer: null, scene: null, camera: null, disposed: 0, breakAnimation: null };
const { init, render, dispose } = WebGPURenderer.prototype;
WebGPURenderer.prototype.init = async function (...args) {
  const result = await init.apply(this, args);
  seen.renderer = this;
  seen.breakAnimation?.(this);
  return result;
};
WebGPURenderer.prototype.render = function (scene, camera) {
  Object.assign(seen, { scene, camera });
  return render.call(this, scene, camera);
};
WebGPURenderer.prototype.dispose = function (...args) {
  seen.disposed += 1;
  return (seen.disposal = dispose.apply(this, args));
};

const { mountDial } = await import("../src/scripts/dial3d.mjs");

function reset() {
  page.frames.clear();
  page.listeners.clear();
  page.observers.clear();
  page.requested = 0;
  gl.broken = false;
  seen.disposed = 0;
  seen.breakAnimation = null;
}

const options = (extra) => ({ forceWebGL: true, onLost: () => {}, onShown: () => {}, ...extra });

function sweep(box, each = () => {}) {
  for (let time = 0; box.dataset.settled !== "true" && time <= 6000; time += 100) {
    pump(time);
    each(time);
  }
  assert.equal(box.dataset.settled, "true", "the sweep did not settle within 6 s of frames");
}

const framesAfterSettling = () => {
  page.requested = 0;
  for (let time = 6000; time < 8000; time += 16) pump(time);
  return page.requested;
};

test("once the load sweep has settled no animation frame is requested, also after a redraw", async () => {
  reset();
  const box = fakeBox();
  const dial = await mountDial(box, options());
  sweep(box);
  assert.equal(framesAfterSettling(), 0);
  for (const listener of page.listeners) listener();
  for (const observer of page.observers) observer.callback();
  assert.equal(framesAfterSettling(), 0);
  dial.destroy();
});

// The CSS Transforms projection of `perspective(d) rotateX(a)` about the element's centre, for a point in its plane.
function projected(transform, x, y) {
  if (transform === "") return [x, y];
  const found = /^perspective\(([\d.]+)px\) rotateX\((-?[\d.e-]+)rad\)$/.exec(transform);
  assert.ok(found, "unexpected transform: " + transform);
  const [d, a] = [Number(found[1]), Number(found[2])];
  const scale = d / (d - y * Math.sin(a));
  return [x * scale, y * Math.cos(a) * scale];
}

test("through the whole sweep the numerals and labels lie where the 3D camera puts the face of the ring", async () => {
  reset();
  const box = fakeBox();
  const dial = await mountDial(box, options());
  let farthest = 0;
  let tilted = 0;
  const compare = () => {
    const face = seen.scene.children[0];
    face.updateMatrixWorld(true);
    seen.camera.updateMatrixWorld(true);
    if (Math.abs(face.rotation.x) > 0.3) tilted += 1;
    for (const r of [radius.numeral, radius.arc, 30]) {
      for (let angle = 0; angle < 360; angle += 45) {
        const [x, y] = point(r, angle);
        const camera = new Vector3(x, -y, 0).applyMatrix4(face.matrixWorld).project(seen.camera);
        const [cx, cy] = projected(box.label.style.transform, (x * box.clientWidth) / 460, (y * box.clientWidth) / 460);
        farthest = Math.max(farthest, Math.hypot((camera.x * box.clientWidth) / 2 - cx, (-camera.y * box.clientWidth) / 2 - cy));
      }
    }
  };
  compare();
  sweep(box, compare);
  assert.ok(tilted > 0, "the sweep never tilted the face, so nothing was compared");
  assert.ok(farthest < 0.5, "a label is " + farthest.toFixed(1) + " px off its place on the ring");
  assert.equal(box.label.style.transform, "", "the settled labels are flat");
  dial.destroy();
});

const cleanedUp = async (box) => {
  assert.equal(box.children.length, 0, "the canvas stayed in the page");
  assert.equal(box.dataset.settled, undefined);
  assert.equal(box.label.style.transform, "", "the labels stayed tilted");
  assert.equal(page.observers.size, 0, "the resize observer stayed");
  assert.equal(page.listeners.size, 0, "the visibility listener stayed");
  assert.equal(seen.disposed, 1, "the renderer was not disposed");
  // three disposes asynchronously.
  await seen.disposal;
  assert.equal(framesAfterSettling(), 0);
};

test("a failure after the canvas is attached removes the canvas and disposes the renderer", async () => {
  reset();
  const box = fakeBox();
  const failing = mountDial(box, options({ onShown: () => { throw new Error("late failure"); } }));
  await assert.rejects(failing, /late failure/);
  await cleanedUp(box);
});

test("a first draw that throws leaves nothing behind either", async () => {
  reset();
  const box = fakeBox();
  seen.breakAnimation = () => (gl.broken = true);
  await assert.rejects(mountDial(box, options()), /the context broke/);
  await cleanedUp(box);
});

test("a frame of the sweep that throws hands the page back to the drawn dial", async () => {
  reset();
  const box = fakeBox();
  let dial;
  let lost = 0;
  dial = await mountDial(box, options({ onLost: () => { lost += 1; dial.destroy(); } }));
  pump(0);
  gl.broken = true;
  pump(100);
  assert.equal(lost, 1);
  await cleanedUp(box);
});

test("a three.js without the private animation stop still draws the sweep to its end", async () => {
  reset();
  const box = fakeBox();
  seen.breakAnimation = (renderer) => (renderer._animation.stop = undefined);
  await mountDial(box, options());
  sweep(box);
});
