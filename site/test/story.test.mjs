import assert from "node:assert/strict";
import test from "node:test";
import { AFTER, DOCUMENTS, WALL, readAt, stageAt } from "../src/data/story.mjs";
import { briefAfterApprove } from "../src/data/demo.mjs";

const VIEW = 1000;
const beats = [{ top: 0, height: 1500 }, { top: 1500, height: 1500 }, { top: 3000, height: 1500 }];

test("a beat holds the scene still while its text is held on the screen", () => {
  assert.deepEqual([0, 250, 500].map((y) => stageAt(y, VIEW, beats)), [0, 0, 0]);
  assert.deepEqual([1500, 2000].map((y) => stageAt(y, VIEW, beats)), [1, 1]);
  assert.equal(stageAt(3000, VIEW, beats), 2);
});

test("between two beats the stage moves evenly, and past the last it stays", () => {
  assert.equal(stageAt(1000, VIEW, beats), 0.5);
  assert.equal(stageAt(2500, VIEW, beats), 1.5);
  assert.equal(stageAt(99999, VIEW, beats), 2);
  assert.equal(stageAt(-200, VIEW, beats), 0);
});

test("the count starts at none and has read every document when the third beat is reached", () => {
  assert.equal(readAt(1), 0);
  assert.equal(readAt(2), 12500);
  assert.ok(readAt(1.6) > 0 && readAt(1.6) < 12500);
});

test("the scene's documents and the demo's numbers are the same ones", () => {
  assert.equal(WALL.columns * WALL.rows, DOCUMENTS);
  assert.ok(briefAfterApprove.join(" ").includes(`examined ${AFTER} documents per run in the 24 h after, ${DOCUMENTS} before`));
});
