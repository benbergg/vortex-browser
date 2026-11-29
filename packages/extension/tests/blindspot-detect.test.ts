// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { JSDOM } from "jsdom";
import { TextDecoder as NodeTextDecoder, TextEncoder as NodeTextEncoder } from "node:util";
import { detectBlindspot, detectVirtualByScroll, detectDivVirtualScroller, detectChartCanvas, detectImageBlindspot, detectBlankShell, detectLakeSheet } from "../src/page-side/blindspot-detect.js";
import { ActionRouter } from "../src/lib/router.js";
import { registerObserveHandlers } from "../src/handlers/observe.js";

// 本文件跑在 jsdom 环境:vitest 把 window 的 TextEncoder/Uint8Array 铺到 global,jsdom realm 的
// Uint8Array 与 node:util TextEncoder 产出的实例不同源,vite/esbuild 的环境自检
// (encodeUTF8("") instanceof Uint8Array)会误判为「环境损坏」。需要换回 node realm 实现的是
// 依赖 vite 的 helper(document-chrome → chromium-chrome → vite),它只能用动态 import
// (静态 import 会在本模块求值前触发 esbuild 自检)。
// 补丁作用域限定在「生产内联副本行为」测试组内(vi.stubGlobal + vi.unstubAllGlobals 配对),
// 不再在模块顶层污染本文件其它用例与后续文件。
const NodeUint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
// 原值快照:内联副本组结束后断言三个构造器已回到原值(见文件末尾作用域用例)。
const ORIGINAL_GLOBALS = {
  Uint8Array: globalThis.Uint8Array,
  TextEncoder: globalThis.TextEncoder,
  TextDecoder: globalThis.TextDecoder,
};

vi.mock("../src/handlers/observe-js-listener.js", () => ({ markListenerElements: vi.fn().mockResolvedValue({ mechanism: "domDebugger" }) }));

/** 清理 page-side 图表库全局,避免跨用例污染(Chart.js/G2 检测读 window 全局)。 */
function cleanupChartGlobals() {
  delete (window as any).Chart;
}

function withRect(el: Element, width: number, height: number) {
  Object.defineProperty(el, "getBoundingClientRect", {
    value: () => ({ width, height, x: 0, y: 0, top: 0, left: 0, right: width, bottom: height }),
    configurable: true,
  });
  return el as HTMLElement;
}

// jsdom 无布局:为 scroller 注入 scrollHeight/clientHeight,为子项注入等高 rect。
function makeDivScroller(opts: {
  scrollHeight: number;
  clientHeight: number;
  overflowY?: string;
  childCount: number;
  childHeight: number | number[];
}): HTMLElement {
  const sc = document.createElement("div");
  if (opts.overflowY) sc.style.overflowY = opts.overflowY;
  Object.defineProperty(sc, "scrollHeight", { value: opts.scrollHeight, configurable: true });
  Object.defineProperty(sc, "clientHeight", { value: opts.clientHeight, configurable: true });
  const content = document.createElement("div");
  let top = 0;
  for (let i = 0; i < opts.childCount; i++) {
    const item = document.createElement("div");
    item.textContent = `Item #${i}`;
    const h = Array.isArray(opts.childHeight) ? opts.childHeight[i] : opts.childHeight;
    // 纵向堆叠:行随真实行高累计 top/y/bottom(渲染窗口的前提是子项纵向排布,
    // 「同一排并排部件」形态由 makeGitHubTree / makeNestedRows 夹具单独覆盖)。
    const itemTop = top;
    Object.defineProperty(item, "getBoundingClientRect", {
      value: () => ({ width: 300, height: h, x: 0, y: itemTop, top: itemTop, left: 0, right: 300, bottom: itemTop + h }),
      configurable: true,
    });
    top += h;
    content.appendChild(item);
  }
  sc.appendChild(content);
  document.body.appendChild(sc);
  return sc;
}

/** 注入带 top/height 的 rect(不碰公共 helper withRect)。 */
function setRect(el: Element, top: number, height: number, left = 0) {
  Object.defineProperty(el, "getBoundingClientRect", {
    value: () => ({ width: 100, height, x: left, y: top, top, left, right: left + 100, bottom: top + height }),
    configurable: true,
  });
  return el as HTMLElement;
}

/**
 * GitHub 文件树形态夹具:滚动容器 > ul > li[role=treeitem] > div(行容器) > N 个等高部件。
 * 同一行内的部件共用同一 top(并排布局);行与行之间纵向堆叠。
 * partOffsets:每行内各部件相对该行 top 的偏移(默认全 0 = 完全同 top)。
 */
function makeGitHubTree(opts: {
  rows: number;
  rowHeight: number;
  partsPerRow?: number;
  partOffsets?: number[];
}, doc: Document = document): HTMLElement {
  const sc = doc.createElement("div");
  sc.style.overflowY = "auto";
  Object.defineProperty(sc, "scrollHeight", { value: opts.rows * opts.rowHeight, configurable: true });
  Object.defineProperty(sc, "clientHeight", { value: 600, configurable: true });
  const ul = doc.createElement("ul");
  for (let i = 0; i < opts.rows; i++) {
    const rowTop = i * opts.rowHeight;
    const li = doc.createElement("li");
    li.setAttribute("role", "treeitem");
    setRect(li, rowTop, opts.rowHeight);
    const container = doc.createElement("div");
    container.className = "PRIVATE_TreeView-item-container";
    const offsets = opts.partOffsets ?? [0, 0, 0];
    for (let p = 0; p < (opts.partsPerRow ?? 3); p++) {
      const part = doc.createElement("div");
      setRect(part, rowTop + (offsets[p] ?? 0), opts.rowHeight, p * 100);
      container.appendChild(part);
    }
    li.appendChild(container);
    ul.appendChild(li);
  }
  sc.appendChild(ul);
  document.body.appendChild(sc);
  return sc;
}

/**
 * 纵向堆叠行 + 行内同排子项形态:scroller > div.rows > div.row × N,每行内 N 个同 top 等高 li。
 * 用于验证「行内并排子项不计入渲染行数」,渲染行数应是行数而非行内子项数。
 */
function makeNestedRows(opts: {
  rows: number;
  rowHeight: number;
  partsPerRow: number;
  scrollHeight: number;
  clientHeight: number;
}, doc: Document = document): HTMLElement {
  const sc = doc.createElement("div");
  sc.style.overflowY = "auto";
  Object.defineProperty(sc, "scrollHeight", { value: opts.scrollHeight, configurable: true });
  Object.defineProperty(sc, "clientHeight", { value: opts.clientHeight, configurable: true });
  const rowsWrap = doc.createElement("div");
  for (let i = 0; i < opts.rows; i++) {
    const rowTop = i * opts.rowHeight;
    const row = doc.createElement("div");
    setRect(row, rowTop, opts.rowHeight);
    for (let p = 0; p < opts.partsPerRow; p++) {
      const li = doc.createElement("li");
      setRect(li, rowTop, opts.rowHeight, p * 10);
      row.appendChild(li);
    }
    rowsWrap.appendChild(row);
  }
  sc.appendChild(rowsWrap);
  document.body.appendChild(sc);
  return sc;
}

describe("detectBlindspot", () => {
  afterEach(cleanupChartGlobals);
  it("aria-rowcount 远大于渲染行 → virtual", () => {
    document.body.innerHTML = `<div role="grid" aria-rowcount="1000">${"<div role='row'></div>".repeat(32)}</div>`;
    const grid = document.querySelector("[role=grid]")!;
    expect(detectBlindspot(grid as HTMLElement, 32)).toEqual({ kind: "virtual", total: 1000, rendered: 32 });
  });
  it("短列表 rowcount≈渲染 → 不报（负例）", () => {
    document.body.innerHTML = `<div role="grid" aria-rowcount="5">${"<div role='row'></div>".repeat(5)}</div>`;
    expect(detectBlindspot(document.querySelector("[role=grid]") as HTMLElement, 5)).toBeNull();
  });
  it("listbox aria-setsize 远大于渲染 → virtual", () => {
    document.body.innerHTML = `<div role="listbox" aria-setsize="500"></div>`;
    expect(detectBlindspot(document.querySelector("[role=listbox]") as HTMLElement, 10)).toEqual({ kind: "virtual", total: 500, rendered: 10 });
  });
  it("大尺寸 canvas → canvas", () => {
    document.body.innerHTML = `<canvas></canvas>`;
    const c = withRect(document.querySelector("canvas")!, 800, 600);
    expect(detectBlindspot(c, 0)).toEqual({ kind: "canvas", readback: "screenshot" });
  });
  it("装饰性小 canvas(sparkline) → 不报（负例）", () => {
    document.body.innerHTML = `<canvas></canvas>`;
    const c = withRect(document.querySelector("canvas")!, 40, 16);
    expect(detectBlindspot(c, 0)).toBeNull();
  });
  it("zrender/echarts canvas → readback=chart", () => {
    const c = document.createElement("canvas");
    c.setAttribute("data-zr-dom-id", "zr_0");
    Object.defineProperty(c, "getBoundingClientRect", {
      value: () => ({ width: 400, height: 300, left: 0, top: 0, right: 400, bottom: 300, x: 0, y: 0, toJSON() {} }),
      configurable: true,
    });
    expect(detectBlindspot(c, 0)).toEqual({ kind: "canvas", readback: "chart", chartLib: "echarts" });
  });
  it("React fiber 祖先 canvas → readback=component", () => {
    const wrap = document.createElement("div");
    (wrap as any)["__reactFiber$abc123"] = {};
    const c = document.createElement("canvas");
    Object.defineProperty(c, "getBoundingClientRect", {
      value: () => ({ width: 400, height: 300, left: 0, top: 0, right: 400, bottom: 300, x: 0, y: 0, toJSON() {} }),
      configurable: true,
    });
    wrap.appendChild(c);
    expect(detectBlindspot(c, 0)).toEqual({ kind: "canvas", readback: "component" });
  });
  it("legacy React 祖先 canvas → readback=component", () => {
    const wrap = document.createElement("div");
    (wrap as any)["__reactInternalInstance$def456"] = {};
    const c = document.createElement("canvas");
    withRect(c, 400, 300);
    wrap.appendChild(c);
    expect(detectBlindspot(c, 0)).toEqual({ kind: "canvas", readback: "component" });
  });
  it("Vue 实例 canvas 自身 → readback=component", () => {
    const c = document.createElement("canvas");
    (c as any).__vue__ = {};
    Object.defineProperty(c, "getBoundingClientRect", {
      value: () => ({ width: 400, height: 300, left: 0, top: 0, right: 400, bottom: 300, x: 0, y: 0, toJSON() {} }),
      configurable: true,
    });
    expect(detectBlindspot(c, 0)).toEqual({ kind: "canvas", readback: "component" });
  });
  it("纯光栅 canvas(无框架/无图表) → readback=screenshot", () => {
    const c = document.createElement("canvas");
    Object.defineProperty(c, "getBoundingClientRect", {
      value: () => ({ width: 400, height: 300, left: 0, top: 0, right: 400, bottom: 300, x: 0, y: 0, toJSON() {} }),
      configurable: true,
    });
    expect(detectBlindspot(c, 0)).toEqual({ kind: "canvas", readback: "screenshot" });
  });
  it("Chart.js canvas(window.Chart.getChart 命中)→ readback=chart chartLib=chartjs", () => {
    const c = withRect(document.createElement("canvas"), 400, 300);
    (window as any).Chart = { getChart: (arg: any) => (arg === c ? { id: 0 } : undefined) };
    expect(detectBlindspot(c, 0)).toEqual({ kind: "canvas", readback: "chart", chartLib: "chartjs" });
  });
  it("G2 祖先(data-chart-source-type)canvas → readback=chart chartLib=g2plot", () => {
    const wrap = document.createElement("div");
    wrap.setAttribute("data-chart-source-type", "G2Plot");
    const c = withRect(document.createElement("canvas"), 400, 300);
    wrap.appendChild(c);
    expect(detectBlindspot(c, 0)).toEqual({ kind: "canvas", readback: "chart", chartLib: "g2plot" });
  });
  it("Chart.js canvas 在 React fiber 祖先内 → chart 优先于 component(锁顺序)", () => {
    const wrap = document.createElement("div");
    (wrap as any)["__reactFiber$xyz"] = {};
    const c = withRect(document.createElement("canvas"), 400, 300);
    wrap.appendChild(c);
    (window as any).Chart = { getChart: (arg: any) => (arg === c ? { id: 0 } : undefined) };
    expect(detectBlindspot(c, 0)).toEqual({ kind: "canvas", readback: "chart", chartLib: "chartjs" });
  });
  it("有 window.Chart 但 getChart 未命中本 canvas → 不算 chartjs(回落 screenshot)", () => {
    const c = withRect(document.createElement("canvas"), 400, 300);
    (window as any).Chart = { getChart: () => undefined };
    expect(detectBlindspot(c, 0)).toEqual({ kind: "canvas", readback: "screenshot" });
  });
  it("自定义元素 closed shadow(无 shadowRoot,无 light 子) → shadow 低置信", () => {
    document.body.innerHTML = `<x-widget></x-widget>`;
    const w = withRect(document.querySelector("x-widget")!, 200, 80);
    expect(detectBlindspot(w, 0)).toEqual({ kind: "shadow", confidence: "low" });
  });
  it("自定义元素 open shadow → 不报（负例,shadowRoot 是对象,querySelectorAllDeep 已穿）", () => {
    document.body.innerHTML = `<x-open></x-open>`;
    const w = withRect(document.querySelector("x-open")!, 200, 80);
    w.attachShadow({ mode: "open" }).innerHTML = "<button>x</button>";
    expect(detectBlindspot(w, 0)).toBeNull();
  });
  it("自定义元素有 light-DOM 子 → 不报（负例）", () => {
    document.body.innerHTML = `<x-widget><span>hi</span></x-widget>`;
    const w = withRect(document.querySelector("x-widget")!, 200, 80);
    expect(detectBlindspot(w, 0)).toBeNull();
  });
  it("普通 div → 不报（负例）", () => {
    document.body.innerHTML = `<div>hi</div>`;
    expect(detectBlindspot(withRect(document.querySelector("div")!, 100, 40), 0)).toBeNull();
  });
});

describe("detectVirtualByScroll (A2-fb 非 ARIA 虚拟化)", () => {
  it("Naive 式虚拟表(有界视口 scrollH 48000/clientH 250/rowH 48,渲染12) → virtual ~1000 低置信", () => {
    // 有界专用滚动视口(isPageLevelScroller=false)。
    const b = detectVirtualByScroll({ scrollHeight: 48000, clientHeight: 250 }, 12, 48, false);
    expect(b).toEqual({ kind: "virtual", total: 1000, rendered: 12, confidence: "low" });
  });
  it("普通可滚动列表(渲染100/estTotal≈100) → 不报（负例:渲染全部非虚拟）", () => {
    // sh=2000 ch=400 → 5x 强滚动,但 rendered=100 estTotal=100 不>>rendered
    expect(detectVirtualByScroll({ scrollHeight: 2000, clientHeight: 400 }, 100, 20, false)).toBeNull();
  });
  it("分页表(10 行无超额滚动 sh≈ch) → 不报（负例）", () => {
    expect(detectVirtualByScroll({ scrollHeight: 420, clientHeight: 400 }, 10, 40, false)).toBeNull();
  });
  it("行数太少(<3) → 不报（负例）", () => {
    expect(detectVirtualByScroll({ scrollHeight: 48000, clientHeight: 250 }, 2, 48, false)).toBeNull();
  });
  it("clientHeight 0(未布局) → 不报（负例）", () => {
    expect(detectVirtualByScroll({ scrollHeight: 48000, clientHeight: 0 }, 12, 48, false)).toBeNull();
  });
  it("强滚动但 estTotal 仅略多于渲染(rendered18/estTotal30) → 不报（负例:缓冲非虚拟）", () => {
    // sh=1200 ch=240 → 5x, rowH=40, estTotal=30, rendered=18 → 30<max(36,38) 不触发
    expect(detectVirtualByScroll({ scrollHeight: 1200, clientHeight: 240 }, 18, 40, false)).toBeNull();
  });
  it("全渲染文档表在页面级滚动容器(<main>)内 → 不报（负例:2026-06-22 react-aria FP）", () => {
    // react-aria DatePicker docs:props 表 37 行全渲染,滚动祖先是 <main>(scrollH 5967=整页内容、
    // ch 660)。est=5967/32≈186 看似虚拟,但页面级容器 scrollHeight 反映整页非该表 → 正确不报
    // (此前误报 ~186/37)。isPageLevelScroller=true。
    expect(detectVirtualByScroll({ scrollHeight: 5967, clientHeight: 660 }, 37, 32, true)).toBeNull();
  });
  it("页面级滚动容器即使强滚动+est远超渲染也不报（负例:页面级 scrollHeight 不可靠,A2-fb 不覆盖)", () => {
    // 即便数值满足虚拟判据,页面级容器(body/main/window-scroller)的 scrollH=整页 → est 不可信。
    // 此类 window-scroller 虚拟列表通常设 aria-rowcount,由 ARIA 路径覆盖,A2-fb 不冒误报风险。
    expect(detectVirtualByScroll({ scrollHeight: 48000, clientHeight: 800 }, 12, 48, true)).toBeNull();
  });
  it("小列表嵌于高大导航祖先(scrollerRowCount 1249 >> rendered 6) → 不报（误报闸:MDN 实证）", () => {
    // aside scrollH=9692/clientH=634 → 15x 强滚动,rowH=32,est=303>>6 本会误报,
    // 但 scrollerRowCount=1249 > 6*2 → 祖先含其它内容,非本列表虚拟化 → null。
    expect(
      detectVirtualByScroll({ scrollHeight: 9692, clientHeight: 634 }, 6, 32, false, 1249),
    ).toBeNull();
  });
  it("真虚拟列表祖先只含窗口行(scrollerRowCount≈rendered) → 仍正常报", () => {
    // 显式传 scrollerRowCount=12(≈rendered 12,真虚拟:祖先只渲染窗口)→ 闸不触发,照常报。
    expect(detectVirtualByScroll({ scrollHeight: 48000, clientHeight: 250 }, 12, 48, false, 12)).toEqual({
      kind: "virtual",
      total: 1000,
      rendered: 12,
      confidence: "low",
    });
  });
});

describe("detectDivVirtualScroller (A2-fb-div 纯 div 虚拟列表)", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });
  it("PrimeReact VirtualScroller 式(div容器+8等高div项/scrollH 5000000/clientH 198) → virtual ~100000 低置信", () => {
    const sc = makeDivScroller({ scrollHeight: 5000000, clientHeight: 198, overflowY: "auto", childCount: 8, childHeight: 50 });
    expect(detectDivVirtualScroller(sc)).toEqual({ kind: "virtual", total: 100000, rendered: 8, confidence: "low" });
  });
  it("非裁剪容器(overflowY visible 即便强滚动) → 不报（负例）", () => {
    const sc = makeDivScroller({ scrollHeight: 5000000, clientHeight: 198, overflowY: "visible", childCount: 8, childHeight: 50 });
    expect(detectDivVirtualScroller(sc)).toBeNull();
  });
  it("普通弱滚动 div 列表(scrollH 500/clientH 400,ratio<4) → 不报（负例:强滚动门）", () => {
    const sc = makeDivScroller({ scrollHeight: 500, clientHeight: 400, overflowY: "auto", childCount: 10, childHeight: 50 });
    expect(detectDivVirtualScroller(sc)).toBeNull();
  });
  it("全量渲染等高列表(50项全在DOM/scrollH 2500/clientH 400,estTotal≈渲染) → 不报（负例）", () => {
    // sh=2500 ch=400 → 6.25x 强滚动,但 50项全渲染,estTotal=50=rendered 不>>
    const sc = makeDivScroller({ scrollHeight: 2500, clientHeight: 400, overflowY: "auto", childCount: 50, childHeight: 50 });
    expect(detectDivVirtualScroller(sc)).toBeNull();
  });
  it("异构高度子项(非等高重复) → 不报（负例:非列表）", () => {
    const sc = makeDivScroller({ scrollHeight: 5000000, clientHeight: 198, overflowY: "auto", childCount: 8, childHeight: [50, 120, 30, 200, 80, 50, 300, 40] });
    expect(detectDivVirtualScroller(sc)).toBeNull();
  });
  it("变高虚拟列表(react-virtuoso 式 7 行 73~107px 成簇/scrollH 970000/clientH 590) → virtual ~10000 低置信", () => {
    // react-virtuoso 逐项测量行高不一(实测 100k-item demo 行高 73~107px,旧 ±2px 等高门只命中
    // 2 行 <3 → 整类漏报)。中位数 97,band[58.2,155.2] 全纳 7 行 → 触发。reactdatepicker/virtuoso.dev
    // 2026-06-23 dogfood R14 实证盲区。
    const sc = makeDivScroller({ scrollHeight: 970000, clientHeight: 590, overflowY: "auto", childCount: 7, childHeight: [73, 76, 89, 97, 103, 106, 107] });
    expect(detectDivVirtualScroller(sc)).toEqual({ kind: "virtual", total: 10000, rendered: 7, confidence: "low" });
  });
  it("子项过少(<3) → 不报（负例）", () => {
    const sc = makeDivScroller({ scrollHeight: 5000000, clientHeight: 198, overflowY: "scroll", childCount: 2, childHeight: 50 });
    expect(detectDivVirtualScroller(sc)).toBeNull();
  });

  // 2026-11-29 GitHub 文件树实证:每行 div.PRIVATE_TreeView-item-container 内 3 个等高同 top
  // 的并排部件 → 旧算法把「3 行渲染窗口」当 3 个并排部件,估出 virtual ~156/3 误报。
  // 纵向跨度闸:候选子项 top 跨度 ≤1px = 同一排并排部件 → 排除该候选。
  it("GitHub 形态(156 行,每行 3 个同 top 等高并排部件) → 不报（负例:并排部件非渲染窗口）", () => {
    const sc = makeGitHubTree({ rows: 156, rowHeight: 32.19 });
    expect(detectDivVirtualScroller(sc)).toBeNull();
  });
  it("同排部件 top 跨度恰好 1px → 不报（边界:≤1px 视为同一排）", () => {
    const sc = makeGitHubTree({ rows: 156, rowHeight: 32.19, partOffsets: [0, 0.5, 1] });
    expect(detectDivVirtualScroller(sc)).toBeNull();
  });
  it("同排部件 top 跨度 1.5px → 仍报 virtual（边界:>1px 视为纵向排布）", () => {
    const sc = makeGitHubTree({ rows: 156, rowHeight: 32.19, partOffsets: [0, 0.75, 1.5] });
    expect(detectDivVirtualScroller(sc)).toEqual({ kind: "virtual", total: 156, rendered: 3, confidence: "low" });
  });
  it("真虚拟列表(8 行,每行内嵌 12 个同排 12px 高 li) → 仍报 virtual 且 rendered=8（旧算法算成 12）", () => {
    const sc = makeNestedRows({ rows: 8, rowHeight: 12, partsPerRow: 12, scrollHeight: 1200, clientHeight: 198 });
    expect(detectDivVirtualScroller(sc)).toEqual({ kind: "virtual", total: 100, rendered: 8, confidence: "low" });
  });
});

describe("detectChartCanvas", () => {
  afterEach(cleanupChartGlobals);
  it("zrender canvas(有 data-zr-dom-id)→ {chartLib:echarts}", () => {
    const c = document.createElement("canvas");
    c.setAttribute("data-zr-dom-id", "zr_0");
    expect(detectChartCanvas(c)).toEqual({ chartLib: "echarts" });
  });
  it("Chart.js canvas(window.Chart.getChart 命中)→ {chartLib:chartjs}", () => {
    const c = document.createElement("canvas");
    (window as any).Chart = { getChart: (arg: any) => (arg === c ? { id: 0 } : undefined) };
    expect(detectChartCanvas(c)).toEqual({ chartLib: "chartjs" });
  });
  it("G2 祖先(data-chart-source-type)canvas → {chartLib:g2plot}", () => {
    const wrap = document.createElement("div");
    wrap.setAttribute("data-chart-source-type", "G2Plot");
    const c = document.createElement("canvas");
    wrap.appendChild(c);
    expect(detectChartCanvas(c)).toEqual({ chartLib: "g2plot" });
  });
  it("无 data-zr-dom-id 的 canvas → null", () => {
    expect(detectChartCanvas(document.createElement("canvas"))).toBeNull();
  });
  it("非 canvas 元素(即便有 data-zr-dom-id)→ null", () => {
    const d = document.createElement("div");
    d.setAttribute("data-zr-dom-id", "zr_0");
    expect(detectChartCanvas(d)).toBeNull();
  });
});

describe("detectImageBlindspot", () => {
  function img(opts: { alt?: string | null; ariaLabel?: string; w?: number; h?: number; src?: string; ariaHidden?: boolean }) {
    const el = document.createElement("img");
    if (opts.alt != null) el.setAttribute("alt", opts.alt);
    if (opts.ariaLabel) el.setAttribute("aria-label", opts.ariaLabel);
    if (opts.ariaHidden) el.setAttribute("aria-hidden", "true");
    Object.defineProperty(el, "src", { value: opts.src ?? "https://x/p.jpg", configurable: true });
    withRect(el, opts.w ?? 320, opts.h ?? 240);
    return el;
  }
  it("无 alt 属性的内容图(够大)→ {src}", () => {
    expect(detectImageBlindspot(img({ src: "https://x/cat.jpg" }))).toEqual({ src: "https://x/cat.jpg" });
  });
  it("有意义 alt → null(可读)", () => {
    expect(detectImageBlindspot(img({ alt: "一只猫" }))).toBeNull();
  });
  it("alt=\"\" 显式装饰 → null(不报)", () => {
    expect(detectImageBlindspot(img({ alt: "" }))).toBeNull();
  });
  it("aria-label 提供文本 → null", () => {
    expect(detectImageBlindspot(img({ ariaLabel: "图标" }))).toBeNull();
  });
  it("aria-hidden 装饰 → null", () => {
    expect(detectImageBlindspot(img({ ariaHidden: true }))).toBeNull();
  });
  it("小图标(<80)→ null(排装饰/图标)", () => {
    expect(detectImageBlindspot(img({ w: 24, h: 24 }))).toBeNull();
  });
  it("非 img 元素 → null", () => {
    expect(detectImageBlindspot(withRect(document.createElement("div"), 320, 240))).toBeNull();
  });
});

describe("detectBlankShell", () => {
  function mk(html: string, opts: { ready?: DocumentReadyState; win?: any } = {}) {
    document.documentElement.innerHTML = `<head></head><body>${html}</body>`;
    Object.defineProperty(document, "readyState", { value: opts.ready ?? "complete", configurable: true });
    return opts.win ?? {};
  }

  it("失败空壳(framework+空root+root内无交互+complete) → 命中", () => {
    const win = mk(`<div id="root"></div>`, { win: { React: {} } });
    expect(detectBlankShell(document, win, [])).toEqual({ root: "#root", rootLen: 0, framework: "react" });
  });

  it("root 有内容(≥64) → 不命中(已渲染)", () => {
    const win = mk(`<div id="root"><h1>Dashboard</h1><nav>....................................</nav></div>`, { win: { React: {} } });
    expect(detectBlankShell(document, win, [])).toBeNull();
  });

  it("无 framework → 不命中(静态稀疏页护栏)", () => {
    const win = mk(`<div id="root"></div>`, { win: {} });
    expect(detectBlankShell(document, win, [])).toBeNull();
  });

  it("root 内有交互后代 → 不命中(小内容已渲染页护栏)", () => {
    const win = mk(`<div id="root"><button>go</button></div>`, { win: { React: {} } });
    const btn = document.querySelector("button")!;
    expect(detectBlankShell(document, win, [btn])).toBeNull();
  });

  it("F2:root 容器自身被收集(cursor:pointer) → 仍命中(后代包含排除 root 自身)", () => {
    const win = mk(`<div id="root"></div>`, { win: { React: {} } });
    const root = document.querySelector("#root")!;
    expect(detectBlankShell(document, win, [root])).toEqual({ root: "#root", rootLen: 0, framework: "react" });
  });

  it("F2:html/body 噪声被收集(祖先) → 仍命中(祖先非后代)", () => {
    const win = mk(`<div id="root"></div>`, { win: { React: {} } });
    expect(detectBlankShell(document, win, [document.body, document.documentElement])).toEqual({ root: "#root", rootLen: 0, framework: "react" });
  });

  it("readyState≠complete → 不命中(仍在加载)", () => {
    const win = mk(`<div id="root"></div>`, { ready: "loading", win: { React: {} } });
    expect(detectBlankShell(document, win, [])).toBeNull();
  });

  it("无 SPA 挂载点 → 不命中(不敢称 SPA 外壳)", () => {
    const win = mk(`<main></main>`, { win: { React: {} } });
    expect(detectBlankShell(document, win, [])).toBeNull();
  });

  it("F3:#root 空 portal + #app 已渲染(有交互后代) → 不命中(任一挂载点渲染即抑制)", () => {
    const win = mk(`<div id="root"></div><div id="app"><button>go</button></div>`, { win: { React: {} } });
    const btn = document.querySelector("#app button")!;
    expect(detectBlankShell(document, win, [btn])).toBeNull();
  });

  it("framework 经 script chunk 检出(无 globals) → 命中 script-chunk", () => {
    const win = mk(`<div id="app"></div><script src="https://cdn/umi.89ab768f.js"></script>`, { win: {} });
    expect(detectBlankShell(document, win, [])).toEqual({ root: "#app", rootLen: 0, framework: "script-chunk" });
  });

  it("umi globals 检出 g_history", () => {
    const win = mk(`<div id="root"></div>`, { win: { g_history: {} } });
    expect(detectBlankShell(document, win, [])?.framework).toBe("umi");
  });

  it("F4:仅哈希包名(无框架名)不算 framework 在场 → 不命中", () => {
    const win = mk(`<div id="root"></div><script src="https://cdn/index.a1b2c3d4.js"></script>`, { win: {} });
    expect(detectBlankShell(document, win, [])).toBeNull();
  });

  // F5-#1:应用渲染进 #root>host 的 open shadow → collectedEls 穿 shadow 收集到内部控件,
  // 页级门计入(host/shadowBtn 非 html/body/mount)→ 不误报(修 el.contains 不穿 shadow 的 FP)
  it("F5-#1:应用渲染进 open shadow(collected 含 shadow 内元素) → 不命中(页级门 + deepContains)", () => {
    const win = mk(`<div id="root"><div id="host"></div></div>`, { win: { React: {} } });
    const host = document.querySelector("#host")!;
    const sr = host.attachShadow({ mode: "open" });
    const btn = document.createElement("button");
    btn.textContent = "go";
    sr.appendChild(btn);
    expect(detectBlankShell(document, win, [btn])).toBeNull();
  });

  // F5-#2:内容挂到非标准容器 .app-root、残留空 #root decoy → 页级门数到 .app-root 内控件 → 不误报
  it("F5-#2:非标准挂载容器已渲染 + 残留空 #root decoy → 不命中(页级门)", () => {
    const win = mk(`<div id="root"></div><div class="app-root"><button>go</button></div>`, { win: { React: {} } });
    const btn = document.querySelector(".app-root button")!;
    expect(detectBlankShell(document, win, [btn])).toBeNull();
  });

  // F5-#3:canvas/webgl 应用 #root 内只有大 canvas、无交互 DOM → 视觉门拦截 → 不误报
  it("F5-#3:#root 内大 canvas 无交互 DOM → 不命中(视觉门)", () => {
    const win = mk(`<div id="root"><canvas></canvas></div>`, { win: { React: {} } });
    const cv = document.querySelector("canvas")!;
    cv.getBoundingClientRect = () =>
      ({ width: 400, height: 300, left: 0, top: 0, right: 400, bottom: 300, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    expect(detectBlankShell(document, win, [])).toBeNull();
  });

  // F5-#3 反向:小 canvas(loading spinner 尺寸,未过面积门)+ 空 #root → 仍命中(软语义"可能仍在渲染")
  it("F5-#3 反向:小 canvas(<面积门)+ 空 root → 仍命中(不误抑制加载态)", () => {
    const win = mk(`<div id="root"><canvas></canvas></div>`, { win: { React: {} } });
    const cv = document.querySelector("canvas")!;
    cv.getBoundingClientRect = () =>
      ({ width: 20, height: 20, left: 0, top: 0, right: 20, bottom: 20, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    expect(detectBlankShell(document, win, [])).toEqual({ root: "#root", rootLen: 17, framework: "react" });
  });
});

describe("detectLakeSheet", () => {
  it("有 lake-sheet 容器 + 内核 → {rows,cols}", () => {
    document.body.innerHTML = '<div class="lake-sheet-canvas-container"></div>';
    const el = document.querySelector(".lake-sheet-canvas-container")! as any;
    el["__reactFiber$x"] = {
      memoizedState: { sheet: { model: { data: { rowCount: 199, colCount: 27 }, table: [] } } },
      return: null,
    };
    expect(detectLakeSheet(document)).toEqual({ rows: 199, cols: 27 });
  });
  it("无 lake-sheet 容器 → null", () => {
    document.body.innerHTML = "<div>x</div>";
    expect(detectLakeSheet(document)).toBeNull();
  });
});

// 生产内联副本行为测试:observe.ts 页级扫描([inline detectDivVirtualScroller])与真源
// detectDivVirtualScroller 必须同判据 —— 真源改了内联副本没改,本用例必须失败。
describe("生产内联副本行为(observe.snapshot 页级盲区扫描)", () => {
  // helper 依赖 vite(会触发 esbuild 环境自检),必须动态 import 且在环境补丁生效之后。
  let stubDocumentChrome: typeof import("./helpers/document-chrome.js").stubDocumentChrome;

  beforeEach(async () => {
    vi.stubGlobal("Uint8Array", NodeUint8Array);
    vi.stubGlobal("TextEncoder", NodeTextEncoder as unknown as typeof globalThis.TextEncoder);
    vi.stubGlobal("TextDecoder", NodeTextDecoder as unknown as typeof globalThis.TextDecoder);
    stubDocumentChrome ??= (await import("./helpers/document-chrome.js")).stubDocumentChrome;
  });
  // 配对恢复:本组用到的 window/document/构造器补丁全部还原,不影响后续用例与文件。
  afterEach(() => vi.unstubAllGlobals());

  async function scanBlindspots(build: (doc: Document) => void): Promise<any[]> {
    const dom = new JSDOM(`<!doctype html><body></body>`, {
      url: "https://github.com/microsoft/vscode/tree/main/extensions/r",
      pretendToBeVisual: true,
      runScripts: "outside-only",
    });
    try {
      const win = dom.window as any;
      for (const name of ["window", "document", "HTMLElement", "HTMLInputElement", "HTMLAnchorElement", "Element", "Node", "ShadowRoot", "DocumentFragment", "SVGElement", "NodeFilter", "Text", "Comment", "location"]) {
        vi.stubGlobal(name, name === "window" ? win : win[name]);
      }
      vi.stubGlobal("getComputedStyle", win.getComputedStyle.bind(win));
      vi.stubGlobal("CSS", { escape: (v: string) => v });
      Object.defineProperty(win.document, "elementFromPoint", { value: () => null, configurable: true });
      build(win.document);
      stubDocumentChrome([{ frameId: 0, parentFrameId: -1, dom }]);
      const router = new ActionRouter();
      registerObserveHandlers(router, {
        enableDomain: vi.fn().mockResolvedValue(undefined),
        sendCommand: vi.fn().mockResolvedValue({}),
      } as any);
      const response: any = await router.dispatch({
        type: "tool_request", tool: "observe.snapshot", args: { includeAX: false }, requestId: "blindspot", tabId: 42,
      });
      expect(response.error).toBeUndefined();
      const frame = response.result.frames[0];
      expect(frame.scanned).toBe(true);
      return frame.blindspots ?? [];
    } finally {
      // 手建 JSDOM 必须关闭(含断言失败路径),否则定时器/窗口泄漏到后续用例。
      dom.window.close();
    }
  }

  it("GitHub 形态(156 行,每行 3 个同 top 等高并排部件) → blindspots 为空（内联副本不得误报 virtual）", async () => {
    const blindspots = await scanBlindspots((doc) => {
      makeGitHubTree({ rows: 156, rowHeight: 32.19 }, doc);
    });
    expect(blindspots).toEqual([]);
  });

  it("真虚拟形态(8 行,每行内嵌 12 个同排 12px 高 li) → blindspots 含 kind:virtual 且 rendered=8", async () => {
    const blindspots = await scanBlindspots((doc) => {
      makeNestedRows({ rows: 8, rowHeight: 12, partsPerRow: 12, scrollHeight: 1200, clientHeight: 198 }, doc);
    });
    const virtual = blindspots.find((b) => b.kind === "virtual");
    // 内联副本字段与真源一致:total=est=scrollHeight/rowH=1200/12=100,confidence=low。
    expect(virtual).toMatchObject({ kind: "virtual", total: 100, rendered: 8, confidence: "low" });
  });

  it("内联副本:同排部件 top 跨度恰好 1px → blindspots 为空（边界:≤1px 视为同一排）", async () => {
    const blindspots = await scanBlindspots((doc) => {
      makeGitHubTree({ rows: 156, rowHeight: 32.19, partOffsets: [0, 0.5, 1] }, doc);
    });
    expect(blindspots).toEqual([]);
  });

  it("内联副本:同排部件 top 跨度 1.5px → blindspots 含 virtual(total=156,rendered=3,confidence=low)", async () => {
    const blindspots = await scanBlindspots((doc) => {
      makeGitHubTree({ rows: 156, rowHeight: 32.19, partOffsets: [0, 0.75, 1.5] }, doc);
    });
    const virtual = blindspots.find((b) => b.kind === "virtual");
    expect(virtual).toMatchObject({ kind: "virtual", total: 156, rendered: 3, confidence: "low" });
  });
});

// 环境补丁作用域:内联副本组的 node realm 构造器补丁必须在组结束后回到原值。
describe("环境补丁作用域", () => {
  it("内联副本组结束后 Uint8Array/TextEncoder/TextDecoder 已回到原值", () => {
    expect(globalThis.Uint8Array).toBe(ORIGINAL_GLOBALS.Uint8Array);
    expect(globalThis.TextEncoder).toBe(ORIGINAL_GLOBALS.TextEncoder);
    expect(globalThis.TextDecoder).toBe(ORIGINAL_GLOBALS.TextDecoder);
  });
});
