// RTK (OSS mode) output compression wrapper with strict exit-code fidelity, JSON/raw bypass, and safe fallback.
// Never uses shell execution: arguments are always passed as a strict argv array.
import { spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export type RtkEnvPolicy = {
  RTK_EDITION: "oss";
  RTK_TELEMETRY_DISABLED: "1";
  DO_NOT_TRACK: "1";
};

export const OSS_RTK_ENV: RtkEnvPolicy = {
  RTK_EDITION: "oss",
  RTK_TELEMETRY_DISABLED: "1",
  DO_NOT_TRACK: "1",
};

const SIGNAL_EXIT_BASE = 128;
const SIGNAL_NUMBERS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGTERM: 15,
};

export function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findExecutableOnPath(name: string, pathEnv: string | undefined = process.env.PATH): string | null {
  if (!name) return null;
  if (isAbsolute(name) || name.includes("/") || name.includes("\\")) {
    return isExecutable(name) ? name : null;
  }
  if (!pathEnv) return null;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

export type RtkOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Bypass RTK compression so machine-parsed JSON / binary stdout stays byte-exact. */
  raw?: boolean;
  /** Explicit path to rtk binary (defaults to PATH lookup). */
  rtkBinary?: string;
  timeoutMs?: number;
  input?: string;
};

export type RtkInvocation = {
  file: string;
  args: string[];
  usedRtk: boolean;
  fallbackReason: "bypass" | "rtk_unavailable" | null;
  env: NodeJS.ProcessEnv;
};

export function buildRtkInvocation(argv: string[], options: RtkOptions = {}): RtkInvocation {
  if (!Array.isArray(argv) || argv.length === 0 || !argv[0]) {
    throw new Error("Command argv must be a non-empty array");
  }
  const baseEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };

  if (options.raw) {
    return {
      file: argv[0],
      args: argv.slice(1),
      usedRtk: false,
      fallbackReason: "bypass",
      env: { ...baseEnv, ...OSS_RTK_ENV, RTK_DISABLED: "1" },
    };
  }

  const resolvedRtk = options.rtkBinary
    ? isExecutable(options.rtkBinary)
      ? options.rtkBinary
      : null
    : findExecutableOnPath("rtk", baseEnv.PATH);

  if (!resolvedRtk) {
    return {
      file: argv[0],
      args: argv.slice(1),
      usedRtk: false,
      fallbackReason: "rtk_unavailable",
      env: { ...baseEnv, ...OSS_RTK_ENV },
    };
  }

  // Enforce Apache-2.0 OSS mode and disable telemetry on every rtk execution.
  delete baseEnv.RTK_DISABLED;
  return {
    file: resolvedRtk,
    args: argv,
    usedRtk: true,
    fallbackReason: null,
    env: { ...baseEnv, ...OSS_RTK_ENV },
  };
}

export type RtkExecResult = {
  exitCode: number;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  durationMs: number;
  usedRtk: boolean;
  fallbackReason: "bypass" | "rtk_unavailable" | null;
  argvExecuted: string[];
  envPolicy: RtkEnvPolicy;
};

export function runWithRtk(argv: string[], options: RtkOptions = {}): RtkExecResult {
  const invocation = buildRtkInvocation(argv, options);
  const start = performance.now();
  const proc = spawnSync(invocation.file, invocation.args, {
    cwd: options.cwd,
    env: invocation.env,
    input: options.input,
    timeout: options.timeoutMs ?? 60_000,
    maxBuffer: 16 * 1024 * 1024,
    encoding: "utf8",
    shell: false,
  });
  const durationMs = Math.round((performance.now() - start) * 100) / 100;

  let exitCode: number;
  if (typeof proc.status === "number") {
    exitCode = proc.status;
  } else if (proc.signal) {
    exitCode = SIGNAL_EXIT_BASE + (SIGNAL_NUMBERS[proc.signal] ?? 1);
  } else if ((proc.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    exitCode = 127;
  } else {
    exitCode = 1;
  }

  const stdout = proc.stdout ?? "";
  const stderr = proc.stderr || (proc.error ? proc.error.message : "");

  return {
    exitCode,
    signal: proc.signal ?? null,
    stdout,
    stderr,
    stdoutBytes: Buffer.byteLength(stdout, "utf8"),
    stderrBytes: Buffer.byteLength(stderr, "utf8"),
    durationMs,
    usedRtk: invocation.usedRtk,
    fallbackReason: invocation.fallbackReason,
    argvExecuted: [invocation.file, ...invocation.args],
    envPolicy: { ...OSS_RTK_ENV },
  };
}
