// The page is whole without this script: a still picture behind the words. The 3D night is fetched after the first
// paint, only when motion is welcome and a real graphics card draws it; any failure leaves the still picture.
import { DOCUMENTS, readAt, stageAt } from "../data/story.mjs";

const root = document.documentElement;
const $ = (query) => document.querySelector(query);
const reduce = matchMedia("(prefers-reduced-motion: reduce)");
const beats = [...document.querySelectorAll("[data-beat]")];
const canvas = $("[data-scene]");
const count = $("[data-count]");
const motion = $("[data-motion]");
const cover = $("[data-cover]");
const pauseWord = motion.getAttribute("aria-label");
let scene = null;
let starting = false;
let failed = false;
let approved = false;
let paused = false;
let queued = false;

const place = () => beats.map((beat) => ({ top: beat.offsetTop, height: beat.offsetHeight }));

function follow() {
  queued = false;
  const stage = stageAt(scrollY, innerHeight, place());
  if (scene) {
    scene.to(stage);
    scene.away(cover.getBoundingClientRect().top <= 0);
  }
  count.textContent = (scene ? readAt(stage) : DOCUMENTS).toLocaleString("en-US");
}
const ask = () => {
  if (queued) return;
  queued = true;
  requestAnimationFrame(follow);
};

const approve = $("[data-approve]");
const hint = $("[data-answer] .before");
approve.hidden = false;
hint.hidden = false;
approve.addEventListener("click", (event) => {
  if (approved) return;
  approved = true;
  const button = event.currentTarget;
  button.textContent = button.dataset.done;
  button.setAttribute("aria-disabled", "true");
  hint.hidden = true;
  $("[data-answer] .after").hidden = false;
  const brief = $("[data-brief]");
  brief.textContent = brief.dataset.done;
  scene?.approve();
});

const copyButton = $("[data-copy]");
if (navigator.clipboard) {
  copyButton.hidden = false;
  const word = copyButton.textContent;
  copyButton.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($(".command code").textContent);
      copyButton.textContent = copyButton.dataset.done;
      setTimeout(() => (copyButton.textContent = word), 1800);
    } catch {
      getSelection().selectAllChildren($(".command code"));
    }
  });
}

motion.addEventListener("click", () => {
  paused = !paused;
  motion.toggleAttribute("data-paused", paused);
  motion.setAttribute("aria-label", paused ? motion.dataset.play : pauseWord);
  scene?.pause(paused);
});

function hasGraphics() {
  const gl = document.createElement("canvas").getContext("webgl2", { failIfMajorPerformanceCaveat: true });
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  return Boolean(gl);
}

function stop(error) {
  if (error) {
    failed = true;
    console.warn("The 3D scene stopped; the still picture stays.", error);
  }
  delete root.dataset.scene;
  motion.hidden = true;
  const old = scene;
  scene = null;
  old?.destroy();
  follow();
}

async function start() {
  if (scene || starting || failed || reduce.matches || !hasGraphics()) return;
  starting = true;
  try {
    const { mountScene } = await import("./scene.mjs");
    if (reduce.matches) return;
    scene = mountScene(canvas, { onLost: stop });
    if (approved) scene.approve();
    scene.pause(paused);
    follow();
    root.dataset.scene = "";
    motion.hidden = false;
  } catch (error) {
    stop(error);
  } finally {
    starting = false;
  }
}

reduce.addEventListener("change", () => (reduce.matches ? stop() : start()));
addEventListener("scroll", ask, { passive: true });
addEventListener("resize", ask);
requestAnimationFrame(() => requestAnimationFrame(start));
