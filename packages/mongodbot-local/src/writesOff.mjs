import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

// Files in the runner directory through which the stack's start and the health check reach the running runner. Only the
// runner writes trust-state.json, so another process leaves its notice here for the runner to queue.
export const WRITES_OFF_FILE = "writes-off";
const INBOX = "notice-inbox";

export function postNotice(runnerDir, cause, text) {
  const dir = path.join(runnerDir, INBOX);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, createHash("sha256").update(cause).digest("hex") + ".json");
  writeFileSync(file + ".tmp", JSON.stringify({ cause, text }) + "\n", { mode: 0o600 });
  renameSync(file + ".tmp", file);
}

function inboxFiles(runnerDir) {
  const dir = path.join(runnerDir, INBOX);
  try {
    return readdirSync(dir).filter((entry) => entry.endsWith(".json")).map((name) => path.join(dir, name));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

// What waits there for the runner, left in place: the runner may take a file while this reads.
export function waitingNotices(runnerDir) {
  return inboxFiles(runnerDir).flatMap((file) => {
    try {
      return [JSON.parse(readFileSync(file, "utf8"))];
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  });
}

// The runner's queue keeps one notice per cause, so a notice posted again is not told again.
export function takeNotices(runnerDir, trust) {
  for (const file of inboxFiles(runnerDir)) {
    const { cause, text } = JSON.parse(readFileSync(file, "utf8"));
    trust.notice(cause, text);
    rmSync(file, { force: true });
  }
}

export function writesOffReason(runnerDir) {
  try {
    return readFileSync(path.join(runnerDir, WRITES_OFF_FILE), "utf8").trim() || "no reason was recorded";
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// Stays off until the owner removes the file: a container that mounted the checkout could have changed the code in it,
// and putting the mount right does not put that back.
export function turnWritesOff(runnerDir, reason, now = new Date(), advice = "A container that could write MongoDBot's checkout could have changed the code your computer runs, so check or replace the checkout, start the stack with `pnpm run local:stack`") {
  mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
  const file = path.join(runnerDir, WRITES_OFF_FILE);
  try {
    writeFileSync(file, reason + "\n", { flag: "wx", mode: 0o600, flush: true });
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
  postNotice(
    runnerDir,
    "writes_off:" + now.toISOString(),
    "Runner notice: MongoDBot turned writes off, because " +
      reason.replace(/\.$/, "") +
      ". " +
      advice +
      ", then delete " +
      file +
      " to allow writes again."
  );
  return true;
}

// Every execution starts with the owner's Approve, so that is where writes are stopped. `now` may look at the stack;
// `shown` is what the page's banner reads without waiting.
export function guardWrites(gate, { now, shown }) {
  const off = (reason) => "Writes are off. " + reason;
  return {
    ...gate,
    get warning() {
      const reason = shown();
      return reason ? off(reason) : gate.warning;
    },
    get off() {
      const reason = shown();
      return reason ? off(reason) : gate.off;
    },
    async approve(id, digest) {
      const reason = await now();
      if (reason) return { ok: false, code: "writes_off", message: "Not run: writes are off. " + reason };
      return gate.approve(id, digest);
    },
  };
}

// A message to the owner's real chat. false when the bot did not take it.
export const telegramSender = (token, chatId) => async (text) => {
  const answer = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chatId, text }), signal: AbortSignal.timeout(15000) });
  return answer.ok;
};
