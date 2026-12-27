import { describe, expect, it, vi } from "vitest";
import { WsHub } from '../src/ws-hub.js';
import { VtxErrorCode, type VtxPolicyAck, type VtxPolicySync, type VtxRequest, type VtxResponse } from "@vortex-browser/shared";
import { connectClient, connectFakeAgent, defaultResponse, startTestHub, type RawTab } from "./helpers/harness.js";

function okResponse(req: VtxRequest, result: unknown = { ok: true }): VtxResponse {
  return { action: req.action, id: req.id, result };
}

async function setup(opts: {
  tabs?: RawTab[];
  autoPolicyAck?: boolean;
  capabilities?: string[];
  handle?: (req: VtxRequest) => VtxResponse | Promise<VtxResponse>;
} = {}) {
  const hub = await startTestHub({ hubEpoch: "epoch-1" });
  const tabs = opts.tabs ?? [
    { id: 1, url: "https://deny.test/page", title: "Deny", active: true, lastFocused: true },
    { id: 2, url: "https://allowed.test/page", title: "Allowed", active: false },
  ];
  const handle = opts.handle ?? ((req: VtxRequest) => okResponse(req));
  const agent = await connectFakeAgent(hub.port, {
    browserId: "browser-1",
    tabs,
    autoPolicyAck: opts.autoPolicyAck,
    ...(opts.capabilities ? { hello: { capabilities: opts.capabilities } } : {}),
    handle: (req) => {
      if (
        req.id.startsWith("hub-internal-") &&
        (req.action === "tab.list" || req.action === "tab.create" || req.action === "tab.getInfo")
      ) {
        return defaultResponse(req, tabs);
      }
      return handle(req);
    },
  });
  const client = await connectClient(hub.port, { sessionId: "sess-1" });
  return { hub, agent, client, tabs };
}

describe("domain policy configuration", () => {
  it("is off by default with zero sync frames and no tab.getInfo probe", async () => {
    const calls: string[] = [];
    const { hub, agent, client } = await setup({
      handle: (req) => {
        calls.push(req.action);
        return okResponse(req);
      },
    });
    try {
      const get = await client.request({ action: "domainPolicy.get", params: {}, id: "get-1" });
      expect(get.error).toBeUndefined();
      expect(get.result).toMatchObject({ policyId: null, allowedDomains: [], blockedDomains: [], policySync: expect.any(Object) });

      const action = await client.request({
        action: "dom.click",
        params: {},
        id: "click-1",
        tabId: 2,
      });
      expect(action.error).toBeUndefined();
      expect(calls).toContain("dom.click");
      expect(calls).not.toContain("tab.getInfo");
      expect(agent.messages.some((m) => (m as VtxRequest).action === "tab.getInfo")).toBe(false);
      const policySyncs = agent.messages.filter(
        (m) => (m as { type?: string }).type === "policy-sync",
      ) as Array<{ policies?: unknown[] }>;
      expect(policySyncs.every((frame) => (frame.policies ?? []).length === 0)).toBe(true);
    } finally {
      await client.close();
      await agent.close();
      await hub.close();
    }
  });

  it("does not adopt a tab when tab.list carries a global tabId", async () => {
    const { hub, agent, client } = await setup();
    try {
      await client.request({ action: "domainPolicy.set", params: { policy: { allowedDomains: ["allowed.test"] } }, id: "set" });
      const result = await client.request({ action: "tab.list", params: {}, tabId: 1, id: "list" });
      expect(result.error).toBeUndefined();
      expect(hub.hub.browsers.get("browser-1")?.tabOwner.has(1)).toBe(false);
      expect(hub.hub.sessions.get("sess-1")?.ownedTabs.size).toBe(0);
    } finally { await client.close(); await agent.close(); await hub.close(); }
  });

  it("rejects omitted/undefined and malformed policy input, normalizes set, and clears on null", async () => {
    const { hub, agent, client } = await setup();
    try {
      const missing = await client.request({ action: "domainPolicy.set", params: {}, id: "set-missing" });
      expect(missing.error?.code).toBe(VtxErrorCode.INVALID_PARAMS);

      const bad = await client.request({
        action: "domainPolicy.set",
        params: { policy: { allowedDomains: ["https://bad.test/path"] } },
        id: "set-bad",
      });
      expect(bad.error?.code).toBe(VtxErrorCode.INVALID_PARAMS);

      const set = await client.request({
        action: "domainPolicy.set",
        params: { policy: { allowedDomains: ["Allowed.Test", "*.Sub.Test"], blockedDomains: ["deny.test"] } },
        id: "set-1",
      });
      expect(set.error).toBeUndefined();
      expect(set.result).toEqual({
        policyId: expect.stringMatching(/^pol-/),
        allowedDomains: ["allowed.test", "*.sub.test"],
        blockedDomains: ["deny.test"],
      });
      const firstId = (set.result as { policyId: string }).policyId;

      const setAgain = await client.request({
        action: "domainPolicy.set",
        params: { policy: { allowedDomains: ["allowed.test"] } },
        id: "set-2",
      });
      expect((setAgain.result as { policyId: string }).policyId).not.toBe(firstId);

      const cleared = await client.request({
        action: "domainPolicy.set",
        params: { policy: null },
        id: "clear-1",
      });
      expect(cleared.result).toEqual({ policyId: null, allowedDomains: [], blockedDomains: [] });
      const get = await client.request({ action: "domainPolicy.get", params: {}, id: "get-after" });
      expect(get.result).toMatchObject({ policyId: null, allowedDomains: [], blockedDomains: [] });
    } finally {
      await client.close();
      await agent.close();
      await hub.close();
    }
  });

  it("rejects enabling a policy when the bound browser lacks domain-policy capability", async () => {
    const { hub, agent, client } = await setup({ capabilities: [] });
    try {
      const set = await client.request({
        action: "domainPolicy.set",
        params: { policy: { allowedDomains: ["allowed.test"] } },
        id: "set-nocap",
      });
      expect(set.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE);
      const get = await client.request({ action: "domainPolicy.get", params: {}, id: "get-nocap" });
      expect(get.result).toMatchObject({ policyId: null, allowedDomains: [], blockedDomains: [] });
    } finally {
      await client.close();
      await agent.close();
      await hub.close();
    }
  });
});

describe("domain policy action-layer enforcement", () => {
  async function withPolicy(handle?: (req: VtxRequest) => VtxResponse | Promise<VtxResponse>) {
    const ctx = await setup({ handle });
    const set = await ctx.client.request({
      action: "domainPolicy.set",
      params: { policy: { allowedDomains: ["allowed.test"], blockedDomains: ["deny.test"] } },
      id: "set-policy",
    });
    expect(set.error).toBeUndefined();
    return ctx;
  }

  it("does not claim an unrelated tab before targeting tab.getInfo by params.tabId", async () => {
    const { hub, agent, client } = await setup();
    try {
      const result = await client.request({ action: "tab.getInfo", params: { tabId: 2 }, id: "info" });
      expect(result.error).toBeUndefined();
      expect(agent.messages.some((m) => (m as VtxRequest).action === "tab.list" || (m as VtxRequest).action === "tab.create")).toBe(false);
    } finally { await client.close(); await agent.close(); await hub.close(); }
  });

  it("rejects a forbidden initial navigation before claiming or creating any tab", async () => {
    const { hub, agent, client } = await withPolicy();
    try {
      const result = await client.request({ action: "page.navigate", params: { url: "https://deny.test/" }, id: "deny-first" });
      expect(result.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_BLOCKED);
      expect(hub.hub.sessions.get("sess-1")?.ownedTabs.size).toBe(0);
      expect(agent.messages.some((m) => (m as VtxRequest).action === "tab.list" || (m as VtxRequest).action === "tab.create")).toBe(false);
    } finally { await client.close(); await agent.close(); await hub.close(); }
  });

  it("checks the actual params.tabId and rejects conflicting tab identifiers under policy", async () => {
    const calls: VtxRequest[] = [];
    const { hub, agent, client } = await withPolicy((req) => { calls.push(req); return okResponse(req); });
    try {
      await client.request({ action: "dom.click", params: {}, tabId: 2, id: "claim" });
      const denied = await client.request({ action: "js.evaluate", params: { tabId: 1, expression: "1" }, id: "denied" });
      expect(denied.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_BLOCKED);
      const conflict = await client.request({ action: "js.evaluate", params: { tabId: 1, expression: "1" }, tabId: 2, id: "conflict" });
      expect(conflict.error?.code).toBe(VtxErrorCode.INVALID_PARAMS);
      expect(calls.some((req) => req.action === "js.evaluate")).toBe(false);
    } finally { await client.close(); await agent.close(); await hub.close(); }
  });

  it("auto-claims only an allowed unowned tab and never adopts a denied tab", async () => {
    const calls: VtxRequest[] = [];
    const { hub, agent, client } = await withPolicy((req) => {
      calls.push(req);
      return okResponse(req);
    });
    try {
      const click = await client.request({ action: "dom.click", params: {}, id: "click-auto" });
      expect(click.error).toBeUndefined();
      const forwarded = calls.find((req) => req.action === "dom.click");
      expect(forwarded?.tabId).toBe(2);
      expect(forwarded?.policyId).toMatch(/^pol-/);

      const explicitDenied = await client.request({
        action: "dom.click",
        params: { marker: "click-denied" },
        id: "click-denied",
        tabId: 1,
      });
      expect(explicitDenied.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_BLOCKED);
      expect(explicitDenied.error?.context?.extras).toMatchObject({
        reason: "blockedDomains",
        url: "https://deny.test/page",
      });
      expect(calls.some((req) => req.params?.marker === "click-denied")).toBe(false);
      const session = hub.hub.sessions.get("sess-1");
      expect(session?.ownedTabs.has(1)).toBe(false);
      expect(session?.ownedTabs.has(2)).toBe(true);
    } finally {
      await client.close();
      await agent.close();
      await hub.close();
    }
  });

  it("rechecks a request if the session policy changes while its tab URL is being read", async () => {
    const hub = await startTestHub({ hubEpoch: "epoch-1" });
    const tabs = [{ id: 2, url: "https://allowed.test/", title: "Allowed", active: true }];
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const calls: VtxRequest[] = [];
    const agent = await connectFakeAgent(hub.port, { browserId: "b", tabs, handle: async (req) => {
      calls.push(req);
      if (req.action === "tab.getInfo") { entered(); await gate; return defaultResponse(req, tabs); }
      return okResponse(req);
    } });
    const client = await connectClient(hub.port, { sessionId: "s" });
    try {
      await client.request({ action: "domainPolicy.set", params: { policy: { allowedDomains: ["allowed.test"] } }, id: "old" });
      const pending = client.request({ action: "dom.click", params: { marker: "in-flight" }, tabId: 2, id: "click" });
      await waiting;
      await client.request({ action: "domainPolicy.set", params: { policy: { blockedDomains: ["allowed.test"] } }, id: "new" });
      release();
      const result = await pending;
      expect(result.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_BLOCKED);
      expect(calls.some((req) => req.params?.marker === "in-flight")).toBe(false);
    } finally {
      release(); await client.close(); await agent.close(); await hub.close();
    }
  });

  it("blocks tab.activate, page.reload, and other tab actions on a denied tab without forwarding", async () => {
    const calls: VtxRequest[] = [];
    const { hub, agent, client } = await withPolicy((req) => {
      calls.push(req);
      return okResponse(req);
    });
    try {
      await client.request({ action: "dom.click", params: {}, id: "claim-allowed" });

      const activate = await client.request({
        action: "tab.activate",
        params: { tabId: 1, marker: "activate-denied" },
        id: "activate-denied",
      });
      expect(activate.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_BLOCKED);
      expect(calls.some((req) => req.params?.marker === "activate-denied")).toBe(false);

      const reload = await client.request({
        action: "page.reload",
        params: { marker: "reload-denied" },
        id: "reload-denied",
        tabId: 1,
      });
      expect(reload.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_BLOCKED);
      expect(calls.some((req) => req.params?.marker === "reload-denied")).toBe(false);

      const content = await client.request({
        action: "content.getText",
        params: { marker: "content-denied" },
        id: "content-denied",
        tabId: 1,
      });
      expect(content.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_BLOCKED);
      expect(calls.some((req) => req.params?.marker === "content-denied")).toBe(false);

      const list = await client.request({ action: "tab.list", params: {}, id: "list-exempt" });
      expect(list.error).toBeUndefined();
    } finally {
      await client.close();
      await agent.close();
      await hub.close();
    }
  });

  it.each([
    ['expired', 0, 0, /未派发/], ['reject-create', 0, 0, /未派发/],
    ['lost-create', 1, 0, /创建结果未知/], ['no-id', 1, 0, /核对/],
    ['ack', 1, 0, /已创建.*42.*导航未派发/], ['replace', 1, 0, /unused/],
    ['reject-nav', 1, 0, /已创建.*42.*导航未派发/],
    ['lost-nav', 1, 1, /已创建.*42.*导航结果未知/], ['error-nav', 1, 1, /已创建.*42.*denied/],
  ] as const)('reports policy creation stage: %s', async (mode, creates, navigations, pattern) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const hub = await startTestHub();
    const agent = await connectFakeAgent(hub.port, { browserId: 'a', autoPolicyAck: false, handle: req => {
      if (req.action === 'tab.create') return mode === 'lost-create' ? new Promise<VtxResponse>(() => {}) : okResponse(req, mode === 'no-id' ? {} : { id: 42 });
      if (mode === 'lost-nav') return new Promise<VtxResponse>(() => {});
      if (mode === 'error-nav') return { action: req.action, id: req.id, error: { code: VtxErrorCode.INVALID_PARAMS, message: 'denied' } };
      return okResponse(req);
    } });
    let client = await connectClient(hub.port, { sessionId: 'creator' });
    const original = WsHub.prototype.sendToBrowser;
    const spy = vi.spyOn(WsHub.prototype, 'sendToBrowser').mockImplementation(function(this: WsHub, id, frame) {
      const action = (frame as VtxRequest).action;
      if ((mode === 'reject-create' && action === 'tab.create') || (mode === 'reject-nav' && action === 'page.navigate')) return false;
      return original.call(this, id, frame);
    });
    const ack = (s: VtxPolicySync) => agent.ws.send(JSON.stringify({ type: 'policy-ack', epoch: s.epoch, revision: s.revision,
      ...(mode === 'ack' && s.policies.some(p => p.tabIds.length) ? { error: { code: 'DOMAIN_POLICY_UNAVAILABLE', message: 'sync rejected' } } : {}) }));
    try {
      await client.request({ action: 'domainPolicy.set', params: { policy: { allowedDomains: ['allowed.test'] } }, id: 'set' });
      const first = await agent.waitFor((m): m is VtxPolicySync => (m as VtxPolicySync).type === 'policy-sync' && !!(m as VtxPolicySync).policies.length);
      client.ws.send(JSON.stringify({ type: 'request', action: 'tab.create', params: { url: 'https://allowed.test/new' }, id: 'create', timeoutMs: 500 }));
      await client.request({ action: 'browser.list', id: 'barrier' });
      if (mode === 'expired') vi.setSystemTime(Date.now() + 500);
      ack(first);
      if (creates && mode !== 'lost-create' && mode !== 'no-id') {
        const next = await agent.waitFor((m): m is VtxPolicySync => (m as VtxPolicySync).type === 'policy-sync' && (m as VtxPolicySync).revision > first.revision);
        if (mode === 'replace') client = await connectClient(hub.port, { sessionId: 'creator' });
        ack(next);
      }
      if (mode === 'replace') {
        await client.request({ action: 'diagnostics.version', id: 'next' });
        expect(client.responses.some(r => r.id === 'create')).toBe(false);
      } else {
        const reply = await client.waitFor((m): m is VtxResponse => (m as VtxResponse).id === 'create', mode.startsWith('reject') ? 350 : 2000);
        expect(reply.error?.message).toMatch(pattern);
        if (mode.startsWith('lost') || mode === 'expired') expect(reply.error?.code).toBe('TIMEOUT');
        if (mode === 'error-nav') expect(reply.error?.code).toBe('INVALID_PARAMS');
      }
      expect(agent.messages.filter(m => (m as VtxRequest).action === 'tab.create')).toHaveLength(creates);
      expect(agent.messages.filter(m => (m as VtxRequest).action === 'page.navigate')).toHaveLength(navigations);
    } finally { spy.mockRestore(); vi.useRealTimers(); await client.close(); await agent.close(); await hub.close(); }
  });

  it("installs the tab-scoped policy before navigating a newly created tab", async () => {
    const { hub, agent, client } = await withPolicy();
    try {
      const before = agent.messages.length;
      const result = await client.request({ action: "tab.create", params: { url: "https://allowed.test/new", active: false }, id: "create-safe" });
      expect(result.error).toBeUndefined();
      const frames = agent.messages.slice(before) as Array<Record<string, unknown>>;
      const createIndex = frames.findIndex((f) => f.type === "request" && f.action === "tab.create");
      expect((frames[createIndex].params as Record<string, unknown>).url).toBe("about:blank");
      const syncIndex = frames.findIndex((f, i) => i > createIndex && f.type === "policy-sync" &&
        (f.policies as VtxPolicySync["policies"]).some((p) => p.tabIds.length > 0));
      const navigateIndex = frames.findIndex((f, i) => i > syncIndex && f.type === "request" && f.action === "page.navigate");
      expect(syncIndex).toBeGreaterThan(createIndex);
      expect(navigateIndex).toBeGreaterThan(syncIndex);
      expect(result.result).toHaveProperty("id");
    } finally { await client.close(); await agent.close(); await hub.close(); }
  });

  it("blocks denied destinations for page.navigate and tab.create, allows about:blank, and rejects unsupported schemes", async () => {
    const calls: VtxRequest[] = [];
    const { hub, agent, client } = await withPolicy((req) => {
      calls.push(req);
      return okResponse(req, req.action === "tab.create" ? { id: 99, url: "about:blank" } : { ok: true });
    });
    try {
      await client.request({ action: "dom.click", params: {}, id: "claim-allowed" });

      const deniedNav = await client.request({
        action: "page.navigate",
        params: { url: "https://deny.test/next", marker: "nav-denied" },
        id: "nav-denied",
      });
      expect(deniedNav.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_BLOCKED);
      expect(deniedNav.error?.context?.extras).toMatchObject({ reason: "blockedDomains" });
      expect(calls.some((req) => req.params?.marker === "nav-denied")).toBe(false);

      const fileNav = await client.request({
        action: "page.navigate",
        params: { url: "file:///tmp/secret", marker: "nav-file" },
        id: "nav-file",
      });
      expect(fileNav.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_BLOCKED);
      expect(fileNav.error?.context?.extras).toMatchObject({ reason: "unsupported-scheme" });

      const blankNav = await client.request({
        action: "page.navigate",
        params: { url: "about:blank", marker: "nav-blank" },
        id: "nav-blank",
      });
      expect(blankNav.error).toBeUndefined();

      const deniedCreate = await client.request({
        action: "tab.create",
        params: { url: "https://deny.test/created", marker: "create-denied" },
        id: "create-denied",
      });
      expect(deniedCreate.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_BLOCKED);
      expect(calls.some((req) => req.params?.marker === "create-denied")).toBe(false);

      const allowedCreate = await client.request({
        action: "tab.create",
        params: { url: "https://allowed.test/new", marker: "create-allowed" },
        id: "create-allowed",
      });
      expect(allowedCreate.error).toBeUndefined();
      expect(agent.messages.some((message) => (message as VtxRequest).params?.marker === "create-allowed")).toBe(true);
    } finally {
      await client.close();
      await agent.close();
      await hub.close();
    }
  });
});

describe("domain policy sync gate and lifecycle", () => {
  it.each([
    ["domain-policy", "code-batch-extension-v1"],
    ["domain-policy", "code-batch-server-v1"],
  ])("rejects batches unless both extension and server advertise support: %s", async (...capabilities) => {
    const { hub, agent, client } = await setup({ capabilities });
    try {
      const response = await client.request({ action: "code.start", params: { runId: "old-peer", timeout: 5000 }, id: "old-start", tabId: 2 });
      expect(response.error?.code).toBe("WIRE_VERSION_INCOMPATIBLE");
      expect(agent.messages.some((m) => (m as VtxRequest).action === "code.start")).toBe(false);
    } finally { await client.close(); await agent.close(); await hub.close(); }
  });

  it("does not start a batch canceled before its start reached the hub", async () => {
    const calls: VtxRequest[] = [];
    const { hub, agent, client } = await setup({ handle: (req) => { calls.push(req); return okResponse(req); } });
    try {
      await client.request({ action: "code.cancel", params: { runId: "early-cancel" }, id: "cancel" });
      const start = await client.request({ action: "code.start", params: { runId: "early-cancel", timeout: 5000 }, id: "late-start", tabId: 2 });
      expect(start.error).toBeDefined();
      expect(calls.some((req) => req.action === "code.start")).toBe(false);
    } finally { await client.close(); await agent.close(); await hub.close(); }
  });

  it("does not start a batch after the caller's absolute deadline", async () => {
    const calls: VtxRequest[] = [];
    const { hub, agent, client } = await setup({ handle: (req) => { calls.push(req); return okResponse(req); } });
    try {
      const start = await client.request({ action: "code.start", params: { runId: "already-expired", timeout: 5000, deadline: Date.now() - 1 }, id: "late-start", tabId: 2 });
      expect(start.error).toBeDefined();
      expect(calls.some((req) => req.action === "code.start")).toBe(false);
    } finally { await client.close(); await agent.close(); await hub.close(); }
  });

  it("binds batch actions to the starting session and tab", async () => {
    const calls: VtxRequest[] = [];
    const { hub, agent, client } = await setup({ handle: (req) => { calls.push(req); return okResponse(req); } });
    const other = await connectClient(hub.port, { sessionId: "sess-2" });
    try {
      await client.request({ action: "code.start", params: { runId: "scoped", timeout: 5000 }, id: "start-scope", tabId: 2 });
      const wrongSession = await other.request({ action: "dom.click", params: { marker: "wrong-session" }, id: "wrong-session", tabId: 2, batchId: "scoped" });
      const wrongTab = await client.request({ action: "dom.click", params: { marker: "wrong-tab" }, id: "wrong-tab", tabId: 1, batchId: "scoped" });
      const override = await client.request({ action: "dom.click", params: { tabId: 1, marker: "override" }, id: "override", tabId: 2, batchId: "scoped" });
      expect(wrongSession.error).toBeDefined(); expect(wrongTab.error).toBeDefined(); expect(override.error).toBeDefined();
      expect(calls.some((req) => ["wrong-session", "wrong-tab", "override"].includes(String(req.params?.marker)))).toBe(false);
    } finally { await other.close(); await client.close(); await agent.close(); await hub.close(); }
  });

  it("refuses batch actions after their deadline even without a cancel frame", async () => {
    const calls: VtxRequest[] = [];
    const { hub, agent, client } = await setup({ handle: (req) => { calls.push(req); return okResponse(req); } });
    try {
      await client.request({ action: "code.start", params: { runId: "expiring", timeout: 30 }, id: "start-expiring", tabId: 2 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const response = await client.request({ action: "dom.click", params: { marker: "expired" }, id: "expired", tabId: 2, batchId: "expiring" } as never);
      expect(response.error).toBeDefined();
      expect(calls.some((req) => req.params?.marker === "expired")).toBe(false);
    } finally { await client.close(); await agent.close(); await hub.close(); }
  });

  it("does not dispatch a batch action after the batch is canceled while policy ACK is pending", async () => {
    const calls: VtxRequest[] = [];
    const { hub, agent, client } = await setup({ autoPolicyAck: false, handle: (req) => { calls.push(req); return okResponse(req); } });
    try {
      await client.request({ action: "code.start", params: { runId: "run-1", timeout: 5000 }, id: "start", tabId: 2 });
      await client.request({ action: "domainPolicy.set", params: { policy: { allowedDomains: ["allowed.test"] } }, id: "set" });
      const sync = await agent.waitFor((m): m is VtxPolicySync => (m as VtxPolicySync)?.type === "policy-sync" && (m as VtxPolicySync).policies.length > 0);
      const click = client.request({ action: "dom.click", params: { marker: "after-cancel" }, id: "click", tabId: 2, batchId: "run-1" } as never);
      await new Promise((resolve) => setTimeout(resolve, 80));
      const cancel = client.request({ action: "code.cancel", params: { runId: "run-1" }, id: "cancel" });
      await new Promise((resolve) => setTimeout(resolve, 30));
      agent.ws.send(JSON.stringify({ type: "policy-ack", epoch: sync.epoch, revision: sync.revision } satisfies VtxPolicyAck));
      await Promise.all([click, cancel]);
      expect(calls.some((req) => req.params?.marker === "after-cancel")).toBe(false);
    } finally { await client.close(); await agent.close(); await hub.close(); }
  });

  it("holds policy-scoped requests until the extension acks the sync revision", async () => {
    const calls: VtxRequest[] = [];
    const { hub, agent, client } = await setup({
      autoPolicyAck: false,
      handle: (req) => {
        calls.push(req);
        return okResponse(req);
      },
    });
    try {
      // Claim tab 2 before enabling the policy so the later request does not change tabIds.
      const preclaim = await client.request({
        action: "dom.click",
        params: { marker: "preclaim" },
        id: "preclaim",
        tabId: 2,
      });
      expect(preclaim.error).toBeUndefined();
      const set = await client.request({
        action: "domainPolicy.set",
        params: { policy: { allowedDomains: ["allowed.test"] } },
        id: "set-policy",
      });
      expect(set.error).toBeUndefined();
      const sync = await agent.waitFor(
        (m): m is VtxPolicySync => typeof m === "object" && m !== null &&
          (m as { type?: unknown }).type === "policy-sync" &&
          (m as VtxPolicySync).policies.length > 0,
      );
      const reqPromise = client.request({
        action: "dom.click",
        params: { marker: "click-wait" },
        id: "click-wait",
        tabId: 2,
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(calls.some((req) => req.params?.marker === "click-wait")).toBe(false);
      agent.ws.send(JSON.stringify({
        type: "policy-ack",
        epoch: sync.epoch,
        revision: sync.revision,
      } satisfies VtxPolicyAck));
      const response = await reqPromise;
      expect(response.error).toBeUndefined();
      expect(calls.some((req) => req.params?.marker === "click-wait")).toBe(true);
    } finally {
      await client.close();
      await agent.close();
      await hub.close();
    }
  });

  it("fails closed when the extension acks with an error, until the policy is cleared", async () => {
    const calls: VtxRequest[] = [];
    const { hub, agent, client } = await setup({
      autoPolicyAck: false,
      handle: (req) => {
        calls.push(req);
        return okResponse(req);
      },
    });
    try {
      const set = await client.request({
        action: "domainPolicy.set",
        params: { policy: { allowedDomains: ["allowed.test"] } },
        id: "set-policy",
      });
      expect(set.error).toBeUndefined();
      const sync = await agent.waitFor(
        (m): m is VtxPolicySync => typeof m === "object" && m !== null &&
          (m as { type?: unknown }).type === "policy-sync" &&
          (m as VtxPolicySync).policies.length > 0,
      );
      const reqPromise = client.request({
        action: "dom.click",
        params: { marker: "click-syncfail" },
        id: "click-syncfail",
        tabId: 2,
      });
      agent.ws.send(JSON.stringify({
        type: "policy-ack",
        epoch: sync.epoch,
        revision: sync.revision,
        error: {
          code: VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE,
          message: "dnr update failed",
        },
      } satisfies VtxPolicyAck));
      const failed = await reqPromise;
      expect(failed.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_BLOCKED);
      expect(failed.error?.context?.extras).toMatchObject({ reason: "policy-sync-failed" });
      expect(calls.some((req) => req.params?.marker === "click-syncfail")).toBe(false);

      const blocked = await client.request({
        action: "dom.click",
        params: {},
        id: "click-after-fail",
        tabId: 2,
      });
      expect(blocked.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_BLOCKED);

      const cleared = await client.request({
        action: "domainPolicy.set",
        params: { policy: null },
        id: "clear-after-fail",
      });
      expect(cleared.error).toBeUndefined();
      const afterClear = await client.request({
        action: "dom.click",
        params: {},
        id: "click-after-clear",
        tabId: 2,
      });
      expect(afterClear.error).toBeUndefined();
    } finally {
      await client.close();
      await agent.close();
      await hub.close();
    }
  });

  it("hands off a protected tab targeted only by params.tabId in an unprotected WS request", async () => {
    const { hub, agent, client } = await setup();
    const other = await connectClient(hub.port, { sessionId: "sess-2" });
    try {
      await client.request({ action: "domainPolicy.set", params: { policy: { allowedDomains: ["allowed.test"] } }, id: "set" });
      await client.request({ action: "dom.click", params: {}, tabId: 2, id: "own" });
      const before = agent.messages.length;
      const response = await other.request({ action: "js.evaluate", params: { tabId: 2, expression: "1" }, id: "adopt-param" });
      expect(response.error).toBeUndefined();
      const frames = agent.messages.slice(before) as Array<Record<string, unknown>>;
      const syncIndex = frames.findIndex((f) => f.type === "policy-sync" &&
        (f.policies as VtxPolicySync["policies"]).some((p) => p.sessionId === "sess-1" && !p.tabIds.includes(2)));
      const actionIndex = frames.findIndex((f) => f.type === "request" && f.action === "js.evaluate");
      expect(syncIndex).toBeGreaterThanOrEqual(0);
      expect(actionIndex).toBeGreaterThan(syncIndex);
      expect(hub.hub.browsers.get("browser-1")?.tabOwner.get(2)).toBe("sess-2");
    } finally { await other.close(); await client.close(); await agent.close(); await hub.close(); }
  });

  it("removes old DNR ownership before an unprotected session adopts a managed tab", async () => {
    const { hub, agent, client } = await setup();
    const other = await connectClient(hub.port, { sessionId: "sess-2" });
    try {
      await client.request({ action: "domainPolicy.set", params: { policy: { allowedDomains: ["allowed.test"] } }, id: "set-policy" });
      await client.request({ action: "dom.click", params: {}, id: "own", tabId: 2 });
      const before = agent.messages.filter((m) => (m as { type?: string }).type === "policy-sync").length;
      const result = await other.request({ action: "dom.click", params: {}, id: "adopt", tabId: 2 });
      expect(result.error).toBeUndefined();
      const syncs = agent.messages.filter((m) => (m as { type?: string }).type === "policy-sync") as VtxPolicySync[];
      expect(syncs.length).toBeGreaterThan(before);
      expect(syncs.at(-1)?.policies.find((p) => p.sessionId === "sess-1")?.tabIds).toEqual([]);
    } finally {
      await other.close(); await client.close(); await agent.close(); await hub.close();
    }
  });

  it("refuses to transfer a protected tab while its owner's action is still in flight", async () => {
    const hub = await startTestHub({ hubEpoch: "epoch-1" });
    const tabs = [{ id: 2, url: "https://allowed.test/", title: "Allowed", active: true }];
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const agent = await connectFakeAgent(hub.port, { browserId: "b", tabs, handle: async (req) => {
      if (req.action === "tab.getInfo" || req.action === "tab.list" || req.action === "tab.create") return defaultResponse(req, tabs);
      if (req.params?.marker === "long") { entered(); await gate; }
      return okResponse(req);
    } });
    const first = await connectClient(hub.port, { sessionId: "owner" });
    const second = await connectClient(hub.port, { sessionId: "other" });
    try {
      await first.request({ action: "domainPolicy.set", params: { policy: { allowedDomains: ["allowed.test"] } }, id: "set" });
      await first.request({ action: "dom.click", params: {}, tabId: 2, id: "own" });
      const long = first.request({ action: "dom.click", params: { marker: "long" }, tabId: 2, id: "long" });
      await started;
      const transfer = await second.request({ action: "dom.click", params: {}, tabId: 2, id: "transfer" });
      expect(transfer.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE);
      expect(hub.hub.browsers.get("b")?.tabOwner.get(2)).toBe("owner");
      release(); await long;
    } finally { release(); await second.close(); await first.close(); await agent.close(); await hub.close(); }
  });

  it("does not allow another session to operate on a tab during activation handoff", async () => {
    const hub = await startTestHub({ hubEpoch: "epoch-1" });
    const tabs = [{ id: 2, url: "https://allowed.test/", title: "Allowed", active: true }];
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const calls: VtxRequest[] = [];
    const agent = await connectFakeAgent(hub.port, { browserId: "b", tabs, handle: async (req) => {
      calls.push(req);
      if (req.action === "tab.getInfo" || req.action === "tab.list" || req.action === "tab.create") return defaultResponse(req, tabs);
      if (req.action === "tab.activate") { entered(); await gate; return okResponse(req, { id: 2 }); }
      return okResponse(req);
    } });
    const first = await connectClient(hub.port, { sessionId: "owner" });
    const second = await connectClient(hub.port, { sessionId: "other" });
    try {
      await first.request({ action: "domainPolicy.set", params: { policy: { allowedDomains: ["allowed.test"] } }, id: "set" });
      await first.request({ action: "dom.click", params: {}, tabId: 2, id: "own" });
      const activating = second.request({ action: "tab.activate", params: { tabId: 2 }, id: "activate" });
      await started;
      const concurrent = await first.request({ action: "dom.click", params: { marker: "concurrent" }, tabId: 2, id: "concurrent" });
      expect(concurrent.error?.code).toBe(VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE);
      expect(calls.some((r) => r.params?.marker === "concurrent")).toBe(false);
      release(); await activating;
    } finally { release(); await second.close(); await first.close(); await agent.close(); await hub.close(); }
  });

  it("restores ownership when HTTP tab.activate fails after handing off a protected tab", async () => {
    const hub = await startTestHub({ hubEpoch: "epoch-1" });
    const tabs = [{ id: 2, url: "https://allowed.test/", title: "Allowed", active: true }];
    const agent = await connectFakeAgent(hub.port, { browserId: "b", tabs, handle: (req) => {
      if (req.action === "tab.getInfo" || req.action === "tab.list" || req.action === "tab.create") return defaultResponse(req, tabs);
      if (req.action === "tab.activate") return { action: req.action, id: req.id, error: { code: VtxErrorCode.TAB_NOT_FOUND, message: "activation failed" } };
      return okResponse(req);
    } });
    const owner = await connectClient(hub.port, { sessionId: "owner" });
    try {
      await owner.request({ action: "domainPolicy.set", params: { policy: { allowedDomains: ["allowed.test"] } }, id: "set" });
      await owner.request({ action: "dom.click", params: {}, tabId: 2, id: "own" });
      const response = await fetch(`http://127.0.0.1:${hub.port}/api/tab/activate`, { method: "POST",
        headers: { "content-type": "application/json", "x-vortex-session": "http-other", "x-vortex-wire-version": "2" },
        body: JSON.stringify({ tabId: 2 }) });
      expect(response.ok).toBe(false);
      expect(hub.hub.browsers.get("b")?.tabOwner.get(2)).toBe("owner");
    } finally { await owner.close(); await agent.close(); await hub.close(); }
  });

  it("restores tab ownership if cross-session activation fails", async () => {
    const hub = await startTestHub({ hubEpoch: "epoch-1" });
    const tabs = [
      { id: 1, url: "https://other.test/", title: "Other", active: true },
      { id: 2, url: "https://allowed.test/", title: "Allowed", active: false },
    ];
    const agent = await connectFakeAgent(hub.port, { browserId: "b", tabs, handle: (req) => {
      if (req.action === "tab.getInfo" || req.action === "tab.list") return defaultResponse(req, tabs);
      if (req.action === "tab.activate") return { action: req.action, id: req.id, error: { code: VtxErrorCode.TAB_NOT_FOUND, message: "activation failed" } };
      return okResponse(req);
    } });
    const first = await connectClient(hub.port, { sessionId: "owner" });
    const second = await connectClient(hub.port, { sessionId: "other" });
    try {
      await first.request({ action: "domainPolicy.set", params: { policy: { allowedDomains: ["allowed.test"] } }, id: "set" });
      await first.request({ action: "dom.click", params: {}, tabId: 2, id: "own" });
      await second.request({ action: "dom.click", params: {}, tabId: 1, id: "other-tab" });
      const result = await second.request({ action: "tab.activate", params: { tabId: 2 }, id: "activate" });
      expect(result.error?.code).toBe(VtxErrorCode.TAB_NOT_FOUND);
      expect(hub.hub.browsers.get("b")?.tabOwner.get(2)).toBe("owner");
      expect(hub.hub.sessions.get("owner")?.currentTabId).toBe(2);
      expect(hub.hub.sessions.get("other")?.currentTabId).toBe(1);
    } finally { await second.close(); await first.close(); await agent.close(); await hub.close(); }
  });

  it("does not activate and restores ownership when the DNR handoff fails", async () => {
    const hub = await startTestHub({ hubEpoch: "epoch-1" });
    let fail = false;
    const tabs = [{ id: 2, url: "https://allowed.test/", title: "Allowed", active: true }];
    const agent = await connectFakeAgent(hub.port, {
      browserId: "b", tabs,
      policyAckError: () => fail ? { code: VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE, message: "DNR failure" } : undefined,
    });
    const first = await connectClient(hub.port, { sessionId: "owner" });
    const second = await connectClient(hub.port, { sessionId: "other" });
    try {
      await first.request({ action: "domainPolicy.set", params: { policy: { allowedDomains: ["allowed.test"] } }, id: "set" });
      await first.request({ action: "dom.click", params: {}, tabId: 2, id: "own" });
      const before = agent.messages.length;
      fail = true;
      const result = await second.request({ action: "tab.activate", params: { tabId: 2 }, id: "activate" });
      expect(result.error).toBeDefined();
      expect(agent.messages.slice(before).some((m) => (m as VtxRequest).action === "tab.activate")).toBe(false);
      expect(hub.hub.browsers.get("b")?.tabOwner.get(2)).toBe("owner");
    } finally { await second.close(); await first.close(); await agent.close(); await hub.close(); }
  });

  it("cleans up the protected tab before another session activates it by params.tabId", async () => {
    const { hub, agent, client } = await setup();
    const other = await connectClient(hub.port, { sessionId: "sess-2" });
    try {
      await client.request({ action: "domainPolicy.set", params: { policy: { allowedDomains: ["allowed.test"] } }, id: "set" });
      await client.request({ action: "dom.click", params: {}, tabId: 2, id: "own" });
      const before = agent.messages.length;
      await other.request({ action: "tab.activate", params: { tabId: 2 }, id: "activate" });
      const frames = agent.messages.slice(before) as Array<Record<string, unknown>>;
      const syncIndex = frames.findIndex((frame) => frame.type === "policy-sync" &&
        (frame.policies as VtxPolicySync["policies"]).some((p) => p.sessionId === "sess-1" && !p.tabIds.includes(2)));
      const actionIndex = frames.findIndex((frame) => frame.type === "request" && frame.action === "tab.activate");
      expect(syncIndex).toBeGreaterThanOrEqual(0);
      expect(actionIndex).toBeGreaterThan(syncIndex);
    } finally {
      await other.close(); await client.close(); await agent.close(); await hub.close();
    }
  });

  it("blocks implicit-tab actions after clearing when removal of old DNR rules fails", async () => {
    const hub = await startTestHub({ hubEpoch: "epoch-1" });
    let fail = false;
    const tabs = [{ id: 2, url: "https://allowed.test/", title: "Allowed", active: true }];
    const actions: VtxRequest[] = [];
    const agent = await connectFakeAgent(hub.port, { browserId: "b", tabs,
      policyAckError: () => fail ? { code: VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE, message: "DNR failure" } : undefined,
      handle: (req) => { actions.push(req); return req.action === "tab.getInfo" || req.action === "tab.list" ? defaultResponse(req, tabs) : okResponse(req); },
    });
    const client = await connectClient(hub.port, { sessionId: "owner" });
    try {
      await client.request({ action: "domainPolicy.set", params: { policy: { allowedDomains: ["allowed.test"] } }, id: "set" });
      await client.request({ action: "dom.click", params: {}, tabId: 2, id: "own" });
      fail = true;
      await client.request({ action: "domainPolicy.set", params: { policy: null }, id: "clear" });
      const retry = await client.request({ action: "dom.click", params: { marker: "after-clear" }, id: "after-clear" });
      expect(retry.error).toBeDefined();
      expect(actions.some((r) => r.params?.marker === "after-clear")).toBe(false);
    } finally { await client.close(); await agent.close(); await hub.close(); }
  });

  it("does not forward retry after the old owner's DNR cleanup fails", async () => {
    const hub = await startTestHub({ hubEpoch: "epoch-1" });
    let failCleanup = false;
    const actions: VtxRequest[] = [];
    const tabs = [{ id: 2, url: "https://allowed.test/", title: "Allowed", active: true }];
    const agent = await connectFakeAgent(hub.port, {
      browserId: "browser-1", tabs,
      policyAckError: () => failCleanup ? { code: VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE, message: "DNR failure" } : undefined,
      handle: (req) => {
        actions.push(req);
        return req.action === "tab.getInfo" || req.action === "tab.list" ? defaultResponse(req, tabs) : okResponse(req);
      },
    });
    const first = await connectClient(hub.port, { sessionId: "owner" });
    const second = await connectClient(hub.port, { sessionId: "other" });
    try {
      await first.request({ action: "domainPolicy.set", params: { policy: { allowedDomains: ["allowed.test"] } }, id: "set" });
      await first.request({ action: "dom.click", params: {}, tabId: 2, id: "own" });
      failCleanup = true;
      const failed = await second.request({ action: "dom.click", params: { marker: "transfer" }, tabId: 2, id: "transfer" });
      expect(failed.error).toBeDefined();
      const retry = await second.request({ action: "dom.click", params: { marker: "retry" }, tabId: 2, id: "retry" });
      expect(retry.error).toBeDefined();
      expect(actions.some((r) => r.params?.marker === "retry")).toBe(false);
    } finally {
      await second.close(); await first.close(); await agent.close(); await hub.close();
    }
  });

  it("keeps policy revisions increasing when an agent reconnects to the same hub", async () => {
    const { hub, agent, client } = await setup();
    let reconnected: Awaited<ReturnType<typeof connectFakeAgent>> | undefined;
    try {
      await client.request({ action: "domainPolicy.set", params: { policy: { allowedDomains: ["allowed.test"] } }, id: "set" });
      await client.request({ action: "dom.click", params: {}, tabId: 2, id: "own" });
      const before = Math.max(...agent.messages.filter((m) => (m as VtxPolicySync).type === "policy-sync").map((m) => (m as VtxPolicySync).revision));
      await agent.close();
      await client.request({ action: "domainPolicy.set", params: { policy: null }, id: "clear" });
      reconnected = await connectFakeAgent(hub.port, { browserId: "browser-1" });
      const next = await reconnected.waitFor((m): m is VtxPolicySync => (m as VtxPolicySync)?.type === "policy-sync");
      expect(next.revision).toBeGreaterThan(before);
      expect(next.policies).toEqual([]);
    } finally { await client.close(); if (reconnected) await reconnected.close(); await hub.close(); }
  });

  it("pushes an empty sync when the policy session disconnects", async () => {
    const { hub, agent, client } = await setup();
    try {
      await client.request({
        action: "domainPolicy.set",
        params: { policy: { allowedDomains: ["allowed.test"] } },
        id: "set-policy",
      });
      await client.request({ action: "dom.click", params: {}, id: "claim", tabId: 2 });
      const priorRevision = Math.max(...agent.messages.filter((m) => (m as VtxPolicySync).type === "policy-sync").map((m) => (m as VtxPolicySync).revision));
      await client.close();
      const cleared = await agent.waitFor(
        (m): m is VtxPolicySync => typeof m === "object" && m !== null &&
          (m as { type?: unknown }).type === "policy-sync" &&
          (m as VtxPolicySync).revision > priorRevision &&
          Array.isArray((m as VtxPolicySync).policies) &&
          (m as VtxPolicySync).policies.length === 0,
      );
      expect(cleared.policies).toEqual([]);
    } finally {
      await agent.close();
      await hub.close();
    }
  });
});
