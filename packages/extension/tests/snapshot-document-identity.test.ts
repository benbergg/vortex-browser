import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import type { NmRequest } from "@vortex-browser/shared";
import { VtxErrorCode } from "@vortex-browser/shared";
import { ActionRouter } from "../src/lib/router.js";
import { registerObserveHandlers } from "../src/handlers/observe.js";
import { stubDocumentChrome } from "./helpers/document-chrome.js";
import { getSnapshotEntry } from "../src/lib/snapshot-store.js";

function setup(html: string) {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, {
    url: "https://x/", pretendToBeVisual: true, runScripts: "outside-only",
  });
  const win = dom.window as any;
  for (const name of [
    "window", "document", "HTMLElement", "HTMLInputElement", "HTMLAnchorElement",
    "Element", "Node", "ShadowRoot", "DocumentFragment", "SVGElement", "NodeFilter", "Text", "Comment", "location",
  ]) {
    vi.stubGlobal(name, name === "window" ? win : win[name]);
  }
  vi.stubGlobal("getComputedStyle", win.getComputedStyle.bind(win));
  vi.stubGlobal("CSS", { escape: (v: string) => v });
  win.Element.prototype.getBoundingClientRect = () => ({ x: 10, y: 20, width: 80, height: 30, top: 20, left: 10, right: 90, bottom: 50 });
  Object.defineProperty(win.document, "elementFromPoint", { value: () => null });
  const frames = stubDocumentChrome([{ frameId: 0, parentFrameId: -1, dom }]);
  const router = new ActionRouter();
  registerObserveHandlers(router);
  const handler = vi.fn().mockResolvedValue({ ok: true });
  router.register("test.act", handler);
  const observe = (args: Record<string, unknown> = {}, tabId = 42) => router.dispatch({
    type: "tool_request", tool: "observe.snapshot", args, requestId: "doc-ident", tabId,
  } as NmRequest);
  const act = (args: Record<string, unknown>, tabId = 42) => router.dispatch({
    type: "tool_request", tool: "test.act", args, requestId: "doc-ident-act", tabId,
  } as NmRequest);
  return { observe, act, handler, frames };
}

afterEach(() => vi.unstubAllGlobals());

describe("observe snapshot document identity", () => {
  const html = '<button id="save">Save</button><input aria-label="Name" />';

  it("records captured documentId on elements and frame documents", async () => {
    const { observe, frames } = setup(html);
    const res: any = await observe({ filter: "all" });
    expect(res.error).toBeUndefined();
    const entry = getSnapshotEntry(res.result.snapshotId);
    expect(entry).toBeDefined();
    const docId = frames.frames[0].documentId;
    expect(entry!.documents?.[0]).toBe(docId);
    expect(entry!.elements.length).toBeGreaterThan(0);
    for (const element of entry!.elements) expect(element.documentId).toBe(docId);
  });

  it("accepts an observe-produced ref while the document is unchanged", async () => {
    const { observe, act, handler } = setup(html);
    const res: any = await observe({ filter: "all" });
    const entry = getSnapshotEntry(res.result.snapshotId)!;
    const ref = entry.elements[0];
    const outcome = await act({ index: ref.index, snapshotId: res.result.snapshotId });
    expect(outcome.error).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("rejects the old ref with STALE_SNAPSHOT after the tab navigates to a new document with the same selector", async () => {
    const { observe, act, handler, frames } = setup(html);
    const res: any = await observe({ filter: "all" });
    const entry = getSnapshotEntry(res.result.snapshotId)!;
    const ref = entry.elements[0];

    // 同一 tab/frame、同一 selector，但文档已被替换（stub 在下一次注入时按新 documentId 校验）
    frames.frames[0].documentId = "doc-after-navigation";

    const outcome = await act({ index: ref.index, snapshotId: res.result.snapshotId });
    expect(outcome.error?.code).toBe(VtxErrorCode.STALE_SNAPSHOT);
    expect(outcome.error?.message).toMatch(/Page changed/);
    expect(handler).not.toHaveBeenCalled();
  });
});
