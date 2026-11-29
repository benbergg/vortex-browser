import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { ActionRouter } from "../src/lib/router.js";
import { registerObserveHandlers } from "../src/handlers/observe.js";
import { computeAXOverlay, applyOverlay } from "../src/handlers/observe-ax-overlay.js";
import { stubDocumentChrome } from "./helpers/document-chrome.js";
vi.mock("../src/handlers/observe-js-listener.js", () => ({ markListenerElements: vi.fn().mockResolvedValue({ mechanism: "domDebugger" }) }));
afterEach(() => vi.unstubAllGlobals());
const prop = (name: string, value: unknown) => ({name, value: {value}});
const node = (properties: ReturnType<typeof prop>[]) => ({nodeId:"n", role:{value:"button"}, properties});
const el = {backendId:1, role:"button", name:"test"};
describe("AX live properties", () => {
  it.each(["polite", "assertive", "off"])("keeps live=%s", live => {
    expect(computeAXOverlay(el,node([prop("live",live)])).state).toEqual({live});
  });
  it.each([true,false])("keeps atomic=%s", atomic => {
    expect(computeAXOverlay(el,node([prop("atomic",atomic)])).state).toEqual({atomic});
  });
  it.each([["additions","additions"],["  additions  text ","additions text"],["removals","removals"],["all","all"]])("normalizes relevant %s", (raw, relevant) => {
    expect(computeAXOverlay(el,node([prop("relevant",raw)])).state).toEqual({relevant});
  });
  it("does not create keys for missing or invalid values", () => {
    for (const properties of [[],[prop("live","bad"),prop("atomic","false"),prop("relevant","all text")],[prop("live",false),prop("atomic",0),prop("relevant",1)]]) {
      expect(computeAXOverlay(el,node(properties)).state).toBeUndefined();
    }
  });
  it.each([false,true])("merges AX over existing state masked=%s", maskedContent => {
    const els: any[] = [{role:"button",name:"test",maskedContent,state:{live:"assertive",atomic:true,relevant:"text"}}];
    const n=node([prop("live","off"),prop("atomic",false),prop("relevant","additions text")]);
    applyOverlay(els,new Map([[0,1]]),new Map([[1,n]]),new Map());
    expect(els[0].state).toEqual({live:"off",atomic:false,relevant:"additions text"});
    applyOverlay(els,new Map([[0,1]]),new Map([[1,node([prop("live","invalid")])]]),new Map());
    expect(els[0].state.live).toBe("off");
  });
});
describe("observe.snapshot real injection and overlay", () => {
  const BACKEND: Record<string, number> = {
    h1: 501, li: 502, ti2: 503, h2: 504, h3: 505, maskedHeading: 506, maskedButton: 507, toggle: 508,
  };

  async function setup(axNodes: () => any[]) {
    const dom = new JSDOM(`<!doctype html><body>
      <h1 id="h1" tabindex="0">R6 Heading One</h1>
      <ul><li id="li" tabindex="0">R6 List Item</li></ul>
      <div role="tree">
        <div role="treeitem" id="ti1" aria-expanded="true">
          <button id="toggle" class="ant-tree-switcher" aria-label="R6 Toggle">v</button>
          R6 Tree Root
          <div role="group">
            <div role="treeitem" id="ti2" tabindex="0">R6 Tree Child</div>
          </div>
        </div>
      </div>
      <h2 id="h2" tabindex="0" aria-level="3">R6 Dom Level Three</h2>
      <h3 id="h3" tabindex="0" aria-level="0">R6 Dom Level Zero</h3>
      <div id="maskedHeading" role="listitem" tabindex="0" data-mask="1" aria-level="0" aria-label="R6 Masked Heading">R6 Masked Heading</div>
      <button id="maskedButton" data-mask="1" aria-label="R6 Masked Button">R6 Masked Button</button>
    </body>`, { url: "https://x/", pretendToBeVisual: true, runScripts: "outside-only" });
    const win = dom.window as any;
    for (const name of ["window", "document", "HTMLElement", "HTMLInputElement", "HTMLAnchorElement", "Element", "Node", "ShadowRoot", "DocumentFragment", "SVGElement", "NodeFilter", "Text", "Comment", "location"]) {
      vi.stubGlobal(name, name === "window" ? win : win[name]);
    }
    // **页面上下文**里的 getComputedStyle:注入体在 win 内执行,须改 win 自身的
    // getComputedStyle(只对 data-mask="1" 的元素把 -webkit-text-security 设成 disc)。
    const origGCS = win.getComputedStyle.bind(win);
    win.getComputedStyle = (el: any, pseudo?: string) => {
      const style = origGCS(el, pseudo);
      if (el?.getAttribute?.("data-mask") === "1") {
        return {
          getPropertyValue: (name: string) => (name === "-webkit-text-security" ? "disc" : style.getPropertyValue(name)),
        } as any;
      }
      return style;
    };
    vi.stubGlobal("getComputedStyle", win.getComputedStyle.bind(win));
    vi.stubGlobal("CSS", { escape: (v: string) => v });
    win.Element.prototype.getBoundingClientRect = () => ({ x: 10, y: 20, width: 80, height: 30, top: 20, left: 10, right: 90, bottom: 50 });
    Object.defineProperty(win.document, "elementFromPoint", { value: () => null });
    stubDocumentChrome([{ frameId: 0, parentFrameId: -1, dom }]);
    const debuggerMgr = {
      enableDomain: vi.fn().mockResolvedValue(undefined),
      sendCommand: vi.fn(async (_tab: number, method: string) => {
        if (method === "Accessibility.getFullAXTree") return { nodes: axNodes() };
        if (method === "DOM.getDocument") {
          const marked = [...win.document.querySelectorAll("[data-vtx-ax]")] as any[];
          return {
            root: {
              backendNodeId: 1, nodeName: "HTML", attributes: [],
              children: [{
                backendNodeId: 1, nodeName: "BODY", attributes: [],
                children: marked.map((el) => ({
                  backendNodeId: BACKEND[el.id] ?? 900,
                  attributes: Array.from(el.attributes as NamedNodeMap).flatMap(({ name, value }) => [name, value]),
                })),
              }],
            },
          };
        }
        return {};
      }),
    };
    const router = new ActionRouter();
    registerObserveHandlers(router, debuggerMgr as any);
    const snapshot = async () => {
      const response: any = await router.dispatch({ type: "tool_request", tool: "observe.snapshot", args: { format: "full" }, requestId: "r", tabId: 42 });
      expect(response.error).toBeUndefined();
      return response.result.elements as any[];
    };
    return { snapshot };
  }

  it("projects simulated inherited AX state onto the same scanned node without DOM attributes", async () => {
    const {snapshot} = await setup(() => [{nodeId:"h1",backendDOMNodeId:501,role:{value:"heading"},name:{value:"R6 Heading One"},properties:[prop("live","polite"),prop("atomic",false),prop("relevant","additions text")]}]);
    const elements = await snapshot();
    const heading = elements.find((e: any) => e.name === "R6 Heading One");
    expect(heading.state).toMatchObject({live:"polite",atomic:false,relevant:"additions text"});
    expect(heading.semanticSource).toBe("ax");
  });
});
