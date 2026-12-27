/**
 * Author: qingwa
 * Description: Verifies browser grace-period restore and failover behavior.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectClient, connectFakeAgent, startTestHub, type FakeAgent, type TestClient } from "./helpers/harness.js";

describe("browser down and up", () => {
  let closeHub: (() => Promise<void>) | undefined;
  let agent: FakeAgent;
  let client: TestClient;
  let hub: Awaited<ReturnType<typeof startTestHub>>["hub"];
  let port: number;

  beforeEach(async () => {
    const started = await startTestHub();
    hub = started.hub;
    port = started.port;
    closeHub = started.close;
    agent = await connectFakeAgent(port, { browserId: "browser-a" });
    client = await connectClient(port, { sessionId: "session-a" });
    await client.request({ action: "tab.create", id: "create-a" });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await client?.close();
    await agent?.close();
    await closeHub?.();
    closeHub = undefined;
  });

  it("restores the same browser and flushes buffered work within grace", async () => {
    await agent.close();
    await client.waitFor((message): message is { type: "notice"; notice: string } =>
      typeof message === "object" && message !== null &&
      (message as { notice?: unknown }).notice === "browser-lost",
    );
    const buffered = client.request({ action: "buffered.action", id: "buffered-1" });
    const restored = await connectFakeAgent(port, { browserId: "browser-a" });
    agent = restored;

    await client.waitFor((message): message is { type: "notice"; notice: string } =>
      typeof message === "object" && message !== null &&
      (message as { notice?: unknown }).notice === "browser-restored",
    );
    await expect(buffered).resolves.toMatchObject({ id: "buffered-1", result: { echo: null } });
    expect(restored.messages.filter(m => (m as { action?: string }).action === 'buffered.action')).toHaveLength(1);
    expect(hub.sessions.get("session-a")).toMatchObject({ browserId: "browser-a", currentTabId: 2 });
    expect(hub.sessions.get("session-a")?.ownedTabs.has(2)).toBe(true);
    expect(hub.browsers.get("browser-a")?.tabOwner.get(2)).toBe("session-a");
  });

  it('reports uncertainty for a dispatched action and never queues it on disconnect', async () => {
    agent.ws.removeAllListeners('message');
    const received: string[] = [];
    agent.ws.on('message', data => {
      const frame = JSON.parse(data.toString());
      if (frame.type === 'request') {
        received.push(frame.action);
        agent.ws.close();
      }
    });
    const reply = await client.request({ action: 'dom.click', id: 'sent', tabId: 2 });
    expect(reply.error).toMatchObject({ code: 'EXTENSION_NOT_CONNECTED', message: expect.stringContaining('结果未知'), hint: expect.stringContaining('核对') });
    expect(received).toEqual(['dom.click']);
    expect(hub.pending.size).toBe(0);
    expect(hub.sessions.get('session-a')!.buffer).toHaveLength(0);
    agent = await connectFakeAgent(port, { browserId: 'browser-a' });
    await client.request({ action: 'diagnostics.version', id: 'next' });
    expect(agent.messages).not.toContainEqual(expect.objectContaining({ action: 'dom.click' }));
    expect(client.responses.filter(r => r.id === 'sent')).toHaveLength(1);
  });

  it.each(['deadline', 'grace', 'rebind', 'wire', 'short'])('keeps original queue constraints: %s', async mode => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await agent.close();
    await client.waitFor((m): m is object => (m as {notice?:string}).notice === 'browser-lost');
    const session = hub.sessions.get('session-a')!;
    const until = session.rebindUntil - Date.now();
    const old = client.request({ action: 'old.action', id: 'old', tabId: 2,
      timeoutMs: mode === 'deadline' ? until : mode === 'short' ? 50 : until + 5000 });
    const fresh = mode === 'short' ? client.request({ action: 'fresh.action', id: 'fresh', tabId: 2, timeoutMs: 4000 }) : null;
    await client.request({ action: 'browser.list', id: 'barrier' });
    expect(session.buffer).toHaveLength(fresh ? 2 : 1);
    if (mode === 'short') await vi.advanceTimersByTimeAsync(50);
    if (mode === 'deadline') vi.setSystemTime(session.rebindUntil);
    if (mode === 'grace' || mode === 'rebind') {
      agent = await connectFakeAgent(port, { browserId: 'browser-b' });
      if (mode === 'grace') await vi.advanceTimersByTimeAsync(until);
      else await client.request({ action: 'browser.select', id: 'switch', params: { browser: 'browser-b' } });
    } else {
      agent = await connectFakeAgent(port, { browserId: 'browser-a', hello: mode === 'wire' ? { extensionWireVersion: 99 } : {} });
    }
    expect(session.buffer).toHaveLength(0);
    expect((await old).error?.code).toBe(mode === 'deadline' || fresh ? 'TIMEOUT' : mode === 'wire' ? 'WIRE_VERSION_INCOMPATIBLE' : 'EXTENSION_NOT_CONNECTED');
    if (fresh) expect((await fresh).error).toBeUndefined();
    if (mode !== 'wire') expect((await client.request({ action: 'new.action', id: 'new', tabId: 2 })).error).toBeUndefined();
    expect(agent.messages).not.toContainEqual(expect.objectContaining({ action: 'old.action' }));
    expect(client.responses.filter(r => r.id === 'old')).toHaveLength(1);
  });

  it.each(['replace', 'expire'])('checks source and budget after dequeue and policy ACK: %s', async mode => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await client.request({ action: 'domainPolicy.set', params: { policy: { allowedDomains: ['allowed.test'] } }, id: 'set' });
    await agent.close();
    await client.waitFor((m): m is object => (m as { notice?: string }).notice === 'browser-lost');
    client.ws.send(JSON.stringify({ type: 'request', action: 'diagnostics.version', id: 'old', timeoutMs: 2000 }));
    await client.request({ action: 'browser.list', id: 'barrier' });
    const session = hub.sessions.get('session-a')!;
    expect(session.buffer).toHaveLength(1);
    agent = await connectFakeAgent(port, { browserId: 'browser-a', autoPolicyAck: false });
    const sync = await agent.waitFor((m): m is { epoch: string; revision: number } => (m as { type?: string }).type === 'policy-sync');
    expect(session.buffer).toHaveLength(0);
    if (mode === 'replace') client = await connectClient(port, { sessionId: 'session-a' });
    else vi.setSystemTime(Date.now() + 2000);
    agent.ws.send(JSON.stringify({ type: 'policy-ack', epoch: sync.epoch, revision: sync.revision }));
    await client.request({ action: 'diagnostics.version', id: 'next' });
    expect(agent.messages.filter(m => (m as { action?: string }).action === 'diagnostics.version')).toHaveLength(1);
    const prior = client.responses.filter(r => r.id === 'old');
    if (mode === 'replace') expect(prior).toHaveLength(0);
    else expect(prior.map(r => r.error?.code)).toEqual(['TIMEOUT']);
  });

  it("clears tab ownership after grace and assigns a replacement browser", async () => {
    vi.useFakeTimers();
    await agent.close();
    await client.waitFor((message): message is { type: "notice"; notice: string } =>
      typeof message === "object" && message !== null &&
      (message as { notice?: unknown }).notice === "browser-lost",
    );
    vi.setSystemTime(Date.now() + 15_001);
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();

    expect(hub.sessions.get("session-a")).toMatchObject({ browserId: null, currentTabId: null });
    expect(hub.sessions.get("session-a")?.ownedTabs.size).toBe(0);
    const replacement = await connectFakeAgent(port, { browserId: "browser-b" });
    agent = replacement;
    await client.waitFor((message): message is { type: "notice"; notice: string } =>
      typeof message === "object" && message !== null &&
      (message as { notice?: unknown }).notice === "browser-assigned",
    );
    expect(hub.sessions.get("session-a")?.browserId).toBe("browser-b");
  });
});
