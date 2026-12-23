import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VtxErrorCode, type VtxPolicyEntry } from "@vortex-browser/shared";
import { DomainPolicyController } from "../src/lib/domain-policy-sync.js";
import { ActionRouter } from "../src/lib/router.js";
import { setSnapshot, deleteSnapshot } from "../src/lib/snapshot-store.js";
import type { DomainPolicyDnrApi } from "../src/lib/domain-policy-dnr.js";

interface ChromeMockState {
  rules: chrome.declarativeNetRequest.Rule[];
  storage: Map<string, unknown>;
  updated: Array<chrome.declarativeNetRequest.UpdateSessionRulesOptions>;
  removedTabs: number[];
  onCreated: Array<(tab: chrome.tabs.Tab) => void>;
  onUpdated: Array<(tabId: number, changeInfo: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void>;
  onBeforeNavigate: Array<(details: { tabId: number; frameId: number; url: string }) => void>;
  getFrame: ReturnType<typeof vi.fn>;
  getAllFrames: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
}

function installChromeMock(opts: {
  initialRules?: chrome.declarativeNetRequest.Rule[];
  unsupportedRegex?: string;
} = {}): ChromeMockState {
  const state: ChromeMockState = {
    rules: [...(opts.initialRules ?? [])],
    storage: new Map(),
    updated: [],
    removedTabs: [],
    onCreated: [],
    onUpdated: [],
    onBeforeNavigate: [],
    getFrame: vi.fn(async () => ({ url: "https://allowed.test/frame" })),
    getAllFrames: vi.fn(async () => [{ frameId: 0, parentFrameId: -1, url: "https://allowed.test/" }]),
    remove: vi.fn(async (tabId: number) => {
      state.removedTabs.push(tabId);
    }),
  };
  const dnr: DomainPolicyDnrApi = {
    getSessionRules: vi.fn(async () => state.rules.map((rule) => ({ ...rule }))),
    updateSessionRules: vi.fn(async (options) => {
      state.updated.push(options);
      const remove = new Set(options.removeRuleIds ?? []);
      state.rules = state.rules.filter((rule) => !remove.has(rule.id));
      state.rules.push(...(options.addRules ?? []));
    }),
    isRegexSupported: vi.fn(async (options) => {
      if (opts.unsupportedRegex && options.regex.includes(opts.unsupportedRegex)) {
        return { isSupported: false, reason: "syntaxError" };
      }
      return { isSupported: true };
    }),
    MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES: 5000,
    MAX_NUMBER_OF_REGEX_RULES: 1000,
  } as unknown as DomainPolicyDnrApi;
  const chromeMock = {
    declarativeNetRequest: dnr,
    storage: {
      session: {
        get: vi.fn(async (key: string) => ({ [key]: state.storage.get(key) })),
        set: vi.fn(async (values: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(values)) state.storage.set(key, value);
        }),
        remove: vi.fn(async (key: string) => {
          state.storage.delete(key);
        }),
      },
    },
    tabs: {
      onCreated: { addListener: (fn: ChromeMockState["onCreated"][number]) => state.onCreated.push(fn) },
      onUpdated: { addListener: (fn: ChromeMockState["onUpdated"][number]) => state.onUpdated.push(fn) },
      remove: state.remove,
    },
    webNavigation: {
      getFrame: state.getFrame,
      getAllFrames: state.getAllFrames,
      onBeforeNavigate: {
        addListener: (fn: ChromeMockState["onBeforeNavigate"][number]) => state.onBeforeNavigate.push(fn),
      },
    },
  };
  vi.stubGlobal("chrome", chromeMock);
  return state;
}

function policyEntry(overrides: Partial<VtxPolicyEntry> = {}): VtxPolicyEntry {
  return {
    sessionId: "s1",
    policyId: "p1",
    allowedDomains: ["allowed.test"],
    blockedDomains: [],
    tabIds: [2],
    ...overrides,
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("DomainPolicyController sync + DNR", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("clears orphan owned rules on init while preserving unrelated rules", async () => {
    const unrelated: chrome.declarativeNetRequest.Rule = {
      id: 42,
      priority: 1,
      action: { type: "block" as unknown as chrome.declarativeNetRequest.RuleActionType },
      condition: { urlFilter: "||other.test" },
    };
    const owned: chrome.declarativeNetRequest.Rule = {
      id: 1_000_000,
      priority: 1,
      action: { type: "block" as unknown as chrome.declarativeNetRequest.RuleActionType },
      condition: { regexFilter: "^https?://", tabIds: [1] },
    };
    const state = installChromeMock({ initialRules: [unrelated, owned] });
    const controller = new DomainPolicyController({ sendAck: vi.fn() });
    await controller.ready();
    expect(state.rules.map((rule) => rule.id)).toEqual([42]);
    expect(controller.getState()).toBeNull();
  });

  it("applies sync, acks, persists, and handles epoch/revision ordering", async () => {
    const state = installChromeMock();
    const sendAck = vi.fn();
    const controller = new DomainPolicyController({ sendAck });
    await controller.ready();

    await controller.applySync({ epoch: "e1", revision: 1, policies: [policyEntry()] });
    expect(sendAck).toHaveBeenLastCalledWith({ epoch: "e1", revision: 1 });
    expect(controller.getState()).toMatchObject({ epoch: "e1", revision: 1 });
    expect(state.rules.length).toBe(2);
    expect(state.storage.has("vtx:domain-policy-state")).toBe(true);

    // Older revision in the same epoch is stale: no rule replacement, just ack.
    state.updated.length = 0;
    await controller.applySync({
      epoch: "e1",
      revision: 0,
      policies: [policyEntry({ blockedDomains: ["other.test"] })],
    });
    expect(state.updated.length).toBe(0);
    expect(controller.getState()?.revision).toBe(1);
    expect(sendAck.mock.calls.at(-1)?.[0].error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE);

    // A new hub epoch resets revision ordering and replaces rules.
    await controller.applySync({
      epoch: "e2",
      revision: 1,
      policies: [policyEntry({ policyId: "p2", allowedDomains: [], blockedDomains: ["blocked.test"] })],
    });
    expect(controller.getState()?.epoch).toBe("e2");
    expect(state.rules.length).toBe(1);
    expect(state.rules[0].action.type).toBe("block");
    expect(sendAck).toHaveBeenLastCalledWith({ epoch: "e2", revision: 1 });
  });

  it("acks with an error and keeps prior state when DNR apply fails", async () => {
    const state = installChromeMock({ unsupportedRegex: "bad\\.test" });
    const sendAck = vi.fn();
    const controller = new DomainPolicyController({ sendAck });
    await controller.ready();
    await controller.applySync({
      epoch: "e1",
      revision: 1,
      policies: [policyEntry({ allowedDomains: [], blockedDomains: ["good.test"] })],
    });
    const before = state.rules;
    await controller.applySync({
      epoch: "e1",
      revision: 2,
      policies: [policyEntry({ allowedDomains: [], blockedDomains: ["bad.test"] })],
    });
    const ack = sendAck.mock.calls.at(-1)?.[0];
    expect(ack.epoch).toBe("e1");
    expect(ack.revision).toBe(2);
    expect(ack.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE);
    expect(state.rules).toEqual(before);
    expect(controller.getState()?.revision).toBe(1);
  });

  it("restores persisted state on SW restart", async () => {
    const state = installChromeMock();
    const first = new DomainPolicyController({ sendAck: vi.fn() });
    await first.ready();
    await first.applySync({ epoch: "e1", revision: 3, policies: [policyEntry()] });
    expect(state.rules.length).toBe(2);

    const sendAck = vi.fn();
    const second = new DomainPolicyController({ sendAck });
    await second.ready();
    expect(second.getState()).toMatchObject({ epoch: "e1", revision: 3 });
    expect(state.rules.length).toBe(2);
    expect(sendAck).not.toHaveBeenCalled();
  });

  it("does not acknowledge or restore a policy after disconnect during sync", async () => {
    const state = installChromeMock();
    const sendAck = vi.fn();
    const controller = new DomainPolicyController({ sendAck });
    await controller.ready();
    let release!: () => void;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(chrome.storage.session.set).mockImplementationOnce(async (items) => {
      started();
      await blocked;
      for (const [key, value] of Object.entries(items)) state.storage.set(key, value);
    });
    const applying = controller.applySync({ epoch: "e1", revision: 1, policies: [policyEntry()] });
    await startedPromise;
    const resetting = controller.resetOnDisconnect();
    release();
    await Promise.all([applying, resetting]);
    expect(controller.getState()).toBeNull();
    expect(state.rules).toEqual([]);
    expect(state.storage.has("vtx:domain-policy-state")).toBe(false);
    expect(sendAck).not.toHaveBeenCalled();
  });

  it("clears rules/mapping and persisted state on NM disconnect", async () => {
    const state = installChromeMock();
    const controller = new DomainPolicyController({ sendAck: vi.fn() });
    await controller.ready();
    await controller.applySync({ epoch: "e1", revision: 1, policies: [policyEntry()] });
    expect(state.rules.length).toBeGreaterThan(0);
    await controller.resetOnDisconnect();
    expect(controller.getState()).toBeNull();
    expect(state.storage.has("vtx:domain-policy-state")).toBe(false);
    expect(state.rules).toEqual([]);
  });
});

describe("DomainPolicyController guard + popup-after-create", () => {
  let state: ChromeMockState;
  let emitBlocked: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    state = installChromeMock();
    emitBlocked = vi.fn();
    const controller = new DomainPolicyController({ sendAck: vi.fn(), emitBlocked });
    await controller.ready();
    await controller.applySync({ epoch: "e1", revision: 1, policies: [policyEntry()] });
    (globalThis as unknown as { __controller?: DomainPolicyController }).__controller = controller;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("rechecks policy after awaiting snapshot hydration before invoking a handler", async () => {
    const guard = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("policy changed"));
    const handler = vi.fn(async () => ({ ok: true }));
    const router = new ActionRouter({ policyGuard: guard });
    router.register("dom.click", handler);
    const result = await router.dispatch({ type: "tool_request", tool: "dom.click", requestId: "r",
      tabId: 2, sessionId: "s1", policyId: "p1", args: { snapshotId: "expired" } });
    expect(result.error).toBeDefined();
    expect(guard).toHaveBeenCalledTimes(2);
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not delay handlers for requests without a policy", async () => {
    const guard = vi.fn(async () => {});
    const handler = vi.fn(async () => ({ ok: true }));
    const router = new ActionRouter({ policyGuard: guard });
    router.register("events.drain", handler);
    const pending = router.dispatch({ type: "tool_request", tool: "events.drain", args: {}, requestId: "plain" });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(guard).not.toHaveBeenCalled();
    await pending;
  });

  it("rejects a policy-scoped action on a tab no longer in that policy mapping", async () => {
    const controller = (globalThis as unknown as { __controller: DomainPolicyController }).__controller;
    await expect(controller.guardRequest({ type: "tool_request", tool: "dom.click", requestId: "r", tabId: 99,
      sessionId: "s1", policyId: "p1", args: {} })).rejects.toMatchObject({ code: VtxErrorCode.DOMAIN_POLICY_BLOCKED });
  });

  it("rejects stale policy ids and denied iframe URLs before the handler", async () => {
    const controller = (globalThis as unknown as { __controller: DomainPolicyController }).__controller;
    const handler = vi.fn(async () => ({ ok: true }));
    const router = new ActionRouter({ policyGuard: (request) => controller.guardRequest(request) });
    router.register("dom.click", handler);

    await expect(controller.guardRequest({
      type: "tool_request",
      tool: "dom.click",
      args: {},
      requestId: "r-no-policy",
      tabId: 2,
    })).resolves.toBeUndefined();

    const stale = await router.dispatch({
      type: "tool_request",
      tool: "dom.click",
      args: {},
      requestId: "r-stale",
      tabId: 2,
      sessionId: "s1",
      policyId: "old-policy",
    });
    expect(stale.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_BLOCKED);
    expect(handler).not.toHaveBeenCalled();

    state.getFrame.mockResolvedValueOnce({ url: "https://deny.test/frame" });
    const denied = await router.dispatch({
      type: "tool_request",
      tool: "dom.click",
      args: { frameId: 5 },
      requestId: "r-frame-denied",
      tabId: 2,
      sessionId: "s1",
      policyId: "p1",
    });
    expect(denied.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_BLOCKED);
    expect(denied.error?.context?.extras).toMatchObject({ reason: "allowedDomains", frameId: 5 });
    expect(handler).not.toHaveBeenCalled();

    state.getFrame.mockResolvedValueOnce({ url: "https://allowed.test/frame" });
    const allowed = await router.dispatch({
      type: "tool_request",
      tool: "dom.click",
      args: { frameId: 5 },
      requestId: "r-frame-allowed",
      tabId: 2,
      sessionId: "s1",
      policyId: "p1",
    });
    expect(allowed.error).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("rejects an action when its policy changes while frame verification is in flight", async () => {
    const controller = (globalThis as unknown as { __controller: DomainPolicyController }).__controller;
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    state.getFrame.mockImplementationOnce(async () => { entered(); await gate; return { url: "https://allowed.test/frame" }; });
    const pending = controller.guardRequest({
      type: "tool_request", tool: "dom.click", requestId: "r", tabId: 2,
      sessionId: "s1", policyId: "p1", args: { frameId: 5 },
    });
    await started;
    await controller.applySync({ epoch: "e1", revision: 2, policies: [policyEntry({ policyId: "p2", blockedDomains: ["allowed.test"] })] });
    release();
    await expect(pending).rejects.toMatchObject({ code: VtxErrorCode.DOMAIN_POLICY_BLOCKED });
  });

  it("blocks implicit observe frame fallback when a child frame violates the policy", async () => {
    const controller = (globalThis as unknown as { __controller: DomainPolicyController }).__controller;
    state.getAllFrames.mockResolvedValueOnce([
      { frameId: 0, parentFrameId: -1, url: "https://allowed.test/" },
      { frameId: 5, parentFrameId: 0, url: "https://deny.test/frame" },
    ]);
    await expect(controller.guardRequest({
      type: "tool_request", tool: "observe.snapshot", requestId: "observe", tabId: 2,
      sessionId: "s1", policyId: "p1", args: {},
    })).rejects.toMatchObject({ code: VtxErrorCode.DOMAIN_POLICY_BLOCKED });
  });

  it("checks the actual snapshot tab and frame rather than only the requested tab", async () => {
    const controller = (globalThis as unknown as { __controller: DomainPolicyController }).__controller;
    setSnapshot("policy-ref", {
      tabId: 3, capturedAt: Date.now(),
      elements: [{ index: 1, selector: "button", frameId: 5 }],
    });
    try {
      const base = { type: "tool_request" as const, tool: "dom.click", requestId: "ref", sessionId: "s1", policyId: "p1" };
      await expect(controller.guardRequest({ ...base, tabId: 2, args: { snapshotId: "policy-ref", index: 1 } }))
        .rejects.toMatchObject({ code: VtxErrorCode.DOMAIN_POLICY_BLOCKED });
      setSnapshot("policy-ref", {
        tabId: 2, capturedAt: Date.now(),
        elements: [{ index: 1, selector: "button", frameId: 5 }],
      });
      state.getFrame.mockResolvedValueOnce({ url: "https://deny.test/frame" });
      await expect(controller.guardRequest({ ...base, tabId: 2, args: { snapshotId: "policy-ref", index: 1 } }))
        .rejects.toMatchObject({ code: VtxErrorCode.DOMAIN_POLICY_BLOCKED });
    } finally {
      deleteSnapshot("policy-ref");
    }
  });

  it("closes denied popups opened from managed tabs and emits policy.blocked", async () => {
    expect(state.onCreated).toHaveLength(1);
    state.onCreated[0]({
      id: 10,
      openerTabId: 2,
      pendingUrl: "https://deny.test/popup",
    } as chrome.tabs.Tab);
    await flush();
    expect(state.removedTabs).toEqual([10]);
    expect(emitBlocked).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://deny.test/popup", reason: "allowedDomains", tabId: 10 }),
      10,
    );
  });

  it("does not close an initially managed popup after transfer to an unprotected session", async () => {
    const controller = (globalThis as unknown as { __controller: DomainPolicyController }).__controller;
    state.onCreated[0]({ id: 17, openerTabId: 2, url: "about:blank" } as chrome.tabs.Tab);
    await flush();
    await controller.applySync({ epoch: "e1", revision: 2, policies: [policyEntry({ tabIds: [2, 17] })] });
    await controller.applySync({ epoch: "e1", revision: 3, policies: [policyEntry({ tabIds: [2] })] });
    state.onBeforeNavigate[0]({ tabId: 17, frameId: 0, url: "https://deny.test/" });
    await flush();
    expect(state.removedTabs).not.toContain(17);
  });

  it("does not close a pending popup under a policy that has since been cleared", async () => {
    const controller = (globalThis as unknown as { __controller: DomainPolicyController }).__controller;
    state.onCreated[0]({ id: 16, openerTabId: 2, url: "about:blank" } as chrome.tabs.Tab);
    await flush();
    await controller.applySync({ epoch: "e1", revision: 2, policies: [] });
    state.onBeforeNavigate[0]({ tabId: 16, frameId: 0, url: "https://deny.test/" });
    await flush();
    expect(state.removedTabs).not.toContain(16);
  });

  it("keeps watching an initial about:blank popup until its first navigation", async () => {
    state.onCreated[0]({ id: 15, openerTabId: 2, url: "about:blank" } as chrome.tabs.Tab);
    await flush();
    state.onBeforeNavigate[0]({ tabId: 15, frameId: 0, url: "https://deny.test/popup" });
    await flush();
    expect(state.removedTabs).toContain(15);
  });

  it("leaves allowed popups and unmanaged openers alone, and catches late URL updates", async () => {
    state.onCreated[0]({
      id: 11,
      openerTabId: 2,
      pendingUrl: "https://allowed.test/popup",
    } as chrome.tabs.Tab);
    state.onCreated[0]({
      id: 12,
      openerTabId: 99,
      pendingUrl: "https://deny.test/popup",
    } as chrome.tabs.Tab);
    await flush();
    expect(state.removedTabs).toEqual([]);
    expect(emitBlocked).not.toHaveBeenCalled();

    state.onCreated[0]({
      id: 13,
      openerTabId: 2,
    } as chrome.tabs.Tab);
    await flush();
    expect(state.removedTabs).toEqual([]);
    state.onUpdated[0](
      13,
      {},
      { id: 13, url: "https://deny.test/late-popup" } as chrome.tabs.Tab,
    );
    await flush();
    expect(state.removedTabs).toEqual([13]);
    expect(emitBlocked).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 13, reason: "allowedDomains" }),
      13,
    );

    state.onCreated[0]({
      id: 14,
      openerTabId: 2,
    } as chrome.tabs.Tab);
    await flush();
    state.onBeforeNavigate[0]({ tabId: 14, frameId: 0, url: "file:///tmp/popup.html" });
    await flush();
    expect(state.removedTabs).toContain(14);
    expect(emitBlocked).toHaveBeenLastCalledWith(
      expect.objectContaining({ tabId: 14, reason: "unsupported-scheme" }),
      14,
    );
  });
});
