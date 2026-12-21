// Orchestrates the 4-stage Watch Cycle signature moment.
// Auto-advances gently only when motion is welcome and the section is in view;
// pauses immediately on user interaction, focus, hover, or reduced motion.
const INTERVAL_MS = 4400;

export function mountCycle(root = document.querySelector("[data-cycle]")) {
  if (!root) return null;
  const tabs = [...root.querySelectorAll("[data-cycle-step]")];
  const toggle = root.querySelector("[data-cycle-toggle]");
  if (tabs.length === 0) return null;

  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  let active = 0;
  let paused = reduce.matches;
  let hovering = false;
  let inView = false;
  let timer = null;

  const playText = toggle?.dataset.play ?? "Play";
  const pauseText = toggle?.dataset.pause ?? "Pause";
  if (toggle) {
    toggle.dataset.pause = toggle.textContent.trim();
    toggle.dataset.play = "Play";
  }

  function render() {
    root.dataset.stage = String(active);
    for (let i = 0; i < tabs.length; i += 1) {
      tabs[i].setAttribute("aria-selected", i === active ? "true" : "false");
    }
    if (toggle) {
      toggle.setAttribute("aria-pressed", paused ? "true" : "false");
      toggle.textContent = paused ? (toggle.dataset.play || playText) : (toggle.dataset.pause || pauseText);
    }
  }

  function stopTimer() {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  function syncTimer() {
    stopTimer();
    if (paused || hovering || !inView || reduce.matches) return;
    timer = setInterval(() => {
      active = (active + 1) % tabs.length;
      render();
    }, INTERVAL_MS);
  }

  function select(index, userInitiated) {
    active = ((index % tabs.length) + tabs.length) % tabs.length;
    if (userInitiated) paused = true;
    render();
    syncTimer();
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => select(index, true));
    tab.addEventListener("keydown", (event) => {
      let next = null;
      if (event.key === "ArrowDown" || event.key === "ArrowRight") next = index + 1;
      else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = index - 1;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = tabs.length - 1;
      if (next === null) return;
      event.preventDefault();
      select(next, true);
      tabs[active].focus();
    });
  });

  if (toggle) {
    toggle.addEventListener("click", () => {
      paused = !paused;
      render();
      syncTimer();
    });
  }

  root.addEventListener("mouseenter", () => {
    hovering = true;
    syncTimer();
  });
  root.addEventListener("mouseleave", () => {
    hovering = false;
    syncTimer();
  });

  let observer = null;
  if (typeof IntersectionObserver === "function") {
    observer = new IntersectionObserver(
      (entries) => {
        inView = entries.some((entry) => entry.isIntersecting);
        syncTimer();
      },
      { threshold: 0.25 },
    );
    observer.observe(root);
  } else {
    inView = true;
  }

  const onReduceChange = () => {
    if (reduce.matches) paused = true;
    render();
    syncTimer();
  };
  reduce.addEventListener("change", onReduceChange);

  const onVisibility = () => {
    if (document.hidden) stopTimer();
    else syncTimer();
  };
  document.addEventListener("visibilitychange", onVisibility);

  render();
  syncTimer();

  return {
    destroy() {
      stopTimer();
      observer?.disconnect();
      reduce.removeEventListener("change", onReduceChange);
      document.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
