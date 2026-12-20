// Fails the build when the page outgrows its byte budget. Text is counted as gzip -9, fonts as stored (woff2 is
// already compressed). "First view" is everything the page asks for before the lazy 3D chunk.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const KB = 1024;
const LIMITS = { before: 30 * KB, lazy: 260 * KB, firstView: 300 * KB, fonts: 2 };

const dist = process.argv[2] ?? fileURLToPath(new URL("../dist", import.meta.url));
const read = (file) => readFileSync(path.join(dist, file));
const gz = (buffer) => gzipSync(buffer, { level: 9 }).length;
const all = readdirSync(dist, { recursive: true }).map(String);
const scripts = all.filter((file) => file.endsWith(".js"));
const fonts = all.filter((file) => /\.(woff2?|ttf|otf)$/.test(file));
const base = (process.env.SITE_BASE ?? "/").replace(/\/?$/, "/");
const html = read("index.html").toString();

const imports = (file, kind) => {
  const source = read(file).toString();
  const pattern = kind === "static" ? /(?:\bfrom|\bimport)\s*["'`](\.[^"'`]+\.js)["'`]/g : /\bimport\(\s*["'`](\.[^"'`]+\.js)["'`]\s*\)/g;
  return [...source.matchAll(pattern)].map((found) => path.join(path.dirname(file), found[1]));
};
const closure = (entries, skip = new Set()) => {
  const seen = new Set();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file) || skip.has(file)) continue;
    seen.add(file);
    queue.push(...imports(file, "static"));
  }
  return seen;
};

const external = [...html.matchAll(/<(?:script[^>]*\ssrc|link[^>]*rel="modulepreload"[^>]*\shref)="(\/[^"]+)"/g)].map((found) => found[1].slice(base.length));
const inline = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((found) => found[1]).join("\n");
const before = closure(external);
const lazy = closure([...before].flatMap((file) => imports(file, "dynamic")), before);
const unaccounted = scripts.filter((file) => !before.has(file) && !lazy.has(file));

const sum = (files) => [...files].reduce((total, file) => total + gz(read(file)), 0);
const beforeBytes = sum(before) + (inline ? gz(Buffer.from(inline)) : 0);
const lazyBytes = sum(lazy);
const fontBytes = fonts.reduce((total, file) => total + read(file).length, 0);
const cssBytes = sum(all.filter((file) => file.endsWith(".css")));
const iconBytes = gz(read("favicon.svg"));
const firstView = gz(Buffer.from(html)) + cssBytes + sum(before) + fontBytes + iconBytes;

const kb = (bytes) => (bytes / KB).toFixed(1) + " KB";
const checks = [
  ["JavaScript before the 3D chunk (gzip)", kb(beforeBytes), "<= " + kb(LIMITS.before), beforeBytes <= LIMITS.before],
  ["3D chunk(s) (gzip)", kb(lazyBytes) + " in " + lazy.size, "<= " + kb(LIMITS.lazy), lazy.size > 0 && lazyBytes <= LIMITS.lazy],
  ["JavaScript outside both sets", unaccounted.join(" ") || "none", "none", unaccounted.length === 0],
  ["font files", fonts.length + " (" + kb(fontBytes) + ")", LIMITS.fonts + " woff2", fonts.length === LIMITS.fonts && fonts.every((f) => f.endsWith(".woff2"))],
  ["first view: HTML, CSS, JS, icon, fonts", kb(firstView), "<= " + kb(LIMITS.firstView), firstView <= LIMITS.firstView],
  ["display font preloaded", String(/<link rel="preload"[^>]*bricolage[^>]*as="font"/.test(html)), "true", /<link rel="preload"[^>]*bricolage[^>]*as="font"/.test(html)],
];

for (const [name, got, limit, ok] of checks) console.log((ok ? "ok   " : "FAIL ") + name + ": " + got + " (" + limit + ")");
process.exit(checks.every((check) => check[3]) ? 0 : 1);
