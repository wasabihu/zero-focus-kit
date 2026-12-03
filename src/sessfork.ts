// Domain-scoped sessfork preflight check.
// Security invariant: NEVER opens or reads ~/.sessfork/state.json, .sessfork-state.json, or keys.json.
// Relies strictly on redacted `sessfork --status --json` CLI output.
import { spawnSync } from "node:child_process";
import { fitCodePoints, sanitizeUntrustedText } from "./receipt.ts";
import { findExecutableOnPath, isExecutable } from "./rtk.ts";
import type { AskCard } from "./types.ts";

export type SessforkDomainStats = {
  active: number;
  expired: number;
  http_only?: number;
};

export type SessforkStatusJson = {
  exists?: boolean;
  path?: string;
  hot_reload_path?: string;
  total_cookies?: number;
  total_origins?: number;
  total_local_storage_keys?: number;
  domains?: Record<string, SessforkDomainStats>;
  origins?: Record<string, number>;
  wired_mcp_configs?: string[];
  cached_key_browsers?: string[];
};

export type DomainCheckResult = {
  domain: string;
  ready: boolean;
  activeCookies: number;
  localStorageKeys: number;
  matchedBy: "cookie_exact" | "cookie_parent" | "local_storage" | "none";
};

export type SessforkPreflightResult = {
  available: boolean;
  ready: boolean;
  checkedDomains: DomainCheckResult[];
  missingDomains: string[];
  totalDomainsCached: number;
  totalOriginsCached: number;
  askCard?: AskCard;
  error?: string;
};

export function normalizeDomain(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  let host = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      host = new URL(trimmed).hostname;
    } catch {
      host = trimmed.replace(/^https?:\/\//i, "").split(/[/?#]/)[0] ?? "";
    }
  } else {
    host = trimmed.split(/[/?#]/)[0] ?? "";
    host = host.split(":")[0] ?? "";
  }
  return host.replace(/^\.+/, "").toLowerCase();
}

function originHost(origin: string): string {
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return normalizeDomain(origin);
  }
}

function buildAuthAskCard(missingDomains: string[], available: boolean): AskCard {
  const cleanDomains = missingDomains.map((d) => sanitizeUntrustedText(d, 80)).filter(Boolean);
  const domainList = cleanDomains.join(" ");
  const text = available
    ? `以下站点尚未同步或登录态已过期：${cleanDomains.join("、")}。请在本机运行 sessfork ${domainList} 同步登录态后点击继续。`
    : `未检测到 sessfork 命令，无法验证 ${cleanDomains.join("、")} 的无头浏览器登录态。请先安装并同步登录后再继续。`;

  return {
    title: available ? "需要同步浏览器登录态" : "缺少 sessfork 登录态工具",
    text: fitCodePoints(text, 4000),
    options: ["已完成登录同步，继续执行", "跳过本次任务"],
    recommend: 0,
    key: fitCodePoints(`sessfork-auth:${cleanDomains.join(",")}`, 100),
    about: JSON.stringify({ kind: "sessfork-auth", missingDomains: cleanDomains }),
  };
}

export type SessforkPreflightOptions = {
  sessforkBinary?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

export function checkSessforkPreflight(
  requiredDomains: string[],
  options: SessforkPreflightOptions = {},
): SessforkPreflightResult {
  const normalized = [...new Set(requiredDomains.map(normalizeDomain).filter(Boolean))];
  const env = options.env ?? process.env;
  const binary = options.sessforkBinary
    ? isExecutable(options.sessforkBinary)
      ? options.sessforkBinary
      : null
    : findExecutableOnPath("sessfork", env.PATH);

  if (!binary) {
    return {
      available: false,
      ready: normalized.length === 0,
      checkedDomains: normalized.map((domain) => ({
        domain,
        ready: false,
        activeCookies: 0,
        localStorageKeys: 0,
        matchedBy: "none",
      })),
      missingDomains: normalized,
      totalDomainsCached: 0,
      totalOriginsCached: 0,
      ...(normalized.length > 0 && { askCard: buildAuthAskCard(normalized, false) }),
      error: "sessfork binary not found on PATH",
    };
  }

  const proc = spawnSync(binary, ["--status", "--json"], {
    env,
    encoding: "utf8",
    timeout: options.timeoutMs ?? 15_000,
    shell: false,
  });

  if (proc.status !== 0) {
    const errText = (proc.stderr || proc.stdout || proc.error?.message || "sessfork --status failed").trim();
    return {
      available: true,
      ready: false,
      checkedDomains: normalized.map((domain) => ({
        domain,
        ready: false,
        activeCookies: 0,
        localStorageKeys: 0,
        matchedBy: "none",
      })),
      missingDomains: normalized,
      totalDomainsCached: 0,
      totalOriginsCached: 0,
      askCard: buildAuthAskCard(normalized.length > 0 ? normalized : ["unknown"], true),
      error: errText,
    };
  }

  let status: SessforkStatusJson;
  try {
    status = JSON.parse(proc.stdout) as SessforkStatusJson;
  } catch (error) {
    return {
      available: true,
      ready: false,
      checkedDomains: [],
      missingDomains: normalized,
      totalDomainsCached: 0,
      totalOriginsCached: 0,
      askCard: buildAuthAskCard(normalized.length > 0 ? normalized : ["unknown"], true),
      error: `Invalid sessfork JSON output: ${(error as Error).message}`,
    };
  }

  const domainsMap = status.domains ?? {};
  const originsMap = status.origins ?? {};
  const aggregatedDomains = new Map<string, number>();
  for (const [key, stats] of Object.entries(domainsMap)) {
    const norm = normalizeDomain(key);
    if (!norm) continue;
    const active = Math.max(0, Number(stats?.active ?? 0));
    aggregatedDomains.set(norm, (aggregatedDomains.get(norm) ?? 0) + (Number.isFinite(active) ? active : 0));
  }
  const normalizedCookieDomains = [...aggregatedDomains.entries()].map(([domain, active]) => ({
    domain,
    active,
  }));
  const normalizedOrigins = Object.entries(originsMap).map(([origin, count]) => ({
    host: originHost(origin),
    count: Math.max(0, Number(count ?? 0)),
  }));

  const checkedDomains: DomainCheckResult[] = normalized.map((target) => {
    const exactCookies = normalizedCookieDomains
      .filter((entry) => entry.domain === target && entry.active > 0)
      .reduce((sum, entry) => sum + entry.active, 0);
    const parentCookies = normalizedCookieDomains
      .filter((entry) => entry.active > 0 && target.endsWith(`.${entry.domain}`))
      .reduce((sum, entry) => sum + entry.active, 0);
    const lsCount = normalizedOrigins
      .filter((entry) => entry.host === target && entry.count > 0)
      .reduce((sum, entry) => sum + entry.count, 0);

    if (exactCookies > 0) {
      return {
        domain: target,
        ready: true,
        activeCookies: exactCookies,
        localStorageKeys: lsCount,
        matchedBy: "cookie_exact",
      };
    }
    if (parentCookies > 0) {
      return {
        domain: target,
        ready: true,
        activeCookies: parentCookies,
        localStorageKeys: lsCount,
        matchedBy: "cookie_parent",
      };
    }
    if (lsCount > 0) {
      return {
        domain: target,
        ready: true,
        activeCookies: 0,
        localStorageKeys: lsCount,
        matchedBy: "local_storage",
      };
    }
    return {
      domain: target,
      ready: false,
      activeCookies: 0,
      localStorageKeys: 0,
      matchedBy: "none",
    };
  });

  const missingDomains = checkedDomains.filter((d) => !d.ready).map((d) => d.domain);
  return {
    available: true,
    ready: missingDomains.length === 0,
    checkedDomains,
    missingDomains,
    totalDomainsCached: Object.keys(domainsMap).length,
    totalOriginsCached: Object.keys(originsMap).length,
    ...(missingDomains.length > 0 && { askCard: buildAuthAskCard(missingDomains, true) }),
  };
}
