"use strict";

const { readPages } = require("./securityDetectors");
const { localStamp } = require("./zoneTime");

const DAY_MS = 24 * 60 * 60 * 1000;
const WARN_DAYS = 14;
const CRITICAL_DAYS = 3;
// The days left at which an open warning is told again.
const STEPS = [1, CRITICAL_DAYS, 7, WARN_DAYS];

function candidateOf(kind, id, name, secrets, config, at) {
  const dates = (secrets || []).map((secret) => Date.parse(secret.expiresAt)).filter((date) => !isNaN(date)).sort((a, b) => a - b);
  if (dates.length === 0) return null;
  // Something may still sign in with an older secret, so a newer one does not silence its warning.
  const latest = dates[dates.length - 1];
  const older = latest - at > WARN_DAYS * DAY_MS ? dates.slice(0, -1).find((date) => date > at) : undefined;
  const expires = older !== undefined ? older : latest;
  if (expires - at > WARN_DAYS * DAY_MS) return null;
  const left = expires - at;
  const step = left <= 0 ? "expired" : STEPS.find((days) => left <= days * DAY_MS) + "d";
  const subject = (kind === "mcp" ? "MCP configuration " : "service account ") + String(name).replace(/\s+/g, " ");
  const when = localStamp(expires, config);
  return {
    fingerprint: "credential:" + kind + ":" + id,
    severity: left <= CRITICAL_DAYS * DAY_MS ? "critical" : "warn",
    reopensWorse: true,
    title:
      older !== undefined
        ? "An older Atlas secret of " + subject + " expires on " + when + ". A newer one exists: check that nothing still uses the older one, or revoke it in Atlas."
        : "The Atlas secret of " + subject + (left <= 0 ? " expired on " : " expires on ") + when +
          ", and whatever signs in with it stops working then. Fix: create a new secret in Atlas and put it where the old one is used, or delete the account if nothing uses it.",
    evidence: { condition: step, expiresAt: new Date(expires).toISOString() },
  };
}

async function readServiceAccounts(deps, config, state, at) {
  const { reader } = deps;
  const accounts = await readPages((pageNum) => reader.listServiceAccounts({ groupId: config.groupId, pageNum, itemsPerPage: 500 }));
  if (!accounts.ok) return accounts;
  return { ok: true, candidates: accounts.items.map((account) => candidateOf("sa", account.clientId, account.name, account.secrets, config, at)).filter(Boolean) };
}

async function readMcpConfigs(deps, config, state, at) {
  const { reader } = deps;
  const groupId = config.groupId;
  const configs = await readPages((pageNum) => reader.listMcpConfigs({ groupId, pageNum, itemsPerPage: 500 }));
  if (!configs.ok) return configs;
  const candidates = [];
  for (const entry of configs.items) {
    const secrets = await readPages((pageNum) => reader.listMcpSecrets({ groupId, mcpConfigId: entry.mcpConfigId, pageNum, itemsPerPage: 500 }));
    if (!secrets.ok) return secrets;
    candidates.push(candidateOf("mcp", entry.mcpConfigId, entry.mcpConfigName, secrets.items, config, at));
  }
  return { ok: true, candidates: candidates.filter(Boolean) };
}

// Two detectors, so that one kind Atlas refuses does not take the other's warnings with it.
const detectorOf = (name, source, read) => ({
  name,
  source,
  read,
  shouldResolve: () => () => true,
  describeResolution: () => ({ observed: "no longer about to expire" }),
});

const credentialsDetector = detectorOf("credentials", "Atlas service account expiry", readServiceAccounts);
const mcpCredentialsDetector = detectorOf("mcp_credentials", "Atlas MCP secret expiry", readMcpConfigs);

module.exports = { credentialsDetector, mcpCredentialsDetector };
