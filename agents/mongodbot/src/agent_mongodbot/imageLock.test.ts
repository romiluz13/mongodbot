import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The image installs with `npm ci` from the agent folder's lockfile; pnpm never reads it, so nothing else notices it
// falling behind package.json.
const read = (file: string): any => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
const manifest = read("../../package.json");
const library = read("../../../../packages/mongodbot-agent/package.json");

describe("the agent image's npm lockfile", () => {
  const entries = (): [string, any][] => Object.entries(read("../../package-lock.json").packages);
  const root = (): any => Object.fromEntries(entries())[""];

  it("was written for the dependencies package.json declares now", () => {
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) expect(root()[field]).toEqual(manifest[field]);
    const linked = Object.fromEntries(entries())["../../packages/mongodbot-agent"];
    for (const field of ["dependencies", "devDependencies", "peerDependencies"]) expect(linked[field]).toEqual(library[field]);
  });

  it("holds every overridden package at its pin, from the public registry", () => {
    for (const [name, pin] of Object.entries(manifest.overrides)) {
      const versions = entries().filter(([path]) => path.endsWith(`node_modules/${name}`)).map(([, entry]) => entry.version);
      expect(versions.filter((version) => version !== pin), name).toEqual([]);
    }
    for (const [path, entry] of entries()) {
      if (entry.resolved && !entry.link) expect(entry.resolved, path).toMatch(/^https:\/\/registry\.npmjs\.org\//);
    }
  });
});
