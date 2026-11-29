import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { ActionRouter } from "../src/lib/router.js";
import { registerObserveHandlers } from "../src/handlers/observe.js";
import { stubDocumentChrome } from "./helpers/document-chrome.js";

vi.mock("../src/handlers/observe-js-listener.js", () => ({ markListenerElements: vi.fn().mockResolvedValue({ mechanism: "domDebugger" }) }));
afterEach(() => vi.unstubAllGlobals());

async function scan(liAttrs = "", child = '<a href="/x" aria-label="target">target</a>', liHeight = 0, childVisibility = true) {
  const dom = new JSDOM(`<!doctype html><body><ul aria-label="list"><li aria-label="item" ${liAttrs}>${child}</li></ul></body>`, { url: "https://x/", pretendToBeVisual: true, runScripts: "outside-only" });
  const win = dom.window as any;
  for (const name of ["window", "document", "HTMLElement", "HTMLInputElement", "HTMLAnchorElement", "Element", "Node", "ShadowRoot", "DocumentFragment", "SVGElement", "NodeFilter", "Text", "Comment", "location"]) vi.stubGlobal(name, name === "window" ? win : win[name]);
  vi.stubGlobal("getComputedStyle", win.getComputedStyle.bind(win));
  vi.stubGlobal("CSS", { escape: (v: string) => v });
  win.Element.prototype.getBoundingClientRect = function () {
    const height = this.tagName === "LI" ? liHeight : this.hasAttribute("data-zero") ? 0 : 30;
    return { x: 10, y: 20, width: 80, height, top: 20, left: 10, right: 90, bottom: 20 + height };
  };
  win.Element.prototype.checkVisibility = function () { return !this.hasAttribute("data-invisible") && (this.tagName !== "A" || childVisibility); };
  Object.defineProperty(win.document, "elementFromPoint", { value: () => null });
  stubDocumentChrome([{ frameId: 0, parentFrameId: -1, dom }]);
  const router = new ActionRouter();
  registerObserveHandlers(router, { enableDomain: vi.fn().mockResolvedValue(undefined), sendCommand: vi.fn().mockResolvedValue({ nodes: [], root: { children: [] } }) } as any);
  const response: any = await router.dispatch({ type: "tool_request", tool: "observe.snapshot", args: { format: "full", scope: "full", filter: "all", includeAX: true }, requestId: "list", tabId: 42 });
  expect(response.error).toBeUndefined();
  return response.result.elements as any[];
}
const named = (elements: any[], name: string) => elements.find((e) => e.name === name || e.attrs?.["aria-label"] === name);
const parent = (elements: any[], element: any) => elements.find((e) => e.index === element.parentIndex);

describe("zero size listitem collection", () => {
  it("retains a zero-height listitem with a visible direct link and its parent chain", async () => {
    const elements = await scan();
    const link = named(elements, "target");
    const item = named(elements, "item");
    expect(item).toMatchObject({ role: "listitem" });
    expect(parent(elements, link)).toBe(item);
    expect(parent(elements, item)).toMatchObject({ role: "list", attrs: { "aria-label": "list" } });
  });
  it.each(["hidden", "collapse"])("rejects a direct child with visibility %s", async (visibility) => {
    expect(named(await scan("", `<a href="/x" style="visibility:${visibility}">target</a>`), "item")).toBeUndefined();
  });
  it("rejects a child failing checkVisibility", async () => {
    expect(named(await scan("", undefined, 0, false), "item")).toBeUndefined();
  });
  it.each(["button", "none", "presentation"])("does not treat explicit role %s as a listitem", async (role) => {
    expect(named(await scan(`role="${role}"`), "item")).toBeUndefined();
  });
  it.each(["", '<span data-zero>empty</span>'])("rejects a listitem without a rendered direct child", async (child) => {
    expect(named(await scan("", child), "item")).toBeUndefined();
  });
  it("collapses an uncollected decorative wrapper", async () => {
    const elements = await scan("", '<div><a href="/x" aria-label="target">target</a></div>', 30);
    expect(parent(elements, named(elements, "target"))).toBe(named(elements, "item"));
  });
  it("retains an ordinary nonzero listitem", async () => {
    expect(named(await scan("", undefined, 30), "item")).toMatchObject({ role: "listitem" });
  });
  it.each(['inert', 'style="visibility:hidden"', 'data-invisible'])("preserves parent filter %s", async (attrs) => {
    expect(named(await scan(attrs), "item")).toBeUndefined();
  });
});
