// The page's one story in numbers, shared by the scene, the page script and the tests. The example is the demo's:
// a query that reads 12,500 documents for each one it returns, and 10 once the index exists.
export const DOCUMENTS = 12500;
export const AFTER = 10;
export const WALL = { columns: 125, rows: 100 };

export const clamp = (value, low = 0, high = 1) => Math.min(high, Math.max(low, value));
export const ramp = (value, from, to) => {
  const t = clamp((value - from) / (to - from));
  return t * t * (3 - 2 * t);
};

// Which beat the reader is at, as a continuous number: 0 while the first beat fills the screen, 1.5 halfway between
// the second and the third. `beats` are the sections' { top, height } in page pixels; a beat holds its number for as
// long as its sticky text is held on the screen.
export function stageAt(scroll, viewport, beats) {
  let stage = 0;
  for (let i = 1; i < beats.length; i++) {
    const held = beats[i - 1].top + beats[i - 1].height - viewport;
    stage += clamp((scroll - held) / Math.max(1, beats[i].top - held));
  }
  return stage;
}

// How many documents the scan has read while the third beat arrives.
export const readAt = (stage) => Math.round(DOCUMENTS * clamp((stage - 1.35) / 0.65));
