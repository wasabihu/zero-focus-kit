// Shared domain types for Zero-Focus Agent Kit (Node 24 native TypeScript, zero runtime dependencies).

export type AccessMode = "read" | "edit" | "full";

export type AccessibilityElement = {
  ref: string;
  role: string;
  label: string;
  value?: string;
  enabled?: boolean;
  secure?: boolean;
  sensitive?: boolean;
};

export type AccessibilitySnapshot = {
  snapshotId: string;
  app?: string;
  window?: string;
  windowId?: string;
  complete?: boolean;
  elements: AccessibilityElement[];
};

export type DesktopActionKind = "snapshot" | "read" | "click" | "type" | "set-value" | "press" | "focus" | "scroll";

export type ScrollDirection = "up" | "down" | "left" | "right";

export type DesktopAction = {
  kind: DesktopActionKind;
  ref?: string;
  text?: string;
  key?: string;
  direction?: ScrollDirection;
  amount?: number;
};

export type ElementFingerprint = {
  app: string;
  role: string;
  label: string;
};

export type RiskCategory = "payment" | "destructive" | "external_commit" | "credential" | "stale_ref" | "access";

export type PolicyCode =
  | "SAFE_READ"
  | "SAFE_ACTION"
  | "APPROVED_HIGH_RISK"
  | "INVALID_ARGS"
  | "STALE_REF"
  | "CREDENTIAL_FIELD"
  | "ACCESS_READ_ONLY"
  | "DISABLED_ELEMENT"
  | "HIGH_RISK_ACTION";

export type PolicyDecision = {
  decision: "allow" | "require_card_approval" | "deny";
  code: PolicyCode;
  reason: string;
  category?: RiskCategory;
  element?: AccessibilityElement;
  fingerprint?: ElementFingerprint;
  recommendedOption?: number;
};

export type AskCard = {
  title: string;
  text: string;
  options: string[];
  recommend?: number;
  about?: string;
  key?: string;
};

export type NoticeCard = {
  title: string;
  text: string;
  key?: string;
  fyi?: boolean;
};

export type ResolveItem = {
  card: number;
  reason: string;
};

export type LaterItem =
  | { key: string; at: string; about: string }
  | { key: string; cancel: true; about?: string };

export type ReceiptEvent = {
  id: string;
  type: string;
  subject?: string;
  summary?: string;
  detail?: string;
  link?: string;
};

export type AutoloopReceipt = {
  ask?: AskCard[];
  notice?: NoticeCard[];
  resolve?: ResolveItem[];
  later?: LaterItem[];
  events?: ReceiptEvent[];
};

export type ContextEvent = {
  id: string;
  source?: string;
  sourceName?: string;
  type: string;
  subject?: string | null;
  summary?: string | null;
  detail?: string | null;
  link?: string | null;
  receivedAt?: string;
};

export type ContextAnswer = {
  card: number;
  title: string;
  options: string[];
  choice: number | null;
  chosen?: string | null;
  text?: string | null;
  about?: string | null;
  by?: string | null;
  at?: string;
};

export type AutoloopContext = {
  events: ContextEvent[];
  answers: ContextAnswer[];
  timers: Array<{ key: string; about: string; at: string }>;
  waiting: Array<{ key: string; about: string; at: string }>;
  open: Array<{ card: number; title: string; text: string; at: string }>;
  decided: Array<{ card: number; title: string; choice: string; at: string }>;
};

export type CommandStepSpec = {
  id: string;
  command: string[];
  sandbox?: {
    image?: string;
    sandboxName?: string;
    memoryMb?: number;
    cpus?: number;
  };
  compressWithRtk?: boolean;
  raw?: boolean;
  timeoutMs?: number;
};

export type DesktopStepSpec = {
  id: string;
  kind: Exclude<DesktopActionKind, "snapshot">;
  /** Prefer explicit targetLabel so Turn 2 resolves against a fresh snapshot instead of reusing stale refs. */
  targetLabel?: string;
  targetRole?: string;
  /** Optional explicit snapshot-bound ref (e.g. for testing STALE_REF hard-stop). */
  ref?: string;
  text?: string;
  key?: string;
  direction?: ScrollDirection;
  amount?: number;
  /** Re-capture a fresh accessibility snapshot after this step succeeds (e.g. after switching tabs or opening a panel). */
  refreshAfter?: boolean;
};

export type WorkflowPlan = {
  name: string;
  requiredDomains?: string[];
  commands?: CommandStepSpec[];
  desktopApp?: string;
  desktopWindowId?: string;
  desktopSurface?: string;
  desktopSteps?: DesktopStepSpec[];
};

export type TrustedApproval = {
  stepId: string;
  fingerprint: ElementFingerprint;
  cardId: number;
};
