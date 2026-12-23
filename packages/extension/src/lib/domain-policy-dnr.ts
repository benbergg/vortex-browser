/**
 * DNR session-rule manager for session-scoped domain policies.
 *
 * Rules are limited to each policy's managed tabIds, use a dedicated rule-ID range,
 * serialize all writes, enforce single ownership, and validate Chrome rule/regex limits
 * before atomically replacing rules.
 */
import {
  normalizeDomainPolicy,
  VtxErrorCode,
  vtxError,
  type DomainRule,
  type NormalizedDomainPolicy,
  type VtxPolicyEntry,
} from "@vortex-browser/shared";

export const DOMAIN_POLICY_RULE_ID_START = 1_000_000;
export const DOMAIN_POLICY_RULE_ID_END = 1_010_000;
const POLICY_RULE_CAPACITY = DOMAIN_POLICY_RULE_ID_END - DOMAIN_POLICY_RULE_ID_START;
const DEFAULT_MAX_SESSION_RULES = 5_000;

export const DOMAIN_POLICY_RESOURCE_TYPES = [
  "main_frame",
  "sub_frame",
  "stylesheet",
  "script",
  "image",
  "font",
  "object",
  "xmlhttprequest",
  "ping",
  "csp_report",
  "media",
  "websocket",
  "webtransport",
  "webbundle",
  "other",
] as unknown as chrome.declarativeNetRequest.ResourceType[];

export type DomainPolicyDnrApi = Pick<
  typeof chrome.declarativeNetRequest,
  "getSessionRules" | "updateSessionRules" | "isRegexSupported"
> & {
  readonly MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES?: number;
  readonly MAX_NUMBER_OF_SESSION_RULES?: number;
  readonly MAX_NUMBER_OF_REGEX_RULES: number;
};

export interface DomainPolicyRuleSession {
  replace(policies: VtxPolicyEntry[]): Promise<void>;
  close(): Promise<void>;
}

function isPolicyRule(rule: chrome.declarativeNetRequest.Rule): boolean {
  return rule.id >= DOMAIN_POLICY_RULE_ID_START && rule.id < DOMAIN_POLICY_RULE_ID_END;
}

/** DNR regex matching exact host or leading-`*.` subdomain, mirroring shared decision semantics. */
export function domainRuleDnrRegex(rule: DomainRule): string {
  const hostname = rule.hostname.replace(/\./g, "\\.");
  const subdomain = rule.type === "wildcard" ? "[^/?#@:]*\\." : "";
  return `^https?://([^/?#@]*@)?${subdomain}${hostname}\\.*(:[0-9]+)?(/|$)`;
}

function policyFromEntry(entry: VtxPolicyEntry): NormalizedDomainPolicy | null {
  return normalizeDomainPolicy({
    allowedDomains: entry.allowedDomains,
    blockedDomains: entry.blockedDomains,
  });
}

export class DomainPolicyDnrManager {
  private tail: Promise<unknown> = Promise.resolve();
  private owner?: symbol;

  constructor(private readonly api: DomainPolicyDnrApi) {}

  openSession(): Promise<DomainPolicyRuleSession> {
    return this.enqueue(async () => {
      // Session rules survive service-worker restarts; clear abandoned policy rules first.
      await this.replaceRules([]);
      const owner = Symbol("domain-policy");
      this.owner = owner;
      return {
        replace: (policies: VtxPolicyEntry[]) =>
          this.enqueue(async () => {
            if (this.owner !== owner) throw vtxError(VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE, "Domain policy session is no longer active");
            const rules = await this.compile(policies.map((entry) => ({
              entry,
              policy: policyFromEntry(entry),
            })));
            await this.replaceRules(rules);
          }),
        close: () => this.enqueue(async () => {
          if (this.owner !== owner) return;
          await this.replaceRules([]);
          this.owner = undefined;
        }),
      };
    });
  }

  private async compile(
    entries: Array<{ entry: VtxPolicyEntry; policy: NormalizedDomainPolicy | null }>,
  ): Promise<chrome.declarativeNetRequest.Rule[]> {
    const pending: Array<{
      priority: number;
      action: "allow" | "block";
      regexFilter: string;
      tabIds: number[];
    }> = [];
    for (const { entry, policy } of entries) {
      if (!policy) continue;
      const tabIds = [...new Set(entry.tabIds)].filter((tabId) => Number.isInteger(tabId));
      if (tabIds.length === 0) continue;
      if (policy.allowedDomainRules.length > 0) {
        pending.push({ priority: 1, action: "block", regexFilter: "^https?://", tabIds });
        for (const rule of policy.allowedDomainRules) {
          pending.push({ priority: 2, action: "allow", regexFilter: domainRuleDnrRegex(rule), tabIds });
        }
      }
      for (const rule of policy.blockedDomainRules) {
        pending.push({ priority: 3, action: "block", regexFilter: domainRuleDnrRegex(rule), tabIds });
      }
    }
    if (pending.length > POLICY_RULE_CAPACITY) {
      throw vtxError(VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE, `Domain policy exceeds ${POLICY_RULE_CAPACITY} owned rule slots`);
    }
    if (pending.length > 0) {
      const regexes = new Map<string, chrome.declarativeNetRequest.RegexOptions>();
      for (const item of pending) {
        const options = {
          regex: item.regexFilter,
          isCaseSensitive: false,
          requireCapturing: false,
        };
        regexes.set(JSON.stringify(options), options);
      }
      for (const options of regexes.values()) {
        const result = await this.api.isRegexSupported(options);
        if (!result.isSupported) {
          throw vtxError(
            VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE,
            "Chrome does not support a domain policy regex: " + (result.reason ?? "unknown reason"),
          );
        }
      }
    }
    return pending.map((item, index) => ({
      id: DOMAIN_POLICY_RULE_ID_START + index,
      priority: item.priority,
      action: {
        type: item.action as unknown as chrome.declarativeNetRequest.RuleActionType,
      },
      condition: {
        regexFilter: item.regexFilter,
        isUrlFilterCaseSensitive: false,
        resourceTypes: [...DOMAIN_POLICY_RESOURCE_TYPES],
        tabIds: item.tabIds,
      },
    }));
  }

  private async replaceRules(rules: chrome.declarativeNetRequest.Rule[]): Promise<void> {
    const existing = await this.api.getSessionRules();
    const owned = existing.filter(isPolicyRule);
    const unrelated = existing.filter((rule) => !isPolicyRule(rule));
    if (rules.length > 0) {
      const maxRules = this.api.MAX_NUMBER_OF_SESSION_RULES ??
        this.api.MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES ??
        DEFAULT_MAX_SESSION_RULES;
      if (unrelated.length + rules.length > maxRules) {
        throw vtxError(VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE, "Domain policy exceeds Chrome's session rule limit");
      }
      const regexCount = [...unrelated, ...rules].filter(
        (rule) => rule.condition.regexFilter !== undefined,
      ).length;
      if (regexCount > this.api.MAX_NUMBER_OF_REGEX_RULES) {
        throw vtxError(VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE, "Domain policy exceeds Chrome's regex rule limit");
      }
    }
    if (owned.length === 0 && rules.length === 0) return;
    // One atomic call: rejection leaves the previous policy installed.
    await this.api.updateSessionRules({
      removeRuleIds: owned.map((rule) => rule.id),
      addRules: rules,
    });
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work, work);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
