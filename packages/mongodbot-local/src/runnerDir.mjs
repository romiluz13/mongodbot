import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

// The runner's directory (values, secrets, state). evals/run.mjs finds the chat page's key through the same rule.
export const localDir = (env) => env.MONGODBOT_LOCAL_DIR || path.join(env.HOME ?? "", ".mongodbot");
export const CHAT_URL_FILE = "chat-url";
// Written by pnpm run local:stop and removed by the next start: while it is there, the health check starts nothing.
export const STOPPED_FILE = "stopped-by-owner";
// The user service the running runner belongs to, if it was started by one.
export const UNIT_FILE = "runner.unit";

export function writeChatUrl(dir, url) {
  const file = path.join(dir, CHAT_URL_FILE);
  // The mode applies only to a file this write creates, so an older file is removed first.
  rmSync(file, { force: true });
  writeFileSync(file, url + "\n", { flag: "wx", mode: 0o600 });
  return file;
}

export function readPageToken(file) {
  const token = /#token=([A-Za-z0-9_-]+)/.exec(readFileSync(file, "utf8"))?.[1];
  if (!token) throw new Error(file + " holds no key: start the runner again to write it");
  return token;
}

export const PID_FILE_NAME = "runner.pid";

export const startTimeOf = (pid) => {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
};

// After a crash or a reboot a record stays, and its pid may belong to another process by now.
export function sameProcessRuns({ pid, startedAt }) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const found = startTimeOf(pid);
  return found !== null && found !== "" && (startedAt === undefined || found === startedAt);
}
