// packages/mcp/tests/observe-identity-cache.test.ts
import { describe, it, expect } from "vitest";
import { renderObserveCompact, renderObserveTree } from "../src/lib/observe-render.js";
import { lookupIdentity } from "../src/lib/observe-render.js";

describe("lookupIdentity", () => {
  it.each([["flat", renderObserveCompact], ["tree", renderObserveTree]] as const)(
    "%s 保留分页、frame 与快照隔离的身份，并同步 diff keys", (_format, render) => {
      const snapshotId = `pages-${_format}`;
      const page = (id: string, elements: any[], prevSnapshotId?: string) => ({
        snapshotId: id, url: "http://t", frames: [], elements, prevSnapshotId,
      });
      const first = { index: 5, frameId: 0, role: "button", name: "First" };
      const otherFrame = { index: 5, frameId: 1, role: "button", name: "Frame" };
      const second = { index: 6, frameId: 0, role: "button", name: "Second" };
      render(page(snapshotId, [first, otherFrame]), "ab12");
      render(page(snapshotId, [second]), "ab12");
      expect(lookupIdentity(snapshotId, 0, 5)).toBe("button::First::0");
      expect(lookupIdentity(snapshotId, 1, 5)).toBe("button::Frame::1");
      expect(lookupIdentity(snapshotId, 0, 6)).toBe("button::Second::0");
      render(page(`${snapshotId}-other`, [{ ...first, name: "Other" }]), "ab12");
      expect(lookupIdentity(`${snapshotId}-other`, 0, 6)).toBeNull();
      expect(lookupIdentity(snapshotId, 0, 5)).toBe("button::First::0");
      render(page(snapshotId, [{ ...first, name: "Updated" }]), "ab12");
      expect(lookupIdentity(snapshotId, 0, 5)).toBe("button::Updated::0");
      const diff = render(page(`${snapshotId}-diff`, [{ ...first, index: 8 }, { ...second, index: 9 }, { ...first, index: 10, name: "Updated" }], snapshotId), "ab12");
      expect(diff).toMatch(/\*.*First/);
      expect(diff).not.toMatch(/\*.*Second/);
      expect(diff).not.toMatch(/\*.*Updated/);
    },
  );
  it("render 后可按 frameId:index 取回 role::name::frameId", () => {
    const data = {
      snapshotId: "snapX", url: "http://t", elements: [
        { index: 5, frameId: 0, role: "button", name: "Submit" },
      ], frames: [],
    } as any;
    renderObserveCompact(data, "ab12");
    expect(lookupIdentity("snapX", 0, 5)).toBe("button::Submit::0");
    expect(lookupIdentity("snapX", 0, 99)).toBeNull();
    expect(lookupIdentity("nope", 0, 5)).toBeNull();
  });
});
