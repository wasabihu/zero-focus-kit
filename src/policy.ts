// Deterministic risk policy classifier for OS Accessibility Tree actions.
// Security invariant: UI labels and external event text are strictly untrusted data and can never grant "allow" overrides.
import type {
  AccessMode,
  AccessibilityElement,
  AccessibilitySnapshot,
  ContextAnswer,
  DesktopAction,
  ElementFingerprint,
  PolicyDecision,
  RiskCategory,
  TrustedApproval,
} from "./types.ts";

// Matches vercel-labs/agent-desktop snapshot-bound refs: @<snapshot_id>:<element_id>
const SNAPSHOT_REF_RE = /^@([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/;

const CREDENTIAL_ROLES = new Set(["axsecuretextfield", "password", "securetextfield", "passwordfield"]);
const CREDENTIAL_LABEL_RE =
  /\b(password|passcode|passwd|secret|api[\s_-]?key|private[\s_-]?key|access[\s_-]?token|bearer|otp|2fa|totp|cvv|cvc|pin)\b|密码|口令|验证码|密钥|私钥|银行卡号|安全码/i;

const PAYMENT_RE =
  /\b(pay|pay now|purchase|checkout|buy now|place order|transfer|wire|wire transfer|withdraw|charge|subscribe|confirm payment|settle|remit)\b|支付|付款|下单|结算|转账|汇款|提现|扣款|立即购买/i;

const DESTRUCTIVE_RE =
  /\b(delete|remove|erase|purge|destroy|drop|terminate|revoke|uninstall|wipe|reset all|format|close account|deactivate)\b|删除|移除|清空|销毁|注销|吊销|卸载|格式化|永久关闭/i;

const EXTERNAL_COMMIT_RE =
  /\b(submit|send|publish|post|broadcast|deploy|release|merge|approve|confirm|authorize|grant|sign|commit)\b|提交|发送|发布|群发|部署|上线|合并|批准|确认|授权|签发/i;

// Matches valid key names / combos (e.g. "tab", "return", "cmd+enter") while rejecting leading `-` CLI flags.
export const KEY_COMBO_RE = /^[A-Za-z0-9][A-Za-z0-9+_-]{0,63}$/;

const BUTTON_ACTIVATION_KEYS = new Set([
  "enter",
  "return",
  "space",
  "kp_enter",
  "numpad_enter",
  "cmd+enter",
  "ctrl+enter",
  "meta+enter",
  "cmd+return",
  "ctrl+return",
  "meta+return",
]);

const GLOBAL_COMMIT_COMBOS = new Set([
  "cmd+enter",
  "ctrl+enter",
  "meta+enter",
  "cmd+return",
  "ctrl+return",
  "meta+return",
]);

export type ParsedElementRef = {
  snapshotId: string;
  elementId: string;
};

export function parseElementRef(ref: string): ParsedElementRef | null {
  const match = SNAPSHOT_REF_RE.exec(ref);
  if (!match) return null;
  return { snapshotId: match[1], elementId: match[2] };
}

export function fingerprintOf(app: string, element: Pick<AccessibilityElement, "role" | "label">): ElementFingerprint {
  return {
    app: app.trim(),
    role: element.role.trim(),
    label: element.label.trim(),
  };
}

export function fingerprintsEqual(a: ElementFingerprint, b: ElementFingerprint): boolean {
  return a.app === b.app && a.role === b.role && a.label === b.label;
}

/**
 * Extract human-approved desktop action fingerprints ONLY from hub-delivered `context.answers`.
 * Untrusted `context.events` are never accepted as an approval source.
 */
export function extractTrustedApprovals(answers: ContextAnswer[]): TrustedApproval[] {
  const approved: TrustedApproval[] = [];
  for (const answer of answers) {
    // Option index 0 is reserved for explicit human approval ("批准执行").
    if (answer.choice !== 0 || typeof answer.about !== "string" || !answer.about.trim()) continue;
    try {
      const meta = JSON.parse(answer.about) as Record<string, unknown>;
      if (meta?.kind !== "zero-focus-approval") continue;
      if (typeof meta.stepId !== "string" || !meta.stepId.trim()) continue;
      const fp = meta.fingerprint as Record<string, unknown> | undefined;
      if (
        !fp ||
        typeof fp.app !== "string" ||
        typeof fp.role !== "string" ||
        typeof fp.label !== "string" ||
        !fp.role.trim() ||
        !fp.label.trim()
      ) {
        continue;
      }
      approved.push({
        stepId: meta.stepId,
        cardId: answer.card,
        fingerprint: { app: fp.app.trim(), role: fp.role.trim(), label: fp.label.trim() },
      });
    } catch (error) {
      // Non-JSON `about` belongs to other rules/cards; ignore SyntaxError safely.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return approved;
}

function isCredentialElement(element: AccessibilityElement): boolean {
  if (element.secure === true || element.sensitive === true) return true;
  if (CREDENTIAL_ROLES.has(element.role.trim().toLowerCase())) return true;
  return CREDENTIAL_LABEL_RE.test(element.label);
}

function matchHighRiskCategory(label: string): Exclude<RiskCategory, "credential" | "stale_ref" | "access"> | null {
  if (PAYMENT_RE.test(label)) return "payment";
  if (DESTRUCTIVE_RE.test(label)) return "destructive";
  if (EXTERNAL_COMMIT_RE.test(label)) return "external_commit";
  return null;
}

export type ClassifyOptions = {
  access: AccessMode;
  approvedFingerprints?: ElementFingerprint[];
};

export function classifyDesktopAction(
  action: DesktopAction,
  snapshot: AccessibilitySnapshot,
  options: ClassifyOptions,
): PolicyDecision {
  if (action.kind === "snapshot") {
    return { decision: "allow", code: "SAFE_READ", reason: "Read-only accessibility snapshot is always permitted." };
  }

  if (!action.ref || typeof action.ref !== "string") {
    return {
      decision: "deny",
      code: "INVALID_ARGS",
      category: "stale_ref",
      reason: "Desktop action requires a snapshot-bound element ref (@<snapshot_id>:<element_id>).",
    };
  }

  const parsedRef = parseElementRef(action.ref);
  if (!parsedRef) {
    return {
      decision: "deny",
      code: "INVALID_ARGS",
      category: "stale_ref",
      reason: `Rejected bare or malformed ref "${action.ref}"; refs must include their snapshot prefix.`,
    };
  }

  if (parsedRef.snapshotId !== snapshot.snapshotId) {
    return {
      decision: "deny",
      code: "STALE_REF",
      category: "stale_ref",
      reason: `Ref "${action.ref}" belongs to snapshot "${parsedRef.snapshotId}", but active snapshot is "${snapshot.snapshotId}". Take a fresh snapshot before acting.`,
    };
  }

  const element = snapshot.elements.find((candidate) => candidate.ref === action.ref);
  if (!element) {
    return {
      decision: "deny",
      code: "STALE_REF",
      category: "stale_ref",
      reason: `Ref "${action.ref}" no longer exists in snapshot "${snapshot.snapshotId}".`,
    };
  }

  // Credential/secret fields are hard-denied before any other rule — even in `full` mode or for `read`.
  if (isCredentialElement(element)) {
    return {
      decision: "deny",
      code: "CREDENTIAL_FIELD",
      category: "credential",
      element,
      reason: `Blocked automated ${action.kind} on credential/secret UI element (${element.role}: "${element.label}").`,
    };
  }

  if (action.kind === "press") {
    const trimmedKey = typeof action.key === "string" ? action.key.trim() : "";
    if (!KEY_COMBO_RE.test(trimmedKey)) {
      return {
        decision: "deny",
        code: "INVALID_ARGS",
        category: "stale_ref",
        element,
        reason: "Desktop press action requires a valid non-empty key combo (e.g. 'tab', 'return').",
      };
    }
  }

  const isMutating =
    action.kind === "click" ||
    action.kind === "type" ||
    action.kind === "set-value" ||
    action.kind === "press" ||
    action.kind === "focus" ||
    action.kind === "scroll";

  if (options.access === "read" && isMutating) {
    return {
      decision: "deny",
      code: "ACCESS_READ_ONLY",
      category: "access",
      element,
      reason: `Rule access is "read"; mutating desktop action "${action.kind}" is denied.`,
    };
  }

  if (isMutating && element.enabled === false) {
    return {
      decision: "deny",
      code: "DISABLED_ELEMENT",
      element,
      reason: `Target element "${element.label}" (${element.ref}) is disabled.`,
    };
  }

  const normalizedKey = action.kind === "press" && typeof action.key === "string" ? action.key.trim().toLowerCase() : "";
  const isActivating =
    action.kind === "click" || (action.kind === "press" && BUTTON_ACTIVATION_KEYS.has(normalizedKey));

  if (isActivating) {
    const riskCategory =
      matchHighRiskCategory(element.label) ??
      (GLOBAL_COMMIT_COMBOS.has(normalizedKey) ? "external_commit" : null);
    if (riskCategory) {
      const fp = fingerprintOf(snapshot.app ?? "", element);
      const isApproved = (options.approvedFingerprints ?? []).some((candidate) => fingerprintsEqual(candidate, fp));
      if (isApproved) {
        return {
          decision: "allow",
          code: "APPROVED_HIGH_RISK",
          category: riskCategory,
          element,
          fingerprint: fp,
          reason: `High-risk action (${riskCategory}) matches explicit human card approval for "${fp.label}".`,
        };
      }
      return {
        decision: "require_card_approval",
        code: "HIGH_RISK_ACTION",
        category: riskCategory,
        element,
        fingerprint: fp,
        recommendedOption: 1,
        reason: `High-risk desktop action (${riskCategory}) on "${element.label}" requires explicit human approval via agent-autoloop ask card.`,
      };
    }
  }

  return {
    decision: "allow",
    code: isMutating ? "SAFE_ACTION" : "SAFE_READ",
    element,
    reason: `Permitted ${action.kind} on non-destructive element "${element.label}".`,
  };
}
