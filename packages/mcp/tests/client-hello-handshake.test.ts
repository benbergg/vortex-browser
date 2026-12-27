import { describe, it, expect, afterEach, vi } from "vitest";
import { WebSocketServer, WebSocket as WS } from "ws";
import type { AddressInfo } from "node:net";
import { errorConformanceCases } from "../../shared/tests/conformance/error-cases.js";

/**
 * 真 import client.ts + 真 WS 对端。
 *
 * 不用手写替身:替身发不发 hello 由测试作者决定,而缺陷恰恰是生产代码不发 hello,
 * 替身永远咬不到（tests/client.test.ts 那份复制粘贴的 isTransient 就是前车之鉴）。
 */
interface Harness {
  port: number;
  frames: Record<string, unknown>[];
  close(): Promise<void>;
}

let harness: Harness | null = null;

async function startFakeHub(opts: {
  sendWelcome?: boolean;
  welcome?: (hello: Record<string, unknown>) => Record<string, unknown>;
  welcomeDelayMs?: number;
  closeOnRequest?: boolean;
  dropHellos?: number;
  delayFirst?: number;
  response?: (request: Record<string, unknown>) => Record<string, unknown>;
} = {}): Promise<Harness> {
  const sendWelcome = opts.sendWelcome ?? true;
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/ws" });
  const frames: Record<string, unknown>[] = [];
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));

  wss.on("connection", (ws: WS) => {
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as Record<string, unknown>;
      frames.push(msg);
      if (msg.type === "hello") {
        if (frames.length <= (opts.dropHellos ?? 0)) { ws.close(); return; }
        if (sendWelcome) {
          const welcome = opts.welcome?.(msg) ?? {
            type: "welcome", wireVersion: 2, hubVersion: "test", sessionId: msg.sessionId,
          };
          if (opts.welcomeDelayMs) setTimeout(() => ws.send(JSON.stringify(welcome)), opts.welcomeDelayMs);
          else ws.send(JSON.stringify(welcome));
        }
        return;
      }
      // 非 hello 帧一律当请求应答，让 client 的调用能 resolve
      if (opts.closeOnRequest && frames.length === 2) { ws.close(); return; }
      if (opts.delayFirst && frames.length === 2) {
        setTimeout(() => ws.send(JSON.stringify({ id: msg.id, success: true })), opts.delayFirst);
        return;
      }
      ws.send(JSON.stringify(opts.response?.(msg) ?? { id: msg.id, success: true, data: { ok: true } }));
    });
  });

  const port = (wss.address() as AddressInfo).port;
  return {
    port,
    frames,
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => resolve());
      }),
  };
}

async function loadClient() {
  vi.resetModules();
  return await import("../src/client.js");
}

afterEach(async () => {
  await harness?.close();
  harness = null;
  vi.unstubAllEnvs();
});

describe("MCP client ↔ hub 握手", () => {
  it.each([1, 2])('drops %i hellos before dispatch', async (dropHellos) => {
    harness = await startFakeHub({ dropHellos });
    const { sendRequest } = await loadClient();
    const result = sendRequest('dom.click', {}, harness.port);
    if (dropHellos === 1) await expect(result).resolves.toMatchObject({ success: true });
    else await expect(result).rejects.toThrow(/未发/);
    expect(harness.frames.filter(f => f.type === 'hello')).toHaveLength(2);
    expect(harness.frames.filter(f => f.type === 'request')).toHaveLength(2 - dropHellos);
  });

  it.each([true, false])('does not replay after dispatch (close=%s)', async (closeOnRequest) => {
    harness = await startFakeHub({ closeOnRequest, delayFirst: 5100 });
    const { sendRequest } = await loadClient();
    const error = await sendRequest('dom.click', {}, harness.port, 1, 1).catch(e => e);
    await new Promise(r => setTimeout(r, 650));
    expect(harness.frames.filter(f => f.action === 'dom.click')).toHaveLength(1);
    expect(error.message).toMatch(/结果未知.*核对/);
    await expect(sendRequest('tab.list', {}, harness.port)).resolves.toMatchObject({ success: true });
  }, 9000);

  it("does not send an aborted request after a delayed handshake", async () => {
    harness = await startFakeHub({ welcomeDelayMs: 100 });
    const { sendRequest } = await loadClient();
    const controller = new AbortController();
    const request = sendRequest("dom.click", {}, harness.port, undefined, undefined, controller.signal);
    setTimeout(() => controller.abort(new Error("batch timed out")), 20);
    await expect(request).rejects.toThrow("batch timed out");
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(harness.frames.filter((frame) => frame.type === "request")).toHaveLength(0);
  });

  it('cleans up a synchronous send failure without reconnecting', async () => {
    harness = await startFakeHub();
    const { sendRequest } = await loadClient();
    await sendRequest('tab.list', {}, harness.port);
    const send = vi.spyOn(WS.prototype, 'send').mockImplementationOnce(() => { throw new Error('Connection closed'); });
    try {
      await expect(sendRequest('dom.click', {}, harness.port)).rejects.toThrow(/结果未知/);
      expect(send).toHaveBeenCalledTimes(1);
    } finally { send.mockRestore(); }
    await expect(sendRequest('tab.list', {}, harness.port)).resolves.toMatchObject({ success: true });
  });

  it("transmits a batch scope on the actual hub request", async () => {
    harness = await startFakeHub();
    const { sendRequest } = await loadClient();
    const controller = new AbortController();
    await sendRequest("dom.click", {}, harness.port, 7, undefined, controller.signal, "batch-r1");
    expect(harness.frames.find((frame) => frame.type === "request")).toMatchObject({ action: "dom.click", tabId: 7, batchId: "batch-r1" });
  });

  it("does not retry a cancelable action after its connection closes", async () => {
    harness = await startFakeHub({ closeOnRequest: true });
    const { sendRequest } = await loadClient();
    const controller = new AbortController();
    await expect(sendRequest("dom.click", {}, harness.port, undefined, undefined, controller.signal)).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(harness.frames.filter((frame) => frame.type === "request")).toHaveLength(1);
  });

  it.each(errorConformanceCases)("preserves the shared $name error payload", async ({ error }) => {
    harness = await startFakeHub({ response: (request) => ({ type: "response", id: request.id, action: request.action, error }) });
    const { sendRequest } = await loadClient();
    const response = await sendRequest("dom.click", {}, harness.port);
    expect(response.error).toEqual(error);
  });

  it("第一帧必须是 hello,而不是请求", async () => {
    harness = await startFakeHub();
    const { sendRequest } = await loadClient();

    await sendRequest("tab.list", {}, harness.port);

    expect(harness.frames.length).toBeGreaterThanOrEqual(2);
    expect(harness.frames[0].type).toBe("hello");
  });

  it("hello 带 role=mcp、wireVersion 与非空 sessionId", async () => {
    harness = await startFakeHub();
    const { sendRequest } = await loadClient();

    await sendRequest("tab.list", {}, harness.port);

    const hello = harness.frames[0];
    expect(hello.role).toBe("mcp");
    expect(hello.wireVersion).toBe(2);
    expect(typeof hello.sessionId).toBe("string");
    expect((hello.sessionId as string).length).toBeGreaterThan(0);
  });

  it("请求帧带上与 hello 相同的 sessionId", async () => {
    harness = await startFakeHub();
    const { sendRequest } = await loadClient();

    await sendRequest("tab.list", {}, harness.port);

    const hello = harness.frames[0];
    // 先钉死 hello 真的存在且 sessionId 非空,否则 undefined === undefined 会假绿
    expect(hello.type).toBe("hello");
    expect(hello.sessionId).toBeTruthy();

    const req = harness.frames.find((f) => f.action === "tab.list");
    expect(req).toBeDefined();
    expect(req!.sessionId).toBe(hello.sessionId);
  });

  it("welcome 的兼容区间不包含客户端版本时抛可读错误", async () => {
    harness = await startFakeHub({
      welcome: (hello) => ({
        type: "welcome",
        wireVersion: 3,
        minWireVersion: 3,
        maxWireVersion: 3,
        hubVersion: "test",
        sessionId: hello.sessionId,
      }),
    });
    const { sendRequest } = await loadClient();

    const error = await sendRequest("tab.list", {}, harness.port).catch((value) => value);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Wire protocol incompatible/);
    expect((error as Error).message).toContain("client wire version 2");
    expect(harness.frames.map(f => f.type)).toEqual(['hello']);
    expect((error as Error).message).toContain("3-3");
    expect((error as Error).message).toMatch(/Update and restart/);
  });

  it("welcome 带兼容区间且包含客户端版本时正常握手", async () => {
    harness = await startFakeHub({
      welcome: (hello) => ({
        type: "welcome",
        wireVersion: 2,
        minWireVersion: 2,
        maxWireVersion: 2,
        hubVersion: "test",
        sessionId: hello.sessionId,
      }),
    });
    const { sendRequest } = await loadClient();

    const res = await sendRequest("tab.list", {}, harness.port);
    expect(res.success).toBe(true);
  });

  it("同一进程内多次调用只握手一次", async () => {
    harness = await startFakeHub();
    const { sendRequest } = await loadClient();

    await sendRequest("tab.list", {}, harness.port);
    await sendRequest("tab.list", {}, harness.port);

    expect(harness.frames.filter((f) => f.type === "hello")).toHaveLength(1);
  });

  it("hub 不回 welcome 时降级放行,不把调用永久卡死", async () => {
    harness = await startFakeHub({ sendWelcome: false });
    const { sendRequest } = await loadClient();

    const res = await sendRequest("tab.list", {}, harness.port, undefined, 20000);

    expect(res.success).toBe(true);
    expect(harness.frames[0].type).toBe("hello");
  }, 20000);

  it("hello 带上 VORTEX_BROWSER 指定的 preferBrowser", async () => {
    vi.stubEnv("VORTEX_BROWSER", "edge");
    vi.resetModules();
    harness = await startFakeHub();
    const { sendRequest } = await import("../src/client.js");
    await sendRequest("tab.list", {}, harness.port);

    expect(harness.frames[0]).toMatchObject({ type: "hello", preferBrowser: "edge" });
  });

  it("VORTEX_BROWSER 为空白时不带 preferBrowser", async () => {
    vi.stubEnv("VORTEX_BROWSER", "   ");
    vi.resetModules();
    harness = await startFakeHub();
    const { sendRequest } = await import("../src/client.js");
    await sendRequest("tab.list", {}, harness.port);

    expect(harness.frames[0]).not.toHaveProperty("preferBrowser");
  });
});
