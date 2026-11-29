/**
 * R6: observe 丢失浏览器 AX 的 level 状态(aria-level 语义值)。
 *
 * 缺陷(2026-11-29 真实站复现):doc.rust-lang.org/book/ 的 `h1.menu-title`
 * 同一时刻 CDP AX 树给 role=heading + properties.level=1,
 * observe.snapshot 的 state 里却没有 level → agent 判断不了标题层级。
 * 归因:computeAXOverlay 的 state 白名单不含 level(observe-ax-overlay.ts)。
 *
 * 语义规则(计划 §2):
 *  - 只在最终保留角色 ∈ {heading, listitem, treeitem} 时补 level
 *    (WAI-ARIA 1.2 aria-level:Used in Roles heading/listitem/row,Inherits into treeitem);
 *  - 只接受合法整数 ≥ 1;0/负数/小数/非数字一律不写该键(DOM 侧 0=outermost 保留);
 *  - DOM 派生的 level 优先于 AX(DOM 通道已定稿,AX 不得覆盖)。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { ActionRouter } from "../src/lib/router.js";
import { registerObserveHandlers } from "../src/handlers/observe.js";
import { computeAXOverlay, applyOverlay } from "../src/handlers/observe-ax-overlay.js";
import type { CDPAXNode } from "../src/reasoning/types.js";

import { stubDocumentChrome } from "./helpers/document-chrome.js";
vi.mock("../src/handlers/observe-js-listener.js", () => ({ markListenerElements: vi.fn().mockResolvedValue({ mechanism: "domDebugger" }) }));

afterEach(() => vi.unstubAllGlobals());

const ax = (o: Partial<CDPAXNode>): CDPAXNode => ({ nodeId: "x", ...o });
const prop = (name: string, value: unknown) => ({ name, value: { value } });

describe("computeAXOverlay: AX level(aria-level 语义值,R6)", () => {
  it("heading 的 AX level=1 → state.level=1", () => {
    const node = ax({ role: { value: "heading" }, properties: [prop("level", 1)] });
    const r = computeAXOverlay({ backendId: 1, role: "div", name: "标题" }, node);
    expect(r.state?.level).toBe(1);
  });

  it("listitem 的 AX level=2 → state.level=2", () => {
    const node = ax({ role: { value: "listitem" }, properties: [prop("level", 2)] });
    const r = computeAXOverlay({ backendId: 2, role: "li", name: "条目" }, node);
    expect(r.state?.level).toBe(2);
  });

  it("treeitem 的 AX level=3 → state.level=3", () => {
    const node = ax({ role: { value: "treeitem" }, properties: [prop("level", 3)] });
    const r = computeAXOverlay({ backendId: 3, role: "div", name: "节点" }, node);
    expect(r.state?.level).toBe(3);
  });

  it.each([
    ["0", 0],
    ["负数", -1],
    ["小数", 1.5],
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["-Infinity", -Infinity],
    ["字符串", "2"],
    ["null", null],
    ["undefined", undefined],
  ])("非法 AX level(%s) → 不创建 level 键", (_label, raw) => {
    const node = ax({ role: { value: "heading" }, properties: [prop("level", raw), prop("focused", true)] });
    const r = computeAXOverlay({ backendId: 4, role: "div", name: "标题" }, node);
    expect(r.state).toBeDefined();
    expect(r.state?.focused).toBe(true);
    expect(r.state?.level).toBeUndefined();
    expect(r.state ? "level" in r.state : false).toBe(false);
  });

  it("AX role 为 generic → 回退 DOM 角色判定(heading 仍可补 level)", () => {
    const node = ax({ role: { value: "generic" }, properties: [prop("level", 2)] });
    const r = computeAXOverlay({ backendId: 5, role: "heading", name: "标题" }, node);
    expect(r.state?.level).toBe(2);
  });

  it("AX role 非白名单(button) → 不补 level", () => {
    const node = ax({ role: { value: "button" }, properties: [prop("level", 2)] });
    const r = computeAXOverlay({ backendId: 6, role: "button", name: "按钮" }, node);
    expect(r.state?.level).toBeUndefined();
    expect(r.state ? "level" in r.state : false).toBe(false);
  });
});

describe("applyOverlay: DOM 派生的 level 优先于 AX(R6)", () => {
  it("DOM 已有 aria-level=3 → AX level=1 不覆盖,仍为 3", () => {
    const els: any[] = [{ role: "heading", name: "标题", state: { level: 3 } }];
    const node = ax({ role: { value: "heading" }, properties: [prop("level", 1)] });
    applyOverlay(els, new Map([[0, 100]]), new Map([[100, node]]), new Map());
    expect(els[0].state.level).toBe(3);
  });

  it("DOM 已有 aria-level=0(outermost) → AX level=5 不覆盖,仍为 0", () => {
    const els: any[] = [{ role: "heading", name: "标题", state: { level: 0 } }];
    const node = ax({ role: { value: "heading" }, properties: [prop("level", 5)] });
    applyOverlay(els, new Map([[0, 100]]), new Map([[100, node]]), new Map());
    expect(els[0].state.level).toBe(0);
  });

  it("DOM 无 level → AX 补上", () => {
    const els: any[] = [{ role: "heading", name: "标题" }];
    const node = ax({ role: { value: "heading" }, properties: [prop("level", 4)] });
    applyOverlay(els, new Map([[0, 100]]), new Map([[100, node]]), new Map());
    expect(els[0].state.level).toBe(4);
  });

  it("treeToggle(button)即使 AX role=heading 也不补 level、不改 role", () => {
    const els: any[] = [{ role: "button", name: "展开", treeToggle: true }];
    const node = ax({ role: { value: "heading" }, properties: [prop("level", 1)] });
    applyOverlay(els, new Map([[0, 100]]), new Map([[100, node]]), new Map());
    expect(els[0].role).toBe("button");
    expect(els[0].state?.level).toBeUndefined();
  });

  it("maskedContent 元素:AX role=heading 不夺 role、不补 level(DOM level 保留)", () => {
    const els: any[] = [{ role: "heading", name: "标题", maskedContent: true, state: { level: 0 } }];
    const node = ax({ role: { value: "heading" }, name: { value: "AX NAME" }, properties: [prop("level", 5)] });
    applyOverlay(els, new Map([[0, 100]]), new Map([[100, node]]), new Map());
    expect(els[0].role).toBe("heading");
    expect(els[0].name).toBe("标题");
    expect(els[0].state.level).toBe(0);
  });
});

/** 路由级:真实注入体 + 真实 applyOverlay 跑完整链路。 */
describe("observe.snapshot: AX level(R6)", () => {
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

  const NODES = () => ([
    { nodeId: "h1", backendDOMNodeId: 501, role: { value: "heading" }, name: { value: "R6 Heading One" }, properties: [prop("level", 1)] },
    { nodeId: "li", backendDOMNodeId: 502, role: { value: "listitem" }, name: { value: "R6 List Item" }, properties: [prop("level", 2)] },
    { nodeId: "ti2", backendDOMNodeId: 503, role: { value: "treeitem" }, name: { value: "R6 Tree Child" }, properties: [prop("level", 5)] },
    { nodeId: "h2", backendDOMNodeId: 504, role: { value: "heading" }, name: { value: "R6 Dom Level Three" }, properties: [prop("level", 7)] },
    { nodeId: "h3", backendDOMNodeId: 505, role: { value: "heading" }, name: { value: "R6 Dom Level Zero" }, properties: [prop("level", 4)] },
    { nodeId: "mh", backendDOMNodeId: 506, role: { value: "heading" }, name: { value: "R6 AX Masked Name" }, properties: [prop("level", 5)] },
    { nodeId: "mb", backendDOMNodeId: 507, role: { value: "heading" }, name: { value: "R6 AX Masked Button Name" }, properties: [prop("level", 1)] },
    { nodeId: "tg", backendDOMNodeId: 508, role: { value: "heading" }, name: { value: "R6 AX Toggle Name" }, properties: [prop("level", 1)] },
  ]);

  it("AX 有 level、DOM 没有 → AX 补上;DOM 有 aria-level → DOM 优先", async () => {
    const { snapshot } = await setup(NODES);
    const elements = await snapshot();
    const byName = (name: string) => {
      const el = elements.find((e) => e.name === name);
      expect(el, `元素 ${name} 未被收集: ${elements.map((e) => e.name).join("|")}`).toBeDefined();
      return el!;
    };
    expect(byName("R6 Heading One").state?.level).toBe(1);
    expect(byName("R6 List Item").state?.level).toBe(2);
    // DOM aria-level=3 优先于 AX level=7
    expect(byName("R6 Dom Level Three").state?.level).toBe(3);
    // DOM aria-level=0(outermost)保留,不被 AX level=4 覆盖
    expect(byName("R6 Dom Level Zero").state?.level).toBe(0);
  });

  it("treeitem 无 aria-level → DOM 嵌套 fallback(2)优先于 AX level=5", async () => {
    const { snapshot } = await setup(NODES);
    const elements = await snapshot();
    const child = elements.find((e) => e.name === "R6 Tree Child");
    expect(child, "treeitem 未被收集").toBeDefined();
    expect(child!.state?.level).toBe(2);
  });

  it("masked 元素:走 masked 分支 → DOM aria-level=0 保留、AX name 不覆盖", async () => {
    const { snapshot } = await setup(NODES);
    const elements = await snapshot();
    const masked = elements.find((e) => e.name === "R6 Masked Heading");
    expect(masked, `masked heading 未被收集: ${elements.map((e) => e.name).join("|")}`).toBeDefined();
    expect(masked!.state?.level).toBe(0);
    // masked 分支不采用 AX name → 证明确实走了 masked 分支
    // (observe 输出不透传 maskedContent 字段,只能用「AX name 未被采用」作分支证据)
    expect(elements.find((e) => e.name === "R6 AX Masked Name")).toBeUndefined();
  });

  it("masked 元素 DOM role=button → AX role=heading 不夺 role、不补 level", async () => {
    const { snapshot } = await setup(NODES);
    const elements = await snapshot();
    const masked = elements.find((e) => e.name === "R6 Masked Button");
    expect(masked, `masked button 未被收集: ${elements.map((e) => e.name).join("|")}`).toBeDefined();
    expect(masked!.role).toBe("button");
    expect(masked!.state?.level).toBeUndefined();
  });

  it("treeToggle 保持 role=button,不补 level", async () => {
    const { snapshot } = await setup(NODES);
    const elements = await snapshot();
    // tree 展开 toggle 的可及名由 page-side 定为 expand/collapse
    const toggle = elements.find((e) => e.name === "collapse");
    expect(toggle, `tree toggle 未被收集: ${elements.map((e) => e.name).join("|")}`).toBeDefined();
    expect(toggle!.role).toBe("button");
    expect(toggle!.state?.level).toBeUndefined();
  });

  it("只补 level 也算 AX 贡献 → semanticSource=ax", async () => {
    const { snapshot } = await setup(NODES);
    const elements = await snapshot();
    const heading = elements.find((e) => e.name === "R6 Heading One");
    expect(heading).toBeDefined();
    expect(heading!.semanticSource).toBe("ax");
  });
});
