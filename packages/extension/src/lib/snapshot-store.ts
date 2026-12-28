/**
 * Snapshot 存储：由 observe/query handler 写入，由 dom.* 等 handler 按 index 读出。
 *
 * 设计：
 * - Map<snapshotId, SnapshotEntry>
 * - 60s TTL，每次 newSnapshotId 前做一次被动 GC
 * - 写穿 chrome.storage.session：MV3 service worker 休眠会清空内存，但 TTL 窗口内
 *   快照需要在 SW 重启后仍可解析；启动时一次性 hydrate 回内存，保持 resolveTarget 同步
 * - 元素/条目携带捕获时 documentId：导航后旧 ref 必须 STALE_SNAPSHOT，不能静默改指新文档同名元素
 *
 * 多 frame（@since 0.4.0）：
 * - SnapshotElement.frameId 为元素所在 frame（跨 frame 全局唯一 index）
 * - SnapshotEntry.frameId 保留作为"主 frame hint"，向后兼容
 * - resolveTarget 优先读 element.frameId，否则回退到 entry.frameId
 */

export interface SnapshotElement {
  index: number;
  selector: string;
  /** 元素所在 frame id；跨 frame snapshot 用于路由。@since 0.4.0 */
  frameId?: number;
  /** 捕获时该元素所属 frame 的 documentId；用于拒绝导航后的旧 ref。 */
  documentId?: string;
  /** descriptor 自愈：observe 计算的 ARIA role；选择器失效时重匹配用。@since v0.10 */
  role?: string;
  /** descriptor 自愈：observe 计算的 accessible name；选择器失效时重匹配用。@since v0.10 */
  name?: string;
  pageNodeIndex?: number;
}

export interface SnapshotEntry {
  tabId: number;
  /** 向后兼容字段：单 frame snapshot 的 frameId hint；多 frame 时忽略，按 element.frameId 路由 */
  frameId?: number;
  capturedAt: number;
  fromObserve?: true;
  pagination?: boolean;
  elements: SnapshotElement[];
  /** frameId → 捕获时 documentId，元素级缺失时的兜底文档身份。 */
  documents?: Record<number, string>;
}

const snapshots = new Map<string, SnapshotEntry>();
export const SNAPSHOT_TTL_MS = 60_000;
/** 单条快照持久化上限；超过只留内存，SW 重启后按 STALE_SNAPSHOT 处理。 */
export const SNAPSHOT_PERSIST_MAX_BYTES = 512 * 1024;
const SESSION_KEY_PREFIX = "vtx:snap:";

let counter = 0;

export function newSnapshotId(): string {
  return `snap_${Date.now().toString(36)}_${++counter}`;
}

function sessionKey(snapshotId: string): string {
  return `${SESSION_KEY_PREFIX}${snapshotId}`;
}

type SessionArea = Pick<chrome.storage.StorageArea, "get" | "remove" | "set">;

function getSessionArea(): SessionArea | null {
  try {
    const g = globalThis as { chrome?: typeof chrome };
    const area = g.chrome?.storage?.session;
    return area && typeof area.get === "function" && typeof area.set === "function"
      ? (area as unknown as SessionArea)
      : null;
  } catch {
    return null;
  }
}

let persistenceQueue: Promise<void> = Promise.resolve();

/** 串行化 session 存储操作，保证 set/remove 顺序与内存一致；失败只告警不阻断动作。 */
function enqueuePersistence(op: (area: SessionArea) => Promise<void>): void {
  const area = getSessionArea();
  if (!area) return;
  persistenceQueue = persistenceQueue
    .then(() => op(area))
    .catch((error: unknown) => {
      console.warn("[vortex.snapshot] session persistence failed:", error);
    });
}

/** 等待已排队的持久化操作落盘（测试与关闭流程用）。 */
export function flushSnapshotPersistence(): Promise<void> {
  return persistenceQueue;
}

function parseSnapshotEntry(raw: unknown): SnapshotEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  if (typeof e.tabId !== "number" || typeof e.capturedAt !== "number" || !Array.isArray(e.elements)) {
    return null;
  }
  const elements: SnapshotElement[] = [];
  for (const item of e.elements) {
    if (!item || typeof item !== "object") return null;
    const el = item as Record<string, unknown>;
    if (typeof el.index !== "number" || typeof el.selector !== "string") return null;
    if (el.frameId !== undefined && typeof el.frameId !== "number") return null;
    if (el.documentId !== undefined && typeof el.documentId !== "string") return null;
    elements.push(el as unknown as SnapshotElement);
  }
  let documents: Record<number, string> | undefined;
  if (e.documents !== undefined) {
    if (!e.documents || typeof e.documents !== "object" || Array.isArray(e.documents)) return null;
    documents = {};
    for (const [key, value] of Object.entries(e.documents as Record<string, unknown>)) {
      const frameId = Number(key);
      if (!Number.isInteger(frameId) || typeof value !== "string") return null;
      documents[frameId] = value;
    }
  }
  return {
    tabId: e.tabId,
    capturedAt: e.capturedAt,
    elements,
    ...(typeof e.frameId === "number" ? { frameId: e.frameId } : {}),
    ...(e.fromObserve === true ? { fromObserve: true } : {}),
    ...(e.pagination === true ? { pagination: true } : {}),
    ...(documents ? { documents } : {}),
  };
}

let hydrationPromise: Promise<void> | null = null;

/**
 * 首次动作前把 chrome.storage.session 中未过期的快照读回内存。
 * 无 storage.session（单测/旧环境）时不缓存结果，后续调用可重试；hydrate 只做一次。
 */
export function ensureSnapshotHydrated(): Promise<void> {
  if (!hydrationPromise) {
    hydrationPromise = hydrateSnapshots().catch((error: unknown) => {
      hydrationPromise = null;
      console.warn("[vortex.snapshot] hydration failed:", error);
    });
  }
  return hydrationPromise;
}

async function hydrateSnapshots(): Promise<void> {
  const area = getSessionArea();
  if (!area) {
    hydrationPromise = null;
    return;
  }
  let all: Record<string, unknown>;
  try {
    all = ((await area.get(null)) ?? {}) as Record<string, unknown>;
  } catch (error) {
    hydrationPromise = null;
    console.warn("[vortex.snapshot] hydration read failed:", error);
    return;
  }
  const now = Date.now();
  const staleKeys: string[] = [];
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(SESSION_KEY_PREFIX)) continue;
    const snapshotId = key.slice(SESSION_KEY_PREFIX.length);
    if (snapshots.has(snapshotId)) continue; // 内存更新，优先保留
    const entry = parseSnapshotEntry(value);
    if (!entry || now - entry.capturedAt > SNAPSHOT_TTL_MS) {
      staleKeys.push(key);
      continue;
    }
    snapshots.set(snapshotId, entry);
  }
  if (staleKeys.length) {
    enqueuePersistence((target) => target.remove(staleKeys));
  }
}

export function gcSnapshots(): void {
  const now = Date.now();
  const removedKeys: string[] = [];
  for (const [id, entry] of snapshots) {
    if (now - entry.capturedAt > SNAPSHOT_TTL_MS) {
      snapshots.delete(id);
      removedKeys.push(sessionKey(id));
    }
  }
  if (removedKeys.length) {
    enqueuePersistence((target) => target.remove(removedKeys));
  }
}

export function setSnapshot(id: string, entry: SnapshotEntry): void {
  snapshots.set(id, entry);
  let serialized: string;
  try {
    serialized = JSON.stringify(entry);
  } catch (error) {
    console.warn("[vortex.snapshot] snapshot not persisted (serialize failed):", error);
    return;
  }
  const bytes = new TextEncoder().encode(serialized).length;
  if (bytes > SNAPSHOT_PERSIST_MAX_BYTES) {
    console.warn(
      `[vortex.snapshot] snapshot ${id} not persisted (${bytes} bytes exceeds ${SNAPSHOT_PERSIST_MAX_BYTES})`,
    );
    return;
  }
  const key = sessionKey(id);
  enqueuePersistence((target) => target.set({ [key]: JSON.parse(serialized) }));
}

export function deleteSnapshot(snapshotId: string): void {
  snapshots.delete(snapshotId);
  enqueuePersistence((target) => target.remove(sessionKey(snapshotId)));
}

export function getSnapshotEntry(snapshotId: string): SnapshotEntry | undefined {
  return snapshots.get(snapshotId);
}

/**
 * 取指定 tab 最近一次(未过期)的 observe 快照。
 * P1-3 marks 截图在未显式传 snapshotId 时,默认叠最近一次 observe 的 ref 编号。
 * 按 capturedAt 取最大,不依赖 Map 插入顺序（hydrate 出来的旧快照可能排在新建快照之后）。
 */
export function getLatestSnapshotForTab(tabId: number): { snapshotId: string; entry: SnapshotEntry } | undefined {
  const now = Date.now();
  let latest: { snapshotId: string; entry: SnapshotEntry } | undefined;
  for (const [snapshotId, entry] of snapshots) {
    if (entry.tabId !== tabId) continue;
    if (now - entry.capturedAt > SNAPSHOT_TTL_MS) continue;
    // 不依赖 Map 插入顺序：hydrate 出来的旧快照可能排在新建快照之后
    if (!latest || entry.capturedAt > latest.entry.capturedAt) {
      latest = { snapshotId, entry };
    }
  }
  return latest;
}
