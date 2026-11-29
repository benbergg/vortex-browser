import { describe, it, expect } from "vitest";
import { renderObserveTree, renderObserveCompact } from "../src/lib/observe-render.js";
import { parseObserveSnapshot } from "../../vortex-bench/src/runner/observe-parser.js";

const make = (state: Record<string, unknown>, role = "button", name = 'quoted "name"') => ({
  snapshotId: "r10", url: "https://example.test", elements: [{index: 0, tag: "button", role, name, frameId: 0, bbox: [1,2,3,4], reactClickable: true, listenerInteractive: true, state}]
} as any);

describe.each([["tree", renderObserveTree], ["flat", renderObserveCompact]] as const)("%s live rendering and real parser", (format, render) => {
  it("keeps existing flags, identity and bbox when new properties are added", () => {
    const before = parseObserveSnapshot(render(make({checked:true}), null, true));
    const output = render(make({checked:true, live:"polite", atomic:false, relevant:"additions text"}), null, true);
    const after = parseObserveSnapshot(output);
    expect(output).toContain("[live=polite] [atomic=false] [relevant=additions text]");
    expect(before.rows).toHaveLength(1);
    expect(after.rows).toHaveLength(1);
    expect(after.rows[0]).toMatchObject({ref:before.rows[0].ref, name:before.rows[0].name, bbox:[1,2,3,4]});
    for (const flag of before.rows[0].flags) expect(after.rows[0].flags).toContain(flag);
    if (format === "tree") for (const flag of ["cursor=pointer", "listener"]) {
      expect(before.rows[0].flags).toContain(flag);
      expect(after.rows[0].flags).toContain(flag);
    }
    expect(after.rows[0].flags).not.toContain("live");
  });
  it("keeps off, independently emits flags and keeps live role distinct", () => {
    const output = render(make({live:"off"}, "status"), null, true);
    expect(output).toContain("[live]");
    expect(output).toContain("[live=off]");
    expect(output).not.toContain("[atomic=");
    expect(output).not.toContain("[relevant=");
    expect(parseObserveSnapshot(output).rows[0].flags).toContain("live");
  });
  it("preserves escaped truncated names and marker alongside live properties", () => {
    const output = render(make({live:"assertive", relevant:"additions text"}, "button", '"'.repeat(41)), null, true);
    expect(output).toContain("VORTEX_TRUNCATED");
    expect(output).toContain("[relevant=additions text]");
    const row = parseObserveSnapshot(output).rows[0];
    expect(row.name).toBe('"'.repeat(40));
    expect(row.bbox).toEqual([1,2,3,4]);
  });
});
