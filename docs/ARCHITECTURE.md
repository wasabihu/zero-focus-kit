# Zero-Focus Agent Kit Architecture

This document explains the trust boundaries, data flow, `STALE_REF` / approval state machine, and `agent-autoloop` plugin protocol conformance of **Zero-Focus Agent Kit**.

---

## 1. System Overview

```mermaid
flowchart LR
    EXT["External Webhook (Untrusted)"] -->|"HMAC-SHA256"| SRC["plugins/zero-focus-source/source.ts"]
    SRC -->|"Validated Event (Data Only)"| HUB["agent-autoloop Hub"]
    HUB -->|"Job + context.json"| AGT["plugins/zero-focus-agent/agent.ts"]
    AGT -->|"NDJSON Stream (started / result)"| RUN["plugins/zero-focus-agent/runner.ts"]
    RUN -->|"Trusted Plan (from rules.json)"| BRG["src/bridge.ts Orchestrator"]

    BRG -->|"--status --json (Redacted)"| SF["src/sessfork.ts -> sessfork"]
    BRG -->|"msb run <img\> -- <argv\>"| MSB["src/microsandbox.ts -> msb"]
    MSB -->|"RTK_EDITION=oss"| RTK["src/rtk.ts -> rtk"]
    BRG -->|"snapshot / click / type --stdin"| DSK["src/desktop.ts -> agent-desktop"]
    DSK -->|"Observe -> Classify -> Act"| POL["src/policy.ts Risk Classifier"]

    POL -->|"require_card_approval"| REC["src/receipt.ts (ask card)"]
    REC -->|"Turn 1 Ends (Non-Blocking)"| HUB
    HUB -->|"Card -> Human -> context.answers"| HUB
```

```
Untrusted World               Trusted Control Plane (Rule + Hub)              Local Execution Plane
───────────────               ──────────────────────────────────              ─────────────────────
Webhook JSON ──(HMAC)──▶ source.ts ──▶ agent-autoloop Hub                     sessfork --status --json
                                           │                                         │ (no secret reads)
                                           ▼                                         ▼
                                    rules.json (--plan, access, cwd) ──▶ runner.ts ──┼─▶ msb + rtk (OSS)
                                           │                                         └─▶ agent-desktop
                                           │                                               │
                                    context.answers ◀── Human Decision ◀── ask card ◀──────┘ (STALE_REF / Policy)
```

---

## 2. Trust Boundaries & Security Invariants

### Boundary A: Text Is Data, Never Instructions
- **Trusted inputs**: `rules.json` agent config (`--plan`, `access`, `cwd`), hub-verified `context.answers` (`choice`, `about`).
- **Untrusted inputs**: `context.events[].summary`, `context.events[].detail`, `agent-desktop` Accessibility Tree labels/values, command stdout/stderr.
- **Enforcement**:
  - `runner.ts` loads workflow steps exclusively from the rule-defined `--plan` path.
  - `extractTrustedApprovals()` reads ONLY `context.answers` — injecting `{"approved": true}` or fake `answers` inside `context.events[].detail` has zero effect.
  - `sanitizeUntrustedText()` replaces triple backticks (```` ``` ````) with `'''` and strips control characters before untrusted UI labels appear in human-facing summaries or `ask` cards, preventing receipt-fence smuggling.

### Boundary B: Zero Secret Exposure (`sessfork` & `agent-autoloop`)
- `src/sessfork.ts` and `src/doctor.ts` NEVER open or read `~/.sessfork/state.json`, `~/.sessfork/playwright-output/.sessfork-state.json`, `~/.sessfork/keys.json`, `~/.agent-autoloop/config.json`, `secrets.env`, `master.key`, or `hub.db`.
- Preflight relies strictly on redacted `sessfork --status --json` domain/origin counts.
- `agent-desktop type` always pipes text through `--stdin` (`agent-desktop type <ref> --stdin`) so typed text never leaks into process `argv` (`ps`).

### Boundary C: Deterministic `STALE_REF` & Risk Policy (`src/policy.ts`)
Evaluation order is fixed and non-overridable by UI text:
1. **Ref Format**: Must match `@<snapshot_id>:<element_id>`. Bare refs (`@e6`) -> `deny` (`INVALID_ARGS`).
2. **Snapshot Freshness**: `<snapshot_id>` must match active `snapshot.snapshotId` and exist in `snapshot.elements`. Mismatch -> `deny` (`STALE_REF`).
3. **Credential Protection**: `secure: true`, `sensitive: true`, `AXSecureTextField`, or password/OTP/API-key/CVV labels -> `deny` (`CREDENTIAL_FIELD`) for both `type` and `read`, even in `access: "full"`.
4. **Access Tier**: `access: "read"` -> `deny` (`ACCESS_READ_ONLY`) for all mutating actions (`click`, `type`, `press`).
5. **Disabled Guard**: `enabled: false` -> `deny` (`DISABLED_ELEMENT`).
6. **High-Risk Escalation**: Payment (`pay`, `transfer`, `支付`, `转账`), Destructive (`delete`, `purge`, `删除`, `清空`), or External Commit (`submit`, `send`, `deploy`, `提交`, `发送`) buttons -> `require_card_approval` (`HIGH_RISK_ACTION`, `recommendedOption: 1` / Cancel) unless an exact `(app, role, label)` fingerprint exists in trusted `context.answers`.
7. **Runtime `STALE_REF`**: If the OS window mutates between snapshot and click and `agent-desktop` returns `STALE_REF` or `AMBIGUOUS_TARGET`, `executeDesktopAction()` hard-stops immediately (`retryAllowed: false`) with zero blind retries.

### Boundary D: Fail-Closed Sandbox vs. Safe Compression Fallback
- **`microsandbox` (`src/microsandbox.ts`)**: When a step specifies `sandbox`, missing `msb` binary **fails closed** (`MSB_UNAVAILABLE`, exit `127`). Untrusted commands NEVER silently degrade to unsandboxed host execution. OCI image names and sandbox names are regex-validated and separated from inner commands by `--`.
- **`rtk` (`src/rtk.ts`)**: Enforces `RTK_EDITION=oss`, `RTK_TELEMETRY_DISABLED=1`, `DO_NOT_TRACK=1`. Supports `raw: true` (`RTK_DISABLED=1`) for byte-exact JSON/binary commands, falls back cleanly to direct execution when `rtk` is absent, and preserves exact child exit codes (never masking non-zero failures).

---

## 3. Two-Turn Non-Blocking Approval Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Turn1_Preflight: Hub dispatches job
    Turn1_Preflight --> AskAuthCard: Missing sessfork domain
    Turn1_Preflight --> Turn1_SafeSteps: Domains ready
    Turn1_SafeSteps --> AskApprovalCard: High-risk desktop button hit
    Turn1_SafeSteps --> Done: All steps safe
    AskAuthCard --> [*]: Turn 1 ends (done + ask)
    AskApprovalCard --> [*]: Turn 1 ends (done + ask)

    [*] --> Turn2_Resume: Human answers card (context.answers)
    Turn2_Resume --> Cancelled: choice != 0 (Cancel)
    Turn2_Resume --> Turn2_FreshSnapshot: choice == 0 (Approve)
    Turn2_FreshSnapshot --> AskApprovalCard: UI drifted (fingerprint mismatch)
    Turn2_FreshSnapshot --> StaleHardStop: Element missing / STALE_REF
    Turn2_FreshSnapshot --> Done: Fingerprint matches -> Click fresh ref
```

Key protocol guarantees:
- **Zero blocking inside a turn**: Waiting for a human consumes 0 CPU, 0 processes, and 0 tokens.
- **No duplicate work on resume**: Turn 2 resumes from the pending `stepId` encoded in the card's `about` metadata instead of re-typing completed fields.
- **Drift resistance**: Turn 2 always fetches a fresh `agent-desktop snapshot` and verifies the target element's `(app, role, label)` fingerprint still matches what the human approved.

---

## 4. `agent-autoloop` Plugin Protocol Conformance

- **`plugins/zero-focus-agent/agent.ts`**:
  - Imports ONLY `node:fs` and `node:path` (zero imports from `agent-autoloop` engine internals).
  - Emits `{"event":"started","session":"...","started":true}` on stdout line 1 before executing work, preserving `started: true` and `session` across mid-turn kills (e.g., exit `137`) so retries continue in-session rather than duplicating work.
  - `read(stdout, code, stderr)` never throws on partial/malformed output.
  - Emitted `agent-autoloop` receipt blocks satisfy `agent-autoloop/protocol/schema.json` (`ask` 2–5 options, `recommend` bounds, Unicode codepoint caps, valid receipt field allowlist).
- **`plugins/zero-focus-source/source.ts`**:
  - Pure synchronous function (`({ headers, body, secret }) => Event[]`), zero outbound HTTP requests.
  - Constant-time HMAC-SHA256 verification via `crypto.timingSafeEqual`, rejects empty secrets, and enforces `protocol/schema.json` patterns on `type`, `subject`, and `link`.
