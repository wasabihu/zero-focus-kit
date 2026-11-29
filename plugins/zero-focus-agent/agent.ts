// Protocol-compliant agent-autoloop Agent plugin for Zero-Focus Agent Kit.
// Standalone: uses ONLY Node built-ins and local plugin files; declares its own Turn/Reading/Adapter types.
// In rules.json:
//   "agents": { "zero-focus": { "name": "Zero-Focus", "worker": "mac", "use": "zero-focus-agent", "access": "edit", "command": ["--plan", "/abs/path/workflow.json"] } }
import { existsSync } from "node:fs";
import { join } from "node:path";

type Access = "read" | "edit" | "full";
type Usage = { input?: number; output?: number; cached?: number; cost?: number };
type Turn = {
  prompt: string;
  session: string;
  resume: string | null;
  cwd: string;
  model?: string;
  effort?: string;
  tier?: string;
  access: Access;
  command?: string[];
  program?: string;
  contextFile: string;
  folder: string;
};
type Reading = {
  text?: string;
  session?: string;
  usage?: Usage;
  sessionUsage?: Usage;
  error?: string;
  finished?: boolean;
  started?: boolean;
};

function tail(text: string, maxLength = 300): string {
  return text.trim().slice(-maxLength);
}

function defaultRunnerPath(): string {
  return join(import.meta.dirname, "runner.ts");
}

export default {
  command(turn: Turn): string[] {
    const session = turn.resume ?? turn.session;
    const runner = turn.program ?? defaultRunnerPath();
    const args: string[] = [
      process.execPath,
      "--disable-warning=ExperimentalWarning",
      runner,
      "--session",
      session,
      "--cwd",
      turn.cwd,
      "--access",
      turn.access,
      "--context",
      turn.contextFile,
      "--folder",
      turn.folder,
    ];
    if (turn.resume) args.push("--resume", turn.resume);
    // Trusted rule arguments (e.g., ["--plan", "/path/to/plan.json"]) come exclusively from rules.json.
    if (Array.isArray(turn.command) && turn.command.length > 0) {
      args.push(...turn.command);
    }
    return args;
  },

  read(stdout: string, code: number | null, stderr: string): Reading {
    let session: string | undefined;
    let started = false;
    let finished = false;
    let text: string | undefined;
    let parsedError: string | undefined;
    let usage: Usage | undefined;

    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        if (typeof msg.session === "string" && msg.session) session = msg.session;
        if (msg.started === true) started = true;
        if (msg.finished === true) finished = true;
        if (typeof msg.text === "string") text = msg.text;
        if (typeof msg.error === "string" && msg.error) parsedError = msg.error;
        if (msg.usage && typeof msg.usage === "object" && !Array.isArray(msg.usage)) {
          usage = msg.usage as Usage;
        }
      } catch (error) {
        // Ignore partial or non-JSON lines while the runner is still streaming.
        if (!(error instanceof SyntaxError)) throw error;
      }
    }

    // Preserve session + started even when killed (e.g. exit 137) so retries continue in-session instead of re-running from scratch.
    const known: Reading = {
      ...(session !== undefined && { session }),
      ...(started && { started: true }),
      ...(finished && { finished: true }),
      ...(usage !== undefined && { usage }),
    };

    if (code === null) return known;
    if (code !== 0) {
      return {
        ...known,
        error: parsedError || tail(stderr || stdout) || `退出码 ${code}`,
      };
    }
    if (parsedError) return { ...known, error: parsedError };
    if (text !== undefined) return { ...known, text };
    return { ...known, error: "没留下结果" };
  },

  link(session: string): string {
    return `zero-focus://sessions/${session}`;
  },

  check(program?: string): string | null {
    const major = Number(process.versions.node.split(".")[0]);
    if (!Number.isInteger(major) || major < 24) {
      return `Zero-Focus 插件需要 Node.js >= 24（当前 ${process.version}）`;
    }
    const runner = program ?? defaultRunnerPath();
    if (!existsSync(runner)) {
      return `找不到 Zero-Focus 执行入口：${runner}`;
    }
    return null;
  },
};
