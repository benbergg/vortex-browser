/**
 * Description: Verifies an evicted same-session peer is told why before its socket closes.
 */
import { afterEach, describe, expect, it } from "vitest";
import { connectClient, connectFakeAgent, startTestHub, type FakeAgent, type TestClient } from "./helpers/harness.js";

describe("session replacement notice", () => {
  let closeHub: (() => Promise<void>) | undefined;
  let agent: FakeAgent | undefined;
  let first: TestClient | undefined;
  let second: TestClient | undefined;

  afterEach(async () => {
    await first?.close();
    await second?.close();
    await agent?.close();
    await closeHub?.();
    closeHub = undefined;
  });

  it("ignores late request frames delivered by a replaced socket", async () => {
    const started = await startTestHub(); closeHub = started.close;
    agent = await connectFakeAgent(started.port, { browserId: "browser-a" });
    first = await connectClient(started.port, { role: "mcp", sessionId: "late-session" });
    const oldSocket = started.hub.sessions.get("late-session")!.ws!;
    second = await connectClient(started.port, { role: "mcp", sessionId: "late-session" });
    oldSocket.emit("message", Buffer.from(JSON.stringify({ type: "request", action: "code.start", id: "late", tabId: 1, params: { runId: "late-run", timeout: 5000 } })));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(agent.messages.some((message) => (message as { action?: string }).action === "code.start")).toBe(false);
  });

  it("cancels the displaced connection's active batch before replacement", async () => {
    const started = await startTestHub(); closeHub = started.close;
    agent = await connectFakeAgent(started.port, { browserId: "browser-a" });
    first = await connectClient(started.port, { role: "mcp", sessionId: "batch-session" });
    const start = await first.request({ action: "code.start", params: { runId: "run-replaced", timeout: 5000 }, id: "start", tabId: 1 });
    expect(start.error).toBeUndefined();
    second = await connectClient(started.port, { role: "mcp", sessionId: "batch-session" });
    const cancel = await agent.waitFor((message): message is { type: string; runId: string } =>
      (message as { type?: string; runId?: string })?.type === "batch-cancel" && (message as { runId?: string }).runId === "run-replaced");
    expect(cancel.runId).toBe("run-replaced");
    const step = await second.request({ action: "dom.click", params: {}, id: "step", tabId: 1, batchId: "run-replaced" });
    expect(step.error).toBeDefined();
  });

  it("cancels active batches when a real MCP websocket closes", async () => {
    const started = await startTestHub(); closeHub = started.close;
    agent = await connectFakeAgent(started.port, { browserId: "browser-a" });
    first = await connectClient(started.port, { role: "mcp", sessionId: "batch-close" });
    const start = await first.request({ action: "code.start", params: { runId: "run-close", timeout: 5000 }, id: "start", tabId: 1 });
    expect(start.error).toBeUndefined();
    await first.close();
    const cancel = await agent.waitFor((message): message is { type: string; runId: string } =>
      (message as { type?: string; runId?: string })?.type === "batch-cancel" && (message as { runId?: string }).runId === "run-close");
    expect(cancel.runId).toBe("run-close");
  });

  it("notifies the displaced peer before closing its socket", async () => {
    const started = await startTestHub();
    closeHub = started.close;
    agent = await connectFakeAgent(started.port, { browserId: "browser-a" });
    first = await connectClient(started.port, { role: "cli", sessionId: "cli-lg" });

    second = await connectClient(started.port, { role: "cli", sessionId: "cli-lg" });

    const notice = await first.waitFor((message): message is { notice: string } =>
      typeof message === "object" && message !== null &&
      (message as { notice?: unknown }).notice === "session-replaced",
    );
    expect(notice.notice).toBe("session-replaced");
    await expect(first.closed).resolves.toMatchObject({ code: 1000 });
  });
});
