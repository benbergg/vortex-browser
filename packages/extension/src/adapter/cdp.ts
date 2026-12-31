// L1 CDP Adapter：chrome.debugger.* 包装。
// 不被 L2/L3/L4 import（depcruise 强制；见 .dependency-cruiser.cjs）。
// PR #1 各 task 逐步迁入：clickBBox / cdpClickElement / 3 个 CDP driver。

import { VtxError, VtxErrorCode, vtxError } from "@vortex-browser/shared";
import { getIframeOffset } from "../lib/iframe-offset.js";
import type { DebuggerManager } from "../lib/debugger-manager.js";
import { pageQuery as nativePageQuery, mapPageError } from "./native.js";
import type { ClickEffect } from "../page-side/click-effect.js";
import { buildExecuteTarget } from "../lib/tab-utils.js";
import { getSnapshotEntry } from "../lib/snapshot-store.js";

// dialog 应答策略 arm/read 共享 helper(与 dom.ts 版本同源,因 cdp.ts 不能 import dom.ts 而本地重复)。
async function armDialogPolicyCdp(
  tid: number, frameId: number | undefined,
  answer: "accept" | "dismiss", promptText: string | null,
): Promise<void> {
  await chrome.scripting.executeScript({
    target: buildExecuteTarget(tid, frameId), world: "MAIN",
    func: (a: string, pt: string | null) => {
      (window as any).__vortexDialogPolicy = {
        armed: true, until: 0, answer: a === "accept" ? "accept" : "dismiss",
        promptText: pt, captured: [],
      };
    },
    args: [answer, promptText],
  });
}

async function readDialogCapturedAndDisarmCdp(
  tid: number, frameId: number | undefined,
): Promise<Array<{ type: string; message: string }>> {
  const r = await chrome.scripting.executeScript({
    target: buildExecuteTarget(tid, frameId), world: "MAIN",
    func: () => {
      const d = (window as any).__vortexDialogPolicy;
      const cap = (d?.captured ?? []) as Array<{ type: string; message: string }>;
      if (d) { d.armed = false; d.until = Date.now() + 1000; }
      return cap;
    },
  });
  return (r[0]?.result as Array<{ type: string; message: string }>) ?? [];
}

/**
 * CDP 真鼠标 click at page-coords (x, y)。
 * 抽取自 dom.ts 3 处重复（runDateRangeDriverCDP / runCascaderDriverCDP / runTimePickerDriverCDP）。
 * CLICK handler useRealMouse 分支 inline 版本将在 T1.9（cdpClickElement 抽取）一并合并复用。
 *
 * 注：调用方负责把 viewport-coords + iframe offset 加为 page-coords 后传入。
 * 这样设计避免本函数内部隐式调用 getIframeOffset，cdpClickElement 可以提前算 1 次复用。
 *
 * debuggerMgr 显式参数（cdp.ts 内不持有状态，见 §0.2 约束 #1）。
 */
export async function clickBBox(
  debuggerMgr: DebuggerManager,
  tabId: number,
  x: number,
  y: number,
  beforeDispatch?: () => Promise<void>,
  afterMove?: () => Promise<void>,
  onInputAttempt?: () => void,
): Promise<void> {
  await debuggerMgr.attach(tabId);
  if (beforeDispatch) await beforeDispatch();
  onInputAttempt?.();
  await debuggerMgr.sendCommand(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  if (afterMove) await afterMove();
  await debuggerMgr.sendCommand(tabId, "Input.dispatchMouseEvent", {
    type: "mousePressed", x, y, button: "left", clickCount: 1,
  });
  await debuggerMgr.sendCommand(tabId, "Input.dispatchMouseEvent", {
    type: "mouseReleased", x, y, button: "left", clickCount: 1,
  });
}

interface ClickGuard {
  node: string;
  hit: string;
  external: boolean;
  parentSlot?: number | "shadow";
}

// A cross-origin child can compare WindowProxy identities but cannot read its host DOM.
// Resolve the same slot in the parent's isolated world, including shadow-hosted frames.
async function crossOriginPoint(tabId: number, slot: number | "shadow", x: number, y: number) {
  // Shadow-hosted children are not indexed by window.frames. Only use elimination
  // when the browser frame tree confirms exactly one unindexed direct child.
  const childCount = slot === "shadow"
    ? (await chrome.webNavigation.getAllFrames({ tabId }))?.filter(frame => frame.parentFrameId === 0).length
    : undefined;
  const [row] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] }, world: "ISOLATED",
    func: (index: number | "shadow", cx: number, cy: number, count: number | null) => {
      const child = index === "shadow" ? null : window.frames[index];
      if (index === "shadow" ? count !== window.length + 1 : !child) return null;
      const shadow = (el: Element) => el.shadowRoot ??
        (el instanceof HTMLElement ? chrome.dom?.openOrClosedShadowRoot(el) : null);
      function find(root: Document | ShadowRoot): HTMLIFrameElement | null {
        for (const frame of Array.from(root.querySelectorAll("iframe"))) {
          if (child ? frame.contentWindow === child : root instanceof ShadowRoot && frame.contentWindow) return frame;
        }
        if (child) return null;
        for (const el of Array.from(root.querySelectorAll("*"))) {
          const nested = shadow(el);
          if (!nested) continue;
          const match = find(nested);
          if (match) return match;
        }
        return null;
      }
      const owner = find(document);
      if (!owner) return null;
      // Only a translation plus the border is represented in the point below.
      for (let el: Element | null = owner; el; el = el.assignedSlot ?? el.parentElement ?? (el.getRootNode() as ShadowRoot).host) {
        const s = window.getComputedStyle(el);
        if (el === owner && [s.paddingLeft, s.paddingRight, s.paddingTop, s.paddingBottom].some(p => p !== '0px')) return 'geometry';
        if ([s.transform, s.translate, s.rotate, s.scale].some(v => v !== 'none') ||
            (s.zoom !== '1' && s.zoom !== 'normal')) return 'geometry';
      }
      const bounds = owner.getBoundingClientRect();
      const x = bounds.left + owner.clientLeft + cx;
      const y = bounds.top + owner.clientTop + cy;
      let hit = document.elementFromPoint(x, y);
      while (hit && hit !== owner) {
        const inner = shadow(hit)?.elementFromPoint(x, y);
        if (!inner || inner === hit) return null;
        hit = inner;
      }
      return hit === owner ? { x, y } : null;
    },
    args: [slot, x, y, childCount ?? null],
  });
  if (row?.result === 'geometry') throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Cannot map iframe coordinates with padding or transforms");
  if (slot === "shadow" && !row?.result) throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Cannot uniquely verify the shadow iframe");
  if (!row?.result) throw vtxError(VtxErrorCode.ELEMENT_OCCLUDED, "Cannot verify the target iframe at the click point");
  return row.result;
}

type ClickDocument = Document & {
  __vortexClickNodes?: {
    ids: WeakMap<Element, string>;
    contains(target: Element, hit: Element): boolean;
    canMapOwner?(owner: Element): boolean;
  };
};

async function verifyMovedHit(tabId: number, documentId: string, selector: string, x: number, y: number, guard: ClickGuard, frameId = 0) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] }, world: "MAIN",
    func: (sel: string, px: number, py: number, before: ClickGuard) => {
      const state = (document as ClickDocument).__vortexClickNodes;
      const resolve = (window as any).__vortexDomResolve;
      const matches: Element[] = resolve.queryAllDeep(sel);
      const el = matches[0];
      if (!state || matches.length !== 1 || !el.isConnected || el.ownerDocument !== document || state.ids.get(el) !== before.node) return false;
      if (!resolve.isEnabled(el)) return "disabled";
      // 鼠标停在顶层原坐标。移入后宿主可能被遮挡或移动，不能沿用旧帧偏移。
      if (before.parentSlot !== undefined) {
        if (window.parent !== window.top) return false;
        if (before.parentSlot === "shadow") {
          for (let i = 0; i < window.parent.length; i++) if (window.parent.frames[i] === window) return false;
        } else if (window.parent.frames[before.parentSlot] !== window) return false;
      } else if (window !== window.top) {
        const owner = window.frameElement;
        if (!owner?.isConnected || window.parent !== window.top) return false;
        if (!state.canMapOwner?.(owner)) return 'geometry';
        let parentHit = owner.ownerDocument.elementFromPoint(px, py);
        while (parentHit?.shadowRoot) {
          const inner = parentHit.shadowRoot.elementFromPoint(px, py);
          if (!inner || inner === parentHit) break;
          parentHit = inner;
        }
        if (parentHit !== owner) return "occluded";
        const bounds = owner.getBoundingClientRect();
        px -= bounds.left + owner.clientLeft;
        py -= bounds.top + owner.clientTop;
      }
      const hit: Element | null = resolve.deepElementFromPoint(px, py);
      if (!hit || !resolve.classifyHit(el, hit).ok) return "occluded";
      // 弹窗遮罩也可能通过 classifyHit；子树外只认可探测时已命中的同一节点。
      if (state.contains(el, hit) || (before.external && state.ids.get(hit) === before.hit)) return true;
      return "occluded";
    },
    args: [selector, x, y, guard],
  }).catch((err: unknown) => {
    console.warn("[vortex.cdp] post-move hit validation failed", err);
    throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Cannot verify the original document after mouse movement");
  });
  const row = results[0];
  if (results.length !== 1 || row.frameId !== frameId || row.documentId !== documentId) {
    throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Original document unavailable after mouse movement");
  }
  if (row.result === 'geometry') throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Cannot map iframe coordinates with padding or transforms");
  if (row.result === "disabled") throw vtxError(VtxErrorCode.ELEMENT_DISABLED, "Target disabled after mouse movement");
  if (row.result === "occluded") throw vtxError(VtxErrorCode.ELEMENT_OCCLUDED, "Target covered after mouse movement");
  if (row.result !== true) throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Target changed after mouse movement");
}

/**
 * useRealMouse click：page-side 探测元素中心点 → CDP 真鼠标三连击。
 * 抽取自 dom.ts CLICK handler useRealMouse 分支（v0.5.0 spec L99-205 区域）。
 * 注：page-side func 字面量保留在本函数体内，不能引用外部模块（chrome.scripting 序列化限制）。
 *
 * scripting world: MAIN（page-side actionability 探测）。
 * debuggerMgr 显式参数（cdp.ts 内不持有状态，见 §0.2 约束 #1）。
 */
export async function cdpClickElement(
  debuggerMgr: DebuggerManager,
  tabId: number,
  frameId: number | undefined,
  selector: string,
  // force=true skips occlusion check (ELEMENT_OCCLUDED only); disabled/detached/not_found/ambiguous still apply
  // observeEffect: GAP-G(N0062) 效果信号采集，需 caller 预注入 click-effect 模块；opt-in，默认关
  // onDialog/promptText: dialog 应答策略，arm 后 CDP 点击触发的 confirm/prompt 按此策略应答
  options: { force?: boolean; observeEffect?: boolean; windowMs?: number; onDialog?: string; promptText?: string | null; pagination?: { snapshotId: string; nodeIndex: number }; guardDocumentId?: string; checkFrameOwner?: boolean; deadlineAt?: number } = {},
): Promise<{
  success: true;
  element: { tag: string; text?: string };
  x: number;
  y: number;
  mode: "realMouse";
  effect?: ClickEffect;
  dialogs?: Array<{ type: string; message: string }>;
}> {
  const { force = false, observeEffect = false, windowMs, onDialog, promptText, pagination, guardDocumentId, deadlineAt } = options;
  const dlgAnswer = onDialog === "accept" ? "accept" : "dismiss";
  // 普通主帧没有 iframe offset 查询。未采集效果时，探测成功即可 arm，省一次 MAIN 往返。
  // 采集效果时仍须先 begin，避免 begin 失败后留下已启用的策略。
  const probePolicy = guardDocumentId && !options.checkFrameOwner && !observeEffect
    ? { armed: true, until: 0, answer: dlgAnswer, promptText: promptText ?? null, captured: [] }
    : null;
  const rectRes = await nativePageQuery<{
    result?: { x: number; y: number; tag: string; text?: string; guard?: ClickGuard; topPoint?: { x: number; y: number } };
    error?: string;
    errorCode?: string;
    extras?: Record<string, unknown>;
  }>(
    tabId,
    frameId,
    (sel: string, force: boolean, page?: { snapshotId: string; nodeIndex: number } | null, guarded = false, policy?: typeof probePolicy, checkFrameOwner = false) => {
      try {
        const captured: Element | null = page ? (window as any).__vortexPageSnapshots?.[page.snapshotId]?.validate?.(page.nodeIndex, sel, true) ?? null : null;
        if (page && !captured) return { errorCode: "STALE_SNAPSHOT", error: "Page changed since the snapshot was captured" };
        // === 探测 ===
        // 与门(dom.ts CLICK 同步路径)一致:经 __vortexDomResolve.queryAllDeep 穿 open
        // shadow,而非旧 light-DOM querySelectorAll——否则 shadow-internal ref 在此假阴
        // ELEMENT_NOT_FOUND,门却能解析,两路不一致(#14)。caller 已预加载 dom-resolve;
        // 万一未就绪(注入失败)回退 light-DOM,不崩。
        const resolve = (window as any).__vortexDomResolve;
        const els: Element[] = captured ? [captured] : resolve
          ? (resolve.queryAllDeep(sel) as Element[])
          : Array.from(document.querySelectorAll(sel));
        if (els.length === 0) {
          return { errorCode: "ELEMENT_NOT_FOUND", error: `Element not found: ${sel}` };
        }
        if (els.length > 1) {
          return {
            errorCode: "SELECTOR_AMBIGUOUS",
            error: `Selector "${sel}" matched ${els.length} elements`,
            extras: { matchCount: els.length },
          };
        }
        const el = els[0] as HTMLElement;
        // disabled 判定走门同款 isEnabled(含 aria-disabled),旧版只判 .disabled(#29)。
        const enabled = resolve
          ? resolve.isEnabled(el)
          : (el as HTMLInputElement).disabled !== true;
        if (!enabled) {
          return { errorCode: "ELEMENT_DISABLED", error: `Element ${sel} is disabled` };
        }
        const rect0 = el.getBoundingClientRect();
        if (rect0.width === 0 || rect0.height === 0) {
          return {
            errorCode: "ELEMENT_DETACHED",
            error: `Element ${sel} has zero dimensions (detached or hidden)`,
          };
        }
        // 元素已完全在视口内 → 跳过 scrollIntoView。无谓的 block:center 会把已可点
        // 元素强行滚到几何中心,在「内部 overflow/transform 容器 + JS 监听并弹回」的
        // 动态画布(React Flow 等)上触发容器临时滚动:act 同步缓存坐标后容器 ~50ms
        // 弹回,CDP 异步 dispatchMouse 时坐标已失效 → 点中相邻元素(2026-06-14
        // reactflow.dev dogfood B2:pyramid radio 被点成 cube)。仅当元素未完全可见才
        // 滚动(此时滚动必要),保留居中避遮挡;视口内被遮挡由下方 occlusion 检查兜底。
        // 同源守卫见 dom.ts CLICK 同步路径(注入闭包不能引模块级 helper);mouse.ts drag
        // 用 scrollIntoView({block:"nearest"})对完全可见元素天然不滚,无需此守卫。
        // 已知 trade-off:完全可见但被 sticky/fixed 居中遮挡的元素,旧 block:center 会滚到
        // 中心脱离遮挡,跳过后可能命中下方 occlusion 检查报 ELEMENT_OCCLUDED——可接受,因
        // loud 的 OCCLUDED 报错优于 silent 点错相邻元素,caller 可 force=true 兜底。
        const __vw = window.innerWidth, __vh = window.innerHeight;
        const __fullyInView =
          rect0.top >= 0 && rect0.left >= 0 &&
          rect0.bottom <= __vh && rect0.right <= __vw;
        if (!__fullyInView) {
          el.scrollIntoView({ block: "center", inline: "center" });
        }
        const rect = el.getBoundingClientRect();
        const cxInner = rect.left + rect.width / 2;
        const cyInner = rect.top + rect.height / 2;
        // occlusion 检查:用穿 shadow 的 deepElementFromPoint,与门一致——对 shadow-internal
        // 元素 document.elementFromPoint 返回 shadow host 会误判 ELEMENT_OCCLUDED(#14)。
        const topEl = resolve
          ? (resolve.deepElementFromPoint(cxInner, cyInner) as Element | null)
          : document.elementFromPoint(cxInner, cyInner);
        // 命中归属判定收敛到 __vortexDomResolve.classifyHit(与门同一真源)。
        if (!force) {
          // fail closed:判定不可用即报错,导航后本就该重新 observe
          if (!resolve?.classifyHit) {
            return {
              errorCode: "NOT_ATTACHED",
              error: `Hit-ownership check unavailable for ${sel} (page-side module missing — page likely navigated); retry re-injects it`,
            };
          }
          const own = resolve.classifyHit(el, topEl) as { ok: boolean; blocker?: string; kind?: string };
          if (!own.ok) {
            return {
              errorCode: "ELEMENT_OCCLUDED",
              error: `Element ${sel} is covered by <${own.blocker}>`,
              extras: { blocker: own.blocker, hitKind: own.kind },
            };
          }
        }
        // 同源直属帧可直接读宿主；跨源直属帧先用 WindowProxy 确认父窗口中的位置。
        let topPoint: { x: number; y: number } | undefined;
        let parentSlot: ClickGuard["parentSlot"];
        let canMapOwner: ((owner: Element) => boolean) | undefined;
        if (checkFrameOwner && window.parent === window.top) {
          let parentDoc: Document | undefined;
          try {
            parentDoc = window.parent.document;
          } catch (error) {
            if (!(error instanceof DOMException && error.name === "SecurityError")) throw error;
            if (guarded) {
              for (let i = 0; i < window.parent.length; i++) {
                if (window.parent.frames[i] === window) { parentSlot = i; break; }
              }
              parentSlot ??= "shadow";
            }
          }
          if (parentDoc) {
            const owner = window.frameElement;
            if (!owner?.isConnected || owner.ownerDocument !== parentDoc) {
              return { errorCode: "STALE_SNAPSHOT", error: "Target frame is no longer attached" };
            }
            if (guarded) {
              // The post-move probe runs in the same child document. Keep the check
              // with its node identities so both probes use the same mapping rules.
              canMapOwner = (frame) => {
                const view = frame.ownerDocument.defaultView!;
                for (let el: Element | null = frame; el; el = el.assignedSlot ?? el.parentElement ?? (el.getRootNode() as ShadowRoot).host) {
                  const s = view.getComputedStyle(el);
                  if (el === frame && [s.paddingLeft, s.paddingRight, s.paddingTop, s.paddingBottom].some(p => p !== '0px')) return false;
                  if ([s.transform, s.translate, s.rotate, s.scale].some(v => v !== 'none') ||
                      (s.zoom !== '1' && s.zoom !== 'normal')) return false;
                }
                return true;
              };
              if (!canMapOwner(owner)) return { errorCode: 'STALE_SNAPSHOT', error: 'Cannot map iframe coordinates with padding or transforms' };
            }
            const bounds = owner.getBoundingClientRect();
            const x = bounds.left + owner.clientLeft + cxInner;
            const y = bounds.top + owner.clientTop + cyInner;
            let hit = parentDoc.elementFromPoint(x, y);
            while (hit?.shadowRoot) {
              const inner = hit.shadowRoot.elementFromPoint(x, y);
              if (!inner || inner === hit) break;
              hit = inner;
            }
            if (hit !== owner) {
              return { errorCode: "ELEMENT_OCCLUDED", error: "Click point does not hit the target iframe" };
            }
            topPoint = { x, y };
          }
        }
        let guard: ClickGuard | undefined;
        if (guarded && (!checkFrameOwner || topPoint || parentSlot !== undefined) && topEl) {
          const state = (document as ClickDocument).__vortexClickNodes ??= {
            ids: new WeakMap<Element, string>(),
            contains(target: Element, hit: Element) {
              for (let n: Node | null = hit; n; n = (n as Element).assignedSlot ?? n.parentNode ?? (n as ShadowRoot).host) {
                if (n === target) return true;
              }
              return false;
            },
          };
          if (canMapOwner) state.canMapOwner = canMapOwner;
          const id = (node: Element) => {
            let value = state.ids.get(node);
            if (!value) {
              value = crypto.getRandomValues(new Uint32Array(4)).join("-");
              state.ids.set(node, value);
            }
            return value;
          };
          guard = { node: id(el), hit: id(topEl), external: !state.contains(el, topEl), parentSlot };
        }
        const result = {
          ...(guard ? { guard } : {}),
          ...(topPoint ? { topPoint } : {}),
          x: cxInner,
          y: cyInner,
          tag: el.tagName.toLowerCase(),
          text: el.innerText?.slice(0, 200),
        };
        if (guard && policy) (window as any).__vortexDialogPolicy = policy;
        return { result };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
    pagination ? [selector, force, pagination]
      : options.checkFrameOwner ? [selector, force, null, !!guardDocumentId, null, true]
      : guardDocumentId ? [selector, force, null, true, probePolicy]
      : [selector, force],
  );

  if (rectRes?.error) mapPageError(rectRes, selector);

  const { x: cx, y: cy, tag, text, guard, topPoint } = rectRes.result!;
  if (guardDocumentId && (!options.checkFrameOwner || topPoint) && !guard) throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Missing click target identity");
  // 提前算 1 次 iframe offset，给 dispatch + return 共用（避免两次 round-trip + race）
  // 传 debuggerMgr 启用 CDP 兜底：DOM 够不到 shadow 内嵌 iframe 时(如 oopif-in-csr
  // 跨源 iframe ⊂ closed shadow)经 CDP 穿 shadow 拿 offset，否则 realMouse 点空。
  let px = cx, py = cy;
  if (guard?.parentSlot !== undefined) {
    const point = await crossOriginPoint(tabId, guard.parentSlot, cx, cy);
    px = point.x;
    py = point.y;
  } else if (topPoint) {
    px = topPoint.x;
    py = topPoint.y;
  } else {
    const offset = await getIframeOffset(tabId, frameId, debuggerMgr);
    px += offset.x;
    py += offset.y;
  }

  // GAP-G(N0062): 派发前启动效果信号采集。begin/end 是 clickBBox 前后两次独立 pageQuery,
  // observer 实例存 window.__vortexClickEffect._pending[token] 跨两次调用存活,正好覆盖
  // CDP 派发期间 + windowMs 窗口的 mutation。caller(dom.ts)已预注入 click-effect 模块;
  // 万一未就绪(__vortexClickEffect undefined)则 token 为空,end 拿 observed:false 不崩。
  let effectToken: string | undefined;
  if (observeEffect) {
    effectToken = await nativePageQuery<string | undefined>(
      tabId,
      frameId,
      (sel: string, w: number) => {
        const ce = (window as unknown as {
          __vortexClickEffect?: { begin(s: string, w: number): string };
        }).__vortexClickEffect;
        return ce ? ce.begin(sel, w) : undefined;
      },
      [selector, windowMs ?? 300],
    );
  }

  // dialog arm:CDP 真鼠标点击可能同步触发 confirm/alert/prompt,arm 后 override 据此抑制 + 应答。
  if (!probePolicy) await armDialogPolicyCdp(tabId, frameId, dlgAnswer, promptText ?? null);
  let dialogs: Array<{ type: string; message: string }> = [];
  let inputAttempted = false;
  try {
    // CDP 真鼠标三连击（已 page-coords，clickBBox 内部不再算 offset）
    await clickBBox(debuggerMgr, tabId, px, py, pagination ? async () => {
      let valid = false;
      try {
        const result = await chrome.scripting.executeScript({
          target: buildExecuteTarget(tabId, frameId), world: "MAIN",
          func: (token: string, index: number, sel: string) => !!(window as any).__vortexPageSnapshots?.[token]?.validate?.(index, sel, true),
          args: [pagination.snapshotId, pagination.nodeIndex, selector],
        });
        valid = result[0]?.result === true;
      } catch (err) {
        console.warn("[vortex.cdp] pagination validation failed", err);
      }
      if (!valid || !getSnapshotEntry(pagination.snapshotId)) throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Page changed since the snapshot was captured");
    } : undefined, pagination ? async () => {
      let valid = false;
      try {
        const result = await chrome.scripting.executeScript({
          target: buildExecuteTarget(tabId, frameId), world: "MAIN",
          func: (token: string, index: number, sel: string, x: number, y: number) => {
            const node: Element | null = (window as any).__vortexPageSnapshots?.[token]?.validate?.(index, sel, true) ?? null;
            const resolve = (window as any).__vortexDomResolve;
            if (!node || !resolve?.deepElementFromPoint) return false;
            const chain: HTMLIFrameElement[] = [];
            let current: Window = window;
            while (current !== current.top) {
              const owner = current.frameElement;
              if (!owner || owner.tagName !== "IFRAME") return false;
              chain.unshift(owner as HTMLIFrameElement);
              current = current.parent;
            }
            for (const owner of chain) {
              const parent = owner.ownerDocument.defaultView;
              if (!parent) return false;
              // The offset and hit-test mapping do not account for iframe padding.
              const ownerStyle = parent.getComputedStyle(owner);
              if ([ownerStyle.paddingTop, ownerStyle.paddingRight, ownerStyle.paddingBottom, ownerStyle.paddingLeft].some((padding) => padding !== "0px")) return false;
              for (let el: Element | null = owner; el; el = el.parentElement || (el.getRootNode() as ShadowRoot).host || null) {
                const style = parent.getComputedStyle(el);
                if (style.transform !== "none" || (style.translate && style.translate !== "none") ||
                    (style.rotate && style.rotate !== "none") || (style.scale && style.scale !== "none") ||
                    (style.zoom && style.zoom !== "1" && style.zoom !== "normal")) return false;
              }
              let hit: Element | null = owner.ownerDocument.elementFromPoint(x, y);
              while (hit?.shadowRoot) {
                const inner = hit.shadowRoot.elementFromPoint(x, y);
                if (!inner || inner === hit) break;
                hit = inner;
              }
              if (hit !== owner) return false;
              const rect = owner.getBoundingClientRect();
              x -= rect.left + owner.clientLeft;
              y -= rect.top + owner.clientTop;
            }
            let hit: Node | null = resolve.deepElementFromPoint(x, y);
            while (hit && hit !== node) hit = hit.parentNode || (hit as ShadowRoot).host || null;
            return hit === node;
          },
          args: [pagination.snapshotId, pagination.nodeIndex, selector, px, py],
        });
        valid = result[0]?.result === true;
      } catch (err) {
        console.warn("[vortex.cdp] pagination hit validation failed", err);
      }
      if (!valid || !getSnapshotEntry(pagination.snapshotId)) throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Cannot verify the captured target and its frame chain at the mouse position; the page may have changed or the frame may be inaccessible");
    } : guardDocumentId && guard ? async () => {
      if (guard.parentSlot !== undefined) {
        const point = await crossOriginPoint(tabId, guard.parentSlot, cx, cy);
        if (point.x !== px || point.y !== py) throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Target iframe moved");
        await verifyMovedHit(tabId, guardDocumentId, selector, cx, cy, guard, frameId);
      } else {
        await verifyMovedHit(tabId, guardDocumentId, selector, px, py, guard, frameId);
      }
      if (deadlineAt !== undefined && performance.now() >= deadlineAt) {
        throw vtxError(VtxErrorCode.TIMEOUT, "Click dispatch deadline expired after mouse movement");
      }
    } : undefined, () => {
      // 首次派发前判期，按下后不中断释放。
      if (deadlineAt !== undefined && performance.now() >= deadlineAt) {
        throw vtxError(VtxErrorCode.TIMEOUT, "Click dispatch deadline expired");
      }
      inputAttempted = true;
    });

    let effect: ClickEffect | undefined;
    if (observeEffect && effectToken) {
      effect = await nativePageQuery<ClickEffect | undefined>(
        tabId,
        frameId,
        (token: string) => {
          const ce = (window as unknown as {
            __vortexClickEffect?: { end(t: string): Promise<ClickEffect> };
          }).__vortexClickEffect;
          return ce ? ce.end(token) : undefined;
        },
        [effectToken],
      );
    }

    // 读 dialog captured + grace disarm(在 finally 之前读,确保 dialogs 变量已赋值后再返回)
    dialogs = await readDialogCapturedAndDisarmCdp(tabId, frameId);

    // 返回的 x/y 是 page-coords（含 iframe offset），与原 dom.ts L189-190 一致
    return {
      success: true as const,
      element: { tag, text },
      x: px,
      y: py,
      mode: "realMouse" as const,
      ...(effect ? { effect } : {}),
      ...(dialogs.length ? { dialogs } : {}),
    };
  } catch (err) {
    // 即便 click 抛错也 disarm；保留主错误并报告清理失败。
    try { await readDialogCapturedAndDisarmCdp(tabId, frameId); } catch (cleanupError) { console.error("[vortex.cdp] dialog cleanup failed after click error", cleanupError); }
    if ((!pagination && !guardDocumentId) || !inputAttempted) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const code = message.includes("No tab") ? VtxErrorCode.TAB_NOT_FOUND
      : message.includes("Cannot access") ? VtxErrorCode.PERMISSION_DENIED : VtxErrorCode.JS_EXECUTION_ERROR;
    const original = err instanceof VtxError ? err : vtxError(code, message);
    throw new VtxError(original.code, original.message, {
      ...original.extra,
      context: { ...original.extra?.context, extras: { ...original.extra?.context?.extras, actionMayHaveExecuted: true } },
      hint: "Action may have been executed; check the page state before deciding whether another action is needed; do not retry directly.",
    });
  }
}
