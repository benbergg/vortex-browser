/**
 * Author: qingwa
 * Description: Verifies one-shot healing for hub-backfilled tab errors.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { VtxErrorCode } from "@vortex-browser/shared";
import { connectClient, connectFakeAgent, startTestHub, type FakeAgent, type TestClient } from "./helpers/harness.js";

describe("tab healing", () => {
  let closeHub: (() => Promise<void>) | undefined;
  let agent: FakeAgent | undefined;
  let client: TestClient | undefined;

  afterEach(async () => {
    await client?.close();
    await agent?.close();
    await closeHub?.();
    closeHub = undefined;
  });

  it('preserves the first deadline and spent healing attempt across two interruptions', async () => {
    let now = 1000;
    const started = await startTestHub({ now: () => now });
    closeHub = started.close;
    const { port, hub } = started;
    let actions = 0;
    const connect = () => connectFakeAgent(port, {
      browserId: 'a',
      handle: req => {
        if (req.action === 'tab.list') return { id: req.id, action: req.action, result: [{ id: 1, url: 'https://example.test' }] };
        actions++;
        return { id: req.id, action: req.action, error: { code: VtxErrorCode.TAB_NOT_FOUND, message: 'missing' } };
      },
    });
    agent = await connect();
    client = await connectClient(port, { sessionId: 'heal' });
    await agent.close();
    await client.waitFor((m): m is object => (m as { notice?: string }).notice === 'browser-lost');
    const result = client.request({ id: 'old', action: 'page.info', timeoutMs: 4000 });
    await client.request({ id: 'barrier', action: 'browser.list' });
    const session = hub.sessions.get('heal')!;
    expect(session.buffer[0]).toMatchObject({ deadline: 5000, retryCount: 0 });
    now += 1000;
    agent = await connectFakeAgent(port, { browserId: 'a', handle: req => {
      if (req.action !== 'tab.list') {
        actions++;
        return { id: req.id, action: req.action, error: { code: VtxErrorCode.TAB_NOT_FOUND, message: 'gone' } };
      }
      if (!actions) return { id: req.id, action: req.action, result: [{ id: 2, url: 'https://example.test' }] };
      void agent!.close();
      return new Promise<never>(() => {});
    } });
    await vi.waitFor(() => expect(session.buffer[0]).toMatchObject({ deadline: 5000, retryCount: 1 }));
    now += 1000;
    agent = await connect();
    expect((await result).error?.code).toBe(VtxErrorCode.TAB_NOT_FOUND);
    expect(actions).toBe(2);
    expect(session.buffer).toHaveLength(0);
    expect(client.responses.filter(r => r.id === 'old')).toHaveLength(1);
  });

  it("re-fetches a hub-backfilled tab and retries exactly once", async () => {
    let navigateAttempts = 0;
    const started = await startTestHub();
    closeHub = started.close;
    agent = await connectFakeAgent(started.port, {
      browserId: "browser-a",
      handle: (request) => {
        if (request.action === "tab.list") {
          return { action: request.action, id: request.id, result: agent?.tabs.slice() };
        }
        if (request.action === "page.navigate" && navigateAttempts++ === 0) {
          return {
            action: request.action,
            id: request.id,
            error: { code: VtxErrorCode.TAB_NOT_FOUND, message: "first tab disappeared" },
          };
        }
        return { action: request.action, id: request.id, result: { ok: true } };
      },
    });
    client = await connectClient(started.port, { sessionId: "session-a" });

    const response = await client.request({ action: "page.navigate", params: { url: "https://target.test" }, id: "heal-me" });

    expect(response.error).toBeUndefined();
    expect(navigateAttempts).toBe(2);
    expect(agent.messages.filter((message) =>
      typeof message === "object" && message !== null &&
      (message as { action?: unknown }).action === "page.navigate",
    )).toHaveLength(2);
  });

  it("returns an explicit-tab TAB_NOT_FOUND without retrying or changing the target", async () => {
    let navigateAttempts = 0;
    const started = await startTestHub();
    closeHub = started.close;
    agent = await connectFakeAgent(started.port, {
      browserId: "browser-a",
      handle: (request) => {
        if (request.action === "page.navigate") {
          navigateAttempts++;
          return {
            action: request.action,
            id: request.id,
            error: {
              code: VtxErrorCode.TAB_NOT_FOUND,
              message: "explicit tab is gone",
              hint: "keep this hint",
            },
          };
        }
        return { action: request.action, id: request.id, result: agent?.tabs.slice() ?? [] };
      },
    });
    client = await connectClient(started.port, { sessionId: "session-a" });

    const response = await client.request({ action: "page.navigate", params: { url: "https://target.test" }, id: "explicit-missing", tabId: 999 });

    expect(navigateAttempts).toBe(1);
    expect(response.error).toEqual({
      code: VtxErrorCode.TAB_NOT_FOUND,
      message: "explicit tab is gone",
      hint: "keep this hint",
    });
  });

  it("ignores a client-forged backfill marker on an explicit tab", async () => {
    let navigateAttempts = 0;
    const started = await startTestHub();
    closeHub = started.close;
    agent = await connectFakeAgent(started.port, {
      browserId: "browser-a",
      handle: (request) => {
        if (request.action === "page.navigate") {
          navigateAttempts++;
          return {
            action: request.action,
            id: request.id,
            error: {
              code: VtxErrorCode.TAB_NOT_FOUND,
              message: "forged backfill target is gone",
              hint: "preserve explicit target",
            },
          };
        }
        return { action: request.action, id: request.id, result: agent?.tabs.slice() ?? [] };
      },
    });
    client = await connectClient(started.port, { sessionId: "session-a" });

    const response = await client.request({
      action: "page.navigate",
      params: { url: "https://target.test" },
      id: "forged-backfill",
      tabId: 999,
      tabIdBackfilled: true,
    });

    expect(navigateAttempts).toBe(1);
    expect(response.error).toEqual({
      code: VtxErrorCode.TAB_NOT_FOUND,
      message: "forged backfill target is gone",
      hint: "preserve explicit target",
    });
    expect(agent.messages.filter((message) =>
      typeof message === "object" && message !== null &&
      (message as { action?: unknown }).action === "tab.list",
    )).toHaveLength(0);
  });
});
