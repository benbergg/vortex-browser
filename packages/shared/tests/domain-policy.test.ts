import { describe, expect, it } from "vitest";
import {
  DOMAIN_POLICY_MAX_PATTERNS,
  getDomainPolicyDecision,
  isAboutBlankUrl,
  isHttpUrl,
  normalizeDomainPolicy,
} from "../src/domain-policy.js";

describe("normalizeDomainPolicy", () => {
  it("throws on undefined and clears on null", () => {
    expect(() => normalizeDomainPolicy(undefined)).toThrow(/object or null/);
    expect(normalizeDomainPolicy(null)).toBeNull();
  });

  it("normalizes exact and wildcard patterns, trims/canonicalizes/dedupes", () => {
    const policy = normalizeDomainPolicy({
      allowedDomains: ["Example.COM.", "example.com", "*.Sub.Example.com"],
      blockedDomains: ["Bad.Example.com", "bad.example.com."],
    });
    expect(policy).toEqual({
      allowedDomains: ["example.com", "*.sub.example.com"],
      blockedDomains: ["bad.example.com"],
      allowedDomainRules: [
        { type: "exact", hostname: "example.com" },
        { type: "wildcard", hostname: "sub.example.com" },
      ],
      blockedDomainRules: [{ type: "exact", hostname: "bad.example.com" }],
    });
  });

  it("treats omitted/empty lists as no effective policy", () => {
    expect(normalizeDomainPolicy({})).toBeNull();
    expect(normalizeDomainPolicy({ allowedDomains: [], blockedDomains: [] })).toBeNull();
  });

  it("accepts IPv4 labels but rejects invalid patterns", () => {
    expect(normalizeDomainPolicy({ allowedDomains: ["127.0.0.1"] })?.allowedDomains).toEqual([
      "127.0.0.1",
    ]);
    const invalid = [
      "",
      "localhost",
      "https://example.com",
      "example.com/path",
      "example.com:8080",
      "example.com?x=1",
      "example.com#x",
      "user@example.com",
      "*.*.example.com",
      "foo.*.example.com",
      "*",
      "exa mple.com",
      "-bad.example.com",
      "bad-.example.com",
      "a..b.com",
    ];
    for (const pattern of invalid) {
      expect(
        () => normalizeDomainPolicy({ allowedDomains: [pattern] }),
        `pattern ${pattern}`,
      ).toThrow();
    }
  });

  it("rejects unknown policy fields rather than silently clearing a policy", () => {
    expect(() => normalizeDomainPolicy({ allowDomains: ["example.com"] } as never)).toThrow(/allowDomains/);
    expect(() => normalizeDomainPolicy({ allowedDomains: ["example.com"], blockedDomain: [] } as never)).toThrow(/blockedDomain/);
  });

  it("rejects non-array, non-string and over-limit inputs", () => {
    expect(() => normalizeDomainPolicy({ allowedDomains: "example.com" as unknown as string[] })).toThrow(
      /array of strings/,
    );
    expect(() => normalizeDomainPolicy({ blockedDomains: [123 as unknown as string] })).toThrow(
      /must be strings/,
    );
    expect(() =>
      normalizeDomainPolicy({
        allowedDomains: Array.from({ length: DOMAIN_POLICY_MAX_PATTERNS + 1 }, (_, i) => `d${i}.example.com`),
      }),
    ).toThrow(/maximum/);
    expect(() => normalizeDomainPolicy([] as unknown as {})).toThrow(/object or null/);
  });
});

describe("getDomainPolicyDecision", () => {
  const policy = normalizeDomainPolicy({
    allowedDomains: ["example.com", "*.wild.com"],
    blockedDomains: ["bad.example.com", "*.deny.com"],
  })!;

  it("continues for null policy and non-http URLs", () => {
    expect(getDomainPolicyDecision("https://anything.test/", null)).toEqual({ action: "continue" });
    expect(getDomainPolicyDecision("chrome://settings", policy)).toEqual({ action: "continue" });
    expect(getDomainPolicyDecision("about:blank", policy)).toEqual({ action: "continue" });
    expect(getDomainPolicyDecision("not-a-url", policy)).toEqual({ action: "continue" });
  });

  it("allows exact host only (not subdomains) and wildcard subdomains only (not root)", () => {
    expect(getDomainPolicyDecision("https://example.com/x", policy)).toEqual({ action: "continue" });
    expect(getDomainPolicyDecision("https://sub.example.com/x", policy)).toEqual({
      action: "block",
      reason: "allowedDomains",
    });
    expect(getDomainPolicyDecision("https://a.wild.com/x", policy)).toEqual({ action: "continue" });
    expect(getDomainPolicyDecision("https://wild.com/x", policy)).toEqual({
      action: "block",
      reason: "allowedDomains",
    });
  });

  it("gives blocked precedence over allowed", () => {
    expect(getDomainPolicyDecision("https://bad.example.com/x", policy)).toEqual({
      action: "block",
      reason: "blockedDomains",
    });
    expect(getDomainPolicyDecision("https://a.deny.com/x", policy)).toEqual({
      action: "block",
      reason: "blockedDomains",
    });
  });

  it("blocks everything http(s) when allowed list is non-empty and host is outside", () => {
    expect(getDomainPolicyDecision("http://other.test/", policy)).toEqual({
      action: "block",
      reason: "allowedDomains",
    });
  });

  it("evaluates canonical browser hostnames, including alternate IPv4 notation", () => {
    const blocked = normalizeDomainPolicy({ blockedDomains: ["127.0.0.1"] })!;
    expect(getDomainPolicyDecision("http://127.1/", blocked)).toEqual({
      action: "block", reason: "blockedDomains",
    });
    expect(getDomainPolicyDecision("http://2130706433/", blocked)).toEqual({
      action: "block", reason: "blockedDomains",
    });
  });

  it("supports blocked-only policies", () => {
    const blockedOnly = normalizeDomainPolicy({ blockedDomains: ["*.tracker.com"] })!;
    expect(getDomainPolicyDecision("https://cdn.site.com/a.js", blockedOnly)).toEqual({ action: "continue" });
    expect(getDomainPolicyDecision("https://p.tracker.com/a.js", blockedOnly)).toEqual({
      action: "block",
      reason: "blockedDomains",
    });
  });

  it("recognizes exact about:blank and http(s) URLs", () => {
    expect(isAboutBlankUrl("about:blank")).toBe(true);
    expect(isAboutBlankUrl("about:srcdoc")).toBe(false);
    expect(isHttpUrl("https://example.com")).toBe(true);
    expect(isHttpUrl("file:///tmp/a")).toBe(false);
  });
});
