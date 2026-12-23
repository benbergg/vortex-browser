import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setEnabledCaps } from "../src/tools/registry.js";
import { codeInputConformanceCases } from "../../shared/tests/conformance/code-cases.js";

vi.mock("../src/client.js", () => ({ sendRequest: vi.fn() }));
vi.mock("../src/lib/event-store.js", () => ({ eventStore: { drain: vi.fn(() => []), subscribe: vi.fn(), unsubscribe: vi.fn() } }));
import { sendRequest } from "../src/client.js";
import { handleCallTool } from "../src/server.js";

beforeEach(() => { vi.mocked(sendRequest).mockReset(); vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("r1" as `${string}-${string}-${string}-${string}-${string}`); setEnabledCaps(["code"]); });
afterEach(() => { vi.restoreAllMocks(); setEnabledCaps([]); });

const invoke = (timeout = 1000) => handleCallTool({ params: { name: "vortex_code", arguments: { source: "async () => 1", timeout } } });

describe("MCP sandbox input conformance", () => {
  it.each(codeInputConformanceCases)("$name", async ({ source, input, timeout, accepted }) => {
    vi.mocked(sendRequest)
      .mockResolvedValueOnce({ result: { runId: "r1", tabId: 7 } } as never)
      .mockResolvedValueOnce({ result: { type: "done", result: null } } as never);
    const result = await handleCallTool({ params: { name: "vortex_code", arguments: { source, input, timeout } } });
    expect(Boolean(result.isError)).toBe(!accepted);
    expect(vi.mocked(sendRequest).mock.calls.some(([action]) => action === "code.start")).toBe(accepted);
  });
});

describe("internal code batch", () => {
  it("is unavailable without the code capability", async () => {
    setEnabledCaps([]);
    const response = await invoke();
    expect(response.isError).toBe(true);
    expect(vi.mocked(sendRequest)).not.toHaveBeenCalled();
  });

  it("passes the remaining batch budget to a potentially long code.next wait", async () => {
    vi.mocked(sendRequest)
      .mockResolvedValueOnce({ result: { runId: "r1", tabId: 7 } } as never)
      .mockResolvedValueOnce({ result: { type: "done", result: 1 } } as never);
    const result = await invoke(60_000);
    expect(result.isError).not.toBe(true);
    const next = vi.mocked(sendRequest).mock.calls.find(([action]) => action === "code.next");
    expect((next?.[1] as { timeout: number }).timeout).toBeGreaterThan(30_000);
    expect((next?.[1] as { timeout: number }).timeout).toBeLessThanOrEqual(60_000);
  });

  it("rejects tab ID zero in both caller input and sandbox start response", async () => {
    const invalid = await handleCallTool({ params: { name: "vortex_code", arguments: { source: "() => 1", tabId: 0 } } });
    expect(invalid.isError).toBe(true);
    expect(vi.mocked(sendRequest)).not.toHaveBeenCalled();
    vi.mocked(sendRequest).mockResolvedValueOnce({ result: { runId: "r1", tabId: 0 } } as never);
    const result = await invoke();
    expect(result.isError).toBe(true);
    expect(vi.mocked(sendRequest).mock.calls.some(([action]) => action === "code.next")).toBe(false);
  });

  it("rejects an oversized source before creating a sandbox", async () => {
    const response = await handleCallTool({ params: { name: "vortex_code", arguments: { source: "x".repeat(65537) } } });
    expect(response.isError).toBe(true);
    expect(vi.mocked(sendRequest)).not.toHaveBeenCalled();
  });

  it("rejects a callback that attempts to select another tab", async () => {
    vi.mocked(sendRequest)
      .mockResolvedValueOnce({ result: { runId: "r1", tabId: 7 } } as never)
      .mockResolvedValueOnce({ result: { type: "call", callId: 1, action: "dom.click", params: { tabId: 8 } } } as never)
      .mockResolvedValueOnce({ result: {} } as never);
    const response = await invoke();
    expect(response.isError).toBe(true);
    expect(vi.mocked(sendRequest).mock.calls.some(([action]) => action === "dom.click")).toBe(false);
  });

  it("runs bridge actions through the original hub client and pins the target tab", async () => {
    vi.mocked(sendRequest)
      .mockResolvedValueOnce({ result: { runId: "r1", tabId: 7 } } as never)
      .mockResolvedValueOnce({ result: { type: "call", callId: 1, action: "page.info", params: {} } } as never)
      .mockResolvedValueOnce({ result: { title: "Example" } } as never)
      .mockResolvedValueOnce({ result: { type: "done", result: "Example" } } as never);
    const response = await invoke();
    expect(response.isError).not.toBe(true);
    expect(JSON.parse((response.content[0] as { text: string }).text)).toEqual({ result: "Example" });
    const calls = vi.mocked(sendRequest).mock.calls;
    expect(calls.map(([action]) => action)).toEqual(["code.start", "code.next", "page.info", "code.next"]);
    expect(calls[2][3]).toBe(7);
    expect(calls[3][1]).toMatchObject({ runId: "r1", reply: { callId: 1, result: { title: "Example" } } });
  });

  it.each(["domainPolicy.set", "code.start", "events.drain", "js.evaluate"])("denies bridge action %s", async (action) => {
    vi.mocked(sendRequest)
      .mockResolvedValueOnce({ result: { runId: "r1", tabId: 7 } } as never)
      .mockResolvedValueOnce({ result: { type: "call", callId: 1, action, params: {} } } as never)
      .mockResolvedValueOnce({ result: {} } as never);
    const response = await invoke();
    expect(response.isError).toBe(true);
    expect(vi.mocked(sendRequest).mock.calls.filter(([sent]) => sent === action)).toHaveLength(action === "code.start" ? 1 : 0);
    expect(vi.mocked(sendRequest).mock.calls.some(([sent]) => sent === "code.cancel")).toBe(true);
  });

  it("preserves the error code and hint when a callback leaves an action failure unhandled", async () => {
    vi.mocked(sendRequest)
      .mockResolvedValueOnce({ result: { runId: "r1", tabId: 7 } } as never)
      .mockResolvedValueOnce({ result: { type: "call", callId: 1, action: "page.info", params: {} } } as never)
      .mockResolvedValueOnce({ error: { code: "DOMAIN_POLICY_BLOCKED", message: "Denied", hint: "Use an allowed page" } } as never)
      .mockResolvedValueOnce({ result: { type: "error", code: "DOMAIN_POLICY_BLOCKED", message: "Denied", hint: "Use an allowed page" } } as never);
    const response = await invoke();
    expect(response.isError).toBe(true);
    const text = (response.content[0] as { text: string }).text;
    expect(text).toContain("DOMAIN_POLICY_BLOCKED");
    expect(text).toContain("Denied");
    expect(text).toContain("Use an allowed page");
  });

  it("cancels the known run even when start has not responded", async () => {
    const caller = new AbortController();
    let release!: (value: never) => void;
    vi.mocked(sendRequest).mockImplementation((action) => {
      if (action === "code.start") return new Promise((resolve) => { release = resolve; setTimeout(() => caller.abort(), 10); });
      return Promise.resolve({ result: {} } as never);
    });
    const result = await handleCallTool({ params: { name: "vortex_code", arguments: { source: "() => 1", timeout: 1000 } } }, caller.signal);
    expect(result.isError).toBe(true);
    const start = vi.mocked(sendRequest).mock.calls.find(([action]) => action === "code.start");
    const cancel = vi.mocked(sendRequest).mock.calls.find(([action]) => action === "code.cancel");
    expect((start?.[1] as { runId: string }).runId).toEqual(expect.any(String));
    expect(cancel?.[1]).toMatchObject({ runId: (start?.[1] as { runId: string }).runId });
    release({ result: {} } as never);
  });

  it("closes the batch when the MCP caller cancels while an action is in flight", async () => {
    const caller = new AbortController();
    let finish!: (value: never) => void;
    vi.mocked(sendRequest).mockImplementation((action) => {
      if (action === "code.start") return Promise.resolve({ result: { runId: "r1", tabId: 7 } } as never);
      if (action === "code.next") return Promise.resolve({ result: { type: "call", callId: 1, action: "page.info", params: {} } } as never);
      if (action === "page.info") return new Promise((resolve) => { finish = resolve; setTimeout(() => caller.abort(), 10); });
      return Promise.resolve({ result: {} } as never);
    });
    const started = Date.now();
    const result = await handleCallTool({ params: { name: "vortex_code", arguments: { source: "() => 1", timeout: 1000 } } }, caller.signal);
    expect(Date.now() - started).toBeLessThan(500);
    expect(result.isError).toBe(true);
    finish({ result: {} } as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(vi.mocked(sendRequest).mock.calls.map(([action]) => action)).toEqual(["code.start", "code.next", "page.info", "code.cancel"]);
  });

  it("times out a blocked first action and never dispatches a later one", async () => {
    let finish!: (value: never) => void;
    vi.mocked(sendRequest).mockImplementation((action) => {
      if (action === "code.start") return Promise.resolve({ result: { runId: "r1", tabId: 7 } } as never);
      if (action === "code.next") return Promise.resolve({ result: { type: "call", callId: 1, action: "page.info", params: {} } } as never);
      if (action === "page.info") return new Promise((resolve) => { finish = resolve; });
      return Promise.resolve({ result: {} } as never);
    });
    const response = await invoke(30);
    expect(response.isError).toBe(true);
    finish({ result: {} } as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(vi.mocked(sendRequest).mock.calls.map(([action]) => action)).toEqual(["code.start", "code.next", "page.info", "code.cancel"]);
  });
});
