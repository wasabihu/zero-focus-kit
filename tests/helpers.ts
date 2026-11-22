// Shared test helpers: isolated temp directories and real executable fake CLIs (never touching real Chrome or desktop apps).
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `zero-focus-${prefix}-`));
}

export function writeExecutable(dir: string, name: string, script: string): string {
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, name);
  writeFileSync(filePath, script, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

export function writeNodeCli(dir: string, name: string, body: string): string {
  const script = `#!${process.execPath}\n${body}\n`;
  return writeExecutable(dir, name, script);
}

export function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key.startsWith("AGENT_AUTOLOOP_") ||
      key.startsWith("RTK_") ||
      key === "DO_NOT_TRACK" ||
      key === "NODE_TEST_CONTEXT"
    ) {
      continue;
    }
    env[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}
