import { describe, expect, it, vi } from "vitest";
import { ActionRouter } from "../src/lib/router.js";
import { registerCodeHandlers } from "../src/handlers/code.js";
import { CodeSandboxController, type SandboxHost } from "../src/lib/code-sandbox-controller.js";

describe("code handler wire scope", () => {
  it("allows a 60-second batch to wait 35 seconds for its next event", async () => {
    vi.useFakeTimers();
    try {
      let deliver!: (event: unknown) => void;
      const host: SandboxHost = { start: vi.fn(async (_id, _source, _input, onEvent) => { deliver = onEvent; }), reply: vi.fn(), close: vi.fn(async () => {}) };
      const controller = new CodeSandboxController(host);
      const router = new ActionRouter();
      registerCodeHandlers(router, controller);
      await controller.start({ runId: "r1", sessionId: "s1", tabId: 7, source: "() => 1", input: null, timeout: 60_000 });
      const pending = router.dispatch({ type: "tool_request", tool: "code.next", requestId: "1", sessionId: "s1", args: { runId: "r1", timeout: 60_000 } });
      await vi.advanceTimersByTimeAsync(35_000);
      deliver({ type: "done", result: 1 });
      const response = await pending;
      expect(response.error).toBeUndefined();
      expect(response.result).toEqual({ type: "done", result: 1 });
    } finally { vi.useRealTimers(); }
  });

  it("rejects startup from a legacy hub or bridge without batch identity and deadline", async () => {
    const host: SandboxHost = { start: vi.fn(async () => {}), reply: vi.fn(), close: vi.fn(async () => {}) };
    const router = new ActionRouter();
    registerCodeHandlers(router, new CodeSandboxController(host));
    const response = await router.dispatch({ type: "tool_request", tool: "code.start", requestId: "1", sessionId: "s1", tabId: 7, args: { runId: "r1", source: "() => 1", timeout: 1000 } });
    expect(response.error).toBeDefined();
    expect(host.start).not.toHaveBeenCalled();
  });
});
