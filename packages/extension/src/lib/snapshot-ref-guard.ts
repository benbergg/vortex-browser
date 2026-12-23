import { VtxErrorCode, vtxError } from "@vortex-browser/shared";
import { buildExecuteTarget } from "./tab-utils.js";
import { getSnapshotEntry, SNAPSHOT_TTL_MS, type SnapshotEntry } from "./snapshot-store.js";

/**
 * 在执行任何带 { index, snapshotId } 的 ref 动作前做文档身份校验。
 *
 * 为什么放在 router 入口：快照可持久化到 chrome.storage.session，SW 重启后会在 TTL 内
 * 恢复成可用 ref。仅凭 tabId/frameId/capturedAt 无法区分"同一 frame 换了一个文档"，
 * 旧 selector 若在新文档里恰好命中同名元素，会被静默当成合法目标。捕获时的 documentId
 * 是唯一能拒绝该情况的身份；这里统一在分发前校验，避免每个 handler 各自遗漏。
 *
 * 过期/缺条目/索引不存在不在这里报错：handler 的 resolveTarget 有自己的错误上下文与
 * 安全提示（如 pagination 的 execution-state-uncertain），这里只跳过校验交给 handler。
 * 无 documentId 的旧快照（或单测手写的快照）保持原行为；仅当快照带 documentId 时多一次
 * 轻量 executeScript 探针。
 */
export function needsSnapshotHydration(args: Record<string, unknown> | undefined): boolean {
  if (!args) return false;
  // index+snapshotId ref、drag 双 ref，以及仅带 snapshotId 的读快照动作（如 screenshot marks）
  return (
    typeof args.snapshotId === "string" ||
    typeof args.startSnapshotId === "string" ||
    typeof args.endSnapshotId === "string"
  );
}

export function hasSnapshotRefArgs(args: Record<string, unknown> | undefined): boolean {
  if (!args) return false;
  return (
    (typeof args.index === "number" && typeof args.snapshotId === "string") ||
    (typeof args.startIndex === "number" && typeof args.startSnapshotId === "string") ||
    (typeof args.endIndex === "number" && typeof args.endSnapshotId === "string")
  );
}

/** Batch actions are pinned to one tab even when no domain policy is enabled. */
export function assertBatchSnapshotTab(args: Record<string, unknown>, tabId: number | undefined): void {
  for (const key of ["snapshotId", "startSnapshotId", "endSnapshotId"]) {
    const id = args[key];
    if (typeof id !== "string") continue;
    const entry = getSnapshotEntry(id);
    if (entry && entry.tabId !== tabId) {
      throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Snapshot belongs to a different tab than the batch target", { snapshotId: id, tabId: entry.tabId });
    }
  }
}

export async function assertSnapshotRefDocument(args: Record<string, unknown> | undefined): Promise<void> {
  if (!args || !hasSnapshotRefArgs(args)) return;
  // 顶层 {index, snapshotId} 与 dragElement 的 start/end 双 ref 形态
  const refs: Array<{ index: number; snapshotId: string }> = [];
  if (typeof args.index === "number" && typeof args.snapshotId === "string") {
    refs.push({ index: args.index, snapshotId: args.snapshotId });
  }
  if (typeof args.startIndex === "number" && typeof args.startSnapshotId === "string") {
    refs.push({ index: args.startIndex, snapshotId: args.startSnapshotId });
  }
  if (typeof args.endIndex === "number" && typeof args.endSnapshotId === "string") {
    refs.push({ index: args.endIndex, snapshotId: args.endSnapshotId });
  }
  for (const ref of refs) {
    await checkRef(ref.index, ref.snapshotId);
  }
}

async function checkRef(index: number, snapshotId: string): Promise<void> {
  const entry = getSnapshotEntry(snapshotId);
  if (!entry) return;
  if (Date.now() - entry.capturedAt > SNAPSHOT_TTL_MS) return;
  const hit = entry.elements.find((element) => element.index === index);
  if (!hit) return;

  const frameId = hit.frameId ?? entry.frameId ?? 0;
  const documentId = hit.documentId ?? entry.documents?.[frameId];
  if (!documentId) return;

  let results: chrome.scripting.InjectionResult[];
  try {
    results = await probeDocument(entry, frameId);
  } catch (err) {
    throw mapProbeError(err, snapshotId, entry, frameId);
  }
  if (!results.some((result) => result.documentId === documentId)) {
    throw staleSnapshotError(snapshotId, entry, frameId);
  }
}

async function probeDocument(
  entry: SnapshotEntry,
  frameId: number,
): Promise<chrome.scripting.InjectionResult[]> {
  return chrome.scripting.executeScript({
    target: buildExecuteTarget(entry.tabId, frameId),
    func: () => true,
    world: "MAIN",
  });
}

function mapProbeError(
  err: unknown,
  snapshotId: string,
  entry: SnapshotEntry,
  frameId: number,
): Error {
  const message = err instanceof Error ? err.message : String(err);
  // tab 已不存在时保留既有 TAB_NOT_FOUND 语义；其余注入失败（典型：导航到不可注入页面、
  // frame 销毁）都是旧 ref 已失效，统一返回 STALE_SNAPSHOT 引导重新 observe
  if (message.includes("No tab")) {
    return vtxError(VtxErrorCode.TAB_NOT_FOUND, message, { tabId: entry.tabId, frameId });
  }
  return staleSnapshotError(snapshotId, entry, frameId);
}

function staleSnapshotError(
  snapshotId: string,
  entry: SnapshotEntry,
  frameId: number,
): Error {
  return vtxError(
    VtxErrorCode.STALE_SNAPSHOT,
    "Page changed since the snapshot was captured",
    { snapshotId, tabId: entry.tabId, frameId },
    { hint: "Re-run vortex_observe to refresh refs on the current page" },
  );
}
