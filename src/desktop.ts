// Headless OS Accessibility Tree guard wrapping vercel-labs/agent-desktop.
// Enforces Observe -> Classify -> Act: hard-stops on STALE_REF, never passes typed text via CLI argv (--stdin),
// and escalates destructive/payment/external-commit buttons into agent-autoloop `ask` approval cards.
import { spawnSync } from "node:child_process";
import { classifyDesktopAction } from "./policy.ts";
import { fitCodePoints, sanitizeUntrustedText } from "./receipt.ts";
import { findExecutableOnPath, isExecutable } from "./rtk.ts";
import type {
  AccessMode,
  AccessibilityElement,
  AccessibilitySnapshot,
  AskCard,
  DesktopAction,
  ElementFingerprint,
  PolicyDecision,
} from "./types.ts";

type RawTreeNode = {
  ref?: unknown;
  role?: unknown;
  label?: unknown;
  title?: unknown;
  name?: unknown;
  value?: unknown;
  enabled?: unknown;
  secure?: unknown;
  sensitive?: unknown;
  children?: unknown;
};

function collectElements(node: unknown, out: AccessibilityElement[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, out);
    return;
  }
  const raw = node as RawTreeNode;
  if (typeof raw.ref === "string" && raw.ref.trim()) {
    const labelSource = raw.label ?? raw.title ?? raw.name ?? "";
    out.push({
      ref: raw.ref.trim(),
      role: typeof raw.role === "string" ? raw.role : "AXUnknown",
      label: typeof labelSource === "string" ? labelSource : String(labelSource),
      ...(typeof raw.value === "string" && { value: raw.value }),
      ...(typeof raw.enabled === "boolean" && { enabled: raw.enabled }),
      ...(typeof raw.secure === "boolean" && { secure: raw.secure }),
      ...(typeof raw.sensitive === "boolean" && { sensitive: raw.sensitive }),
    });
  }
  if (Array.isArray(raw.children)) {
    for (const child of raw.children) collectElements(child, out);
  }
}

export function parseAccessibilitySnapshot(rawJson: string): AccessibilitySnapshot {
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  const snapshotId =
    (typeof parsed.snapshotId === "string" && parsed.snapshotId) ||
    (typeof parsed.snapshot_id === "string" && parsed.snapshot_id) ||
    (typeof parsed.id === "string" && parsed.id);

  if (!snapshotId) {
    throw new Error("agent-desktop snapshot JSON missing snapshotId / snapshot_id");
  }

  const elements: AccessibilityElement[] = [];
  if (Array.isArray(parsed.elements)) collectElements(parsed.elements, elements);
  if (parsed.tree) collectElements(parsed.tree, elements);
  if (parsed.root) collectElements(parsed.root, elements);
  if (Array.isArray(parsed.nodes)) collectElements(parsed.nodes, elements);

  return {
    snapshotId,
    ...(typeof parsed.app === "string" && { app: parsed.app }),
    ...(typeof parsed.window === "string" && { window: parsed.window }),
    elements,
  };
}

export type SnapshotOptions = {
  app?: string;
  desktopBinary?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

function resolveDesktopBinary(explicit?: string, pathEnv?: string): string {
  const found = explicit
    ? isExecutable(explicit)
      ? explicit
      : null
    : findExecutableOnPath("agent-desktop", pathEnv);
  if (!found) {
    throw new Error("agent-desktop binary not found on PATH");
  }
  return found;
}

export function takeDesktopSnapshot(options: SnapshotOptions = {}): AccessibilitySnapshot {
  const env = options.env ?? process.env;
  const binary = resolveDesktopBinary(options.desktopBinary, env.PATH);
  const args = ["snapshot", "--json"];
  if (options.app) args.push("--app", options.app);

  const proc = spawnSync(binary, args, {
    env,
    encoding: "utf8",
    timeout: options.timeoutMs ?? 20_000,
    shell: false,
  });
  if (proc.status !== 0) {
    throw new Error(`agent-desktop snapshot failed (exit ${proc.status ?? 1}): ${(proc.stderr || proc.stdout).trim()}`);
  }
  return parseAccessibilitySnapshot(proc.stdout);
}

const CATEGORY_LABEL_ZH: Record<string, string> = {
  payment: "支付/资金操作",
  destructive: "删除/破坏性操作",
  external_commit: "提交/对外发送操作",
};

export function buildDesktopApprovalCard(
  decision: PolicyDecision,
  snapshot: AccessibilitySnapshot,
  stepId?: string,
): AskCard {
  const safeLabel = sanitizeUntrustedText(decision.element?.label ?? "未命名控件", 80);
  const safeApp = sanitizeUntrustedText(snapshot.app ?? "桌面应用", 60);
  const categoryName = CATEGORY_LABEL_ZH[decision.category ?? ""] ?? "高风险桌面操作";
  const keySlug = sanitizeUntrustedText(stepId ?? decision.element?.ref ?? "action", 80).replace(/\s+/g, "-");

  return {
    title: fitCodePoints(`确认${categoryName}：${safeLabel}`, 200),
    text: fitCodePoints(
      `应用「${safeApp}」准备执行${categoryName}，目标控件为「${safeLabel}」。为防止误操作，本轮已暂停，等你确认后将重新获取界面快照并执行。`,
      4000,
    ),
    options: ["批准执行", "取消操作"],
    recommend: 1,
    key: fitCodePoints(`desktop-approve:${keySlug}`, 100),
    about: JSON.stringify({
      kind: "zero-focus-approval",
      stepId: stepId ?? decision.element?.ref ?? "action",
      category: decision.category,
      fingerprint: decision.fingerprint,
    }),
  };
}

export type ExecuteDesktopOptions = {
  access: AccessMode;
  approvedFingerprints?: ElementFingerprint[];
  stepId?: string;
  desktopBinary?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

export type ExecuteDesktopResult =
  | {
      status: "executed";
      decision: PolicyDecision;
      exitCode: 0;
      stdout: string;
      stderr: string;
    }
  | {
      status: "approval_required";
      decision: PolicyDecision;
      askCard: AskCard;
      retryAllowed: false;
    }
  | {
      status: "denied";
      decision: PolicyDecision;
      retryAllowed: false;
    }
  | {
      status: "stale_ref";
      errorCode: "STALE_REF" | "AMBIGUOUS_TARGET" | "INVALID_ARGS";
      decision: PolicyDecision;
      retryAllowed: false;
      exitCode: number;
      stdout: string;
      stderr: string;
    }
  | {
      status: "failed";
      errorCode: "DESKTOP_UNAVAILABLE" | "EXEC_FAILED";
      decision: PolicyDecision;
      retryAllowed: false;
      exitCode: number;
      stdout: string;
      stderr: string;
    };

function detectRuntimeErrorCode(stdout: string, stderr: string): "STALE_REF" | "AMBIGUOUS_TARGET" | "INVALID_ARGS" | null {
  const combined = `${stderr}\n${stdout}`;
  if (/\bSTALE_REF\b/.test(combined)) return "STALE_REF";
  if (/\bAMBIGUOUS_TARGET\b/.test(combined)) return "AMBIGUOUS_TARGET";
  if (/\bINVALID_ARGS\b/.test(combined)) return "INVALID_ARGS";
  return null;
}

export function executeDesktopAction(
  action: DesktopAction,
  snapshot: AccessibilitySnapshot,
  options: ExecuteDesktopOptions,
): ExecuteDesktopResult {
  const decision = classifyDesktopAction(action, snapshot, {
    access: options.access,
    approvedFingerprints: options.approvedFingerprints,
  });

  if (decision.decision === "deny") {
    return { status: "denied", decision, retryAllowed: false };
  }

  if (decision.decision === "require_card_approval") {
    return {
      status: "approval_required",
      decision,
      askCard: buildDesktopApprovalCard(decision, snapshot, options.stepId),
      retryAllowed: false,
    };
  }

  const env = options.env ?? process.env;
  let binary: string;
  try {
    binary = resolveDesktopBinary(options.desktopBinary, env.PATH);
  } catch (error) {
    return {
      status: "failed",
      errorCode: "DESKTOP_UNAVAILABLE",
      decision,
      retryAllowed: false,
      exitCode: 127,
      stdout: "",
      stderr: (error as Error).message,
    };
  }

  let argv: string[];
  let stdinInput: string | undefined;

  switch (action.kind) {
    case "snapshot":
      argv = ["snapshot", "--json"];
      break;
    case "click":
      argv = ["click", action.ref!];
      break;
    case "type":
      // Always pipe typed text over stdin so sensitive/user content never appears in process argv (`ps`).
      argv = ["type", action.ref!, "--stdin"];
      stdinInput = action.text ?? "";
      break;
    case "press":
      argv = ["press", action.ref!, action.key ?? "Return"];
      break;
    case "read":
      argv = ["read", action.ref!];
      break;
    case "focus":
      argv = ["focus", action.ref!];
      break;
    case "scroll":
      argv = ["scroll", action.ref!];
      break;
  }

  // Execute ONCE: never blindly retry on STALE_REF — caller must observe a fresh snapshot first.
  const proc = spawnSync(binary, argv, {
    env,
    input: stdinInput,
    encoding: "utf8",
    timeout: options.timeoutMs ?? 20_000,
    shell: false,
  });

  const stdout = proc.stdout ?? "";
  const stderr = proc.stderr || (proc.error ? proc.error.message : "");
  const exitCode = typeof proc.status === "number" ? proc.status : 1;

  const runtimeErr = detectRuntimeErrorCode(stdout, stderr);
  if (runtimeErr) {
    return {
      status: "stale_ref",
      errorCode: runtimeErr,
      decision,
      retryAllowed: false,
      exitCode,
      stdout,
      stderr,
    };
  }

  if (exitCode !== 0) {
    return {
      status: "failed",
      errorCode: "EXEC_FAILED",
      decision,
      retryAllowed: false,
      exitCode,
      stdout,
      stderr,
    };
  }

  return {
    status: "executed",
    decision,
    exitCode: 0,
    stdout,
    stderr,
  };
}
