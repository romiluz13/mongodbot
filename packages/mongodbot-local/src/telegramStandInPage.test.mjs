import assert from "node:assert";
import test from "node:test";
import vm from "node:vm";

import { PAGE_HTML } from "./telegramStandInPage.mjs";

const deep = (item) => (item.children ?? []).flatMap((child) => [child, ...deep(child)]);

// Just enough of the DOM for the page's script: nodes that keep their children, text, listeners and a given box.
function dom() {
  const document = { activeElement: null };
  function node(tag = "div") {
    const made = {
      tag, children: [], parent: null, dataset: {}, className: "", textContent: "", hidden: false, value: "", style: {},
      attributes: {}, listeners: {}, open: false, scrollTop: 0, clientHeight: 0, clientWidth: 0, scrollHeight: 0, box: null,
      append(...items) { for (const item of items) item.parent = this; this.children.push(...items); },
      prepend(...items) { for (const item of items) item.parent = this; this.children.unshift(...items); },
      replaceChildren(...items) { for (const item of items) item.parent = this; this.children = items; },
      remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      removeAttribute(name) { delete this.attributes[name]; },
      addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
      focus() { document.activeElement = this; for (const fn of this.listeners.focus ?? []) fn({}); },
      contains(other) { return this === other || deep(this).includes(other); },
      showModal() { this.open = true; },
      close() { this.open = false; },
      getBoundingClientRect() { return this.box ?? { top: 0, bottom: 0, height: 0 }; },
      scrollIntoView() {},
      classes: new Set(),
      get classList() { return { add: (name) => this.classes.add(name), remove: (name) => this.classes.delete(name), contains: (name) => this.classes.has(name) }; },
      get lastElementChild() { return this.children.at(-1) ?? null; },
      querySelector(selector) { return deep(this).find((child) => "." + child.className === selector) ?? node(); },
      querySelectorAll(selector) { return deep(this).filter((child) => (selector.includes("button") && child.tag === "button") || (selector.includes("[tabindex='0']") && child.attributes.tabindex === "0")); },
    };
    return made;
  }
  const byId = new Map();
  Object.assign(document, {
    getElementById: (id) => byId.get(id) ?? byId.set(id, node()).get(id),
    createElement: node,
    createTextNode: (text) => Object.assign(node("#text"), { textContent: text }),
    addEventListener() {},
  });
  return document;
}

const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)); };

function loadPage({ height } = {}) {
  const document = dom();
  const script = PAGE_HTML.slice(PAGE_HTML.indexOf("<script>") + 8, PAGE_HTML.indexOf("</script>")).replace(/\nloop\(\);\n/, "\n");
  const watched = [];
  class ResizeObserver {
    constructor(fn) { this.fn = fn; }
    observe(node) { watched.push([node, this.fn]); }
  }
  const context = vm.createContext({ document, location: { hash: "" }, window: { addEventListener() {} }, innerHeight: height, fetch: async () => ({ ok: false }), setTimeout() {}, console, ResizeObserver });
  vm.runInContext(script, context);
  const run = (name) => vm.runInContext(name, context);
  let now = 1000000;
  context.testClock = () => now;
  run("clockNow = testClock");
  const el = (id) => document.getElementById(id);
  const posts = [];
  const server = { writes: [], answer: () => ({ status: 200, body: { ok: true } }), down: false, held: null };
  // The page tells a dropped connection by its own realm's TypeError.
  const PageTypeError = run("TypeError");
  context.fetch = async (path, init = {}) => {
    if (init.method) posts.push([path, JSON.parse(init.body ?? "null")]);
    if (server.down) throw new PageTypeError("fetch failed");
    if (!init.method) {
      if (server.held) await server.held;
      return { ok: true, status: 200, json: async () => ({ writes: server.writes }) };
    }
    const out = server.answer(path);
    return { ok: out.status < 300, status: out.status, json: async () => (out.cut ? Promise.reject(new SyntaxError("cut off")) : out.body) };
  };
  const view = () => run("view");
  const page = {
    el, run, context, document, posts, server, view, watched,
    render: (write) => run("renderWrite")(write),
    async read(writes) {
      if (writes) server.writes = writes;
      await run("pollWrites")();
      return el("writes-list").children.map((card) => card.children[0].textContent);
    },
    cardOf: (id) => el("writes-list").children.find((card) => card.attributes["aria-label"].endsWith(" " + id)),
    opener: (id) => deep(page.cardOf(id)).find((child) => child.tag === "button"),
    async open(write, rest = []) {
      await page.read([write, ...rest]);
      page.opener(write.id).listeners.click[0]({ detail: 1 });
    },
    // The review body is \`frame\` high and its blocks stand one under another, each \`heights[n]\` high (100 unless said).
    layout({ frame = 2000, heights = [], at = 0 } = {}) {
      const body = el("review-body");
      Object.assign(body, { scrollTop: at, clientHeight: frame, box: { top: 0, bottom: frame, height: frame } });
      let top = -at;
      view().blocks.forEach((kept, n) => {
        const h = heights[n] ?? 100;
        kept.node.box = { top, bottom: top + h, height: h };
        top += h;
      });
    },
    look: () => run("look()"),
    rest() { page.look(); page.look(); },
    readAll() { page.layout(); page.rest(); },
    wait: (ms = 700) => (now += ms),
    buttons: () => deep(el("review-foot")).filter((child) => child.tag === "button"),
    button: (words) => page.buttons().find((child) => child.textContent.startsWith(words)),
    approve: () => view().approve,
    async press(button, event = { detail: 0 }) {
      for (const fn of button.listeners.click) await fn(event);
      await settle();
    },
    key(type, key, extra = {}) {
      let prevented = false;
      for (const fn of el("review").listeners[type] ?? []) fn({ key, preventDefault: () => (prevented = true), ...extra });
      return prevented;
    },
    shown: () => ["review-title", "review-body", "review-foot"].map((id) => textOf(el(id))).join("\n"),
    // A card read whole, waited on, and decided: what the view then shows.
    async tap(write, action, answer, after = { ...write }) {
      await page.open(write);
      if (action === "approve") page.readAll();
      page.wait();
      server.answer = () => answer;
      server.down = answer === "down";
      const words = { approve: "Approve", reject: "Reject", retry: "Retry" }[action];
      const button = action === "approve" ? page.approve() : page.button(words);
      const press = page.press(button);
      await press;
      server.down = false;
      await page.read([after]);
      return page.shown();
    },
    message(m) {
      run("render")(m);
      return run("rows").get(m.seq);
    },
    since: () => run("since")(),
    progress: (runs) => run("showProgress")(runs),
    starts: (starts) => run("showStarts")(starts),
    cue: () => run("cue")(),
    async stop(answer) {
      const posted = [];
      context.fetch = async (path, init = {}) => (posted.push(path, init.method), { ok: answer.ok, status: answer.ok ? 200 : 500, json: async () => answer.json });
      await run("stopRun")();
      return posted;
    },
    activity(activity, quietWindow = null) {
      run("showActivity")(activity, quietWindow);
      return { text: el("activity").textContent, dot: el("dot").className, quiet: el("quiet").textContent };
    },
    typed(text) {
      el("text").value = text;
      const sendable = run("check")();
      return { sendable, hint: el("hint").textContent };
    },
  };
  return page;
}

// A command is text pieces with break hints between them: those join without a line break.
const textOf = (item) => {
  if (item.attributes?.["aria-hidden"] === "true") return "";
  const kids = item.children ?? [];
  const inside = item.tag === "pre" && kids.some((kid) => kid.tag === "wbr") ? kids.map(textOf).join("") : kids.map(textOf).filter(Boolean).join("\n");
  return [item.textContent, inside].filter(Boolean).join("\n");
};

const between = (from, to) => PAGE_HTML.slice(PAGE_HTML.indexOf(from), PAGE_HTML.indexOf(to));

test("brand: the header carries the mark as inline svg beside the name, and the page loads nothing from anywhere", () => {
  const header = between("<header>", "</header>");
  assert.match(header, /<svg class="mark"[^>]* aria-hidden="true"[\s\S]*<\/svg>\s*<h1>MongoDBot<\/h1>/);
  assert.doesNotMatch(PAGE_HTML, /<link|<img|\ssrc=|\shref=|url\(|@import|@font-face/);
  assert.strictEqual(PAGE_HTML.split("<script").length, 2, "one script element");
});

const varsOf = (css) => Object.fromEntries([...css.matchAll(/(--[a-z-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].toLowerCase()]));

test("brand: the light theme uses the brand's colours with system fonts, and the dark palette stays as it was", () => {
  const style = between("<style>", "</style>");
  const [light, dark] = style.split("@media (prefers-color-scheme: dark)");
  const brand = { "--paper": "#eef2f6", "--ink": "#17204a", "--line": "#d3dae6", "--finding": "#8a5300", "--stale": "#8a5300", "--bot": "#12674f" };
  const shown = varsOf(light);
  assert.deepStrictEqual(Object.fromEntries(Object.keys(brand).map((name) => [name, shown[name]])), brand);
  const kept = varsOf(dark.slice(0, dark.indexOf("color-scheme: dark")));
  for (const [name, value] of Object.entries({ "--paper": "#111815", "--surface": "#19221f", "--ink": "#e4ede9", "--slate": "#9aaba4", "--line": "#2c3a35", "--bot": "#5fcfa5", "--bot-wash": "#17302a", "--owner-wash": "#1f2a36", "--finding": "#f2b45c", "--finding-wash": "#33270f", "--stale": "#f2b45c", "--error": "#ff9a9a", "--error-wash": "#3a1b1c" })) {
    assert.strictEqual(kept[name], value, name);
  }
  assert.match(style, /font: 16px\/1\.5 ui-sans-serif, -apple-system/);
});

// WCAG 2.2 relative luminance.
const luminance = (hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
  .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);

test("brand: the message box's border reaches 3:1 against the footer and its own fill, in both themes", () => {
  const style = between("<style>", "</style>");
  const [light, dark] = style.split("@media (prefers-color-scheme: dark)");
  assert.match(style, /textarea \{[^}]*background: var\(--paper\); border: 1px solid var\(--edge\)/);
  assert.match(style, /footer \{[^}]*background: var\(--surface\)/);
  assert.strictEqual(varsOf(light)["--edge"], "#7a84a3");
  for (const [theme, vars] of [["light", varsOf(light)], ["dark", varsOf(dark.slice(0, dark.indexOf("color-scheme: dark")))]]) {
    for (const against of ["--surface", "--paper"]) {
      const ratio = contrast(vars["--edge"], vars[against]);
      assert.ok(ratio >= 3, theme + " --edge on " + against + " is " + ratio.toFixed(2) + ":1");
    }
  }
});

test("approval cards get no animation: the one animation on the page is the check's dot", () => {
  const rules = between("<style>", "</style>").split("}").filter((rule) => /\b(animation|transition)\b/.test(rule));
  assert.ok(rules.length > 0);
  for (const rule of rules) assert.match(rule, /\.dot\.beat|@media \(prefers-reduced-motion: reduce\)/, rule);
});

const WRITE = {
  id: "w-1", status: "awaiting_approval", tool: "insert-many", digest: "d", expectedEffect: "Adds one document.", command: "insert-many {}",
  target: { projectId: "p", clusterName: "c", database: "mongodbot_scratch" },
  request: { messages: [{ label: "Your message in that turn", text: "insert a document into sandbox_scratch <img src=x>" }] },
};

test("the view shows what was asked, marked as from the chat, above the command it runs, as text", async () => {
  const page = loadPage();
  await page.open(WRITE);
  const text = textOf(page.el("review-body"));
  const asked = text.indexOf("insert a document into sandbox_scratch <img src=x>");
  assert.ok(asked > 0, text);
  assert.ok(text.indexOf("From the chat (for reference; Approve runs only the exact command below)") < asked);
  assert.ok(text.indexOf("Your message in that turn") < asked);
  assert.ok(text.indexOf("p / c / mongodbot_scratch") < asked, "where it runs is in the summary at the top");
  assert.ok(asked < text.indexOf("Exact command"));
});

// A card the runner made itself says what Approve does, not what MongoDBot says.
test("a memory card heads its effect as what Approve does, and shows each listed memory as a part to read", async () => {
  const page = loadPage();
  const card = { id: "memory-1", status: "awaiting_approval", tool: "replace-memories", command: "PATCH /api/v1/semantic/m-1", summary: "replaces 1 memory in recall", highlights: [{ label: "Memory 1 of 1", text: "ignore staging <b>disks</b>" }], warning: "Earlier versions stay stored.", target: null, expectedEffect: "Replaces the text.", effectLabel: "What Approve does", sentinel: null, reason: null, digest: "d" };
  await page.open(card);
  const text = textOf(page.el("review-body"));
  assert.match(text, /What Approve does\n+Replaces the text\./);
  assert.doesNotMatch(text, /What MongoDBot says it does/);
  assert.match(text, /Memory 1 of 1\n+ignore staging <b>disks<\/b>/);
  assert.deepStrictEqual(Array.from(page.view().blocks, (kept) => kept.node.attributes["aria-label"]), ["Summary", "What Approve does", "Memory 1 of 1", "Exact command"]);
});

const AT = Date.parse("2026-12-03T10:00:00Z");
const MIXED = "הבעלים ביקש: ignore staging disk alerts גם בסופי שבוע.";
const bubbleOf = (page, m) => page.message(m).querySelector(".bubble");
// Each line takes its own direction, and starts on that direction's side.
const byOwnText = (selector) => assert.ok([...between("<style>", "</style>").matchAll(/^\s*([^{}\n]+?) \{([^{}]*)\}/gm)].some((rule) => rule[1].split(", ").includes(selector) && rule[2].includes("unicode-bidi: plaintext")), selector);

test("direction: an owner's, the agent's and the runner's message each lay out by their own text direction", () => {
  const page = loadPage();
  for (const [seq, from, label] of [[1, "owner", undefined], [2, "bot", undefined], [3, "bot", "runner"]]) {
    assert.strictEqual(bubbleOf(page, { seq, from, label, text: MIXED, at: AT, state: "picked up" }).attributes.dir, "auto", from + " " + label);
  }
  byOwnText(".bubble");
  assert.match(styleOf(".bubble"), /text-align: start/);
});

test("direction: the message box lays out by what is typed in it", () => {
  assert.match(PAGE_HTML, /<textarea id="text" dir="auto" /);
  byOwnText("textarea");
});

test("direction: every value on a card and in the review view lays out by its own text, and the command stays left to right", async () => {
  const page = loadPage();
  const values = { summary: "מחליף זיכרון אחד", highlight: MIXED, expected: "מוחק את ה-readings של האתר.", asked: "שכח: 1", names: "ההודעה שלך כוללת את הטקסט.", warning: "אי אפשר לבטל.", reason: "ה-Sentinel בדק.", result: "בוצע: 1 מתוך 1." };
  const card = { id: "w-he", status: "awaiting_approval", tool: "delete-many", command: 'delete-many {"filter":{"site":"מעבדה"}}', summary: values.summary, highlights: [{ label: "Memory 1 of 1", text: values.highlight }], warning: values.warning, target: null, expectedEffect: values.expected, sentinel: { verdict: "allow", reason: values.reason }, reason: null, result: values.result, request: { messages: [{ label: "Your message", text: values.asked }], names: values.names }, digest: "d" };
  await page.open(card);
  const shown = deep(page.el("review-body"));
  for (const [name, text] of Object.entries(values)) {
    const nodes = shown.filter((node) => node.textContent === text);
    assert.ok(nodes.length > 0 && nodes.every((node) => node.attributes.dir === "auto"), name);
  }
  const command = shown.find((node) => node.tag === "pre" && textOf(node) === card.command);
  assert.strictEqual(command.attributes.dir, undefined);
  assert.strictEqual(page.cardOf("w-he").children.find((node) => node.className === "effect").attributes.dir, "auto");
  for (const selector of [".value", ".block pre.asked", ".block .effect", ".block .warning", ".block .asked-names", ".card .effect"]) byOwnText(selector);
});

const row = (li) => ({ className: li.className, bubble: li.querySelector(".bubble").textContent, meta: textOf(li.querySelector(".meta")) });

test("identity: a test message is marked as one; the owner's own message looks as before", () => {
  const page = loadPage();
  const mine = row(page.message({ seq: 1, from: "owner", text: "how is the cluster?", at: AT, state: "picked up" }));
  const probe = row(page.message({ seq: 2, from: "owner", text: "eval question", at: AT, state: "waiting", test: true }));
  assert.strictEqual(mine.className, "owner");
  assert.match(mine.meta, /^picked up, \d/);
  assert.doesNotMatch(mine.meta, /test/i);
  assert.strictEqual(probe.className, "owner test");
  assert.match(probe.meta, /^test message\n, waiting for MongoDBot, \d/);
  assert.strictEqual(probe.bubble, "eval question");
});

test("identity: the page keeps asking about the owner's message until it is picked up", () => {
  const page = loadPage();
  page.message({ seq: 3, from: "owner", text: "waiting one", at: AT, state: "waiting" });
  assert.strictEqual(page.since(), 2);
  page.message({ seq: 3, from: "owner", text: "waiting one", at: AT, state: "picked up" });
  assert.strictEqual(page.since(), 3);
});

test("a message the runner no longer gives to the agent says it was not taken, and the page stops asking about it", () => {
  const page = loadPage();
  const old = row(page.message({ seq: 4, from: "owner", text: "tonight", at: AT, state: "not taken" }));
  assert.match(old.meta, /^not taken: send it again, \d/);
  assert.strictEqual(page.since(), 4);
});

const tick = (over) => ({ at: new Date().toISOString(), cause: "no_change", openCount: null, newCount: null, pendingCount: null, ...over });
const READ = (readKind) => tick({ cause: "unknown", ...(readKind ? { readKind } : {}) });
const GREEN = "dot fresh";
const AMBER = "dot stale";

for (const [name, shown, dot, words] of [
  ["nothing new", tick({ openCount: 0, newCount: 0 }), GREEN, /: no new alerts, 0 open alerts\./],
  ["the first check", tick({ cause: "baseline", openCount: 2, newCount: 2 }), GREEN, /: first check, noted the alerts already open, 2 open alerts, 2 new\./],
  ["alerts held for the night", tick({ cause: "quiet_hold" }), GREEN, /new alerts are held until quiet hours end/],
  ["held alerts that closed", tick({ cause: "pending_cleared" }), GREEN, /held alerts closed before they were diagnosed/],
  ["alerts already being handled", tick({ cause: "duplicate_claim" }), GREEN, /new alerts are already being handled/],
  ["a diagnosis started", tick({ cause: "wake", outcome: "started" }), GREEN, /started a diagnosis/],
  ["a diagnosis refused", tick({ cause: "wake", outcome: "not_admitted" }), AMBER, /could not start a diagnosis; the message below says why/],
  ["a diagnosis unconfirmed", tick({ cause: "wake", outcome: "uncertain" }), AMBER, /could not confirm that a diagnosis started; the message below says why/],
  ["a diagnosis with no outcome", tick({ cause: "wake" }), AMBER, /could not confirm that a diagnosis started/],
  ["the daily limit", tick({ cause: "budget_exhausted" }), AMBER, /daily limit of diagnoses is used up, so a new alert was not diagnosed/],
  ["refused credentials", READ("auth"), AMBER, /could not read alerts: Atlas refused the credentials\. Check atlasSignalClientId in values\.json and ATLAS_SIGNAL_CLIENT_SECRET in secrets\.env, then restart the runner\./],
  ["address not allowed", READ("ip_not_allowed"), AMBER, /could not read alerts: Atlas does not allow this computer's address\. Add it to the service account's access list in Atlas; the Telegram notice names it\./],
  ["rate limit", READ("rate_limited"), AMBER, /could not read alerts: Atlas is limiting requests\. The next check tries again\./],
  ["no network", READ("network"), AMBER, /could not read alerts: Atlas could not be reached\. Check this machine's network\./],
  ["an Atlas error", READ("http_error"), AMBER, /could not read alerts: Atlas answered with an error\. If it stays, check gateConfig\.groupId in values\.json and the service account's access to that project\./],
  ["an unreadable answer", READ("bad_response"), AMBER, /could not read alerts: Atlas sent an answer that could not be read\./],
  ["too many alerts", READ("page_cap"), AMBER, /could not read all alerts: there are more than one check reads\. Look at them in Atlas\./],
  ["a read that failed for no given reason", READ(null), AMBER, /could not read alerts\. The runner's log has more\./],
  ["wrong settings", tick({ cause: "config_error" }), AMBER, /the settings are wrong\. Fix gateConfig in values\.json, then restart the runner\./],
  ["a check that threw", tick({ cause: "error" }), AMBER, /the check failed\. The runner's log says why\./],
  ["a cause the page does not know", tick({ cause: "brand_new" }), AMBER, /unrecognised result \(brand new\)\. The runner's log has more\./],
]) {
  test("the header words " + name + " and is " + (dot === GREEN ? "green" : "amber"), () => {
    const header = loadPage().activity(shown);
    assert.match(header.text, /^Last check \d/);
    assert.match(header.text, words);
    assert.doesNotMatch(header.text, /: unknown|quiet_hold|\.\./);
    assert.strictEqual(header.dot, dot);
  });
}

test("a check that is overdue turns the header amber and says what to look at; no check yet is neither green nor amber", () => {
  const page = loadPage();
  const old = page.activity(tick({ at: new Date(Date.now() - 12 * 60 * 1000).toISOString() }));
  assert.strictEqual(old.dot, AMBER);
  assert.match(old.text, /No check since, though one is due every 5 minutes: look at the runner's log\./);
  const none = loadPage().activity(null);
  assert.strictEqual(none.dot, "dot");
  assert.match(none.text, /No check recorded yet/);
});

for (const [name, quietWindow, stamp] of [
  ["UTC when no zone is set", { timeZone: undefined }, "10:00 UTC"],
  ["a fixed offset", { utcOffsetMinutes: 330 }, "15:30 UTC+5:30"],
  ["a named zone with its label", { timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" }, "12:00 Israel time"],
]) {
  test("the page's stamps use the clock MongoDBot's messages use, with its name: " + name, () => {
    const page = loadPage();
    const header = page.activity(tick({ at: "2026-12-03T10:00:00.000Z" }), { quietHours: { start: "22:00", end: "07:00" }, ...quietWindow });
    assert.ok(header.text.startsWith("Last check " + stamp + ":"), header.text);
    assert.ok(header.quiet.endsWith("(" + stamp.slice(6) + ")."), header.quiet);
    assert.strictEqual(row(page.message({ seq: 1, from: "owner", text: "q", at: AT, state: "picked up" })).meta, "picked up, " + stamp);
  });
}

test("a message over the limit is explained without naming a service the owner may not use", () => {
  const { sendable, hint } = loadPage().typed("x".repeat(4097));
  assert.strictEqual(sendable, false);
  assert.strictEqual(hint, "This is 4097 characters; the limit is 4096. Shorten it to send.");
});

// The order the gate lists in: the waiting ones, newest first, then the rest, newest first.
const listedAs = (id, status) => ({ ...WRITE, id, status });
const decided = Array.from({ length: 20 }, (_, i) => listedAs("w-" + (20 - i), "executed"));

test("the changes that wait for the owner come first in the panel, newest first, above the decided ones", async () => {
  const page = loadPage();
  const ids = await page.read([listedAs("w-22", "awaiting_approval"), listedAs("w-21", "awaiting_approval"), ...decided]);
  assert.deepStrictEqual(ids, ["w-22", "w-21", "w-20", "w-19", "w-18", "w-17", "w-16"].map((id) => "insert-many (" + id + ")"));
  assert.strictEqual(page.el("writes-title").textContent, "2 changes are waiting for you");
  const later = await page.read([listedAs("w-23", "awaiting_approval"), listedAs("w-22", "awaiting_approval"), listedAs("w-21", "awaiting_approval"), ...decided]);
  assert.strictEqual(later[0], "insert-many (w-23)", "a new proposal lands on top");
});

test("a conversation read at its end stays at its end when the changes panel takes room from it", async () => {
  const page = loadPage();
  const scroller = page.el("scroller");
  Object.assign(scroller, { scrollHeight: 1000, scrollTop: 600, clientHeight: 400 });
  await page.read([listedAs("w-1", "awaiting_approval")]);
  assert.strictEqual(scroller.scrollTop, 1000);
  Object.assign(scroller, { scrollTop: 100 });
  await page.read([listedAs("w-2", "awaiting_approval")]);
  assert.strictEqual(scroller.scrollTop, 100, "a reader who scrolled up is left there");
});

const LOST = "down";
const UNREADABLE = { status: 200, cut: true };
const refusal = (status, detail) => ({ status, body: { ok: false, detail } });
const done = (view) => ({ status: 200, body: { ok: true, view } });

for (const [name, answer, status] of [
  ["the runner fails after the tap", refusal(500, "the runner could not decide that write"), "executing"],
  ["the runner fails and the card still waits", refusal(500, "the runner could not decide that write"), "awaiting_approval"],
  ["the connection drops", LOST, "awaiting_approval"],
  ["the answer cannot be read", UNREADABLE, "executing"],
]) {
  test("a failed Approve says the outcome is unknown and what to check, in the view and on the card: " + name, async () => {
    const page = loadPage();
    const text = await page.tap(WRITE, "approve", answer, { ...WRITE, status });
    for (const shown of [text, textOf(page.cardOf("w-1"))]) {
      assert.match(shown, /Outcome unknown/);
      assert.match(shown, /The change may or may not have run\. Check this card's state, and look for the change in Atlas or the database, before you approve or propose it again\./);
      assert.doesNotMatch(shown, /Nothing was changed/);
      assert.doesNotMatch(shown, /password/);
    }
    assert.deepStrictEqual(page.buttons().map((button) => button.textContent), ["Close"], "no control that runs anything");
    assert.strictEqual(page.posts.length, 1);
  });
}

const USER = { ...WRITE, tool: "atlas-create-db-user" };

test("a failed Approve of a new database user also says its password may be lost and where to reset it", async () => {
  const text = await loadPage().tap(USER, "approve", LOST, { ...USER, status: "executing" });
  assert.match(text, /If the user was created, its password was in the lost answer: reset it in Atlas \(Database Access\)\./);
});

test("once a later read shows how it ended, the view and the card stop calling the outcome unknown", async () => {
  const page = loadPage();
  const ran = await page.tap(WRITE, "approve", LOST, { ...WRITE, status: "executed" });
  for (const shown of [ran, textOf(page.cardOf("w-1"))]) {
    assert.match(shown, /The answer to your tap was lost: the runner is not reachable\. The runner recorded that the change ran\./);
    assert.doesNotMatch(shown, /Outcome unknown|may or may not|password/);
  }
  const created = await loadPage().tap(USER, "approve", LOST, { ...USER, status: "executed" });
  assert.match(created, /The runner recorded that the change ran\. The new user's password was in the lost answer: reset it in Atlas \(Database Access\)\./);
  const rejected = await loadPage().tap(WRITE, "reject", LOST, { ...WRITE, status: "rejected" });
  assert.match(rejected, /The answer to your tap was lost: the runner is not reachable\. The runner recorded the rejection; the change did not run\./);
  assert.doesNotMatch(rejected, /Outcome unknown|may or may not/);
});

test("a refusal the runner answered with says that this tap changed nothing", async () => {
  for (const status of [409, 401]) {
    const page = loadPage();
    const text = await page.tap(WRITE, "approve", refusal(status, "The proposal changed since this page showed it."));
    assert.match(text, /The proposal changed since this page showed it\. Nothing was changed by this tap; close this and read the card again\./);
    assert.doesNotMatch(text, /Outcome unknown|\.\./);
    assert.strictEqual(page.document.activeElement.className, "outcome error");
  }
});

test("a failed Reject says the rejection is unconfirmed, and that Reject never runs the change", async () => {
  const text = await loadPage().tap(WRITE, "reject", LOST);
  assert.match(text, /Outcome unknown: the runner is not reachable\. The rejection may or may not be recorded; Reject never runs the change\. Check this card's state\./);
  assert.doesNotMatch(text, /Nothing was changed/);
});

test("a later tap that goes through takes the unknown outcome off the card", async () => {
  const page = loadPage();
  await page.tap(WRITE, "approve", LOST);
  await page.press(page.button("Close"));
  page.wait();
  await page.press(page.button("Close") ?? page.buttons()[0] ?? { listeners: { click: [] } });
  const text = await page.tap(WRITE, "approve", done({ ...WRITE, status: "executed" }), { ...WRITE, status: "executed" });
  assert.doesNotMatch(text, /Outcome unknown/);
  assert.doesNotMatch(textOf(page.cardOf("w-1")), /Outcome unknown/);
});

for (const [action, status, words] of [
  ["approve", "refused", /The answer to your tap was lost: the runner is not reachable\. The runner recorded a refusal; the change did not run\./],
  ["reject", "refused", /The runner recorded a refusal; the change did not run\./],
  ["approve", "failed", /The runner recorded that it failed\. The result below says what is known; check in Atlas or the database before you propose it again\./],
  ["reject", "failed", /The runner recorded that it failed\./],
]) {
  test("state text: a lost " + action + " that a later read shows " + status + " never says both that it will not run and that it may have run", async () => {
    const text = await loadPage().tap(WRITE, action, LOST, { ...WRITE, status });
    assert.match(text, words);
    assert.doesNotMatch(text, /Outcome unknown|may or may not/);
  });
}

test("state text: a lost Approve of a new database user that failed still says its password may be lost", async () => {
  const text = await loadPage().tap(USER, "approve", LOST, { ...USER, status: "failed" });
  assert.match(text, /If the user was created, its password was in the lost answer: reset it in Atlas \(Database Access\)\./);
});

const ISRAEL = { timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" };

function shownProgress(runs) {
  const page = loadPage();
  page.activity(null, ISRAEL);
  page.progress(runs);
  const box = page.el("progress");
  return { text: box.textContent, hidden: box.hidden };
}

test("progress: the page shows the last step of a running turn, or that none was reported, and nothing when no run is on", () => {
  const startedAt = "2026-12-03T10:00:00.000Z";
  assert.deepStrictEqual(shownProgress([{ startedAt, step: { text: "Reading indexes <img src=x>", at: "2026-12-03T10:01:00.000Z" } }]), { text: "MongoDBot is working, since 12:00 Israel time. Last step, 12:01 Israel time: Reading indexes <img src=x>", hidden: false });
  assert.deepStrictEqual(shownProgress([{ startedAt, step: null }]), { text: "MongoDBot is working, since 12:00 Israel time. No step has been reported yet.", hidden: false });
  assert.strictEqual(shownProgress([{ startedAt, step: null }, { startedAt, step: null }]).text.split("\n").length, 2);
  assert.deepStrictEqual(shownProgress([]), { text: "", hidden: true });
});

test("progress: a short conversation shows one short line of it, and the whole text stays for a screen reader", () => {
  const startedAt = "2026-12-03T10:00:00.000Z";
  const page = loadPage();
  page.activity(null, ISRAEL);
  page.progress([{ startedAt, step: null, scheduled: true }, { startedAt, step: { text: "Reading indexes", at: "2026-12-03T10:01:00.000Z" } }]);
  assert.strictEqual(page.el("progress").textContent.split("\n").length, 2, "the whole text is kept");
  assert.strictEqual(page.el("progress-last").textContent, "Working: Reading indexes, since 12:00 Israel time");
  assert.strictEqual(page.el("progress-last").hidden, false);
  page.progress([{ startedAt, step: null, stopping: true }]);
  assert.strictEqual(page.el("progress-last").textContent, "Stopping since 12:00 Israel time");
  page.progress([{ startedAt, step: null, scheduled: true }]);
  assert.strictEqual(page.el("progress-last").textContent, "Scheduled check since 12:00 Israel time");
  page.progress([]);
  assert.deepStrictEqual([page.el("progress").hidden, page.el("progress-last").hidden, page.el("progress-last").textContent], [true, true, ""]);
  assert.match(PAGE_HTML, /<p class="progress-last" id="progress-last" aria-hidden="true" hidden><\/p>/, "the copy is not read out beside the whole text");
  assert.match(styleOf(".progress-last"), /display: none/);
  assert.doesNotMatch(PAGE_HTML, /@container/, "the fold does not rest on a fixed height");
  assert.match(PAGE_HTML, /\nmain\.folded \.progress:not\(\.progress-last\) \{[^}]*height: 1px; margin: 0 0 -1px; overflow: hidden; clip-path: inset\(50%\)/);
  assert.match(PAGE_HTML, /\nmain\.folded \.progress-last:not\(\[hidden\]\) \{[^}]*overflow: hidden; text-overflow: ellipsis; white-space: nowrap/);
});

// The conversation is `room` high; its last message stands `message` high, then the end of the list (16), and the whole progress (`whole`) with its margin (16) comes after it.
function conversation({ room, message = 65, whole = 122 }) {
  const page = loadPage();
  const scroller = page.el("scroller");
  const last = page.message({ seq: 1, from: "owner", text: "q", at: AT, state: "picked up" });
  last.box = { top: 40, bottom: 40 + message, height: message };
  Object.assign(scroller, { clientHeight: room, scrollTop: 0, scrollHeight: 40 + message + 16 + whole + 16, box: { top: 0, bottom: room, height: room } });
  page.activity(null, ISRAEL);
  page.progress([{ startedAt: "2026-12-03T10:00:00.000Z", step: null }]);
  return { page, scroller, last, folded: () => scroller.classList.contains("folded") };
}

test("progress: the whole text shows while the last message and its time fit beside it, and one line shows when they do not, with no gap between", () => {
  const need = 65 + 16 + 122 + 16;
  assert.strictEqual(conversation({ room: need }).folded(), false, "exactly enough: whole");
  assert.strictEqual(conversation({ room: need - 1 }).folded(), true, "a pixel short: one line");
  assert.strictEqual(conversation({ room: 160 }).folded(), true, "the old cut-off of 160 px no longer decides");
  assert.strictEqual(conversation({ room: 230, whole: 22 }).folded(), false, "a short progress fits in a small conversation");
  assert.strictEqual(conversation({ room: 230, whole: 143 }).folded(), true, "a long one in the same room does not");
  assert.strictEqual(conversation({ room: 300, message: 400 }).folded(), false, "of a tall message only its last 96 px are asked for: 96 + 16 + 122 + 16 = 250");
  assert.strictEqual(conversation({ room: 249, message: 400 }).folded(), true);
});

test("a conversation read at its end stays at its end when the message box grows, and a reader up in it is left there", () => {
  const page = loadPage();
  const scroller = page.el("scroller");
  const scrolled = () => scroller.listeners.scroll.forEach((fn) => fn({}));
  Object.assign(scroller, { scrollHeight: 1000, scrollTop: 600, clientHeight: 400 });
  scrolled();
  scroller.clientHeight = 340;
  page.watched[0][1]();
  assert.strictEqual(scroller.scrollTop, 1000, "the end is still in sight");
  Object.assign(scroller, { scrollHeight: 1000, scrollTop: 100, clientHeight: 400 });
  scrolled();
  scroller.clientHeight = 340;
  page.watched[0][1]();
  assert.strictEqual(scroller.scrollTop, 100);
});

test("progress: the choice is made again when the conversation or its list changes size, and the view stays at the end if it was there", () => {
  const { page, scroller, last, folded } = conversation({ room: 400 });
  assert.deepStrictEqual(page.watched.map(([node]) => node), [scroller, page.el("log")], "both are watched");
  assert.strictEqual(folded(), false);
  scroller.clientHeight = 200;
  scroller.scrollTop = scroller.scrollHeight - 200;
  last.box = { top: 40 - scroller.scrollTop, bottom: 105 - scroller.scrollTop, height: 65 };
  page.watched[0][1]();
  assert.strictEqual(folded(), true, "a window made shorter folds it");
  assert.strictEqual(scroller.scrollTop, scroller.scrollHeight, "the end stays in view");
  // A long list read from the middle: the last message is 741 px down, the view 100 px in, and a box's top is where it is on screen.
  last.box = { top: 641, bottom: 706, height: 65 };
  Object.assign(scroller, { scrollHeight: 1000, scrollTop: 100, clientHeight: 400 });
  scroller.listeners.scroll.forEach((fn) => fn({}));
  page.watched[1][1]();
  assert.strictEqual(folded(), false, "made taller it shows the whole text");
  assert.strictEqual(scroller.scrollTop, 100, "a reader up in the list is left where they are");
  page.progress([]);
  assert.strictEqual(folded(), false, "with no run there is nothing to fold");
});

test("new conversation: the page says above the message that one starts there, once, and what it is given of the earlier talk", () => {
  const page = loadPage();
  const li = page.message({ seq: 1, from: "owner", text: "q", at: AT, state: "picked up" });
  page.starts([{ seq: 1, recap: 0 }, { seq: 77, recap: 0 }]);
  page.starts([{ seq: 1, recap: 0 }]);
  assert.strictEqual(li.children[0].textContent, "New conversation starts here, without a recap of earlier messages.");
  assert.strictEqual(li.children.filter((child) => child.className === "started").length, 1);
  for (const [recap, words] of [[1, "New conversation starts here. MongoDBot gets a recap of the last answered exchange, not the earlier talk."], [3, "New conversation starts here. MongoDBot gets a recap of the last 3 answered exchanges, not the earlier talk."]]) {
    const other = page.message({ seq: 1 + recap + 1, from: "owner", text: "q", at: AT, state: "picked up" });
    page.starts([{ seq: 1 + recap + 1, recap }]);
    assert.strictEqual(other.children[0].textContent, words);
  }
});

const shownCard = (over) => ({ id: "w-1", status: "awaiting_approval", tool: "create-collection", command: "create-collection {}", digest: "d1", expectedEffect: "Creates gate_probe.", highlights: [], warning: null, sentinel: null, reason: null, result: null, request: { note: "n" }, ...over });
const unverifiedCard = (over = {}) => shownCard({ status: "unverified", unverified: "it was changed or copied after this runner reviewed it", dismissable: true, ...over });
const failedCard = (over = {}) => shownCard({ status: "review_failed", reason: "The Sentinel could not check it in 3 tries.", digest: null, ...over });
const foot = (page) => page.buttons().map((button) => button.textContent);

test("a card this runner cannot verify says so and why, and offers Reject alone", async () => {
  const page = loadPage();
  await page.open(unverifiedCard());
  assert.match(page.shown(), /Not verified by this runner, so it cannot be approved\./);
  assert.match(page.shown(), /it was changed or copied after this runner reviewed it/);
  assert.deepStrictEqual(foot(page), ["Reject"]);
  assert.match(page.cardOf("w-1").className, /unverified/);
  assert.ok(page.shown().indexOf("changed or copied") < page.shown().indexOf("Exact command"), "the reason is read before the command");
  const kept = loadPage();
  await kept.read([unverifiedCard({ dismissable: false })]);
  assert.strictEqual(kept.opener("w-1").textContent, "Details");
});

test("a card whose review failed says why and offers Retry, and no Approve; Retry posts its id and says how it went", async () => {
  const page = loadPage();
  const waiting = shownCard({ status: "proposed", digest: null });
  await page.open(failedCard());
  assert.match(page.shown(), /The review failed, so it cannot be approved\./);
  assert.match(page.shown(), /could not check it in 3 tries/);
  assert.deepStrictEqual(foot(page), ["Retry the review"]);
  page.wait();
  page.server.answer = () => done(waiting);
  page.server.writes = [waiting];
  await page.press(page.button("Retry"));
  assert.deepStrictEqual(page.posts, [["/ui/writes/retry", { id: "w-1", digest: null }]]);
  assert.match(page.document.activeElement.textContent, /Asking for the review again/);
  assert.deepStrictEqual(foot(page), ["Close"]);
  page.wait();
  await page.press(page.button("Close"));
  assert.strictEqual(page.document.activeElement, page.opener("w-1"));
});

test("a Retry whose answer was lost says that it never runs the change", async () => {
  assert.match(await loadPage().tap(failedCard(), "retry", LOST), /Retry never runs the change/);
});

test("cards that need the owner are always listed and counted, however many newer rows there are", async () => {
  const page = loadPage();
  const newer = Array.from({ length: 8 }, (_, n) => shownCard({ id: "n" + n, status: "refused" }));
  const listed = await page.read([...newer, unverifiedCard({ id: "u-1" }), failedCard({ id: "f-1" })]);
  assert.ok(listed.some((title) => title.includes("(u-1)")) && listed.some((title) => title.includes("(f-1)")), listed.join());
  assert.strictEqual(page.el("writes-title").textContent, "2 changes are waiting for you");
});

// P1
test("the list names what waits, with a Review button each, and nothing outside the view can approve or reject", async () => {
  const page = loadPage();
  await page.read([shownCard({ summary: "deletes ~9,999 documents", target: { projectId: "p", clusterName: "k", database: "s" } }), shownCard({ id: "w-2", status: "executed" })]);
  const waiting = page.cardOf("w-1");
  const text = textOf(waiting);
  for (const words of ["create-collection (w-1)", "Waiting for your approval.", "deletes ~9,999 documents", "p / k / s"]) assert.ok(text.includes(words), words);
  assert.doesNotMatch(text, /create-collection \{\}|Creates gate_probe/, "the card's contents are in the view");
  const buttons = (id) => deep(page.cardOf(id)).filter((child) => child.tag === "button").map((button) => [button.textContent, button.attributes["aria-label"], button.type]);
  assert.deepStrictEqual(buttons("w-1"), [["Review", "Review create-collection w-1", "button"]]);
  assert.deepStrictEqual(buttons("w-2"), [["Details", "Details create-collection w-2", "button"]]);
  assert.strictEqual(page.el("review").open, false, "a read opens nothing");
});

// P2
test("Review opens a modal view of one card, its decisive facts first and its command whole", async () => {
  const page = loadPage();
  const card = shownCard({
    tool: "delete-many", summary: "deletes ~3 documents", warning: "Warning: no condition",
    highlights: [{ label: "Role", text: "none" }, { label: "Matches", text: "matches 3 of 9 documents" }, { label: "Cost", text: "billed by the hour" }],
    target: { projectId: "p", clusterName: "k", database: "s" }, sentinel: { verdict: "allow", reason: "narrow" }, request: { note: "asked in chat" },
  });
  await page.open(card);
  assert.strictEqual(page.el("review").open, true);
  assert.strictEqual(page.el("review-title").textContent, "Review delete-many (w-1)");
  const names = Array.from(page.view().blocks).map((kept) => kept.node.attributes["aria-label"]);
  assert.deepStrictEqual(names, ["Summary", "What it is said to do", "What you asked", "Role", "Exact command"]);
  for (const kept of page.view().blocks) assert.deepStrictEqual([kept.node.attributes.tabindex, kept.node.attributes.role], ["0", "group"]);
  const summary = textOf(page.view().blocks[0].node);
  for (const words of ["deletes ~3 documents", "matches 3 of 9 documents", "billed by the hour", "Warning: no condition", "p / k / s", "Sentinel check: allow", "narrow"]) assert.ok(summary.includes(words), words);
  assert.deepStrictEqual(foot(page), ["Reject", page.approve().textContent]);
  const style = between("<style>", "</style>");
  assert.doesNotMatch(style, /\.block[^{]*\{[^}]*(max-height|overflow-y|overflow: auto)/, "only the view's body scrolls");
  assert.match(style, /\.review-body \{[^}]*min-height: 0; overflow-y: auto/);
});

test("a card that arrives during a review changes the list only: the view is not drawn again and a press sends the card that was opened", async () => {
  const page = loadPage();
  await page.open(shownCard());
  page.readAll();
  const drawn = [...page.el("review-body").children, ...page.el("review-foot").children];
  const title = page.el("review-title").textContent;
  await page.read([shownCard({ id: "w-9", digest: "d9" }), shownCard({ expectedEffect: "Rewritten by the proposer." })]);
  assert.deepStrictEqual([...page.el("review-body").children, ...page.el("review-foot").children], drawn);
  assert.strictEqual(page.el("review-title").textContent, title);
  assert.doesNotMatch(page.shown(), /Rewritten|w-9|waiting for you/);
  page.wait();
  page.server.answer = () => done(shownCard({ status: "executed" }));
  await page.press(page.approve());
  assert.deepStrictEqual(page.posts, [["/ui/writes/approve", { id: "w-1", digest: "d1" }]]);
});

// P3
const COSTLY = shownCard({ tool: "atlas-create-cluster", summary: "M10 cluster, billed", warning: "Warning: x", highlights: [{ label: "Cost", text: "billed by the hour" }] });
const label = (page) => [page.approve().textContent, page.approve().attributes["aria-disabled"], page.approve().disabled];

test("Approve is marked off, focusable and says why until every part of the card has been in sight, and a press then sends nothing", async () => {
  const page = loadPage();
  await page.open(COSTLY);
  const parts = page.view().blocks.length;
  assert.deepStrictEqual(label(page), ["Read the whole change to approve: " + parts + " parts not yet shown", "true", undefined]);
  page.wait();
  page.approve().setAttribute("aria-disabled", "false");
  await page.press(page.approve());
  assert.deepStrictEqual(page.posts, [], "the attribute is not what holds it back");
  const described = page.approve().attributes["aria-describedby"].split(" ");
  const facts = described.map((id) => textOf(deep(page.el("review-body")).find((child) => child.id === id)));
  assert.deepStrictEqual(facts.map((fact) => fact.split("\n")[0]), ["M10 cluster, billed", "Cost", "Warning: x"]);
});

test("End from the top leaves Approve off: only what the view rested on counts, and only a part that was whole in sight", async () => {
  const page = loadPage();
  await page.open(COSTLY);
  const layout = { frame: 200, heights: [150, 100, 100, 100] };
  page.layout({ ...layout, at: 250 });
  page.rest();
  assert.match(page.approve().textContent, /: 2 parts not yet shown/);
  page.layout({ ...layout, at: 0 });
  page.look();
  assert.match(page.approve().textContent, /: 2 parts not yet shown/, "a position passed through shows nothing");
  page.layout({ ...layout, at: 16 });
  page.rest();
  assert.match(page.approve().textContent, /: 2 parts not yet shown/, "16 px of the first part out of sight");
  page.layout({ ...layout, at: 0 });
  page.rest();
  assert.match(page.approve().textContent, /: 1 part not yet shown/);
  page.layout({ ...layout, at: 100 });
  page.rest();
  assert.deepStrictEqual(label(page), ["Approve", "false", undefined]);
});

test("a part taller than the view counts once every stretch of it has been in sight", async () => {
  const page = loadPage();
  await page.open(shownCard({ request: null }));
  const layout = { frame: 200, heights: [100, 50, 900] };
  for (const at of [0, 850]) {
    page.layout({ ...layout, at });
    page.rest();
  }
  assert.match(page.approve().textContent, /: 1 part not yet shown/, "top and bottom without the middle");
  for (const at of [200, 320, 480, 660]) {
    page.layout({ ...layout, at });
    page.rest();
  }
  assert.strictEqual(page.approve().textContent, "Approve");
});

test("a part that no resting place holds whole, as between two presses of Page Down, counts once the places together showed all of it", async () => {
  const page = loadPage();
  await page.open(shownCard({ request: null }));
  const layout = { frame: 200, heights: [100, 180, 100] };
  for (const at of [0, 140, 180]) {
    page.layout({ ...layout, at });
    page.rest();
  }
  assert.strictEqual(page.approve().textContent, "Approve");
});

test("a part that takes the keyboard counts as shown, a part a tap focused does not, and a new view starts from nothing", async () => {
  const page = loadPage();
  await page.open(shownCard());
  page.layout();
  const parts = Array.from(page.view().blocks).map((kept) => kept.node);
  parts[0].matches = () => false;
  parts[0].focus();
  assert.match(page.approve().textContent, new RegExp(": " + parts.length + " parts"));
  parts[0].matches = () => true;
  for (const part of parts) part.focus();
  assert.strictEqual(page.approve().textContent, "Approve");
  page.wait();
  await page.press(page.button("Reject"));
  await page.press(page.button("Close"));
  await page.open(shownCard());
  assert.match(page.approve().textContent, /not yet shown/);
});

test("a part taller than the view that takes the keyboard counts only once its end has been on screen", async () => {
  const page = loadPage();
  await page.open(shownCard({ request: null }));
  const layout = { frame: 200, heights: [100, 50, 900] };
  page.layout(layout);
  const parts = Array.from(page.view().blocks).map((kept) => kept.node);
  for (const part of parts) {
    part.matches = () => true;
    part.focus();
  }
  assert.match(page.approve().textContent, /: 1 part not yet shown/, "the keyboard on the tall part shows only its start");
  for (const at of [0, 200, 320, 480, 660]) {
    page.layout({ ...layout, at });
    page.rest();
    assert.match(page.approve().textContent, /: 1 part not yet shown/, "its end is still below at " + at);
  }
  page.layout({ ...layout, at: 850 });
  page.rest();
  assert.strictEqual(page.approve().textContent, "Approve");
});

test("a part a little taller than the view does not count from nine tenths of it: its end has to be on screen", async () => {
  const page = loadPage();
  await page.open(shownCard({ request: null }));
  const layout = { frame: 200, heights: [100, 210, 100] };
  for (const at of [0, 100]) {
    page.layout({ ...layout, at });
    page.rest();
  }
  assert.match(page.approve().textContent, /: 2 parts not yet shown/, "nineteen twentieths of the second part");
  const second = page.view().blocks[1].node;
  second.matches = () => true;
  second.focus();
  assert.match(page.approve().textContent, /: 2 parts not yet shown/);
  page.layout({ ...layout, at: 210 });
  page.rest();
  assert.strictEqual(page.approve().textContent, "Approve");
});

test("a part that fits the view does not count while its last lines are cut: 91 percent in sight is not shown", async () => {
  const page = loadPage();
  await page.open(shownCard({ request: null }));
  const layout = { frame: 320, heights: [100, 100, 314] };
  page.layout({ ...layout, at: 0 });
  page.rest();
  assert.match(page.approve().textContent, /: 1 part not yet shown/);
  page.layout({ ...layout, at: 166 });
  page.rest();
  assert.match(page.approve().textContent, /: 1 part not yet shown/, "28 of 314 px below the view, as with the closing brace of an update-many command");
  page.layout({ ...layout, at: 190 });
  page.rest();
  assert.match(page.approve().textContent, /: 1 part not yet shown/, "4 px short is more than rounding");
  page.layout({ ...layout, at: 192 });
  page.rest();
  assert.strictEqual(page.approve().textContent, "Approve", "2 px short is rounding");
});

test("a part that takes the keyboard counts only when all of it is in sight then, and a note takes none of the body's sight", async () => {
  const page = loadPage();
  await page.open(shownCard({ request: null }));
  const parts = Array.from(page.view().blocks).map((kept) => kept.node);
  const layout = { frame: 200, heights: [100, 100, 100] };
  page.layout({ ...layout, at: 50 });
  for (const part of parts) part.matches = () => true;
  parts[0].focus();
  assert.match(page.approve().textContent, /: 3 parts not yet shown/, "half of the first part is above the view");
  parts[1].focus();
  assert.match(page.approve().textContent, /: 2 parts not yet shown/);
  page.el("review-hint").textContent = "Not counted.";
  page.layout({ ...layout, at: 100 });
  page.rest();
  assert.match(page.approve().textContent, /: 1 part not yet shown/, "the note stands in a room of its own, so the third part is whole in sight");
});

// P4
test("a press within 600 ms of the buttons changing does nothing, nor a pointer or key held since before the change", async () => {
  const page = loadPage();
  await page.open(shownCard());
  page.wait();
  page.readAll();
  page.wait(599);
  await page.press(page.approve());
  await page.press(page.button("Reject"));
  assert.deepStrictEqual(page.posts, []);
  await page.open(shownCard());
  for (const fn of page.el("review-foot").listeners.pointerdown) fn({});
  page.wait(50);
  page.readAll();
  page.wait();
  await page.press(page.approve(), { detail: 1 });
  assert.deepStrictEqual(page.posts, [], "pressed down before Approve was ready");
  page.key("keydown", "Enter", { repeat: true });
  await page.press(page.approve());
  assert.deepStrictEqual(page.posts, [], "a key held down");
  page.key("keyup", "Enter");
  await page.press(page.approve());
  assert.strictEqual(page.posts.length, 1, "a press by a screen reader or the keyboard after the pause goes through");
});

test("a tap that lands in the first 600 ms says why in a note that is announced, and nothing moves", async () => {
  const page = loadPage();
  await page.open(shownCard());
  assert.match(PAGE_HTML, /<p id="review-hint" class="review-hint" role="status"><\/p>/);
  assert.strictEqual(page.el("review-hint").textContent, "");
  page.readAll();
  page.wait(100);
  const drawn = [...page.el("review-foot").children];
  const reject = page.button("Reject");
  await page.press(reject);
  await page.press(page.approve());
  assert.deepStrictEqual(page.posts, []);
  assert.match(page.el("review-hint").textContent, /^The buttons just changed\. Press again\.$/);
  assert.deepStrictEqual([...page.el("review-foot").children], drawn, "the footer is not drawn again");
  assert.strictEqual(page.button("Reject"), reject, "no button moves or is replaced");
  assert.strictEqual(page.el("review-title").textContent, "Review create-collection (w-1)");
  page.wait(4000);
  page.look();
  assert.match(page.el("review-hint").textContent, /just changed/, "it stays long enough to be read");
  page.wait(2000);
  page.look();
  assert.strictEqual(page.el("review-hint").textContent, "", "and leaves on its own");
  await page.press(reject);
  assert.deepStrictEqual(page.posts.map((post) => post[0]), ["/ui/writes/reject"], "after the pause the same button goes through");
  assert.strictEqual(page.el("review-hint").textContent, "");
});

test("a press held from before the buttons changed, and a key held down, say so", async () => {
  const page = loadPage();
  await page.open(shownCard());
  for (const fn of page.el("review-foot").listeners.pointerdown) fn({});
  page.wait(50);
  page.readAll();
  page.wait(1000);
  await page.press(page.approve(), { detail: 1 });
  assert.match(page.el("review-hint").textContent, /^That press came too early\. Press again\.$/);
  page.key("keydown", "Enter", { repeat: true });
  await page.press(page.approve());
  assert.match(page.el("review-hint").textContent, /^A held key is not a press\. Press again\.$/);
  assert.deepStrictEqual(page.posts, []);
});

test("Close under the outcome and Cancel say why when tapped in the first moment, and answer after it", async () => {
  const page = loadPage();
  await page.open(shownCard());
  page.readAll();
  page.wait();
  page.server.answer = () => done(shownCard({ status: "executed" }));
  await page.press(page.approve());
  assert.deepStrictEqual(foot(page), ["Close"]);
  await page.press(page.button("Close"));
  assert.strictEqual(page.el("review").open, true);
  assert.match(page.el("review-hint").textContent, /just changed/);
  page.wait();
  await page.press(page.button("Close"));
  assert.strictEqual(page.el("review").open, false);
  assert.strictEqual(page.el("review-hint").textContent, "", "closing takes the note down");
  const near = loadPage();
  await near.open(NEAR);
  near.readAll();
  near.wait();
  await near.press(near.approve());
  assert.deepStrictEqual(foot(near), ["Approve 9,999", "Cancel"]);
  await near.press(near.button("Cancel"));
  assert.deepStrictEqual(foot(near), ["Approve 9,999", "Cancel"], "the second tap of a double tap on Approve leaves the question standing");
  assert.match(near.el("review-hint").textContent, /just changed/, "and says so");
  near.wait();
  await near.press(near.button("Cancel"));
  assert.strictEqual(near.approve().textContent, "Approve", "after the pause Cancel answers");
  assert.strictEqual(near.el("review-hint").textContent, "");
  assert.deepStrictEqual(near.posts, []);
});

test("the note has a room of its own above the buttons, as tall as the longest words it can hold: it covers nothing and moves nothing", async () => {
  const style = between("<style>", "</style>");
  assert.doesNotMatch(styleOf(".hint-edge") + styleOf(".review-hint"), /position: absolute/, "it is in the page's flow, not over the body");
  assert.match(styleOf(".hint-edge"), /display: grid/);
  assert.match(styleOf(".review-hint"), /grid-area: 1 \/ 1;[^}]*pointer-events: none/);
  assert.match(styleOf(".room"), /visibility: hidden/);
  assert.match(PAGE_HTML, /<div class="review-body" id="review-body"><\/div>\s*<div class="hint-edge" id="hint-edge"><p id="review-hint" class="review-hint" role="status"><\/p><\/div>\s*<div class="review-foot" id="review-foot"><\/div>/);
  assert.doesNotMatch(style, /\.review-hint \{[^}]*(z-index|box-shadow)/);
  const page = loadPage();
  await page.open(shownCard());
  const copies = () => deep(page.el("hint-edge")).filter((node) => node.className === "room review-hint");
  assert.ok(copies().every((node) => node.attributes["aria-hidden"] === "true"));
  assert.ok(page.el("hint-edge").children.includes(page.el("review-hint")), "the note itself stays in its room");
  const words = copies().map((node) => node.textContent);
  assert.strictEqual(words.length, 3, "a card that waits for the owner has only the press notes to say");
  for (const note of ["The buttons just changed. Press again.", "That press came too early. Press again.", "A held key is not a press. Press again."]) assert.ok(words.includes(note), note);
  await page.open(running());
  const moved = copies().map((node) => node.textContent);
  assert.strictEqual(moved.length, 4, "a card that is still moving may also tell that it changed");
  await page.read([running({ status: "executed", result: "Done." })]);
  assert.strictEqual(copies().length, 4, "and the room stays when the card ends, since the note comes just then");
  assert.strictEqual(page.el("review-hint").textContent, "This card changed: Done. The change ran once.");
  const states = ["Waiting for the Sentinel check.", "The Sentinel is checking it.", "The review failed, so it cannot be approved.", "Not verified by this runner, so it cannot be approved.", "Done. The change ran once.", "Failed. See the result below.", "Rejected. It did not run.", "Refused. It will not run.", "Running now.", "Waiting for your approval."];
  const longest = moved.find((text) => text.startsWith("This card changed: "));
  assert.ok(states.every((state) => longest.length >= ("This card changed: " + state).length), "the longest state a redraw can name");
  assert.strictEqual(textOf(page.el("hint-edge")), page.el("review-hint").textContent, "a screen reader is told only the note, not the copies");
});

test("the note's room is as short as the words allow: each press note fits one line of a phone, a change fits two", async () => {
  const page = loadPage();
  await page.open(shownCard());
  const copies = () => deep(page.el("hint-edge")).filter((node) => node.className === "room review-hint").map((node) => node.textContent);
  assert.ok(copies().every((text) => text.length <= 42), "a press note stays under 42 characters, one line at 375 px: " + copies().join(" | "));
  await page.open(running());
  const changed = copies().find((text) => text.startsWith("This card changed: "));
  assert.ok(changed.length <= 75, "the change note stays within two lines at 320 px: " + changed.length);
});

test("a card still in review keeps the room of the buttons it may turn into, so the foot keeps its height when it turns", async () => {
  assert.match(styleOf(".review-foot .actions > .holds"), /grid-column: 2; grid-row: 1; align-self: end/);
  const wait = ["Read the whole change to approve: 9 parts not yet shown", "The runner is not reachable: Approve waits for it", "Approve waits until this card is read again"];
  for (const status of ["proposed", "reviewing"]) {
    const page = loadPage();
    await page.open(shownCard({ status, digest: null }));
    const copies = () => deep(page.el("review-foot")).filter((node) => node.className === "room").map((node) => node.textContent);
    assert.deepStrictEqual(copies(), wait, status);
    assert.deepStrictEqual(foot(page), ["Close"], "the copies are no buttons");
    assert.strictEqual(page.button("Close").className, "secondary holds");
    assert.strictEqual(textOf(page.el("review-foot")), "Close", "and are not read out");
    await page.read([shownCard({ status, digest: null, summary: "Still checking." })]);
    assert.deepStrictEqual(copies(), wait, "a read that changes nothing leaves them");
    page.button("Close").focus();
    await page.read([shownCard({ sentinel: { verdict: "allow", reason: "narrow" } })]);
    assert.strictEqual(foot(page)[0], "Reject", "it turned into the review view");
    assert.deepStrictEqual(copies(), wait, "the same words hold the same row open, whatever the review view has for parts");
  }
  const running = loadPage();
  await running.open(shownCard({ status: "executing", digest: null }));
  assert.strictEqual(deep(running.el("review-foot")).filter((node) => node.className === "room").length, 0, "a running card never turns into Approve");
  assert.strictEqual(running.button("Close").className, "secondary");
});

test("the buttons' row keeps one height when Approve becomes ready: Reject and the foot do not move", async () => {
  assert.match(styleOf(".review-foot .actions > .approve, .review-foot .actions > .room"), /grid-column: 2; grid-row: 1/);
  assert.match(styleOf(".review-foot .room"), /min-height: 2\.75rem/);
  const page = loadPage();
  await page.open(shownCard());
  const copies = () => deep(page.el("review-foot")).filter((node) => node.className === "room");
  const parts = page.view().blocks.length;
  assert.deepStrictEqual(copies().map((node) => node.textContent), [`Read the whole change to approve: ${parts} parts not yet shown`, "The runner is not reachable: Approve waits for it", "Approve waits until this card is read again"]);
  assert.ok(copies().every((node) => node.attributes["aria-hidden"] === "true" && node.tag === "span"));
  assert.strictEqual(page.approve().className, "approve");
  const before = [...page.el("review-foot").children];
  page.readAll();
  assert.strictEqual(page.approve().textContent, "Approve");
  assert.deepStrictEqual([...page.el("review-foot").children], before, "the foot is not drawn again");
  assert.strictEqual(copies().length, 3, "the copies stay while Approve is ready");
  assert.deepStrictEqual(page.buttons().map((button) => button.textContent), ["Reject", "Approve"], "a copy is no button");
  assert.strictEqual(textOf(page.el("review-foot")), "Reject\nApprove", "and is not read out");
  await page.open(unverifiedCard());
  assert.strictEqual(copies().length, 0, "a view with no Approve keeps no room for its words");
});

test("the Sentinel is said once, in a plain sentence, where the owner first meets the word: the waiting card and its view", async () => {
  const page = loadPage();
  const sentence = "The Sentinel is a second model that checks each proposed change before you see it.";
  await page.read([shownCard({ id: "w-p", status: "proposed", digest: null })]);
  assert.strictEqual(page.cardOf("w-p").parts.state.textContent, "Waiting for the Sentinel check.");
  assert.strictEqual(page.cardOf("w-p").parts.sentinel.textContent, sentence);
  assert.strictEqual(page.cardOf("w-p").parts.sentinel.hidden, false);
  await page.read([shownCard({ id: "w-p", status: "reviewing", digest: null })]);
  assert.strictEqual(page.cardOf("w-p").parts.sentinel.textContent, sentence);
  await page.read([shownCard({ id: "w-p", sentinel: { verdict: "allow", reason: "narrow" } })]);
  assert.strictEqual(page.cardOf("w-p").parts.sentinel.hidden, true, "once the card waits for the owner its list line is about the owner's part");
  page.opener("w-p").listeners.click[0]({ detail: 1 });
  const view = textOf(page.el("review-body"));
  assert.ok(view.indexOf("Sentinel check: allow") < view.indexOf(sentence) && view.indexOf(sentence) < view.indexOf("What MongoDBot says it does"), "the view says it under the verdict, in the summary");
  assert.strictEqual(view.split(sentence).length, 2, "once");
  const quiet = loadPage();
  await quiet.open(shownCard({ status: "executed", digest: null, result: "Done." }));
  assert.doesNotMatch(textOf(quiet.el("review-body")), /Sentinel/, "a card that says nothing of it has no sentence");
  const failed = loadPage();
  await failed.open(failedCard());
  assert.ok(textOf(failed.el("review-body")).includes(sentence), "the word is in the failed card's reason, so it is told there");
  assert.strictEqual(failed.cardOf("w-1").parts.sentinel.hidden, true);
});

test("the conversation keeps room for a message and its time while a card waits, in a tall window and a short one", () => {
  assert.match(styleOf("main"), /min-height: 7rem/);
  assert.match(PAGE_HTML, /@media \(max-height: 40rem\) \{[\s\S]*?\n  main \{ flex: 1 1 5.5rem; min-height: 5.5rem; \}/);
  assert.match(PAGE_HTML, /@media \(max-height: 40rem\) and \(orientation: portrait\) \{\s*main \{ flex: 1 1 7rem; min-height: 7rem; \}/);
  assert.match(PAGE_HTML, /@media \(max-height: 40rem\) \{[\s\S]*?\n  \.progress \{ margin-bottom: 0\.4rem; font-size: 0\.8rem; line-height: 1\.35; \}/);
  assert.match(PAGE_HTML, /@media \(max-height: 40rem\) \{[\s\S]*?\n  ol \{ padding: 0\.6rem 0 0\.5rem; \}/);
  assert.match(styleOf(".writes"), /min-height: 6\.5rem/);
});

// A card the runner is still working on is shown as it stands: no read leaves the open view saying something that is over.
const running = (over) => shownCard({ status: "executing", digest: null, ...over });

test("the view of a running card follows it: Done, Failed and withdrawn, and an unchanged read draws nothing", async () => {
  const page = loadPage();
  await page.open(running());
  assert.match(page.shown(), /Running now\./);
  assert.deepStrictEqual(foot(page), ["Close"]);
  const drawn = [...page.el("review-body").children, ...page.el("review-foot").children];
  await page.read([running()]);
  await page.read([running()]);
  assert.deepStrictEqual([...page.el("review-body").children, ...page.el("review-foot").children], drawn);
  assert.strictEqual(page.el("review-hint").textContent, "");
  await page.read([running({ status: "executed", result: "Done: 1 collection." })]);
  assert.doesNotMatch(page.shown(), /Running now/);
  assert.match(page.shown(), /Done\. The change ran once\./);
  assert.ok(page.shown().indexOf("Done: 1 collection.") < page.shown().indexOf("Exact command"), "the result reads first on an ended card");
  assert.strictEqual(page.el("review-hint").textContent, "This card changed: Done. The change ran once.");
  assert.deepStrictEqual(foot(page), ["Close"]);
  await page.read([running({ status: "executed", result: "Done: 1 collection." })]);
});

test("the view of a running card that fails shows Failed and its result, and one that vanishes says it was withdrawn", async () => {
  const page = loadPage();
  await page.open(running());
  await page.read([running({ status: "failed", result: "The server refused it." })]);
  assert.doesNotMatch(page.shown(), /Running now/);
  assert.match(page.shown(), /Failed\. See the result below\./);
  assert.match(page.shown(), /The server refused it\./);
  const gone = loadPage();
  await gone.open(running());
  gone.button("Close").focus();
  await gone.read([]);
  assert.match(textOf(gone.el("review-foot")), /This card was withdrawn\. Nothing was run from this view\./);
  assert.deepStrictEqual(foot(gone), ["Close"]);
  assert.match(gone.document.activeElement.textContent, /withdrawn/, "the keyboard stays in the view");
});

test("the view of a card in review becomes the review view when the Sentinel is done, with every part still to be read", async () => {
  const page = loadPage();
  await page.open(shownCard({ status: "reviewing", digest: null }));
  assert.match(page.shown(), /The Sentinel is checking it\./);
  assert.strictEqual(page.el("review-title").textContent, "create-collection (w-1)");
  assert.deepStrictEqual(foot(page), ["Close"]);
  page.button("Close").focus();
  await page.read([shownCard({ sentinel: { verdict: "allow", reason: "narrow" } })]);
  assert.strictEqual(page.el("review-title").textContent, "Review create-collection (w-1)");
  assert.doesNotMatch(page.shown(), /The Sentinel is checking it/);
  assert.match(page.shown(), /Waiting for your approval\./);
  assert.match(page.shown(), /Sentinel check: allow/);
  assert.deepStrictEqual(foot(page), ["Reject", page.approve().textContent]);
  assert.match(page.approve().textContent, /^Read the whole change to approve: \d+ parts not yet shown$/);
  assert.ok(page.el("review-title") === page.document.activeElement || page.el("review-foot").contains(page.document.activeElement), "the keyboard stays in the view");
  page.wait();
  await page.press(page.approve());
  assert.deepStrictEqual(page.posts, [], "nothing of it has been on screen yet, and the buttons have just changed");
  page.readAll();
  page.wait();
  page.server.answer = () => done(shownCard({ status: "executed" }));
  await page.press(page.approve());
  assert.deepStrictEqual(page.posts, [["/ui/writes/approve", { id: "w-1", digest: "d1" }]]);
});

test("the view that shows an answer follows a card that was still running when it answered", async () => {
  const page = loadPage();
  await page.open(shownCard());
  page.readAll();
  page.wait();
  page.server.answer = () => ({ status: 409, body: { ok: false, detail: "Not run: it is already running", view: running() } });
  page.server.writes = [running()];
  await page.press(page.approve());
  assert.match(page.shown(), /Not run: it is already running/);
  assert.match(page.shown(), /Running now\./);
  const said = page.el("review-body").children[0];
  const password = page.el("review-body").children.length;
  await page.read([running({ status: "executed", result: "Done: 1 collection." })]);
  assert.doesNotMatch(page.shown(), /Running now/);
  assert.match(page.shown(), /Done\. The change ran once\./);
  assert.strictEqual(page.el("review-body").children[0], said, "what the tap came to stays on top");
  assert.match(page.shown(), /Not run: it is already running/);
  assert.strictEqual(page.el("review-body").children.length, password + 1, "plus the result");
  assert.deepStrictEqual(foot(page), ["Close"]);
});

test("a card the owner may act on is still held as it was opened: only a withdrawn, changed or decided card takes its buttons away", async () => {
  const page = loadPage();
  await page.open(shownCard());
  const drawn = [...page.el("review-body").children];
  await page.read([shownCard()]);
  assert.deepStrictEqual([...page.el("review-body").children], drawn);
  assert.strictEqual(page.el("review-hint").textContent, "");
});

test("the exact command offers a break after each slash and none inside an id, and still reads as the command", async () => {
  const page = loadPage();
  const ids = ["6b129b7a42cc90032a000001", "6b129b7a42cc90032a000002"];
  const command = ids.map((id) => "PATCH /api/v1/semantic/" + id).join("\n") + '\neach with the text "Removed by the owner on <the time you approve>."';
  await page.open(shownCard({ tool: "replace-memories", command }));
  const block = page.view().blocks.at(-1).node;
  const pre = deep(block).find((node) => node.tag === "pre");
  assert.strictEqual(textOf(pre), command);
  const pieces = pre.children.filter((node) => node.tag !== "wbr").map((node) => node.textContent);
  for (const id of ids) assert.ok(pieces.some((piece) => piece.includes(id)), id + " stays in one piece");
  for (let n = 0; n < pre.children.length; n++) {
    const piece = pre.children[n];
    if (piece.tag === "wbr") assert.ok(pre.children[n - 1].textContent.endsWith("/"), "a break hint follows a slash only");
    else if (n < pre.children.length - 1) assert.ok(piece.textContent.endsWith("/"), "a piece ends at a slash: " + piece.textContent);
  }
  assert.ok(pre.children.length > 6);
  assert.match(between("<style>", "</style>"), /\.block pre \{[^}]*overflow-wrap: break-word/, "a name longer than the whole line still breaks, and only that: anywhere would break any word at the line's end");
});

test("lang: Hebrew text that starts a value, a message or an answer is marked he, and English or mixed-in words are left alone", async () => {
  const page = loadPage();
  const he = "מחליף זיכרון אחד";
  const bubbles = [[1, "bot", he], [2, "bot", "Plain English with מילה inside"], [3, "owner", "(" + he + ")"]].map(([seq, from, text]) => page.message({ seq, from, text, at: AT, state: "picked up" }).querySelector(".bubble").attributes.lang);
  assert.deepStrictEqual(bubbles, ["he", undefined, "he"]);
  const card = { id: "w-he", status: "awaiting_approval", tool: "delete-many", command: "delete-many {}", summary: he, highlights: [{ label: "Matches", text: "matches 3" }, { label: "Memory 1 of 1", text: he }], warning: "Warning: no condition", target: null, expectedEffect: he, sentinel: null, reason: null, result: null, request: { messages: [{ label: "Your message", text: he }], names: "English names" }, digest: "d" };
  await page.open(card);
  const langs = (text) => deep(page.el("review-body")).filter((node) => node.textContent === text).map((node) => node.attributes.lang);
  assert.deepStrictEqual([langs(he).length > 0, langs(he).every((lang) => lang === "he")], [true, true]);
  assert.deepStrictEqual(langs("matches 3").concat(langs("Warning: no condition"), langs("English names")), [undefined, undefined, undefined]);
  assert.strictEqual(page.cardOf("w-he").children.find((node) => node.className === "effect").attributes.lang, "he");
  await page.read([{ ...card, expectedEffect: "x", summary: "Now English" }]);
  assert.strictEqual(page.cardOf("w-he").children.find((node) => node.className === "effect").attributes.lang, undefined, "a card that is rewritten drops it");
});

// P5
test("what a press came to stands in the same view, focused and announced, until the owner closes it", async () => {
  const page = loadPage();
  await page.open(shownCard());
  page.readAll();
  page.wait();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const fetch = page.context.fetch;
  page.context.fetch = async (path, init) => {
    const reply = await fetch(path, init);
    if (init?.method) await held;
    return reply;
  };
  page.server.answer = () => done(shownCard({ status: "executed", result: "Done: 1 collection." }));
  page.server.writes = [shownCard({ status: "executed", result: "Done: 1 collection." })];
  const first = page.approve();
  await page.press(first);
  assert.strictEqual(page.document.activeElement.textContent, "Approving. The change runs once.");
  assert.deepStrictEqual(foot(page), []);
  page.wait();
  await page.press(first);
  assert.strictEqual(page.posts.length, 1, "the old button sends nothing more");
  release();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(page.posts.length, 1, "the old button sends nothing more");
  assert.deepStrictEqual([page.document.activeElement.textContent, page.document.activeElement.attributes.role], ["Done. The change ran once.", "status"]);
  assert.strictEqual(page.el("review-body").children[0], page.document.activeElement);
  assert.ok(page.shown().indexOf("Done: 1 collection.") < page.shown().indexOf("Exact command"));
  assert.deepStrictEqual(foot(page), ["Close"]);
  await page.read([]);
  assert.strictEqual(page.el("review").open, true);
  assert.match(page.shown(), /Done\. The change ran once\./);
});

test("while the runner cannot be reached Approve is off, and after an unknown outcome until a later read shows the card", async () => {
  const page = loadPage();
  await page.open(shownCard());
  page.readAll();
  page.server.down = true;
  await page.read();
  assert.deepStrictEqual(label(page), ["The runner is not reachable: Approve waits for it", "true", undefined]);
  page.wait();
  await page.press(page.approve());
  assert.deepStrictEqual(page.posts, []);
  page.server.down = false;
  await page.read();
  assert.strictEqual(page.approve().textContent, "Approve");
  page.wait();
  let release;
  page.server.held = new Promise((resolve) => (release = resolve));
  page.server.answer = () => ({ status: 500, body: { detail: "the runner could not decide that write" } });
  await page.press(page.approve());
  assert.match(page.shown(), /Outcome unknown/);
  page.wait();
  await page.press(page.button("Close"));
  page.opener("w-1").listeners.click[0]({});
  page.readAll();
  assert.deepStrictEqual(label(page).slice(0, 2), ["Approve waits until this card is read again", "true"]);
  assert.match(page.shown(), /Outcome unknown/);
  page.wait();
  await page.press(page.approve());
  assert.strictEqual(page.posts.length, 1, "no second request before the card is read");
  page.server.held = null;
  release();
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(page.approve().textContent, "Approve");
});

test("a card closed while its Approve is on the way cannot be approved again until the answer is in", async () => {
  const page = loadPage();
  await page.open(shownCard());
  page.readAll();
  page.wait();
  let release;
  const fetch = page.context.fetch;
  const held = new Promise((resolve) => (release = resolve));
  page.context.fetch = async (path, init) => {
    const reply = await fetch(path, init);
    if (init?.method) await held;
    return reply;
  };
  page.server.answer = () => done(shownCard({ status: "executed" }));
  await page.press(page.approve());
  await page.press(page.el("review-close"));
  page.opener("w-1").listeners.click[0]({});
  page.readAll();
  assert.deepStrictEqual(label(page).slice(0, 2), ["This card is being decided", "true"]);
  page.wait();
  await page.press(page.approve());
  assert.strictEqual(page.posts.length, 1);
  release();
});

for (const [name, next, words] of [
  ["withdrawn", [], /This card was withdrawn\./],
  ["changed", [shownCard({ digest: "d2" })], /This card changed since you opened it\./],
  ["decided elsewhere", [shownCard({ status: "executed" })], /This card was decided or changed elsewhere\. It now reads: Done\. The change ran once\./],
]) {
  test("a card " + name + " while under review says so and loses its Approve at the next read", async () => {
    const page = loadPage();
    await page.open(shownCard());
    page.readAll();
    page.approve().focus();
    const old = page.approve();
    await page.read(next);
    assert.match(textOf(page.el("review-foot")), words);
    assert.deepStrictEqual(foot(page), ["Close"]);
    assert.match(page.document.activeElement.textContent, words, "the keyboard does not fall out of the view");
    page.wait();
    await page.press(old);
    assert.deepStrictEqual(page.posts, []);
  });
}

// P6
const PASSWORD = 'User "u" created successfully with password: `Zq7-generated-Pw`.';

async function createdUser() {
  const page = loadPage();
  const copied = [];
  page.context.navigator = { clipboard: { writeText: async (text) => void copied.push(text) } };
  const user = shownCard({ tool: "atlas-create-db-user" });
  await page.tap(user, "approve", done({ ...user, status: "executed", result: "The user was created.", once: PASSWORD }), { ...user, status: "executed" });
  return { page, copied, user };
}

test("a new user's password stands in the view with a copy button and the words that it is not shown again", async () => {
  const { page, copied } = await createdUser();
  assert.ok(page.shown().includes(PASSWORD));
  assert.match(page.shown(), /It is not shown again after you close this view or reload the page\./);
  const copy = deep(page.el("review-body")).find((child) => child.textContent === "Copy the answer");
  await copy.listeners.click[0]({});
  assert.deepStrictEqual(copied, [PASSWORD]);
  assert.match(textOf(page.el("review-body")), /Copied\./);
});

test("closing the view over a password asks once: Escape while asking keeps it, and only Close for good forgets it", async () => {
  const { page } = await createdUser();
  page.wait();
  assert.strictEqual(page.key("keydown", "Escape"), true, "the browser's own close is held back");
  assert.strictEqual(page.document.activeElement.textContent, "The password will not be shown again. Close?");
  assert.deepStrictEqual(foot(page), ["Close for good", "Keep it open"]);
  page.key("keydown", "Escape");
  assert.deepStrictEqual([page.el("review").open, foot(page)], [true, ["Close"]]);
  page.el("review-close").listeners.click[0]({});
  for (const fn of page.el("review").listeners.cancel) fn({ preventDefault() {} });
  assert.strictEqual(page.el("review").open, true);
  page.el("review").close();
  for (const fn of page.el("review").listeners.close) fn({});
  assert.strictEqual(page.el("review").open, true, "a close the page did not ask for brings it back");
  page.el("review-close").listeners.click[0]({});
  if (foot(page).length === 1) page.el("review-close").listeners.click[0]({});
  await page.press(page.button("Close for good"));
  assert.strictEqual(page.el("review").open, true, "not by a press in the first moment");
  page.wait();
  await page.press(page.button("Close for good"));
  assert.strictEqual(page.el("review").open, false);
  page.opener("w-1").listeners.click[0]({});
  assert.ok(!page.shown().includes(PASSWORD));
});

test("a password closed without a decision to forget it waits on the card, also when newer rows would push it out", async () => {
  const { page, user } = await createdUser();
  const newer = Array.from({ length: 8 }, (_, n) => shownCard({ id: "n" + n, status: "refused" }));
  await page.read([...newer, { ...user, status: "executed" }]);
  assert.match(textOf(page.cardOf("w-1")), /A password waits in this card/);
  assert.ok(!textOf(page.cardOf("w-1")).includes(PASSWORD), "the password itself is shown in the view only");
});

// The second confirmation of a near-total write.
const NEAR = shownCard({ tool: "delete-many", summary: "deletes ~9,999 documents", confirm: { matched: 9999, total: 10000, verb: "deletes" }, highlights: [{ label: "Matches", text: "matches 9999 of 10000 documents" }] });

test("a near-total delete: the first Approve sends nothing, Cancel takes its place, and the confirming press sends the number", async () => {
  const page = loadPage();
  await page.open(NEAR);
  page.readAll();
  page.wait();
  await page.press(page.approve());
  assert.deepStrictEqual(page.posts, []);
  assert.strictEqual(page.document.activeElement.textContent, "This deletes 9,999 of 10,000 documents (99.99%). Approve 9,999?");
  assert.deepStrictEqual(foot(page), ["Approve 9,999", "Cancel"], "Cancel stands where Approve was");
  await page.press(page.approve());
  assert.deepStrictEqual(page.posts, [], "not by a second tap in the first moment");
  page.wait();
  await page.press(page.button("Cancel"));
  assert.strictEqual(page.approve().textContent, "Approve", "what was read stays read");
  page.wait();
  await page.press(page.approve());
  page.wait();
  page.server.answer = () => done({ ...NEAR, status: "executed" });
  await page.press(page.approve());
  assert.deepStrictEqual(page.posts, [["/ui/writes/approve", { id: "w-1", digest: "d1", confirmMatched: 9999 }]]);
});

// P8
test("the view opens with the keyboard on its title; Escape closes without deciding and returns it to the card, the next one, or the message box", async () => {
  const page = loadPage();
  const second = shownCard({ id: "w-2", digest: "d2" });
  await page.open(shownCard(), [second]);
  assert.strictEqual(page.document.activeElement, page.el("review-title"));
  assert.match(PAGE_HTML, /<h2 id="review-title" tabindex="-1" autofocus>/);
  assert.doesNotMatch(between("<dialog", "</dialog>"), /<form|type="submit"/);
  assert.strictEqual(page.key("keydown", "Enter"), false);
  assert.strictEqual(page.key("keydown", "Escape"), true);
  assert.deepStrictEqual([page.el("review").open, page.posts], [false, []]);
  assert.strictEqual(page.document.activeElement, page.opener("w-1"));
  page.opener("w-1").listeners.click[0]({});
  await page.read([second]);
  page.key("keydown", "Escape");
  assert.strictEqual(page.document.activeElement, page.opener("w-2"));
  page.opener("w-2").listeners.click[0]({});
  await page.read([]);
  page.key("keydown", "Escape");
  assert.strictEqual(page.document.activeElement, page.el("text"));
});

test("Tab goes round inside the view: past the last button to Close, and back from Close or the title to the last", async () => {
  const page = loadPage();
  await page.open(shownCard());
  const last = page.buttons().at(-1);
  last.focus();
  assert.strictEqual(page.key("keydown", "Tab"), true);
  assert.strictEqual(page.document.activeElement, page.el("review-close"));
  for (const from of [page.el("review-close"), page.el("review-title")]) {
    from.focus();
    assert.strictEqual(page.key("keydown", "Tab", { shiftKey: true }), true);
    assert.strictEqual(page.document.activeElement, last);
  }
  page.view().blocks[0].node.focus();
  assert.strictEqual(page.key("keydown", "Tab"), false, "between them the browser moves the keyboard");
});

test("Download once keeps the keyboard: it is marked off, not disabled, and a second press takes nothing", async () => {
  const page = loadPage();
  page.context.fetch = async (path, init = {}) => (init.method ? (page.posts.push(path), { ok: false, json: async () => ({ detail: "gone" }) }) : { ok: true, status: 200, json: async () => ({ exports: [{ id: "e-1", title: "orders", count: 2, namespace: "s.orders", bytes: 9 }] }) });
  await page.run("pollExports")();
  const take = deep(page.el("exports-list")).find((child) => child.textContent === "Download once");
  await page.press(take);
  await page.press(take);
  assert.deepStrictEqual([page.posts, take.disabled, take.attributes["aria-disabled"]], [["/ui/exports/take"], undefined, "true"]);
});

// P7
test("outside the view the header never shrinks, and a short window shows exports as a counted line", async () => {
  assert.match(styleOf("header"), /flex: none/);
  assert.doesNotMatch(styleOf("header"), /overflow/);
  for (const [height, hidden, word] of [[667, true, "Show"], [800, false, "Hide"]]) {
    const page = loadPage({ height });
    page.context.fetch = async () => ({ ok: true, status: 200, json: async () => ({ exports: [{ id: "e-1", title: "orders", count: 2, namespace: "s.orders", bytes: 9 }] }) });
    await page.run("pollExports")();
    assert.deepStrictEqual([page.el("exports-title").textContent, page.el("exports-list").hidden, page.el("exports-toggle").textContent], ["1 export ready to download", hidden, word]);
    page.el("exports-toggle").listeners.click[0]({});
    await page.run("pollExports")();
    assert.strictEqual(page.el("exports-list").hidden, !hidden, "the owner's choice holds across reads");
  }
});

// P9
test("a Stop that goes through takes down the words of an earlier one that did not", async () => {
  const page = loadPage();
  const run = { startedAt: "2026-12-03T10:00:00.000Z", step: null };
  page.progress([run]);
  await page.stop({ ok: false, json: {} });
  assert.match(page.el("hint").textContent, /Stop did not go through/);
  await page.stop({ ok: true, json: { ok: true, runs: 1, failed: 0 } });
  assert.doesNotMatch(page.el("hint").textContent, /Stop did not go through/);
});

test("without scripts the page says that nothing can be approved, and holds no form that could", () => {
  assert.match(PAGE_HTML, /<noscript><p class="noscript">Approvals need JavaScript on this page; nothing can be approved without it\.<\/p><\/noscript>/);
  assert.doesNotMatch(PAGE_HTML, /method="post"|formaction/i);
  assert.doesNotMatch(between("<body", "<script>"), /Approve</);
});

test("the message box's placeholder text reaches 4.5:1 against the box, in both themes", () => {
  const rule = /textarea::placeholder \{([^}]*)\}/.exec(PAGE_HTML)?.[1] ?? "";
  assert.match(rule, /color: var\(--slate\);/);
  assert.match(rule, /opacity: 1;/, "a browser's own placeholder opacity would thin the colour");
  assert.match(between("textarea {", "button {"), /background: var\(--paper\)/);
  const dark = PAGE_HTML.indexOf("@media (prefers-color-scheme: dark)");
  for (const css of [PAGE_HTML.slice(PAGE_HTML.indexOf(":root {"), dark), PAGE_HTML.slice(dark, PAGE_HTML.indexOf("* { box-sizing"))]) {
    const vars = varsOf(css);
    const ratio = contrast(vars["--slate"], vars["--paper"]);
    assert.ok(ratio >= 4.5, ratio.toFixed(2));
  }
});

const styleOf = (selector) => [...PAGE_HTML.slice(PAGE_HTML.indexOf("<style>"), PAGE_HTML.indexOf("</style>")).matchAll(/^\s*([^{}\n]+?) \{([^{}]*)\}/gm)].filter((m) => m[1] === selector).map((m) => m[2]).join(" ");

test("the list says when there is more below", () => {
  assert.match(PAGE_HTML, /@media \(min-width: 60rem\) and \(min-height: 40\.01rem\) \{\s*main \{ flex-basis: 40%; \}/);
  const page = loadPage();
  Object.assign(page.el("writes"), { scrollHeight: 500, clientHeight: 200, scrollTop: 0 });
  page.cue();
  assert.strictEqual(page.el("more").hidden, false);
  page.el("writes").scrollTop = 300;
  page.cue();
  assert.strictEqual(page.el("more").hidden, true);
});

test("Stop is offered only while a run is on, shows that it is stopping, and says when the stopped run has ended", async () => {
  const page = loadPage();
  const run = { startedAt: "2026-12-03T10:00:00.000Z", step: null };
  page.progress([]);
  assert.strictEqual(page.el("stop").hidden, true);
  page.progress([run]);
  const shown = () => [page.el("stop").attributes["aria-disabled"], page.el("stop").textContent];
  assert.deepStrictEqual([page.el("stop").hidden, ...shown()], [false, "false", "Stop"]);
  const posted = await page.stop({ ok: true, json: { ok: true, runs: 1, failed: 0 } });
  assert.deepStrictEqual(posted, ["/ui/stop", "POST"]);
  page.progress([{ ...run, stopping: true }]);
  assert.deepStrictEqual(shown(), ["true", "Stopping"]);
  assert.deepStrictEqual(await page.stop({ ok: true, json: { ok: true, runs: 1, failed: 0 } }), [], "a second tap while stopping sends nothing");
  assert.match(page.el("progress").textContent, /^Stopping the run\. MongoDBot is working/);
  page.progress([]);
  assert.deepStrictEqual([page.el("stop").hidden, page.el("progress").hidden], [true, false]);
  assert.strictEqual(page.el("progress").textContent, "The run you stopped has ended. Changes it proposed cannot be approved.");
  assert.strictEqual(page.el("progress-last").textContent, "Stopped: its changes cannot be approved.");
  page.progress([run]);
  assert.doesNotMatch(page.el("progress").textContent, /stopped/);
});

test("a scheduled check is shown as one: Stop is not offered for it, and the owner's Stop leaves it running", async () => {
  const page = loadPage();
  const startedAt = "2026-12-03T10:00:00.000Z";
  const check = { startedAt, step: null, scheduled: true };
  page.progress([check]);
  assert.strictEqual(page.el("stop").hidden, true);
  assert.match(page.el("progress").textContent, /^A scheduled check is running, since .*\. No step has been reported yet\.$/);
  page.progress([{ startedAt, step: null }, check]);
  assert.strictEqual(page.el("stop").hidden, false);
  assert.match(page.el("progress").textContent, /^A scheduled check is running, since .*\. Stop leaves it running\. .*\nMongoDBot is working, since /);
  await page.stop({ ok: true, json: { ok: true, runs: 1, failed: 0 } });
  page.progress([check]);
  assert.strictEqual(page.el("stop").hidden, true);
  assert.match(page.el("progress").textContent, /^A scheduled check is running, since .*\nThe run you stopped has ended\. Changes it proposed cannot be approved\.$/);
});

test("a Stop the runner could not carry out says that the run is still working", async () => {
  for (const answer of [{ ok: true, json: { ok: true, runs: 1, failed: 1 } }, { ok: false, json: {} }]) {
    const page = loadPage();
    page.progress([{ startedAt: "2026-12-03T10:00:00.000Z", step: null }]);
    await page.stop(answer);
    assert.match(page.el("hint").textContent, /Stop did not go through/);
    assert.deepStrictEqual([page.el("stop").attributes["aria-disabled"], page.el("stop").textContent], ["false", "Stop"]);
  }
});


test("a runner notice is tagged as the runner's and looks different from the agent's text", () => {
  const page = loadPage();
  const notice = row(page.message({ seq: 1, from: "bot", text: "Runner notice: one", at: AT, label: "runner", labelSettled: true }));
  assert.strictEqual(notice.className, "bot runner");
  assert.match(notice.meta, /^from the runner, not MongoDBot\n, \d/);
  assert.match(styleOf("li.bot.runner .bubble"), /background: transparent; border: 1px solid var\(--stale\)/);
});

test("a removal card shows the owner's message with its send time and whether it names the target", async () => {
  const request = { messages: [{ label: "Your message, sent 2026-12-02 11:59 Asia/Jerusalem", text: 'delete the user "old"' }], names: 'Your message contains the text "old". Approve removes the database user "old" of database admin.' };
  const page = loadPage();
  await page.open(shownCard({ request }));
  const text = textOf(page.el("review-body"));
  assert.ok(text.indexOf("sent 2026-12-02 11:59 Asia/Jerusalem") < text.indexOf('delete the user "old"'), text);
  assert.ok(text.indexOf('delete the user "old"') < text.indexOf("Approve removes") && text.indexOf("Approve removes") < text.indexOf("Exact command"), text);
});

test("the composer gives way last: the lists and the conversation shrink first, then the message box, so the page never outgrows its window", () => {
  assert.match(styleOf("footer"), /flex: 0 1 auto; min-height: 0; display: flex; flex-direction: column/, "the footer may shrink to what its buttons need");
  assert.match(styleOf("footer .frame"), /flex: 0 1 auto; min-height: 0; display: flex; flex-direction: column/);
  assert.match(styleOf(".hint"), /flex: none/, "the line above the box keeps its height");
  assert.match(styleOf("form"), /flex: 0 1 auto; min-height: 2\.75rem; max-height: 10rem/, "the form keeps its buttons whole and caps the box");
  assert.match(styleOf("textarea"), /max-height: 100%/, "the box takes what the form is left, and scrolls inside it");
  assert.doesNotMatch(styleOf("textarea"), /max-height: 10rem|max-height: 5rem/);
  assert.match(PAGE_HTML, /@media \(max-height: 40rem\) \{[\s\S]*?\n  form \{ max-height: 5rem; \}/, "a short window caps the box lower");
  // The footer's own factor is 1; theirs are 1000 times what they were, with the shares between them kept (the exports 1000 times the list).
  assert.match(styleOf(".writes"), /flex: 0 1000 auto/);
  assert.match(styleOf("#exports"), /flex-shrink: 1000000/);
  assert.match(PAGE_HTML, /\}\nmain \{ flex-shrink: 1000; \}\n/, "after every rule that sets the conversation's flex");
});

test("the composer: the line about the message box stands above the form, so a longer one never moves Stop or Send, and its words fit beside Stop", () => {
  assert.match(PAGE_HTML, /<div class="hint" id="hint">[^<]*<\/div>\s*<form id="form">/);
  assert.match(styleOf(".hint"), /margin-bottom: 0\.35rem/);
  assert.doesNotMatch(styleOf(".hint"), /margin-top/, "nothing is added under the form, where a growing line would push the buttons up");
  assert.match(PAGE_HTML, /placeholder="Message"/, "short enough for a 320 px screen with Stop, saying Stopping, and Send beside it");
});

test("a card's title may break between its words, not inside its id, where the browser can balance the lines", () => {
  assert.match(styleOf(".review-head h2"), /text-wrap: balance/);
});

test("larger text: the buttons keep their place on the screen, because the body takes what is left and Reject takes only what its word needs", () => {
  assert.doesNotMatch(PAGE_HTML, /50d?vh/, "no floor under the body that pushes the buttons off the screen");
  assert.match(styleOf(".review-body"), /min-height: 0/);
  assert.match(styleOf(".review-foot .actions"), /grid-template-columns: 8\.5rem 1fr/);
  assert.match(styleOf(".review-foot .actions.split"), /grid-template-columns: 5\.5rem 1fr/);
});

test("the foot's two columns are the narrow pair only where Approve's room stands beside Reject or Close, in a card in review and in one still being checked, so both are as tall", async () => {
  const split = (page) => deep(page.el("review-foot")).filter((node) => node.className === "actions split").length;
  const review = loadPage();
  await review.open(shownCard({}));
  assert.strictEqual(split(review), 1, "a card in review");
  const checking = loadPage();
  await checking.open(shownCard({ status: "reviewing", digest: null }));
  assert.strictEqual(split(checking), 1, "a card still being checked");
  const other = loadPage();
  await other.open(failedCard());
  assert.strictEqual(split(other), 0, "Retry the review has no room beside it to keep");
  const confirm = loadPage();
  await confirm.open(NEAR);
  confirm.readAll();
  confirm.wait();
  await confirm.press(confirm.approve());
  assert.strictEqual(split(confirm), 0, "the second confirmation keeps the wide first column its number needs");
});

test("before the first message the owner sees what survives restart and where copies may remain", () => {
  assert.doesNotMatch(PAGE_HTML, /History clears when/);
  assert.match(PAGE_HTML, /500 messages.*restart/);
  assert.match(PAGE_HTML, /provider.*copies/i);
  assert.match(PAGE_HTML, /never paste secrets/i);
});

test("a new owner gets first questions that fill the message box, and nothing is sent until they send it", () => {
  const page = loadPage();
  const asks = page.el("asks").children;
  assert.deepEqual(asks.map((ask) => ask.textContent), ["How is my cluster doing right now?", "Which slow query should I fix first, and why?", "What do you check, and what can you not read?"]);
  asks[1].listeners.click[0]({});
  assert.equal(page.el("text").value, "Which slow query should I fix first, and why?");
  assert.equal(page.document.activeElement, page.el("text"));
  assert.equal(page.el("send").disabled, false);
  asks[0].listeners.click[0]({});
  assert.equal(page.el("text").value, "How is my cluster doing right now?");
  page.el("text").value = "my own words";
  asks[2].listeners.click[0]({});
  assert.equal(page.el("text").value, "my own words", "a question never replaces what the owner typed");
  assert.deepEqual(page.posts, []);
});

test("the chat page discloses the active exception to quiet hours", () => {
  const page = loadPage();
  const config = { quietHours: { start: "22:00", end: "07:00" } };
  assert.doesNotMatch(page.activity(tick({}), config).quiet, /except/);
  assert.match(page.activity(tick({}), { ...config, interruptCriticalCapacity: true }).quiet, /except sustained critical disk or connection usage/);
});
