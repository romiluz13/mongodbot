"use strict";

const { localDate } = require("./gateCore");
const { isArray } = require("./gateShared");

const LISTED = 3;

// The weekly update job (packages/mongodbot-local/src/autoUpdate.mjs) writes one document per run to maintenance_runs.
// A dry run is not an update, so the brief reads the newest run that is not one.
async function readLastUpdate(collections) {
  const runs = await collections.maintenanceRuns.find({ outcome: { $ne: "dry-run" } }).sort({ finished: -1 }).limit(1).toArray();
  return runs.length === 0 ? null : runs[0];
}

function dayOf(run, config) {
  return localDate(run.finished instanceof Date ? run.finished.getTime() : run.started.getTime(), config).toISOString().slice(0, 10);
}

function planOf(run) {
  const plan = run.plan || {};
  return { deps: isArray(plan.deps) ? plan.deps : [], clis: isArray(plan.clis) ? plan.clis : [], skills: plan.skills || null, catalogue: plan.catalogue || null };
}

function changesOf(plan) {
  const items = plan.deps.map((dep) => dep.name + " " + dep.from + " to " + dep.to);
  plan.clis.filter((cli) => cli.mode === "auto").forEach((cli) => items.push(cli.name + " " + cli.from + " to " + cli.to));
  if (plan.skills) items.push("skills " + String(plan.skills.from).slice(0, 7) + " to " + String(plan.skills.to).slice(0, 7));
  if (plan.catalogue && isArray(plan.catalogue.added) && plan.catalogue.added.length > 0) items.push("MCP tools +" + plan.catalogue.added.length);
  return items;
}

function needsYou(plan) {
  const manual = plan.clis.filter((cli) => cli.mode === "manual");
  if (manual.length === 0) return "";
  const shown = manual.slice(0, LISTED).map((cli) => cli.name + " " + cli.from + " to " + cli.to + (cli.reason ? " (" + cli.reason + ")" : "")).join(", ");
  return " Needs you: " + shown + (manual.length > LISTED ? " and " + (manual.length - LISTED) + " more in maintenance_runs" : "") + ".";
}

function greenLine(run, config) {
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
  return failed + state + " Read the reason in maintenance_runs, fix it, then run the update again.";
}

module.exports = { readLastUpdate, greenLine, redLine };
