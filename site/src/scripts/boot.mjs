// The SVG dial in the page is complete on its own. The 3D layer is fetched after the first paint, and only when
// motion is welcome and a GPU-backed WebGL 2 context can be made; any failure leaves or restores the SVG.
import { mountCycle } from "./cycle.mjs";

const root = document.documentElement;
const box = document.querySelector("[data-dial3d]");
const reduce = matchMedia("(prefers-reduced-motion: reduce)");
let dial = null;
let starting = false;

mountCycle();

function hasWebGL2() {
  const gl = document.createElement("canvas").getContext("webgl2", { failIfMajorPerformanceCaveat: true });
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  return Boolean(gl);
}

function stop() {
  root.dataset.renderer = "poster";
  dial?.destroy();
  dial = null;
}

async function start() {
  if (!box || dial || starting || reduce.matches || !hasWebGL2()) return;
  starting = true;
  try {
    const { mountDial } = await import("./dial3d.mjs");
    if (reduce.matches) return;
    dial = await mountDial(box, {
      forceWebGL: new URLSearchParams(location.search).get("renderer") === "webgl2",
      onLost: stop,
      onShown: (backend) => (root.dataset.renderer = backend),
    });
    if (reduce.matches) stop();
  } catch (error) {
    console.warn("The 3D dial did not start; the drawn dial stays.", error);
    stop();
  } finally {
    starting = false;
  }
}

reduce.addEventListener("change", () => (reduce.matches ? stop() : start()));
requestAnimationFrame(() => requestAnimationFrame(start));
