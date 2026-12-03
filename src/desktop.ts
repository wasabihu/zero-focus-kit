// Headless OS Accessibility Tree guard wrapping vercel-labs/agent-desktop.
// Enforces Observe -> Classify -> Act: hard-stops on STALE_REF, never passes typed text via CLI argv (--stdin),
// and escalates destructive/payment/external-commit buttons into agent-autoloop `ask` approval cards.
import { spawnSync } from "node:child_process";
import { classifyDesktopAction, KEY_COMBO_RE } from "./policy.ts";
import { fitCodePoints, sanitizeUntrustedText } from "./receipt.ts";
import { findExecutableOnPath, isExecutable } from "./rtk.ts";

const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;
const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);

function isSafeOptionValue(value: string): boolean {
  return !value.includes("\u0000") && !value.trim().startsWith("-");
}

function assertSafeOptionValue(value: string | undefined, name: string): void {
  if (value !== undefined && !isSafeOptionValue(value)) {
    throw new Error(`INVALID_ARGS: ${name} must not start with '-' or contain NUL`);
  }
}
import type {
  AccessMode,
  AccessibilityElement,
  AccessibilitySnapshot,
  AskCard,
  DesktopAction,
  DesktopStepSpec,
  ElementFingerprint,
  PolicyDecision,
} from "./types.ts";

type RawTreeNode = {
  ref_id?: unknown;
  ref?: unknown;
  role?: unknown;
  label?: unknown;
  title?: unknown;
  name?: unknown;
  description?: unknown;
  value?: unknown;
  enabled?: unknown;
  secure?: unknown;
  sensitive?: unknown;
  states?: unknown;
  children?: unknown;
};

type EnvelopeError = {
  code?: unknown;
  message?: unknown;
  disposition?: {
    delivery?: unknown;
    retry?: unknown;
  };
};

function hasStateToken(states: unknown, token: string): boolean {
  if (!Array.isArray(states)) return false;
  return states.some((item) => typeof item === "string" && item.trim().toLowerCase() === token);
}

function collectElements(node: unknown, out: AccessibilityElement[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, out);
    return;
  }
  const raw = node as RawTreeNode;
  const rawRef =
    typeof raw.ref_id === "string" && raw.ref_id.trim()
      ? raw.ref_id.trim()
      : typeof raw.ref === "string" && raw.ref.trim()
        ? raw.ref.trim()
        : null;
  if (rawRef) {
    const labelSource = raw.label ?? raw.title ?? raw.name ?? raw.description ?? "";
    const disabledByState = hasStateToken(raw.states, "disabled");
    const secureByState = hasStateToken(raw.states, "secure");
    const enabled =
      raw.enabled === false || disabledByState
        ? false
        : typeof raw.enabled === "boolean"
          ? raw.enabled
          : undefined;
    const secure = raw.secure === true || secureByState ? true : typeof raw.secure === "boolean" ? raw.secure : undefined;
    out.push({
      ref: rawRef,
      role: typeof raw.role === "string" ? raw.role : "AXUnknown",
      label: typeof labelSource === "string" ? labelSource : String(labelSource),
      ...(typeof raw.value === "string" && { value: raw.value }),
      ...(enabled !== undefined && { enabled }),
      ...(secure !== undefined && { secure }),
      ...(typeof raw.sensitive === "boolean" && { sensitive: raw.sensitive }),
    });
  }
  if (Array.isArray(raw.children)) {
    for (const child of raw.children) collectElements(child, out);
  }
}

function extractWindowMeta(rawWindow: unknown): { window?: string; windowId?: string } {
  if (typeof rawWindow === "string" && rawWindow.trim()) {
    return { window: rawWindow };
  }
  if (rawWindow && typeof rawWindow === "object" && !Array.isArray(rawWindow)) {
    const win = rawWindow as Record<string, unknown>;
    const windowId = typeof win.id === "string" && win.id.trim() ? win.id.trim() : undefined;
    const title = typeof win.title === "string" && win.title.trim() ? win.title : undefined;
    return {
      ...(title || windowId ? { window: title ?? windowId } : {}),
      ...(windowId && { windowId }),
    };
  }
  return {};
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function parseAccessibilitySnapshot(rawJson: string): AccessibilitySnapshot {
  const root = JSON.parse(rawJson) as Record<string, unknown>;
  if (root.ok === false) {
    const err = (root.error ?? {}) as EnvelopeError;
    const code = typeof err.code === "string" ? err.code : "SNAPSHOT_FAILED";
    const msg = typeof err.message === "string" ? err.message : "agent-desktop snapshot returned ok:false";
    throw new Error(`${code}: ${msg}`);
  }

  // Real agent-desktop v1.3+ wraps output in { version, ok, command, data: { snapshot_id, tree, ... } }.
  // Also preserve compatibility with unwrapped flat snapshot fixtures.
  const payload =
    root.data && typeof root.data === "object" && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;

  const snapshotId =
    (typeof payload.snapshot_id === "string" && payload.snapshot_id) ||
    (typeof payload.snapshotId === "string" && payload.snapshotId) ||
    (typeof payload.id === "string" && payload.id);

  if (!snapshotId) {
    throw new Error("agent-desktop snapshot JSON missing snapshot_id / snapshotId");
  }

  const elements: AccessibilityElement[] = [];
  if (Array.isArray(payload.elements)) collectElements(payload.elements, elements);
  if (payload.tree) collectElements(payload.tree, elements);
  if (payload.root) collectElements(payload.root, elements);
  if (Array.isArray(payload.nodes)) collectElements(payload.nodes, elements);

  const windowMeta = extractWindowMeta(payload.window);

  return {
    snapshotId,
    ...(typeof payload.app === "string" && { app: payload.app }),
    ...windowMeta,
    ...(typeof payload.complete === "boolean" && { complete: payload.complete }),
    elements,
  };
}

export type SnapshotOptions = {
  app?: string;
  windowId?: string;
  surface?: string;
  interactiveOnly?: boolean;
  compact?: boolean;
  skeleton?: boolean;
  session?: string;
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
  assertSafeOptionValue(options.session, "session");
  assertSafeOptionValue(options.app, "app");
  assertSafeOptionValue(options.windowId, "windowId");
  assertSafeOptionValue(options.surface, "surface");

  const env = options.env ?? process.env;
  const binary = resolveDesktopBinary(options.desktopBinary, env.PATH);
  // agent-desktop always outputs a JSON envelope by default; passing --json is rejected as INVALID_ARGS.
  const args = ["snapshot"];
  if (options.session) args.push("--session", options.session);
  if (options.app) args.push("--app", options.app);
  if (options.windowId) args.push("--window-id", options.windowId);
  if (options.surface) args.push("--surface", options.surface);
  if (options.interactiveOnly) args.push("-i");
  if (options.compact) args.push("--compact");
  if (options.skeleton) args.push("--skeleton");

  const proc = spawnSync(binary, args, {
    env,
    encoding: "utf8",
    timeout: options.timeoutMs ?? 20_000,
    maxBuffer: DEFAULT_MAX_BUFFER,
    shell: false,
  });
  if (proc.status !== 0) {
    const parsed = tryParseJsonObject(proc.stdout ?? "") ?? tryParseJsonObject(proc.stderr ?? "");
    const err = (parsed?.error ?? null) as EnvelopeError | null;
    const detail =
      err && typeof err.code === "string"
        ? `${err.code}: ${typeof err.message === "string" ? err.message : ""}`.trim()
        : (proc.stderr || proc.stdout || "").trim();
    throw new Error(`agent-desktop snapshot failed (exit ${proc.status ?? 1}): ${detail}`);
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
  session?: string;
  desktopBinary?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

export type StaleDesktopErrorCode = "STALE_REF" | "SNAPSHOT_NOT_FOUND" | "AMBIGUOUS_TARGET" | "INVALID_ARGS";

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
      errorCode: StaleDesktopErrorCode;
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

const STALE_ERROR_CODES = new Set<StaleDesktopErrorCode>([
  "STALE_REF",
  "SNAPSHOT_NOT_FOUND",
  "AMBIGUOUS_TARGET",
  "INVALID_ARGS",
]);

function detectRuntimeErrorCode(stdout: string, stderr: string): StaleDesktopErrorCode | null {
  const envelope = tryParseJsonObject(stdout) ?? tryParseJsonObject(stderr);
  const err = (envelope?.error ?? envelope) as EnvelopeError | null;
  if (err && typeof err.code === "string" && STALE_ERROR_CODES.has(err.code as StaleDesktopErrorCode)) {
    return err.code as StaleDesktopErrorCode;
  }
  const combined = `${stderr}\n${stdout}`;
  if (/\bSTALE_REF\b/.test(combined)) return "STALE_REF";
  if (/\bSNAPSHOT_NOT_FOUND\b/.test(combined)) return "SNAPSHOT_NOT_FOUND";
  if (/\bAMBIGUOUS_TARGET\b/.test(combined)) return "AMBIGUOUS_TARGET";
  if (/\bINVALID_ARGS\b/.test(combined)) return "INVALID_ARGS";
  return null;
}

function invokeDesktopOnce(
  binary: string,
  argv: string[],
  decision: PolicyDecision,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  stdinInput?: string,
): ExecuteDesktopResult {
  // Execute ONCE: never blindly retry on STALE_REF — caller must observe a fresh snapshot first.
  const proc = spawnSync(binary, argv, {
    env,
    input: stdinInput,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: DEFAULT_MAX_BUFFER,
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

  const envelope = tryParseJsonObject(stdout);
  if (exitCode !== 0 || envelope?.ok === false) {
    return {
      status: "failed",
      errorCode: "EXEC_FAILED",
      decision,
      retryAllowed: false,
      exitCode: exitCode === 0 ? 1 : exitCode,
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
  const timeoutMs = options.timeoutMs ?? 20_000;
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

  const invalidOptionResult = (reason: string): ExecuteDesktopResult => ({
    status: "stale_ref",
    errorCode: "INVALID_ARGS",
    decision,
    retryAllowed: false,
    exitCode: 2,
    stdout: "",
    stderr: reason,
  });

  if (options.session !== undefined && !isSafeOptionValue(options.session)) {
    return invalidOptionResult("session must not start with '-' or contain NUL");
  }
  if (snapshot.windowId !== undefined && !isSafeOptionValue(snapshot.windowId)) {
    return invalidOptionResult("windowId must not start with '-' or contain NUL");
  }
  if (snapshot.app !== undefined && !isSafeOptionValue(snapshot.app)) {
    return invalidOptionResult("app must not start with '-' or contain NUL");
  }

  const sessionPrefix = options.session ? ["--session", options.session] : [];

  if (action.kind === "press") {
    const trimmedKey = typeof action.key === "string" ? action.key.trim() : "";
    if (!KEY_COMBO_RE.test(trimmedKey)) {
      return invalidOptionResult("Desktop press action requires a valid key combo without leading '-'");
    }

    // agent-desktop v1.3+ `press` accepts `--window-id` or `--app` + `<COMBO>`, never `<REF>`.
    // Focus the verified ref first, then send a scoped headless key combo to that window/app.
    const scopeArgs = snapshot.windowId
      ? ["--window-id", snapshot.windowId]
      : snapshot.app
        ? ["--app", snapshot.app]
        : null;
    if (!scopeArgs) {
      return invalidOptionResult("Headless press requires snapshot.windowId or snapshot.app for scoped delivery");
    }

    const focusResult = invokeDesktopOnce(binary, [...sessionPrefix, "focus", action.ref!], decision, env, timeoutMs);
    if (focusResult.status !== "executed") {
      return focusResult;
    }

    const combo = trimmedKey.toLowerCase();
    return invokeDesktopOnce(binary, [...sessionPrefix, "press", ...scopeArgs, combo], decision, env, timeoutMs);
  }

  let argv: string[];
  let stdinInput: string | undefined;

  switch (action.kind) {
    case "snapshot":
      argv = [...sessionPrefix, "snapshot"];
      break;
    case "click":
      argv = [...sessionPrefix, "click", action.ref!];
      break;
    case "type":
      // Always pipe typed text over stdin so sensitive/user content never appears in process argv (`ps`).
      argv = [...sessionPrefix, "type", action.ref!, "--stdin"];
      stdinInput = action.text ?? "";
      break;
    case "set-value":
      // Semantic value write via accessibility attribute (works headless on both macOS and Windows).
      argv = [...sessionPrefix, "set-value", action.ref!, "--stdin"];
      stdinInput = action.text ?? "";
      break;
    case "read":
      argv = [...sessionPrefix, "get", action.ref!, "--property", "text"];
      break;
    case "focus":
      argv = [...sessionPrefix, "focus", action.ref!];
      break;
    case "scroll":
      if (action.direction !== undefined && !SCROLL_DIRECTIONS.has(action.direction)) {
        return invalidOptionResult(`Invalid scroll direction: ${String(action.direction)}`);
      }
      if (action.amount !== undefined && (!Number.isInteger(action.amount) || action.amount <= 0)) {
        return invalidOptionResult(`Invalid scroll amount: ${String(action.amount)}`);
      }
      argv = [...sessionPrefix, "scroll", action.ref!];
      if (action.direction) argv.push("--direction", action.direction);
      if (action.amount !== undefined) argv.push("--amount", String(action.amount));
      break;
  }

  return invokeDesktopOnce(binary, argv, decision, env, timeoutMs, stdinInput);
}

export type ExecuteDesktopBatchOptions = SnapshotOptions & {
  access: AccessMode;
  approvedFingerprints?: ElementFingerprint[];
  /** Reuse a caller-supplied snapshot instead of capturing one upfront (useful for deterministic dry runs/tests). */
  initialSnapshot?: AccessibilitySnapshot;
  /** Capture one final readback snapshot after all steps succeed to verify resulting UI state. */
  verifyFinalSnapshot?: boolean;
};

export type ExecuteDesktopBatchStepRecord = {
  id: string;
  snapshotId: string;
  result: ExecuteDesktopResult;
};

export type ExecuteDesktopBatchResult = {
  status: "completed" | "approval_required" | "denied" | "stale_ref" | "failed";
  snapshotCount: number;
  initialSnapshotId?: string;
  finalSnapshotId?: string;
  finalSnapshot?: AccessibilitySnapshot;
  completedStepIds: string[];
  stoppedAtStepId?: string;
  askCard?: AskCard;
  retryAllowed: false;
  error?: string;
  steps: ExecuteDesktopBatchStepRecord[];
};

export type ResolvedTargetElement =
  | { status: "resolved"; ref: string; element?: AccessibilityElement }
  | { status: "missing"; ref: string }
  | { status: "ambiguous"; count: number; label: string; role?: string };

export function resolveTargetElement(
  step: Pick<DesktopStepSpec, "id" | "ref" | "targetLabel" | "targetRole">,
  snapshot: AccessibilitySnapshot,
): ResolvedTargetElement {
  if (step.ref) {
    return {
      status: "resolved",
      ref: step.ref,
      element: snapshot.elements.find((e) => e.ref === step.ref),
    };
  }
  if (step.targetLabel) {
    const wantedLabel = step.targetLabel.trim();
    const wantedRole = step.targetRole?.trim().toLowerCase();
    const matches = snapshot.elements.filter(
      (el) => el.label.trim() === wantedLabel && (!wantedRole || el.role.trim().toLowerCase() === wantedRole),
    );
    if (matches.length === 1) {
      return { status: "resolved", ref: matches[0].ref, element: matches[0] };
    }
    if (matches.length > 1) {
      return {
        status: "ambiguous",
        count: matches.length,
        label: wantedLabel,
        ...(step.targetRole && { role: step.targetRole.trim() }),
      };
    }
  }
  // Missing ref triggers STALE_REF inside classifyDesktopAction rather than guessing another element.
  return { status: "missing", ref: `@${snapshot.snapshotId}:missing_${step.id}` };
}

/**
 * Execute a multi-step desktop action batch under a single Observe -> Classify -> Act security boundary.
 * Inspired by Cua Driver's `run_steps` batching to eliminate per-field LLM round-trips while preserving
 * zero-focus-kit's STALE_REF hard-stops, credential denies, `--stdin` typing, and non-blocking approval cards.
 */
export function executeDesktopBatch(
  steps: DesktopStepSpec[],
  options: ExecuteDesktopBatchOptions,
): ExecuteDesktopBatchResult {
  const records: ExecuteDesktopBatchStepRecord[] = [];
  const completedStepIds: string[] = [];
  let snapshotCount = 0;

  const captureSnapshot = (): AccessibilitySnapshot => {
    snapshotCount++;
    return takeDesktopSnapshot({
      app: options.app,
      windowId: options.windowId,
      surface: options.surface,
      interactiveOnly: options.interactiveOnly,
      compact: options.compact,
      skeleton: options.skeleton,
      session: options.session,
      desktopBinary: options.desktopBinary,
      env: options.env,
      timeoutMs: options.timeoutMs,
    });
  };

  let snapshot: AccessibilitySnapshot;
  try {
    snapshot = options.initialSnapshot ?? captureSnapshot();
  } catch (error) {
    return {
      status: "failed",
      snapshotCount,
      completedStepIds,
      retryAllowed: false,
      error: (error as Error).message,
      steps: records,
    };
  }

  const initialSnapshotId = snapshot.snapshotId;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const resolved = resolveTargetElement(step, snapshot);
    if (resolved.status === "ambiguous") {
      const msg = `AMBIGUOUS_TARGET: ${resolved.count} elements matched label "${resolved.label}"${resolved.role ? ` (role=${resolved.role})` : ""}`;
      const decision: PolicyDecision = {
        decision: "deny",
        code: "STALE_REF",
        category: "stale_ref",
        reason: msg,
      };
      records.push({
        id: step.id,
        snapshotId: snapshot.snapshotId,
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
        snapshotCount,
        initialSnapshotId,
        finalSnapshotId: snapshot.snapshotId,
        completedStepIds,
        stoppedAtStepId: step.id,
        retryAllowed: false,
        error: msg,
        steps: records,
      };
    }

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
        access: options.access,
        approvedFingerprints: options.approvedFingerprints,
        stepId: step.id,
        session: options.session,
        desktopBinary: options.desktopBinary,
        env: options.env,
        timeoutMs: options.timeoutMs,
      },
    );
    records.push({ id: step.id, snapshotId: snapshot.snapshotId, result });

    if (result.status === "approval_required") {
      return {
        status: "approval_required",
        snapshotCount,
        initialSnapshotId,
        finalSnapshotId: snapshot.snapshotId,
        completedStepIds,
        stoppedAtStepId: step.id,
        askCard: result.askCard,
        retryAllowed: false,
        steps: records,
      };
    }

    if (result.status === "stale_ref") {
      return {
        status: "stale_ref",
        snapshotCount,
        initialSnapshotId,
        finalSnapshotId: snapshot.snapshotId,
        completedStepIds,
        stoppedAtStepId: step.id,
        retryAllowed: false,
        error: `${result.errorCode}: ${result.stderr || result.stdout}`.trim(),
        steps: records,
      };
    }

    if (result.status === "denied") {
      const isStale = result.decision.code === "STALE_REF" || result.decision.code === "INVALID_ARGS";
      return {
        status: isStale ? "stale_ref" : "denied",
        snapshotCount,
        initialSnapshotId,
        finalSnapshotId: snapshot.snapshotId,
        completedStepIds,
        stoppedAtStepId: step.id,
        retryAllowed: false,
        error: `${result.decision.code}: ${result.decision.reason}`,
        steps: records,
      };
    }

    if (result.status === "failed") {
      return {
        status: "failed",
        snapshotCount,
        initialSnapshotId,
        finalSnapshotId: snapshot.snapshotId,
        completedStepIds,
        stoppedAtStepId: step.id,
        retryAllowed: false,
        error: `${result.errorCode}: ${result.stderr || result.stdout}`.trim(),
        steps: records,
      };
    }

    completedStepIds.push(step.id);

    const hasMoreSteps = i + 1 < steps.length;
    if (step.refreshAfter && hasMoreSteps) {
      try {
        snapshot = captureSnapshot();
      } catch (error) {
        return {
          status: "failed",
          snapshotCount,
          initialSnapshotId,
          finalSnapshotId: snapshot.snapshotId,
          completedStepIds,
          stoppedAtStepId: step.id,
          retryAllowed: false,
          error: `refreshAfter snapshot failed: ${(error as Error).message}`,
          steps: records,
        };
      }
    }
  }

  let finalSnapshot: AccessibilitySnapshot | undefined;
  if (options.verifyFinalSnapshot) {
    try {
      finalSnapshot = captureSnapshot();
      snapshot = finalSnapshot;
    } catch (error) {
      return {
        status: "failed",
        snapshotCount,
        initialSnapshotId,
        finalSnapshotId: snapshot.snapshotId,
        completedStepIds,
        retryAllowed: false,
        error: `verifyFinalSnapshot failed: ${(error as Error).message}`,
        steps: records,
      };
    }
  }

  return {
    status: "completed",
    snapshotCount,
    initialSnapshotId,
    finalSnapshotId: snapshot.snapshotId,
    ...(finalSnapshot && { finalSnapshot }),
    completedStepIds,
    retryAllowed: false,
    steps: records,
  };
}
