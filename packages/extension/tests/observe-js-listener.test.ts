/**
 * TDD 测试集：getEventListeners 真值交互**发现**层（任务 T3，2026-06-14 重设计 + live 验证）
 *
 * 定位：pre-scan CDP DOMDebugger.getEventListeners 给纯 addEventListener 点击元素打
 * data-vtx-listener，scan 当入池信号 → DISCOVER 漏网 vanilla/jQuery div。
 *
 * 机制（live 实测唯一可用）：DOMDebugger.getEventListeners(document, depth:-1, pierce:true)
 * → 筛点击类 backendNodeId → DOM.getDocument → push → 页侧条件标记。
 * CommandLineAPI getEventListeners 经 chrome.debugger 不暴露（typeof undefined），已移除。
 *
 * 测试覆盖：
 *   1. DOMDebugger 一次拿监听器 → 仅点击类 backendNodeId 被 push + 标记
 *   2. getEventListeners 用 depth:-1 + pierce:true；页侧标记用 LISTENER_MARK_ATTR
 *   3. push **前**必调 DOM.getDocument（否则 "Document needs to be requested first"）
 *   4. 空 / 全非点击类监听器 → count 0
 *   5. CDP 抛错 / 无 document objectId → count 0 + mechanism=error（召回零回退）
 *   6. 常量 JS_LISTENER_ELEMENT_CAP / LISTENER_MARK_ATTR 存在
 *   7. 渲染层 [listener] 标记（listenerInteractive → 输出）
 */

import { describe, it, expect, vi } from "vitest";
import {
  markListenerElements as discoverListeners,
  JS_LISTENER_ELEMENT_CAP,
  LISTENER_MARK_ATTR,
  DROPZONE_MARK_ATTR,
} from "../src/handlers/observe-js-listener.js";
import { renderObserveTree } from "../../mcp/src/lib/observe-render.js";

// Routing/count unit tests use a confirmed request; realm-level ownership is
// exercised separately in observe-listener-ownership.test.ts.
const markListenerElements = (dbg: Parameters<typeof discoverListeners>[0], tabId: number, deadline = Infinity) =>
  discoverListeners(dbg, tabId, deadline, undefined, [{ frameId: 0, documentId: "unit-document", epoch: "unit-epoch", order: 1, token: "unit-token", deadline: Number.isFinite(deadline) ? deadline : Number.MAX_SAFE_INTEGER }]);

// --- 工具函数 ---

interface DbgConfig {
  /** DOMDebugger.getEventListeners 返回的监听器数组 */
  listeners?: Array<{ type?: string; backendNodeId?: number }>;
  /** pushNodesByBackendIdsToFrontend 返回的 nodeIds */
  nodeIds?: number[];
  /** 在指定 method 上抛错 */
  throwOn?: string;
  /** Runtime.evaluate("document") 不返回 objectId(模拟取 document 失败) */
  noDocObjectId?: boolean;
}

/** 构造按 method/params 分派的 DebuggerManager mock,按序记录每次 sendCommand。 */
function makeDbg(config: DbgConfig): {
  enableDomain: ReturnType<typeof vi.fn>;
  sendCommand: ReturnType<typeof vi.fn>;
  attach: ReturnType<typeof vi.fn>;
  calls: Array<{ method: string; params: any }>;
} {
  const calls: Array<{ method: string; params: any }> = [];
  const sendCommand = vi.fn().mockImplementation((_tabId: number, method: string, params: any) => {
    calls.push({ method, params });
    if (config.throwOn && method === config.throwOn) throw new Error("CDP error");
    if (method === "Runtime.evaluate") {
      if (params?.expression === "document") {
        return Promise.resolve({ result: config.noDocObjectId ? {} : { objectId: "doc-oid" } });
      }
      return Promise.resolve({ result: { value: null } });
    }
    if (method === "DOMDebugger.getEventListeners") {
      return Promise.resolve({ listeners: config.listeners ?? [] });
    }
    if (method === "DOM.resolveNode") return Promise.resolve({ object: { objectId: String(params.nodeId) } });
    if (method === "Runtime.callFunctionOn") return Promise.resolve({ result: { value: true } });
    if (method === "DOM.getDocument") {
      return Promise.resolve({ root: { nodeId: 1 } });
    }
    if (method === "DOM.pushNodesByBackendIdsToFrontend") {
      // config.nodeIds 显式提供时用之(legacy 单 push 测试);否则 echo 入参 backendNodeIds
      // 作 nodeIds(支持 click+dropzone 两次 push 各自返回对应节点)。
      return Promise.resolve({ nodeIds: config.nodeIds ?? params?.backendNodeIds ?? [] });
    }
    return Promise.resolve({});
  });
  const attach = vi.fn().mockResolvedValue(undefined);
  const enableDomain = vi.fn().mockResolvedValue(undefined);
  return { enableDomain, sendCommand, attach, calls };
}

// ---- DOMDebugger 发现路径 ----

describe("markListenerElements · DOMDebugger 发现", () => {
  it("does not write a listener marker when the renderer executes after the deadline", async () => {
    const dbg = makeDbg({ listeners: [{ type: "click", backendNodeId: 7 }], nodeIds: [70] });
    const original = dbg.sendCommand.getMockImplementation()!;
    const node = { setAttribute: vi.fn() };
    let now = 100;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    dbg.sendCommand.mockImplementation(async (tabId: number, method: string, params: any) => {
      if (method === "DOM.resolveNode") return { object: { objectId: "node-70" } };
      if (method === "DOM.setAttributeValue" || method === "Runtime.callFunctionOn") {
        entered(); await gate;
        if (method === "DOM.setAttributeValue") node.setAttribute(params.name, params.value);
        else {
          const fn = new Function(`return (${params.functionDeclaration})`)();
          return { result: { value: fn.apply(node, params.arguments.map((arg: any) => arg.value)) } };
        }
        return {};
      }
      return original(tabId, method, params);
    });
    try {
      const pending = markListenerElements(dbg as any, 1, 200);
      await waiting;
      now = 200;
      release();
      const result = await pending;
      expect(node.setAttribute).not.toHaveBeenCalled();
      expect(result.count).toBe(0);
      expect(result.mechanism).not.toBe("domDebugger");
    } finally { clock.mockRestore(); }
  });

  it("有界并行处理节点，单个标记失败不丢后续节点并释放全部对象", async () => {
    const ids = Array.from({ length: 41 }, (_, i) => i + 1);
    const dbg = makeDbg({ listeners: ids.map(backendNodeId => ({ type: "click", backendNodeId })) });
    const original = dbg.sendCommand.getMockImplementation()!;
    let active = 0;
    let peak = 0;
    dbg.sendCommand.mockImplementation(async (tabId: number, method: string, params: any) => {
      if (method === "DOM.resolveNode") peak = Math.max(peak, ++active);
      if (method === "Runtime.callFunctionOn" && params.objectId === "2") throw new Error("detached");
      if (method === "Runtime.releaseObject" && params.objectId !== "doc-oid") active--;
      return original(tabId, method, params);
    });
    expect(await markListenerElements(dbg as any, 1)).toEqual({ count: 40, dropzoneCount: 0, mechanism: "error" });
    expect(peak).toBe(16);
    const released = dbg.calls.filter(c => c.method === "Runtime.releaseObject").map(c => c.params.objectId);
    expect(released.sort()).toEqual([...ids.map(String), "doc-oid"].sort());
  });

  it("首批 resolve 期间到期：不再标记或派发后续批次，仍释放在途对象", async () => {
    const ids = Array.from({ length: 41 }, (_, i) => i + 1);
    const dbg = makeDbg({ listeners: ids.map(backendNodeId => ({ type: "click", backendNodeId })) });
    const original = dbg.sendCommand.getMockImplementation()!;
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    dbg.sendCommand.mockImplementation(async (tabId: number, method: string, params: any) => {
      const result = await original(tabId, method, params);
      if (method === "DOM.resolveNode") clock.mockReturnValue(200);
      return result;
    });
    try {
      expect(await markListenerElements(dbg as any, 1, 200)).toEqual({ count: 0, dropzoneCount: 0, mechanism: "timeout" });
      const batch = ids.slice(0, 16);
      expect(dbg.calls.filter(c => c.method === "DOM.resolveNode").map(c => c.params.nodeId)).toEqual(batch);
      expect(dbg.calls.some(c => c.method === "Runtime.callFunctionOn")).toBe(false);
      const released = dbg.calls.filter(c => c.method === "Runtime.releaseObject").map(c => c.params.objectId);
      expect(released.sort()).toEqual([...batch.map(String), "doc-oid"].sort());
    } finally { clock.mockRestore(); }
  });

  it("一次拿监听器,仅点击类 backendNodeId 被 push + 标记", async () => {
    const dbg = makeDbg({
      listeners: [
        { type: "click", backendNodeId: 11 },
        { type: "mouseover", backendNodeId: 12 }, // 非点击类,忽略
        { type: "pointerup", backendNodeId: 13 },
      ],
      nodeIds: [101, 103],
    });
    const res = await markListenerElements(dbg as any, 1);
    expect(res.mechanism).toBe("domDebugger");
    expect(res.count).toBe(2); // 两个节点均成功标记
    // 仅点击类 backendNodeId(11,13)进入 push,非点击类 12 被滤掉
    const pushCall = dbg.calls.find((c) => c.method === "DOM.pushNodesByBackendIdsToFrontend");
    expect(pushCall!.params.backendNodeIds.sort()).toEqual([11, 13]);
  });

  it("getEventListeners 用 depth:-1 + pierce:true;页侧标记用 LISTENER_MARK_ATTR", async () => {
    const dbg = makeDbg({ listeners: [{ type: "click", backendNodeId: 7 }], nodeIds: [70] });
    await markListenerElements(dbg as any, 1);
    const leCall = dbg.calls.find((c) => c.method === "DOMDebugger.getEventListeners");
    expect(leCall!.params.depth).toBe(-1);
    expect(leCall!.params.pierce).toBe(true);
    const setCall = dbg.calls.find((c) => c.method === "Runtime.callFunctionOn");
    expect(setCall!.params.arguments[0].value).toBe(LISTENER_MARK_ATTR);
    expect(setCall!.params.arguments[3].value[0]).toMatchObject({ documentId: "unit-document", token: "unit-token" });
  });

  it("push **前**必调 DOM.getDocument(满足「文档须先请求」前置)", async () => {
    const dbg = makeDbg({ listeners: [{ type: "click", backendNodeId: 7 }], nodeIds: [70] });
    await markListenerElements(dbg as any, 1);
    const order = dbg.calls.map((c) => c.method);
    const getDocIdx = order.indexOf("DOM.getDocument");
    const pushIdx = order.indexOf("DOM.pushNodesByBackendIdsToFrontend");
    expect(getDocIdx).toBeGreaterThanOrEqual(0);
    expect(pushIdx).toBeGreaterThan(getDocIdx); // getDocument 在 push 之前
  });

  it("空监听器 → count 0,且不触发 getDocument/push", async () => {
    const dbg = makeDbg({ listeners: [] });
    const res = await markListenerElements(dbg as any, 1);
    expect(res.mechanism).toBe("domDebugger");
    expect(res.count).toBe(0);
    expect(dbg.calls.some((c) => c.method === "DOM.getDocument")).toBe(false);
  });

  it("仅非点击类监听器 → count 0(全滤掉)", async () => {
    const dbg = makeDbg({
      listeners: [
        { type: "mouseover", backendNodeId: 1 },
        { type: "focus", backendNodeId: 2 },
      ],
    });
    const res = await markListenerElements(dbg as any, 1);
    expect(res.count).toBe(0);
  });
});

// ---- 召回零回退 ----

describe("markListenerElements · 召回零回退", () => {
  it("无 document objectId → count 0 + mechanism=error", async () => {
    const dbg = makeDbg({ noDocObjectId: true });
    const res = await markListenerElements(dbg as any, 1);
    expect(res.count).toBe(0);
    expect(res.mechanism).toBe("error");
  });

  it("getEventListeners 抛错 → count 0 + error,不抛", async () => {
    const dbg = makeDbg({ throwOn: "DOMDebugger.getEventListeners" });
    const res = await markListenerElements(dbg as any, 1);
    expect(res.count).toBe(0);
    expect(res.mechanism).toBe("error");
  });

  it("从不返回 commandLineAPI 机制(该路径已移除)", async () => {
    const dbg = makeDbg({ listeners: [{ type: "click", backendNodeId: 7 }], nodeIds: [70] });
    const res = await markListenerElements(dbg as any, 1);
    expect(res.mechanism).not.toBe("commandLineAPI");
  });

  it("JS_LISTENER_ELEMENT_CAP 为正整数(参考 browser-use ~10000)", () => {
    expect(JS_LISTENER_ELEMENT_CAP).toBeGreaterThan(0);
    expect(Number.isInteger(JS_LISTENER_ELEMENT_CAP)).toBe(true);
  });

  it("LISTENER_MARK_ATTR 是 data-vtx-listener", () => {
    expect(LISTENER_MARK_ATTR).toBe("data-vtx-listener");
  });
});

// ---- 投放区(drop target)发现 ----

describe("markListenerElements · dropzone 发现", () => {
  it("drop/dragover 监听 → 打 data-vtx-dropzone(同节点去重计 1)", async () => {
    const dbg = makeDbg({
      listeners: [
        { type: "drop", backendNodeId: 5 },
        { type: "dragover", backendNodeId: 5 }, // 同节点,Set 去重
        { type: "dragenter", backendNodeId: 5 },
      ],
    });
    const res = await markListenerElements(dbg as any, 1);
    expect(res.mechanism).toBe("domDebugger");
    expect(res.dropzoneCount).toBe(1);
    expect(res.count).toBe(0); // 无点击类
    const setCall = dbg.calls.find((c) => c.method === "Runtime.callFunctionOn");
    expect(setCall!.params.arguments[0].value).toBe(DROPZONE_MARK_ATTR);
  });

  it("DROPZONE_MARK_ATTR 是 data-vtx-dropzone", () => {
    expect(DROPZONE_MARK_ATTR).toBe("data-vtx-dropzone");
  });

  it("拖源信号 dragstart/drag/dragend 不算投放区(它们是拖源,由 draggable 召回)", async () => {
    const dbg = makeDbg({
      listeners: [
        { type: "dragstart", backendNodeId: 9 },
        { type: "drag", backendNodeId: 9 },
        { type: "dragend", backendNodeId: 9 },
      ],
    });
    const res = await markListenerElements(dbg as any, 1);
    expect(res.dropzoneCount).toBe(0);
    expect(res.count).toBe(0);
  });

  it("点击 + 投放区共存 → 各打各属性,两次 push 互不污染", async () => {
    const dbg = makeDbg({
      listeners: [
        { type: "click", backendNodeId: 11 },
        { type: "drop", backendNodeId: 22 },
      ],
      // 不设 nodeIds → mock echo 入参,使 click push 返 [11]、drop push 返 [22]
    });
    const res = await markListenerElements(dbg as any, 1);
    expect(res.count).toBe(1);
    expect(res.dropzoneCount).toBe(1);
    const setCalls = dbg.calls.filter((c) => c.method === "Runtime.callFunctionOn");
    const listenerSet = setCalls.find((c) => c.params.arguments[0].value === LISTENER_MARK_ATTR);
    const dropzoneSet = setCalls.find((c) => c.params.arguments[0].value === DROPZONE_MARK_ATTR);
    expect(listenerSet!.params.objectId).toBe("11");
    expect(dropzoneSet!.params.objectId).toBe("22");
  });

  it("点击集先 push(保序,不破坏既有点击断言)", async () => {
    const dbg = makeDbg({
      listeners: [
        { type: "drop", backendNodeId: 22 },
        { type: "click", backendNodeId: 11 },
      ],
    });
    await markListenerElements(dbg as any, 1);
    const pushes = dbg.calls.filter((c) => c.method === "DOM.pushNodesByBackendIdsToFrontend");
    expect(pushes[0].params.backendNodeIds).toEqual([11]); // 首个 push 为点击集
    expect(pushes[1].params.backendNodeIds).toEqual([22]);
  });

  it("无任何监听器 → dropzoneCount 0,不触发 getDocument", async () => {
    const dbg = makeDbg({ listeners: [] });
    const res = await markListenerElements(dbg as any, 1);
    expect(res.dropzoneCount).toBe(0);
    expect(dbg.calls.some((c) => c.method === "DOM.getDocument")).toBe(false);
  });

  it("CDP 抛错 → dropzoneCount 0 + error(召回零回退)", async () => {
    const dbg = makeDbg({ throwOn: "DOMDebugger.getEventListeners" });
    const res = await markListenerElements(dbg as any, 1);
    expect(res.dropzoneCount).toBe(0);
    expect(res.mechanism).toBe("error");
  });
});

// ---- 渲染层 [dropzone] 标记 ----

describe("observe-render [dropzone] 标记", () => {
  it("dropzoneInteractive=true → 渲染输出含 [dropzone]", () => {
    const data = {
      snapshotId: "s1",
      url: "https://example.com",
      elements: [
        { index: 0, tag: "div", role: "div", name: "Drop files here", frameId: 0, dropzoneInteractive: true },
      ],
    };
    const out = renderObserveTree(data as any, null);
    expect(out).toContain("[dropzone]");
  });

  it("无 dropzoneInteractive → 不含 [dropzone]", () => {
    const data = {
      snapshotId: "s1",
      url: "https://example.com",
      elements: [{ index: 0, tag: "button", role: "button", name: "提交", frameId: 0 }],
    };
    const out = renderObserveTree(data as any, null);
    expect(out).not.toContain("[dropzone]");
  });

  it("listener + dropzone 正交共存 → 同时含 [listener] 和 [dropzone]", () => {
    const data = {
      snapshotId: "s1",
      url: "https://example.com",
      elements: [
        {
          index: 0,
          tag: "div",
          role: "div",
          name: "可点亦可投放",
          frameId: 0,
          listenerInteractive: true,
          dropzoneInteractive: true,
        },
      ],
    };
    const out = renderObserveTree(data as any, null);
    expect(out).toContain("[listener]");
    expect(out).toContain("[dropzone]");
  });
});

// ---- 渲染层 [listener] 标记(未变,回归保护)----

describe("observe-render [listener] 标记", () => {
  it("renders listener discovery errors as degraded", () => {
    const out = renderObserveTree({
      snapshotId: "s", url: "https://example.com", elements: [],
      meta: { degraded: { listenerDiscovery: "error" } },
    } as any, null);
    expect(out).toContain("listener discovery failed");
    expect(out).toContain("results are partial");
  });

  it("listenerInteractive=true → 渲染输出含 [listener]", () => {
    const data = {
      snapshotId: "s1",
      url: "https://example.com",
      elements: [
        { index: 0, tag: "div", role: "div", name: "自定义按钮", frameId: 0, listenerInteractive: true },
      ],
    };
    const out = renderObserveTree(data as any, null);
    expect(out).toContain("[listener]");
  });

  it("reactClickable=true 且 listenerInteractive=true → 同时含 [cursor=pointer] 和 [listener]", () => {
    const data = {
      snapshotId: "s1",
      url: "https://example.com",
      elements: [
        {
          index: 0,
          tag: "div",
          role: "div",
          name: "React 按钮",
          frameId: 0,
          reactClickable: true as const,
          listenerInteractive: true,
        },
      ],
    };
    const out = renderObserveTree(data as any, null);
    expect(out).toContain("[cursor=pointer]");
    expect(out).toContain("[listener]");
  });

  it("无 listenerInteractive → 不含 [listener]", () => {
    const data = {
      snapshotId: "s1",
      url: "https://example.com",
      elements: [{ index: 0, tag: "button", role: "button", name: "提交", frameId: 0 }],
    };
    const out = renderObserveTree(data as any, null);
    expect(out).not.toContain("[listener]");
  });
});
