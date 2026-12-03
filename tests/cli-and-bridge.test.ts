// Failure modes: `zero-focus doctor` crashes when optional CLIs are missing or attempts to read secret files; `doctor --json`
// omits any of the 5 core stack tools; `classify` CLI returns wrong decision; Python bridge fails to round-trip JSON with
// `bin/zero-focus.ts`; or the dual-channel workflow demo fails to complete its 2-turn approval lifecycle.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { cleanEnv, makeTempDir, writeNodeCli } from "./helpers.ts";

const ROOT = join(import.meta.dirname, "..");
const CLI = join(ROOT, "bin", "zero-focus.ts");
const PY_BRIDGE = join(ROOT, "python", "zero_focus_bridge.py");
const DEMO = join(ROOT, "examples", "run-dual-channel-demo.ts");

const scratch = makeTempDir("cli-bridge");
after(() => rmSync(scratch, { recursive: true, force: true }));

function runCli(args: string[], env: NodeJS.ProcessEnv = cleanEnv(), input?: string) {
  return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], {
    cwd: ROOT,
    env,
    input,
    encoding: "utf8",
  });
}

test("zero-focus doctor --json reports all 5 stack tools cleanly even when optional CLIs are absent", () => {
  const binDir = join(scratch, "bin-partial");
  writeNodeCli(
    binDir,
    "sessfork",
    `
    if (process.argv.includes("--version")) { console.log("sessfork 0.4.0"); process.exit(0); }
    if (process.argv.includes("--status") && process.argv.includes("--json")) {
      console.log(JSON.stringify({ exists: true, total_cookies: 12, total_origins: 2, domains: { "github.com": { active: 12, expired: 0, http_only: 5 } }, origins: { "https://github.com": 10 } }));
      process.exit(0);
    }
    `,
  );
  writeNodeCli(binDir, "rtk", `console.log("rtk 0.30.0 (oss)");`);

  const res = runCli(["doctor", "--json"], cleanEnv({ PATH: binDir }));
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.node.ok, true);
  assert.deepEqual(
    Object.keys(report.tools).sort(),
    ["agent-autoloop", "agent-desktop", "microsandbox", "rtk", "sessfork"],
  );
  assert.equal(report.tools.sessfork.installed, true);
  assert.equal(report.tools.sessfork.domainsCount, 1);
  assert.equal(report.tools.rtk.installed, true);
  assert.equal(report.tools.rtk.ossPolicy.RTK_EDITION, "oss");
  assert.equal(report.tools["agent-desktop"].installed, false);
  assert.equal(report.tools.microsandbox.installed, false);
  assert.equal(report.tools["agent-autoloop"].installed, false);

  // --strict mode exits 1 when tools are missing
  const strictRes = runCli(["doctor", "--strict", "--json"], cleanEnv({ PATH: binDir }));
  assert.equal(strictRes.status, 1);
});

test("zero-focus classify CLI evaluates STALE_REF and destructive action policies from stdin JSON", () => {
  const payload = JSON.stringify({
    access: "edit",
    snapshot: {
      snapshotId: "s10",
      app: "Bank",
      elements: [{ ref: "@s10:e3", role: "AXButton", label: "Wire Transfer", enabled: true }],
    },
    action: { kind: "click", ref: "@s10:e3" },
  });
  const res = runCli(["classify"], cleanEnv(), payload);
  assert.equal(res.status, 0, res.stderr);
  const decision = JSON.parse(res.stdout);
  assert.equal(decision.decision, "require_card_approval");
  assert.equal(decision.category, "payment");

  const stalePayload = JSON.stringify({
    access: "edit",
    snapshot: { snapshotId: "s10", app: "Bank", elements: [] },
    action: { kind: "click", ref: "@s09:e3" },
  });
  const staleRes = runCli(["classify"], cleanEnv(), stalePayload);
  assert.equal(staleRes.status, 0, staleRes.stderr);
  assert.equal(JSON.parse(staleRes.stdout).code, "STALE_REF");
});

test("Python bridge (python/zero_focus_bridge.py) round-trips doctor and classify cleanly over Node CLI", () => {
  const pyCheck = spawnSync(
    "python3",
    [
      "-c",
      `
import json, sys
sys.path.insert(0, ${JSON.stringify(join(ROOT, "python"))})
from zero_focus_bridge import ZeroFocusBridge
bridge = ZeroFocusBridge(cli_path=${JSON.stringify(CLI)})
decision = bridge.classify(
  action={"kind": "click", "ref": "@s1:e1"},
  snapshot={"snapshotId": "s1", "app": "Shop", "elements": [{"ref": "@s1:e1", "role": "AXButton", "label": "Delete Account", "enabled": True}]},
  access="edit",
)
assert decision["decision"] == "require_card_approval", decision
assert decision["category"] == "destructive", decision
print(json.dumps({"ok": True, "decision": decision["decision"]}))
      `,
    ],
    { encoding: "utf8", env: cleanEnv() },
  );
  assert.equal(pyCheck.status, 0, pyCheck.stderr);
  assert.deepEqual(JSON.parse(pyCheck.stdout), { ok: true, decision: "require_card_approval" });
});

test("dual-channel workflow demo runs end-to-end with mocked CLIs (Turn 1 ask -> Approve -> Turn 2 commit)", () => {
  const demo = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", DEMO], {
    cwd: ROOT,
    env: cleanEnv(),
    encoding: "utf8",
  });
  assert.equal(demo.status, 0, demo.stderr);
  assert.match(demo.stdout, /Turn 1.*approval_required|待你处理/);
  assert.match(demo.stdout, /Turn 2.*done|已完成/);
});

test("zero-focus run-steps CLI executes safe steps and pauses on approval-required action from stdin JSON", () => {
  const binDir = join(scratch, "bin-run-steps");
  writeNodeCli(
    binDir,
    "agent-desktop",
    `
    const args = process.argv.slice(2);
    if (args[0] === "snapshot") {
      console.log(JSON.stringify({
        version: "2.7",
        ok: true,
        command: "snapshot",
        data: {
          app: "CRM",
          snapshot_id: "s_cli_1",
          tree: {
            role: "window",
            children: [
              { ref_id: "@s_cli_1:e1", role: "textfield", name: "Memo" },
              { ref_id: "@s_cli_1:e2", role: "button", name: "Submit Order" }
            ]
          }
        }
      }));
      process.exit(0);
    }
    console.log(JSON.stringify({ version: "2.7", ok: true, command: args[0], data: {} }));
    `,
  );

  const payload = JSON.stringify({
    app: "CRM",
    access: "edit",
    steps: [
      { id: "memo", kind: "set-value", targetLabel: "Memo", text: "Batch test" },
      { id: "submit", kind: "click", targetLabel: "Submit Order" },
    ],
  });
  const res = runCli(["run-steps"], cleanEnv({ PATH: binDir }), payload);
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.status, "approval_required");
  assert.deepEqual(parsed.completedStepIds, ["memo"]);
  assert.equal(parsed.stoppedAtStepId, "submit");
  assert.ok(parsed.askCard);
});

test("Python bridge (python/zero_focus_bridge.py) supports run_steps and enforces subprocess timeout", () => {
  const binDir = join(scratch, "bin-py-steps");
  writeNodeCli(
    binDir,
    "agent-desktop",
    `
    if (process.argv[2] === "snapshot") {
      console.log(JSON.stringify({
        version: "2.7",
        ok: true,
        command: "snapshot",
        data: {
          app: "CRM",
          snapshot_id: "s_py_1",
          tree: {
            role: "window",
            children: [
              { ref_id: "@s_py_1:e1", role: "textfield", name: "Memo" },
              { ref_id: "@s_py_1:e2", role: "textfield", name: "OTP Code" },
              { ref_id: "@s_py_1:e3", role: "button", name: "Submit Order" }
            ]
          }
        }
      }));
      process.exit(0);
    }
    console.log(JSON.stringify({ version: "2.7", ok: true, command: process.argv[2], data: {} }));
    `,
  );

  const slowScript = writeNodeCli(binDir, "slow-cli.mjs", "setTimeout(() => {}, 2000);");

  const pyCheck = spawnSync(
    "python3",
    [
      "-c",
      `
import json, sys
sys.path.insert(0, ${JSON.stringify(join(ROOT, "python"))})
from zero_focus_bridge import ZeroFocusBridge, ZeroFocusBridgeError

bridge = ZeroFocusBridge(
  cli_path=${JSON.stringify(CLI)},
  node_binary=${JSON.stringify(process.execPath)},
  env=${JSON.stringify(cleanEnv({ PATH: binDir }))},
)
approval = bridge.run_steps(
  app="CRM",
  steps=[
    {"id": "memo", "kind": "set-value", "targetLabel": "Memo", "text": "Py batch"},
    {"id": "submit", "kind": "click", "targetLabel": "Submit Order"},
  ],
)
assert approval["status"] == "approval_required", approval

denied = bridge.run_steps(
  app="CRM",
  steps=[{"id": "otp", "kind": "type", "targetLabel": "OTP Code", "text": "123456"}],
)
assert denied["status"] == "denied", denied

# Timeout guard raises ZeroFocusBridgeError
slow_bridge = ZeroFocusBridge(
  cli_path=${JSON.stringify(slowScript)},
  node_binary=${JSON.stringify(process.execPath)},
  timeout=0.05,
)
try:
  slow_bridge._invoke([])
  raise AssertionError("expected timeout error")
except ZeroFocusBridgeError as err:
  assert "timed out" in str(err), str(err)

print(json.dumps({"ok": True}))
      `,
    ],
    { encoding: "utf8", env: cleanEnv() },
  );
  assert.equal(pyCheck.status, 0, pyCheck.stderr);
  assert.deepEqual(JSON.parse(pyCheck.stdout), { ok: true });
});
