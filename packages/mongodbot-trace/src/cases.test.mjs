import test from "node:test";

import { CASES, runCase } from "./cases.mjs";

for (const item of CASES) {
  test(`trace case ${item.id}: ${item.title}`, async () => {
    await runCase(item);
  });
}
