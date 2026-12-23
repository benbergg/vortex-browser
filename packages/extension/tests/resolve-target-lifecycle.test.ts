import { describe, expect, it } from "vitest";
import { VtxErrorCode } from "@vortex-browser/shared";
import { setSnapshot } from "../src/lib/snapshot-store.js";
import { resolveTarget } from "../src/lib/resolve-target.js";

describe("resolveTarget lifecycle and document binding", () => {
  it("rejects an expired ordinary snapshot (not just pagination ones)", () => {
    setSnapshot("snap_expired_plain", {
      tabId: 1, frameId: 0, capturedAt: Date.now() - 61_000,
      elements: [{ index: 0, selector: "#a", frameId: 0 }],
    });
    expect(() => resolveTarget({ index: 0, snapshotId: "snap_expired_plain" }))
      .toThrowError(expect.objectContaining({ code: VtxErrorCode.STALE_SNAPSHOT }));
  });

  it("returns boundDocumentId from the element", () => {
    setSnapshot("snap_doc_el", {
      tabId: 1, frameId: 0, capturedAt: Date.now(),
      elements: [{ index: 2, selector: "#a", frameId: 7, documentId: "doc-el" }],
    });
    const r = resolveTarget({ index: 2, snapshotId: "snap_doc_el" });
    expect(r.boundDocumentId).toBe("doc-el");
    expect(r.boundFrameId).toBe(7);
  });

  it("falls back to entry.documents when the element has no documentId", () => {
    setSnapshot("snap_doc_entry", {
      tabId: 1, frameId: 0, capturedAt: Date.now(),
      documents: { 3: "doc-frame" },
      elements: [{ index: 0, selector: "#b", frameId: 3 }],
    });
    expect(resolveTarget({ index: 0, snapshotId: "snap_doc_entry" }).boundDocumentId).toBe("doc-frame");
  });

  it("leaves boundDocumentId undefined for legacy snapshots", () => {
    setSnapshot("snap_doc_legacy", {
      tabId: 1, frameId: 0, capturedAt: Date.now(),
      elements: [{ index: 0, selector: "#c", frameId: 0 }],
    });
    expect(resolveTarget({ index: 0, snapshotId: "snap_doc_legacy" }).boundDocumentId).toBeUndefined();
  });

  it("still rejects pagination snapshots when the action disallows pagination", () => {
    setSnapshot("snap_pag_plain", {
      tabId: 1, frameId: 0, capturedAt: Date.now(), pagination: true,
      elements: [{ index: 0, selector: "#p", frameId: 0, pageNodeIndex: 4 }],
    });
    expect(() => resolveTarget({ index: 0, snapshotId: "snap_pag_plain" }))
      .toThrowError(expect.objectContaining({ code: VtxErrorCode.STALE_SNAPSHOT }));
    expect(resolveTarget({ index: 0, snapshotId: "snap_pag_plain" }, true).pagination)
      .toEqual({ snapshotId: "snap_pag_plain", nodeIndex: 4 });
  });
});
