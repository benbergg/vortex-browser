import { afterEach, describe, expect, it, vi } from "vitest";
import type { NmRequest } from "@vortex-browser/shared";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("router snapshot hydration gate", () => {
  it("hydrates persisted snapshots before dispatching a ref action", async () => {
    vi.resetModules();
    const stored = {
      tabId: 42,
      frameId: 0,
      capturedAt: Date.now(),
      documents: { 0: "doc-h" },
      elements: [{ index: 0, selector: "#save", frameId: 0, documentId: "doc-h" }],
    };
    const data = new Map<string, unknown>([["vtx:snap:snap_hyd", stored]]);
    const session = {
      get: vi.fn(async (keys?: unknown) => {
        if (keys == null) return Object.fromEntries(data);
        if (typeof keys === "string") return data.has(keys) ? { [keys]: data.get(keys) } : {};
        return {};
      }),
      set: vi.fn(async (items: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(items)) data.set(key, value);
      }),
      remove: vi.fn(async (keys: string | string[]) => {
        for (const key of Array.isArray(keys) ? keys : [keys]) data.delete(key);
      }),
    };
    const executeScript = vi.fn().mockResolvedValue([{ documentId: "doc-h", frameId: 0, result: true }]);
    vi.stubGlobal("chrome", { storage: { session }, scripting: { executeScript } });

    const { ActionRouter } = await import("../src/lib/router.js");
    const router = new ActionRouter();
    const handler = vi.fn().mockResolvedValue({ ok: true });
    router.register("test.act", handler);

    const resp = await router.dispatch({
      type: "tool_request", tool: "test.act",
      args: { index: 0, snapshotId: "snap_hyd" },
      requestId: "hyd-1", tabId: 42,
    } as NmRequest);

    expect(resp.error).toBeUndefined();
    expect(resp.result).toEqual({ ok: true });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(executeScript).toHaveBeenCalledTimes(1);
  });

  it("hydrates persisted snapshots for snapshotId-only actions (screenshot marks / latest lookup)", async () => {
    vi.resetModules();
    const stored = {
      tabId: 42,
      frameId: 0,
      capturedAt: Date.now(),
      documents: { 0: "doc-h" },
      elements: [{ index: 0, selector: "#save", frameId: 0, documentId: "doc-h" }],
    };
    const data = new Map<string, unknown>([["vtx:snap:snap_marks", stored]]);
    const session = {
      get: vi.fn(async (keys?: unknown) => {
        if (keys == null) return Object.fromEntries(data);
        if (typeof keys === "string") return data.has(keys) ? { [keys]: data.get(keys) } : {};
        return {};
      }),
      set: vi.fn(async (items: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(items)) data.set(key, value);
      }),
      remove: vi.fn(async (keys: string | string[]) => {
        for (const key of Array.isArray(keys) ? keys : [keys]) data.delete(key);
      }),
    };
    vi.stubGlobal("chrome", { storage: { session } });

    const { ActionRouter } = await import("../src/lib/router.js");
    const { getLatestSnapshotForTab, getSnapshotEntry } = await import("../src/lib/snapshot-store.js");
    const router = new ActionRouter();
    router.register("test.marks", async (args) => {
      const byId = getSnapshotEntry(args.snapshotId as string);
      const latest = getLatestSnapshotForTab(42);
      return { byId: byId?.tabId ?? null, latest: latest?.snapshotId ?? null };
    });

    const resp = await router.dispatch({
      type: "tool_request", tool: "test.marks",
      args: { snapshotId: "snap_marks" },
      requestId: "hyd-2", tabId: 42,
    } as NmRequest);

    expect(resp.error).toBeUndefined();
    expect(resp.result).toEqual({ byId: 42, latest: "snap_marks" });
  });
});
