import { afterEach, describe, expect, it, vi } from "vitest";
import type { SnapshotEntry } from "../src/lib/snapshot-store.js";

const PREFIX = "vtx:snap:";

function installSessionStorage(initial: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>(Object.entries(initial));
  const session = {
    get: vi.fn(async (keys?: unknown) => {
      if (keys == null) return structuredClone(Object.fromEntries(data));
      if (typeof keys === "string") return data.has(keys) ? structuredClone({ [keys]: data.get(keys) }) : {};
      if (Array.isArray(keys)) {
        return structuredClone(Object.fromEntries(keys.filter((key) => data.has(key)).map((key) => [key, data.get(key)])));
      }
      return {};
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(items)) data.set(key, structuredClone(value));
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) data.delete(key);
    }),
  };
  vi.stubGlobal("chrome", { storage: { session } });
  return { data, session };
}

async function freshStore() {
  vi.resetModules();
  return import("../src/lib/snapshot-store.js");
}

function sampleEntry(overrides: Partial<SnapshotEntry> = {}): SnapshotEntry {
  return {
    tabId: 42,
    frameId: 0,
    capturedAt: Date.now(),
    documents: { 0: "doc-1" },
    elements: [{ index: 0, selector: "#a", frameId: 0, documentId: "doc-1", role: "button", name: "Submit" }],
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("snapshot-store persistence", () => {
  it("persists to chrome.storage.session and hydrates into a fresh module", async () => {
    const { data } = installSessionStorage();
    const entry = sampleEntry();
    const storeA = await freshStore();
    storeA.setSnapshot("snap_p1", entry);
    expect(storeA.getSnapshotEntry("snap_p1")).toEqual(entry);
    await storeA.flushSnapshotPersistence();
    expect(data.get(`${PREFIX}snap_p1`)).toEqual(entry);

    const storeB = await freshStore();
    expect(storeB.getSnapshotEntry("snap_p1")).toBeUndefined();
    await storeB.ensureSnapshotHydrated();
    expect(storeB.getSnapshotEntry("snap_p1")).toEqual(entry);
  });

  it("restores only explicit observe provenance, not query or legacy snapshots", async () => {
    installSessionStorage({
      [`${PREFIX}snap_observed`]: sampleEntry({ fromObserve: true }),
      [`${PREFIX}snap_old`]: sampleEntry(),
      [`${PREFIX}snap_other`]: { ...sampleEntry(), fromObserve: "true" },
    });
    const store = await freshStore();
    await store.ensureSnapshotHydrated();
    const { resolveTarget } = await import("../src/lib/resolve-target.js");
    for (const snapshotId of ["snap_observed", "snap_old", "snap_other"]) {
      expect(resolveTarget({ snapshotId, index: 0 }).fromObserve).toBe(snapshotId === "snap_observed" ? true : undefined);
    }
  });

  it("drops expired entries on hydration and removes their storage keys", async () => {
    const expired = sampleEntry({ capturedAt: Date.now() - 61_000 });
    const live = sampleEntry();
    const { data, session } = installSessionStorage({
      [`${PREFIX}snap_old`]: expired,
      [`${PREFIX}snap_live`]: live,
      "unrelated:key": { keep: true },
    });

    const store = await freshStore();
    await store.ensureSnapshotHydrated();
    await store.flushSnapshotPersistence();

    expect(store.getSnapshotEntry("snap_old")).toBeUndefined();
    expect(store.getSnapshotEntry("snap_live")).toEqual(live);
    expect(data.has(`${PREFIX}snap_old`)).toBe(false);
    expect(data.has(`${PREFIX}snap_live`)).toBe(true);
    expect(data.has("unrelated:key")).toBe(true);
    expect(session.remove).toHaveBeenCalledWith([`${PREFIX}snap_old`]);
  });

  it("keeps oversized snapshots in memory but skips persistence", async () => {
    const { data, session } = installSessionStorage();
    const huge = sampleEntry({
      elements: [{ index: 0, selector: "x".repeat(600 * 1024), frameId: 0, documentId: "doc-1" }],
    });
    const store = await freshStore();
    store.setSnapshot("snap_huge", huge);
    await store.flushSnapshotPersistence();

    expect(store.getSnapshotEntry("snap_huge")).toEqual(huge);
    expect(data.has(`${PREFIX}snap_huge`)).toBe(false);
    expect(session.set).not.toHaveBeenCalled();
  });

  it("gc deletes expired in-memory entries and their stored keys", async () => {
    const { data } = installSessionStorage();
    const store = await freshStore();
    store.setSnapshot("snap_gc", sampleEntry({ capturedAt: Date.now() - 61_000 }));
    await store.flushSnapshotPersistence();
    expect(data.has(`${PREFIX}snap_gc`)).toBe(true);

    store.gcSnapshots();
    await store.flushSnapshotPersistence();
    expect(store.getSnapshotEntry("snap_gc")).toBeUndefined();
    expect(data.has(`${PREFIX}snap_gc`)).toBe(false);
  });

  it("works memory-only when chrome.storage.session is unavailable", async () => {
    vi.stubGlobal("chrome", {});
    const store = await freshStore();
    await store.ensureSnapshotHydrated();
    const entry = sampleEntry();
    store.setSnapshot("snap_mem", entry);
    expect(store.getSnapshotEntry("snap_mem")).toEqual(entry);
    await store.flushSnapshotPersistence();
  });

  it("picks the latest snapshot by capturedAt regardless of hydrate insertion order", async () => {
    const older = sampleEntry({
      capturedAt: Date.now() - 5_000,
      elements: [{ index: 0, selector: "#old", frameId: 0, documentId: "doc-1" }],
    });
    installSessionStorage({ [`${PREFIX}snap_old`]: older });
    const store = await freshStore();
    const newer = sampleEntry({
      elements: [{ index: 0, selector: "#new", frameId: 0, documentId: "doc-1" }],
    });
    store.setSnapshot("snap_new", newer);
    await store.ensureSnapshotHydrated();

    expect(store.getLatestSnapshotForTab(42)?.snapshotId).toBe("snap_new");
    await store.flushSnapshotPersistence();
  });

  it("does not overwrite a newer in-memory entry during hydration", async () => {
    const stored = sampleEntry({ elements: [{ index: 0, selector: "#stored", frameId: 0, documentId: "doc-1" }] });
    const { data } = installSessionStorage({ [`${PREFIX}snap_same`]: stored });
    const store = await freshStore();
    const fresh = sampleEntry({ elements: [{ index: 0, selector: "#fresh", frameId: 0, documentId: "doc-1" }] });
    store.setSnapshot("snap_same", fresh);
    await store.ensureSnapshotHydrated();
    expect(store.getSnapshotEntry("snap_same")).toEqual(fresh);
    await store.flushSnapshotPersistence();
    expect(data.get(`${PREFIX}snap_same`)).toEqual(fresh);
  });
});
