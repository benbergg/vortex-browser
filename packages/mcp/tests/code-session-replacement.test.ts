import { afterEach, describe, expect, it, vi } from "vitest";
import { connectClient, connectFakeAgent, defaultResponse, startTestHub } from "../../hub/tests/helpers/harness.js";

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

describe("batch cleanup on MCP connection replacement", () => {
  it("does not reconnect the evicted client and displace the new connection", async () => {
    const hub = await startTestHub();
    const tabs = [{ id: 7, url: "https://example.test/", title: "Example", active: true }];
    const agent = await connectFakeAgent(hub.port, {
      browserId: "browser-a", tabs,
      handle: (req) => {
        if (req.action === "code.start") return { action: req.action, id: req.id, result: { runId: req.params?.runId, tabId: 7 } };
        if (req.action === "code.next") return new Promise(() => {});
        return defaultResponse(req, tabs);
      },
    });
    let replacement: Awaited<ReturnType<typeof connectClient>> | undefined;
    try {
      vi.stubEnv("VORTEX_PORT", String(hub.port));
      vi.stubEnv("VORTEX_SESSION_ID", "replace-batch");
      vi.resetModules();
      const { setEnabledCaps } = await import("../src/tools/registry.js");
      const { handleCallTool } = await import("../src/server.js");
      setEnabledCaps(["code"]);
      const batch = handleCallTool({ params: { name: "vortex_code", arguments: { source: "() => 1", timeout: 5000, tabId: 7 } } });
      await agent.waitFor((message): message is { action: string } => (message as { action?: string })?.action === "code.next");
      replacement = await connectClient(hub.port, { sessionId: "replace-batch", role: "mcp" });
      expect((await batch).isError).toBe(true);
      const closed = await Promise.race([replacement.closed.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 800))]);
      expect(closed).toBe(false);
      expect(hub.hub.sessions.get("replace-batch")?.ws?.readyState).toBe(1);
    } finally {
      await replacement?.close();
      await agent.close();
      await hub.close();
    }
  });
});
