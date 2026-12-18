// The move and restore scripts of docs/operating.md, run as written in a folder of their own with systemctl, docker,
// node and pnpm stood in for: the weekly update timer ends as the owner had it.
import "./test-guard.cjs";

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const page = readFileSync(path.resolve(import.meta.dirname, "../docs/operating.md"), "utf8");
const [move, restore] = [...page.slice(page.indexOf("## Moving an install")).matchAll(/```bash\n(#!\/bin\/bash\n[\s\S]*?)\n```/g)].map((found) => found[1]);
const skip = process.platform === "linux" ? false : "the scripts need Linux (bash 4, GNU stat)";

const STUBS = {
  // `is-enabled` answers from the file, and `enable` and `disable` change it, as the real one would.
  systemctl: `echo "$*" >> "$FIXTURE/systemctl.log"
case "$2" in
  cat) [ ! -e "$FIXTURE/no-health" ] || case "$3" in mongodbot-health.timer) exit 1 ;; esac ;;
  is-enabled) cat "$FIXTURE/update-timer"; grep -qx enabled "$FIXTURE/update-timer" ;;
  enable|disable)
    if [ "$2" = disable ] && [ -e "$FIXTURE/no-health" ]; then case "$*" in *mongodbot-health.timer*) exit 1 ;; esac; fi
    case "$*" in *mongodbot-update.timer*) echo "\${2}d" > "$FIXTURE/update-timer" ;; esac ;;
  show) echo inactive ;;
esac`,
  docker: `case "$1 $2" in
  "ps -a") echo a1-mongodb-1 ;;
  "cp a1-mongodb-1:/data") [ ! -e "$FIXTURE/copy-fails" ] && tar -C "$FIXTURE/volume" -cf - data ;;
  "cp --archive") cat > /dev/null ;;
  "inspect --format") echo image ;;
esac`,
  node: "exit 0",
  pnpm: "exit 0",
};

function fixture(timer) {
  const dir = mkdtempSync(path.join(tmpdir(), "operating-"));
  const put = (file, text) => (mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }), writeFileSync(path.join(dir, file), text));
  for (const [name, body] of Object.entries(STUBS)) {
    put("bin/" + name, "#!/bin/sh\n" + body + "\n");
    chmodSync(path.join(dir, "bin", name), 0o755);
  }
  put("update-timer", timer + "\n");
  put("volume/data/db/WiredTiger", "x");
  mkdirSync(path.join(dir, "volume/data/configdb"));
  put("live/project-config.yaml", "a: 1\n");
  put("live.new/project-config.yaml", "a: 1\n");
  put("live.new/agents/a1/agent.yaml", "name: a1\n");
  const env = { PATH: path.join(dir, "bin") + ":/usr/bin:/bin", HOME: dir, FIXTURE: dir, LIVE: path.join(dir, "live"), NEW: path.join(dir, "live.new"), AGENT: "a1", VALUES: path.join(dir, "values"), BACKUP: path.join(dir, "backup.tar"), UNIT_DIR: path.join(dir, "units") };
  const run = (script) => spawnSync("bash", ["-c", script], { env, encoding: "utf8", timeout: 30000 });
  const enabled = () => readFileSync(path.join(dir, "systemctl.log"), "utf8").split("\n").filter((line) => line.startsWith("--user enable")).join(" ");
  const timerNow = () => readFileSync(path.join(dir, "update-timer"), "utf8").trim();
  return { dir, put, env, run, enabled, timerNow };
}

for (const [timer, after] of [["enabled", "enabled"], ["disabled", "disabled"]]) {
  test("moving, then restoring, leaves the weekly update " + timer + " as it was", { skip }, () => {
    const f = fixture(timer);
    const moved = f.run(move);
    assert.strictEqual(moved.status, 0, moved.stdout + moved.stderr);
    assert.strictEqual(f.timerNow(), after);
    assert.match(f.enabled(), /mongodbot-health\.timer/);
    assert.strictEqual(/mongodbot-update\.timer/.test(f.enabled()), timer === "enabled", f.enabled());
    const restored = f.run(restore);
    assert.strictEqual(restored.status, 0, restored.stdout + restored.stderr);
    assert.strictEqual(f.timerNow(), after);
    assert.ok(!existsSync(f.env.BACKUP + ".update-timer"), "the note of the timer is left behind");
  });
}

test("a move that stopped after the schedules were off, and is run again, still turns the weekly update back on", { skip }, () => {
  const f = fixture("enabled");
  f.put("copy-fails", "");
  assert.notStrictEqual(f.run(move).status, 0);
  assert.strictEqual(f.timerNow(), "disabled");
  spawnSync("mv", [path.join(f.dir, "copy-fails"), path.join(f.dir, "copy-worked")]);
  const again = f.run(move);
  assert.strictEqual(again.status, 0, again.stdout + again.stderr);
  assert.strictEqual(f.timerNow(), "enabled");
});

test("an install made before the health timer existed moves too", { skip }, () => {
  const f = fixture("enabled");
  f.put("no-health", "");
  const moved = f.run(move);
  assert.strictEqual(moved.status, 0, moved.stdout + moved.stderr);
  assert.strictEqual(f.timerNow(), "enabled");
});
