// The chat page the Telegram stand-in serves. Inline CSS and JS only: the CSP allows nothing else,
// and every text reaches the DOM through textContent.
export const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MongoDBot chat</title>
<style>
/* --line only decorates; --edge outlines a control, so it keeps 3:1 against what it sits on. */
:root {
  --paper: #eef2f6; --surface: #ffffff; --ink: #17204a; --slate: #525b7d; --line: #d3dae6; --edge: #7a84a3;
  --bot: #12674f; --bot-wash: #ffffff; --owner-wash: #dde3f2; --finding: #8a5300; --finding-wash: #fbeed8;
  --stale: #8a5300; --error: #a3262a; --error-wash: #fbe6e6;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root {
    --paper: #111815; --surface: #19221f; --ink: #e4ede9; --slate: #9aaba4; --line: #2c3a35; --edge: #63766f;
    --bot: #5fcfa5; --bot-wash: #17302a; --owner-wash: #1f2a36; --finding: #f2b45c; --finding-wash: #33270f;
    --stale: #f2b45c; --error: #ff9a9a; --error-wash: #3a1b1c;
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body {
  background: var(--paper); color: var(--ink);
  font: 16px/1.5 ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  display: flex; flex-direction: column;
}
.frame { width: 100%; max-width: 44rem; margin: 0 auto; padding: 0 1rem; }
header { flex: none; border-bottom: 1px solid var(--line); background: var(--surface); }
header .frame { padding-top: 0.9rem; padding-bottom: 0.8rem; }
.brand { display: flex; align-items: center; gap: 0.6rem; }
.mark { flex: none; width: 1.6875rem; height: 1.6875rem; }
h1 { font-size: 1.3rem; line-height: 1.25; margin: 0; font-weight: 750; letter-spacing: -0.025em; }
.pulse { display: flex; align-items: baseline; gap: 0.55rem; margin-top: 0.3rem; color: var(--slate); font-size: 0.9rem; }
.dot { flex: none; width: 0.6rem; height: 0.6rem; border-radius: 50%; background: var(--slate); transform: translateY(0.05rem); }
.dot.fresh { background: var(--bot); }
.dot.stale { background: var(--stale); }
.dot.beat { animation: beat 900ms ease-out 1; }
@keyframes beat { 0% { box-shadow: 0 0 0 0 var(--bot); } 100% { box-shadow: 0 0 0 0.7rem transparent; } }
@media (prefers-reduced-motion: reduce) { .dot.beat { animation: none; } }
.quiet { margin: 0.15rem 0 0 1.15rem; color: var(--slate); font-size: 0.8rem; }
.warn { margin: 0.4rem 0 0; padding: 0.35rem 0.6rem; border-radius: 0.4rem; background: var(--finding-wash); color: var(--finding); font-size: 0.85rem; }
.banner { display: none; background: var(--error-wash); color: var(--error); font-size: 0.9rem; }
.banner.on { display: block; }
.banner .frame { padding-top: 0.45rem; padding-bottom: 0.45rem; }
/* The header and the message box never shrink; the lists and the conversation share what is left, and the conversation keeps room for a message and its time. */
main { flex: 1 1 30%; min-height: 7rem; overflow-y: auto; }
ol { list-style: none; margin: 0; padding: 1.25rem 0 1rem; display: flex; flex-direction: column; gap: 0.85rem; }
li { max-width: 85%; }
li.bot { align-self: flex-start; }
li.owner { align-self: flex-end; text-align: right; }
.bubble {
  display: inline-block; text-align: start; padding: 0.6rem 0.85rem; border-radius: 0.9rem;
  white-space: pre-wrap; overflow-wrap: anywhere; unicode-bidi: plaintext;
}
li.bot .bubble { background: var(--bot-wash); border-left: 3px solid var(--bot); border-top-left-radius: 0.25rem; }
li.bot.finding .bubble { background: var(--finding-wash); border-left-color: var(--finding); }
/* The runner speaks for itself here: framed, not filled, so it is never read as MongoDBot's words. */
li.bot.runner .bubble { background: transparent; border: 1px solid var(--stale); border-left-width: 3px; }
li.runner .tag { color: var(--stale); }
li.owner .bubble { background: var(--owner-wash); border-top-right-radius: 0.25rem; }
li.owner.test .bubble { background: transparent; border: 1px dashed var(--slate); }
.meta { font-size: 0.78rem; color: var(--slate); margin-top: 0.2rem; }
.tag { font-weight: 600; color: var(--bot); }
li.finding .tag { color: var(--finding); }
li.test .tag { color: var(--ink); }
.started { font-size: 0.78rem; color: var(--slate); border-top: 1px dashed var(--line); padding-top: 0.4rem; margin-bottom: 0.4rem; }
.progress { margin: 0 0 1rem; color: var(--slate); font-size: 0.85rem; white-space: pre-line; overflow-wrap: anywhere; }
.progress-last { display: none; }
.empty { color: var(--slate); padding: 2.5rem 0; text-align: center; }
.asks { display: flex; flex-wrap: wrap; justify-content: center; gap: 0.6rem; margin: 1.25rem 0; }
/* The footer is the last to give way: the conversation and the lists shrink first (their factors are 1000 times the footer's 1), then the message box shrinks and scrolls, so Send and Stop stay whole and the page never outgrows its window. */
footer { flex: 0 1 auto; min-height: 0; display: flex; flex-direction: column; border-top: 1px solid var(--line); background: var(--surface); }
footer .frame { flex: 0 1 auto; min-height: 0; display: flex; flex-direction: column; padding-top: 0.7rem; padding-bottom: 0.8rem; }
form { flex: 0 1 auto; min-height: 2.75rem; max-height: 10rem; display: flex; gap: 0.6rem; align-items: flex-end; }
textarea {
  flex: 1; resize: none; min-height: 2.75rem; max-height: 100%; overflow-y: auto; padding: 0.6rem 0.75rem;
  font: inherit; color: var(--ink); background: var(--paper); border: 1px solid var(--edge); border-radius: 0.6rem;
  unicode-bidi: plaintext;
}
button {
  font: inherit; font-weight: 600; padding: 0.6rem 1.1rem; border: 0; border-radius: 0.6rem;
  background: var(--bot); color: var(--surface); cursor: pointer; min-height: 2.75rem;
}
button:disabled, button[aria-disabled="true"] { opacity: 0.45; cursor: not-allowed; }
textarea::placeholder { color: var(--slate); opacity: 1; }
textarea:focus-visible, button:focus-visible { outline: 3px solid var(--bot); outline-offset: 2px; }
/* The line stands above the form, so a longer one grows upward into the conversation and the buttons under the finger keep their place. */
.hint { flex: none; min-height: 1.2rem; margin-bottom: 0.35rem; font-size: 0.8rem; color: var(--slate); }
.hint.error { color: var(--error); }
.writes { flex: 0 1000 auto; min-height: 6.5rem; overflow-y: auto; scroll-padding-top: 2.75rem; border-bottom: 1px solid var(--line); background: var(--surface); }
.writes:focus-visible { outline: 3px solid var(--bot); outline-offset: -3px; }
.writes .frame { padding-bottom: 0.5rem; }
.writes-head { position: sticky; top: 0; z-index: 2; display: flex; justify-content: space-between; align-items: center; gap: 0.6rem; background: var(--surface); padding: 0.5rem 0 0.4rem; }
#exports { flex-shrink: 1000000; min-height: 3.75rem; max-height: 35%; }
#exports .writes-head button { padding: 0.35rem 0.9rem; }
.writes h2 { font-size: 0.95rem; margin: 0; font-weight: 750; letter-spacing: -0.01em; }
.more { color: var(--slate); font-size: 0.78rem; white-space: nowrap; }
.card { border: 1px solid var(--line); border-left: 4px solid var(--finding); border-radius: 0.6rem; padding: 0.5rem 0.75rem; margin-bottom: 0.5rem; background: var(--paper); }
.card.done { border-left-color: var(--bot); }
.card.bad { border-left-color: var(--error); }
/* Greyed by colour, not opacity, so every word keeps its contrast. */
.card.unverified { border-left-color: var(--slate); border-style: dashed; border-left-style: solid; }
.card.unverified h3, .card.unverified p { color: var(--slate); }
.card.unverified .state { color: var(--ink); }
.card h3 { font-size: 0.95rem; margin: 0; font-weight: 650; overflow-wrap: anywhere; }
.card p { margin: 0.25rem 0 0; font-size: 0.88rem; overflow-wrap: anywhere; }
.card .state { font-weight: 600; }
.card .where { color: var(--slate); font-size: 0.8rem; }
.card .unknown { color: var(--error); font-weight: 600; }
.card button { margin-top: 0.45rem; }
.actions { display: flex; gap: 0.6rem; }
button.secondary { background: transparent; color: var(--ink); border: 1px solid var(--slate); }
.card .note { min-height: 1.1rem; color: var(--slate); }
/* The review view: one card, over the page. Only its body scrolls, and no block inside it. */
dialog#review { width: min(44rem, 100%); max-width: 100%; height: min(56rem, 100%); max-height: 100%; margin: auto; padding: 0; border: 1px solid var(--edge); border-radius: 0.8rem; background: var(--surface); color: var(--ink); overflow: hidden; }
dialog#review[open] { display: flex; flex-direction: column; }
dialog#review::backdrop { background: rgb(0 0 0 / 0.6); }
.review-head { flex: none; display: flex; gap: 0.6rem; align-items: center; padding: 0.5rem 0.85rem; border-bottom: 1px solid var(--line); }
.review-head h2 { flex: 1; margin: 0; font-size: 1rem; line-height: 1.3; overflow-wrap: anywhere; text-wrap: balance; }
.review-head button { padding: 0.35rem 0.9rem; }
/* The body takes what the head, the note and the buttons leave. It has no minimum of its own: with larger text the buttons must stay on the screen, and the body scrolls. */
.review-body { flex: 1 1 0; min-height: 0; overflow-y: auto; padding: 0.6rem 0.85rem; }
.hint-edge { flex: none; display: grid; padding: 0.4rem 0.85rem 0; border-top: 1px solid var(--line); box-shadow: 0 -8px 8px -6px rgb(0 0 0 / 0.28); }
/* The note has a room of its own above the buttons, kept whether or not it shows: it covers nothing, and nothing moves when it comes or goes.
   The room is as tall as the longest words it can hold, which hidden copies of those words give it. */
.review-hint { grid-area: 1 / 1; align-self: end; margin: 0; padding: 0.25rem 0.6rem; border-left: 3px solid var(--bot); color: var(--ink); font-size: 0.85rem; font-weight: 650; line-height: 1.35; pointer-events: none; }
.review-hint:empty { padding: 0; border: 0; }
.room { visibility: hidden; pointer-events: none; }
.review-foot { flex: none; padding: 0.3rem 0.85rem 0.6rem; }
.review-foot p { margin: 0 0 0.5rem; font-size: 0.9rem; font-weight: 600; }
.review-foot .actions { display: grid; grid-template-columns: 8.5rem 1fr; }
/* Reject needs little: with Approve's room beside it (a card in review or still being checked) its column is narrow, so Approve's words wrap less and the foot is shorter at any text size, and as tall in both states. */
.review-foot .actions.split { grid-template-columns: 5.5rem 1fr; }
.review-foot .actions > :only-child { grid-column: 2; }
.review-foot button, .review-foot .room { padding: 0.45rem 0.6rem; line-height: 1.3; font-size: 0.92rem; }
/* Approve's words change length as it becomes ready; hidden copies of the longest keep the buttons' row as tall as it was, so Reject does not move. */
.review-foot .actions > .approve, .review-foot .actions > .room { grid-column: 2; grid-row: 1; }
.review-foot .actions > .holds { grid-column: 2; grid-row: 1; align-self: end; }
.review-foot .room { min-height: 2.75rem; border: 2px solid transparent; font-weight: 600; }
/* Its words say what to do, so they keep their contrast while it waits. */
.review-foot button[aria-disabled="true"] { opacity: 1; background: var(--paper); color: var(--ink); border: 2px dashed var(--slate); }
.block { border: 1px solid var(--line); border-radius: 0.5rem; padding: 0.5rem 0.65rem; margin-bottom: 0.6rem; background: var(--paper); }
.block p { margin: 0 0 0.35rem; font-size: 0.9rem; overflow-wrap: anywhere; }
.block p:last-child { margin-bottom: 0; }
.block pre { margin: 0.2rem 0 0.35rem; padding: 0.45rem 0.55rem; background: var(--surface); border: 1px solid var(--line); border-radius: 0.4rem; font-size: 0.8rem; white-space: pre-wrap; overflow-wrap: break-word; }
.block .label { color: var(--slate); font-size: 0.78rem; }
.block .state, .block .effect, .block .asked-title, .block .asked-names { font-weight: 650; }
.block .effect { font-size: 1rem; }
.block pre.asked { background: var(--owner-wash); font-family: inherit; font-size: 0.88rem; }
.block pre.once { border: 2px solid var(--finding); user-select: all; }
/* What a person or the agent wrote takes each line's direction from that line, Hebrew or English. */
.value { display: block; unicode-bidi: plaintext; }
.block pre.asked, .block .asked-names, .block .effect, .block .warning, .card .effect, .card .where, .card .unknown, .outcome { unicode-bidi: plaintext; }
.block .highlight { border: 1px solid var(--finding); border-radius: 0.4rem; padding: 0.3rem 0.5rem; background: var(--finding-wash); }
.block .warning { color: var(--error); font-weight: 650; border: 1px solid var(--error); border-radius: 0.4rem; padding: 0.3rem 0.5rem; }
.block:focus-visible, .review-head h2:focus-visible, .outcome:focus-visible, .review-foot p:focus-visible { outline: 3px solid var(--bot); outline-offset: -1px; }
.outcome { font-weight: 650; font-size: 1rem; margin: 0 0 0.6rem; padding: 0.55rem 0.65rem; border: 2px solid var(--bot); border-radius: 0.5rem; overflow-wrap: anywhere; }
.outcome.error { border-color: var(--error); color: var(--error); }
.noscript { margin: 0; padding: 0.6rem 1rem; background: var(--finding-wash); color: var(--finding); font-weight: 650; text-align: center; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
/* A narrow footer holds Stop beside Send without squeezing the message box. */
@media (max-width: 40rem) {
  form { gap: 0.4rem; }
  form button { padding-left: 0.7rem; padding-right: 0.7rem; }
}
/* On a wide window the conversation gets enough height to show its first message whole beside the list. */
@media (min-width: 60rem) and (min-height: 40.01rem) {
  main { flex-basis: 40%; }
}
@media (max-height: 40rem) {
  header .frame, footer .frame { padding-top: 0.35rem; padding-bottom: 0.35rem; }
  h1 { font-size: 1.05rem; }
  .mark { width: 1.3rem; height: 1.3rem; }
  .pulse { margin-top: 0.1rem; font-size: 0.8rem; }
  .quiet { margin-top: 0; font-size: 0.72rem; }
  .warn { margin-top: 0.25rem; padding: 0.2rem 0.5rem; font-size: 0.78rem; line-height: 1.35; }
  form { max-height: 5rem; }
  .hint:not(.error) { display: none; }
  main { flex: 1 1 5.5rem; min-height: 5.5rem; }
  ol { padding: 0.6rem 0 0.5rem; }
  .progress { margin-bottom: 0.4rem; font-size: 0.8rem; line-height: 1.35; }
  .writes { min-height: 4.5rem; }
  .writes-head { padding: 0.3rem 0 0.2rem; }
  #exports { min-height: 2.6rem; }
  dialog#review { height: 100%; border-radius: 0; }
  .review-head { padding-top: 0.25rem; padding-bottom: 0.25rem; }
  .review-foot { padding-top: 0.35rem; padding-bottom: 0.35rem; }
  .review-foot p { margin-bottom: 0.3rem; font-size: 0.84rem; }
}
@media (max-width: 40rem) {
  dialog#review { height: 100%; border-radius: 0; border-width: 0; }
}
/* A tall narrow window has the height to keep the conversation as it is in a taller one. */
@media (max-height: 40rem) and (orientation: portrait) {
  main { flex: 1 1 7rem; min-height: 7rem; }
}
main { flex-shrink: 1000; }
/* Where the conversation has no room for a message beside the run's progress, the progress shows one short line, the step the run is at (foldProgress sets the class). The whole text stays for a screen reader. */
main.folded .progress:not(.progress-last) { height: 1px; margin: 0 0 -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
main.folded .progress-last:not([hidden]) { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin: 0 0 0.4rem; color: var(--slate); font-size: 0.8rem; line-height: 1.35; }
</style>
</head>
<body>
<header><div class="frame">
  <div class="brand">
    <svg class="mark" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <circle cx="16" cy="16" r="16" fill="#232A5C"/>
      <circle cx="16" cy="16" r="11" fill="none" stroke="#EEF2F6" stroke-opacity="0.6" stroke-width="2.4" stroke-dasharray="1.1 1.78" stroke-dashoffset="0.55"/>
      <path d="M16 16L23.73 18.07" stroke="#EEF2F6" stroke-width="2.4" stroke-linecap="round"/>
      <circle cx="16" cy="16" r="2" fill="#EEF2F6"/>
      <circle cx="26.63" cy="18.85" r="2.7" fill="#E89B00"/>
    </svg>
    <h1>MongoDBot</h1>
  </div>
  <div class="pulse"><span class="dot" id="dot"></span><span id="activity">Waiting for the first check.</span></div>
  <p class="quiet" id="quiet" hidden></p>
  <p class="warn" id="write-warning" role="status" hidden></p>
</div></header>
<noscript><p class="noscript">Approvals need JavaScript on this page; nothing can be approved without it.</p></noscript>
<section class="writes" id="exports" aria-label="Exports ready to download" tabindex="0" hidden><div class="frame">
  <div class="writes-head"><h2 id="exports-title">Exports to download</h2><button id="exports-toggle" type="button" class="secondary" aria-controls="exports-list">Hide</button></div>
  <div id="exports-list"></div>
</div></section>
<section class="writes" id="writes" aria-label="Changes MongoDBot proposed" tabindex="0" hidden><div class="frame">
  <div class="writes-head"><h2 id="writes-title">Changes waiting for you</h2><span class="more" id="more" hidden>Scroll for more</span></div>
  <div id="writes-list"></div>
</div></section>
<div class="banner" id="banner" role="status"><div class="frame" id="banner-text">The runner is not reachable. Retrying.</div></div>
<main id="scroller"><div class="frame">
  <ol id="log" role="log" aria-live="polite" aria-label="Conversation"></ol>
  <p class="progress" id="progress" role="status" hidden></p>
  <p class="progress-last" id="progress-last" aria-hidden="true" hidden></p>
  <div class="empty" id="empty">
    <p>No messages yet. Ask MongoDBot about your cluster, or start with one of these.</p>
    <div class="asks" id="asks"></div>
    <p>This machine keeps up to 500 messages across runner restarts. Providers may retain separate copies. Never paste secrets.</p>
  </div>
</div></main>
<footer><div class="frame">
  <div class="hint" id="hint">Enter sends. Shift+Enter adds a line.</div>
  <form id="form">
    <label class="sr" for="text">Message to MongoDBot</label>
    <textarea id="text" dir="auto" rows="1" placeholder="Message" autocomplete="off"></textarea>
    <button id="stop" type="button" class="secondary" aria-label="Stop the run in progress" hidden>Stop</button>
    <button id="send" type="submit" disabled>Send</button>
  </form>
</div></footer>
<dialog id="review" aria-labelledby="review-title">
  <div class="review-head"><h2 id="review-title" tabindex="-1" autofocus></h2><button id="review-close" type="button" class="secondary" aria-label="Close without deciding">Close</button></div>
  <div class="review-body" id="review-body"></div>
  <div class="hint-edge" id="hint-edge"><p id="review-hint" class="review-hint" role="status"></p></div>
  <div class="review-foot" id="review-foot"></div>
</dialog>
<script>
"use strict";
const MAX = 4096;
const FRESH_MS = 11 * 60 * 1000;
const el = (id) => document.getElementById(id);
const rows = new Map();
let epoch = null;
let lastActivityAt = null;
let sending = false;

// The address in the runner's chat-url file carries this start's key after "#", which a browser never sends by itself.
// It is read at every request, so a newer address pasted into this tab works without a reload.
function call(path, init = {}) {
  const key = (/[#&]token=([A-Za-z0-9_-]+)/.exec(location.hash) || [])[1] || "";
  return fetch(path, { cache: "no-store", ...init, headers: { ...init.headers, "X-MongoDBot-Token": key } });
}
const NO_KEY = "This page has no valid key. Open the address in the chat-url file in the runner's directory (MONGODBOT_LOCAL_DIR, default ~/.mongodbot); a restart changes it.";

// Stamps use the clock MongoDBot writes into its messages (gateConfig's zone, UTC unless set; atlas-app zoneTime.js),
// so the two can be compared. Until the runner has said which, the browser's own.
let zone = null;
function zoneOf(config) {
  if (!config) return null;
  const offset = config.utcOffsetMinutes;
  if (typeof offset === "number") {
    const abs = Math.abs(offset);
    const min = abs % 60;
    const name = offset ? "UTC" + (offset < 0 ? "-" : "+") + Math.floor(abs / 60) + (min ? ":" + String(min).padStart(2, "0") : "") : "UTC";
    return { offset, label: config.timeZoneLabel || name };
  }
  const name = config.timeZone === "Asia/Jerusalem" ? config.timeZone : "UTC";
  return { name, label: config.timeZoneLabel || name };
}

function clock(ms) {
  const parts = { hour: "2-digit", minute: "2-digit" };
  if (!zone) return new Date(ms).toLocaleTimeString([], parts);
  const fixed = zone.offset !== undefined;
  const shown = new Date(fixed ? ms + zone.offset * 60000 : ms).toLocaleTimeString("en-GB", { ...parts, hourCycle: "h23", timeZone: fixed ? "UTC" : zone.name });
  return shown + " " + zone.label;
}

function settled(m) {
  return m.from === "owner" ? m.state !== "waiting" : m.labelSettled;
}

function render(m) {
  let li = rows.get(m.seq);
  if (!li) {
    li = document.createElement("li");
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.setAttribute("dir", "auto");
    const meta = document.createElement("div");
    meta.className = "meta";
    li.append(bubble, meta);
    rows.set(m.seq, li);
    el("log").append(li);
  }
  li.dataset.message = JSON.stringify(m);
  li.className = m.from + (m.label === "finding" || m.label === "runner" ? " " + m.label : "") + (m.test ? " test" : "");
  const said = li.querySelector(".bubble");
  said.textContent = m.text;
  speaks(said);
  const meta = li.querySelector(".meta");
  meta.textContent = "";
  if (m.from === "bot") {
    if (m.label) {
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = m.label === "runner" ? "from the runner, not MongoDBot" : m.label;
      meta.append(tag, document.createTextNode(", " + clock(m.at)));
    } else {
      meta.textContent = clock(m.at);
    }
  } else {
    const state = (m.state === "picked up" ? "picked up" : m.state === "not taken" ? "not taken: send it again" : "waiting for MongoDBot") + ", " + clock(m.at);
    if (m.test) {
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = "test message";
      meta.append(tag, document.createTextNode(", " + state));
    } else {
      meta.textContent = state;
    }
  }
}

// Set by a tap on Stop until the runs it stopped are gone, then the note says so until another run starts.
let stopAsked = false;
let stopSending = false;
let stoppedNote = "";
const STOPPED = "The run you stopped has ended. Changes it proposed cannot be approved.";

function showStop(runs) {
  const button = el("stop");
  const stopping = stopSending || runs.some((run) => run.stopping);
  // Marked, not disabled: a disabled button drops the keyboard. The same for one that leaves the page.
  if (runs.length === 0 && !button.hidden && document.activeElement === button) el("text").focus();
  button.hidden = runs.length === 0;
  markStopping(stopping);
}

function markStopping(stopping) {
  const button = el("stop");
  button.setAttribute("aria-disabled", String(stopping));
  button.textContent = stopping ? "Stopping" : "Stop";
}

async function stopRun() {
  if (el("stop").textContent === "Stopping") return;
  stopSending = true;
  stopAsked = true;
  markStopping(true);
  let done = false;
  try {
    const reply = await call("/ui/stop", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    done = reply.ok && (await reply.json()).failed === 0;
  } catch (err) {}
  stopSending = false;
  if (done) {
    if (el("hint").textContent.startsWith("Stop did not go through")) check();
    return;
  }
  stopAsked = false;
  el("hint").textContent = "Stop did not go through, so the run may still be working. Press Stop to try again.";
  el("hint").className = "hint error";
  markStopping(false);
}

// \`unread\` is a read that failed: nothing is then known about the runs, so none is said to have ended.
function showProgress(runs, unread) {
  // Stop is for the runs the owner started: a scheduled check is MongoDBot's own watch and goes on.
  const own = runs.filter((run) => !run.scheduled);
  showStop(own);
  if (own.length > 0) stoppedNote = "";
  else if (stopAsked && !unread) {
    stopAsked = false;
    stoppedNote = STOPPED;
  }
  const line = (run) => (run.stopping ? "Stopping the run. " : "") + (run.scheduled ? "A scheduled check is running" : "MongoDBot is working") + ", since " + clock(Date.parse(run.startedAt)) + ". " + (run.scheduled && own.length > 0 ? "Stop leaves it running. " : "") + (run.step ? "Last step, " + clock(Date.parse(run.step.at)) + ": " + run.step.text : "No step has been reported yet.");
  // The owner's own run, or what became of it, comes last: next to Stop, and in view in a short window.
  const last = own.length > 0 ? own.map(line) : unread || !stoppedNote ? [] : [stoppedNote];
  const text = [...runs.filter((run) => run.scheduled).map(line), ...last].join("\\n");
  const box = el("progress");
  // Rewritten only on a change, so a screen reader is not told the same thing at every read.
  if (box.textContent !== text) box.textContent = text;
  box.hidden = text === "";
  const brief = (run) => (run.stopping ? "Stopping" : run.scheduled ? "Scheduled check" : "Working") + (run.step ? ": " + run.step.text + ", since " : " since ") + clock(Date.parse(run.startedAt));
  const scheduled = runs.filter((run) => run.scheduled);
  const folded = last.length > 0 ? (own.length > 0 ? brief(own[own.length - 1]) : "Stopped: its changes cannot be approved.") : scheduled.length > 0 ? brief(scheduled[scheduled.length - 1]) : "";
  const lastLine = el("progress-last");
  lastLine.textContent = folded;
  lastLine.hidden = folded === "";
  foldProgress();
}

// How much of the last message, its time included, must stay in sight beside the run's progress.
const MESSAGE_ROOM = 96;

// Whether the conversation was at its end when it last scrolled: a box that grows takes room from it without a scroll, and the end must stay in sight then.
let pinned = true;
el("scroller").addEventListener("scroll", () => {
  const scroller = el("scroller");
  pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
});

// The progress is shown whole where the conversation has room for the last message beside it, and as one short line where it has not.
// The room is measured with the whole text shown, so the choice does not depend on which form was showing, and the view stays at the end if it was there.
function foldProgress() {
  const scroller = el("scroller");
  const atEnd = pinned || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
  scroller.classList.remove("folded");
  const last = el("log").lastElementChild;
  if (last && !el("progress").hidden) {
    const top = last.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    const need = scroller.scrollHeight - top - Math.max(0, last.getBoundingClientRect().height - MESSAGE_ROOM);
    if (need > scroller.clientHeight) scroller.classList.add("folded");
  }
  if (atEnd) scroller.scrollTop = scroller.scrollHeight;
}
new ResizeObserver(foldProgress).observe(el("scroller"));
new ResizeObserver(foldProgress).observe(el("log"));

function showStarts(starts) {
  for (const { seq, recap } of starts) {
    const li = rows.get(seq);
    if (!li || li.dataset.started) continue;
    li.dataset.started = "yes";
    const note = document.createElement("div");
    note.className = "started";
    note.textContent = recap === 0 ? "New conversation starts here, without a recap of earlier messages." : "New conversation starts here. MongoDBot gets a recap of the last " + (recap === 1 ? "answered exchange" : recap + " answered exchanges") + ", not the earlier talk.";
    li.prepend(note);
  }
}

// The causes a gate check records (atlas-app/lib/gate/gateCore.js), in words. Green only for a check that read the
// alerts and could do what it had to.
const FINE = {
  no_change: "no new alerts",
  baseline: "first check, noted the alerts already open",
  quiet_hold: "new alerts are held until quiet hours end",
  pending_cleared: "held alerts closed before they were diagnosed",
  duplicate_claim: "new alerts are already being handled",
};
const TROUBLE = {
  budget_exhausted: "today's daily limit of diagnoses is used up, so a new alert was not diagnosed",
  config_error: "the settings are wrong. Fix gateConfig in values.json, then restart the runner",
  error: "the check failed. The runner's log says why",
};
const UNREAD = {
  auth: "could not read alerts: Atlas refused the credentials. Check atlasSignalClientId in values.json and ATLAS_SIGNAL_CLIENT_SECRET in secrets.env, then restart the runner",
  ip_not_allowed: "could not read alerts: Atlas does not allow this computer's address. Add it to the service account's access list in Atlas; the Telegram notice names it",
  rate_limited: "could not read alerts: Atlas is limiting requests. The next check tries again",
  network: "could not read alerts: Atlas could not be reached. Check this machine's network",
  http_error: "could not read alerts: Atlas answered with an error. If it stays, check gateConfig.groupId in values.json and the service account's access to that project",
  bad_response: "could not read alerts: Atlas sent an answer that could not be read",
  page_cap: "could not read all alerts: there are more than one check reads. Look at them in Atlas",
};

function outcomeOf(activity) {
  const cause = activity.cause;
  if (cause === "wake") {
    if (activity.outcome === "started") return { fine: true, words: "started a diagnosis" };
    const what = activity.outcome === "not_admitted" ? "could not start a diagnosis" : "could not confirm that a diagnosis started";
    return { fine: false, words: what + "; the message below says why" };
  }
  if (cause === "unknown") return { fine: false, words: UNREAD[activity.readKind] || "could not read alerts. The runner's log has more" };
  if (Object.hasOwn(FINE, cause)) return { fine: true, words: FINE[cause] };
  return { fine: false, words: Object.hasOwn(TROUBLE, cause) ? TROUBLE[cause] : "unrecognised result (" + cause.replaceAll("_", " ") + "). The runner's log has more" };
}

function showActivity(activity, quietWindow) {
  zone = zoneOf(quietWindow);
  const dot = el("dot");
  if (!activity) {
    el("activity").textContent = "No check recorded yet. The gate checks every 5 minutes.";
    dot.className = "dot";
  } else {
    const at = Date.parse(activity.at);
    const outcome = outcomeOf(activity);
    let text = "Last check " + clock(at) + ": " + outcome.words;
    if (typeof activity.openCount === "number") text += ", " + activity.openCount + (activity.openCount === 1 ? " open alert" : " open alerts");
    if (activity.newCount) text += ", " + activity.newCount + " new";
    const recent = Date.now() - at < FRESH_MS;
    el("activity").textContent = text + "." + (recent ? "" : " No check since, though one is due every 5 minutes: look at the runner's log.");
    const green = outcome.fine && recent;
    dot.className = "dot " + (green ? "fresh" : "stale");
    if (green && lastActivityAt !== null && activity.at !== lastActivityAt) {
      void dot.offsetWidth;
      dot.classList.add("beat");
    }
    lastActivityAt = activity.at;
  }
  const quiet = el("quiet");
  const hours = quietWindow && quietWindow.quietHours;
  if (hours && hours.start && hours.end) {
    const exception = quietWindow.interruptCriticalCapacity === true ? " except sustained critical disk or connection usage" : "";
    quiet.textContent = "New alerts and findings wait" + exception + ". Quiet hours run from " + hours.start + " to " + hours.end + " (" + zone.label + ").";
    quiet.hidden = false;
  } else {
    quiet.hidden = true;
  }
}

function showWriteWarning(warning) {
  const box = el("write-warning");
  const text = warning ? "Warning: " + warning : "";
  if (box.textContent !== text) box.textContent = text;
  box.hidden = !warning;
}

function since() {
  let oldestOpen = null;
  let newest = 0;
  for (const [seq, li] of rows) {
    newest = Math.max(newest, seq);
    if (oldestOpen === null && !settled(JSON.parse(li.dataset.message))) oldestOpen = seq;
  }
  return oldestOpen === null ? newest : oldestOpen - 1;
}

async function poll() {
  const scroller = el("scroller");
  const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
  let read = false;
  try {
    const reply = await call("/ui/messages?after=" + since());
    if (!reply.ok) throw new Error(reply.status === 401 ? NO_KEY : "The runner answered HTTP " + reply.status + ". Retrying.");
    const view = await reply.json();
    if (epoch !== null && view.epoch !== epoch) {
      // The runner restarted. This answer was cut at the old session's cursor, so start over from the first message.
      rows.clear();
      el("log").textContent = "";
      epoch = null;
      return poll();
    }
    epoch = view.epoch;
    // First, since it also sets the clock the messages are stamped with.
    showActivity(view.activity, view.quietWindow);
    showWriteWarning(view.writeWarning);
    for (const m of view.messages) render(m);
    showStarts(view.starts || []);
    showProgress(view.progress || []);
    el("banner").classList.remove("on");
    read = true;
  } catch (err) {
    el("banner-text").textContent = err instanceof TypeError ? "The runner is not reachable. Retrying." : err.message;
    el("banner").classList.add("on");
    el("dot").className = "dot stale";
    el("activity").textContent = "Not connected: the state of the checks is unknown.";
    showProgress([], true);
  }
  el("empty").hidden = !read || rows.size > 0;
  if (atBottom) scroller.scrollTop = scroller.scrollHeight;
}

function fit() {
  const box = el("text");
  box.style.height = "auto";
  box.style.height = box.scrollHeight + 2 + "px";
}

function check() {
  const text = el("text").value;
  const hint = el("hint");
  if (text.length > MAX) {
    hint.textContent = "This is " + text.length + " characters; the limit is " + MAX + ". Shorten it to send.";
    hint.className = "hint error";
    el("send").disabled = true;
    return false;
  }
  hint.textContent = "Enter sends. Shift+Enter adds a line.";
  hint.className = "hint";
  el("send").disabled = text.trim() === "";
  return text.trim() !== "";
}

async function send() {
  if (sending || !check()) return;
  sending = true;
  const box = el("text");
  el("send").disabled = true;
  try {
    const reply = await call("/ui/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: box.value }) });
    if (!reply.ok) {
      let detail = "HTTP " + reply.status;
      try { detail = (await reply.json()).detail || detail; } catch (e) {}
      throw new Error(detail);
    }
    box.value = "";
    check();
    fit();
    const scroller = el("scroller");
    await poll();
    scroller.scrollTop = scroller.scrollHeight;
  } catch (err) {
    el("hint").textContent = "Not sent: " + (err instanceof TypeError ? "the runner is not reachable" : err.message) + ". Your text is kept.";
    el("hint").className = "hint error";
    el("send").disabled = false;
  } finally {
    sending = false;
  }
}

el("text").addEventListener("input", () => {
  check();
  fit();
});
el("text").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    send();
  }
});
el("form").addEventListener("submit", (event) => {
  event.preventDefault();
  send();
});
el("stop").addEventListener("click", () => stopRun());

const FIRST_QUESTIONS = ["How is my cluster doing right now?", "Which slow query should I fix first, and why?", "What do you check, and what can you not read?"];
for (const question of FIRST_QUESTIONS) {
  const ask = document.createElement("button");
  ask.type = "button";
  ask.className = "secondary";
  ask.textContent = question;
  ask.addEventListener("click", () => {
    const box = el("text");
    if (box.value.trim() === "" || FIRST_QUESTIONS.includes(box.value)) box.value = question;
    check();
    fit();
    box.focus();
  });
  el("asks").append(ask);
}

const cards = new Map();
// The last read of every listed card.
const latest = new Map();
// A new database user's password comes back in the Approve answer only; it lives here until the owner closes it or reloads.
const shownOnce = new Map();
// A decision whose answer never came, or came from a failure inside the runner: the card keeps saying so across reads.
const unknownOutcomes = new Map();
// The cards with a press on its way.
const inFlight = new Set();
const SENTINEL = "The Sentinel is a second model that checks each proposed change before you see it.";
const WAITING = { proposed: "Waiting for the Sentinel check.", reviewing: "The Sentinel is checking it.", review_failed: "The review failed, so it cannot be approved.", unverified: "Not verified by this runner, so it cannot be approved." };
// A card the owner has to act on: it is always listed.
const needsOwner = (w) => w.status === "awaiting_approval" || w.status === "review_failed" || (w.status === "unverified" && w.dismissable);
const ENDED = { executed: "Done. The change ran once.", unconfirmed: "Accepted by Atlas, not confirmed. Check in Atlas.", failed: "Failed. See the result below.", rejected: "Rejected. It did not run.", refused: "Refused. It will not run.", executing: "Running now." };
// Where the word Sentinel stands in a card's own words, so the owner is told once what it is.
const namesSentinel = (w) => Boolean(w.sentinel) || /Sentinel/.test([stateOf(w), w.reason, w.result].join(" "));
const stateOf = (w) => (w.status === "awaiting_approval" ? "Waiting for your approval." : w.reviewOff ? "It cannot be approved: the Sentinel has no model key. Set ANTHROPIC_API_KEY or GEMINI_API_KEY in secrets.env and restart the runner." : WAITING[w.status] || ENDED[w.status] || w.status);
const targetOf = (w) => (w.target ? [w.target.projectId, w.target.clusterName, w.target.database, w.target.deploymentName && "this machine / " + w.target.deploymentName].filter(Boolean).join(" / ") : "");
// The facts a decision turns on stand in the summary at the top of the view.
const DECISIVE = ["Matches", "Cost", "Warning", "Cannot be undone"];
// A press this soon after the buttons changed was aimed at what stood there before.
const SETTLE_MS = 600;
// A part counts as shown only where the view has rested, so a scroll that passes over it does not.
const LOOK_MS = 150;
let clockNow = () => Date.now();
// The one card under review, or null. It is a copy taken when the owner opened it: no read redraws it.
let view = null;
let reads = 0;
let reachable = true;

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// A value that starts in Hebrew says so to a screen reader, the way dir="auto" tells the eye; one that starts in
// another language, with a Hebrew word in it, is left to the page's own.
const STARTS_HEBREW = /^[^A-Za-z\\u0590-\\u05FF\\uFB1D-\\uFB4F]*[\\u0590-\\u05FF\\uFB1D-\\uFB4F]/;
function speaks(node) {
  if (STARTS_HEBREW.test(node.textContent)) node.setAttribute("lang", "he");
  else node.removeAttribute("lang");
}

// For words that may be in either direction: the node takes its own from them.
function own(node) {
  node.setAttribute("dir", "auto");
  speaks(node);
  return node;
}

// The command is text to copy, so each slash gets a place to break after it and no character of its own: an id then
// moves to the next line whole, and breaks inside only when it is longer than the line.
function breakable(pre, text) {
  text.split(/(?<=\\/)/).forEach((piece, n) => {
    if (n > 0) pre.append(document.createElement("wbr"));
    pre.append(document.createTextNode(piece));
  });
  return pre;
}

function line(parent, className, label, text) {
  const p = make("p", className);
  p.append(make("span", "label", label), document.createElement("br"), own(make("span", "value", text)));
  parent.append(p);
  return p;
}

function unknownText(w, { action, why }) {
  const user = w.tool === "atlas-create-db-user";
  const reset = " password was in the lost answer: reset it in Atlas (Database Access).";
  const lost = "The answer to your tap was lost: " + why + ". The runner recorded ";
  if (w.status === "executed") return lost + "that the change ran." + (user ? " The new user's" + reset : "");
  if (w.status === "rejected") return lost + "the rejection; the change did not run.";
  if (w.status === "refused") return lost + "a refusal; the change did not run.";
  if (w.status === "failed") return lost + "that it failed. The result below says what is known; check in Atlas or the database before you propose it again." + (user ? " If the user was created, its" + reset : "");
  const start = "Outcome unknown: " + why + ". ";
  if (action === "retry") return start + "The review may or may not have been asked for again; Retry never runs the change. Check this card's state.";
  if (action === "reject") return start + "The rejection may or may not be recorded; Reject never runs the change. Check this card's state.";
  return start + "The change may or may not have run. Check this card's state, and look for the change in Atlas or the database, before you approve or propose it again." + (user ? " If the user was created, its" + reset : "");
}

// A card's line in the list. Its parts are made once and rewritten, so the keyboard stays on its button across reads.
function renderWrite(w) {
  latest.set(w.id, w);
  let card = cards.get(w.id);
  if (!card) {
    card = make("article");
    const parts = { title: make("h3"), state: make("p", "state"), sentinel: make("p", "where"), effect: make("p", "effect"), where: make("p", "where"), unknown: make("p", "unknown"), once: make("p", "password"), open: make("button", "secondary") };
    parts.open.type = "button";
    parts.open.addEventListener("click", () => openReview(w.id));
    for (const node of [parts.effect, parts.where, parts.unknown]) own(node);
    card.append(...Object.values(parts));
    card.parts = parts;
    cards.set(w.id, card);
    el("writes-list").prepend(card);
  }
  const { title, state, sentinel, effect, where, unknown, once, open } = card.parts;
  const say = (node, text, words) => {
    if (node.textContent !== text) node.textContent = text;
    node.hidden = text === "";
    if (words) speaks(node);
  };
  card.className = "card" + (w.status === "executed" ? " done" : w.status === "unverified" ? " unverified" : w.status === "unconfirmed" || w.status === "failed" || w.status === "refused" || w.status === "rejected" || w.status === "review_failed" ? " bad" : "");
  card.setAttribute("aria-label", w.tool + " " + w.id);
  say(title, w.tool + " (" + w.id + ")");
  say(state, stateOf(w));
  say(sentinel, w.status === "proposed" || w.status === "reviewing" ? SENTINEL : "");
  say(effect, w.summary || "", true);
  say(where, targetOf(w), true);
  say(unknown, unknownOutcomes.has(w.id) ? unknownText(w, unknownOutcomes.get(w.id)) : "", true);
  say(once, shownOnce.has(w.id) ? "A password waits in this card, to be copied once." : "");
  const word = needsOwner(w) ? "Review" : "Details";
  if (open.textContent !== word) open.textContent = word;
  open.setAttribute("aria-label", word + " " + w.tool + " " + w.id);
  return card;
}

function showRequest(box, request) {
  if (request.note) return void line(box, "reason", "Asked by", request.note);
  box.append(make("p", "asked-title", "From the chat (for reference; Approve runs only the exact command below)"));
  for (const m of request.messages) box.append(make("p", "label", m.label), own(make("pre", "asked", m.text)));
  if (request.names) box.append(own(make("p", "asked-names", request.names)));
}

// How much of the review body is on screen, from its top edge to its bottom edge.
function sight() {
  const frame = el("review-body").getBoundingClientRect();
  const top = Math.max(frame.top, 0);
  const bottom = Math.min(frame.bottom, globalThis.innerHeight || frame.bottom);
  return { top, bottom, height: bottom - top };
}

// One part of the card. It can take the keyboard, and a part that has had it with all of it in sight counts as shown. A
// taller one shows only its start that way: it counts once look() has seen it to its end.
function part(name, className) {
  const box = make("section", "block " + className);
  box.setAttribute("tabindex", "0");
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", name);
  const kept = { node: box, seen: false, spans: [], height: 0 };
  box.addEventListener("focus", () => {
    // A tap focuses it too, and shows nothing by that.
    if (box.matches && !box.matches(":focus-visible")) return;
    const at = box.getBoundingClientRect();
    const frame = sight();
    if (!(at.height > 0) || at.top < frame.top - 2 || at.bottom > frame.bottom + 2) return;
    kept.seen = true;
    refresh();
  });
  view.blocks.push(kept);
  el("review-body").append(box);
  return box;
}

// What a card's state is, for telling whether a read changed it: no other field of a card that is still moving does.
const stampOf = (w) => [w.status, w.digest, w.result, w.reason, w.decidedAt].join("\\u0000");
// A card that has ended stays as it is; one that waits for the owner is held as it was opened; the rest move on by themselves.
const OVER = ["executed", "unconfirmed", "failed", "rejected", "refused"];
const moving = (w) => !needsOwner(w) && !OVER.includes(w.status);

function drawBody(w, outcome) {
  const body = el("review-body");
  body.replaceChildren();
  view.blocks = [];
  view.described = [];
  view.drawn = w;
  view.stamp = stampOf(w);
  view.extra = outcome;
  if (outcome) body.append(...outcome);
  // After a press, and on a card that has ended, what happened is read first.
  const ended = outcome || !needsOwner(w);
  const result = () => {
    if (w.result) line(part("Result", "ended"), "result", "Result", w.result);
  };
  if (ended) result();
  const summary = part("Summary", "summary");
  const described = (node) => {
    node.id = "review-fact-" + view.described.length;
    view.described.push(node.id);
  };
  summary.append(make("p", "state", stateOf(w)));
  if (w.unverified) line(summary, "reason", "Why", w.unverified);
  if (w.summary) {
    const effect = own(make("p", "effect", w.summary));
    summary.append(effect);
    described(effect);
  }
  const highlights = w.highlights || [];
  for (const h of highlights.filter((h) => DECISIVE.includes(h.label))) described(line(summary, "highlight", h.label, h.text));
  if (w.warning) {
    const warning = own(make("p", "warning", w.warning));
    summary.append(warning);
    described(warning);
  }
  if (w.target) line(summary, "target", "Where", targetOf(w));
  if (w.sentinel) line(summary, "sentinel", "Sentinel check: " + w.sentinel.verdict, w.sentinel.reason);
  else if (w.reason) line(summary, "reason", "Why", w.reason);
  if (namesSentinel(w)) summary.append(make("p", "label", SENTINEL));
  line(part(w.effectLabel || "What it is said to do", "said"), "expected", w.effectLabel || "What MongoDBot says it does", w.expectedEffect || "");
  if (w.request) showRequest(part("What you asked", "request"), w.request);
  for (const h of highlights.filter((h) => !DECISIVE.includes(h.label))) line(part(h.label, "fact"), "highlight", h.label, h.text);
  const command = part("Exact command", "command");
  command.append(make("p", "label", "Exact command"), breakable(make("pre"), w.command || ""));
  if (!ended) result();
}

function covered(spans, from, to) {
  const all = [...spans, [from, to]].sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [a, b] of all) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  return merged;
}

// Where the view has rested since the last look, what lies in it has been shown: a part counts once every stretch of it,
// from its top line to its last, has been in sight.
function look() {
  if (!view) return;
  if (view.hintUntil && clockNow() >= view.hintUntil) clearHint();
  const body = el("review-body");
  const at = [body.scrollTop, body.clientHeight, body.clientWidth].join();
  const rested = view.at === at;
  view.at = at;
  if (!rested) return;
  const frame = sight();
  for (const kept of view.blocks) {
    if (kept.seen) continue;
    const box = kept.node.getBoundingClientRect();
    if (!(box.height > 0)) continue;
    if (kept.height !== box.height) kept.spans = [];
    kept.height = box.height;
    const from = Math.max(box.top, frame.top);
    const to = Math.min(box.bottom, frame.bottom);
    if (to <= from) continue;
    kept.spans = covered(kept.spans, from - box.top, to - box.top);
    kept.seen = kept.spans.length === 1 && kept.spans[0][0] <= 2 && kept.spans[0][1] >= box.height - 2;
  }
  refresh();
}

function watch(open) {
  if (view !== open) return;
  look();
  setTimeout(() => watch(open), LOOK_MS);
}

// What Approve says while it waits.
const WAITS = {
  running: "This card is being decided",
  down: "The runner is not reachable: Approve waits for it",
  reread: "Approve waits until this card is read again",
  parts: (left) => "Read the whole change to approve: " + left + (left === 1 ? " part" : " parts") + " not yet shown",
};

function approval() {
  if (inFlight.has(view.id)) return { ready: false, label: WAITS.running };
  if (!reachable) return { ready: false, label: WAITS.down };
  const unknown = unknownOutcomes.get(view.id);
  if (unknown && !unknown.read) return { ready: false, label: WAITS.reread };
  const left = view.blocks.filter((kept) => !kept.seen).length;
  if (left > 0) return { ready: false, label: WAITS.parts(left) };
  return { ready: true, label: "Approve" };
}

// Marked, never disabled: it keeps the keyboard and says why it waits. What a press may do is decided in the handler.
function refresh() {
  if (!view || !view.approve) return;
  const { ready, label } = approval();
  const words = view.phase === "confirm" ? "Approve " + grouped(view.card.confirm.matched) : label;
  const state = String(!ready);
  if (view.approve.textContent === words && view.approve.state === state) return;
  view.approve.textContent = words;
  view.approve.state = state;
  view.approve.setAttribute("aria-disabled", state);
  view.changedAt = clockNow();
}

const grouped = (number) => Number(number).toLocaleString("en-US");

// How long a note stays: long enough to read once.
const HINT_MS = 5000;

const NOTES = {
  settled: "The buttons just changed. Press again.",
  before: "That press came too early. Press again.",
  held: "A held key is not a press. Press again.",
};
const CHANGED = "This card changed: ";

// A hidden copy of some words, as tall as they are where they are wrapped: it holds a room open that nothing is shown in.
function room(words, className = "room") {
  const copy = make("span", className, words);
  copy.setAttribute("aria-hidden", "true");
  return copy;
}

// The note's room is as tall as the longest words it can say to this view, at whatever width the page has: the press notes
// for any button, and a card's change in a view that has shown a card still moving (the note comes just as it ends).
function keepNoteRoom() {
  const states = [...Object.values(WAITING), ...Object.values(ENDED), "Waiting for your approval."];
  const longest = states.reduce((a, b) => (b.length > a.length ? b : a));
  view.moved = view.moved || moving(view.drawn || view.card);
  const words = [...Object.values(NOTES), ...(view.moved ? [CHANGED + longest] : [])];
  el("hint-edge").replaceChildren(el("review-hint"), ...words.map((text) => room(text, "room review-hint")));
}

// Said in the note above the buttons, which is announced and takes the room kept for it.
function tell(text) {
  el("review-hint").textContent = text;
  view.hintUntil = clockNow() + HINT_MS;
}

function clearHint() {
  el("review-hint").textContent = "";
  if (view) view.hintUntil = 0;
}

// A press counts once the buttons have stood still, and a pointer or key held since before they changed does not. What
// stopped one is said, so a tap is never taken for nothing.
function refusal(event) {
  const now = clockNow();
  const held = view.heldSince;
  view.heldSince = null;
  if (now - view.changedAt < SETTLE_MS) return NOTES.settled;
  if (event && event.detail > 0 && held !== null && held <= view.changedAt) return NOTES.before;
  return view.repeating ? NOTES.held : "";
}

// A button answers only while it is the one on screen. A tap it does not count is answered in the note, never dropped
// without a word (Cancel stands where Approve was, so a double tap on Approve must not take the question away).
function choice(text, className, press) {
  const button = make("button", className, text);
  const owner = view;
  const drawing = view.drawing;
  button.type = "button";
  button.addEventListener("click", (event) => {
    if (view !== owner || view.drawing !== drawing) return;
    const why = refusal(event);
    if (why) tell(why);
    else press();
  });
  return button;
}

function message(text) {
  const p = make("p", "", text);
  p.setAttribute("tabindex", "-1");
  p.setAttribute("role", "status");
  return p;
}

// The longest words Approve can carry, for the row it stands in. A card still in review keeps them too, with the most parts any card has had (nine),
// and keeps that count once it turns into the review view, so its foot is as tall before and after.
const MOST_PARTS = 9;
const approveRoom = (parts) => [WAITS.parts(parts), WAITS.down, WAITS.reread].map((text) => room(text));

function drawFoot(phase, extra) {
  clearHint();
  view.drawing = (view.drawing || 0) + 1;
  view.phase = phase;
  view.approve = null;
  const foot = el("review-foot");
  const w = view.card;
  const buttons = [];
  let text = null;
  let split = false;
  const closing = () => choice("Close", "secondary", requestClose);
  if (phase === "review" && w.status === "awaiting_approval") {
    const reject = choice("Reject", "secondary", () => decide("reject"));
    view.approve = choice("", "approve", () => {
      if (!approval().ready) return;
      if (view.card.confirm) {
        drawFoot("confirm");
        view.question.focus();
      } else decide("approve");
    });
    view.approve.setAttribute("aria-describedby", view.described.join(" "));
    buttons.push(reject, view.approve, ...approveRoom(Math.max(view.blocks.length, view.reserve || 0)));
    split = true;
  } else if (phase === "review" && w.status === "unverified" && w.dismissable) buttons.push(choice("Reject", "secondary", () => decide("reject")));
  else if (phase === "review" && w.status === "review_failed") buttons.push(choice("Retry the review", "", () => decide("retry")));
  else if (phase === "confirm") {
    const { matched, total, verb } = w.confirm;
    const share = total ? " of " + grouped(total) + " documents (" + Math.floor((matched * 10000) / total) / 100 + "%)" : " documents";
    text = message("This " + verb + " " + grouped(matched) + share + ". Approve " + grouped(matched) + "?");
    view.question = text;
    view.approve = choice("", "", () => {
      if (approval().ready) decide("approve", { confirmMatched: matched });
    });
    // Cancel takes Approve's place, so a second tap there confirms nothing.
    buttons.push(view.approve, choice("Cancel", "secondary", () => {
      drawFoot("review");
      el("review-title").focus();
    }));
  } else if (phase === "busy") text = message(extra);
  else if (phase === "gone") {
    text = message(extra);
    text.setAttribute("role", "alert");
    buttons.push(closing());
  } else if (phase === "ask") {
    text = message("The password will not be shown again. Close?");
    view.question = text;
    buttons.push(
      choice("Close for good", "secondary", () => {
        shownOnce.delete(view.id);
        closeReview();
      }),
      choice("Keep it open", "", keepOpen)
    );
  } else if (phase === "review" && (w.status === "proposed" || w.status === "reviewing")) {
    view.reserve = MOST_PARTS;
    buttons.push(choice("Close", "secondary holds", requestClose), ...approveRoom(MOST_PARTS));
    split = true;
  } else buttons.push(closing());
  const actions = make("div", split ? "actions split" : "actions");
  actions.append(...buttons);
  foot.replaceChildren(...(text ? [text] : []), ...(buttons.length > 0 ? [actions] : []));
  keepNoteRoom();
  view.changedAt = clockNow();
  refresh();
  return text;
}

function passwordBox(once) {
  const box = make("section", "block");
  const note = make("p", "label");
  note.setAttribute("role", "status");
  const secret = make("pre", "once", once);
  const copy = make("button", "secondary", "Copy the answer");
  copy.type = "button";
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(once);
      note.textContent = "Copied.";
    } catch (err) {
      globalThis.getSelection?.().selectAllChildren(secret);
      note.textContent = "Not copied: the browser refused. The text is selected; copy it by hand.";
    }
  });
  box.append(make("p", "state", "Copy any password now. It is not shown again after you close this view or reload the page."), secret, copy, note);
  return box;
}

const titleOf = (card) => (card.status === "awaiting_approval" ? "Review " : "") + card.tool + " (" + card.id + ")";

function openReview(id) {
  const found = latest.get(id);
  if (!found) return;
  const card = JSON.parse(JSON.stringify(found));
  view = { id, card, blocks: [], described: [], index: [...el("writes-list").children].indexOf(cards.get(id)), changedAt: 0, heldSince: null, repeating: false, once: shownOnce.has(id) };
  el("review-title").textContent = titleOf(card);
  drawBody(card, view.once ? [passwordBox(shownOnce.get(id))] : unknownOutcomes.has(id) ? [outcomeLine(unknownText(card, unknownOutcomes.get(id)), true)] : null);
  drawFoot("review");
  const dialog = el("review");
  if (!dialog.open) dialog.showModal();
  el("review-body").scrollTop = 0;
  el("review-title").focus();
  watch(view);
}

function keepOpen() {
  drawFoot(view.before);
  el("review-title").focus();
}

// Closing decides nothing. While a password is on show it asks first, and a second request to close keeps it open.
function requestClose() {
  if (!view) return;
  if (view.phase === "ask") return keepOpen();
  if (view.once && shownOnce.has(view.id)) {
    view.before = view.phase;
    drawFoot("ask").focus();
    return;
  }
  closeReview();
}

// The keyboard goes back to the card's own button, to the one that took its place, or to the message box.
function closeReview() {
  const closed = view;
  view = null;
  el("review-hint").textContent = "";
  const dialog = el("review");
  if (dialog.open) dialog.close();
  el("review-body").replaceChildren();
  el("review-foot").replaceChildren();
  const listed = [...el("writes-list").children];
  const own = cards.get(closed.id);
  const next = listed.includes(own) ? own : listed[Math.max(0, Math.min(closed.index, listed.length - 1))];
  if (latest.has(closed.id)) renderWrite(latest.get(closed.id));
  if (next) next.parts.open.focus();
  else el("text").focus();
}

function outcomeLine(text, error) {
  const p = own(make("p", "outcome" + (error ? " error" : ""), text));
  p.setAttribute("tabindex", "-1");
  p.setAttribute("role", error ? "alert" : "status");
  return p;
}

// What a press came to, in the view it was pressed in: at the top, announced, and with the keyboard.
function showOutcome(open, text, error, card) {
  if (view !== open) return;
  const said = outcomeLine(text, error);
  const extra = [said];
  if (shownOnce.has(open.id)) {
    open.once = true;
    extra.push(passwordBox(shownOnce.get(open.id)));
  }
  drawBody(card || open.card, extra);
  open.said = said;
  drawFoot("done");
  el("review-body").scrollTop = 0;
  said.focus();
}

const BUSY = { approve: "Approving. The change runs once.", reject: "Rejecting.", retry: "Asking for the review again." };

async function decide(action, extra) {
  const open = view;
  const w = open.card;
  drawFoot("busy", BUSY[action]).focus();
  inFlight.add(w.id);
  // Only an answer below 500 shows that this tap ran nothing.
  let refused = false;
  let body = {};
  try {
    const reply = await call("/ui/writes/" + action, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: w.id, digest: w.digest, ...extra }) });
    try { body = await reply.json(); } catch (e) {}
    if (!reply.ok) {
      refused = reply.status < 500;
      throw new Error(body.detail || "HTTP " + reply.status);
    }
    if (!body.view) throw new Error("the runner's answer could not be read");
    unknownOutcomes.delete(w.id);
    if (body.view.once) shownOnce.set(w.id, body.view.once);
    const { once, ...card } = body.view;
    renderWrite(card);
    showOutcome(open, action === "retry" ? "Asking for the review again. Close this and press Review when the card is ready." : ENDED[card.status] || stateOf(card), card.status === "failed" || card.status === "unconfirmed", card);
  } catch (err) {
    const why = (err instanceof TypeError ? "the runner is not reachable" : err.message).replace(/\\.$/, "");
    if (refused) {
      if (body.view) renderWrite(body.view);
      showOutcome(open, why + ". Nothing was changed by this tap; close this and read the card again.", true, body.view);
    } else {
      unknownOutcomes.set(w.id, { action, why, after: reads, read: false });
      renderWrite(latest.get(w.id) || w);
      showOutcome(open, unknownText(latest.get(w.id) || w, unknownOutcomes.get(w.id)), true);
    }
  } finally {
    inFlight.delete(w.id);
    refresh();
  }
  await pollWrites();
}

const inside = () => el("review-body").contains(document.activeElement) || el("review-foot").contains(document.activeElement);

// The view of a card that is still moving is drawn again from the read, with every part to be read afresh, and the owner
// is told. The keyboard stays inside the view.
function redraw(now) {
  const card = JSON.parse(JSON.stringify(now));
  const held = inside();
  if (view.phase === "review") {
    view.card = card;
    el("review-title").textContent = titleOf(card);
  }
  drawBody(card, view.extra);
  if (view.phase === "review") drawFoot("review");
  view.at = null;
  if (held && !inside()) el("review-title").focus();
  tell(CHANGED + stateOf(card));
}

function withdrawn(why) {
  const held = inside();
  const said = drawFoot("gone", why + " Nothing was run from this view. Close it" + (needsOwner(view.drawn) ? " and review again." : "."));
  if (held) said.focus();
}

// What a read means for the card under review. A card the owner can act on loses its buttons if it is no longer what was
// opened; one that is still moving shows where it has got to.
function follow(writes) {
  if (!view) return;
  const now = writes.find((w) => w.id === view.id);
  if (view.phase === "done") {
    const unknown = unknownOutcomes.get(view.id);
    if (unknown && view.said && now) {
      const text = unknownText(now, unknown);
      if (view.said.textContent !== text) view.said.textContent = text;
    }
    if (now && moving(view.drawn) && stampOf(now) !== view.stamp) redraw(now);
    return;
  }
  if ((view.phase === "review" || view.phase === "confirm") && needsOwner(view.card)) {
    const same = now && now.status === view.card.status && now.digest === view.card.digest;
    if (!same) {
      const why = !now ? "This card was withdrawn." : now.status !== view.card.status ? "This card was decided or changed elsewhere. It now reads: " + stateOf(now) : "This card changed since you opened it.";
      withdrawn(why);
      return;
    }
  } else if (view.phase === "review" && moving(view.card)) {
    if (!now) return withdrawn("This card was withdrawn.");
    if (stampOf(now) !== view.stamp) return redraw(now);
  }
  refresh();
}

async function pollWrites() {
  const read = ++reads;
  try {
    const reply = await call("/ui/writes");
    if (reply.status === 404) return;
    if (!reply.ok) throw new Error("not read");
    const answer = await reply.json();
    reachable = true;
    for (const unknown of unknownOutcomes.values()) if (read > unknown.after) unknown.read = true;
    // Every write that waits on the owner, and the five newest others, so the list stays short.
    const shown = [];
    let others = 0;
    for (const w of answer.writes) {
      if (needsOwner(w) || shownOnce.has(w.id) || unknownOutcomes.has(w.id) || others++ < 5) shown.push(w);
    }
    const scroller = el("scroller");
    const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
    const keep = new Set(shown.map((w) => w.id));
    for (const [id, card] of cards) if (!keep.has(id) && !shownOnce.has(id) && !unknownOutcomes.has(id)) { card.remove(); cards.delete(id); latest.delete(id); }
    for (const w of shown.slice().reverse()) renderWrite(w);
    const waiting = answer.writes.filter(needsOwner).length;
    el("writes").hidden = cards.size === 0;
    el("writes-title").textContent = waiting === 0 ? "Proposed changes" : waiting === 1 ? "1 change is waiting for you" : waiting + " changes are waiting for you";
    if (atBottom) scroller.scrollTop = scroller.scrollHeight;
    cue();
    follow(answer.writes);
  } catch (err) {
    reachable = false;
    refresh();
  }
}

// Says that the list holds more than it shows.
function cue() {
  const box = el("writes");
  el("more").hidden = !(box.scrollHeight - box.scrollTop - box.clientHeight > 4);
}
el("writes").addEventListener("scroll", cue);

// A modal dialog still lets Tab leave for the browser's own bar; here it goes round.
function goRound(event) {
  const stops = [el("review-close"), ...el("review-body").querySelectorAll("button, [tabindex='0']"), ...el("review-foot").querySelectorAll("button")];
  const first = stops[0];
  const last = stops[stops.length - 1];
  const at = document.activeElement;
  if (event.shiftKey ? at !== first && at !== el("review-title") : at !== last) return;
  event.preventDefault();
  (event.shiftKey ? last : first).focus();
}

el("review-close").addEventListener("click", () => requestClose());
el("review-body").addEventListener("scroll", () => { if (view) view.at = null; });
// Escape is taken at the key, so a browser's own close of the dialog cannot pass the question about a password.
el("review").addEventListener("keydown", (event) => {
  if (view) view.repeating = Boolean(event.repeat) && (event.key === "Enter" || event.key === " ");
  if (event.key === "Tab" && view) return goRound(event);
  if (event.key !== "Escape") return;
  event.preventDefault();
  requestClose();
});
el("review").addEventListener("keyup", () => { if (view) view.repeating = false; });
el("review").addEventListener("cancel", (event) => {
  event.preventDefault();
  requestClose();
});
// A close the page did not ask for, which a browser may force: a password on show brings the view back.
el("review").addEventListener("close", () => {
  if (!view || el("review").open) return;
  if (view.once && shownOnce.has(view.id)) {
    el("review").showModal();
    if (view.phase !== "ask") requestClose();
  } else closeReview();
});
el("review-foot").addEventListener("pointerdown", () => { if (view) view.heldSince = clockNow(); });

// An export is served once, so its card stays after the download to say so.
const exportCards = new Map();
function renderExport(found) {
  if (exportCards.has(found.id)) return;
  const card = document.createElement("article");
  card.className = "card";
  card.setAttribute("aria-label", "Export " + found.title);
  const h = document.createElement("h3");
  h.textContent = found.title;
  card.append(h);
  line(card, "effect", "Export", found.count + " documents from " + found.namespace + ", " + found.bytes + " bytes. Downloading removes it from the runner.");
  const actions = document.createElement("div");
  actions.className = "actions";
  const take = document.createElement("button");
  take.type = "button";
  take.textContent = "Download once";
  take.setAttribute("aria-label", "Download the export " + found.title + " once");
  const note = document.createElement("p");
  note.className = "note";
  note.setAttribute("role", "status");
  take.addEventListener("click", async () => {
    // Marked, not disabled: a disabled button drops the keyboard.
    if (card.dataset.taken) return;
    take.setAttribute("aria-disabled", "true");
    card.dataset.taken = "yes";
    try {
      const reply = await call("/ui/exports/take", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: found.id }) });
      const answer = await reply.json();
      if (!reply.ok) {
        note.textContent = "Not downloaded: " + answer.detail + ".";
        return;
      }
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([answer.body], { type: "application/json" }));
      link.download = answer.namespace.replace(/[^A-Za-z0-9._-]+/g, "-") + ".json";
      link.click();
      note.textContent = "Downloaded as " + link.download + ". The runner no longer keeps it.";
    } catch (err) {
      note.textContent = "The download did not arrive. The runner may have removed the export already: ask for it again.";
    }
  });
  actions.append(take);
  card.append(actions, note);
  exportCards.set(found.id, card);
  el("exports-list").prepend(card);
}

async function pollExports() {
  try {
    const reply = await call("/ui/exports");
    if (!reply.ok) return;
    const view = await reply.json();
    const waiting = new Set(view.exports.map((found) => found.id));
    for (const [id, card] of exportCards) if (!waiting.has(id) && !card.dataset.taken) { card.remove(); exportCards.delete(id); }
    for (const found of view.exports.slice().reverse()) renderExport(found);
    showExports();
  } catch (err) {}
}

// null until the owner opens or closes the list; until then a short window shows only the counted line.
let exportsOpen = null;
function showExports() {
  el("exports").hidden = exportCards.size === 0;
  const waiting = [...exportCards.values()].filter((card) => !card.dataset.taken).length;
  const title = waiting === 0 ? "Exports downloaded" : waiting === 1 ? "1 export ready to download" : waiting + " exports ready to download";
  if (el("exports-title").textContent !== title) el("exports-title").textContent = title;
  const open = exportsOpen ?? !(globalThis.innerHeight < 700);
  el("exports-list").hidden = !open;
  el("exports-toggle").textContent = open ? "Hide" : "Show";
  el("exports-toggle").setAttribute("aria-expanded", String(open));
}
el("exports-toggle").addEventListener("click", () => {
  exportsOpen = el("exports-list").hidden;
  showExports();
  cue();
});
globalThis.addEventListener?.("resize", () => {
  showExports();
  cue();
  if (view) view.at = null;
});

async function loop() {
  await poll();
  await pollWrites();
  await pollExports();
  setTimeout(loop, 1500);
}
loop();
</script>
</body>
</html>
`;
