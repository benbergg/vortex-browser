/**
 * WP1 真实 Chrome 用例：导航/iframe 替换/query/过期快照均拒绝旧 ref，SW 重启后 TTL 内可恢复。
 * 页面侧用真实 Chromium 执行，chrome.* 由 stubBrowserChrome 桥接；SW 重启用模块重置 + 持久化恢复模拟。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { stubBrowserChrome } from "./helpers/chromium-chrome.js";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH!);
let browser: any;

afterEach(async () => {
  await browser?.close();
  browser = undefined;
  vi.unstubAllGlobals();
});
afterAll(() => vi.unstubAllGlobals());

function installSessionStorage(): Map<string, unknown> {
  const data = new Map<string, unknown>();
  const session = {
    get: vi.fn(async (keys?: unknown) => {
      if (keys == null) return Object.fromEntries(data);
      if (typeof keys === "string") return data.has(keys) ? { [keys]: data.get(keys) } : {};
      if (Array.isArray(keys)) return Object.fromEntries(keys.filter((key) => data.has(key)).map((key) => [key, data.get(key)]));
      return {};
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(items)) data.set(key, value);
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) data.delete(key);
    }),
  };
  (globalThis as any).chrome.storage = { session };
  return data;
}

async function launchPage(html: string) {
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
  const page = await browser.newPage();
  await page.setContent(html);
  stubBrowserChrome(page);
  const storage = installSessionStorage();
  return { page, storage };
}

function firstSnapshotElement(entry: any, selectorPart: string): any {
  const element = entry.elements.find((item: any) => item.selector.includes(selectorPart));
  expect(element).toBeTruthy();
  return element;
}

describe("snapshot document identity in real Chromium", () => {
  it.each([
    (snapshotId: string, index: number) => ({ snapshotId, index }),
    (snapshotId: string, index: number) => ({ startSnapshotId: snapshotId, startIndex: index }),
    (snapshotId: string, index: number) => ({ endSnapshotId: snapshotId, endIndex: index }),
  ])("rejects a batch ref from a different tab before a real handler runs", async (argsForRef) => {
    await launchPage('<button id="btn">Old</button>');
    const { ActionRouter } = await import("../src/lib/router.js");
    const { registerObserveHandlers } = await import("../src/handlers/observe.js");
    const { registerDomHandlers } = await import("../src/handlers/dom.js");
    const { getSnapshotEntry } = await import("../src/lib/snapshot-store.js");
    const router = new ActionRouter();
    registerObserveHandlers(router, {} as any);
    registerDomHandlers(router, {} as any);
    const snapshot: any = await router.dispatch({ type: "tool_request", tool: "observe.snapshot", args: { includeAX: false }, requestId: "snapshot", tabId: 42 } as any);
    const entry = getSnapshotEntry(snapshot.result.snapshotId)!;
    const element = firstSnapshotElement(entry, "#btn");
    const outcome = await router.dispatch({ type: "tool_request", tool: "dom.click", args: argsForRef(snapshot.result.snapshotId, element.index), requestId: "batch-click", tabId: 43, batchId: "run-1" } as any);
    expect(outcome.error?.code).toBe("STALE_SNAPSHOT");
  });

  it("rejects an old ref after navigation even when the same selector exists in the new document", async () => {
    const { page } = await launchPage('<button id="btn">Old</button>');
    const { ActionRouter } = await import("../src/lib/router.js");
    const { registerObserveHandlers } = await import("../src/handlers/observe.js");
    const { registerDomHandlers } = await import("../src/handlers/dom.js");
    const { getSnapshotEntry } = await import("../src/lib/snapshot-store.js");
    const router = new ActionRouter();
    registerObserveHandlers(router, {} as any);
    registerDomHandlers(router, {} as any);
    const dispatch = (tool: string, args: object) =>
      router.dispatch({ type: "tool_request", tool, args, requestId: "browser-snapshot", tabId: 42 } as any);

    const snapshot: any = await dispatch("observe.snapshot", { includeAX: false });
    expect(snapshot.error).toBeUndefined();
    const entry = getSnapshotEntry(snapshot.result.snapshotId)!;
    const element = firstSnapshotElement(entry, "#btn");
    expect(element.documentId).toBeTruthy();

    const before: any = await dispatch("dom.query", { snapshotId: snapshot.result.snapshotId, index: element.index });
    expect(before.error).toBeUndefined();
    expect(before.result?.text).toBe("Old");

    await page.goto("data:text/html,<button id='btn'>New</button>");
    const after: any = await dispatch("dom.query", { snapshotId: snapshot.result.snapshotId, index: element.index });
    expect(after.error?.code).toBe("STALE_SNAPSHOT");
    expect(after.error?.message).toMatch(/Page changed/);
  });

  it("rejects an old ref after its iframe is replaced by a new document", async () => {
    const { page } = await launchPage('<iframe id="f" srcdoc="<button id=\'btn\'>Old</button>"></iframe>');
    const frame = page.frameLocator("#f");
    await frame.locator("#btn").waitFor();
    const { ActionRouter } = await import("../src/lib/router.js");
    const { registerObserveHandlers } = await import("../src/handlers/observe.js");
    const { registerDomHandlers } = await import("../src/handlers/dom.js");
    const { getSnapshotEntry } = await import("../src/lib/snapshot-store.js");
    const router = new ActionRouter();
    registerObserveHandlers(router, {} as any);
    registerDomHandlers(router, {} as any);
    const dispatch = (tool: string, args: object) =>
      router.dispatch({ type: "tool_request", tool, args, requestId: "browser-snapshot-frame", tabId: 42 } as any);

    const snapshot: any = await dispatch("observe.snapshot", { includeAX: false, frames: "all" });
    expect(snapshot.error).toBeUndefined();
    const entry = getSnapshotEntry(snapshot.result.snapshotId)!;
    const element = firstSnapshotElement(entry, "#btn");
    expect(element.frameId ?? 0).not.toBe(0);
    expect(element.documentId).toBeTruthy();

    const before: any = await dispatch("dom.query", { snapshotId: snapshot.result.snapshotId, index: element.index });
    expect(before.error).toBeUndefined();
    expect(before.result?.text).toBe("Old");

    await page.evaluate(() => {
      const old = document.getElementById("f")!;
      const next = document.createElement("iframe");
      next.id = "f";
      next.srcdoc = "<button id='btn'>New</button>";
      old.replaceWith(next);
    });
    await page.frameLocator("#f").locator("#btn").waitFor();

    const after: any = await dispatch("dom.query", { snapshotId: snapshot.result.snapshotId, index: element.index });
    expect(after.error?.code).toBe("STALE_SNAPSHOT");
  });

  it("rejects a query ref after navigation even when validation would find the same selector", async () => {
    const { page } = await launchPage('<main><button id="btn" class="save">Old</button></main>');
    const { ActionRouter } = await import("../src/lib/router.js");
    const { registerQueryHandlers } = await import("../src/handlers/query.js");
    const { registerDomHandlers } = await import("../src/handlers/dom.js");
    const { getSnapshotEntry } = await import("../src/lib/snapshot-store.js");
    const router = new ActionRouter();
    registerQueryHandlers(router);
    registerDomHandlers(router, {} as any);
    const dispatch = (tool: string, args: object) =>
      router.dispatch({ type: "tool_request", tool, args, requestId: "browser-snapshot-query", tabId: 42 } as any);

    const queried: any = await dispatch("query.queryPage", { mode: "elements", pattern: "button.save" });
    expect(queried.error).toBeUndefined();
    expect(queried.result.snapshotId).toBeTruthy();
    const entry = getSnapshotEntry(queried.result.snapshotId)!;
    expect(entry.elements[0].documentId).toBeTruthy();

    await page.goto("data:text/html,<main><button id='btn' class='save'>New</button></main>");
    const after: any = await dispatch("dom.query", { snapshotId: queried.result.snapshotId, index: entry.elements[0].index });
    expect(after.error?.code).toBe("STALE_SNAPSHOT");
  });

  it("still rejects an ordinary expired snapshot that was not garbage collected", async () => {
    const { page } = await launchPage('<button id="btn">Stay</button>');
    const { ActionRouter } = await import("../src/lib/router.js");
    const { registerObserveHandlers } = await import("../src/handlers/observe.js");
    const { registerDomHandlers } = await import("../src/handlers/dom.js");
    const { getSnapshotEntry, setSnapshot } = await import("../src/lib/snapshot-store.js");
    const router = new ActionRouter();
    registerObserveHandlers(router, {} as any);
    registerDomHandlers(router, {} as any);
    const dispatch = (tool: string, args: object) =>
      router.dispatch({ type: "tool_request", tool, args, requestId: "browser-snapshot-ttl", tabId: 42 } as any);

    const snapshot: any = await dispatch("observe.snapshot", { includeAX: false });
    expect(snapshot.error).toBeUndefined();
    const entry = getSnapshotEntry(snapshot.result.snapshotId)!;
    const element = firstSnapshotElement(entry, "#btn");
    expect(element.documentId).toBeTruthy();
    const expiredId = "snap_browser_expired";
    setSnapshot(expiredId, { ...entry, capturedAt: Date.now() - 61_000 });

    const after: any = await dispatch("dom.query", { snapshotId: expiredId, index: element.index });
    expect(after.error?.code).toBe("STALE_SNAPSHOT");
    expect(page).toBeTruthy();
  });

  it("resolves an in-TTL ref after a simulated service worker restart via persisted storage", async () => {
    vi.resetModules();
    const { ActionRouter } = await import("../src/lib/router.js");
    const { registerObserveHandlers } = await import("../src/handlers/observe.js");
    const { registerDomHandlers } = await import("../src/handlers/dom.js");
    const store = await import("../src/lib/snapshot-store.js");
    const { page, storage } = await launchPage('<button id="btn">Restored</button>');
    const router = new ActionRouter();
    registerObserveHandlers(router, {} as any);
    registerDomHandlers(router, {} as any);
    const dispatch = (tool: string, args: object) =>
      router.dispatch({ type: "tool_request", tool, args, requestId: "browser-snapshot-sw", tabId: 42 } as any);

    const snapshot: any = await dispatch("observe.snapshot", { includeAX: false });
    expect(snapshot.error).toBeUndefined();
    const snapshotId = snapshot.result.snapshotId as string;
    const entry = store.getSnapshotEntry(snapshotId)!;
    const element = firstSnapshotElement(entry, "#btn");
    expect(element.documentId).toBeTruthy();

    await store.flushSnapshotPersistence();
    expect(storage.has(`vtx:snap:${snapshotId}`)).toBe(true);

    vi.resetModules();
    const freshRouter = new (await import("../src/lib/router.js")).ActionRouter();
    const freshObserve = (await import("../src/handlers/observe.js")).registerObserveHandlers;
    const freshDom = (await import("../src/handlers/dom.js")).registerDomHandlers;
    const freshStore = await import("../src/lib/snapshot-store.js");
    expect(freshStore.getSnapshotEntry(snapshotId)).toBeUndefined();
    freshObserve(freshRouter, {} as any);
    freshDom(freshRouter, {} as any);

    const after: any = await freshRouter.dispatch({
      type: "tool_request", tool: "dom.query",
      args: { snapshotId, index: element.index },
      requestId: "browser-snapshot-sw-after", tabId: 42,
    } as any);
    expect(after.error).toBeUndefined();
    expect(after.result?.text).toBe("Restored");
    expect(page).toBeTruthy();
  });
});
