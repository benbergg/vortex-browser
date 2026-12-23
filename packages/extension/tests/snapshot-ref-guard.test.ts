import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionRouter } from "../src/lib/router.js";
import { setSnapshot } from "../src/lib/snapshot-store.js";
import { resolveTarget } from "../src/lib/resolve-target.js";
import type { NmRequest } from "@vortex-browser/shared";
import { VtxErrorCode } from "@vortex-browser/shared";

function mkReq(tool: string, args: Record<string, unknown>, tabId = 42): NmRequest {
  return { type: "tool_request", tool, args, requestId: "guard-test", tabId } as NmRequest;
}

function installChrome(executeScript: ReturnType<typeof vi.fn>) {
  vi.stubGlobal("chrome", { scripting: { executeScript } });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("router snapshot ref document guard", () => {
  it("passes when the live document matches the captured documentId", async () => {
    const executeScript = vi.fn().mockResolvedValue([{ documentId: "doc-1", frameId: 0, result: true }]);
    installChrome(executeScript);
    const handler = vi.fn().mockResolvedValue({ ok: true });
    const router = new ActionRouter();
    router.register("test.act", handler);
    setSnapshot("snap_ok", {
      tabId: 42, frameId: 0, capturedAt: Date.now(),
      elements: [{ index: 3, selector: "#a", frameId: 0, documentId: "doc-1" }],
    });

    const resp = await router.dispatch(mkReq("test.act", { index: 3, snapshotId: "snap_ok" }));
    expect(resp.error).toBeUndefined();
    expect(resp.result).toEqual({ ok: true });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(executeScript).toHaveBeenCalledTimes(1);
    expect(executeScript.mock.calls[0][0].target).toEqual({ tabId: 42, frameIds: [0] });
    expect(executeScript.mock.calls[0][0].func()).toBe(true);
  });

  it("rejects with STALE_SNAPSHOT when the document was replaced (same tab/frame/selector)", async () => {
    const executeScript = vi.fn().mockResolvedValue([{ documentId: "doc-new", frameId: 0, result: true }]);
    installChrome(executeScript);
    const handler = vi.fn().mockResolvedValue({ ok: true });
    const router = new ActionRouter();
    router.register("test.act", handler);
    setSnapshot("snap_stale", {
      tabId: 42, frameId: 0, capturedAt: Date.now(),
      elements: [{ index: 3, selector: "#a", frameId: 0, documentId: "doc-old" }],
    });

    const resp = await router.dispatch(mkReq("test.act", { index: 3, snapshotId: "snap_stale" }));
    expect(resp.error?.code).toBe(VtxErrorCode.STALE_SNAPSHOT);
    expect(resp.error?.message).toMatch(/Page changed/);
    expect(handler).not.toHaveBeenCalled();
  });

  it("falls back to entry.documents when the element has no documentId", async () => {
    const executeScript = vi.fn().mockResolvedValue([{ documentId: "doc-frame", frameId: 7, result: true }]);
    installChrome(executeScript);
    const handler = vi.fn().mockResolvedValue({ ok: true });
    const router = new ActionRouter();
    router.register("test.act", handler);
    setSnapshot("snap_docs", {
      tabId: 42, frameId: 0, capturedAt: Date.now(),
      documents: { 7: "doc-frame" },
      elements: [{ index: 1, selector: "#in-frame", frameId: 7 }],
    });

    const resp = await router.dispatch(mkReq("test.act", { index: 1, snapshotId: "snap_docs" }));
    expect(resp.error).toBeUndefined();
    expect(executeScript.mock.calls[0][0].target).toEqual({ tabId: 42, frameIds: [7] });
  });

  it("keeps legacy snapshots without documentId working without probing", async () => {
    const executeScript = vi.fn();
    installChrome(executeScript);
    const handler = vi.fn().mockResolvedValue({ ok: true });
    const router = new ActionRouter();
    router.register("test.act", handler);
    setSnapshot("snap_legacy", {
      tabId: 42, frameId: 0, capturedAt: Date.now(),
      elements: [{ index: 2, selector: "#legacy", frameId: 0 }],
    });

    const resp = await router.dispatch(mkReq("test.act", { index: 2, snapshotId: "snap_legacy" }));
    expect(resp.error).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(executeScript).not.toHaveBeenCalled();
  });

  it("leaves expired snapshots to the handler's resolveTarget (no probe, canonical STALE_SNAPSHOT)", async () => {
    const executeScript = vi.fn();
    installChrome(executeScript);
    const handler = vi.fn(async (args: Record<string, unknown>) => resolveTarget(args));
    const router = new ActionRouter();
    router.register("test.act", handler);
    setSnapshot("snap_exp", {
      tabId: 42, frameId: 0, capturedAt: Date.now() - 61_000,
      elements: [{ index: 0, selector: "#exp", frameId: 0, documentId: "doc-1" }],
    });

    const resp = await router.dispatch(mkReq("test.act", { index: 0, snapshotId: "snap_exp" }));
    expect(resp.error?.code).toBe(VtxErrorCode.STALE_SNAPSHOT);
    expect(executeScript).not.toHaveBeenCalled();
  });

  it("leaves invalid indexes to the handler so its contextual hint is preserved", async () => {
    const executeScript = vi.fn();
    installChrome(executeScript);
    const handler = vi.fn(async (args: Record<string, unknown>) => resolveTarget(args));
    const router = new ActionRouter();
    router.register("test.act", handler);
    setSnapshot("snap_bad_idx", {
      tabId: 42, frameId: 0, capturedAt: Date.now(),
      elements: [{ index: 0, selector: "#ok", frameId: 0, documentId: "doc-1" }],
    });

    const resp = await router.dispatch(mkReq("test.act", { index: -1, snapshotId: "snap_bad_idx" }));
    expect(resp.error?.code).toBe(VtxErrorCode.INVALID_INDEX);
    expect(resp.error?.context).toEqual({ snapshotId: "snap_bad_idx", index: -1 });
    expect(executeScript).not.toHaveBeenCalled();
  });

  it("maps injection failure on a detached frame/document to STALE_SNAPSHOT", async () => {
    const executeScript = vi.fn().mockRejectedValue(new Error("Injection target document is unavailable"));
    installChrome(executeScript);
    const handler = vi.fn().mockResolvedValue({ ok: true });
    const router = new ActionRouter();
    router.register("test.act", handler);
    setSnapshot("snap_gone", {
      tabId: 42, frameId: 0, capturedAt: Date.now(),
      elements: [{ index: 0, selector: "#gone", frameId: 0, documentId: "doc-gone" }],
    });

    const resp = await router.dispatch(mkReq("test.act", { index: 0, snapshotId: "snap_gone" }));
    expect(resp.error?.code).toBe(VtxErrorCode.STALE_SNAPSHOT);
    expect(resp.error?.message).toMatch(/Page changed/);
    expect(handler).not.toHaveBeenCalled();
  });

  it("maps non-injectable page failure (navigation to restricted page) to STALE_SNAPSHOT", async () => {
    const executeScript = vi.fn().mockRejectedValue(new Error("Cannot access contents of the page. Extension manifest must request permission"));
    installChrome(executeScript);
    const handler = vi.fn().mockResolvedValue({ ok: true });
    const router = new ActionRouter();
    router.register("test.act", handler);
    setSnapshot("snap_restricted", {
      tabId: 42, frameId: 0, capturedAt: Date.now(),
      elements: [{ index: 0, selector: "#x", frameId: 0, documentId: "doc-x" }],
    });

    const resp = await router.dispatch(mkReq("test.act", { index: 0, snapshotId: "snap_restricted" }));
    expect(resp.error?.code).toBe(VtxErrorCode.STALE_SNAPSHOT);
    expect(resp.error?.message).toMatch(/Page changed/);
    expect(handler).not.toHaveBeenCalled();
  });

  it("keeps TAB_NOT_FOUND when the tab itself is gone", async () => {
    const executeScript = vi.fn().mockRejectedValue(new Error("No tab with id: 42"));
    installChrome(executeScript);
    const handler = vi.fn().mockResolvedValue({ ok: true });
    const router = new ActionRouter();
    router.register("test.act", handler);
    setSnapshot("snap_tabgone", {
      tabId: 42, frameId: 0, capturedAt: Date.now(),
      elements: [{ index: 0, selector: "#x", frameId: 0, documentId: "doc-x" }],
    });

    const resp = await router.dispatch(mkReq("test.act", { index: 0, snapshotId: "snap_tabgone" }));
    expect(resp.error?.code).toBe(VtxErrorCode.TAB_NOT_FOUND);
    expect(handler).not.toHaveBeenCalled();
  });

  it("counts the document probe against the action timeout and never enters the handler after timeout", async () => {
    vi.useFakeTimers();
    let resolveProbe: ((value: unknown) => void) | undefined;
    const executeScript = vi.fn(() => new Promise((resolve) => { resolveProbe = resolve; }));
    vi.stubGlobal("chrome", {
      scripting: { executeScript },
      tabs: { get: vi.fn().mockRejectedValue(new Error("No tab with id: 42")) },
    });
    const handler = vi.fn().mockResolvedValue({ ok: true });
    const router = new ActionRouter();
    router.register("test.act", handler);
    setSnapshot("snap_hang", {
      tabId: 42, frameId: 0, capturedAt: Date.now(),
      elements: [{ index: 0, selector: "#x", frameId: 0, documentId: "doc-x" }],
    });

    const pending = router.dispatch(mkReq("test.act", { index: 0, snapshotId: "snap_hang" }));
    await vi.advanceTimersByTimeAsync(31_000);
    const resp = await pending;
    expect(resp.error?.code).toBe(VtxErrorCode.TIMEOUT);
    expect(handler).not.toHaveBeenCalled();

    resolveProbe?.([{ documentId: "doc-x", frameId: 0, result: true }]);
    await vi.runAllTimersAsync();
    expect(handler).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("validates start/end refs for dragElement", async () => {
    const executeScript = vi.fn()
      .mockResolvedValueOnce([{ documentId: "doc-start", frameId: 0, result: true }])
      .mockResolvedValueOnce([{ documentId: "doc-changed", frameId: 0, result: true }]);
    installChrome(executeScript);
    const handler = vi.fn().mockResolvedValue({ ok: true });
    const router = new ActionRouter();
    router.register("test.drag", handler);
    setSnapshot("snap_drag", {
      tabId: 42, frameId: 0, capturedAt: Date.now(),
      elements: [
        { index: 1, selector: "#start", frameId: 0, documentId: "doc-start" },
        { index: 2, selector: "#end", frameId: 0, documentId: "doc-end" },
      ],
    });

    const resp = await router.dispatch(mkReq("test.drag", {
      startIndex: 1, startSnapshotId: "snap_drag",
      endIndex: 2, endSnapshotId: "snap_drag",
    }));
    expect(resp.error?.code).toBe(VtxErrorCode.STALE_SNAPSHOT);
    expect(handler).not.toHaveBeenCalled();
    expect(executeScript).toHaveBeenCalledTimes(2);
  });
});
