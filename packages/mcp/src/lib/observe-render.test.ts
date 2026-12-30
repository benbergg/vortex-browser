/**
 * Description: N0002 R1 — renderObserveTree/renderObserveCompact 渲染
 *   [autocomplete=...] 与 [pressed] 两个新 a11y 状态字段。
 *
 *   背景(MUI Autocomplete/各种 a11y 标准角色):
 *   - aria-autocomplete=list/both/none 是 combobox 必报字段,缺它 agent
 *     不知 combobox 弹 listbox 还是 inline;
 *   - aria-pressed=true/false 是 toggle button 的标准状态(MUI ToggleButton、
 *     aria-pressed 字体的 Bold/Italic 按钮),与 [active] 语义不同(active
 *     来自 aria-activedescendant/is-active)。历史 observe.ts:1750 把
 *     aria-pressed 合并到 active 丢 toggle 语义,本次独立。
 *
 *   渲染:与 [level=2] / [haspopup:menu] 同段,贴近现有 flag 风格。
 *   - [autocomplete=list] [autocomplete=both] [autocomplete=none]
 *   - [pressed] (true 时输出,false 不输出避免噪声,与 checked 同步)
 */
import { describe, it, expect } from "vitest";
import { renderObserveTree, renderObserveCompact } from "./observe-render.js";
import type { CompactElement, CompactObserve } from "./observe-render.js";

function mkEl(overrides: Partial<CompactElement>): CompactElement {
  return {
    index: 0,
    tag: "div",
    role: "combobox",
    name: "",
    frameId: 0,
    ...overrides,
  };
}

function mkObserve(elements: CompactElement[]): CompactObserve {
  return {
    snapshotId: "s1",
    url: "https://example.com/",
    frames: [],
    elements,
  };
}

it("renders keyboard focus separately from active in both formats", () => {
  const data = mkObserve([
    mkEl({ index: 0, state: { active: true } }),
    mkEl({ index: 1, state: { focused: false } }),
    mkEl({ index: 2 }),
    mkEl({ index: 3, state: { focused: true } }),
  ]);
  for (const render of [renderObserveTree, renderObserveCompact]) {
    const text = render(data, null);
    expect(text).toMatch(/@e0.*\[active\]/);
    expect(text.match(/\[focused\]/g)).toHaveLength(1);
    expect(text).toMatch(/@e3.*\[focused\]/);
  }
});

describe("target scope hover limitation", () => {
  it("is visible in both text formats", () => {
    const data = { ...mkObserve([]), frames: [{ frameId: 0, parentFrameId: -1, url: "https://example.com/", offset: { x: 0, y: 0 }, elementCount: 0, truncated: false, scanned: true, hoverControlsUnavailable: "target-scope" as const }] };
    expect(renderObserveTree(data, null)).toContain("hover reveal unavailable for target scope");
    expect(renderObserveCompact(data, null)).toContain("hover reveal unavailable for target scope");
  });
});

describe("observe-render: aria-autocomplete 渲染 (N0002 R1 B003)", () => {
  it("combobox + state:{autocomplete:'list'} → 输出行含 [autocomplete=list]", () => {
    const out = renderObserveTree(
      mkObserve([mkEl({ index: 0, name: "Country", state: { autocomplete: "list" } })]),
      null,
    );
    expect(out).toMatch(/\[autocomplete=list\]/);
  });

  it("combobox + state:{autocomplete:'both'} → [autocomplete=both]", () => {
    const out = renderObserveTree(
      mkObserve([mkEl({ index: 0, name: "Tag", state: { autocomplete: "both" } })]),
      null,
    );
    expect(out).toMatch(/\[autocomplete=both\]/);
  });

  it("combobox 不带 autocomplete → 不含 [autocomplete=", () => {
    const out = renderObserveTree(
      mkObserve([mkEl({ index: 0, name: "Plain" })]),
      null,
    );
    expect(out).not.toMatch(/\[autocomplete=/);
  });

  it("renderObserveCompact 同样渲染 autocomplete(统一 CompactElement 形状)", () => {
    const out = renderObserveCompact(
      mkObserve([mkEl({ index: 0, name: "C", state: { autocomplete: "list" } })]),
      null,
    );
    expect(out).toMatch(/\[autocomplete=list\]/);
  });
});

describe("observe-render: aria-pressed 独立渲染 (N0002 R1 B004)", () => {
  it("button + state:{pressed:true} → 输出行含 [pressed]", () => {
    const out = renderObserveTree(
      mkObserve([
        { ...mkEl({ index: 0, name: "Bold", role: "button" }), state: { pressed: true } },
      ]),
      null,
    );
    expect(out).toMatch(/\[pressed\]/);
  });

  it("button 不带 pressed → 不含 [pressed]", () => {
    const out = renderObserveTree(
      mkObserve([mkEl({ index: 0, name: "Plain", role: "button" })]),
      null,
    );
    expect(out).not.toMatch(/\[pressed\]/);
  });

  it("renderObserveCompact 同样渲染 pressed", () => {
    const out = renderObserveCompact(
      mkObserve([
        { ...mkEl({ index: 0, name: "Italic", role: "button" }), state: { pressed: true } },
      ]),
      null,
    );
    expect(out).toMatch(/\[pressed\]/);
  });
});

describe("observe-render: listbox options 截断提示 (N0002 R2 B006)", () => {
  function mkListboxEl(opts: Partial<CompactElement>): CompactElement {
    return { index: 0, tag: "div", role: "listbox", name: "Favorite animal", frameId: 0, ...opts };
  }

  it("count=6 options 全列 6 个,无 truncated 提示", () => {
    const out = renderObserveTree(
      mkObserve([
        mkListboxEl({
          compound: {
            role: "listbox",
            count: 6,
            options: ["Aardvark", "Cat", "Dog", "Kangaroo", "Panda", "Snake"],
          },
        }),
      ]),
      null,
    );
    expect(out).toMatch(/options=Aardvark\|Cat\|Dog\|Kangaroo\|Panda\|Snake/);
    expect(out).not.toMatch(/\+6 more/);
    expect(out).not.toMatch(/\+0 more/);
  });

  it("count=8 options 截到 6 + '+2 more'(R2 B006 透明截断)", () => {
    const out = renderObserveTree(
      mkObserve([
        mkListboxEl({
          compound: {
            role: "listbox",
            count: 8,
            options: ["O1", "O2", "O3", "O4", "O5", "O6"],
            truncated: 2,
          },
        }),
      ]),
      null,
    );
    expect(out).toMatch(/options=O1\|O2\|O3\|O4\|O5\|O6/);
    expect(out).toMatch(/\+2 more/);
  });
});

describe("observe-render: blankShell 空壳 SPA 渲染", () => {
  function mkBlankData(blankShell?: { root: string; rootLen: number; framework: string }) {
    return {
      snapshotId: "s1",
      url: "https://x/app",
      elements: [],
      frames: [
        {
          frameId: 0,
          parentFrameId: -1,
          url: "https://x/app",
          offset: { x: 0, y: 0 },
          elementCount: 0,
          truncated: false,
          scanned: true,
          ...(blankShell ? { blankShell } : {}),
        },
      ],
    } as unknown as CompactObserve;
  }

  it("blankShell frame → 输出 # blank-shell: 提示行含 framework/root", () => {
    const out = renderObserveTree(mkBlankData({ root: "#root", rootLen: 0, framework: "umi" }), null);
    expect(out).toContain("# blank-shell:");
    expect(out).toContain("umi");
    expect(out).toContain("#root");
  });

  it("renderObserveCompact 同样渲染 # blank-shell:", () => {
    const out = renderObserveCompact(mkBlankData({ root: "#app", rootLen: 12, framework: "react" }), null);
    expect(out).toContain("# blank-shell:");
    expect(out).toContain("react");
  });

  it("无 blankShell → 不输出该行(向后兼容)", () => {
    expect(renderObserveTree(mkBlankData(), null)).not.toContain("# blank-shell:");
  });

  it("F1:仅子 frame(frameId≠0)带 blankShell → 主页不输出 # blank-shell:", () => {
    const data = {
      snapshotId: "s3", url: "https://x/app", elements: [],
      frames: [
        { frameId: 0, parentFrameId: -1, url: "https://x/app", offset: { x: 0, y: 0 }, elementCount: 3, truncated: false, scanned: true },
        { frameId: 1, parentFrameId: 0, url: "https://embed/child", offset: { x: 0, y: 0 }, elementCount: 0, truncated: false, scanned: true, blankShell: { root: "#root", rootLen: 0, framework: "react" } },
      ],
    } as unknown as CompactObserve;
    expect(renderObserveTree(data, null)).not.toContain("# blank-shell:");
  });
});
