/**
 * Session-scoped domain policy model, validation and URL decisions.
 *
 * Single source of truth shared by hub (authoritative action-layer enforcement)
 * and extension (DNR fallback / frame + popup guards).
 */

export type DomainRule = { type: "exact"; hostname: string } | { type: "wildcard"; hostname: string };

export interface DomainPolicyInput {
  allowedDomains?: string[];
  blockedDomains?: string[];
}

export interface NormalizedDomainPolicy {
  allowedDomains: string[];
  blockedDomains: string[];
  allowedDomainRules: DomainRule[];
  blockedDomainRules: DomainRule[];
}

export type DomainPolicyBlockReason = "allowedDomains" | "blockedDomains";

export type DomainPolicyDecision =
  | { action: "continue" }
  | { action: "block"; reason: DomainPolicyBlockReason };

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const DOMAIN_POLICY_MAX_PATTERNS = 200;

type DomainPolicyKey = "allowedDomains" | "blockedDomains";

function canonicalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, "");
}

function validateHostname(
  hostname: string,
  original: string,
  kind: DomainPolicyKey,
): void {
  const label = kind === "allowedDomains" ? "allowed" : "blocked";
  if (!hostname || hostname.length > 253) {
    throw new TypeError(`Invalid ${label} domain pattern: "${original}"`);
  }
  const labels = hostname.split(".");
  if (labels.length < 2 || labels.some((item) => !DOMAIN_LABEL_RE.test(item))) {
    throw new TypeError(`Invalid ${label} domain pattern: "${original}"`);
  }
}

function normalizeDomainPattern(
  pattern: unknown,
  kind: DomainPolicyKey,
): DomainRule {
  const label = kind === "allowedDomains" ? "allowed" : "blocked";
  const capitalizedLabel = kind === "allowedDomains" ? "Allowed" : "Blocked";
  if (typeof pattern !== "string") {
    throw new TypeError(`${capitalizedLabel} domain patterns must be strings`);
  }
  const original = pattern;
  const normalized = canonicalizeHostname(pattern.trim());
  if (!normalized) {
    throw new TypeError(`Invalid ${label} domain pattern: "${original}"`);
  }
  if (
    normalized.includes("://") ||
    normalized.includes("/") ||
    normalized.includes(":") ||
    normalized.includes("?") ||
    normalized.includes("#") ||
    normalized.includes("@") ||
    /\s/.test(normalized)
  ) {
    throw new TypeError(
      `${capitalizedLabel} domain patterns must be domain-only values: "${original}"`,
    );
  }
  if (normalized.startsWith("*.")) {
    const hostname = normalized.slice(2);
    validateHostname(hostname, original, kind);
    return { type: "wildcard", hostname };
  }
  if (normalized.includes("*")) {
    throw new TypeError(`Wildcards are only supported as a leading "*.": "${original}"`);
  }
  validateHostname(normalized, original, kind);
  return { type: "exact", hostname: normalized };
}

function normalizeDomainPatterns(
  patterns: unknown,
  kind: DomainPolicyKey,
): DomainRule[] {
  if (patterns === undefined) return [];
  if (!Array.isArray(patterns)) {
    throw new TypeError(`${kind} must be an array of strings`);
  }
  if (patterns.length > DOMAIN_POLICY_MAX_PATTERNS) {
    throw new TypeError(
      `${kind} exceeds the maximum of ${DOMAIN_POLICY_MAX_PATTERNS} entries`,
    );
  }
  const rulesByKey = new Map<string, DomainRule>();
  for (const pattern of patterns) {
    const rule = normalizeDomainPattern(pattern, kind);
    rulesByKey.set(`${rule.type}:${rule.hostname}`, rule);
  }
  return Array.from(rulesByKey.values());
}

function patternHost(rule: DomainRule): string {
  return rule.type === "wildcard" ? `*.${rule.hostname}` : rule.hostname;
}

/**
 * Normalize a policy input.
 *
 * - `undefined` throws (prevents silently disabling an active policy).
 * - `null` explicitly clears the policy (returns null).
 * - omitted allowed/blocked lists are treated as empty.
 * - both lists empty normalize to null (no effective policy).
 */
export function normalizeDomainPolicy(
  policy: DomainPolicyInput | null | undefined,
): NormalizedDomainPolicy | null {
  if (policy === undefined) {
    throw new TypeError("Domain policy must be an object or null");
  }
  if (policy === null) return null;
  if (typeof policy !== "object" || Array.isArray(policy)) {
    throw new TypeError("Domain policy must be an object or null");
  }
  for (const key of Object.keys(policy)) {
    if (key !== "allowedDomains" && key !== "blockedDomains") {
      throw new TypeError(`Unknown domain policy field: ${key}`);
    }
  }
  const allowedDomainRules = normalizeDomainPatterns(policy.allowedDomains, "allowedDomains");
  const blockedDomainRules = normalizeDomainPatterns(policy.blockedDomains, "blockedDomains");
  if (allowedDomainRules.length === 0 && blockedDomainRules.length === 0) return null;
  return {
    allowedDomains: allowedDomainRules.map(patternHost),
    blockedDomains: blockedDomainRules.map(patternHost),
    allowedDomainRules,
    blockedDomainRules,
  };
}

function parseHttpUrl(url: string): URL | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

function hostnameFromHttpUrl(url: string): string | null {
  const parsed = parseHttpUrl(url);
  return parsed ? canonicalizeHostname(parsed.hostname) : null;
}

function matchesDomainRules(hostname: string, rules: DomainRule[]): boolean {
  return rules.some((rule) => {
    if (rule.type === "exact") return hostname === rule.hostname;
    return hostname.endsWith(`.${rule.hostname}`);
  });
}

/**
 * Evaluate an URL against a normalized policy. Non-http(s) URLs continue here;
 * action-layer callers enforce their own destination scheme rules.
 */
export function getDomainPolicyDecision(
  url: string,
  policy: NormalizedDomainPolicy | null,
): DomainPolicyDecision {
  if (!policy) return { action: "continue" };
  const hostname = hostnameFromHttpUrl(url);
  if (!hostname) return { action: "continue" };
  if (matchesDomainRules(hostname, policy.blockedDomainRules)) {
    return { action: "block", reason: "blockedDomains" };
  }
  if (
    policy.allowedDomainRules.length > 0 &&
    !matchesDomainRules(hostname, policy.allowedDomainRules)
  ) {
    return { action: "block", reason: "allowedDomains" };
  }
  return { action: "continue" };
}

export function isHttpUrl(url: string): boolean {
  return parseHttpUrl(url) !== null;
}

/** Exact `about:blank` (not other about: variants). */
export function isAboutBlankUrl(url: string): boolean {
  return /^about:blank(?:[?#].*)?$/i.test(url.trim());
}
