import { describe, expect, it, vi } from "vitest";
import { CodeSandboxController, type SandboxHost } from "../src/lib/code-sandbox-controller.js";
import { ActionRouter } from "../src/lib/router.js";
import { codeInputConformanceCases } from "../../shared/tests/conformance/code-cases.js";

function setup() {
  let deliver!: (event: unknown) => void;
  const host: SandboxHost = {
    start: vi.fn(async (_runId, _source, _input, onEvent) => { deliver = onEvent; }),
    reply: vi.fn(),
    close: vi.fn(async () => {}),
  };
  const controller = new CodeSandboxController(host);
  return { controller, host, deliver: (event: unknown) => deliver(event) };
}

describe("sandbox input conformance", () => {
  it.each(codeInputConformanceCases)("$name", async ({ source, input, timeout, accepted }) => {
    const { controller, host, deliver } = setup();
    const start = controller.start({ runId: "r1", sessionId: "s1", tabId: 7, source, input, timeout });
    if (!accepted) {
      await expect(start).rejects.toThrow();
      expect(host.start).not.toHaveBeenCalled();
      return;
    }
    const { runId } = await start;
    const next = controller.next("s1", runId);
    deliver({ type: "done", result: null });
    await next;
  });
});

describe("sandbox callback lifecycle", () => {
  it("returns each call and accepts its response only from the owning session", async () => {
    const { controller, host, deliver } = setup();
    const { runId } = await controller.start({ runId: "r1", sessionId: "s1", tabId: 7, source: "() => 1", input: null, timeout: 1000 });
    const next = controller.next("s1", runId);
    deliver({ type: "call", callId: 1, action: "page.info", params: {} });
    expect(await next).toMatchObject({ type: "call", callId: 1, action: "page.info" });
    await expect(controller.next("s2", runId, { callId: 1, result: {} })).rejects.toThrow();
    const done = controller.next("s1", runId, { callId: 1, result: { title: "test" } });
    expect(host.reply).toHaveBeenCalledWith(runId, { callId: 1, result: { title: "test" } });
    deliver({ type: "done", result: 42 });
    expect(await done).toEqual({ type: "done", result: 42 });
    expect(host.close).toHaveBeenCalledWith(runId);
  });

  it("terminates a timed out run and refuses every later reply or callback", async () => {
    vi.useFakeTimers();
    try {
      const { controller, host, deliver } = setup();
      const { runId } = await controller.start({ runId: "r1", sessionId: "s1", tabId: 7, source: "() => 1", input: null, timeout: 50 });
      const next = controller.next("s1", runId);
      deliver({ type: "call", callId: 1, action: "page.info", params: {} });
      await next;
      await vi.advanceTimersByTimeAsync(51);
      expect(host.close).toHaveBeenCalledWith(runId);
      await expect(controller.next("s1", runId, { callId: 1, result: {} })).rejects.toThrow();
      deliver({ type: "call", callId: 2, action: "dom.click", params: {} });
      expect(host.reply).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("rejects concurrent calls even before the waiting next request resumes", async () => {
    const { controller, host, deliver } = setup();
    const { runId } = await controller.start({ runId: "r1", sessionId: "s1", tabId: 7, source: "() => 1", input: null, timeout: 1000 });
    const next = controller.next("s1", runId);
    deliver({ type: "call", callId: 1, action: "page.info", params: {} });
    deliver({ type: "call", callId: 2, action: "dom.click", params: {} });
    await expect(next).rejects.toThrow();
    expect(host.close).toHaveBeenCalledWith(runId);
    await expect(controller.next("s1", runId, { callId: 1, result: {} })).rejects.toThrow();
  });

  it("does not enter a handler canceled while its policy guard is pending", async () => {
    const { controller } = setup();
    await controller.start({ runId: "r1", sessionId: "s1", tabId: 7, source: "() => 1", input: null, timeout: 1000 });
    let release!: () => void;
    const policyGuard = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const handler = vi.fn(async () => ({ ok: true }));
    const router = new ActionRouter({ policyGuard, batchGuard: (request) => controller.assertActive(request.sessionId, request.batchId, request.tabId, request.batchDeadline) });
    router.register("dom.click", handler);
    const pending = router.dispatch({ type: "tool_request", tool: "dom.click", args: {}, requestId: "action", sessionId: "s1", tabId: 7, policyId: "p1", batchId: "r1", batchDeadline: Date.now() + 1000 });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await controller.cancel("s1", "r1");
    release();
    const result = await pending;
    expect(result.error).toBeDefined();
    expect(handler).not.toHaveBeenCalled();
  });

  it("rejects a delayed start when cancellation arrived first", async () => {
    const { controller, host } = setup();
    await controller.cancel("s1", "r1");
    await expect(controller.start({ runId: "r1", sessionId: "s1", tabId: 7, source: "() => 1", input: null, timeout: 1000 })).rejects.toThrow();
    expect(host.start).not.toHaveBeenCalled();
  });

  it("cleans up a host that finishes starting after cancellation", async () => {
    let release!: () => void;
    const host: SandboxHost = { start: vi.fn(() => new Promise<void>((resolve) => { release = resolve; })), reply: vi.fn(), close: vi.fn(async () => {}) };
    vi.useFakeTimers();
    try {
      const controller = new CodeSandboxController(host);
      const start = controller.start({ runId: "r1", sessionId: "s1", tabId: 7, source: "() => 1", input: null, timeout: 50 });
      await vi.advanceTimersByTimeAsync(51);
      release();
      await expect(start).rejects.toThrow();
      expect(host.close).toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});
