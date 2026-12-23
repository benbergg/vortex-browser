import { afterEach, describe, expect, it, vi } from "vitest";
import { ChromeSandboxHost } from "../src/lib/code-sandbox-host.js";

function setup() {
  let listener!: (port: unknown) => void;
  let releaseRule!: () => void;
  const ruleReady = new Promise<void>((resolve) => { releaseRule = resolve; });
  const port = {
    name: "vortex-code-sandbox", sender: { url: "chrome-extension://test/sandbox/host.html", tab: { id: 12 } },
    postMessage: vi.fn(), disconnect: vi.fn(),
    onMessage: { addListener: vi.fn() }, onDisconnect: { addListener: vi.fn() },
  };
  const api = {
    runtime: { getURL: (path: string) => `chrome-extension://test/${path}`, onConnect: { addListener: (cb: typeof listener) => { listener = cb; } } },
    tabs: { query: vi.fn(async () => []), create: vi.fn(async () => { listener(port); return { id: 12 }; }), remove: vi.fn(async () => {}) },
    declarativeNetRequest: {
      getSessionRules: vi.fn(async () => []),
      updateSessionRules: vi.fn(async (change: { addRules?: unknown[] }) => { if (change.addRules) await ruleReady; }),
    },
  };
  vi.stubGlobal("chrome", api);
  return { api, port, releaseRule };
}
afterEach(() => vi.unstubAllGlobals());

describe("sandbox host network isolation", () => {
  it("never starts callback code before its tab-scoped blocking rule is installed", async () => {
    const { api, port, releaseRule } = setup();
    const host = new ChromeSandboxHost();
    const started = host.start("r1", "() => 1", null, vi.fn());
    await vi.waitFor(() => expect(api.declarativeNetRequest.updateSessionRules).toHaveBeenCalled());
    expect(port.postMessage).not.toHaveBeenCalled();
    expect(api.declarativeNetRequest.updateSessionRules).toHaveBeenCalledWith(expect.objectContaining({
      addRules: [expect.objectContaining({ action: { type: "block" }, condition: expect.objectContaining({ tabIds: [12] }) })],
    }));
    releaseRule();
    await started;
    expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "start" }));
    await host.close("r1");
    expect(api.tabs.remove).toHaveBeenCalledWith(12);
    expect(api.declarativeNetRequest.updateSessionRules).toHaveBeenCalledWith({ removeRuleIds: [1_020_000] });
  });

  it("does not remove another run's rule after its own installation fails", async () => {
    let listener!: (port: unknown) => void;
    let releaseRemove!: () => void;
    const removeA = new Promise<void>((resolve) => { releaseRemove = resolve; });
    const rules = new Map<number, unknown>();
    let nextTab = 0;
    let firstAdd = true;
    const makePort = (id: number) => ({
      name: "vortex-code-sandbox", sender: { url: "chrome-extension://test/sandbox/host.html", tab: { id } },
      postMessage: vi.fn(), disconnect: vi.fn(), onMessage: { addListener: vi.fn() }, onDisconnect: { addListener: vi.fn() },
    });
    const api = {
      runtime: { getURL: (path: string) => `chrome-extension://test/${path}`, onConnect: { addListener: (cb: typeof listener) => { listener = cb; } } },
      tabs: { query: vi.fn(async () => []), create: vi.fn(async () => { const id = ++nextTab; listener(makePort(id)); return { id }; }), remove: vi.fn(async (id: number) => { if (id === 1) await removeA; }) },
      declarativeNetRequest: {
        getSessionRules: vi.fn(async () => [...rules.keys()].map((id) => ({ id }))),
        updateSessionRules: vi.fn(async (change: { addRules?: Array<{ id: number }>; removeRuleIds?: number[] }) => {
          if (change.addRules) {
            if (firstAdd) { firstAdd = false; throw new Error("installation failed"); }
            for (const rule of change.addRules) rules.set(rule.id, rule);
          }
          for (const id of change.removeRuleIds ?? []) rules.delete(id);
        }),
      },
    };
    vi.stubGlobal("chrome", api);
    const host = new ChromeSandboxHost();
    const first = host.start("a", "() => 1", null, vi.fn()).catch((error: unknown) => error);
    await vi.waitFor(() => expect(api.tabs.remove).toHaveBeenCalledWith(1));
    await host.start("b", "() => 2", null, vi.fn());
    expect(rules.has(1_020_000)).toBe(true);
    releaseRemove();
    expect(await first).toBeInstanceOf(Error);
    expect(rules.has(1_020_000)).toBe(true);
    await host.close("b");
  });

  it("coalesces concurrent closes so a released rule ID cannot be removed twice", async () => {
    const { api, releaseRule } = setup();
    const host = new ChromeSandboxHost();
    const start = host.start("r1", "() => 1", null, vi.fn());
    await vi.waitFor(() => expect(api.declarativeNetRequest.updateSessionRules).toHaveBeenCalled());
    releaseRule();
    await start;
    await Promise.all([host.close("r1"), host.close("r1")]);
    expect(api.tabs.remove).toHaveBeenCalledTimes(1);
    expect(api.declarativeNetRequest.updateSessionRules.mock.calls.filter(([change]) => change.removeRuleIds?.includes(1_020_000))).toHaveLength(1);
  });

  it("does not run code if cancellation happens during rule installation", async () => {
    const { api, port, releaseRule } = setup();
    const host = new ChromeSandboxHost();
    const started = host.start("r1", "() => 1", null, vi.fn());
    await vi.waitFor(() => expect(api.declarativeNetRequest.updateSessionRules).toHaveBeenCalled());
    const closing = host.close("r1");
    releaseRule();
    await expect(started).rejects.toThrow();
    await closing;
    expect(port.postMessage).not.toHaveBeenCalled();
    expect(api.tabs.remove).toHaveBeenCalledWith(12);
    expect(api.declarativeNetRequest.updateSessionRules).toHaveBeenCalledWith({ removeRuleIds: [1_020_000] });
  });
});
