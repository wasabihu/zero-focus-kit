// Unified Zero-Focus workflow orchestrator & Node bridge.
// Composes sessfork preflight + microsandbox/rtk execution + agent-desktop STALE_REF/policy guard + agent-autoloop receipts.
// Trust boundary: ONLY the trusted WorkflowPlan + rule `access` + hub `context.answers` govern execution.
// External `context.events` text (summary/detail) is strictly untrusted data and NEVER alters commands, cwd, access, or approvals.
import {
  executeDesktopAction,
  resolveTargetElement,
  takeDesktopSnapshot,
  type ExecuteDesktopResult,
} from "./desktop.ts";
import { runInMicrosandbox, type MicrosandboxResult } from "./microsandbox.ts";
import { extractTrustedApprovals } from "./policy.ts";
import { formatReceiptMessage, sanitizeUntrustedText } from "./receipt.ts";
import { runWithRtk, type RtkExecResult } from "./rtk.ts";
import { checkSessforkPreflight, type SessforkPreflightResult } from "./sessfork.ts";
import type {
  AccessMode,
  AccessibilitySnapshot,
  AutoloopContext,
  AutoloopReceipt,
  ContextAnswer,
  PolicyDecision,
  WorkflowPlan,
} from "./types.ts";

export type ZeroFocusTurnInput = {
  plan: WorkflowPlan;
  access: AccessMode;
  cwd: string;
  context: AutoloopContext;
  env?: NodeJS.ProcessEnv;
  binaries?: {
    sessfork?: string;
    desktop?: string;
    msb?: string;
    rtk?: string;
  };
};

export type ZeroFocusTurnOutcome = {
  status: "done" | "approval_required" | "cancelled_by_human" | "denied" | "stale_ref" | "failed";
  /** Protocol-ready final text (first line + optional fenced ```agent-autoloop block). */
  message: string;
  receipt?: AutoloopReceipt;
  preflight?: SessforkPreflightResult;
  commandResults: Array<{ id: string; result: RtkExecResult | MicrosandboxResult }>;
  desktopResults: Array<{ id: string; result: ExecuteDesktopResult }>;
};

type ParsedDecisionMeta = {
  kind: "zero-focus-approval" | "sessfork-auth";
  stepId?: string;
  choice: number | null;
  chosen?: string | null;
  label?: string;
};

function parseAnswerDecisions(answers: ContextAnswer[]): ParsedDecisionMeta[] {
  const out: ParsedDecisionMeta[] = [];
  for (const answer of answers) {
    if (typeof answer.about !== "string" || !answer.about.trim()) continue;
    try {
      const meta = JSON.parse(answer.about) as Record<string, unknown>;
      if (meta?.kind === "zero-focus-approval" && typeof meta.stepId === "string") {
        const fp = meta.fingerprint as { label?: string } | undefined;
        out.push({
          kind: "zero-focus-approval",
          stepId: meta.stepId,
          choice: answer.choice,
          chosen: answer.chosen,
          label: typeof fp?.label === "string" ? fp.label : undefined,
        });
      } else if (meta?.kind === "sessfork-auth") {
        out.push({ kind: "sessfork-auth", choice: answer.choice, chosen: answer.chosen });
      }
    } catch (error) {
      // Ignore unrelated non-JSON answer cards.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return out;
}

export function runZeroFocusTurn(input: ZeroFocusTurnInput): ZeroFocusTurnOutcome {
  const env = input.env ?? process.env;
  const commandResults: ZeroFocusTurnOutcome["commandResults"] = [];
  const desktopResults: ZeroFocusTurnOutcome["desktopResults"] = [];

  // Check if human explicitly rejected the latest ask card in `context.answers`.
  const decisions = parseAnswerDecisions(input.context.answers ?? []);
  const latestDecision = decisions.at(-1);
  if (latestDecision && latestDecision.choice !== null && latestDecision.choice !== 0) {
    if (latestDecision.kind === "sessfork-auth") {
      const message = formatReceiptMessage("已按你的决定跳过任务（未同步浏览器登录态）");
      return { status: "cancelled_by_human", message, commandResults, desktopResults };
    }
    const label = sanitizeUntrustedText(latestDecision.label ?? latestDecision.stepId ?? "高风险操作", 80);
    const message = formatReceiptMessage(`已按你的决定取消高风险桌面操作（${label}）`);
    return { status: "cancelled_by_human", message, commandResults, desktopResults };
  }

  // Extract human-approved fingerprints STRICTLY from hub-delivered `context.answers` (never `context.events`).
  const trustedApprovals = extractTrustedApprovals(input.context.answers ?? []);
  const resumeStepId = trustedApprovals.at(-1)?.stepId ?? null;

  if (resumeStepId !== null) {
    const hasResumeStep = Array.isArray(input.plan.desktopSteps)
      ? input.plan.desktopSteps.some((s) => s.id === resumeStepId)
      : false;
    if (!hasResumeStep) {
      return {
        status: "failed",
        message: formatReceiptMessage(
          `没跑成：计划已变更，找不到待恢复桌面步骤 ${sanitizeUntrustedText(resumeStepId, 80)}`,
        ),
        commandResults,
        desktopResults,
      };
    }
  }

  // Stage 1: sessfork domain-scoped preflight (zero raw cookie/token reads)
  let preflight: SessforkPreflightResult | undefined;
  if (input.plan.requiredDomains && input.plan.requiredDomains.length > 0) {
    preflight = checkSessforkPreflight(input.plan.requiredDomains, {
      sessforkBinary: input.binaries?.sessfork,
      env,
    });
    if (!preflight.ready) {
      const receipt: AutoloopReceipt = preflight.askCard ? { ask: [preflight.askCard] } : {};
      const firstLine = `待你处理：需要先同步浏览器登录态（${preflight.missingDomains.join("、")}）`;
      return {
        status: "approval_required",
        message: formatReceiptMessage(firstLine, receipt),
        receipt,
        preflight,
        commandResults,
        desktopResults,
      };
    }
  }

  // Stage 2: Optional sandboxed / RTK-compressed command steps (skipped when resuming directly at a pending desktop approval)
  if (!resumeStepId && input.plan.commands && input.plan.commands.length > 0) {
    for (const cmdStep of input.plan.commands) {
      if (cmdStep.sandbox) {
        const res = runInMicrosandbox(
          {
            image: cmdStep.sandbox.image,
            sandboxName: cmdStep.sandbox.sandboxName,
            memoryMb: cmdStep.sandbox.memoryMb,
            cpus: cmdStep.sandbox.cpus,
            command: cmdStep.command,
          },
          {
            cwd: input.cwd,
            env,
            msbBinary: input.binaries?.msb,
            rtkBinary: input.binaries?.rtk,
            compressWithRtk: cmdStep.compressWithRtk ?? !cmdStep.raw,
            timeoutMs: cmdStep.timeoutMs,
          },
        );
        commandResults.push({ id: cmdStep.id, result: res });
        if (!res.ok) {
          const reason =
            res.errorCode === "MSB_UNAVAILABLE"
              ? "缺少 microsandbox 隔离环境，已拒绝在宿主机裸跑不可信命令"
              : `沙箱命令 ${cmdStep.id} 失败（退出码 ${res.exitCode}）`;
          return {
            status: "failed",
            message: formatReceiptMessage(`没跑成：${reason}`),
            preflight,
            commandResults,
            desktopResults,
          };
        }
      } else {
        const res = runWithRtk(cmdStep.command, {
          cwd: input.cwd,
          env,
          raw: cmdStep.raw,
          rtkBinary: input.binaries?.rtk,
          timeoutMs: cmdStep.timeoutMs,
        });
        commandResults.push({ id: cmdStep.id, result: res });
        if (res.exitCode !== 0) {
          return {
            status: "failed",
            message: formatReceiptMessage(`没跑成：命令 ${cmdStep.id} 失败（退出码 ${res.exitCode}）`),
            preflight,
            commandResults,
            desktopResults,
          };
        }
      }
    }
  }

  // Stage 3: agent-desktop Accessibility Tree steps (fresh snapshot + STALE_REF & high-risk guard)
  if (input.plan.desktopSteps && input.plan.desktopSteps.length > 0) {
    let snapshot: AccessibilitySnapshot;
    try {
      snapshot = takeDesktopSnapshot({
        app: input.plan.desktopApp,
        windowId: input.plan.desktopWindowId,
        surface: input.plan.desktopSurface,
        desktopBinary: input.binaries?.desktop,
        env,
      });
    } catch (error) {
      return {
        status: "failed",
        message: formatReceiptMessage(`没跑成：读取桌面无障碍快照失败（${sanitizeUntrustedText((error as Error).message, 160)}）`),
        preflight,
        commandResults,
        desktopResults,
      };
    }

    // On resume after human approval, preserve completed work and start from the approved step.
    let startIndex = 0;
    if (resumeStepId) {
      const idx = input.plan.desktopSteps.findIndex((s) => s.id === resumeStepId);
      if (idx >= 0) startIndex = idx;
    }

    for (let i = startIndex; i < input.plan.desktopSteps.length; i++) {
      const step = input.plan.desktopSteps[i];
      const resolved = resolveTargetElement(step, snapshot);
      if (resolved.status === "ambiguous") {
        const msg = `AMBIGUOUS_TARGET: ${resolved.count} elements matched label "${resolved.label}"${resolved.role ? ` (role=${resolved.role})` : ""}`;
        const decision: PolicyDecision = {
          decision: "deny",
          code: "STALE_REF",
          category: "stale_ref",
          reason: msg,
        };
        desktopResults.push({
          id: step.id,
          result: {
            status: "stale_ref",
            errorCode: "AMBIGUOUS_TARGET",
            decision,
            retryAllowed: false,
            exitCode: 2,
            stdout: "",
            stderr: msg,
          },
        });
        return {
          status: "stale_ref",
          message: formatReceiptMessage(
            `没跑成：桌面存在 ${resolved.count} 个同名控件「${sanitizeUntrustedText(resolved.label, 60)}」（AMBIGUOUS_TARGET），已停止盲点`,
          ),
          preflight,
          commandResults,
          desktopResults,
        };
      }

      const stepApprovedFingerprints = trustedApprovals
        .filter((item) => item.stepId === step.id)
        .map((item) => item.fingerprint);

      const result = executeDesktopAction(
        {
          kind: step.kind,
          ref: resolved.ref,
          text: step.text,
          key: step.key,
          direction: step.direction,
          amount: step.amount,
        },
        snapshot,
        {
          access: input.access,
          approvedFingerprints: stepApprovedFingerprints,
          stepId: step.id,
          desktopBinary: input.binaries?.desktop,
          env,
        },
      );
      desktopResults.push({ id: step.id, result });

      if (result.status === "approval_required") {
        const receipt: AutoloopReceipt = { ask: [result.askCard] };
        const safeLabel = sanitizeUntrustedText(result.decision.element?.label ?? step.id, 80);
        return {
          status: "approval_required",
          message: formatReceiptMessage(`待你处理：确认桌面高风险操作（${safeLabel}）`, receipt),
          receipt,
          preflight,
          commandResults,
          desktopResults,
        };
      }

      if (result.status === "stale_ref") {
        return {
          status: "stale_ref",
          message: formatReceiptMessage(`没跑成：桌面界面已变化（${result.errorCode}），已停止盲点，待下一轮重新快照`),
          preflight,
          commandResults,
          desktopResults,
        };
      }

      if (result.status === "denied") {
        if (result.decision.code === "STALE_REF" || result.decision.code === "INVALID_ARGS") {
          return {
            status: "stale_ref",
            message: formatReceiptMessage(`没跑成：控件引用失效（${result.decision.code}），已停止执行`),
            preflight,
            commandResults,
            desktopResults,
          };
        }
        return {
          status: "denied",
          message: formatReceiptMessage(
            `待你处理：安全策略已拦截步骤 ${step.id}（${result.decision.code}）`,
            {
              notice: [
                {
                  title: `已拦截受保护桌面操作（${result.decision.code}）`,
                  text: sanitizeUntrustedText(result.decision.reason, 500),
                  fyi: true,
                },
              ],
            },
          ),
          preflight,
          commandResults,
          desktopResults,
        };
      }

      if (result.status === "failed") {
        return {
          status: "failed",
          message: formatReceiptMessage(`没跑成：桌面步骤 ${step.id} 执行失败（退出码 ${result.exitCode}）`),
          preflight,
          commandResults,
          desktopResults,
        };
      }

      if (step.refreshAfter && i + 1 < input.plan.desktopSteps.length) {
        try {
          snapshot = takeDesktopSnapshot({
            app: input.plan.desktopApp,
            windowId: input.plan.desktopWindowId,
            surface: input.plan.desktopSurface,
            desktopBinary: input.binaries?.desktop,
            env,
          });
        } catch (error) {
          return {
            status: "failed",
            message: formatReceiptMessage(
              `没跑成：步骤 ${step.id} 后刷新桌面快照失败（${sanitizeUntrustedText((error as Error).message, 160)}）`,
            ),
            preflight,
            commandResults,
            desktopResults,
          };
        }
      }
    }
  }

  const summary = `已完成计划「${sanitizeUntrustedText(input.plan.name, 80)}」（命令 ${commandResults.length} 项，桌面操作 ${desktopResults.length} 项）`;
  return {
    status: "done",
    message: formatReceiptMessage(summary),
    preflight,
    commandResults,
    desktopResults,
  };
}
