# Zero-Focus Agent Kit

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24-22c55e.svg)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/runtime%20dependencies-0-22c55e.svg)](package.json)

**English** · [简体中文](README.zh-CN.md) · [Architecture](docs/ARCHITECTURE.md)

**Run autonomous Web + native desktop + sandboxed CLI workflows in the background without stealing your browser window, mouse cursor, or attention — with deterministic `STALE_REF` guards and human-in-the-loop approval cards.**

Zero-Focus Agent Kit is a zero-dependency Node 24 native TypeScript package, CLI, Python bridge, and protocol-compliant external plugin pack for [`agent-autoloop`](https://github.com/KKKKhazix/agent-autoloop) that unifies five open-source primitives under one security boundary:

| Layer | Tool | Role in Zero-Focus Kit | Safety / Fallback Contract |
| :--- | :--- | :--- | :--- |
| **Headless Web Auth** | [`sessfork`](https://github.com/wasabihu/sessfork) | Domain-scoped Chrome Cookies + LocalStorage preflight (`--status --json`) | Never reads `~/.sessfork/state.json` or `keys.json`; emits non-blocking `ask` card if a domain is missing/expired |
| **Headless Native UI** | [`vercel-labs/agent-desktop`](https://github.com/vercel-labs/agent-desktop) | OS Accessibility Tree snapshots (`@<snap>:<elem>`) and headless `click` / `type --stdin` | Hard-stops on bare refs & `STALE_REF`; hard-denies password/OTP fields; escalates Submit/Pay/Delete/Send buttons to approval cards |
| **Hardware Isolation** | [`superradcompany/microsandbox`](https://github.com/superradcompany/microsandbox) | Ephemeral (`msb run <image> -- <cmd>`) & named microVM execution | **Fails closed** (`MSB_UNAVAILABLE`) when `msb` is absent — never silently downgrades untrusted commands to host execution |
| **Token Compression** | [`rtk`](https://github.com/rtk-ai/rtk) | Output compression enforcing `RTK_EDITION=oss` & `RTK_TELEMETRY_DISABLED=1` | Preserves exact non-zero exit codes; `--raw` bypass keeps machine-parsed JSON byte-exact; safe direct passthrough if `rtk` is absent |
| **Human Boundary** | [`agent-autoloop`](https://github.com/KKKKhazix/agent-autoloop) | External Agent (`plugins/zero-focus-agent/agent.ts`) & Source (`plugins/zero-focus-source/source.ts`) plugins | Non-blocking turns: pauses on `ask` card (`done`), resumes via fresh snapshot + fingerprint check ONLY from hub `context.answers` |

---

## Why Zero-Focus?

Most desktop/browser agent setups break down in three predictable ways:
1. **Focus theft**: Agents hijack your foreground Chrome tabs or yank your mouse cursor while you work.
2. **Stale-UI & blind-click accidents**: A dialog shifts between screenshot and click, or a prompt-injected label tricks an agent into clicking **Pay**, **Delete**, or **Submit**.
3. **Blocking turns & secret sprawl**: Long-running agents burn tokens waiting for confirmation or pull raw cookies and credentials into LLM prompts.

Zero-Focus Agent Kit enforces four invariants:
- **Zero window focus theft**: `sessfork` forks auth into headless Playwright; `agent-desktop` drives OS Accessibility APIs headlessly; `type` pipes input over `--stdin` (never argv).
- **Text is data, never instructions**: Untrusted event text (`context.events[].summary`/`detail`) and Accessibility Tree labels can never alter `cwd`, `access`, workflow plans, or spoof human approval — and triple-backtick fences inside UI labels are neutralized before entering cards.
- **Deterministic `STALE_REF` hard-stop**: Every ref must match `@<snapshot_id>:<element_id>` against the active snapshot. Pre-flight or runtime `STALE_REF` stops immediately with `retryAllowed: false` (no blind retries).
- **Non-blocking human approval**: Destructive, financial, or external-commit UI buttons end Turn 1 cleanly (`outcome: "done"`) with an `agent-autoloop` `ask` card (`recommend: 1` / Cancel). Turn 2 runs ONLY after a hub-verified `context.answers` approval (`choice: 0`), takes a **fresh** snapshot, verifies the element's `(app, role, label)` fingerprint hasn't drifted, and commits.

---

## Quickstart

Requires **Node.js >= 24** (native TypeScript execution, **0 npm runtime dependencies**).

### 1. Run preflight diagnostics (`zero-focus doctor`)

```bash
node --disable-warning=ExperimentalWarning bin/zero-focus.ts doctor
# Or machine-readable JSON (add --strict to exit 1 if any optional CLI is missing)
node --disable-warning=ExperimentalWarning bin/zero-focus.ts doctor --json
```

### 2. Run the interactive 2-turn demo (mocked CLIs, zero side effects)

```bash
npm run demo
```

The demo runs Turn 1 (preflight -> microVM + RTK OSS compression -> safe desktop form fill -> high-risk `Submit Expense` intercepted into an `agent-autoloop` `ask` card) followed by Turn 2 (human approves card -> fresh snapshot `snap_2` -> fingerprint verified -> click committed).

### 3. Classify any desktop Accessibility Tree action from stdin

```bash
cat <<'EOF' | node --disable-warning=ExperimentalWarning bin/zero-focus.ts classify
{
  "access": "edit",
  "snapshot": {
    "snapshotId": "s26u7pv9qta5g4",
    "app": "InvoiceApp",
    "elements": [
      { "ref": "@s26u7pv9qta5g4:e4", "role": "AXButton", "label": "Confirm Payment $500", "enabled": true }
    ]
  },
  "action": { "kind": "click", "ref": "@s26u7pv9qta5g4:e4" }
}
EOF
```

### 4. Run a guarded desktop step batch (`run-steps`)

Pack multi-step form fills into a single snapshot + action batch (supporting per-step `refreshAfter` and optional `verifyFinalSnapshot` readback) without per-field LLM round-trips—while still hard-stopping on `STALE_REF`, credential fields, or high-risk buttons:

```bash
cat <<'EOF' | node --disable-warning=ExperimentalWarning bin/zero-focus.ts run-steps
{
  "app": "CRM",
  "access": "edit",
  "interactiveOnly": true,
  "verifyFinalSnapshot": true,
  "steps": [
    { "id": "memo", "kind": "set-value", "targetLabel": "Memo", "text": "Followed up via email" },
    { "id": "submit", "kind": "click", "targetLabel": "Submit Order" }
  ]
}
EOF
```

### 5. Wrap CLI commands with `rtk` OSS compression or `microsandbox`

```bash
# RTK Apache-2.0 OSS compression (RTK_EDITION=oss, telemetry off, exact exit code)
node --disable-warning=ExperimentalWarning bin/zero-focus.ts exec -- git status

# Byte-exact JSON/raw bypass mode (RTK_DISABLED=1)
node --disable-warning=ExperimentalWarning bin/zero-focus.ts exec --raw -- node -e 'console.log(JSON.stringify({ok:true}))'

# Hardware-isolated microVM execution (fails closed if `msb` is not installed)
node --disable-warning=ExperimentalWarning bin/zero-focus.ts exec --sandbox alpine:3.20 -- echo "hello from microVM"
```

---

## Using as an `agent-autoloop` External Plugin

Zero-Focus exposes root `agent.ts` and `source.ts` entrypoints so it installs directly with a single `agent-autoloop add` command:

```bash
agent-autoloop add https://github.com/wasabihu/zero-focus-kit
```

This installs both adapters under `~/.agent-autoloop/plugins/zero-focus-kit/`:

- `agent.ts` → `plugins/zero-focus-agent/agent.ts` — Agent adapter implementing `command(turn)`, `read(stdout, code, stderr)`, `link(session)`, and `check(program)` with NDJSON streaming (`started: true` emitted immediately so mid-turn kills retry in-session). Optional trusted `--desktop-bin` / `--sessfork-bin` flags can also be passed in `rules.json` `command`.
- `source.ts` → `plugins/zero-focus-source/source.ts` — Synchronous HMAC-SHA256 (`timingSafeEqual`) webhook source adapter translating signed JSON triggers into validated `agent-autoloop` events.

Reference `"adapter": "zero-focus-kit"` and `"use": "zero-focus-kit"` in `rules.json` (see [examples/rules.zero-focus.json](examples/rules.zero-focus.json)), and add `AGENT_AUTOLOOP_SECRET_ZEROFOCUS=<your-secret>` to `secrets.env`.

> Prefer separate plugin names? Symlinking `plugins/zero-focus-agent` and `plugins/zero-focus-source` into `~/.agent-autoloop/plugins/` also remains supported.

---

## Verified Scope & Optional Dependencies

All four external CLIs (`sessfork`, `agent-desktop`, `microsandbox`, `rtk`) are optional and follow explicit safety contracts when absent (`microsandbox` fails closed; `sessfork` emits a non-blocking `ask` card; `rtk` falls back to direct execution).

- **Verified live**: macOS (Apple Silicon) + Node 24 + `agent-desktop v1.4.0` read-only accessibility snapshots/reads + `rtk` OSS mode + real isolated `agent-autoloop` hub (`agent-autoloop add` and two-turn approval card flow).
- **Unit / contract tested**: Windows & cross-platform CLI framing, guarded multi-step batches (`executeDesktopBatch` / `run-steps` with `refreshAfter` and `verifyFinalSnapshot`), `STALE_REF` / `SNAPSHOT_NOT_FOUND` hard-stops, UI drift protection, HMAC verification, fail-closed `microsandbox`, and Python bridge round-trips (`npm test` runs cleanly with zero external binaries required).

---

## Python Bridge (Zero Dependencies)

Python >= 3.9 workflows can invoke the same policy engine, preflight checker, and turn runner via [`python/zero_focus_bridge.py`](python/zero_focus_bridge.py):

```python
from python.zero_focus_bridge import ZeroFocusBridge

bridge = ZeroFocusBridge()
report = bridge.doctor()
decision = bridge.classify(
    action={"kind": "click", "ref": "@s1:e2"},
    snapshot={
        "snapshotId": "s1",
        "app": "Billing",
        "elements": [{"ref": "@s1:e2", "role": "AXButton", "label": "Pay Invoice", "enabled": True}],
    },
    access="edit",
)
assert decision["decision"] == "require_card_approval"
```

---

## Development & Tests

All tests use isolated temporary directories and executable fake CLIs (never touching real Chrome profiles, real desktop apps, or `~/.agent-autoloop`). Every test file begins with the explicit failure modes it guards against.

```bash
# Run full Node native test suite
npm test

# Typecheck (if TypeScript is installed)
npm run typecheck
```

## Security Audits & Commercial Support

Need an independent pre-launch security review for your SaaS, multi-tenant auth/RLS boundaries, or AI/MCP agent stack? I offer fixed-scope **48-hour async written security audits** (zero calls, redacted PoCs, and optional merge-ready patches): [wasabihu.github.io/blog/audit](https://wasabihu.github.io/blog/audit/) · [All open-source & commercial work](https://wasabihu.github.io/blog/work/).

## License

[MIT](LICENSE)
