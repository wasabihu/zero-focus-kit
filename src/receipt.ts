// Protocol-compliant agent-autoloop receipt formatter, sanitizer, and validator.
// Conforms strictly to agent-autoloop/protocol/schema.json ($defs/ask, $defs/notice, $defs/result).
import type { AskCard, AutoloopReceipt } from "./types.ts";

const RECEIPT_FIELDS = new Set(["ask", "notice", "resolve", "later", "events"]);
const BLOCK_RE = /(?<=^|\n)[ \t]*```agent-autoloop[ \t]*\r?\n((?:[^\n]*\n)*?)[ \t]*```[ \t]*(?=\r?\n|$)/g;
const JSON_BLOCK_RE = /(?<=^|\n)[ \t]*```json[ \t]*\r?\n((?:[^\n]*\n)*?)[ \t]*```[ \t]*(?=\r?\n|$)/g;
const OPENED_RE = /(?<=^|\n)[ \t]*```agent-autoloop[ \t]*\r?\n/;
const FAILED_PREFIXES = ["没跑成", "FAILED"];
const NOTHING_PREFIXES = ["没事可做", "NOTHING"];

/** Truncate by Unicode code points (matching agent-autoloop's codepoint length caps). */
export function fitCodePoints(text: string, maxCodePoints: number): string {
  const chars = [...text];
  if (chars.length <= maxCodePoints) return text;
  return chars.slice(0, maxCodePoints).join("");
}

/**
 * Neutralize untrusted text (from external events or Accessibility Tree labels) so it cannot forge
 * an `agent-autoloop` markdown fence or smuggle control characters into human-facing cards.
 */
export function sanitizeUntrustedText(text: string, maxCodePoints = 500): string {
  const cleaned = text
    .replaceAll("\r\n", "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/`{3,}/g, "'''")
    .trim();
  return fitCodePoints(cleaned, maxCodePoints);
}

export function validateAskCard(card: AskCard): string | null {
  if (!card.title || !/\S/.test(card.title) || [...card.title].length > 200) {
    return "ask.title must be a non-empty string within 200 characters";
  }
  if (!card.text || !/\S/.test(card.text) || [...card.text].length > 4000) {
    return "ask.text must be a non-empty string within 4000 characters";
  }
  if (!Array.isArray(card.options) || card.options.length < 2 || card.options.length > 5) {
    return "ask.options must contain 2 to 5 items";
  }
  for (const option of card.options) {
    if (typeof option !== "string" || !/\S/.test(option) || [...option].length > 200) {
      return "each ask.options entry must be non-empty and within 200 characters";
    }
  }
  if (card.recommend !== undefined) {
    if (!Number.isInteger(card.recommend) || card.recommend < 0 || card.recommend >= card.options.length) {
      return "ask.recommend must be an integer index within ask.options";
    }
  }
  if (card.about !== undefined && [...card.about].length > 4000) {
    return "ask.about must be within 4000 characters";
  }
  if (card.key !== undefined && [...card.key].length > 100) {
    return "ask.key must be within 100 characters";
  }
  return null;
}

export function validateReceipt(receipt: AutoloopReceipt): string | null {
  for (const key of Object.keys(receipt)) {
    if (!RECEIPT_FIELDS.has(key)) return `unknown receipt field: ${key}`;
  }
  if (receipt.ask !== undefined) {
    if (!Array.isArray(receipt.ask) || receipt.ask.length > 5) return "receipt.ask must have at most 5 items";
    for (const card of receipt.ask) {
      const err = validateAskCard(card);
      if (err) return err;
    }
  }
  if (receipt.notice !== undefined) {
    if (!Array.isArray(receipt.notice) || receipt.notice.length > 10) return "receipt.notice must have at most 10 items";
    for (const item of receipt.notice) {
      if (!item.title || !/\S/.test(item.title) || [...item.title].length > 200) return "invalid notice.title";
      if (!item.text || !/\S/.test(item.text) || [...item.text].length > 4000) return "invalid notice.text";
    }
  }
  return null;
}

/**
 * Format a turn's final message with a single-line conclusion and optional fenced `agent-autoloop` receipt block.
 */
export function formatReceiptMessage(firstLine: string, receipt?: AutoloopReceipt): string {
  const cleanFirstLine = sanitizeUntrustedText(firstLine.replace(/\s+/g, " "), 480) || "本轮执行结束";
  if (!receipt || Object.keys(receipt).length === 0) return cleanFirstLine;

  const problem = validateReceipt(receipt);
  if (problem) throw new Error(`Invalid agent-autoloop receipt: ${problem}`);

  return `${cleanFirstLine}\n\n\`\`\`agent-autoloop\n${JSON.stringify(receipt)}\n\`\`\``;
}

export type ParsedReceiptMessage = {
  outcome: "done" | "nothing" | "failed";
  summary?: string;
  error?: string;
  receipt?: AutoloopReceipt;
  problem?: string;
};

/**
 * Mirrors agent-autoloop/worker/contract.ts `readMessage()` + schema validation so plugins and tests
 * verify exact protocol compatibility without importing engine internals.
 */
export function parseReceiptMessage(said: string): ParsedReceiptMessage {
  if (!said.trim()) return { outcome: "failed", error: "没留下结果" };

  const blocks = [...said.matchAll(BLOCK_RE)];
  const lines = said.replace(BLOCK_RE, "").split("\n");
  const firstLine = lines.map((line) => line.trim()).find(Boolean) ?? "";
  const first = firstLine
    .replace(/^[#>*\s]+/, "")
    .replace(/\*\*/g, "")
    .trim();

  const rest = (prefix: string) => first.slice(prefix.length).replace(/^[\s:：]+/, "");
  const failed = FAILED_PREFIXES.find((prefix) => first.startsWith(prefix));
  const nothing = NOTHING_PREFIXES.find((prefix) => first.startsWith(prefix));

  let parsed: ParsedReceiptMessage = { outcome: "done", summary: first };
  if (failed) parsed = { outcome: "failed", error: rest(failed) || "没说原因" };
  else if (nothing) parsed = { outcome: "nothing", summary: rest(nothing) };

  const rawBlock = blocks.at(-1)?.[1];
  if (rawBlock === undefined && OPENED_RE.test(said)) {
    return { ...parsed, problem: "回执的代码块没有结尾：结尾的 ``` 要单独占一行" };
  }
  if (rawBlock === undefined) {
    const jsonCandidate = [...said.matchAll(JSON_BLOCK_RE)].at(-1)?.[1];
    if (jsonCandidate !== undefined) {
      try {
        const value = JSON.parse(jsonCandidate);
        const keys = value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
        if (keys.length > 0 && keys.every((key) => RECEIPT_FIELDS.has(key))) {
          return { ...parsed, problem: "疑似回执的 JSON 代码块必须标记为 agent-autoloop" };
        }
      } catch (error) {
        // Ordinary non-receipt JSON is ignored.
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    return parsed;
  }

  let receiptObj: unknown;
  try {
    receiptObj = JSON.parse(rawBlock);
  } catch (error) {
    return { ...parsed, problem: `不是合法的 JSON：${(error as Error).message}` };
  }
  if (typeof receiptObj !== "object" || receiptObj === null || Array.isArray(receiptObj)) {
    return { ...parsed, problem: "回执要是一个 JSON 对象" };
  }
  const validationError = validateReceipt(receiptObj as AutoloopReceipt);
  if (validationError) return { ...parsed, problem: validationError };

  return { ...parsed, receipt: receiptObj as AutoloopReceipt };
}
