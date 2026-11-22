// Protocol-compliant agent-autoloop Source plugin (synchronous, zero network calls).
// Verifies HMAC-SHA256 signature in `x-zero-focus-signature` and maps payloads into strictly validated events.
// In rules.json:   "sources": { "zerofocus": { "name": "Zero-Focus", "adapter": "zero-focus-source" } }
// In secrets.env:  AGENT_AUTOLOOP_SECRET_ZEROFOCUS=<shared-secret>
import { createHmac, timingSafeEqual } from "node:crypto";

type SourceInput = {
  headers: Record<string, string | string[] | undefined>;
  body: string;
  secret: string;
};

type AutoloopEvent = {
  id: string;
  type: string;
  subject?: string;
  summary?: string;
  detail?: string;
  link?: string;
};

const TYPE_SEGMENT_RE = /^[a-z0-9_.-]{1,48}$/;
const SUBJECT_RE = /^[A-Za-z0-9#._:/@-]{1,100}$/;
const LINK_RE = /^https?:\/\/[\x21-\x7e]{1,490}$/;

function fitCodePoints(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

function headerValue(headers: SourceInput["headers"], key: string): string {
  const value = headers[key] ?? headers[key.toLowerCase()];
  if (Array.isArray(value)) return value[0] ?? "";
  return typeof value === "string" ? value : "";
}

export default function zeroFocusSource({ headers, body, secret }: SourceInput): AutoloopEvent[] {
  if (!secret) throw new Error("missing webhook secret");

  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const given = Buffer.from(headerValue(headers, "x-zero-focus-signature"));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new Error("invalid signature");
  }

  const payload = JSON.parse(body) as Record<string, unknown>;
  const kind = typeof payload.kind === "string" ? payload.kind.trim().toLowerCase() : "";
  if (kind === "ping") return [];
  if (!TYPE_SEGMENT_RE.test(kind)) throw new Error(`invalid event kind: ${kind}`);

  const id = typeof payload.id === "string" ? fitCodePoints(payload.id.trim(), 200) : "";
  if (!id) throw new Error("missing event id");

  const event: AutoloopEvent = {
    id,
    type: `zerofocus.${kind}`,
  };

  if (payload.subject !== undefined && payload.subject !== null && payload.subject !== "") {
    const subject = String(payload.subject);
    if (!SUBJECT_RE.test(subject)) throw new Error(`invalid subject identifier: ${subject}`);
    event.subject = subject;
  }

  if (typeof payload.summary === "string" && payload.summary.trim()) {
    event.summary = fitCodePoints(payload.summary.trim(), 200);
  }
  if (typeof payload.detail === "string" && payload.detail.trim()) {
    event.detail = fitCodePoints(payload.detail.trim(), 4000);
  }
  if (payload.link !== undefined && payload.link !== null && payload.link !== "") {
    const link = String(payload.link);
    if (!LINK_RE.test(link)) throw new Error(`invalid ASCII link: ${link}`);
    event.link = link;
  }

  return [event];
}
