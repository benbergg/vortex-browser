import { describe, expect, it, vi } from "vitest";
import {
  DOMAIN_POLICY_RULE_ID_END,
  DOMAIN_POLICY_RULE_ID_START,
  DomainPolicyDnrManager,
  domainRuleDnrRegex,
  type DomainPolicyDnrApi,
} from "../src/lib/domain-policy-dnr.js";
import type { VtxPolicyEntry } from "@vortex-browser/shared";

function createFakeApi(initialRules: chrome.declarativeNetRequest.Rule[] = [], opts: {
  maxRules?: number;
  maxRegex?: number;
  unsupportedRegex?: string;
  failNextUpdate?: boolean;
} = {}) {
  let rules = initialRules.map((rule) => ({ ...rule }));
  const getSessionRules = vi.fn(async () => rules.map((rule) => ({ ...rule })));
  const updateSessionRules = vi.fn(async (
    options: chrome.declarativeNetRequest.UpdateSessionRulesOptions,
  ) => {
    if (opts.failNextUpdate) {
      opts.failNextUpdate = false;
      throw new Error("update failed");
    }
    const remove = new Set(options.removeRuleIds ?? []);
    rules = rules.filter((rule) => !remove.has(rule.id));
    rules.push(...(options.addRules ?? []));
  });
  const isRegexSupported = vi.fn(async (options: chrome.declarativeNetRequest.RegexOptions) => {
    if (opts.unsupportedRegex && options.regex.includes(opts.unsupportedRegex)) {
      return { isSupported: false, reason: "syntaxError" };
    }
    return { isSupported: true };
  });
  const api = {
    getSessionRules,
    updateSessionRules,
    isRegexSupported,
    MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES: opts.maxRules ?? 5000,
    MAX_NUMBER_OF_REGEX_RULES: opts.maxRegex ?? 1000,
  } as unknown as DomainPolicyDnrApi;
  return {
    api,
    get rules() {
      return rules;
    },
    getSessionRules,
    updateSessionRules,
    isRegexSupported,
  };
}

function ownedRule(id: number): chrome.declarativeNetRequest.Rule {
  return {
    id,
    priority: 1,
    action: { type: "block" as unknown as chrome.declarativeNetRequest.RuleActionType },
    condition: { urlFilter: "||example.com", tabIds: [1] },
  };
}

const entry = (overrides: Partial<VtxPolicyEntry> = {}): VtxPolicyEntry => ({
  sessionId: "s1",
  policyId: "pol-1",
  allowedDomains: [],
  blockedDomains: [],
  tabIds: [2],
  ...overrides,
});

describe("domainRuleDnrRegex", () => {
  it("matches exact hostname only and wildcard subdomains only", () => {
    const exact = new RegExp(domainRuleDnrRegex({ type: "exact", hostname: "example.com" }), "i");
    expect(exact.test("https://example.com/x")).toBe(true);
    expect(exact.test("http://example.com:8080/")).toBe(true);
    expect(exact.test("https://sub.example.com/x")).toBe(false);
    expect(exact.test("https://example.com.evil.test/x")).toBe(false);

    const wildcard = new RegExp(domainRuleDnrRegex({ type: "wildcard", hostname: "wild.test" }), "i");
    expect(wildcard.test("https://a.wild.test/x")).toBe(true);
    expect(wildcard.test("https://a.b.wild.test/x")).toBe(true);
    expect(wildcard.test("https://wild.test/x")).toBe(false);
  });
});

describe("DomainPolicyDnrManager", () => {
  it("clears leftover owned rules on openSession while preserving unrelated rules", async () => {
    const unrelated: chrome.declarativeNetRequest.Rule = {
      id: 10,
      priority: 1,
      action: { type: "block" as unknown as chrome.declarativeNetRequest.RuleActionType },
      condition: { urlFilter: "||unrelated.test" },
    };
    const fake = createFakeApi([unrelated, ownedRule(DOMAIN_POLICY_RULE_ID_START)]);
    const manager = new DomainPolicyDnrManager(fake.api);
    const session = await manager.openSession();
    expect(fake.updateSessionRules).toHaveBeenCalledWith({
      removeRuleIds: [DOMAIN_POLICY_RULE_ID_START],
      addRules: [],
    });
    expect(fake.rules.map((rule) => rule.id)).toEqual([10]);
    await session.close();
  });

  it("compiles allowed/blocked rules with tabIds and priority ordering", async () => {
    const fake = createFakeApi();
    const manager = new DomainPolicyDnrManager(fake.api);
    const session = await manager.openSession();
    await session.replace([
      entry({
        allowedDomains: ["allowed.test", "*.wild.test"],
        blockedDomains: ["bad.allowed.test"],
        tabIds: [2, 3],
      }),
    ]);
    const rules = fake.rules;
    expect(rules.length).toBe(4);
    expect(rules.every((rule) => rule.condition.tabIds?.join(",") === "2,3")).toBe(true);
    expect(rules.every((rule) => rule.condition.resourceTypes?.includes(
      "main_frame" as unknown as chrome.declarativeNetRequest.ResourceType,
    ))).toBe(true);
    expect(rules.map((rule) => `${rule.priority}:${rule.action.type}`)).toEqual([
      "1:block",
      "2:allow",
      "2:allow",
      "3:block",
    ]);
    expect(new Set(rules.map((rule) => rule.id)).size).toBe(rules.length);
    expect(rules.every((rule) => rule.id >= DOMAIN_POLICY_RULE_ID_START && rule.id < DOMAIN_POLICY_RULE_ID_END)).toBe(true);
    await session.close();
    expect(fake.rules).toEqual([]);
  });

  it("emits separate rules per policy tabIds and skips empty tabIds", async () => {
    const fake = createFakeApi();
    const manager = new DomainPolicyDnrManager(fake.api);
    const session = await manager.openSession();
    await session.replace([
      entry({ sessionId: "s1", policyId: "p1", blockedDomains: ["a.test"], tabIds: [2] }),
      entry({ sessionId: "s2", policyId: "p2", blockedDomains: ["b.test"], tabIds: [3] }),
      entry({ sessionId: "s3", policyId: "p3", blockedDomains: ["c.test"], tabIds: [] }),
    ]);
    const rules = fake.rules;
    expect(rules.length).toBe(2);
    expect(rules.some((rule) => rule.condition.tabIds?.includes(2) && rule.condition.tabIds?.length === 1)).toBe(true);
    expect(rules.some((rule) => rule.condition.tabIds?.includes(3) && rule.condition.tabIds?.length === 1)).toBe(true);
    expect(rules.some((rule) => rule.condition.regexFilter?.includes("c\\.test"))).toBe(false);
    await session.close();
  });

  it("rejects unsupported regex / rule limits and keeps previous rules intact", async () => {
    const fake = createFakeApi([], { maxRules: 2 });
    const manager = new DomainPolicyDnrManager(fake.api);
    const session = await manager.openSession();
    await session.replace([entry({ blockedDomains: ["a.test", "b.test"] })]);
    expect(fake.rules.length).toBe(2);

    await expect(session.replace([
      entry({ allowedDomains: ["ok.test"], blockedDomains: ["a.test", "b.test"] }),
    ])).rejects.toThrow(/session rule limit/);
    expect(fake.rules.length).toBe(2);

    const unsupported = createFakeApi([], { unsupportedRegex: "deny\\.test" });
    const manager2 = new DomainPolicyDnrManager(unsupported.api);
    const session2 = await manager2.openSession();
    await expect(session2.replace([entry({ blockedDomains: ["deny.test"] })])).rejects.toThrow(
      /does not support a domain policy regex/,
    );
    expect(unsupported.updateSessionRules).not.toHaveBeenCalled();
  });

  it("leaves previous rules installed when updateSessionRules fails", async () => {
    const fake = createFakeApi();
    const manager = new DomainPolicyDnrManager(fake.api);
    const session = await manager.openSession();
    await session.replace([entry({ blockedDomains: ["a.test"] })]);
    const before = fake.rules;
    fake.updateSessionRules.mockRejectedValueOnce(new Error("atomic reject"));
    await expect(session.replace([entry({ blockedDomains: ["b.test"] })])).rejects.toThrow("atomic reject");
    expect(fake.rules).toEqual(before);
  });

  it("serializes operations and enforces single ownership", async () => {
    const fake = createFakeApi();
    const manager = new DomainPolicyDnrManager(fake.api);
    const first = await manager.openSession();
    const second = await manager.openSession();
    await expect(first.replace([entry({ blockedDomains: ["a.test"] })])).rejects.toThrow(
      /no longer active/,
    );
    const order: string[] = [];
    fake.isRegexSupported.mockImplementation(async (options) => {
      order.push(options.regex);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { isSupported: true };
    });
    await Promise.all([
      second.replace([entry({ blockedDomains: ["a.test"] })]),
      second.replace([entry({ blockedDomains: ["b.test"] })]),
    ]);
    expect(fake.rules).toHaveLength(1);
    expect(fake.rules[0].condition.regexFilter).toContain("b\\.test");
  });
});
