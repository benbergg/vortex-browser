// packages/extension/src/handlers/capture.ts

import { CaptureActions, VtxErrorCode, vtxError } from "@vortex-browser/shared";
import type { ActionRouter } from "../lib/router.js";
import type { DebuggerManager } from "../lib/debugger-manager.js";
import { getActiveTabId, buildExecuteTarget, ensureFrameAttached } from "../lib/tab-utils.js";
import { getIframeOffset } from "../lib/iframe-offset.js";
import { resolveTarget } from "../lib/resolve-target.js";
import { loadPageSideModule } from "../adapter/page-side-loader.js";
import { ensureSnapshotHydrated, getSnapshotEntry, getLatestSnapshotForTab } from "../lib/snapshot-store.js";
import { drawMarksOnImage, type MarkRect } from "../lib/mark-overlay.js";
import { deviceMetricsPlan, getViewportOverride } from "./viewport.js";

// GIF 录制状态
interface GifSession {
  tabId: number;
  frames: string[]; // data URL 数组
  interval: ReturnType<typeof setInterval>;
  startTime: number;
}

let activeGifSession: GifSession | null = null;

// fullPage 截图的高度上限（CDP 单帧能力上限，超过则裁到此高度）
const MAX_FULLPAGE_HEIGHT = 8000;

interface CaptureResult {
  dataUrl: string;
  /** fullPage 内容超过 MAX_FULLPAGE_HEIGHT 被裁断时填充，告知调用方下半部分丢失 */
  truncation?: { contentHeight: number; capturedHeight: number };
}

/**
 * 能否走 chrome.tabs.captureVisibleTab 快路径。
 * captureVisibleTab 截的是**真实窗口**可见区,与 Emulation 模拟的视口无关——
 * 视口被 vortex_resize 改过时必须回退 CDP,否则静默返回真实窗口尺寸的图。
 */
export function canUseNativeCapture(o: {
  fullPage?: boolean;
  clip?: unknown;
  frameId?: number;
  deviceScaleFactor?: number;
  hasViewportOverride: boolean;
}): boolean {
  return (
    !o.fullPage &&
    !o.clip &&
    (o.frameId == null || o.frameId === 0) &&
    (o.deviceScaleFactor == null || o.deviceScaleFactor === 1) &&
    !o.hasViewportOverride
  );
}

/**
 * 基于 CDP Page.captureScreenshot 的截图实现。
 * 不要求 tab 活跃，支持 viewport / fullPage / clip 三种模式。
 * 内部字段：deviceScaleFactor 用于 bench LLM-judge 高 DPR 截图，frameId 为单 frame clip。
 */
async function captureTab(
  debuggerMgr: DebuggerManager,
  tabId: number,
  options: {
    format?: "png" | "jpeg";
    quality?: number;
    fullPage?: boolean;
    clip?: { x: number; y: number; width: number; height: number };
    deviceScaleFactor?: 1 | 2;
  } = {},
): Promise<CaptureResult> {
  const { format = "png", quality, fullPage = false, clip, deviceScaleFactor } = options;

  await debuggerMgr.enableDomain(tabId, "Page");

  // 常驻视口(vortex_resize)与截图临时高 DPR 必须合并下发,否则收尾会把视口抹掉
  const plan = deviceMetricsPlan(getViewportOverride(tabId), deviceScaleFactor);
  if (plan.setup) {
    // Emulation 域没有 enable 命令,enableDomain 会真机报 -32601;attach 即可
    await debuggerMgr.attach(tabId);
    await debuggerMgr.sendCommand(tabId, "Emulation.setDeviceMetricsOverride", plan.setup);
  }

  let truncation: CaptureResult["truncation"];
  try {
    const params: any = {
      format,
      captureBeyondViewport: fullPage || !!clip,
    };
    if (format === "jpeg" && quality != null) params.quality = quality;
    if (clip) {
      params.clip = { ...clip, scale: 1 };
    } else if (fullPage) {
      const metrics = await debuggerMgr.sendCommand(tabId, "Page.getLayoutMetrics") as any;
      const contentSize = metrics.cssContentSize ?? metrics.contentSize;
      const capturedHeight = Math.min(contentSize.height, MAX_FULLPAGE_HEIGHT);
      if (contentSize.height > MAX_FULLPAGE_HEIGHT) {
        truncation = { contentHeight: contentSize.height, capturedHeight };
      }
      params.clip = {
        x: 0,
        y: 0,
        width: contentSize.width,
        height: capturedHeight,
        scale: 1,
      };
    }
    const result = await debuggerMgr.sendCommand(tabId, "Page.captureScreenshot", params) as { data: string };
    return { dataUrl: `data:image/${format};base64,${result.data}`, truncation };
  } finally {
    // 设计文档 §3.5 + 决策 6: reset 失败让异常向上抛,bench sweep 应 abort
    if (plan.teardown === "clear") {
      await debuggerMgr.sendCommand(tabId, "Emulation.clearDeviceMetricsOverride", {});
    } else if (plan.teardown) {
      await debuggerMgr.sendCommand(tabId, "Emulation.setDeviceMetricsOverride", plan.teardown);
    }
  }
}

/**
 * 取顶层 frame(主文档)的滚动偏移。captureBeyondViewport:true 下 CDP clip 用「文档坐标」,
 * 而 capture.element / computeFrameClip 经 getBoundingClientRect + getIframeOffset 拿到的是
 * 「顶层视口相对坐标」。页面滚动后两者相差 window.scrollX/Y——不补这一项,滚动后截视口内某
 * 元素会落到文档同 y 的另一处,返回错误元素截图(白盒实测 2026-06-20)。scrollY=0 时两坐标系
 * 重合故仅在滚动页面暴露。跨源 iframe 内元素也只需补「顶层」滚动一次:祖先链各级自身滚动已
 * 包含在 getBoundingClientRect 累加里,唯独顶层视口→文档的换算缺这一项。定位失败时返 {0,0}
 * (退化为旧行为,绝不引入回归)。
 */
async function getTopScroll(tabId: number): Promise<{ x: number; y: number }> {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId }, // 不带 frameId → 顶层 frame
      func: () => ({ result: { x: window.scrollX, y: window.scrollY } }),
      world: "MAIN",
    });
    const v = (res[0]?.result as { result?: { x: number; y: number } })?.result;
    return v ?? { x: 0, y: 0 };
  } catch {
    return { x: 0, y: 0 };
  }
}

/**
 * 单截某 frame 时计算 viewport bbox 作 CDP clip。
 * 用 chrome.scripting.executeScript 在目标 frame 内取 documentElement bounding rect,
 * 再加 iframe-offset 拼绝对坐标。frameId=0 不走此路径(由 SCREENSHOT handler 守卫)。
 */
async function computeFrameClip(
  tabId: number,
  frameId: number,
): Promise<{ x: number; y: number; width: number; height: number }> {
  await ensureFrameAttached(tabId, frameId);
  const rectResults = await chrome.scripting.executeScript({
    target: buildExecuteTarget(tabId, frameId),
    func: () => {
      const r = document.documentElement.getBoundingClientRect();
      return { result: { x: r.left, y: r.top, width: r.width, height: r.height } };
    },
    world: "MAIN",
  });
  const rect = (rectResults[0]?.result as { result?: any })?.result;
  if (!rect) {
    throw vtxError(VtxErrorCode.JS_EXECUTION_ERROR, `Failed to compute clip for frameId=${frameId}`);
  }
  const { x: offsetX, y: offsetY } = await getIframeOffset(tabId, frameId);
  const topScroll = await getTopScroll(tabId);
  return {
    x: rect.x + offsetX + topScroll.x,
    y: rect.y + offsetY + topScroll.y,
    width: rect.width,
    height: rect.height,
  };
}

/**
 * P1-3 薄视觉兑底(Set-of-Mark):把 observe 快照的 ref 编号叠到视口截图上。
 * 图上数字 == 快照 index == vortex_act 的 @ref,让模型对 canvas/地图/无 alt 图等
 * 硬视觉区域也能精确定位并操作。
 *
 * 复用 observe 快照的 index→selector(显式 snapshotId 优先,否则该 tab 最近一次
 * observe),在主 frame 内按 selector 实时量 getBoundingClientRect →视口内元素叠标。
 * 仅主 frame(跨 frame 叠标需偏移复合,v1 略),仅视口截图(叠标坐标系=视口物理像素)。
 * 任何失败退化返回原图,绝不因叠标丢截图。
 */
async function overlayMarks(
  tid: number,
  dataUrl: string,
  snapshotId: string | undefined,
): Promise<{ dataUrl?: string; count: number; refs?: number[]; note?: string }> {
  // 隐式 latest 查询（不传 snapshotId）也要等 SW 启动后的持久化快照恢复
  await ensureSnapshotHydrated();
  const snap = snapshotId ? getSnapshotEntry(snapshotId) : getLatestSnapshotForTab(tid)?.entry;
  if (!snap) {
    return { count: 0, note: "marks:true 需先 vortex_observe(无可用快照)" };
  }
  // 仅主 frame 元素(frameId 0/undefined);跨 frame 叠标需偏移复合,v1 跳过
  const mainEls = snap.elements.filter((e) => (e.frameId ?? 0) === 0);
  const skippedCross = snap.elements.length - mainEls.length;
  if (mainEls.length === 0) {
    return { count: 0, note: "快照无主 frame 元素" };
  }
  // 加载 dom-resolve,queryDeep 穿 open shadow(与 ELEMENT handler 一致)
  await loadPageSideModule(tid, 0, "dom-resolve");
  const items = mainEls.map((e) => ({ index: e.index, selector: e.selector }));
  const measured = await chrome.scripting.executeScript({
    target: { tabId: tid }, // 不带 frameId → 主 frame
    world: "MAIN",
    func: (list: Array<{ index: number; selector: string }>) => {
      const R = (window as unknown as { __vortexDomResolve?: { queryDeep(s: string): Element | null } }).__vortexDomResolve;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const dpr = window.devicePixelRatio || 1;
      const rects: Array<{ index: number; x: number; y: number; w: number; h: number; inViewport: boolean }> = [];
      for (const it of list) {
        let el: Element | null = null;
        try {
          el = R?.queryDeep ? R.queryDeep(it.selector) : document.querySelector(it.selector);
        } catch {
          el = null;
        }
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const inV = r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
        if (!inV) continue;
        rects.push({ index: it.index, x: r.left, y: r.top, w: r.width, h: r.height, inViewport: true });
      }
      return { result: { rects, dpr } };
    },
    args: [items],
  });
  const mres = (measured[0]?.result as { result?: { rects: MarkRect[]; dpr: number } } | undefined)?.result;
  if (!mres || mres.rects.length === 0) {
    const note = skippedCross > 0 ? `视口内无可标元素(${skippedCross} 跨 frame 略)` : "视口内无可标元素";
    return { count: 0, note };
  }
  const { dataUrl: marked, count, refs } = await drawMarksOnImage(dataUrl, mres.rects, mres.dpr);
  if (count === 0) return { count: 0, note: "视口内无可标元素" };
  return { dataUrl: marked, count, refs };
}

export function registerCaptureHandlers(
  router: ActionRouter,
  debuggerMgr: DebuggerManager,
): void {
  router.registerAll({
    [CaptureActions.SCREENSHOT]: async (args, tabId) => {
      const tid = await getActiveTabId((args.tabId as number | undefined) ?? tabId);
      const format = (args.format as "png" | "jpeg") ?? "png";
      const quality = args.quality as number | undefined;
      const fullPage = args.fullPage as boolean | undefined;
      const clip = args.clip as { x: number; y: number; width: number; height: number } | undefined;
      const deviceScaleFactor = args.deviceScaleFactor as 1 | 2 | undefined;
      const frameId = args.frameId as number | undefined;
      const marks = args.marks === true;
      const marksSnapshotId = args.snapshotId as string | undefined;
      // marks 仅支持默认视口截图(非 fullPage/clip/单 frame):叠标坐标系=视口物理像素
      const marksApplicable = marks && !fullPage && !clip && (frameId == null || frameId === 0);

      // Native 快路径:viewport 截图(非 fullPage/clip/单 frame/DPR override)走
      // chrome.tabs.captureVisibleTab(~10-50ms),绕开 CDP debugger.attach 的 ~3s
      // 开销 + "调试中" 黄条(baseline nativeP50=5ms vs cdpP50=3289ms)。
      // captureVisibleTab 只能截「窗口当前活跃 tab 的可见区」,故须确认目标 tab 活跃;
      // 非活跃 tab / fullPage / clip / 单 frame / DPR override 仍走 CDP。任何 native
      // 失败(受限页、瞬时态)经 try/catch 回退 CDP——native 仅作优化,绝不引入回归。
      // DPR 等价:被替换的旧 CDP 默认路径(无 clip → 无 `clip.scale:1`)本就按物理
      // device-pixel 出图(scale:1 仅 fullPage/clip 分支强制),captureVisibleTab 同样
      // 按物理 DPR 出图——故 Retina(DPR=2)上两路径均 2x,默认 viewport 截图无尺寸差。
      const wantsNative = canUseNativeCapture({
        fullPage,
        clip,
        frameId,
        deviceScaleFactor,
        hasViewportOverride: getViewportOverride(tid) != null,
      });
      if (wantsNative) {
        try {
          const tab = await chrome.tabs.get(tid);
          // windowId 必须有效:WINDOW_ID_NONE(-1)/undefined(detached/minimized 边缘态)
          // 下 captureVisibleTab 会 reject,虽被 catch 兜回 CDP 但白跑一轮——直接跳过。
          if (tab.active && tab.windowId != null && tab.windowId >= 0) {
            const opts: chrome.tabs.CaptureVisibleTabOptions = { format };
            if (format === "jpeg" && quality != null) opts.quality = quality;
            let dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, opts);
            let marksMeta: Awaited<ReturnType<typeof overlayMarks>> | undefined;
            if (marksApplicable) {
              marksMeta = await overlayMarks(tid, dataUrl, marksSnapshotId);
              if (marksMeta.dataUrl) dataUrl = marksMeta.dataUrl;
            }
            return {
              dataUrl,
              format: marksMeta?.dataUrl ? "png" : format,
              ...(!marksMeta?.dataUrl && format === "jpeg" && quality != null ? { quality } : {}),
              fullPage: false,
              ...(marksMeta ? { marks: marksMeta.count, ...(marksMeta.refs ? { markedRefs: marksMeta.refs } : {}), ...(marksMeta.note ? { marksNote: marksMeta.note } : {}) } : {}),
              timestamp: Date.now(),
            };
          }
        } catch {
          // native 失败 → 落到下方 CDP 路径(proven path)
        }
      }

      let effectiveClip = clip;
      if (frameId != null && frameId !== 0 && !clip) {
        effectiveClip = await computeFrameClip(tid, frameId);
      }

      const captured = await captureTab(debuggerMgr, tid, { format, quality, fullPage, clip: effectiveClip, deviceScaleFactor });
      let dataUrl = captured.dataUrl;
      const truncation = captured.truncation;
      let marksMeta: Awaited<ReturnType<typeof overlayMarks>> | undefined;
      if (marksApplicable) {
        marksMeta = await overlayMarks(tid, dataUrl, marksSnapshotId);
        if (marksMeta.dataUrl) dataUrl = marksMeta.dataUrl;
      }

      return {
        dataUrl,
        format: marksMeta?.dataUrl ? "png" : format,
        ...(!marksMeta?.dataUrl && format === "jpeg" && quality != null ? { quality } : {}),
        ...(deviceScaleFactor != null ? { deviceScaleFactor } : {}),
        ...(frameId != null ? { frameId } : {}),
        fullPage: !!fullPage,
        ...(marksMeta ? { marks: marksMeta.count, ...(marksMeta.refs ? { markedRefs: marksMeta.refs } : {}), ...(marksMeta.note ? { marksNote: marksMeta.note } : {}) } : {}),
        ...(truncation
          ? { truncated: true, contentHeight: truncation.contentHeight, capturedHeight: truncation.capturedHeight }
          : {}),
        timestamp: Date.now(),
      };
    },

    [CaptureActions.ELEMENT]: async (args, tabId) => {
      // 复用 resolveTarget:支持 selector 或 @ref(index+snapshotId),与 DOM 类 handler 一致
      const __t = resolveTarget(args);
      const selector = __t.selector;
      const tid = await getActiveTabId(__t.boundTabId ?? (args.tabId as number | undefined) ?? tabId);
      const frameId = __t.boundFrameId ?? (args.frameId as number | undefined);
      if (frameId != null) await ensureFrameAttached(tid, frameId);
      const format = (args.format as "png" | "jpeg") ?? "png";
      const quality = args.quality as number | undefined;

      // 加载 dom-resolve,使 inline func 经 queryDeep 穿 open shadow 解析 selector——
      // 否则 document.querySelector 不穿 shadow,shadow 内元素的 @ref 截图 ELEMENT_NOT_FOUND
      // (族 K 读路径 shadow 穿透,与 content.ts/dom.ts 一致)。
      await loadPageSideModule(tid, frameId, "dom-resolve");

      // 1. 在目标 frame 内取元素 rect
      const rectResults = await chrome.scripting.executeScript({
        target: buildExecuteTarget(tid, frameId),
        func: (sel: string) => {
          const el = (window as any).__vortexDomResolve.queryDeep(sel);
          if (!el) return { error: `Element not found: ${sel}` };
          const r = el.getBoundingClientRect();
          return {
            result: { x: r.left, y: r.top, width: r.width, height: r.height },
          };
        },
        args: [selector],
        world: "MAIN",
      });
      const rectRes = rectResults[0]?.result as { result?: any; error?: string };
      if (rectRes?.error) throw vtxError(rectRes.error.startsWith("Element not found:") ? VtxErrorCode.ELEMENT_NOT_FOUND : VtxErrorCode.JS_EXECUTION_ERROR, rectRes.error, { selector });
      const rect = rectRes.result;

      // 零尺寸元素（display:none / 隐藏 / 0×0 box）无法截图:优雅报 NOT_VISIBLE,
      // 而非把下游 CDP 的 "Cannot take screenshot with 0 width" 裸错粗归为 JS_EXECUTION_ERROR。
      if (rect.width === 0 || rect.height === 0) {
        throw vtxError(
          VtxErrorCode.NOT_VISIBLE,
          `Element ${selector} has zero dimensions (hidden / display:none / 0×0 box), cannot screenshot`,
          { selector },
        );
      }

      // 2. iframe 坐标偏移（复用共享工具）+ 顶层文档滚动偏移
      //    （captureBeyondViewport:true 的 clip 用文档坐标,须把视口相对坐标补回滚动量）
      const { x: offsetX, y: offsetY } = await getIframeOffset(tid, frameId);
      const topScroll = await getTopScroll(tid);
      const absRect = {
        x: rect.x + offsetX + topScroll.x,
        y: rect.y + offsetY + topScroll.y,
        width: rect.width,
        height: rect.height,
      };

      // 3. CDP 裁剪截图
      const { dataUrl } = await captureTab(debuggerMgr, tid, {
        format,
        quality,
        clip: absRect,
      });

      return {
        dataUrl,
        format,
        ...(format === "jpeg" && quality != null ? { quality } : {}),
        selector,
        rect: absRect,
        timestamp: Date.now(),
      };
    },

    [CaptureActions.GIF_START]: async (args, tabId) => {
      if (activeGifSession) throw vtxError(VtxErrorCode.INVALID_PARAMS, "GIF recording already in progress", { extras: { state: "already_recording" } }, { hint: "Stop the current recording with vortex_capture_gif_stop before starting a new one." });

      const tid = await getActiveTabId((args.tabId as number | undefined) ?? tabId);
      const fps = (args.fps as number) ?? 2;
      const intervalMs = Math.round(1000 / fps);

      activeGifSession = {
        tabId: tid,
        frames: [],
        startTime: Date.now(),
        interval: setInterval(async () => {
          if (!activeGifSession) return;
          try {
            const { dataUrl } = await captureTab(debuggerMgr, activeGifSession.tabId, { format: "png" });
            activeGifSession.frames.push(dataUrl);
          } catch (err) {
            console.error("[capture] gif frame error:", err);
          }
        }, intervalMs),
      };

      return { recording: true, tabId: tid, fps };
    },

    [CaptureActions.GIF_FRAME]: async () => {
      if (!activeGifSession) throw vtxError(VtxErrorCode.INVALID_PARAMS, "No GIF recording in progress", { extras: { state: "not_recording" } }, { hint: "Call vortex_capture_gif_start first." });

      const { dataUrl } = await captureTab(debuggerMgr, activeGifSession.tabId, { format: "png" });
      activeGifSession.frames.push(dataUrl);

      return { frameCount: activeGifSession.frames.length };
    },

    [CaptureActions.GIF_STOP]: async () => {
      if (!activeGifSession) throw vtxError(VtxErrorCode.INVALID_PARAMS, "No GIF recording in progress", { extras: { state: "not_recording" } }, { hint: "Call vortex_capture_gif_start first." });

      clearInterval(activeGifSession.interval);
      const session = activeGifSession;
      activeGifSession = null;

      return {
        frames: session.frames,
        frameCount: session.frames.length,
        duration: Date.now() - session.startTime,
        tabId: session.tabId,
      };
    },
  });
}
