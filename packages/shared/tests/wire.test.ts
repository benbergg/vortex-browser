import { describe, expect, it } from "vitest";
import { classifyFromAgent, classifyFromClient, isLegacyRequest, negotiateWireCompatibility, welcomeWireCompatibility } from "../src/wire.js";

describe("classifyFromClient", () => {
  it("classifies an MCP hello", () => {
    const frame = { type: "hello", wireVersion: 2, role: "mcp" };
    expect(classifyFromClient(frame)).toBe(frame);
  });

  it("classifies a CLI hello", () => {
    const frame = { type: "hello", wireVersion: 2, role: "cli" };
    expect(classifyFromClient(frame)).toBe(frame);
  });

  it("classifies a heartbeat", () => {
    const frame = { type: "heartbeat", timestamp: 123 };
    expect(classifyFromClient(frame)).toBe(frame);
  });

  it("classifies a typed request", () => {
    const frame = { type: "request", action: "page.navigate", id: "mcp-1-123" };
    expect(classifyFromClient(frame)).toBe(frame);
  });

  it("classifies a legacy request without type", () => {
    const frame = { action: "page.navigate", id: "mcp-1-123" };
    expect(classifyFromClient(frame)).toBe(frame);
  });

  it("rejects an agent result from the client direction", () => {
    expect(classifyFromClient({ type: "agent-result", id: "agent-1" })).toBeNull();
  });

  it("rejects client-invalid legacy request shapes", () => {
    expect(classifyFromClient({ action: 123, id: "x" })).toBeNull();
    expect(classifyFromClient({ action: "x" })).toBeNull();
  });

  it.each([null, [], "request", {}])("rejects non-frame input %#", (raw) => {
    expect(classifyFromClient(raw)).toBeNull();
  });

  it("rejects unknown and outbound frame types", () => {
    expect(classifyFromClient({ type: "unknown" })).toBeNull();
    expect(classifyFromClient({ type: "welcome", wireVersion: 2, hubVersion: "1" })).toBeNull();
    expect(classifyFromClient({ type: "notice", notice: "browser-lost" })).toBeNull();
  });
});

describe("classifyFromAgent", () => {
  it("classifies a browser-agent hello", () => {
    const frame = { type: "hello", wireVersion: 2, role: "browser-agent", browserId: "browser-1" };
    expect(classifyFromAgent(frame)).toBe(frame);
  });

  it("classifies a heartbeat", () => {
    const frame = { type: "heartbeat", timestamp: 123, nmConnected: true };
    expect(classifyFromAgent(frame)).toBe(frame);
  });

  it("classifies a typed response", () => {
    const frame = { type: "response", action: "page.navigate", id: "hub-1", result: {} };
    expect(classifyFromAgent(frame)).toBe(frame);
  });

  it("classifies a typed event", () => {
    const frame = { type: "event", event: "page.navigated", data: {}, timestamp: 123 };
    expect(classifyFromAgent(frame)).toBe(frame);
  });

  it("classifies an agent result", () => {
    const frame = { type: "agent-result", id: "agent-1", result: true };
    expect(classifyFromAgent(frame)).toBe(frame);
  });

  it("classifies a policy-ack and rejects malformed policy frames", () => {
    const ack = { type: "policy-ack", epoch: "e1", revision: 2 };
    expect(classifyFromAgent(ack)).toBe(ack);
    expect(classifyFromAgent({ type: "policy-ack", epoch: "e1" })).toBeNull();
    expect(classifyFromAgent({ type: "policy-sync", epoch: "e1", revision: 1, policies: [] })).toBeNull();
  });

  it("rejects an MCP hello from the agent direction", () => {
    expect(classifyFromAgent({ type: "hello", wireVersion: 2, role: "mcp" })).toBeNull();
  });

  it("rejects a request from the agent direction", () => {
    expect(classifyFromAgent({ type: "request", action: "page.navigate", id: "mcp-1" })).toBeNull();
  });

  it.each([null, [], "event", {}, { type: "unknown" }])("rejects non-agent input %#", (raw) => {
    expect(classifyFromAgent(raw)).toBeNull();
  });
});

describe("isLegacyRequest", () => {
  it("accepts string action and id without type", () => {
    expect(isLegacyRequest({ action: "page.navigate", id: "mcp-1-123" })).toBe(true);
  });

  it("rejects typed and incomplete requests", () => {
    expect(isLegacyRequest({ type: "request", action: "page.navigate", id: "mcp-1-123" })).toBe(false);
    expect(isLegacyRequest({ action: 123, id: "x" })).toBe(false);
    expect(isLegacyRequest({ action: "x" })).toBe(false);
  });
});

describe("negotiateWireCompatibility", () => {
  const range = { min: 2, max: 3 };

  it.each([
    [2, "compatible"],
    [3, "compatible"],
    [1, "incompatible-below"],
    [4, "incompatible-above"],
  ] as const)("reports %s as %s for range 2-3", (reported, expected) => {
    expect(negotiateWireCompatibility(range, reported)).toBe(expected);
  });

  it("treats missing and null as unknown-missing", () => {
    expect(negotiateWireCompatibility(range, undefined)).toBe("unknown-missing");
    expect(negotiateWireCompatibility(range, null)).toBe("unknown-missing");
  });

  it.each(["2", 0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, {}, []])(
    "treats %p as unknown-unreadable",
    (reported) => {
      expect(negotiateWireCompatibility(range, reported)).toBe("unknown-unreadable");
    },
  );

  it("accepts both boundaries of a single-version range", () => {
    expect(negotiateWireCompatibility({ min: 2, max: 2 }, 2)).toBe("compatible");
  });
});

describe("welcomeWireCompatibility", () => {
  it("uses min/max range when present", () => {
    expect(welcomeWireCompatibility({ wireVersion: 2, minWireVersion: 2, maxWireVersion: 3 }, 3)).toEqual({
      verdict: "compatible", min: 2, max: 3,
    });
    expect(welcomeWireCompatibility({ wireVersion: 3, minWireVersion: 3, maxWireVersion: 3 }, 2).verdict).toBe("incompatible-below");
    expect(welcomeWireCompatibility({ wireVersion: 1, minWireVersion: 1, maxWireVersion: 1 }, 2).verdict).toBe("incompatible-above");
  });

  it("falls back to single-point wireVersion for a legacy hub welcome", () => {
    expect(welcomeWireCompatibility({ wireVersion: 2 }, 2)).toEqual({ verdict: "compatible", min: 2, max: 2 });
    expect(welcomeWireCompatibility({ wireVersion: 3 }, 2).verdict).toBe("incompatible-below");
  });

  it("reports missing or unreadable welcome versions without claiming compatibility", () => {
    expect(welcomeWireCompatibility({}, 2).verdict).toBe("unknown-missing");
    expect(welcomeWireCompatibility({ minWireVersion: "2", maxWireVersion: 2 }, 2).verdict).toBe("unknown-unreadable");
    expect(welcomeWireCompatibility({ minWireVersion: 3, maxWireVersion: 2 }, 2).verdict).toBe("unknown-unreadable");
  });
});
