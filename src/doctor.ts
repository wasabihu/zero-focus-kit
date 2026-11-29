// `zero-focus doctor` preflight diagnostics across the 5-tool Zero-Focus stack.
// Security invariant: NEVER reads ~/.sessfork/state.json, keys.json, ~/.agent-autoloop/config.json, secrets.env, or hub.db.
import { execFile, spawnSync } from "node:child_process";
import { findExecutableOnPath, OSS_RTK_ENV, type RtkEnvPolicy } from "./rtk.ts";

export type ToolStatus = {
  name: string;
  installed: boolean;
  path: string | null;
  version: string | null;
  hint?: string;
  domainsCount?: number;
  originsCount?: number;
  ossPolicy?: RtkEnvPolicy;
};

export type DoctorReport = {
  ok: boolean;
  allToolsInstalled: boolean;
  platform: NodeJS.Platform;
  arch: string;
  node: {
    version: string;
    major: number;
    ok: boolean;
  };
  tools: {
    sessfork: ToolStatus;
    "agent-desktop": ToolStatus;
    microsandbox: ToolStatus;
    rtk: ToolStatus;
    "agent-autoloop": ToolStatus;
  };
};

function firstLine(stdout: string, stderr: string): string | null {
  const text = (stdout || stderr || "").trim();
  if (!text) return null;
  return text.split("\n")[0]?.trim() || null;
}

function parseSessforkCounts(stdout: string): { domainsCount: number; originsCount: number } | null {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as {
      domains?: Record<string, unknown>;
      origins?: Record<string, unknown>;
    };
    return {
      domainsCount: Object.keys(parsed.domains ?? {}).length,
      originsCount: Object.keys(parsed.origins ?? {}).length,
    };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}

function probeVersion(binary: string, args: string[], env: NodeJS.ProcessEnv): string | null {
  const proc = spawnSync(binary, args, {
    env,
    encoding: "utf8",
    timeout: 8_000,
    shell: false,
  });
  return firstLine(proc.stdout || "", proc.stderr || "");
}

function execFileAsync(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(binary, args, { env, encoding: "utf8", timeout: 8_000 }, (error, stdout, stderr) => {
      const code = error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
        ? ((error as unknown as { code: number }).code)
        : error
          ? 1
          : 0;
      resolve({ status: code, stdout: stdout ?? "", stderr: stderr ?? "" });
    });
  });
}

async function probeVersionAsync(binary: string, args: string[], env: NodeJS.ProcessEnv): Promise<string | null> {
  const proc = await execFileAsync(binary, args, env);
  return firstLine(proc.stdout, proc.stderr);
}

export function runDoctor(env: NodeJS.ProcessEnv = process.env): DoctorReport {
  const major = Number(process.versions.node.split(".")[0]);
  const nodeOk = Number.isInteger(major) && major >= 24;

  // 1. sessfork (redacted --status --json only, never reads state.json or keys.json)
  const sessforkPath = findExecutableOnPath("sessfork", env.PATH);
  const sessfork: ToolStatus = {
    name: "sessfork",
    installed: Boolean(sessforkPath),
    path: sessforkPath,
    version: sessforkPath ? probeVersion(sessforkPath, ["--version"], env) : null,
    ...(!sessforkPath && { hint: "Install: uv tool install git+https://github.com/wasabihu/sessfork.git" }),
  };
  if (sessforkPath) {
    const statusProc = spawnSync(sessforkPath, ["--status", "--json"], {
      env,
      encoding: "utf8",
      timeout: 8_000,
      shell: false,
    });
    if (statusProc.status === 0) {
      const counts = parseSessforkCounts(statusProc.stdout ?? "");
      if (counts) {
        sessfork.domainsCount = counts.domainsCount;
        sessfork.originsCount = counts.originsCount;
      }
    }
  }

  // 2. agent-desktop (vercel-labs/agent-desktop)
  const desktopPath = findExecutableOnPath("agent-desktop", env.PATH);
  const agentDesktop: ToolStatus = {
    name: "agent-desktop",
    installed: Boolean(desktopPath),
    path: desktopPath,
    version: desktopPath ? probeVersion(desktopPath, ["--version"], env) : null,
    ...(!desktopPath && {
      hint: "Install from https://github.com/vercel-labs/agent-desktop (macOS Accessibility permission required)",
    }),
  };

  // 3. microsandbox (msb / microsandbox)
  const msbPath = findExecutableOnPath("msb", env.PATH) ?? findExecutableOnPath("microsandbox", env.PATH);
  const microsandbox: ToolStatus = {
    name: "microsandbox",
    installed: Boolean(msbPath),
    path: msbPath,
    version: msbPath ? probeVersion(msbPath, ["--version"], env) : null,
    ...(!msbPath && {
      hint: "Install from https://github.com/superradcompany/microsandbox (Apple Silicon / KVM microVM isolation)",
    }),
  };

  // 4. rtk (Apache-2.0 OSS token compression)
  const rtkPath = findExecutableOnPath("rtk", env.PATH);
  const rtk: ToolStatus = {
    name: "rtk",
    installed: Boolean(rtkPath),
    path: rtkPath,
    version: rtkPath ? probeVersion(rtkPath, ["--version"], { ...env, ...OSS_RTK_ENV }) : null,
    ossPolicy: { ...OSS_RTK_ENV },
    ...(!rtkPath && { hint: "Install: brew install rtk (automatic direct passthrough fallback active)" }),
  };

  // 5. agent-autoloop (human-in-the-loop hub & worker)
  const autoloopPath = findExecutableOnPath("agent-autoloop", env.PATH);
  const agentAutoloop: ToolStatus = {
    name: "agent-autoloop",
    installed: Boolean(autoloopPath),
    path: autoloopPath,
    version: autoloopPath ? probeVersion(autoloopPath, ["--version"], env) : null,
    ...(!autoloopPath && { hint: "Install from https://github.com/KKKKhazix/agent-autoloop" }),
  };

  const tools = {
    sessfork,
    "agent-desktop": agentDesktop,
    microsandbox,
    rtk,
    "agent-autoloop": agentAutoloop,
  };
  const allToolsInstalled = Object.values(tools).every((tool) => tool.installed);

  return {
    ok: nodeOk,
    allToolsInstalled,
    platform: process.platform,
    arch: process.arch,
    node: { version: process.version, major, ok: nodeOk },
    tools,
  };
}

export async function runDoctorAsync(env: NodeJS.ProcessEnv = process.env): Promise<DoctorReport> {
  const major = Number(process.versions.node.split(".")[0]);
  const nodeOk = Number.isInteger(major) && major >= 24;

  const sessforkPath = findExecutableOnPath("sessfork", env.PATH);
  const desktopPath = findExecutableOnPath("agent-desktop", env.PATH);
  const msbPath = findExecutableOnPath("msb", env.PATH) ?? findExecutableOnPath("microsandbox", env.PATH);
  const rtkPath = findExecutableOnPath("rtk", env.PATH);
  const autoloopPath = findExecutableOnPath("agent-autoloop", env.PATH);

  const [sessforkVersion, sessforkStatusProc, desktopVersion, msbVersion, rtkVersion, autoloopVersion] =
    await Promise.all([
      sessforkPath ? probeVersionAsync(sessforkPath, ["--version"], env) : Promise.resolve(null),
      sessforkPath ? execFileAsync(sessforkPath, ["--status", "--json"], env) : Promise.resolve(null),
      desktopPath ? probeVersionAsync(desktopPath, ["--version"], env) : Promise.resolve(null),
      msbPath ? probeVersionAsync(msbPath, ["--version"], env) : Promise.resolve(null),
      rtkPath ? probeVersionAsync(rtkPath, ["--version"], { ...env, ...OSS_RTK_ENV }) : Promise.resolve(null),
      autoloopPath ? probeVersionAsync(autoloopPath, ["--version"], env) : Promise.resolve(null),
    ]);

  const sessfork: ToolStatus = {
    name: "sessfork",
    installed: Boolean(sessforkPath),
    path: sessforkPath,
    version: sessforkVersion,
    ...(!sessforkPath && { hint: "Install: uv tool install git+https://github.com/wasabihu/sessfork.git" }),
  };
  if (sessforkStatusProc && sessforkStatusProc.status === 0) {
    const counts = parseSessforkCounts(sessforkStatusProc.stdout);
    if (counts) {
      sessfork.domainsCount = counts.domainsCount;
      sessfork.originsCount = counts.originsCount;
    }
  }

  const agentDesktop: ToolStatus = {
    name: "agent-desktop",
    installed: Boolean(desktopPath),
    path: desktopPath,
    version: desktopVersion,
    ...(!desktopPath && {
      hint: "Install from https://github.com/vercel-labs/agent-desktop (macOS Accessibility permission required)",
    }),
  };

  const microsandbox: ToolStatus = {
    name: "microsandbox",
    installed: Boolean(msbPath),
    path: msbPath,
    version: msbVersion,
    ...(!msbPath && {
      hint: "Install from https://github.com/superradcompany/microsandbox (Apple Silicon / KVM microVM isolation)",
    }),
  };

  const rtk: ToolStatus = {
    name: "rtk",
    installed: Boolean(rtkPath),
    path: rtkPath,
    version: rtkVersion,
    ossPolicy: { ...OSS_RTK_ENV },
    ...(!rtkPath && { hint: "Install: brew install rtk (automatic direct passthrough fallback active)" }),
  };

  const agentAutoloop: ToolStatus = {
    name: "agent-autoloop",
    installed: Boolean(autoloopPath),
    path: autoloopPath,
    version: autoloopVersion,
    ...(!autoloopPath && { hint: "Install from https://github.com/KKKKhazix/agent-autoloop" }),
  };

  const tools = {
    sessfork,
    "agent-desktop": agentDesktop,
    microsandbox,
    rtk,
    "agent-autoloop": agentAutoloop,
  };
  const allToolsInstalled = Object.values(tools).every((tool) => tool.installed);

  return {
    ok: nodeOk,
    allToolsInstalled,
    platform: process.platform,
    arch: process.arch,
    node: { version: process.version, major, ok: nodeOk },
    tools,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    `Zero-Focus Agent Kit Doctor (${report.platform}/${report.arch})`,
    `Node.js: ${report.node.version} [${report.node.ok ? "OK" : "REQUIRES >= 24"}]`,
    "",
  ];

  for (const tool of Object.values(report.tools)) {
    const badge = tool.installed ? "INSTALLED" : "MISSING  ";
    const details: string[] = [];
    if (tool.version) details.push(tool.version);
    if (tool.domainsCount !== undefined) {
      details.push(`cached domains=${tool.domainsCount}, origins=${tool.originsCount ?? 0} (redacted)`);
    }
    if (tool.ossPolicy) {
      details.push(`policy: RTK_EDITION=${tool.ossPolicy.RTK_EDITION}, telemetry=off`);
    }
    if (tool.path) details.push(tool.path);
    lines.push(`  [${badge}] ${tool.name.padEnd(15)} ${details.join(" | ")}`);
    if (!tool.installed && tool.hint) {
      lines.push(`              hint: ${tool.hint}`);
    }
  }

  lines.push("");
  lines.push(
    report.allToolsInstalled
      ? "Status: all 5 Zero-Focus stack components detected."
      : "Status: runtime healthy (missing optional tools will use fail-closed sandbox or safe fallback guards).",
  );
  return lines.join("\n");
}
