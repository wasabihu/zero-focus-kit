// Failure modes: sessfork preflight opens ~/.sessfork/state.json or keys.json directly instead of calling redacted
// `sessfork --status --json`; domain/URL normalization misses subdomains or SPA LocalStorage-only origins; expired
// cookies (active === 0) are treated as ready; or missing auth/CLI crashes instead of emitting a non-blocking ask card.
import assert from "node:assert/strict";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { checkSessforkPreflight, normalizeDomain } from "../src/sessfork.ts";
import { cleanEnv, makeTempDir, writeNodeCli } from "./helpers.ts";

const scratch = makeTempDir("sessfork");
after(() => rmSync(scratch, { recursive: true, force: true }));

test("normalizeDomain strips protocol, path, port, and leading dot cleanly", () => {
  assert.equal(normalizeDomain("https://GitHub.com/owner/repo?tab=issues"), "github.com");
  assert.equal(normalizeDomain("http://localhost:3000/dashboard"), "localhost");
  assert.equal(normalizeDomain(".linear.app"), "linear.app");
  assert.equal(normalizeDomain("api.x.com"), "api.x.com");
});

test("preflight matches active cookies, parent cookie domain, and LocalStorage-only SPA origins without reading secrets", () => {
  const secretState = join(scratch, "state.json");
  const secretKeys = join(scratch, "keys.json");
  writeFileSync(secretState, '{"cookies":[{"value":"TOP_SECRET"}]}', "utf8");
  writeFileSync(secretKeys, '{"chrome":"TOP_SECRET_KEY"}', "utf8");
  // Make secret files completely unreadable to prove preflight NEVER attempts to open them directly.
  chmodSync(secretState, 0o000);
  chmodSync(secretKeys, 0o000);

  const binDir = join(scratch, "bin-ok");
  const fakeSessfork = writeNodeCli(
    binDir,
    "sessfork",
    `
    const args = process.argv.slice(2);
    if (!args.includes("--status") || !args.includes("--json")) {
      process.stderr.write("only --status --json is permitted for preflight");
      process.exit(90);
    }
    process.stdout.write(JSON.stringify({
      exists: true,
      path: ${JSON.stringify(secretState)},
      hot_reload_path: ${JSON.stringify(join(scratch, ".sessfork-state.json"))},
      total_cookies: 21,
      total_origins: 2,
      total_local_storage_keys: 14,
      domains: {
        "github.com": { active: 20, expired: 0, http_only: 11 },
        "expired.example.com": { active: 0, expired: 3, http_only: 2 }
      },
      origins: {
        "https://app.supabase.com": 14
      },
      wired_mcp_configs: [],
      cached_key_browsers: []
    }));
    `,
  );

  try {
    const ok = checkSessforkPreflight(["https://api.github.com/repos", "app.supabase.com"], {
      sessforkBinary: fakeSessfork,
      env: cleanEnv(),
    });
    assert.equal(ok.available, true);
    assert.equal(ok.ready, true);
    assert.deepEqual(ok.missingDomains, []);
    assert.equal(ok.askCard, undefined);
    // Ensure zero secret tokens ever appear in serialized output
    const serialized = JSON.stringify(ok);
    assert.ok(!serialized.includes("TOP_SECRET"));

    // Expired cookies (active: 0) or missing domain must fail preflight and emit an agent-autoloop ask card
    const missing = checkSessforkPreflight(["github.com", "expired.example.com", "notion.so"], {
      sessforkBinary: fakeSessfork,
      env: cleanEnv(),
    });
    assert.equal(missing.available, true);
    assert.equal(missing.ready, false);
    assert.deepEqual(missing.missingDomains, ["expired.example.com", "notion.so"]);
    assert.ok(missing.askCard, "missing auth must generate an ask card instead of blocking");
    assert.ok(missing.askCard.options.length >= 2 && missing.askCard.options.length <= 5);
    assert.match(missing.askCard.text, /expired\.example\.com/);
    assert.match(missing.askCard.text, /notion\.so/);
  } finally {
    chmodSync(secretState, 0o600);
    chmodSync(secretKeys, 0o600);
  }
});

test("missing sessfork binary returns structured unavailable result with non-blocking ask card", () => {
  const res = checkSessforkPreflight(["github.com"], {
    sessforkBinary: join(scratch, "missing-sessfork"),
    env: cleanEnv({ PATH: "" }),
  });
  assert.equal(res.available, false);
  assert.equal(res.ready, false);
  assert.deepEqual(res.missingDomains, ["github.com"]);
  assert.ok(res.askCard);
  assert.equal(res.askCard.options.length, 2);
});

test("src/sessfork.ts source never calls filesystem read APIs on state.json or keys.json", () => {
  const source = readFileSync(join(import.meta.dirname, "..", "src", "sessfork.ts"), "utf8");
  assert.ok(!/\breadFile(?:Sync)?\b/.test(source), "sessfork.ts must not read files directly");
  assert.ok(!/\bopen(?:Sync)?\b/.test(source), "sessfork.ts must not open files directly");
});

test("preflight aggregates active cookies across leading-dot and host entries so active:0 does not shadow active>0", () => {
  const binDir = join(scratch, "bin-agg");
  const fakeSessfork = writeNodeCli(
    binDir,
    "sessfork",
    `
    console.log(JSON.stringify({
      exists: true,
      domains: {
        ".github.com": { active: 3, expired: 0 },
        "github.com": { active: 5, expired: 0 },
        ".foo.com": { active: 0, expired: 2 },
        "foo.com": { active: 4, expired: 0 }
      },
      origins: {}
    }));
    `,
  );

  const res = checkSessforkPreflight(["github.com", "foo.com"], {
    sessforkBinary: fakeSessfork,
    env: cleanEnv(),
  });
  assert.equal(res.ready, true);
  assert.deepEqual(res.missingDomains, []);
  const gh = res.checkedDomains.find((d) => d.domain === "github.com");
  const foo = res.checkedDomains.find((d) => d.domain === "foo.com");
  assert.equal(gh?.activeCookies, 8);
  assert.equal(foo?.activeCookies, 4);
});
