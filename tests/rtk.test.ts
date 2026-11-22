// Failure modes: rtk runs without RTK_EDITION=oss or with telemetry enabled; non-zero exit codes from underlying commands
// are masked as 0 or 1; machine-parsed JSON output gets altered when raw bypass mode is enabled; missing rtk binary crashes
// instead of falling back safely to direct execution; or arguments with shell metacharacters are interpreted by a shell.
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildRtkInvocation, findExecutableOnPath, runWithRtk } from "../src/rtk.ts";
import { cleanEnv, makeTempDir, writeNodeCli } from "./helpers.ts";

const scratch = makeTempDir("rtk");
after(() => rmSync(scratch, { recursive: true, force: true }));

test("rtk enforces RTK_EDITION=oss and disables telemetry while compressing stdout", () => {
  const binDir = join(scratch, "bin-compress");
  const fakeRtk = writeNodeCli(
    binDir,
    "rtk",
    `
    const { spawnSync } = require("node:child_process");
    if (process.env.RTK_EDITION !== "oss") {
      process.stderr.write("missing RTK_EDITION=oss");
      process.exit(91);
    }
    if (process.env.RTK_TELEMETRY_DISABLED !== "1" || process.env.DO_NOT_TRACK !== "1") {
      process.stderr.write("telemetry not disabled");
      process.exit(92);
    }
    const [cmd, ...args] = process.argv.slice(2);
    const res = spawnSync(cmd, args, { encoding: "utf8" });
    const lines = (res.stdout || "").trim().split("\\n").filter(Boolean);
    process.stdout.write("[rtk-oss compressed " + lines.length + " lines]\\n");
    if (res.stderr) process.stderr.write(res.stderr);
    process.exit(res.status ?? 1);
    `,
  );

  const res = runWithRtk([process.execPath, "-e", 'for (let i=0;i<20;i++) console.log("verbose-line-" + i)'], {
    rtkBinary: fakeRtk,
    env: cleanEnv(),
  });

  assert.equal(res.exitCode, 0, res.stderr);
  assert.equal(res.usedRtk, true);
  assert.equal(res.fallbackReason, null);
  assert.equal(res.stdout.trim(), "[rtk-oss compressed 20 lines]");
  assert.equal(res.envPolicy.RTK_EDITION, "oss");
  assert.equal(res.envPolicy.RTK_TELEMETRY_DISABLED, "1");
  assert.equal(res.envPolicy.DO_NOT_TRACK, "1");
});

test("rtk preserves exact non-zero exit codes (e.g. 42) on command failure", () => {
  const binDir = join(scratch, "bin-exit");
  const fakeRtk = writeNodeCli(
    binDir,
    "rtk",
    `
    const { spawnSync } = require("node:child_process");
    const [cmd, ...args] = process.argv.slice(2);
    const res = spawnSync(cmd, args, { encoding: "utf8" });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    process.exit(res.status ?? 1);
    `,
  );

  const res = runWithRtk([process.execPath, "-e", 'console.error("fatal check"); process.exit(42)'], {
    rtkBinary: fakeRtk,
    env: cleanEnv(),
  });

  assert.equal(res.exitCode, 42);
  assert.equal(res.usedRtk, true);
  assert.match(res.stderr, /fatal check/);
});

test("raw bypass mode skips rtk so machine-parsed JSON stays byte-exact and sets RTK_DISABLED=1", () => {
  const binDir = join(scratch, "bin-raw");
  const poisonRtk = writeNodeCli(
    binDir,
    "rtk",
    `
    process.stdout.write("CORRUPTED NOT JSON");
    process.exit(0);
    `,
  );

  const res = runWithRtk(
    [
      process.execPath,
      "-e",
      'process.stdout.write(JSON.stringify({ ok: true, disabled: process.env.RTK_DISABLED }))',
    ],
    { rtkBinary: poisonRtk, raw: true, env: cleanEnv() },
  );

  assert.equal(res.exitCode, 0);
  assert.equal(res.usedRtk, false);
  assert.equal(res.fallbackReason, "bypass");
  assert.deepEqual(JSON.parse(res.stdout), { ok: true, disabled: "1" });
});

test("missing rtk binary falls back cleanly to direct execution and preserves exit code", () => {
  const missingRtk = join(scratch, "does-not-exist-rtk");
  const okRes = runWithRtk([process.execPath, "-e", 'process.stdout.write("direct-ok")'], {
    rtkBinary: missingRtk,
    env: cleanEnv({ PATH: "" }),
  });
  assert.equal(okRes.exitCode, 0);
  assert.equal(okRes.usedRtk, false);
  assert.equal(okRes.fallbackReason, "rtk_unavailable");
  assert.equal(okRes.stdout, "direct-ok");

  const failRes = runWithRtk([process.execPath, "-e", "process.exit(17)"], {
    rtkBinary: missingRtk,
    env: cleanEnv({ PATH: "" }),
  });
  assert.equal(failRes.exitCode, 17);
  assert.equal(failRes.usedRtk, false);
});

test("arguments with shell metacharacters are passed via strict argv and never evaluated by a shell", () => {
  const markerFile = join(scratch, "should-not-exist");
  const payload = `hello $(touch ${markerFile}); echo pwned`;
  const plan = buildRtkInvocation([process.execPath, "-e", "process.stdout.write(process.argv[1])", payload], {
    raw: true,
  });
  assert.equal(plan.file, process.execPath);

  const res = runWithRtk([process.execPath, "-e", "process.stdout.write(process.argv[1])", payload], {
    raw: true,
    env: cleanEnv(),
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.stdout, payload);
  assert.equal(existsSync(markerFile), false, "shell metacharacter MUST NOT execute");
});

const realRtk = findExecutableOnPath("rtk");

test(
  "real installed rtk binary runs in OSS mode without telemetry and preserves exact non-zero exit code 42",
  { skip: !realRtk && "rtk binary not installed on PATH" },
  () => {
    const res = runWithRtk([process.execPath, "-e", 'console.error("real-rtk-err"); process.exit(42)'], {
      rtkBinary: realRtk!,
      env: cleanEnv(),
    });
    assert.equal(res.usedRtk, true);
    assert.equal(res.exitCode, 42);
    assert.equal(res.envPolicy.RTK_EDITION, "oss");
    assert.equal(res.envPolicy.RTK_TELEMETRY_DISABLED, "1");
  },
);
