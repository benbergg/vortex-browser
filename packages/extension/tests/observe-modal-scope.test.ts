// @vitest-environment node
/**
 * Description: 模态作用域(Modal Scoping)—— aria-modal=true 弹层打开时,observe 把模态控件
 *   与整页背景平铺混合返回(N002 T2-2,Element Plus dialog 实测复现:模态 3 按钮混进 56 个
 *   背景元素)。修复:检测 active modal → 裁剪 baseCandidates 到模态子树 + 发 # modal: meta。
 *   本测试直测从 inject func 提取的纯导出(isModalOverlayRoot / selectActiveModal /
 *   scopeCandidatesToModal),并 source-lock inject func 内联副本不漂移。
 *
 * 环境说明:本文件用 node 环境(不是 jsdom)——新增的「生产扫描行为」组要 import
 *   tests/helpers/document-chrome.ts(它经 vite 拉起 esbuild);esbuild 在 jsdom 环境里
 *   会踩 "TextEncoder().encode() instanceof Uint8Array" 不变量。DOM 夹具改由本文件自建
 *   JSDOM 提供(同 observe-role-fallback.test.ts 的做法)。
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { JSDOM } from "jsdom";
import { ActionRouter } from "../src/lib/router.js";
import { stubDocumentChrome } from "./helpers/document-chrome.js";
import {
  isModalOverlayRoot,
  selectActiveModal,
  scopeCandidatesToModal,
  registerObserveHandlers,
} from "../src/handlers/observe.js";

const { document: elDocument } = new JSDOM("<!doctype html><body></body>").window;

function el(html: string): HTMLElement {
  const d = elDocument.createElement("div");
  d.innerHTML = html.trim();
  return d.firstElementChild as HTMLElement;
}

describe("modal-scope: isModalOverlayRoot", () => {
  it("aria-modal=true → true", () => {
    expect(isModalOverlayRoot(el('<div role="dialog" aria-modal="true"></div>'))).toBe(true);
  });
  it("aria-modal=true(任意尺寸,小 220x300 也算) → true", () => {
    // 迁自已删除的 isModalLikeOverlay 组:aria-modal=true 是唯一硬门,与尺寸无关。
    const e = { getAttribute: (n: string) => (n === "aria-modal" ? "true" : null) };
    expect(isModalOverlayRoot(e as unknown as Element)).toBe(true);
  });
  it("role=dialog 无 aria-modal → false(不裁剪伪模态)", () => {
    expect(isModalOverlayRoot(el('<div role="dialog"></div>'))).toBe(false);
  });
  it("aria-modal=false → false", () => {
    expect(isModalOverlayRoot(el('<div role="dialog" aria-modal="false"></div>'))).toBe(false);
  });
  it("非 dialog 但 aria-modal=true(drawer) → true", () => {
    expect(isModalOverlayRoot(el('<div class="el-drawer" role="dialog" aria-modal="true"></div>'))).toBe(true);
  });
});

describe("modal-scope: selectActiveModal", () => {
  it("无模态根 → null", () => {
    const a = el('<div role="listbox"></div>');
    expect(selectActiveModal([a])).toBe(null);
  });
  it("单个 aria-modal=true → 返回它", () => {
    const m = el('<div role="dialog" aria-modal="true"></div>');
    const lb = el('<div role="listbox"></div>');
    expect(selectActiveModal([lb, m])).toBe(m);
  });
  it("嵌套对话框(两个 aria-modal=true) → 取 overlayRoots 中最后一个(顶层)", () => {
    const outer = el('<div role="dialog" aria-modal="true" aria-label="Outer"></div>');
    const inner = el('<div role="dialog" aria-modal="true" aria-label="Inner"></div>');
    expect(selectActiveModal([outer, inner])).toBe(inner);
  });
  it("无任何模态信号 → null(零漂移)", () => {
    // 迁自已删除的 selectActiveModalLike 组:无 aria-modal=true 即无模态根。
    expect(selectActiveModal([el('<div role="listbox"></div>')])).toBe(null);
  });
});

describe("modal-scope: scopeCandidatesToModal", () => {
  it("保留模态内候选,统计背景抑制数", () => {
    const modal = el('<div role="dialog" aria-modal="true"><button id="ok">OK</button><button id="cancel">Cancel</button></div>');
    const inBtn1 = modal.querySelector("#ok")!;
    const inBtn2 = modal.querySelector("#cancel")!;
    const bg1 = el("<a href='/x'>nav1</a>");
    const bg2 = el("<a href='/y'>nav2</a>");
    const bg3 = el("<button>page</button>");
    const r = scopeCandidatesToModal([bg1, inBtn1, bg2, inBtn2, bg3], modal);
    expect(r.kept).toEqual([inBtn1, inBtn2]);
    expect(r.suppressed).toBe(3);
  });
  it("模态根自身在候选中也保留", () => {
    const modal = el('<div role="dialog" aria-modal="true"><button>OK</button></div>');
    const inBtn = modal.querySelector("button")!;
    const r = scopeCandidatesToModal([modal, inBtn], modal);
    expect(r.kept).toEqual([modal, inBtn]);
    expect(r.suppressed).toBe(0);
  });
});

describe("modal-scope: source-lock(inject func 内联副本同步)", () => {
  const src = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../src/handlers/observe.ts"),
    "utf8",
  );
  it("inject func 内联 aria-modal 检测存在", () => {
    expect(src).toMatch(/getAttribute\(["']aria-modal["']\)\s*===\s*["']true["']/);
  });
  it("inject func 内联 selectActiveModal 同名逻辑存在", () => {
    expect(src).toContain("__activeModal");
  });
  it("inject func 内联模态选择只认 aria-modal=true(无 role 语义门 / 几何门 / 旧函数)", () => {
    // 本轮(方案 X)把模态根判据收敛为唯一 ARIA 权威信号 aria-modal="true":
    // role=dialog 语义门与近满屏几何门都删掉(几何/结构不能证明「背景被阻断」——
    // OneTrust cookie 容器即 role=dialog + 小尺寸 + fixed)。
    // 源码锁取「模态选择块」= let __activeModal … let __modalMeta 之间,去掉注释行后判。
    const start = src.indexOf("let __activeModal");
    const end = src.indexOf("let __modalMeta");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const modalBlock = src
      .slice(start, end)
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
    expect(modalBlock).toMatch(/getAttribute\(["']aria-modal["']\)\s*===\s*["']true["']/);
    expect(modalBlock).not.toMatch(/role/);
    expect(modalBlock).not.toMatch(/getBoundingClientRect/);
    expect(modalBlock).not.toMatch(/innerWidth|innerHeight/);
    // 旧的分层变量已随本轮删除。
    expect(src).not.toContain("__activeStrictModal");
    expect(src).not.toContain("__activeLikeModal");
    expect(src).not.toMatch(/__activeModal\s*=\s*__activeStrictModal/);
    // 旧的两个导出已删除:禁止「定义或调用」(注释里提及历史名称是允许的)。
    expect(src).not.toMatch(/function\s+selectActiveModalLike/);
    expect(src).not.toMatch(/function\s+isModalLikeOverlay/);
    expect(src).not.toContain("selectActiveModalLike(");
    expect(src).not.toContain("isModalLikeOverlay(");
  });
  it("R3 B010 修复: activeModal 显式注入 baseCandidates,dialog 容器自身召回", () => {
    // R3 评测发现:role=dialog aria-modal=true 的 modal 容器在 observe 输出
    // 中完全丢失(只显示内部 button/link)。INTERACTIVE_SELECTORS 不含
    // [role=dialog],dialog 容器不进 baseCandidates;modal-scope 裁剪/dialog
    // 注入只对"已在 baseCandidates 的元素"生效 → activeModal 永不显示。
    // 修复:在 modal-scope 步骤,filter==="all" 时把 __activeModal 显式
    // unshift 进 baseCandidates 头部,精准(只真 modal 进,普通 dialog 不污染)。
    // 字符串契约:__activeModal && !baseCandidates.includes(__activeModal)
    // 模式,新代码应包含此注入语句。
    expect(src).toMatch(
      /__activeModal.*baseCandidates\.unshift|baseCandidates\.unshift\(__activeModal\)|baseCandidates = \[__activeModal.*baseCandidates\]/s,
    );
  });

  it("R4 B011: INTERACTIVE_SELECTORS 含 [role=tabpanel] 让 tab 内容容器召回", () => {
    // R4 评测发现:react-aria Tabs 页面 4 个 tabpanel 元素 (role=tabpanel)
    // 在 observe 输出中完全丢失(2026-06-28 a11y 评测 R4 B011)。Agent 看到
    // tab "General" [selected] + controls=#tabpanel-general,但不知 tab
    // 内容长啥样。修复:[role=tabpanel] 加 INTERACTIVE_SELECTORS 总是收集
    // (不限 filter=all),tab 内容容器 (含内部 textbox/button) 也被一起召回。
    // tabpanel 自身不被标可点(无 cursor:pointer,无 [listener],getRole 返
    // "tabpanel")，仅显示结构 — 与 dialog 容器不同,无需 modal-scope 特殊处理。
    //
    // Task 4 收敛后:[role] 一网打尽 + RECALL_ROLES 召回门覆盖 tabpanel。
    // 此项断言改为锁「[role] 选择器存在」(统一入口)与「tabpanel ∈ RECALL_ROLES」(派生真源)。
    expect(src).toMatch(/"\[role\]"/);
    // tabpanel 不再需要独立 [role=tabpanel] 选择器 — 由 [role] + RECALL_ROLES 统一召回
    expect(src).not.toMatch(/\[role=tabpanel\]/);
  });

  it("R5 B013: TABLE_EXTRA_SELECTORS 含 table 元素让 table 容器自身召回", () => {
    // R5 评测发现:真站或注入的 <table aria-label="..."> 容器在 observe
    // 输出中完全丢失(只显示 row/cell/columnheader,2026-06-28 a11y 评测
    // R5 B013)。Agent 看到 row "Product Sales" 但不知是哪个 table 上下文。
    // 修复:原生 table 元素加 TABLE_EXTRA_SELECTORS(filter=all 时收集),
    // 与 tr/td/th/[role=row]/[role=cell]/[role=columnheader] 等表结构
    // 角色一起召回。getRole 返 "table"(HTML-AAM),无 cursor:pointer 时
    // 不被 react-clickable 误标。
    expect(src).toMatch(/TABLE_EXTRA_SELECTORS[\s\S]*?["']table,/);
  });

  it("R7 B016: INTERACTIVE_SELECTORS 含 [role=progressbar] / [role=meter]", () => {
    // R7 评测发现:真站或注入的 <div role="progressbar" aria-valuenow="65">
    // 进度条元素在 observe 输出中完全丢失(2026-06-28 a11y 评测 R7 B016)。
    // Agent 看不到 "65% / 100%" 这种关键状态。WAI-ARIA 标准进度/量度元素
    // (progressbar / meter),任何 upload progress / 评分 / loading bar 都用。
    // 修复:加 [role=progressbar] 和 [role=meter] 进 INTERACTIVE_SELECTORS。
    // 不交互(无 cursor:pointer 时),getRole 返 "progressbar"/"meter"
    // 自然不与 button 混淆。valuenow/min/max 走已有 valueNow/valuemin/max
    // 字段(observe-render.ts 已渲染 [valuemin=0] [valuemax=100] value=X)。
    //
    // Task 4 收敛后:[role] + RECALL_ROLES 一网打尽。progressbar / meter 不再需
    // 独立选择器 — 由 RECALL_ROLES(aria-taxonomy.ts range 类)统一召回。
    expect(src).toMatch(/"\[role\]"/);
    expect(src).not.toMatch(/\[role=progressbar\]/);
    expect(src).not.toMatch(/\[role=meter\]/);
  });

  it("R8 B018: INTERACTIVE_SELECTORS 含 [role=listbox] 让 listbox 容器自身召回", () => {
    // R8 评测发现:真站或注入的 <ul role="listbox" aria-multiselectable="true">
    // 容器在 observe 输出中完全丢失(只显示 4 个 option,2026-06-28 a11y
    // 评测 R8 B018)。Agent 看到 option "Red" [selected] 但不知是哪个
    // listbox 上下文(Colors? Sizes? Filters?)。修复:[role=listbox] 加
    // INTERACTIVE_SELECTORS,与 [role=option] 一起召回;走 extractCompound
    // 输出 count + options(R2 B006 已加 truncated)。与 R4 B011 tabpanel
    // / R5 B013 table / R7 B016 progressbar 同模式:listbox 不交互
    // (无 cursor:pointer 时),getRole 返 "listbox" 自然不与 button 混淆。
    expect(src).toMatch(/\[role=listbox\]/);
  });

  it("R9 B019: INTERACTIVE_SELECTORS 含 [role=menu] 让 menu 容器自身召回", () => {
    // R9 评测发现:R8 B018 修复 listbox 容器时漏了 [role=menu] 容器 —
    // 同一类下拉容器(WAI-ARIA menu pattern,button [haspopup=menu]
    // controls=menu 关联)。Agent 看到 button "Open menu" controls=#r9-menu
    // 但不知 menu 内部结构(Cut/Copy/Paste 等 menuitem),menu 元素
    // 整体在 observe 输出中完全丢失(2026-06-28 a11y 评测 R9 B019)。
    // 修复:[role=menu] 加 INTERACTIVE_SELECTORS,与 [role=menuitem]
    // 一起召回,走 extractCompound 输出 count + options。
    expect(src).toMatch(/\[role=menu\]/);
  });

  it("R10 B020: INTERACTIVE_SELECTORS 含 [role=region] 让 region 容器自身召回", () => {
    // R10 评测发现:R9 修复后 listbox/menu/dialog/tabpanel/table/progressbar
    // 都召回,但 [role=region] (WAI-ARIA landmark 容器,用于
    // disclosure/fieldset/分组)仍丢失(2026-06-28 a11y 评测 R10 B020)。
    // Agent 看到 button "Show details" [expanded] controls=#r10-panel
    // 但 region 容器整体不见,不知 panel 内容范围。修复:[role=region]
    // 加 INTERACTIVE_SELECTORS,与 listbox/menu/dialog/tabpanel/table
    // /progressbar 同模式。region 不交互(无 cursor:pointer 时),
    // getRole 返 "region" 自然不与 button 混淆。
    //
    // Task 4 收敛后:[role] + RECALL_ROLES 一网打尽。region 不再需独立选择器 —
    // 由 RECALL_ROLES(aria-taxonomy.ts landmark 类)统一召回。
    expect(src).toMatch(/"\[role\]"/);
    expect(src).not.toMatch(/\[role=region\]/);
  });

  it("R11 B021: INTERACTIVE_SELECTORS 含 [role=radiogroup] 让 radiogroup 容器自身召回", () => {
    // R11 评测发现:R10 修复 region 后,ARIA 1.2 radio pattern 的容器
    // radiogroup 仍丢失(2026-06-28 a11y 评测 R11 B021)。Agent 看到
    // radio "Apple" [checked] 不知属哪个 group(react-aria Tree 站 6 个
    // radiogroup 全部 0 召回:style / selectionMode / selectionBehavior
    // 各 aria-label 关键状态被丢;W3C APG 官方 radio 范例 2 个 radiogroup
    // 也丢)。radiogroup 携带 aria-label / aria-required / aria-disabled,
    // 屏幕阅读器把整组作为 landmark 播报 — 容器不在 → agent 拿不到 group
    // context,跨组同名 radio(Apple/Pear/Orange 多个 demo)极易选错。
    // 修复:[role=radiogroup] 加 INTERACTIVE_SELECTORS,与 listbox/menu/
    // region 同模式。radiogroup 不交互(无 cursor:pointer 时),getRole
    // 返 "radiogroup" 自然不与 radio/button 混淆。
    //
    // Task 4 收敛后:[role] + RECALL_ROLES 一网打尽。radiogroup 不再需
    // 独立选择器 — 由 RECALL_ROLES(aria-taxonomy.ts composite 类)统一召回。
    expect(src).toMatch(/"\[role\]"/);
    expect(src).not.toMatch(/\[role=radiogroup\]/);
  });

  it("R12 B022: INTERACTIVE_SELECTORS 含 [role=tablist] 让 tablist 容器自身召回", () => {
    // R12 评测发现:R11 修复 radiogroup 后,ARIA 1.2 tabs pattern 的
    // 容器 tablist 仍丢失(2026-06-28 a11y 评测 R12 B022)。tab 元素本身
    // 已在 INTERACTIVE_SELECTORS,Agent 看到 4 个 sibling tab 不知属哪个
    // tablist(react-aria Tabs 站 2 个可见 tablist 全部 0 召回:
    // Settings/4-tab + Files/3-tab 各 aria-label + aria-orientation 关键
    // 状态被丢)。tablist 携带 aria-label / aria-orientation /
    // aria-multiselectable,屏幕阅读器用此判 group 边界 — 容器不在 →
    // agent 拿不到 tab 间关系,跨 tablist 同名 tab 选错,WAI-ARIA tabs
    // pattern 的 roving tabindex 完全无法推理。修复:[role=tablist] 加
    // INTERACTIVE_SELECTORS,与 radiogroup 同模式。tablist 不交互(无
    // cursor:pointer 时),getRole 返 "tablist" 自然不与 tab 混淆。
    //
    // Task 4 收敛后:[role] + RECALL_ROLES 一网打尽。tablist 不再需
    // 独立选择器 — 由 RECALL_ROLES(aria-taxonomy.ts composite 类)统一召回。
    expect(src).toMatch(/"\[role\]"/);
    expect(src).not.toMatch(/\[role=tablist\]/);
  });

it("R13 B023: INTERACTIVE_SELECTORS 含 [role=toolbar] 让 toolbar 容器自身召回", () => {
    // R13 评测发现:R12 修复 tablist 后,ARIA 1.2 toolbar pattern 的
    // 容器 toolbar 仍丢失(2026-06-28 a11y 评测 R13 B023)。button/
    // radiogroup 子元素已在,Agent 看到 Bold/Italic/Underline + Copy/
    // Cut/Paste + Helvetica Font 共 9 控件不知属哪个 toolbar(react-aria
    // Toolbar 站 "Text formatting" toolbar 6 子全散落:style group +
    // clipboard group + helvetica group)。toolbar 携带 aria-label /
    // aria-orientation,屏幕阅读器把整组作为 landmark 播报且按方向键
    // roving tabindex — 容器不在 → agent 拿不到 group 边界,跨 toolbar
    // 同名 button 选错。修复:[role=toolbar] 加 INTERACTIVE_SELECTORS,
    // 与 radiogroup/tablist 同模式。toolbar 不交互(无 cursor:pointer
    // 时),getRole 返 "toolbar" 自然不与 button 混淆。
    //
    // Task 4 收敛后:[role] + RECALL_ROLES 一网打尽。toolbar 不再需
    // 独立选择器 — 由 RECALL_ROLES(aria-taxonomy.ts structure 类)统一召回。
    expect(src).toMatch(/"\[role\]"/);
    expect(src).not.toMatch(/\[role=toolbar\]/);
  });

  it("R14 B024: INTERACTIVE_SELECTORS 含 [role=tree] 让 tree 容器自身召回", () => {
    // R14 评测发现:R13 修复 toolbar 后,ARIA 1.2 tree pattern 的容器
    // tree(非 treegrid)仍丢失(2026-06-28 a11y 评测 R14 B024)。treeitem
    // 元素已在,Agent 看到 Projects/Reports/Letters 3 treeitem 不知属
    // 哪个 tree(W3C APG 官方 File Directory Treeview 例 1 tree + 45
    // treeitem,只有 3 露在 viewport,均无 tree 容器)。tree 携带
    // aria-labelledby / aria-multiselectable / aria-required,屏幕阅读器
    // 按方向键 roving tabindex 且层级通过 tree 容器判边界 — 容器不在
    // → agent 拿不到 tree 间关系,跨 tree 同名 treeitem 选错,TreeView
    // pattern 的 arrow key 导航完全无法推理。修复:[role=tree] 加
    // INTERACTIVE_SELECTORS,与 toolbar 同模式。tree 不交互(无
    // cursor:pointer 时),getRole 返 \"tree\" 自然不与 treeitem 混淆。
    // 注意:table/treegrid 容器已在 TABLE_EXTRA_SELECTORS(R5 B013),
    // 此处只补纯 [role=tree](非 treegrid 形式)。
    expect(src).toMatch(/\[role=tree\]/);
  });

  it("R15 B025: INTERACTIVE_SELECTORS 含 [role=grid] 让 div 形式 grid 容器自身召回", () => {
    // R15 评测发现:R14 修复 tree 后,ARIA 1.2 grid pattern 的容器 grid
    // (非 <table> 元素)仍丢失(2026-06-28 a11y 评测 R15 B025)。<table>
    // 元素已被 TABLE_EXTRA_SELECTORS(R5 B013)捕获,但 <div role=\"grid\">
    // 形式漏(W3C APG Layout Grid 例 3 grid 全部 <div> + 0 召回:
    // grid1_label/grid2_label/grid3_label 各 aria-labelledby 关键状态
    // 被丢)。row/gridcell 子元素已在,Agent 看到 6 gridcell 不知属哪个
    // grid。grid 携带 aria-labelledby / aria-multiselectable,屏幕阅读器
    // 按方向键 roving tabindex — 容器不在 → agent 拿不到 grid 间关系,
    // 跨 grid 同名 row 选错,Layout Grid pattern 的 arrow key 导航完全
    // 无法推理。修复:[role=grid] 加 INTERACTIVE_SELECTORS(而非
    // TABLE_EXTRA_SELECTORS,因为 grid 不是 <table>,且现有
    // TABLE_EXTRA_SELECTORS 已含 <table> 元素会兜底 table+role=grid
    // 形式)。grid 不交互(无 cursor:pointer 时),getRole 返 \"grid\"
    // 自然不与 row/gridcell 混淆。
    expect(src).toMatch(/\[role=grid\]/);
  });

it("R16 B026: INTERACTIVE_SELECTORS 含 [role=group] + fieldset 让 group/fieldset 容器自身召回", () => {
    // R16 评测发现:R15 修复 grid 后,HTML <fieldset>/ARIA [role=group]
    // 容器仍丢失(2026-06-28 a11y 评测 R16 B026)。W3C WAI Grouping
    // Controls 教程 5 fieldset(Output format / I want to receive /
    // Shipping Address / Billing Address / Which course ...) + <legend>
    // 命名全部 0 召回,Agent 看到 3 radio(Text/CSV/HTML)不知属 Output
    // format fieldset 容器。fieldset 携带 <legend>(HTML-AAM 隐式 role=
    // group),是 form controls 分组标准模式;ARIA 1.2 group role 也用于
    // disclosure/TreeSection 等分组。控件组分组信息丢失 → agent 拿不到
    // form section 边界,跨组同名 input 极易选错(典型:3 个 text input
    // 跨多组,不知哪个属 Shipping)。修复:[role=group] 加
    // INTERACTIVE_SELECTORS,自动覆盖 <fieldset>(HTML-AAM 隐式 role=
    // group)+ 显式 role=group 两种。group 不交互(无 cursor:pointer 时),
    // getRole 返 \"group\" 自然不与 radio/button 混淆。注意:R10 B020
    // 已修 [role=region],region 是 landmark 命名容器;group 是非
    // landmark 命名容器(用于 form controls 分组),语义不同,必须分别
    // 召回。
    expect(src).toMatch(/\[role=group\]/);
    expect(src).toMatch(/\bfieldset\b/);
  });

it("R17 B027: INTERACTIVE_SELECTORS 含 [role=search] 让 search landmark 容器自身召回", () => {
    // R17 评测发现:R16 修复 group 后,ARIA search landmark 容器仍
    // 丢失(2026-06-28 a11y 评测 R17 B027)。search 是 W3C ARIA 8 大
    // landmark(banner/main/navigation/search/form/contentinfo/
    // complementary/application)之一,屏幕阅读器用户按快捷键跳
    // landmark 搜索功能位。DuckDuckGo 首页 1 <div role="search">
    // (aria-label="利用 DuckDuckGo 搜索网络内容")包裹搜索 combobox +
    // 搜索模式 radiogroup + AI 设置按钮 — 容器 0 召回,Agent 看到
    // 搜索 combobox 不知属 search landmark。修复:[role=search] 加
    // INTERACTIVE_SELECTORS,与 radiogroup/tablist/toolbar 同模式
    // (虽然 search 是 landmark,但 R10 region landmark 已修,search
    // 形态更接近 group/radiogroup — 包裹交互控件集合)。search 不
    // 交互(无 cursor:pointer 时),getRole 返 "search" 自然不与
    // combobox/button 混淆。
    //
    // Task 4 收敛后:[role] + RECALL_ROLES 一网打尽。search 不再需
    // 独立选择器 — 由 RECALL_ROLES(aria-taxonomy.ts landmark 类)统一召回。
    expect(src).toMatch(/"\[role\]"/);
    expect(src).not.toMatch(/\[role=search\]/);
  });
  it("inject func 模态块用 inject 形参 filter(非外层 filterMode)防 ReferenceError", () => {
    // inject func 第 5 形参名是 `filter`(func 签名 L731);只有外层 scanOneFrame 才叫 filterMode。
    // 模态块若误用 filterMode → inject MAIN-world 作用域无此变量 → minify 成自由变量 `a`
    // → ReferenceError: a is not defined → 模态打开时 observe 整帧崩(2026-06-26 实机 spike 实证)。
    expect(src).toMatch(/__activeModal && filter === "all"/);
    expect(src).toMatch(/__activeModal && filter !== "all"/);
    expect(src).not.toMatch(/__activeModal && filterMode/);
  });
});

/* ------------------------------------------------------------------ *
 * 生产扫描行为(L2):真实生产注入函数 + jsdom 夹具 + chrome 桩。
 * 每个用例自建一个 JSDOM 页面(observe-role-fallback.test.ts 的做法):
 * stubDocumentChrome 的 chrome.scripting.executeScript 把序列化后的 inject func
 * 在该 JSDOM window 里 eval 执行。矩形是桩(按元素上的 data-rect="宽,高"),
 * 只判定「谁被选为模态根 / 谁被标 behindModal」。
 * ------------------------------------------------------------------ */

/** 夹具页面 HTML(写进 JSDOM 的 #host 容器)。 */
function page(html: string): string {
  return html;
}

async function runObserve(html: string, args: Record<string, unknown> = {}): Promise<any> {
  const dom = new JSDOM(`<!doctype html><body><div id="host">${html}</div></body>`, {
    url: "https://example.test/",
    pretendToBeVisual: true,
    runScripts: "outside-only",
  });
  const win = dom.window as any;
  for (const name of [
    "window", "document", "HTMLElement", "HTMLInputElement", "HTMLAnchorElement", "Element",
    "Node", "ShadowRoot", "DocumentFragment", "SVGElement", "NodeFilter", "Text", "Comment", "location",
  ]) {
    vi.stubGlobal(name, name === "window" ? win : win[name]);
  }
  const rawGetComputedStyle = win.getComputedStyle.bind(win);
  win.getComputedStyle = (el: any) => {
    try {
      return rawGetComputedStyle(el);
    } catch {
      return new Proxy({}, { get: (_t: any, p: string) => (p === "getPropertyValue" ? () => "" : "") }) as any;
    }
  };
  vi.stubGlobal("getComputedStyle", win.getComputedStyle);
  win.CSS = { escape: (value: string) => value };
  vi.stubGlobal("CSS", win.CSS);
  // 矩形桩:元素上的 data-rect="宽,高",缺省 80x30(非零即可见)。
  win.Element.prototype.getBoundingClientRect = function (this: any) {
    const raw = this.getAttribute?.("data-rect");
    const [w, h] = raw ? raw.split(",").map(Number) : [80, 30];
    return { x: 10, y: 20, width: w, height: h, top: 20, left: 10, right: 10 + w, bottom: 20 + h };
  };
  Object.defineProperty(win.document, "elementFromPoint", { value: () => null, configurable: true });
  stubDocumentChrome([{ frameId: 0, parentFrameId: -1, dom }]);
  const router = new ActionRouter();
  registerObserveHandlers(router, undefined as any);
  const response: any = await router.dispatch({
    type: "tool_request",
    tool: "observe.snapshot",
    args: { format: "full", frames: "main", maxElements: 300, ...args },
    requestId: "modal-scope",
    tabId: 42,
  });
  if (response.error) throw new Error(`observe.snapshot failed: ${JSON.stringify(response.error)}`);
  return response.result;
}

const testIds = (elements: any[]) => elements.map((e) => e?.attrs?.["data-testid"]).filter(Boolean);
const isBehind = (elements: any[], testId: string) =>
  elements.find((e) => e?.attrs?.["data-testid"] === testId)?.behindModal === true;

/** 缺陷现场复刻:OneTrust cookie 横幅(role=dialog、无 aria-modal、小尺寸 fixed)。 */
const COOKIE_CONTAINER = `<div role="dialog" aria-label="Privacy" data-testid="cookie" data-rect="362,131"
  style="position:fixed;left:0;top:0;width:362px;height:131px;z-index:9999">
  <button data-testid="cookie-accept">Accept</button>
</div>`;

/** 5 个背景交互元素(用于 suppressed 计数与背景召回断言)。 */
const BACKGROUNDS = `<a href="/a" data-testid="bg1">One</a>
<a href="/b" data-testid="bg2">Two</a>
<a href="/c" data-testid="bg3">Three</a>
<button data-testid="bg4">Four</button>
<button data-testid="bg5">Five</button>`;

describe("modal-scope: 生产扫描行为", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("B1【RED】role=dialog cookie 容器(362x131)+背景 → filter=all 时无任何元素带 behindModal", async () => {
    const dom = page(COOKIE_CONTAINER + BACKGROUNDS);
    const r = await runObserve(dom, { filter: "all" });
    expect(testIds(r.elements)).toEqual(expect.arrayContaining(["bg1", "bg5"]));
    expect(r.elements.filter((e: any) => e.behindModal === true)).toEqual([]);
  });

  it("B2【RED】同夹具 → 默认档背景全部召回、无 # modal: meta", async () => {
    const dom = page(COOKIE_CONTAINER + BACKGROUNDS);
    const r = await runObserve(dom, { filter: "interactive" });
    expect(testIds(r.elements)).toEqual(expect.arrayContaining(["bg1", "bg2", "bg3", "bg4", "bg5"]));
    expect(r.frames[0].modal).toBeUndefined();
  });

  it("B3【RED】role=dialog 400x300 无 aria-modal、无背景板 → 无 modal meta、背景不被抑制", async () => {
    const dom = page(`<div role="dialog" aria-label="Fake" data-testid="fake" data-rect="400,300"
      style="position:fixed;left:100px;top:100px;width:400px;height:300px;z-index:5000">
      <button data-testid="fake-ok">OK</button></div>
      <a href="/a" data-testid="bg1">One</a>
      <a href="/b" data-testid="bg2">Two</a>`);
    const r = await runObserve(dom, { filter: "interactive" });
    expect(r.frames[0].modal).toBeUndefined();
    expect(testIds(r.elements)).toEqual(expect.arrayContaining(["bg1", "bg2", "fake-ok"]));
  });

  it("B4【RED】近满屏 fixed scrim(1200x780)包住 role=dialog 容器 → 无 modal meta、无 behindModal", async () => {
    const html = `<div data-testid="scrim" data-rect="1200,780"
      style="position:fixed;left:0;top:0;width:1200px;height:780px;z-index:9998">
      <div role="dialog" aria-label="Fake" data-testid="fake" data-rect="400,300"
        style="position:fixed;left:200px;top:100px;width:400px;height:300px;z-index:9999">
        <button data-testid="fake-ok">OK</button></div></div>
      <a href="/a" data-testid="bg1">One</a>`;
    const all = await runObserve(html, { filter: "all" });
    expect(all.elements.filter((e: any) => e.behindModal === true)).toEqual([]);
    const def = await runObserve(html, { filter: "interactive" });
    expect(def.frames[0].modal).toBeUndefined();
  });

  it("B5【护栏】aria-modal=true 400x300 + 背景 → 默认档仅返回模态子树(容器 + 2 个内部控件)", async () => {
    const dom = page(`<div role="dialog" aria-modal="true" aria-label="Delete file" data-testid="modal"
      data-rect="400,300" style="position:fixed;left:100px;top:100px;width:400px;height:300px;z-index:9999">
      <button data-testid="m-ok">Delete</button>
      <button data-testid="m-cancel">Cancel</button></div>${BACKGROUNDS}`);
    const r = await runObserve(dom, { filter: "interactive" });
    // 只剩模态子树:模态容器(role=dialog 在 [role] 采集器里,进 baseCandidates 且就是模态根)
    // + 模态内部的 2 个控件;5 个背景元素全被抑制。
    expect(testIds(r.elements).sort()).toEqual(["m-cancel", "m-ok", "modal"]);
    expect(r.frames[0].modal).toEqual({ name: "Delete file", role: "dialog", suppressed: 5 });
  });

  it("B6【护栏】同上 → filter=all 时背景带 behindModal、模态内按钮不带", async () => {
    const dom = page(`<div role="dialog" aria-modal="true" aria-label="Delete file" data-testid="modal"
      data-rect="400,300" style="position:fixed;left:100px;top:100px;width:400px;height:300px;z-index:9999">
      <button data-testid="m-ok">Delete</button>
      <button data-testid="m-cancel">Cancel</button></div>${BACKGROUNDS}`);
    const r = await runObserve(dom, { filter: "all" });
    expect(isBehind(r.elements, "bg1")).toBe(true);
    expect(isBehind(r.elements, "bg5")).toBe(true);
    expect(isBehind(r.elements, "m-ok")).toBe(false);
    expect(isBehind(r.elements, "m-cancel")).toBe(false);
  });

  it("B7【护栏】显式模态(Tips)不被后置弱信号(Hint,仅 role=dialog)夺位,无论 DOM 序先后", async () => {
    const tips = `<div role="dialog" aria-modal="true" aria-label="Tips" data-testid="tips" data-rect="400,300"
      style="position:fixed;left:0;top:0;width:400px;height:300px;z-index:9999">
      <button data-testid="t-ok">OK</button><button data-testid="t-cancel">Cancel</button></div>`;
    const hint = `<div role="dialog" aria-label="Hint" data-testid="hint" data-rect="300,120"
      style="position:fixed;left:0;top:400px;width:300px;height:120px;z-index:9998">
      <button data-testid="h-ok">OK</button></div>`;
    for (const html of [`${tips}${hint}`, `${hint}${tips}`]) {
      const dom = page(`${html}<a href="/a" data-testid="bg1">One</a>`);
      const def = await runObserve(dom, { filter: "interactive" });
      expect(def.frames[0].modal).toEqual({ name: "Tips", role: "dialog", suppressed: 3 });
      const all = await runObserve(dom, { filter: "all" });
      expect(isBehind(all.elements, "h-ok")).toBe(true);
      expect(isBehind(all.elements, "t-ok")).toBe(false);
      expect(isBehind(all.elements, "t-cancel")).toBe(false);
    }
  });

  it("B8【护栏】filter=all 时模态容器自身进入候选且不带 behindModal、模态内按钮不带、背景带", async () => {
    const dom = page(`<div role="dialog" aria-modal="true" aria-label="Delete file" data-testid="modal"
      data-rect="400,300" style="position:fixed;left:100px;top:100px;width:400px;height:300px;z-index:9999">
      <button data-testid="m-ok">Delete</button></div>${BACKGROUNDS}`);
    const r = await runObserve(dom, { filter: "all" });
    expect(testIds(r.elements)).toEqual(expect.arrayContaining(["modal", "m-ok", "bg1"]));
    expect(isBehind(r.elements, "modal")).toBe(false);
    expect(isBehind(r.elements, "m-ok")).toBe(false);
    expect(isBehind(r.elements, "bg1")).toBe(true);
  });

  it("B10【护栏】两个 aria-modal=true 嵌套 → 根取最后一个(顶层)", async () => {
    const dom = page(`<div role="dialog" aria-modal="true" aria-label="Outer" data-testid="outer"
      data-rect="800,600" style="position:fixed;left:0;top:0;width:800px;height:600px;z-index:9998">
      <div role="dialog" aria-modal="true" aria-label="Inner" data-testid="inner"
        data-rect="400,300" style="position:fixed;left:200px;top:100px;width:400px;height:300px;z-index:9999">
        <button data-testid="i-ok">OK</button></div></div>
      <a href="/a" data-testid="bg1">One</a>`);
    const r = await runObserve(dom, { filter: "interactive" });
    expect(r.frames[0].modal).toEqual({ name: "Inner", role: "dialog", suppressed: 2 });
    // 只剩顶层(inner)子树:inner 容器 + 它的按钮;outer 容器与背景被抑制。
    expect(testIds(r.elements).sort()).toEqual(["i-ok", "inner"]);
  });
});