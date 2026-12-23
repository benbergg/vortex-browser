/**
 * Author: qingwa
 * Description: Verifies the hub wire compatibility gate across WS, HTTP, and browser-agent links.
 */
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { VTX_WIRE_MAX_VERSION, VTX_WIRE_MIN_VERSION, VTX_WIRE_VERSION_HEADER, VtxErrorCode } from "@vortex-browser/shared";
import {
  connectClient,
  connectFakeAgent,
  startTestHub,
  type FakeAgent,
  type TestClient,
} from "./helpers/harness.js";

describe("hub wire version gate", () => {
  let started: Awaited<ReturnType<typeof startTestHub>> | undefined;
  const clients: TestClient[] = [];
  const agents: FakeAgent[] = [];

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
    await Promise.all(agents.splice(0).map((agent) => agent.close()));
    await started?.close();
    started = undefined;
  });

  it("welcome advertises the supported range and compatible peers keep working", async () => {
    started = await startTestHub();
    const agent = await connectFakeAgent(started.port, { browserId: "browser-ok" });
    agents.push(agent);
    const client = await connectClient(started.port, { sessionId: "session-ok" });
    clients.push(client);

    expect(client.welcome.minWireVersion).toBe(VTX_WIRE_MIN_VERSION);
    expect(client.welcome.maxWireVersion).toBe(VTX_WIRE_MAX_VERSION);
    const response = await client.request({ action: "tab.list", params: {}, id: "ok-1" });
    expect(response.error).toBeUndefined();
  });

  it.each([1, 3])("rejects subsequent WS requests from a client with wireVersion %s", async (wireVersion) => {
    started = await startTestHub();
    const agent = await connectFakeAgent(started.port, { browserId: "browser-ws" });
    agents.push(agent);
    const client = await connectClient(started.port, { sessionId: `session-v${wireVersion}`, wireVersion });
    clients.push(client);

    expect(client.welcome.type).toBe("welcome");
    const response = await client.request({ action: "tab.list", params: {}, id: `bad-${wireVersion}` });
    expect(response.error?.code).toBe(VtxErrorCode.WIRE_VERSION_INCOMPATIBLE);
    expect(response.error?.message).toContain("supports 2-2");
    expect(response.error?.hint).toMatch(/retry the action/i);
    expect(agent.messages.filter((message: any) => message.type === "request")).toEqual([]);
  });

  it("closes a WS hello without wireVersion with 1008 and logs the rejection", async () => {
    const warnings: Array<{ message: string; details: object }> = [];
    started = await startTestHub({ onWarn: (message, details) => warnings.push({ message, details }) });
    const ws = new WebSocket(`ws://127.0.0.1:${started.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    ws.send(JSON.stringify({ type: "hello", role: "mcp", sessionId: "missing-version" }));
    const result = await closed;
    expect(result.code).toBe(1008);
    expect(warnings.some((entry) => entry.message === "ws hello rejected")).toBe(true);
  });

  it("rejects incompatible HTTP wire headers with 400 and accepts missing headers once with a warning", async () => {
    const warnings: Array<{ message: string; details: object }> = [];
    started = await startTestHub({ onWarn: (message, details) => warnings.push({ message, details }) });
    const agent = await connectFakeAgent(started.port, { browserId: "browser-http" });
    agents.push(agent);
    const url = `http://127.0.0.1:${started.port}/api/page/navigate`;

    for (const version of ["1", "3", "abc"]) {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-vortex-session": `http-bad-${version}`,
          [VTX_WIRE_VERSION_HEADER]: version,
        },
        body: JSON.stringify({ tabId: 1, url: "https://example.test" }),
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { error?: { code?: string; hint?: string; message?: string } };
      expect(body.error?.code).toBe(VtxErrorCode.WIRE_VERSION_INCOMPATIBLE);
      expect(body.error?.hint).toMatch(/supports 2-2/);
      expect(body.error?.hint).toMatch(/retry the action/i);
      expect(body.error?.message).toContain("HTTP client");
    }

    const legacy = async () => fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vortex-session": "http-legacy" },
      body: JSON.stringify({ tabId: 1, url: "https://example.test" }),
    });
    expect((await legacy()).status).toBe(200);
    expect((await legacy()).status).toBe(200);
    expect(warnings.filter((entry) => entry.message.includes("without wire version header"))).toHaveLength(1);

    const good = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-vortex-session": "http-good",
        [VTX_WIRE_VERSION_HEADER]: "2",
      },
      body: JSON.stringify({ tabId: 1, url: "https://example.test" }),
    });
    expect(good.status).toBe(200);
  });

  it.each([
    { name: "missing extension version", hello: { extensionWireVersion: undefined }, expectedServer: 2, expectedExtension: null },
    { name: "below-range extension", hello: { extensionWireVersion: 1 }, expectedServer: 2, expectedExtension: 1 },
    { name: "above-range server", hello: { serverWireVersion: 3 }, expectedServer: 3, expectedExtension: 2 },
  ])("flags and rejects an incompatible browser-agent ($name)", async ({ hello, expectedServer, expectedExtension }) => {
    started = await startTestHub();
    const agent = await connectFakeAgent(started.port, { browserId: "browser-bad", hello });
    agents.push(agent);

    const health = await (await fetch(`http://127.0.0.1:${started.port}/health`)).json() as {
      browsers: Array<Record<string, unknown>>;
    };
    const entry = health.browsers.find((browser) => browser.browserId === "browser-bad");
    expect(entry?.wireCompatible).toBe(false);
    expect(entry?.serverWireVersion).toBe(expectedServer);
    expect(entry?.extensionWireVersion).toBe(expectedExtension);

    const client = await connectClient(started.port, { sessionId: `session-bad-${expectedServer}-${expectedExtension}` });
    clients.push(client);
    expect(client.welcome.assignedBrowserId).toBeNull();
    const response = await client.request({ action: "tab.list", params: {}, id: "bad-browser" });
    expect(response.error?.code).toBe(VtxErrorCode.WIRE_VERSION_INCOMPATIBLE);
    expect(response.error?.hint).toMatch(/supports 2-2/);
    expect(response.error?.hint).toMatch(/retry the action/i);
    expect(agent.messages.filter((message: any) => message.type === "request")).toEqual([]);
  });

  it("re-evaluates wire compatibility on browser reconnect without caching the old verdict", async () => {
    started = await startTestHub();
    const first = await connectFakeAgent(started.port, { browserId: "browser-reconnect" });
    const client = await connectClient(started.port, { sessionId: "session-reconnect" });
    clients.push(client);
    expect(client.welcome.assignedBrowserId).toBe("browser-reconnect");
    await first.close();

    const replaced = await connectFakeAgent(started.port, {
      browserId: "browser-reconnect",
      hello: { extensionWireVersion: 1 },
    });
    agents.push(replaced);
    const health = await (await fetch(`http://127.0.0.1:${started.port}/health`)).json() as {
      browsers: Array<Record<string, unknown>>;
    };
    const entry = health.browsers.find((browser) => browser.browserId === "browser-reconnect");
    expect(entry?.wireCompatible).toBe(false);
    const response = await client.request({ action: "tab.list", params: {}, id: "reconnect-1" });
    expect(response.error?.code).toBe(VtxErrorCode.WIRE_VERSION_INCOMPATIBLE);
    expect(replaced.messages.filter((message: any) => message.type === "request")).toEqual([]);
  });

  it("does not allocate an incompatible browser when a compatible one is available", async () => {
    started = await startTestHub();
    const bad = await connectFakeAgent(started.port, {
      browserId: "browser-old",
      hello: { extensionWireVersion: 1 },
    });
    const good = await connectFakeAgent(started.port, { browserId: "browser-new" });
    agents.push(bad, good);
    const client = await connectClient(started.port, { sessionId: "session-pick" });
    clients.push(client);

    expect(client.welcome.assignedBrowserId).toBe("browser-new");
    const response = await client.request({ action: "tab.list", params: {}, id: "pick-1" });
    expect(response.error).toBeUndefined();
    expect(good.messages.some((message: any) => message.type === "request")).toBe(true);
    expect(bad.messages.filter((message: any) => message.type === "request")).toEqual([]);
  });
});
