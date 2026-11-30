// packages/vortex-bench/tests/observe-parser.test.ts
import { describe, it, expect } from "vitest";
import { parseObserveSnapshot } from "../src/runner/observe-parser.js";
import { renderObserveCompact, renderObserveTree } from "../../mcp/src/lib/observe-render.js";

const SAMPLE = `SnapshotId: snap-abc
URL: http://localhost:5173/synth/cursor-pointer-div.html
Title: cursor pointer
Viewport: 1280x720, scrollY=0/2000

@h1:e0 [button] "保存" bbox=[10,20,80,30]
@h1:e1 [div] "打开菜单" [active] bbox=[100,200,120,40]
@h1:e2 [div] bbox=[300,400,50,50]
@h1:f1e0 [link] "子框按钮" bbox=[5,5,60,20]

# frame 1 scanned, 0 interactive elements (url=about:srcdoc)
# frame 1 offset=[40,400]`;

describe("renderer collapsed state parser seam", () => {
  it.each([
    ["tree", renderObserveTree], ["flat", renderObserveCompact],
  ] as const)("preserves rows and flags from %s renderer", (format, render) => {
    const data = { snapshotId: "snap", url: "https://x/", elements: [
      { index: 0, frameId: 0, tag: "div", role: "tree", name: "Root" },
      { index: 1, parentIndex: 0, frameId: 1, tag: "div", role: "treeitem", name: "Menu", state: { expanded: false, required: true, haspopup: "menu" }, bbox: [1, 2, 3, 4] as [number, number, number, number] },
      { index: 2, parentIndex: 0, frameId: 0, tag: "div", role: "treeitem", name: "Leaf" },
    ] };
    const parsed = parseObserveSnapshot(render(data, "abcd", true));
    expect(parsed.rows).toHaveLength(3);
    expect(parsed.rows[0]).toMatchObject({ role: "tree", name: "Root", ref: "@abcd:e0" });
    expect(parsed.rows[1]).toMatchObject({ role: "treeitem", name: "Menu", ref: "@abcd:f1e1", frameId: 1, flags: ["required", "collapsed", "haspopup:menu"], bbox: [1, 2, 3, 4] });
    expect(parsed.rows[2]).toMatchObject({ name: "Leaf", ref: "@abcd:e2", flags: [] });
    if (format === "tree") {
      expect(parsed.rows.map(row => [row.depth, row.parentRef])).toEqual([[0, null], [1, "@abcd:e0"], [1, "@abcd:e0"]]);
    }
  });
});

describe("parseObserveSnapshot", () => {
  it.each([
    '- button "x" [ref=@e0] [checked] [live=polite] [atomic=false] [relevant=additions text] [cursor=pointer] [listener] bbox=[1,2,3,4]',
    '@e0 [button] "x" [checked] [live=polite] [atomic=false] [relevant=additions text] [listener] bbox=[1,2,3,4]',
  ])("preserves following flags after live attributes: %s", line => {
    const row = parseObserveSnapshot(line).rows[0];
    expect(row.flags).toContain("checked");
    expect(row.flags).toContain("listener");
    expect(row.flags).not.toContain("live");
    expect(row.bbox).toEqual([1,2,3,4]);
  });
  it("解析头部 snapshotId / url / viewport", () => {
    const p = parseObserveSnapshot(SAMPLE);
    expect(p.header.snapshotId).toBe("snap-abc");
    expect(p.header.url).toContain("cursor-pointer-div.html");
    expect(p.header.viewport).toEqual({ width: 1280, height: 720, scrollY: 0, scrollHeight: 2000 });
  });

  it("解析带 name 的元素行", () => {
    const p = parseObserveSnapshot(SAMPLE);
    const r0 = p.rows[0];
    expect(r0.ref).toBe("@h1:e0");
    expect(r0.role).toBe("button");
    expect(r0.name).toBe("保存");
    expect(r0.bbox).toEqual([10, 20, 80, 30]);
    expect(r0.frameId).toBe(0);
  });

  it("解析 state flags", () => {
    const p = parseObserveSnapshot(SAMPLE);
    expect(p.rows[1].flags).toEqual(["active"]);
    expect(p.rows[1].name).toBe("打开菜单");
  });

  it("无 name 的行 name=null", () => {
    const p = parseObserveSnapshot(SAMPLE);
    expect(p.rows[2].name).toBeNull();
    expect(p.rows[2].role).toBe("div");
  });

  it("子 frame 行解析出 frameId", () => {
    const p = parseObserveSnapshot(SAMPLE);
    expect(p.rows[3].ref).toBe("@h1:f1e0");
    expect(p.rows[3].frameId).toBe(1);
  });

  it("解析 frame offset 行", () => {
    const p = parseObserveSnapshot(SAMPLE);
    expect(p.frameOffsets[1]).toEqual([40, 400]);
  });

  it("无 bbox 的行 bbox=null(无 includeBoxes 场景)", () => {
    const p = parseObserveSnapshot("SnapshotId: s\nURL: u\n\n@e0 [button] \"x\"");
    expect(p.rows[0].bbox).toBeNull();
  });

  it("容忍值域控件 value= 段不丢行(2026-06-02 dogfood W/X)", () => {
    // observe-render 给 slider/spinbutton/progressbar 注入 value= 段(裸 token
    // 或带引号),解析器须容忍跳过、行仍被识别(否则值域控件行整行失配被丢)。
    const text = `SnapshotId: s
URL: u

@e0 [slider] "音量" value=30/100
@e1 [spinbutton] "数量" [required] value=4
@e2 [slider] "评分" value="3 of 5 stars" bbox=[1,2,3,4]
@e3 [button] "普通"`;
    const p = parseObserveSnapshot(text);
    expect(p.rows).toHaveLength(4);
    expect(p.rows[0].role).toBe("slider");
    expect(p.rows[0].name).toBe("音量");
    // value= 后仍能解析 flags 与 bbox。
    expect(p.rows[1].flags).toEqual(["required"]);
    expect(p.rows[2].name).toBe("评分");
    expect(p.rows[2].bbox).toEqual([1, 2, 3, 4]);
    expect(p.rows[3].name).toBe("普通");
  });

  it("容忍含冒号的 flag [sort:asc]/[haspopup:menu] 不丢行(2026-06-02 dogfood AC/AA)", () => {
    // observe-render 给可排序列注入 [sort:asc]/[sort:desc]/[sortable](AC),给弹层
    // 触发器注入 [haspopup:menu] 等(AA)。旧 flag 正则 [a-z]+ 不含冒号 → 整行失配
    // 被静默丢。FLAG_RE/ROW_RE 容忍冒号后两类含冒号 flag 均正常解析。
    const text = `SnapshotId: s
URL: u

@e0 [columnheader] "姓名" [sort:asc]
@e1 [columnheader] "年龄" [sort:desc] bbox=[1,2,3,4]
@e2 [columnheader] "城市" [sortable]
@e3 [menuitem] "文件" [haspopup:menu]
@e4 [button] "字体" [expanded] [haspopup:listbox]
@e5 [columnheader] "普通"`;
    const p = parseObserveSnapshot(text);
    expect(p.rows).toHaveLength(6);
    expect(p.rows[0].flags).toEqual(["sort:asc"]);
    expect(p.rows[1].flags).toEqual(["sort:desc"]);
    expect(p.rows[1].bbox).toEqual([1, 2, 3, 4]);
    expect(p.rows[2].flags).toEqual(["sortable"]);
    expect(p.rows[3].flags).toEqual(["haspopup:menu"]);
    // 多个含冒号/普通 flag 共存仍正常分段。
    expect(p.rows[4].flags).toEqual(["expanded", "haspopup:listbox"]);
    expect(p.rows[5].name).toBe("普通");
  });
});

// ── 树格式（a11y-tree）测试 ──────────────────────────────────────────────────

const SNAP = [
  "SnapshotId: snap_x",
  "URL: http://t",
  "",
  `- list "小程序" [ref=@a3:e0]:`,
  `  - listitem "VOC工作台" [ref=@a3:e1]:`,
  `    - button "+ 新增" [ref=@a3:e2] [cursor=pointer]`,
  `- link "京东" [ref=@a3:e3]:`,
  `  - /url: //jd.com/`,
].join("\n");

describe("parseObserveSnapshot — 树格式", () => {
  const { rows } = parseObserveSnapshot(SNAP);

  it("parses role bare + ref from [ref=] + name", () => {
    expect(rows[0]).toMatchObject({ ref: "@a3:e0", role: "list", name: "小程序", depth: 0 });
  });
  it("computes depth from indentation", () => {
    expect(rows.map((r) => r.depth)).toEqual([0, 1, 2, 0]);
  });
  it("derives parentRef from indentation stack", () => {
    expect(rows.map((r) => r.parentRef)).toEqual([null, "@a3:e0", "@a3:e1", null]);
  });
  it("keeps flags (cursor=pointer 归一为 token)", () => {
    expect(rows[2].flags).toContain("cursor=pointer");
  });
  it("ignores /url property line (not a row)", () => {
    expect(rows).toHaveLength(4); // list/listitem/button/link，/url 不计行
  });
});

describe("parseObserveSnapshot — 树格式容忍 compound=/desc=/blindspot/offscreen 等中间段(2026-06-22 FullCalendar/native-form dogfood)", () => {
  // observe-render 在 value= 与 bbox= 间注入多种字段(顺序见 observe-render.ts:458):
  // value= → compound=(...) → error= → controls= → desc= → [offscreen] → [virtual:]/[blindspot=]
  // → bbox=。旧 TREE_ROW_RE 只容忍 value= 与 bbox=,遇 compound=(...) 等中间段整行失配被
  // 静默丢 —— native-form-baseline 的 file/range input(唯二带 compound=)行丢失 → bench
  // geometry-join 无行可匹配 → 假 recall-miss(c8/c16),掩盖真实召回正确。
  it("compound=(file-input ...) 行不丢、bbox 仍解析(native-form c8 file input)", () => {
    const text = `SnapshotId: s
URL: u

- button "File input" [ref=@4ec1:e8] [cursor=pointer] value=未选择任何文件 compound=(file-input file=None) bbox=[512,228,416,38]`;
    const p = parseObserveSnapshot(text);
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0].role).toBe("button");
    expect(p.rows[0].name).toBe("File input");
    expect(p.rows[0].flags).toContain("cursor=pointer");
    expect(p.rows[0].bbox).toEqual([512, 228, 416, 38]);
  });

  it("compound=(range-input min/max/step) 行不丢、bbox 仍解析(native-form c16 range)", () => {
    const text = `SnapshotId: s
URL: u

- slider "Example range" [ref=@4ec1:e16] value=5 compound=(range-input min=0 max=10 step=1) bbox=[952,230,416,24]`;
    const p = parseObserveSnapshot(text);
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0].role).toBe("slider");
    expect(p.rows[0].name).toBe("Example range");
    expect(p.rows[0].bbox).toEqual([952, 230, 416, 24]);
  });

  it("desc= / [offscreen] / [virtual: N/M] / blindspot 等中间段不丢行、bbox 仍解析", () => {
    const text = `SnapshotId: s
URL: u

- button "搜索" [ref=@h:e0] desc="Press / to search" bbox=[1,2,3,4]
- list "结果" [ref=@h:e1] [virtual: 114/7] bbox=[5,6,7,8]
- button "屏外" [ref=@h:e2] [offscreen] bbox=[9,10,11,12]
- canvas "图" [ref=@h:e3] [blindspot=canvas readback=screenshot] bbox=[13,14,15,16]`;
    const p = parseObserveSnapshot(text);
    expect(p.rows).toHaveLength(4);
    expect(p.rows[0].bbox).toEqual([1, 2, 3, 4]);
    expect(p.rows[1].bbox).toEqual([5, 6, 7, 8]);
    expect(p.rows[2].bbox).toEqual([9, 10, 11, 12]);
    expect(p.rows[3].bbox).toEqual([13, 14, 15, 16]);
  });

  it("中间段存在但无 bbox(无 includeBoxes)→ 行仍解析、bbox=null", () => {
    const text = `SnapshotId: s
URL: u

- slider "评分" [ref=@h:e0] value=5 compound=(range-input min=0 max=10)`;
    const p = parseObserveSnapshot(text);
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0].role).toBe("slider");
    expect(p.rows[0].bbox).toBeNull();
  });

  it("compound= 行带 children 冒号结尾仍解析", () => {
    const text = `SnapshotId: s
URL: u

- combobox "城市" [ref=@h:e0] value=北京 compound=(combobox count=3 options=北京|上海|广州) bbox=[1,2,3,4]:`;
    const p = parseObserveSnapshot(text);
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0].role).toBe("combobox");
    expect(p.rows[0].name).toBe("城市");
    expect(p.rows[0].bbox).toEqual([1, 2, 3, 4]);
  });
});

// ── 名称截断标记 [VORTEX_TRUNCATED ...]（R5，observe-render 不再静默截断到 80 字符）──
// observe-render 现在在「既有元数据之后、bbox 之前」插入
//   [VORTEX_TRUNCATED field=name original=<O> kept=<K> hidden=<H> unit=codePoints]
// 标记含大写与空格 ⇒ flag 正则（只认 [a-z:=] / [a-z:]）不认它 ⇒ 不污染 ObserveRow.flags。

describe("parseObserveSnapshot — 名称截断标记兼容(R5)", () => {
  const MARK = "[VORTEX_TRUNCATED field=name original=100 kept=80 hidden=20 unit=codePoints]";
  const NAME80 = "A".repeat(80);

  it("树格式：标记不进 flags、name 解码后是原名前缀、bbox 仍解析", () => {
    const text = `SnapshotId: s
URL: u

- link "${NAME80}" [ref=@h:e0] ${MARK} bbox=[1,2,3,4]`;
    const p = parseObserveSnapshot(text);
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0].name).toBe(NAME80);
    expect(p.rows[0].flags).toEqual([]);
    expect(p.rows[0].bbox).toEqual([1, 2, 3, 4]);
  });

  it("树格式：既有 flags 不被标记挤掉", () => {
    const text = `SnapshotId: s
URL: u

- button "${NAME80}" [ref=@h:e0] [checked] [expanded] ${MARK} bbox=[1,2,3,4]`;
    const p = parseObserveSnapshot(text);
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0].flags).toEqual(["checked", "expanded"]);
    expect(p.rows[0].bbox).toEqual([1, 2, 3, 4]);
  });

  it("扁平格式：标记不进 flags、name 与 bbox 仍解析", () => {
    const text = `SnapshotId: s
URL: u

@e0 [link] "${NAME80}" ${MARK} bbox=[1,2,3,4]`;
    const p = parseObserveSnapshot(text);
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0].name).toBe(NAME80);
    expect(p.rows[0].flags).toEqual([]);
    expect(p.rows[0].bbox).toEqual([1, 2, 3, 4]);
  });

  it("扁平格式：既有 flags 紧跟 name 时仍被解析", () => {
    const text = `SnapshotId: s
URL: u

@e0 [button] "${NAME80}" [checked] ${MARK}`;
    const p = parseObserveSnapshot(text);
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0].flags).toEqual(["checked"]);
    expect(p.rows[0].bbox).toBeNull();
  });
});
