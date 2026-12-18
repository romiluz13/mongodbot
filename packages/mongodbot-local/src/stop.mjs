import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { LOCAL_DIR } from "./config.mjs";
import { STOPPED_FILE, UNIT_FILE } from "./runnerDir.mjs";

const PID_FILE = path.join(LOCAL_DIR, "runner.pid");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Stops the runner by the exact pid it wrote at start. The pid file also holds the process start time, so a pid that
// the system has since given to another process is recognised and left alone.
const startedAt = (pid) => {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};
// First, so that the health check starts nothing from here on.
mkdirSync(LOCAL_DIR, { recursive: true, mode: 0o700 });
writeFileSync(path.join(LOCAL_DIR, STOPPED_FILE), new Date().toISOString() + "\n", { mode: 0o600 });

// A runner its service started is stopped through systemd: Restart=always would start one that only exited again.
const unitFile = path.join(LOCAL_DIR, UNIT_FILE);
if (existsSync(unitFile)) {
  const unit = readFileSync(unitFile, "utf8").trim();
  try {
    execFileSync("systemctl", ["--user", "stop", unit], { stdio: "ignore", timeout: 90000 });
    rmSync(unitFile, { force: true });
    process.stdout.write("the runner service " + unit + " is stopped and stays stopped; start it again with systemctl --user start " + unit + "\n");
    process.exit(0);
  } catch {
    process.stdout.write("systemd did not stop " + unit + "; stopping the runner by its pid\n");
  }
}

if (!existsSync(PID_FILE)) {
  process.stdout.write("the runner is not running (no pid file)\n");
  process.exit(0);
}
let record = {};
try {
  record = JSON.parse(readFileSync(PID_FILE, "utf8"));
} catch {}
const pid = record.pid;
if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) {
  rmSync(PID_FILE, { force: true });
  process.stdout.write("the runner was not running; removed the stale pid file\n");
  process.exit(0);
}
if (startedAt(pid) !== record.startedAt) {
  rmSync(PID_FILE, { force: true });
  process.stdout.write("pid " + pid + " now belongs to another process; the runner was not running; removed the stale pid file\n");
  process.exit(0);
}
process.kill(pid, "SIGTERM");
for (let waited = 0; waited < 15000 && alive(pid); waited += 250) await sleep(250);
if (alive(pid)) process.kill(pid, "SIGKILL");
rmSync(PID_FILE, { force: true });
process.stdout.write("the runner (pid " + pid + ") is stopped\n");
