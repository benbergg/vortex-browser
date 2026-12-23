import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/client.js", () => ({ sendRequest: vi.fn() }));

import { sendRequest } from "../src/client.js";
import { handleCallTool } from "../src/server.js";
import {
  getInternalToolDef,
  getToolDef,
  getToolDefs,
  setEnabledCaps,
} from "../src/tools/registry.js";

beforeEach(() => {
  vi.mocked(sendRequest).mockReset();
  vi.mocked(sendRequest).mockResolvedValue({ result: { policyId: null, allowedDomains: [], blockedDomains: [] } } as never);
});

afterEach(() => setEnabledCaps([]));

describe("vortex_domain_policy cap:policy tool", () => {
  it("is hidden by default and preserves the 24-tool public surface", () => {
    setEnabledCaps([]);
    const names = getToolDefs().map((def) => def.name);
    expect(names).not.toContain("vortex_domain_policy");
    expect(names).toHaveLength(24);
    expect(getToolDef("vortex_domain_policy")).toBeUndefined();
    const internal = getInternalToolDef("vortex_domain_policy");
    expect(internal?.cap).toBe("policy");
    expect(internal?.action).toBe("__mcp_domain_policy__");
  });

  it("is promoted only when --caps=policy is enabled", () => {
    setEnabledCaps(["policy"]);
    const names = getToolDefs().map((def) => def.name);
    expect(names).toContain("vortex_domain_policy");
    expect(names).toHaveLength(25);

    setEnabledCaps(["testing"]);
    expect(getToolDefs().map((def) => def.name)).not.toContain("vortex_domain_policy");
  });

  it("routes op=get to domainPolicy.get", async () => {
    setEnabledCaps(["policy"]);
    const result = await handleCallTool({
      params: { name: "vortex_domain_policy", arguments: { op: "get" } },
    });
    expect(result.isError).not.toBe(true);
    expect(sendRequest).toHaveBeenCalledWith("domainPolicy.get", {}, expect.anything(), undefined, 5000);
    expect((result.content[0] as { text: string }).text).toContain('"policyId": null');
  });

  it("routes op=set with object/null policy and lets hub reject omitted policy", async () => {
    setEnabledCaps(["policy"]);
    await handleCallTool({
      params: {
        name: "vortex_domain_policy",
        arguments: { op: "set", policy: { allowedDomains: ["a.test"], blockedDomains: [] } },
      },
    });
    expect(sendRequest).toHaveBeenLastCalledWith(
      "domainPolicy.set",
      { policy: { allowedDomains: ["a.test"], blockedDomains: [] } },
      expect.anything(),
      undefined,
      5000,
    );

    await handleCallTool({
      params: { name: "vortex_domain_policy", arguments: { op: "set", policy: null } },
    });
    expect(sendRequest).toHaveBeenLastCalledWith(
      "domainPolicy.set",
      { policy: null },
      expect.anything(),
      undefined,
      5000,
    );

    await handleCallTool({
      params: { name: "vortex_domain_policy", arguments: { op: "set" } },
    });
    expect(sendRequest).toHaveBeenLastCalledWith("domainPolicy.set", {}, expect.anything(), undefined, 5000);
  });

  it("renders hub error payloads and rejects unknown op", async () => {
    setEnabledCaps(["policy"]);
    vi.mocked(sendRequest).mockResolvedValueOnce({
      error: {
        code: "INVALID_PARAMS",
        message: "Invalid domain policy: bad pattern",
        hint: "Check the policy argument.",
      },
    } as never);
    const result = await handleCallTool({
      params: {
        name: "vortex_domain_policy",
        arguments: { op: "set", policy: { allowedDomains: ["bad"] } },
      },
    });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("INVALID_PARAMS");

    const badOp = await handleCallTool({
      params: { name: "vortex_domain_policy", arguments: { op: "remove" } },
    });
    expect(badOp.isError).toBe(true);
    expect((badOp.content[0] as { text: string }).text).toContain("op must be 'get' or 'set'");
  });
});
