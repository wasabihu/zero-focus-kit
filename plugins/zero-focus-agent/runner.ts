// Non-blocking turn runner invoked by plugins/zero-focus-agent/agent.ts.
// Emits NDJSON stream: line 1 immediately marks `started: true`, final line carries `finished: true` + protocol receipt text.
import { existsSync, readFileSync } from "node:fs";
import { runZeroFocusTurn } from "../../src/bridge.ts";
import { formatReceiptMessage } from "../../src/receipt.ts";
import type { AccessMode, AutoloopContext, WorkflowPlan } from "../../src/types.ts";

type RunnerArgs = {
  session: string;
  cwd: string;
  access: AccessMode;
  contextFile: string;
  planFile?: string;
  desktopBin?: string;
  sessforkBin?: string;
};

function parseArgs(argv: string[]): RunnerArgs {
  let session = "zero-focus-session";
  let cwd = process.cwd();
  let access: AccessMode = "edit";
  let contextFile = process.env.AGENT_AUTOLOOP_CONTEXT ?? "";
  let planFile: string | undefined;
  let desktopBin: string | undefined;
  let sessforkBin: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === "--session" && next) {
      session = next;
      i++;
    } else if (flag === "--cwd" && next) {
      cwd = next;
      i++;
    } else if (flag === "--access" && (next === "read" || next === "edit" || next === "full")) {
      access = next;
      i++;
    } else if (flag === "--context" && next) {
      contextFile = next;
      i++;
    } else if (flag === "--plan" && next) {
      planFile = next;
      i++;
    } else if (flag === "--desktop-bin" && next) {
      desktopBin = next;
      i++;
    } else if (flag === "--sessfork-bin" && next) {
      sessforkBin = next;
      i++;
    } else if ((flag === "--folder" || flag === "--resume" || flag === "--prompt") && next) {
      i++;
    }
  }

  return { session, cwd, access, contextFile, planFile, desktopBin, sessforkBin };
}

function emptyContext(): AutoloopContext {
  return { events: [], answers: [], timers: [], waiting: [], open: [], decided: [] };
}

function readContext(filePath: string): AutoloopContext {
  if (!filePath || !existsSync(filePath)) return emptyContext();
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<AutoloopContext>;
  return {
    events: Array.isArray(parsed.events) ? parsed.events : [],
    answers: Array.isArray(parsed.answers) ? parsed.answers : [],
    timers: Array.isArray(parsed.timers) ? parsed.timers : [],
    waiting: Array.isArray(parsed.waiting) ? parsed.waiting : [],
    open: Array.isArray(parsed.open) ? parsed.open : [],
    decided: Array.isArray(parsed.decided) ? parsed.decided : [],
  };
}

function emit(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));

  // Immediately report `started: true` so any mid-turn kill preserves session affinity in agent-autoloop.
  emit({ event: "started", session: args.session, started: true });

  try {
    const context = readContext(args.contextFile);
    if (!args.planFile) {
      emit({
        event: "result",
        session: args.session,
        started: true,
        finished: true,
        text: formatReceiptMessage("没事可做：规则未配置 --plan 计划文件"),
      });
      return;
    }

    // Trusted workflow plan comes ONLY from the rule-configured `--plan` path, NEVER from `context.events`.
    const plan = JSON.parse(readFileSync(args.planFile, "utf8")) as WorkflowPlan;
    const outcome = runZeroFocusTurn({
      plan,
      access: args.access,
      cwd: args.cwd,
      context,
      env: process.env,
      binaries: {
        ...(args.desktopBin && { desktop: args.desktopBin }),
        ...(args.sessforkBin && { sessfork: args.sessforkBin }),
      },
    });

    emit({
      event: "result",
      session: args.session,
      started: true,
      finished: true,
      text: outcome.message,
    });
  } catch (error) {
    emit({
      event: "error",
      session: args.session,
      started: true,
      finished: true,
      error: (error as Error).message,
    });
    process.exitCode = 1;
  }
}

main();
