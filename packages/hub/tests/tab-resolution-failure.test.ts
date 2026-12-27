/**
 * Author: qingwa
 * Description: Verifies fail-closed behavior when hub tab resolution fails.
 */
import { afterEach, describe, expect, it } from "vitest";
import { VtxErrorCode, type VtxRequest, type VtxResponse } from "@vortex-browser/shared";
import {
  connectClient,
  connectFakeAgent,
  startTestHub,
  type FakeAgent,
  type TestClient,
} from "./helpers/harness.js";

describe("tab resolution failures", () => {
  let closeHub: (() => Promise<void>) | undefined;
  let agent: FakeAgent | undefined;
  let client: TestClient | undefined;

  afterEach(async () => {
    await client?.close();
    await agent?.close();
    await closeHub?.();
    client = undefined;
    agent = undefined;
    closeHub = undefined;
  });

  it.each(['empty', 'available', 'missing', 'rebound', 'lost-create'])('isolates old work during %s', async mode => {
    const started = await startTestHub();
    closeHub = started.close;
    const { port, hub } = started;
    const heal = mode === 'missing' || mode === 'rebound';
    const hold = mode === 'lost-create' ? 'tab.create' : heal ? 'dom.click' : 'tab.list';
    agent = await connectFakeAgent(port, { browserId: 'a', handle: req => req.action === hold
      ? new Promise<VtxResponse>(() => {}) : { id: req.id, action: req.action, result: heal ? [{ id: 7, url: 'https://a.test' }] : [] } });
    client = await connectClient(port, { sessionId: 'owner' });
    client.ws.send(JSON.stringify({ type: 'request', action: 'dom.click', id: 'old' }));
    const held = await agent.waitFor((m): m is VtxRequest => (m as VtxRequest).action === hold);
    if (mode === 'lost-create') {
      expect(forwarded(agent, 'tab.create')).toHaveLength(1);
      await agent.close();
      await client.waitFor((m): m is object => (m as {notice?:string}).notice === 'browser-lost');
      expect(hub.sessions.get('owner')!.buffer).toHaveLength(0);
      agent = await connectFakeAgent(port, { browserId: 'a', tabs: [] });
      const result = await client.waitFor((m): m is VtxResponse => (m as VtxResponse).id === 'old');
      expect(result.error?.message).toMatch(/创建.*未知/);
    } else {
      client = await connectClient(port, { sessionId: 'owner' });
      const b = mode === 'rebound' ? await connectFakeAgent(port, { browserId: 'b' }) : undefined;
      try {
        if (b) await client.request({ action: 'browser.select', id: 'switch', params: { browser: 'b' } });
        agent.ws.send(JSON.stringify({ type: 'response', id: held.id, action: hold,
          ...(heal ? { error: { code: 'TAB_NOT_FOUND', message: 'missing' } } : { result: mode === 'empty' ? [] : [{ id: 9, url: 'https://a.test' }] }) }));
        await client.request({ action: 'diagnostics.version', id: 'barrier' });
        expect(client.responses.some(r => r.id === 'old')).toBe(false);
        expect(hub.sessions.get('owner')!.currentTabId).toBe(heal && !b ? 7 : null);
        if (b) expect(forwarded(b, 'dom.click')).toHaveLength(0);
      } finally { await b?.close(); }
    }
    expect(forwarded(agent, 'tab.create')).toHaveLength(0);
    expect(forwarded(agent, 'dom.click')).toHaveLength(heal ? 1 : 0);
  });

  it("shares the default request deadline with a slow tab.list", async () => {
    const started = await startTestHub();
    closeHub = started.close;
    agent = await connectFakeAgent(started.port, {
      browserId: "browser-a",
      handle: async (request): Promise<VtxResponse> => {
        if (request.action === "tab.list") await delay(150);
        if (request.action === "tab.list") {
          return { action: request.action, id: request.id, result: agent?.tabs.slice() ?? [] };
        }
        return { action: request.action, id: request.id, result: { ok: true } };
      },
    });
    client = await connectClient(started.port, { sessionId: "session-a" });

    const response = await client.request({
      action: "page.navigate",
      params: { url: "https://target.test" },
      id: "slow-list",
    });

    expect(response.error).toBeUndefined();
    expect(forwarded(agent, "page.navigate")).toHaveLength(1);
    expect(forwarded(agent, "page.navigate")[0]).toMatchObject({
      tabId: 1,
      tabIdBackfilled: true,
    });
  });

  it("buffers a request when the browser disconnects during tab resolution", async () => {
    const started = await startTestHub();
    closeHub = started.close;
    agent = await connectFakeAgent(started.port, {
      browserId: "browser-a",
      handle: async (request): Promise<VtxResponse> => {
        if (request.action === "tab.list") {
          await agent?.close();
          return new Promise<VtxResponse>(() => {});
        }
        return { action: request.action, id: request.id, result: { ok: true } };
      },
    });
    client = await connectClient(started.port, { sessionId: "session-a" });

    const request: VtxRequest = {
      action: "page.navigate",
      params: { url: "https://target.test" },
      id: "buffer-after-drop",
    };
    client.ws.send(JSON.stringify({ ...request, type: "request" }));

    await client.waitFor((message): message is { type: "notice"; notice: string } =>
      typeof message === "object" && message !== null &&
      (message as { type?: unknown }).type === "notice" &&
      (message as { notice?: unknown }).notice === "browser-lost",
    );

    expect(client.responses).toHaveLength(0);
    expect(started.hub.sessions.get("session-a")?.buffer).toHaveLength(1);
    expect(started.hub.sessions.get("session-a")?.buffer[0]).toMatchObject({ request, browserId: 'browser-a', deadline: expect.any(Number) });
  });

  it("flushes a buffered request when the same browser returns within grace", async () => {
    const started = await startTestHub();
    closeHub = started.close;
    agent = await connectFakeAgent(started.port, {
      browserId: "browser-a",
      handle: async (request): Promise<VtxResponse> => {
        if (request.action === "tab.list") {
          await agent?.close();
          return new Promise<VtxResponse>(() => {});
        }
        return { action: request.action, id: request.id, result: { ok: true } };
      },
    });
    client = await connectClient(started.port, { sessionId: "session-a" });

    const buffered = client.request({
      action: "page.navigate",
      params: { url: "https://target.test" },
      id: "flush-after-restore",
    });
    await client.waitFor((message): message is { type: "notice"; notice: string } =>
      typeof message === "object" && message !== null &&
      (message as { type?: unknown }).type === "notice" &&
      (message as { notice?: unknown }).notice === "browser-lost",
    );

    const restored = await connectFakeAgent(started.port, { browserId: "browser-a" });
    agent = restored;
    await client.waitFor((message): message is { type: "notice"; notice: string } =>
      typeof message === "object" && message !== null &&
      (message as { type?: unknown }).type === "notice" &&
      (message as { notice?: unknown }).notice === "browser-restored",
    );

    await expect(buffered).resolves.toMatchObject({
      id: "flush-after-restore",
      result: { echo: { url: "https://target.test" } },
    });
  });

  it("fails closed when tab.list never responds", async () => {
    const warnings: Array<{ message: string; details: Record<string, unknown> }> = [];
    const started = await startTestHub({
      requestTimeoutMs: 40,
      onWarn: (message, details) => warnings.push({ message, details }),
    });
    closeHub = started.close;
    agent = await connectFakeAgent(started.port, {
      browserId: "browser-a",
      handle: (request): Promise<VtxResponse> => {
        if (request.action === "tab.list") return new Promise(() => {});
        return Promise.resolve({ action: request.action, id: request.id, result: { ok: true } });
      },
    });
    client = await connectClient(started.port, { sessionId: "session-a" });

    const response = await client.request({
      action: "page.navigate",
      params: { url: "https://target.test" },
      id: "missing-list",
    });

    expect(response.error).toMatchObject({ code: VtxErrorCode.TAB_NOT_FOUND });
    expect(response.error?.hint).toMatch(/hub.*tab.*resolution/i);
    expect(response.error?.context?.extras).toMatchObject({
      sessionId: "session-a",
      action: "page.navigate",
    });
    expect(String(response.error?.context?.extras?.reason)).toMatch(/timed out|timeout/i);
    expect(forwarded(agent, "page.navigate")).toHaveLength(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].message).toMatch(/tab resolution/i);
    expect(warnings[0].details).toMatchObject({
      sessionId: "session-a",
      action: "page.navigate",
    });
    expect(String(warnings[0].details.reason)).toMatch(/timed out|timeout/i);
  });

  it("fails closed when tab.list returns an agent error", async () => {
    const warnings: Array<{ message: string; details: Record<string, unknown> }> = [];
    const started = await startTestHub({
      onWarn: (message, details) => warnings.push({ message, details }),
    });
    closeHub = started.close;
    agent = await connectFakeAgent(started.port, {
      browserId: "browser-a",
      handle: (request): VtxResponse => {
        if (request.action === "tab.list") {
          return {
            action: request.action,
            id: request.id,
            error: { code: VtxErrorCode.INTERNAL_ERROR, message: "tab enumeration failed" },
          };
        }
        return { action: request.action, id: request.id, result: { ok: true } };
      },
    });
    client = await connectClient(started.port, { sessionId: "session-a" });

    const response = await client.request({
      action: "page.navigate",
      params: { url: "https://target.test" },
      id: "error-list",
    });

    expect(response.error).toMatchObject({ code: VtxErrorCode.TAB_NOT_FOUND });
    expect(response.error?.hint).toMatch(/hub.*tab.*resolution/i);
    expect(response.error?.context?.extras).toMatchObject({
      sessionId: "session-a",
      action: "page.navigate",
      reason: "tab enumeration failed",
    });
    expect(forwarded(agent, "page.navigate")).toHaveLength(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].details).toMatchObject({
      sessionId: "session-a",
      action: "page.navigate",
      reason: "tab enumeration failed",
    });
  });

  it("sends TAB_NOT_FOUND when the warning sink throws", async () => {
    const started = await startTestHub({
      onWarn: () => {
        throw new Error("warning sink failed");
      },
    });
    closeHub = started.close;
    agent = await connectFakeAgent(started.port, {
      browserId: "browser-a",
      handle: (request): VtxResponse => {
        if (request.action === "tab.list") {
          return {
            action: request.action,
            id: request.id,
            error: { code: VtxErrorCode.INTERNAL_ERROR, message: "tab enumeration failed" },
          };
        }
        return { action: request.action, id: request.id, result: { ok: true } };
      },
    });
    client = await connectClient(started.port, { sessionId: "session-a" });

    const request: VtxRequest = {
      action: "page.navigate",
      params: { url: "https://target.test" },
      id: "warning-sink-error",
    };
    client.ws.send(JSON.stringify({ ...request, type: "request" }));

    const response = await client.waitFor<VtxResponse>((message): message is VtxResponse =>
      typeof message === "object" && message !== null &&
      (message as { type?: unknown }).type === "response" &&
      (message as { id?: unknown }).id === request.id,
    );

    expect(response.error).toMatchObject({ code: VtxErrorCode.TAB_NOT_FOUND });
    expect(forwarded(agent, "page.navigate")).toHaveLength(0);
  });

  it("fails closed without sending tab resolution or business requests when the budget is zero", async () => {
    const started = await startTestHub({ requestTimeoutMs: 0, onWarn: () => {} });
    closeHub = started.close;
    agent = await connectFakeAgent(started.port, {
      browserId: "browser-a",
      handle: (request): VtxResponse => {
        if (request.action === "tab.list") {
          return { action: request.action, id: request.id, result: agent?.tabs.slice() ?? [] };
        }
        return { action: request.action, id: request.id, result: { ok: true } };
      },
    });
    client = await connectClient(started.port, { sessionId: "session-a" });

    const response = await client.request({
      action: "page.navigate",
      params: { url: "https://target.test" },
      id: "zero-budget",
    });

    expect(response.error).toMatchObject({ code: VtxErrorCode.TAB_NOT_FOUND });
    expect(forwarded(agent, "tab.list")).toHaveLength(0);
    expect(forwarded(agent, "page.navigate")).toHaveLength(0);
  });

  it("returns TIMEOUT without warning when an owned current tab is already available", async () => {
    const warnings: Array<{ message: string; details: Record<string, unknown> }> = [];
    const started = await startTestHub({
      requestTimeoutMs: 0,
      onWarn: (message, details) => warnings.push({ message, details }),
    });
    closeHub = started.close;
    agent = await connectFakeAgent(started.port, {
      browserId: "browser-a",
      handle: (request): VtxResponse => ({
        action: request.action,
        id: request.id,
        result: { ok: true },
      }),
    });
    client = await connectClient(started.port, { sessionId: "session-a" });

    const session = started.hub.sessions.get("session-a");
    const browser = started.hub.browsers.get("browser-a");
    if (!session || !browser) throw new Error("Test harness did not register session and browser");
    session.currentTabId = 1;
    session.ownedTabs.add(1);
    browser.tabOwner.set(1, "session-a");

    const response = await client.request({
      action: "page.navigate",
      params: { url: "https://target.test" },
      tabIdBackfilled: true,
      id: "owned-current-zero-budget",
    });

    expect(response.error).toMatchObject({ code: VtxErrorCode.TIMEOUT });
    expect(warnings).toHaveLength(0);
    expect(forwarded(agent, "tab.list")).toHaveLength(0);
    expect(forwarded(agent, "page.navigate")).toHaveLength(0);
  });

  it("returns TIMEOUT without forwarding an explicit-tab request when the budget is zero", async () => {
    const started = await startTestHub({ requestTimeoutMs: 0 });
    closeHub = started.close;
    agent = await connectFakeAgent(started.port, {
      browserId: "browser-a",
      handle: () => new Promise(() => {}),
    });
    client = await connectClient(started.port, { sessionId: "session-a" });

    const response = await client.request({
      action: "page.navigate",
      params: { url: "https://target.test" },
      tabId: 1,
      id: "explicit-zero-budget",
    });

    expect(response.error).toMatchObject({ code: VtxErrorCode.TIMEOUT });
    expect(forwarded(agent, "page.navigate")).toHaveLength(0);
  });
});

function forwarded(agent: FakeAgent, action: string): VtxRequest[] {
  return agent.messages.filter((message): message is VtxRequest =>
    typeof message === "object" && message !== null &&
    (message as { type?: unknown }).type === "request" &&
    (message as { action?: unknown }).action === action);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
