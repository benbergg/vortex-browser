/**
 * Description: observe 输出的可访问名**静默截断**到 80 字符的修复（R5）。
 *
 * 缺陷：旧 `escapeName` 无条件 `.slice(0,80)`（转义后的载荷），既无省略号、
 * 也无 `+N more`、也无任何 truncated 标记 ⇒ agent 读到的是「看起来完整」的名字，
 * 实则丢了尾部内容，且载荷可能落在转义对中间（把整行打丢）。
 *
 * 本文件覆盖计划 §8.1 的 RED 契约（R1–R7）与 §8.2 的 GREEN 护栏（G1–G8）。
 * 所有行级断言都走**真实**解析器 `parseObserveSnapshot`
 * （packages/vortex-bench/src/runner/observe-parser.ts）的 ObserveRow 字段，
 * 不对手写字符串做正则代替（`toContain` 只用于「标记文本存在」这一类断言）。
 */
import { describe, it, expect } from "vitest";
import { renderObserveTree, renderObserveCompact } from "../src/lib/observe-render.js";
import type { CompactElement } from "../src/lib/observe-render.js";
import { parseObserveSnapshot } from "../../vortex-bench/src/runner/observe-parser.js";

const mk = (o: Partial<CompactElement> & { index: number; role: string }): CompactElement =>
  ({ tag: "div", name: "", frameId: 0, ...o } as CompactElement);

const base = (els: CompactElement[]) => ({
  snapshotId: "snap_r5",
  url: "http://t",
  elements: els,
});

const A = (n: number) => "A".repeat(n);
const EMOJI = "\u{1F600}";
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** 取树/扁平渲染里第一个元素行的 quoted 载荷（引号内、转义前）。 */
function quotedPayload(out: string): string {
  const line = out.split("\n").find((l) => l.includes("VORTEX_TRUNCATED"))!;
  const m = line.match(/"((?:\\.|[^"\\])*)"/);
  return m![1];
}

describe("R5 · 名称截断标记（RED 契约）", () => {
  it("R1 tree：100 字符名 → 行带 [VORTEX_TRUNCATED ... original=100 kept=80 hidden=20]，row.name 码点数 = 80", () => {
    const out = renderObserveTree(base([mk({ index: 0, role: "link", name: A(100) })]), null);
    expect(out).toContain(
      "[VORTEX_TRUNCATED field=name original=100 kept=80 hidden=20 unit=codePoints]",
    );
    const p = parseObserveSnapshot(out);
    expect(p.rows).toHaveLength(1);
    expect([...p.rows[0].name!]).toHaveLength(80);
    expect(p.rows[0].name).toBe(A(80));
  });

  it("R2 flat：100 字符名 → 同样带标记，row.name 码点数 = 80", () => {
    const out = renderObserveCompact(base([mk({ index: 0, role: "link", name: A(100) })]), null);
    expect(out).toContain(
      "[VORTEX_TRUNCATED field=name original=100 kept=80 hidden=20 unit=codePoints]",
    );
    const p = parseObserveSnapshot(out);
    expect(p.rows).toHaveLength(1);
    expect([...p.rows[0].name!]).toHaveLength(80);
  });

  it("R3 tree：41 个引号 → kept=40 hidden=1，载荷 ≤ 80 UTF-16 units", () => {
    const out = renderObserveTree(base([mk({ index: 0, role: "link", name: '"'.repeat(41) })]), null);
    expect(out).toContain(
      "[VORTEX_TRUNCATED field=name original=41 kept=40 hidden=1 unit=codePoints]",
    );
    const payload = quotedPayload(out);
    expect(payload.length).toBeLessThanOrEqual(80);
    expect(payload).toBe('\\"'.repeat(40));
    const p = parseObserveSnapshot(out);
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0].name).toBe('"'.repeat(40));
  });

  it("R4 tree：79×A + 尾随反斜杠 → 行不再被整行丢掉，hidden=1，名字仍是 79 个 A", () => {
    const out = renderObserveTree(base([mk({ index: 0, role: "link", name: A(79) + "\\" })]), null);
    const p = parseObserveSnapshot(out);
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0].name).toBe(A(79));
    expect(out).toContain(
      "[VORTEX_TRUNCATED field=name original=80 kept=79 hidden=1 unit=codePoints]",
    );
  });

  it("R5 tree：39 emoji + A + emoji → row.name 无孤立代理项，hidden=1", () => {
    const out = renderObserveTree(
      base([mk({ index: 0, role: "link", name: EMOJI.repeat(39) + "A" + EMOJI })]),
      null,
    );
    const p = parseObserveSnapshot(out);
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0].name!).not.toMatch(LONE_SURROGATE);
    expect([...p.rows[0].name!]).toHaveLength(40);
    expect(out).toContain(
      "[VORTEX_TRUNCATED field=name original=41 kept=40 hidden=1 unit=codePoints]",
    );
  });

  it("R6 hoverReveal：长控件名 → # hover-revealed 行带标记，行仍以 # 开头且不含 [ref=", () => {
    const frame = {
      frameId: 0,
      parentFrameId: -1,
      url: "http://t",
      offset: { x: 0, y: 0 },
      elementCount: 1,
      truncated: false,
      scanned: true,
      hoverControls: [
        {
          triggerSelector: ".flow-start",
          triggerText: "触发",
          controlSelector: ".flow-start .add-icon",
          controlTag: "span",
          controlClasses: "wicon add-icon",
          controlName: A(120),
          controlCursor: "pointer",
        },
      ],
    };
    const out = renderObserveTree({ ...base([mk({ index: 0, role: "span", name: "触发" })]), frames: [frame] } as never, null);
    const hoverLine = out.split("\n").find((l) => l.startsWith("# hover-revealed:"))!;
    expect(hoverLine).toBeTruthy();
    expect(hoverLine.startsWith("# hover-revealed:")).toBe(true);
    expect(hoverLine).not.toContain("[ref=");
    expect(hoverLine).toContain(
      "[VORTEX_TRUNCATED field=name original=120 kept=80 hidden=40 unit=codePoints]",
    );
    // 标记在引号外侧，引号内仍是可解析的 quoted 串
    expect(hoverLine).toContain(`"${A(80)}"`);
  });

  it("R7 tree+flat：标记不挤掉既有 flags，ref 仍有效", () => {
    const els = [
      mk({ index: 0, role: "button", name: A(100), state: { checked: true, expanded: true } }),
    ];
    const tree = parseObserveSnapshot(renderObserveTree(base(els), null));
    expect(tree.rows).toHaveLength(1);
    expect(tree.rows[0].ref).toBeTruthy();
    expect(tree.rows[0].flags).toContain("checked");
    expect(tree.rows[0].flags).toContain("expanded");
    const flat = parseObserveSnapshot(renderObserveCompact(base(els), null));
    expect(flat.rows).toHaveLength(1);
    expect(flat.rows[0].ref).toBeTruthy();
    expect(flat.rows[0].flags).toContain("checked");
    expect(flat.rows[0].flags).toContain("expanded");
  });
});

describe("R5 · GREEN 护栏（既有行为不得漂移）", () => {
  it("G1 tree+flat：79×A / 80×A / 短 ASCII 名 → 逐字节不变（无标记）", () => {
    const tree79 = renderObserveTree(base([mk({ index: 0, role: "link", name: A(79) })]), null);
    expect(tree79).toContain(`- link "${A(79)}" [ref=@e0]`);
    expect(tree79).not.toContain("VORTEX_TRUNCATED");
    const tree80 = renderObserveTree(base([mk({ index: 0, role: "link", name: A(80) })]), null);
    expect(tree80).toContain(`- link "${A(80)}" [ref=@e0]`);
    expect(tree80).not.toContain("VORTEX_TRUNCATED");
    const flat79 = renderObserveCompact(base([mk({ index: 0, role: "link", name: A(79) })]), null);
    expect(flat79).toContain(`@e0 [link] "${A(79)}"`);
    expect(flat79).not.toContain("VORTEX_TRUNCATED");
    const short = renderObserveTree(base([mk({ index: 0, role: "link", name: "短名" })]), null);
    expect(short).toContain('- link "短名" [ref=@e0]');
  });

  it("G2 tree+flat：a\"b 与含 CRLF 的短名 → 逐字节不变", () => {
    const quoted = renderObserveTree(base([mk({ index: 0, role: "link", name: 'a"b' })]), null);
    expect(quoted).toContain('- link "a\\"b" [ref=@e0]');
    const crlf = renderObserveTree(base([mk({ index: 0, role: "link", name: "A\r\nB" })]), null);
    expect(crlf).toContain('- link "A B" [ref=@e0]');
    const flatCrlf = renderObserveCompact(base([mk({ index: 0, role: "link", name: "A\r\nB" })]), null);
    expect(flatCrlf).toContain('@e0 [link] "A B"');
  });

  it("G3 tree+flat：40×A + 两个尾随反斜杠（偶数）→ 逐字节不变", () => {
    const name = A(40) + "\\\\";
    const tree = renderObserveTree(base([mk({ index: 0, role: "link", name })]), null);
    expect(tree).toContain(`- link "${name}" [ref=@e0]`);
    expect(tree).not.toContain("VORTEX_TRUNCATED");
    const flat = renderObserveCompact(base([mk({ index: 0, role: "link", name })]), null);
    expect(flat).toContain(`@e0 [link] "${name}"`);
  });

  it("G6 tree：depth=50 父子链 + 长名 → 最深行 depth=49、parentRef 正确", () => {
    const els = Array.from({ length: 50 }, (_, i) =>
      mk({ index: i, role: "listitem", name: i === 49 ? A(100) : `n${i}`, parentIndex: i === 0 ? undefined : i - 1 }),
    );
    const p = parseObserveSnapshot(renderObserveTree(base(els), null));
    const deepest = p.rows[p.rows.length - 1];
    expect(p.rows).toHaveLength(50);
    expect(deepest.depth).toBe(49);
    expect(deepest.parentRef).toBe("@e48");
    expect([...deepest.name!]).toHaveLength(80);
  });

  it("G7 tree+flat：带标记的行 bbox 仍解析得到（标记在 bbox 之前）", () => {
    const els = [mk({ index: 0, role: "link", name: A(100), bbox: [1, 2, 3, 4] })];
    const tree = parseObserveSnapshot(renderObserveTree(base(els), null, true));
    expect(tree.rows[0].bbox).toEqual([1, 2, 3, 4]);
    const flat = parseObserveSnapshot(renderObserveCompact(base(els), null, true));
    expect(flat.rows[0].bbox).toEqual([1, 2, 3, 4]);
  });

  it("G8 hoverReveal：标记在引号外侧，行内 quoted 串仍可解析", () => {
    const frame = {
      frameId: 0,
      parentFrameId: -1,
      url: "http://t",
      offset: { x: 0, y: 0 },
      elementCount: 1,
      truncated: false,
      scanned: true,
      hoverControls: [
        {
          triggerSelector: ".flow-start",
          triggerText: "触发",
          controlSelector: ".flow-start .add-icon",
          controlTag: "span",
          controlClasses: "wicon add-icon",
          controlName: A(120),
          controlCursor: "pointer",
        },
      ],
    };
    const out = renderObserveTree({ ...base([mk({ index: 0, role: "span", name: "触发" })]), frames: [frame] } as never, null);
    const hoverLine = out.split("\n").find((l) => l.startsWith("# hover-revealed:"))!;
    const quoted = hoverLine.match(/"((?:\\.|[^"\\])*)"/)![1];
    expect(quoted).toBe(A(80));
  });
});
