"use strict";

const { localDate } = require("./gateCore");
const { isArray, recordFacts } = require("./gateShared");

const LISTED = 3;
// It runs weekly: a day more leaves room for a late or slow run.
const OVERDUE_MS = 8 * 24 * 60 * 60 * 1000;

// The weekly update job (packages/mongodbot-local/src/autoUpdate.mjs) writes one document per run to maintenance_runs.
// A dry run is not an update, so the brief reads the newest run that is not one.
async function readLastUpdate(collections) {
  const runs = await collections.maintenanceRuns.find({ outcome: { $ne: "dry-run" } }).sort({ finished: -1 }).limit(1).toArray();
  if (runs.length === 0) return null;
  if (runs[0].outcome !== "red") return runs[0];
  const good = await collections.maintenanceRuns.find({ outcome: "green" }).sort({ finished: -1 }).limit(1).toArray();
  return Object.assign({}, runs[0], { lastGood: good[0] || null });
}

function dayOf(run, config) {
  return localDate(run.finished instanceof Date ? run.finished.getTime() : run.started.getTime(), config).toISOString().slice(0, 10);
}

function planOf(run) {
  const plan = run.plan || {};
  return { held: isArray(plan.held) ? plan.held : [], deps: isArray(plan.deps) ? plan.deps : [], clis: isArray(plan.clis) ? plan.clis : [], skills: plan.skills || null, catalogue: plan.catalogue || null };
}

function changesOf(plan) {
  const items = plan.deps.map((dep) => dep.name + " " + dep.from + " to " + dep.to);
  plan.clis.filter((cli) => cli.mode === "auto").forEach((cli) => items.push(cli.name + " " + cli.from + " to " + cli.to));
  if (plan.skills) items.push("skills " + String(plan.skills.from).slice(0, 7) + " to " + String(plan.skills.to).slice(0, 7));
  if (plan.catalogue && isArray(plan.catalogue.added) && plan.catalogue.added.length > 0) items.push("MCP tools +" + plan.catalogue.added.length);
  if (plan.catalogue && isArray(plan.catalogue.removed) && plan.catalogue.removed.length) items.push("MCP tools removed " + plan.catalogue.removed.length);
  if (plan.catalogue && isArray(plan.catalogue.changed) && plan.catalogue.changed.length) items.push("MCP schemas changed " + plan.catalogue.changed.length);
  return items;
}

function needsYou(plan) {
  const manual = plan.clis.filter((cli) => cli.mode === "manual");
  const held = plan.held.filter((item) => !manual.some((cli) => cli.name === item.name && cli.to === item.to));
  const first = held[0];
  const holds = first
    ? " Held: " + first.name + " " + first.from + " to " + first.to + (reasonText(first.reason) || " (see maintenance_runs)") + (held.length > 1 ? " and " + (held.length - 1) + " more" : "") + "."
    : "";
  if (manual.length === 0) return holds;
  const shown = manual.slice(0, LISTED).map((cli) => cli.name + " " + cli.from + " to " + cli.to + (cli.reason ? " (" + cli.reason + ")" : "")).join(", ");
  return " Needs you: " + shown + (manual.length > LISTED ? " and " + (manual.length - LISTED) + " more in maintenance_runs" : "") + "." + holds;
}

// The newest run and what it left behind, so that chat can answer what is installed and why it is held.
async function recordUpdateFacts(collections, run, config, at) {
  if (!run) return;
  const plan = planOf(run);
  const manual = plan.clis.filter((cli) => cli.mode === "manual");
  const held = plan.held.filter((item) => !manual.some((cli) => cli.name === item.name && cli.to === item.to));
  const line = (item, whose) => item.name + " " + item.from + " installed, " + item.to + " available" + whose + (item.reason ? ": " + item.reason : "");
  const lines = ["last run " + dayOf(run, config) + ": " + (run.outcome === "red" ? "failed at " + run.failedStep : run.outcome)];
  if (run.lastGood) lines.push("last run that worked: " + dayOf(run.lastGood, config));
  await recordFacts(collections, "updates", at, lines.concat(held.map((item) => line(item, "")), manual.map((cli) => line(cli, ", yours to move"))));
}

function greenLine(run, config, at) {
  if (at - (run.finished || run.started).getTime() > OVERDUE_MS) {
    return "Weekly update: no run since " + dayOf(run, config) + ". If you did not turn it off, run `systemctl --user list-timers mongodbot-update.timer` on its machine.";
  }
  const plan = planOf(run);
  const head = "Last update, " + dayOf(run, config) + ": green";
  const manual = needsYou(plan);
  if (!run.applied) return head + (manual ? ", nothing to apply." + manual : ", nothing newer.");
  const items = changesOf(plan);
  const shown = items.slice(0, LISTED).join(", ") + (items.length > LISTED ? " and " + (items.length - LISTED) + " more" : "");
  return head + ". Changed " + shown + "." + manual;
}

const REASON_CHARS = 150;

// A suite's failure text is a dump of many lines; only a short one-line reason is worth the owner's morning.
function reasonText(reason) {
  return typeof reason === "string" && reason !== "" && reason.length <= REASON_CHARS && !/[\n|]/.test(reason) ? " (" + reason + ")" : "";
}

function redLine(run, config, localRunner) {
  const failed = "Weekly update: the update of " + dayOf(run, config) + " failed at " + run.failedStep + reasonText(run.reason);
  if (run.rollback && run.rollback.ok === false) {
    const folder = localRunner ? "maintenance/ in the runner's directory (MONGODBOT_LOCAL_DIR)" : ".local-run/maintenance";
    return failed + " and the rollback failed at " + run.rollback.failedStep + reasonText(run.rollback.reason) + ", so MongoDBot may be down. Fix: restore from the newest folder in " + folder + " and restart mongodbot-runner.";
  }
  const state = run.rollback
    ? " and was rolled back, so the old versions run."
    : run.applied
      ? " after changes were applied, without rolling them back, so the new versions may be running."
      : ", before anything changed.";
  const good = run.lastGood ? " The last update that worked was on " + dayOf(run.lastGood, config) + "." : "";
  return failed + state + good + " Read the reason in maintenance_runs, fix it, then run the update again.";
}

module.exports = { readLastUpdate, recordUpdateFacts, greenLine, redLine };
