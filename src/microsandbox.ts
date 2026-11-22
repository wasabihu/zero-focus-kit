// Microsandbox (`msb`) hardware-isolated execution boundary.
// Security invariant: fails CLOSED when `msb` is unavailable — NEVER silently falls back to unsandboxed host execution.
import { findExecutableOnPath, isExecutable, runWithRtk, type RtkEnvPolicy } from "./rtk.ts";

const OCI_IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}$/;
const SANDBOX_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export type MicrosandboxSpec = {
  /** Ephemeral microVM image (e.g., "python:3.12-slim", "alpine:3.20"). */
  image?: string;
  /** Existing named sandbox for `msb exec <name> -- <cmd...>`. */
  sandboxName?: string;
  /** Strict argv array to execute inside the microVM (never a shell string). */
  command: string[];
  memoryMb?: number;
  cpus?: number;
};

export function buildMicrosandboxArgs(spec: MicrosandboxSpec): string[] {
  if (!Array.isArray(spec.command) || spec.command.length === 0 || !spec.command[0]) {
    throw new Error("Microsandbox command must be non-empty");
  }
  for (const part of spec.command) {
    if (typeof part !== "string" || part.includes("\u0000")) {
      throw new Error("Microsandbox command arguments must be valid non-NUL strings");
    }
  }

  if (spec.sandboxName && spec.image) {
    throw new Error("Specify either image (ephemeral) or sandboxName (named), not both");
  }
  if (!spec.sandboxName && !spec.image) {
    throw new Error("Microsandbox requires either image or sandboxName");
  }

  if (spec.sandboxName) {
    if (!SANDBOX_NAME_RE.test(spec.sandboxName)) {
      throw new Error(`Invalid microsandbox name: ${spec.sandboxName}`);
    }
    return ["exec", spec.sandboxName, "--", ...spec.command];
  }

  const image = spec.image!;
  if (!OCI_IMAGE_RE.test(image)) {
    throw new Error(`Invalid microsandbox image: ${image}`);
  }

  const args: string[] = ["run"];
  if (spec.memoryMb !== undefined) {
    if (!Number.isInteger(spec.memoryMb) || spec.memoryMb <= 0) {
      throw new Error(`Invalid memoryMb: ${spec.memoryMb}`);
    }
    args.push("--memory", String(spec.memoryMb));
  }
  if (spec.cpus !== undefined) {
    if (!Number.isInteger(spec.cpus) || spec.cpus <= 0) {
      throw new Error(`Invalid cpus: ${spec.cpus}`);
    }
    args.push("--cpus", String(spec.cpus));
  }
  args.push(image, "--", ...spec.command);
  return args;
}

export type MicrosandboxRunOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  msbBinary?: string;
  rtkBinary?: string;
  compressWithRtk?: boolean;
  timeoutMs?: number;
};

export type MicrosandboxResult = {
  ok: boolean;
  errorCode: "MSB_UNAVAILABLE" | "EXEC_FAILED" | null;
  exitCode: number;
  stdout: string;
  stderr: string;
  usedRtk: boolean;
  durationMs: number;
  argvExecuted: string[];
  envPolicy?: RtkEnvPolicy;
};

export function resolveMsbBinary(explicit?: string, pathEnv?: string): string | null {
  if (explicit) return isExecutable(explicit) ? explicit : null;
  return findExecutableOnPath("msb", pathEnv) ?? findExecutableOnPath("microsandbox", pathEnv);
}

export function runInMicrosandbox(
  spec: MicrosandboxSpec,
  options: MicrosandboxRunOptions = {},
): MicrosandboxResult {
  const msbArgs = buildMicrosandboxArgs(spec);
  const env = options.env ?? process.env;
  const msbBinary = resolveMsbBinary(options.msbBinary, env.PATH);

  // Fail closed: untrusted commands must never silently degrade to host execution.
  if (!msbBinary) {
    return {
      ok: false,
      errorCode: "MSB_UNAVAILABLE",
      exitCode: 127,
      stdout: "",
      stderr: "microsandbox (msb) binary not found; refusing unsandboxed host fallback.",
      usedRtk: false,
      durationMs: 0,
      argvExecuted: [],
    };
  }

  const execRes = runWithRtk([msbBinary, ...msbArgs], {
    cwd: options.cwd,
    env,
    raw: !options.compressWithRtk,
    rtkBinary: options.rtkBinary,
    timeoutMs: options.timeoutMs,
  });

  return {
    ok: execRes.exitCode === 0,
    errorCode: execRes.exitCode === 0 ? null : "EXEC_FAILED",
    exitCode: execRes.exitCode,
    stdout: execRes.stdout,
    stderr: execRes.stderr,
    usedRtk: execRes.usedRtk,
    durationMs: execRes.durationMs,
    argvExecuted: execRes.argvExecuted,
    envPolicy: execRes.envPolicy,
  };
}
