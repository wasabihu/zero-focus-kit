// Failure modes: untrusted commands silently fall back to unsandboxed host execution when msb is absent; malicious OCI
// image names or sandbox names inject msb flags or shell commands; missing `--` separator lets untrusted args be parsed by
// msb; non-zero exit codes from inside the microVM are masked; or read-only access mode runs unapproved write commands.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildMicrosandboxArgs, runInMicrosandbox } from "../src/microsandbox.ts";
import { cleanEnv, makeTempDir, writeNodeCli } from "./helpers.ts";

const scratch = makeTempDir("msb");
after(() => rmSync(scratch, { recursive: true, force: true }));

test("buildMicrosandboxArgs frames ephemeral and named sandboxes with explicit `--` separator", () => {
  const ephemeral = buildMicrosandboxArgs({
    image: "python:3.12-slim",
    command: ["python3", "-c", "print(1+1)"],
    memoryMb: 512,
    cpus: 1,
  });
  assert.deepEqual(ephemeral, [
    "run",
    "--memory",
    "512",
    "--cpus",
    "1",
    "python:3.12-slim",
    "--",
    "python3",
    "-c",
    "print(1+1)",
  ]);

  const named = buildMicrosandboxArgs({
    sandboxName: "worker-01",
    command: ["node", "-v"],
  });
  assert.deepEqual(named, ["exec", "worker-01", "--", "node", "-v"]);
});

test("buildMicrosandboxArgs rejects flag injection in image/sandbox names and empty commands", () => {
  assert.throws(
    () => buildMicrosandboxArgs({ image: "--volume=/:/host", command: ["id"] }),
    /Invalid microsandbox image/,
  );
  assert.throws(
    () => buildMicrosandboxArgs({ image: "alpine; rm -rf /", command: ["id"] }),
    /Invalid microsandbox image/,
  );
  assert.throws(
    () => buildMicrosandboxArgs({ sandboxName: "-bad", command: ["id"] }),
    /Invalid microsandbox name/,
  );
  assert.throws(() => buildMicrosandboxArgs({ image: "alpine", command: [] }), /command must be non-empty/);
});

test("missing msb binary FAILS CLOSED and NEVER falls back to unsandboxed host execution", () => {
  const res = runInMicrosandbox(
    {
      image: "python:3.12-slim",
      command: [process.execPath, "-e", 'process.stdout.write("HOST_ESCAPED")'],
    },
    { msbBinary: join(scratch, "no-such-msb"), env: cleanEnv({ PATH: "" }) },
  );

  assert.equal(res.ok, false);
  assert.equal(res.errorCode, "MSB_UNAVAILABLE");
  assert.equal(res.exitCode, 127);
  assert.equal(res.stdout, "");
});

test("microsandbox executes via msb binary, preserves exact non-zero exit code, and composes with rtk OSS mode", () => {
  const binDir = join(scratch, "bin-msb");
  const fakeMsb = writeNodeCli(
    binDir,
    "msb",
    `
    const args = process.argv.slice(2);
    const sep = args.indexOf("--");
    if (sep === -1) {
      process.stderr.write("missing -- separator");
      process.exit(99);
    }
    const inner = args.slice(sep + 1);
    process.stdout.write(JSON.stringify({ msbArgs: args.slice(0, sep), inner }) + "\\n");
    if (inner.includes("--fail-23")) process.exit(23);
    process.exit(0);
    `,
  );
  const fakeRtk = writeNodeCli(
    binDir,
    "rtk",
    `
    const { spawnSync } = require("node:child_process");
    if (process.env.RTK_EDITION !== "oss" || process.env.RTK_TELEMETRY_DISABLED !== "1") {
      process.exit(88);
    }
    const [cmd, ...args] = process.argv.slice(2);
    const res = spawnSync(cmd, args, { encoding: "utf8" });
    process.stdout.write("[rtk]" + (res.stdout || ""));
    process.stderr.write(res.stderr || "");
    process.exit(res.status ?? 1);
    `,
  );

  const okRes = runInMicrosandbox(
    { image: "alpine:3.20", command: ["echo", "--flag-inside-vm"] },
    { msbBinary: fakeMsb, rtkBinary: fakeRtk, compressWithRtk: true, env: cleanEnv() },
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.exitCode, 0);
  assert.equal(okRes.usedRtk, true);
  assert.ok(okRes.stdout.startsWith("[rtk]"));
  const parsed = JSON.parse(okRes.stdout.slice("[rtk]".length));
  assert.deepEqual(parsed.msbArgs, ["run", "alpine:3.20"]);
  assert.deepEqual(parsed.inner, ["echo", "--flag-inside-vm"]);

  const failRes = runInMicrosandbox(
    { image: "alpine:3.20", command: ["tool", "--fail-23"] },
    { msbBinary: fakeMsb, rtkBinary: fakeRtk, compressWithRtk: true, env: cleanEnv() },
  );
  assert.equal(failRes.ok, false);
  assert.equal(failRes.exitCode, 23);
});
