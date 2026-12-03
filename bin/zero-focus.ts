#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// Unified CLI for Zero-Focus Agent Kit (`zero-focus`).
// Subcommands: doctor, classify, preflight, run-turn, exec, --version, --help.
import { readFileSync } from "node:fs";
import { runZeroFocusTurn } from "../src/bridge.ts";
import { executeDesktopBatch } from "../src/desktop.ts";
import { formatDoctorReport, runDoctorAsync } from "../src/doctor.ts";
import { runInMicrosandbox } from "../src/microsandbox.ts";
import { classifyDesktopAction } from "../src/policy.ts";
import { runWithRtk } from "../src/rtk.ts";
import { checkSessforkPreflight } from "../src/sessfork.ts";
import type {
  AccessMode,
  AccessibilitySnapshot,
  AutoloopContext,
  DesktopAction,
  DesktopStepSpec,
  ElementFingerprint,
  WorkflowPlan,
} from "../src/types.ts";

const VERSION = "0.1.0";

function printHelp(): void {
  process.stdout.write(
    [
      "zero-focus — Zero-Focus Agent Kit CLI (zero runtime dependencies)",
      "",
      "Usage:",
      "  zero-focus doctor [--json] [--strict]              Check sessfork, agent-desktop, microsandbox, rtk, agent-autoloop",
      "  zero-focus classify < payload.json                 Classify a desktop Accessibility Tree action (allow / require_card_approval / deny)",
      "  zero-focus preflight --domain <d> [--domain ...]   Check sessfork domain readiness without reading secret files",
      "  zero-focus run-steps < batch.json                  Run a guarded desktop step batch (single snapshot + STALE_REF/policy stops)",
      "  zero-focus run-turn --plan <file> [--context <f>] [--access read|edit|full] [--json]",
      "  zero-focus exec [--raw] [--sandbox <image>] -- <cmd...>",
      "  zero-focus --version | --help",
      "",
    ].join("\n"),
  );
}

function readStdin(): string {
  return readFileSync(0, "utf8");
}

async function cmdDoctor(args: string[]): Promise<number> {
  const json = args.includes("--json");
  const strict = args.includes("--strict");
  const report = await runDoctorAsync(process.env);
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatDoctorReport(report)}\n`);
  }
  if (!report.ok) return 1;
  if (strict && !report.allToolsInstalled) return 1;
  return 0;
}

function cmdClassify(): number {
  const raw = readStdin().trim();
  if (!raw) {
    process.stderr.write("classify requires a JSON payload on stdin: { action, snapshot, access, approvedFingerprints? }\n");
    return 2;
  }
  const input = JSON.parse(raw) as {
    action: DesktopAction;
    snapshot: AccessibilitySnapshot;
    access?: AccessMode;
    approvedFingerprints?: ElementFingerprint[];
  };
  const decision = classifyDesktopAction(input.action, input.snapshot, {
    access: input.access ?? "edit",
    approvedFingerprints: input.approvedFingerprints,
  });
  process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
  return 0;
}

function cmdPreflight(args: string[]): number {
  const domains: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "--domain" || args[i] === "-d") && args[i + 1]) {
      domains.push(args[++i]);
    } else if (!args[i].startsWith("-")) {
      domains.push(args[i]);
    }
  }
  if (domains.length === 0) {
    process.stderr.write("preflight requires at least one --domain <domain>\n");
    return 2;
  }
  const result = checkSessforkPreflight(domains, { env: process.env });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.ready ? 0 : 1;
}

function cmdRunSteps(): number {
  const raw = readStdin().trim();
  if (!raw) {
    process.stderr.write(
      "run-steps requires a JSON payload on stdin: { app?, windowId?, surface?, snapshot?, access?, steps: [...] }\n",
    );
    return 2;
  }
  const input = JSON.parse(raw) as {
    app?: string;
    windowId?: string;
    surface?: string;
    interactiveOnly?: boolean;
    compact?: boolean;
    skeleton?: boolean;
    session?: string;
    snapshot?: AccessibilitySnapshot;
    access?: AccessMode;
    approvedFingerprints?: ElementFingerprint[];
    verifyFinalSnapshot?: boolean;
    steps: DesktopStepSpec[];
  };
  if (!Array.isArray(input.steps)) {
    process.stderr.write("run-steps payload must contain a `steps` array\n");
    return 2;
  }
  const result = executeDesktopBatch(input.steps, {
    app: input.app,
    windowId: input.windowId,
    surface: input.surface,
    interactiveOnly: input.interactiveOnly,
    compact: input.compact,
    skeleton: input.skeleton,
    session: input.session,
    initialSnapshot: input.snapshot,
    access: input.access ?? "edit",
    approvedFingerprints: input.approvedFingerprints,
    verifyFinalSnapshot: input.verifyFinalSnapshot,
    env: process.env,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.status === "completed" || result.status === "approval_required" ? 0 : 1;
}

function cmdRunTurn(args: string[]): number {
  let planFile: string | undefined;
  let contextFile: string | undefined;
  let access: AccessMode = "edit";
  let cwd = process.cwd();
  const json = args.includes("--json");

  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const next = args[i + 1];
    if (flag === "--plan" && next) {
      planFile = next;
      i++;
    } else if (flag === "--context" && next) {
      contextFile = next;
      i++;
    } else if (flag === "--access" && (next === "read" || next === "edit" || next === "full")) {
      access = next;
      i++;
    } else if (flag === "--cwd" && next) {
      cwd = next;
      i++;
    }
  }

  if (!planFile) {
    process.stderr.write("run-turn requires --plan <workflow.json>\n");
    return 2;
  }

  const plan = JSON.parse(readFileSync(planFile, "utf8")) as WorkflowPlan;
  const context: AutoloopContext = contextFile
    ? (JSON.parse(readFileSync(contextFile, "utf8")) as AutoloopContext)
    : { events: [], answers: [], timers: [], waiting: [], open: [], decided: [] };

  const outcome = runZeroFocusTurn({ plan, access, cwd, context, env: process.env });
  if (json) {
    process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`);
  } else {
    process.stdout.write(`${outcome.message}\n`);
  }
  return outcome.status === "failed" ? 1 : 0;
}

function cmdExec(args: string[]): number {
  let raw = false;
  let sandboxImage: string | undefined;
  const sepIdx = args.indexOf("--");
  const flagArgs = sepIdx === -1 ? args : args.slice(0, sepIdx);
  const cmdArgs = sepIdx === -1 ? [] : args.slice(sepIdx + 1);

  for (let i = 0; i < flagArgs.length; i++) {
    if (flagArgs[i] === "--raw") raw = true;
    else if (flagArgs[i] === "--sandbox" && flagArgs[i + 1]) sandboxImage = flagArgs[++i];
  }

  if (cmdArgs.length === 0) {
    process.stderr.write("exec requires command arguments after `--`, e.g. zero-focus exec -- git status\n");
    return 2;
  }

  if (sandboxImage) {
    const res = runInMicrosandbox(
      { image: sandboxImage, command: cmdArgs },
      { env: process.env, compressWithRtk: !raw },
    );
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    return res.exitCode;
  }

  const res = runWithRtk(cmdArgs, { env: process.env, raw });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  return res.exitCode;
}

async function main(): Promise<void> {
  const [sub, ...rest] = process.argv.slice(2);
  if (!sub || sub === "--help" || sub === "-h") {
    printHelp();
    process.exit(0);
  }
  if (sub === "--version" || sub === "-v") {
    process.stdout.write(`zero-focus-kit ${VERSION}\n`);
    process.exit(0);
  }

  try {
    let code = 0;
    if (sub === "doctor") code = await cmdDoctor(rest);
    else if (sub === "classify") code = cmdClassify();
    else if (sub === "preflight") code = cmdPreflight(rest);
    else if (sub === "run-steps") code = cmdRunSteps();
    else if (sub === "run-turn") code = cmdRunTurn(rest);
    else if (sub === "exec") code = cmdExec(rest);
    else {
      process.stderr.write(`Unknown subcommand: ${sub}\n`);
      printHelp();
      code = 2;
    }
    process.exit(code);
  } catch (error) {
    process.stderr.write(`Error: ${(error as Error).message}\n`);
    process.exit(1);
  }
}

void main();
