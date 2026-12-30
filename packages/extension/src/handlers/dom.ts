import { readClickText } from "../lib/click-post-text.js";
import { DomActions, VtxError, VtxErrorCode, vtxError, withDiagnosis, splitDiagnosis } from "@vortex-browser/shared";
import type { ActionRouter } from "../lib/router.js";
import { isDebuggerBusyMessage, type DebuggerManager } from "../lib/debugger-manager.js";
import { getActiveTabId, buildExecuteTarget, ensureFrameAttached } from "../lib/tab-utils.js";
import { resolveTarget, resolveTargetOptional } from "../lib/resolve-target.js";
import { getSnapshotEntry } from "../lib/snapshot-store.js";
import { pageQuery as nativePageQuery, mapPageError } from "../adapter/native.js";
import { loadPageSideModule } from "../adapter/page-side-loader.js";
import { typeText } from "./keyboard.js";
import { clickBBox as cdpClickBBox, cdpClickElement } from "../adapter/cdp.js";
import { getIframeOffset } from "../lib/iframe-offset.js";
import {
  runCascaderDriverCDP,
  runDateRangeDriverCDP,
  runTimePickerDriverCDP,
} from "../adapter/cdp-drivers/index.js";
import { runRangePicker } from "../adapter/cdp-drivers/range-picker.js";
import {
  FILL_REJECT_PATTERNS,
  findDriver,
  COMMIT_DRIVERS,
  type CommitKind,
} from "../patterns/index.js";
import { waitActionable } from "../action/auto-wait.js";
import { waitActionableAutoForce } from "../action/wait-actionable-auto-force.js";
import type { RevealTrigger } from "../action/reveal.js";
import {
  collectNameCandidates,
  isHealableSelectorFailure,
  isStaleNotAttached,
  tryHealSelector,
} from "../action/heal.js";
import {
  buildAmbiguousMessage,
  buildNoMatchMessage,
  rankCandidates,
  type MatchedElementSummary,
} from "../action/candidate-suggest.js";

/** 分页输入错误保留原错误，并提示调用方检查页面状态。 */
function withPaginationInputHint(handler: (args: Record<string, unknown>, tabId: number | undefined, markInputAttempted: () => void) => Promise<unknown>) {
  return async (args: Record<string, unknown>, tabId?: number) => {
    const pagination = typeof args.snapshotId === "string" && getSnapshotEntry(args.snapshotId)?.pagination === true;
    let inputAttempted = false;
    try {
      return await handler(args, tabId, () => { inputAttempted = true; });
    } catch (err) {
      if (!pagination) throw err;
      // 裸异常保持 ActionRouter 的 legacy code/message/recoverable 映射。
      const message = err instanceof Error ? err.message : String(err);
      const code = message.includes("No tab") ? VtxErrorCode.TAB_NOT_FOUND
        : message.includes("Cannot access") ? VtxErrorCode.PERMISSION_DENIED : VtxErrorCode.JS_EXECUTION_ERROR;
      const original = err instanceof VtxError ? err : vtxError(code, message);
      throw new VtxError(original.code, original.message, {
        ...original.extra,
        ...(inputAttempted ? { context: { ...original.extra?.context, extras: { ...original.extra?.context?.extras, actionMayHaveExecuted: true } } } : {}),
        hint: "Execution state is uncertain. Call vortex_observe to check the page state before deciding the next action; do not retry directly.",
      });
    }
  };
}

/** 将页面侧候选 DTO 组装成最终错误正文，并移除不会渲染的候选副本。 */
function enrichAmbiguousError(
  res: { error?: string; errorCode?: string; extras?: Record<string, unknown> } | undefined,
  selector: string,
): { error?: string; errorCode?: string; extras?: Record<string, unknown> } | undefined {
  if (res?.errorCode !== VtxErrorCode.SELECTOR_AMBIGUOUS) return res;
  const candidates = res.extras?.candidates;
  if (!Array.isArray(candidates)) return res;
  const extras = { ...(res.extras ?? {}) };
  delete extras.candidates;
  return {
    ...res,
    error: buildAmbiguousMessage(
      selector,
      typeof extras.matchCount === "number" ? extras.matchCount : candidates.length,
      candidates as MatchedElementSummary[],
    ),
    extras,
  };
}

/**
 * CDP 不可用 → 合成降级的自陈。useRealMouse 的用途就是要 isTrusted=true,
 * 只在 result 里塞 degraded 字段等于用一个可能是假的 success 换掉真失败。
 * 分两句是因为 rawAttach 把所有 attach 失败都归成 CDP_NOT_ATTACHED:只有
 * isDebuggerBusyMessage 命中才敢说「被谁占着」,否则照搬 Chrome 原文不替它编因。
 */
const CDP_BUSY_SYNTHETIC_DIAGNOSIS =
  "Degraded to a synthetic click: chrome.debugger is held by another client (normally a second " +
  "extension that attached first), so this dispatch had isTrusted=false and a site that gates on " +
  "trusted events may have ignored it — read the returned effect signals to judge, then detach that " +
  "debugger client and retry if you need a real mouse click.";

function cdpUnavailableDiagnosis(message: string): string {
  return (
    "Degraded to a synthetic click: chrome.debugger could not attach to this tab " +
    `(${message}) — cause undetermined beyond that message, so this is not necessarily another ` +
    "client holding it. The dispatch had isTrusted=false and a site that gates on trusted events " +
    "may have ignored it — read the returned effect signals to judge, and resolve that attach " +
    "failure if you need a real mouse click."
  );
}

/**
 * 判断元素是否为"瞬态覆盖层"(react-virtuoso 动画层 / popper 浮层 / 滚动视口
 * 元素未到视口时标 aria-hidden 等)。这些元素:
 *   - 视觉上短暂存在 (opacity 动画、transform 动画)
 *   - 命中 elementFromPoint(cx, cy) 但不是真遮挡
 *   - 真点击会从 root delegation 派发到目标 ref (React 事件冒泡)
 *
 * BUG-012 N0060 京东选品评测 V1: 京东家电/服饰评价区使用 react-virtuoso
 * 虚拟列表, 容器与 viewport 间有"动画覆盖层" (opacity < 1 / transform
 * 滚动 / aria-hidden 容器), elementFromPoint 命中覆盖层 → vortex click
 * 误报 ELEMENT_OCCLUDED。抽成纯函数供 click probe 放行 transient overlay。
 *
 * 三条件任一命中 → transient:
 *   1. opacity < 0.99 (淡入/淡出动画中)
 *   2. transform 含 matrix (translate/scale 动画)
 *   3. aria-hidden="true" (react-virtuoso 评价项未到视口时标)
 *
 * 真实遮挡 (京东物流弹层遮罩) opacity=1, transform=定位 matrix,
 * aria-hidden="false" → 不被误判为 transient → 仍报 ELEMENT_OCCLUDED。
 */
// 注意:本函数在 CLICK handler 的 executeScript inline func 内有一份**内联副本**
// (executeScript 注入丢模块作用域,裸引用模块级 helper 会 ReferenceError——
// 2026-06-10 spike 实测非 trusted Chrome 合成 click 100% 抛错即此因)。
// 真源+内联副本,改一处须改另一处;tests/click-synthetic-inline-scope.test.ts
// 用 new Function 剥离作用域真执行守护。
export function isTransient(el: Element): boolean {
  const cs = getComputedStyle(el);
  if (parseFloat(cs.opacity) < 0.99) return true;
  if (cs.transform && cs.transform !== "none" && cs.transform.includes("matrix")) {
    return true;
  }
  if (el.getAttribute("aria-hidden") === "true") return true;
  return false;
}

// dialog 应答策略 arm/read 共享 helper(各一次 world:MAIN executeScript)。
// 动作交互前 arm(override 据此抑制 + 应答弹窗),交互后 read+grace-disarm。
async function armDialogPolicy(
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

async function readDialogCapturedAndDisarm(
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
 * 把门禁证据并入动作结果：healed（描述符自愈换选择器）/ revealed（目标原被 hover 隐藏、
 * 由本次 hover 祖先揭示）。两者都是给调用方的可核对事实。
 */
function withGateEvidence<T extends object>(
  r: T,
  gate: { healed?: boolean; revealed?: RevealTrigger },
): T {
  if (!gate.healed && !gate.revealed) return r;
  return {
    ...r,
    ...(gate.healed ? { healed: true as const } : {}),
    ...(gate.revealed ? { revealed: gate.revealed } : {}),
  } as T;
}

/**
 * 包裹 actionability gate：选择器因 NOT_ATTACHED 自旋失败且有 descriptor 时，
 * 按 descriptor 重匹配换选择器再跑一次 gate。返回最终（可能已自愈的）选择器。
 */
export async function healAwareGate(
  tabId: number,
  frameId: number | undefined,
  selector: string,
  options: { timeout: number | undefined; needsEditable?: boolean },
  force: boolean | undefined,
  descriptor: { role?: string; name: string } | undefined,
  debuggerMgr?: DebuggerManager,
): Promise<{ selector: string; healed: boolean; revealed?: RevealTrigger }> {
  try {
    const ok = await waitActionableAutoForce(tabId, frameId, selector, { ...options, debuggerMgr }, force);
    return { selector, healed: false, revealed: ok?.revealed };
  } catch (err) {
    if (descriptor && isHealableSelectorFailure(err)) {
      const healed = await tryHealSelector(tabId, frameId, descriptor); // 抛 AMBIGUOUS_DESCRIPTOR/STALE_REF
      const ok = await waitActionableAutoForce(tabId, frameId, healed, { ...options, debuggerMgr }, force);
      return { selector: healed, healed: true, revealed: ok?.revealed };
    }
    // 调用方传的是裸 target(无 descriptor 可自愈)且零命中:日志实测这类 target
    // 27/29 是自然语言,被当 CSS 空转到 TIMEOUT,而 TIMEOUT 的 hint 建议"调大
    // timeout"——同 target 重试成功 0 次,是死路。改为附上相近的可及名,让一次
    // 往返就能恢复。
    if (!descriptor && isStaleNotAttached(err)) {
      throw await buildNoMatchError(tabId, frameId, selector, err);
    }
    throw err;
  }
}

/** 零命中错误 → 带候选的 NOT_ATTACHED。采集失败时退回无候选文案,绝不吞掉原错误。 */
async function buildNoMatchError(
  tabId: number,
  frameId: number | undefined,
  selector: string,
  original: unknown,
): Promise<unknown> {
  try {
    const ranked = rankCandidates(await collectNameCandidates(tabId, frameId), selector, 5);
    return vtxError(VtxErrorCode.NOT_ATTACHED, buildNoMatchMessage(selector, ranked), {
      tabId,
      extras: { target: selector, candidates: ranked.map((c) => ({ name: c.name, tag: c.tag })) },
    });
  } catch {
    return original;
  }
}

async function validateInputPagination(tabId: number, frameId: number | undefined, selector: string, pagination?: { snapshotId: string; nodeIndex: number }, focused = false): Promise<void> {
  if (!pagination) return;
  let valid = false;
  try {
    const results = await chrome.scripting.executeScript({
      target: buildExecuteTarget(tabId, frameId), world: "MAIN",
      func: (token: string, index: number, sel: string, focus: boolean) => {
        const el = (window as any).__vortexPageSnapshots?.[token]?.validate?.(index, sel) as Element | null;
        return !!el && (!focus || (el.getRootNode() as Document | ShadowRoot).activeElement === el);
      },
      args: [pagination.snapshotId, pagination.nodeIndex, selector, focused],
    });
    valid = results[0]?.result === true;
  } catch (err) {
    console.warn("[vortex.dom] pagination validation failed", err);
  }
  if (!valid || !getSnapshotEntry(pagination.snapshotId)) throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Page changed since the snapshot was captured");
}

async function inputGate(tabId: number, frameId: number | undefined, selector: string, args: Record<string, unknown>, target: ReturnType<typeof resolveTarget>, debuggerMgr: DebuggerManager, needsEditable = true) {
  if (!target.pagination) return healAwareGate(tabId, frameId, selector, { timeout: args.timeout as number | undefined, needsEditable }, args.force as boolean | undefined, target.descriptor, debuggerMgr);
  const validate = () => validateInputPagination(tabId, frameId, selector, target.pagination);
  await validate();
  try {
    const ok = await waitActionableAutoForce(tabId, frameId, selector, { timeout: args.timeout as number | undefined, needsEditable, pagination: target.pagination }, args.force as boolean | undefined);
    await validate();
    return { selector, healed: false, revealed: ok?.revealed };
  } catch (err) {
    await validate();
    throw err;
  }
}

/**
 * SCROLL 的 position 词表。词表外的值过去被静默忽略——scrollTo({}) 什么都不滚，
 * 却仍回 success:true / moved:false（假成功，2026-11-21 Semi dogfood A-2：
 * position=middle 与绝对像素在虚拟滚动容器上被静默丢弃，agent 无法滚到中段）。
 * 词表外一律 INVALID_PARAMS 诚实失败；绝对偏移走 x/y 坐标参数。
 */
const SCROLL_POSITIONS = new Set(["top", "bottom", "left", "right"]);

/**
 * 是否终端/编辑器的隐藏输入代理（xterm.js / Monaco / CodeMirror 的 helper textarea）。
 * 放行范围保守：必须是 input/textarea、落在已知宿主容器内、非 disabled/readonly。
 * 宿主容器本身不是通行证——同样形状的蜜罐（离屏 textarea 但不在宿主内）仍走原判定。
 */
export function isTerminalInputProxy(el: Element): boolean {
  const tag = el.tagName;
  if (tag !== "TEXTAREA" && tag !== "INPUT") return false;
  const field = el as HTMLTextAreaElement;
  if (field.disabled || field.readOnly) return false;
  for (let p: Element | null = el.parentElement; p; p = p.parentElement) {
    if (!p.classList) continue;
    if (
      p.classList.contains("xterm") ||
      p.classList.contains("monaco-editor") ||
      p.classList.contains("cm-editor")
    ) {
      return true;
    }
  }
  return false;
}

export const DOM_CLICK_PAGE_FUNC = async (sel: string, cdpAvailable: boolean, observeEffect: boolean, windowMs: number | undefined, dialogAnswer: string, dialogPromptText: string | null, force: boolean, pagination?: { snapshotId: string; nodeIndex: number } | null) => {
          let inputStarted = false;
          try {
            const captured: Element | null = pagination ? (window as any).__vortexPageSnapshots?.[pagination.snapshotId]?.validate?.(pagination.nodeIndex, sel, true) ?? null : null;
            const stale = () => pagination && (window as any).__vortexPageSnapshots?.[pagination.snapshotId]?.validate?.(pagination.nodeIndex, sel, true) !== captured;
            let dialogArmed = false;
            const staleError = () => {
              const dialog = (window as any).__vortexDialogPolicy;
              if (dialogArmed && dialog) { dialog.armed = false; dialog.until = Date.now() + 1000; }
              return { errorCode: "STALE_SNAPSHOT", error: "Page changed since the snapshot was captured" + (inputStarted ? ". Action may have been executed; check the page state; do not retry directly." : ""), ...(inputStarted ? { extras: { actionMayHaveExecuted: true } } : {}) };
            };
            if (pagination && !captured) return staleError();
            // 探测阶段：逐项检查失败原因，细化错误码
            const els: Element[] = captured ? [captured] : (window as any).__vortexDomResolve.queryAllDeep(sel) as Element[];
            if (els.length === 0) {
              return { errorCode: "ELEMENT_NOT_FOUND", error: `Element not found: ${sel}` };
            }
            if (els.length > 1) {
              const attrNames = new Set<string>();
              if (sel.includes("#")) attrNames.add("id");
              if (sel.includes(".")) attrNames.add("class");
              for (const match of sel.matchAll(/\[\s*([\w:-]+)/g)) attrNames.add(match[1]);
              const cleanCandidate = (value: unknown) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
              const descendantText = (node: Node): string => {
                if (node.nodeType === 3) return node.nodeValue ?? "";
                if (node.nodeType !== 1) return "";
                const tagName = (node as Element).tagName.toLowerCase();
                if (tagName === "style" || tagName === "script") return "";
                return Array.from(node.childNodes).map(descendantText).join(" ");
              };
              const candidates = els.slice(0, 10).map((el, index) => {
                const attributes: Record<string, string> = {};
                for (const name of attrNames) { const value = el.getAttribute(name); if (value) attributes[name] = cleanCandidate(value); }
                const rect = el.getBoundingClientRect();
                const style = getComputedStyle(el);
                const directText = Array.from(el.childNodes)
                  .filter((node) => node.nodeType === 3)
                  .map((node) => node.nodeValue ?? "")
                  .join(" ");
                const text = cleanCandidate(directText || descendantText(el));
                const accessibleName = cleanCandidate(el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("alt") || "");
                return { index: index + 1, tag: cleanCandidate(el.tagName).toLowerCase(), accessibleName, text, attributes, visible: style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0 };
              });
              return {
                errorCode: "SELECTOR_AMBIGUOUS",
                error: `Selector "${sel}" matched ${els.length} elements`,
                extras: { matchCount: els.length, candidates },
              };
            }            const el = els[0] as HTMLElement;
            // 探测 disabled 走门同款 isEnabled(含 aria-disabled),与 actionability 门一致,
            // 旧版只判 .disabled 漏 aria-disabled div[role=textbox] 等(#26/#29)。
            if (!(window as any).__vortexDomResolve.isEnabled(el)) {
              return { errorCode: "ELEMENT_DISABLED", error: `Element ${sel} is disabled` };
            }
            const rect0 = el.getBoundingClientRect();
            if (rect0.width === 0 || rect0.height === 0) {
              return {
                errorCode: "ELEMENT_DETACHED",
                error: `Element ${sel} has zero dimensions (detached or hidden)`,
              };
            }
            // offscreen 检查（滚入视口之前）
            const inView =
              rect0.top < window.innerHeight &&
              rect0.bottom > 0 &&
              rect0.left < window.innerWidth &&
              rect0.right > 0;
            if (!inView) {
              return {
                errorCode: "ELEMENT_OFFSCREEN",
                error: `Element ${sel} is outside the viewport`,
              };
            }
            // 元素已完全在视口内 → 跳过 scrollIntoView(同 cdp.ts useRealMouse / mouse.ts
            // drag 守卫):无谓 block:center 在动态画布上触发容器滚动+弹回,使 occlusion
            // 检查坐标失效误判(2026-06-14 dogfood B2)。未完全可见才滚(必要)。
            const __vw = window.innerWidth, __vh = window.innerHeight;
            const __fullyInView =
              rect0.top >= 0 && rect0.left >= 0 &&
              rect0.bottom <= __vh && rect0.right <= __vw;
            if (!__fullyInView) {
              el.scrollIntoView({ block: "center", inline: "center" });
              if (stale()) return staleError();
            }
            const rect = el.getBoundingClientRect();
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            // 使用穿 shadow 的 deepElementFromPoint，避免对 shadow-internal 元素返回 shadow host
            // 导致 host.contains(el) 不穿 shadow 而误判 ELEMENT_OCCLUDED。
            const topEl = (window as any).__vortexDomResolve.deepElementFromPoint(cx, cy);
            // BUG-012 N0060 京东评测: react-virtuoso 虚拟列表容器与 viewport 间
            // 有"动画覆盖层" (opacity/transform 动画 + aria-hidden 容器),
            // elementFromPoint 命中覆盖层而非目标 ref, 但点击经 React root
            // delegation 仍能到达目标。命中 transient overlay → 放行。真遮挡
            // (京东物流弹层遮罩) opacity=1 / transform=定位 matrix /
            // aria-hidden="false" → 不被误判, 仍报 ELEMENT_OCCLUDED。
            // isTransient 内联副本(与模块级 export 同步,改一处须改另一处——
            // executeScript 注入丢模块作用域,不能裸引用模块 helper)。
            const isTransientInline = (x: Element | null): boolean => {
              if (!x) return false;
              const cs = getComputedStyle(x);
              if (parseFloat(cs.opacity) < 0.99) return true;
              if (cs.transform && cs.transform !== "none" && cs.transform.includes("matrix")) {
                return true;
              }
              if (x.getAttribute("aria-hidden") === "true") return true;
              return false;
            };
            const isTransientOverlay = isTransientInline(topEl);
            const __resolve = (window as any).__vortexDomResolve;
            if (!force) {
              // fail closed,同 cdp.ts:判定不可用时报可重试的 NOT_ATTACHED。
              if (!__resolve?.classifyHit) {
                return {
                  errorCode: "NOT_ATTACHED",
                  error: `Hit-ownership check unavailable for ${sel} (page-side module missing — page likely navigated); retry re-injects it`,
                };
              }
              const __own = __resolve.classifyHit(el, topEl) as { ok: boolean; blocker?: string; kind?: string };
              // 豁免只对 overlay:祖先在做动画不会让它变得可点
              const exempt = __own.kind === "overlay" && isTransientOverlay;
              if (!__own.ok && !exempt) {
                return {
                  errorCode: "ELEMENT_OCCLUDED",
                  error: `Element ${sel} is covered by <${__own.blocker}>`,
                  extras: { blocker: __own.blocker, hitKind: __own.kind },
                };
              }
            }
            // 方案 A:表单提交意图元素(button[type=submit] / input[type=submit] /
            // <form> 内无显式 type 的 <button>——HTML 默认 type=submit)。合成 click 的
            // isTrusted=false,React 拦截 submit 的站点(淘宝搜索)会丢弃且常清空输入框;
            // 扩展里唯一能发 trusted 的是 CDP。故跳过合成、交给 cdpClickElement 真鼠标。
            // cdpAvailable=false(CDP 探测失败回退)时不 defer,照常合成。
            const __tagLc = el.tagName.toLowerCase();
            const __typeAttr = (el.getAttribute("type") || "").toLowerCase();
            const __isSubmitIntent =
              (__tagLc === "button" || __tagLc === "input") &&
              (__typeAttr === "submit" ||
                (__tagLc === "button" &&
                  __typeAttr !== "button" &&
                  __typeAttr !== "reset" &&
                  !!el.closest("form")));
            if (__isSubmitIntent && cdpAvailable) {
              return {
                result: {
                  deferToCdp: true,
                  element: {
                    tag: __tagLc,
                    id: el.id || undefined,
                    text: (el as HTMLElement).innerText?.slice(0, 200),
                  },
                },
              };
            }
            // BUG-010 N0060 京东评测 B 方案: 元素被 observe emit 阶段标
            // el.dataset.vortexReactClickable='1' (React/Vue onClick 桩 / cursor:pointer),
            // 合成 click isTrusted=false 拦截, 必须 CDP real mouse 兜底。
            // 顺序: 在 submit-intent 之后追加 (submit 优先, react-clickable 兜底)。
            // cdpAvailable=false 时不 defer, 让合成 click 至少尝试(无 CDP 时连尝试都不给
            // 等于把可用 click 路径堵死, 反而降级)。
            const __isReactClickable = el.dataset?.vortexReactClickable === "1";
            if (__isReactClickable && cdpAvailable) {
              return {
                result: {
                  deferToCdp: true,
                  element: {
                    tag: __tagLc,
                    id: el.id || undefined,
                    text: (el as HTMLElement).innerText?.slice(0, 200),
                  },
                },
              };
            }
            // 坐标敏感控件(role=slider / input[type=range]):值由指针 clientX/Y 命中位置
            // 计算,合成 el.click() 的 clientX=clientY=0 → 控件按位置 0 取最小值,值不变却
            // 返回 success → silent success(Shoelace sl-rating / 原生 range / canvas slider)。
            // 这类控件不带 vortexReactClickable(非 React onClick 桩,纯坐标驱动),故 react-clickable
            // 门漏掉。CDP real mouse 点中元素中心 → 落到真实坐标驱动控件改值(中心≈中间档)。
            // cdpAvailable=false 时不 defer,退回 el.click() 至少触发监听器(无 CDP 不堵路,
            // 与 submit-intent/react-clickable 同策)。(2026-06-23 shoelace rating dogfood:
            // 默认 click slider value 恒 0;useRealMouse 中心点击 value=3 实证)
            // __hasClickMethod 守卫:仅当 el.click() 真会被调(下方 508 行分支)才需 defer——
            // 无 .click() 方法的 SVG role=slider(<g> 等,APG multi-thumb)走 dispatchEvent
            // 分支,属 2026-06-22 APG dogfood 既有处理,不在本修复范围内,放行保留其行为。
            const __hasClickMethod = typeof (el as { click?: unknown }).click === "function";
            const __roleAttr = (el.getAttribute("role") || "").toLowerCase();
            const __isCoordSensitive =
              __hasClickMethod &&
              (__roleAttr === "slider" ||
                (__tagLc === "input" && __typeAttr === "range"));
            if (__isCoordSensitive && cdpAvailable) {
              return {
                result: {
                  deferToCdp: true,
                  element: {
                    tag: __tagLc,
                    id: el.id || undefined,
                    text: (el as HTMLElement).innerText?.slice(0, 200),
                  },
                },
              };
            }
            // GAP-G(N0062): 派发前启动效果信号采集(opt-in)。begin 在 focus/dispatch 之前,
            // 捕获点击前 url/activeElement/aria 快照,使后续 focus/dispatch 引起的变化都计入。
            // 经 window.__vortexClickEffect(loadPageSideModule 预注入),禁止 inline 复制逻辑。
            let __effectToken: string | undefined;
            const __ce = (window as unknown as {
              __vortexClickEffect?: { begin(s: string, w: number): string; end(t: string): Promise<unknown> };
            }).__vortexClickEffect;
            if (observeEffect && __ce) {
              __effectToken = __ce.begin(sel, windowMs ?? 300);
            }
            // 通过所有检查，执行 click；对可 focus 元素（input/textarea/button/select）
            // 先 focus 再 click，保证后续 vortex_press 键盘事件能落在 active element 上
            // （JS .click() 不像真实鼠标那样顺带 focus，修掉这个行为差异）
            if (typeof (el as HTMLElement).focus === "function") {
              inputStarted = true;
              try {
                (el as HTMLElement).focus();
              } catch {
                // swallow: focus 不是所有元素都支持
              }
            }
            if (stale()) return staleError();
            // Dispatch full pointer/mouse event sequence so frameworks that
            // hook mousedown/mouseup (AngularJS Material $mdGesture/tapClick,
            // Hammer.js, Ant Design v3 Select, pre-3.0 Element UI Select)
            // observe what looks like a real tap. Without this, those
            // frameworks see only a lone click() and silently ignore it,
            // which is why md-select dropdowns refused to open during the
            // 2026-05-21 RocketMQ dogfood (BUG 8, P0).
            //
            // Order matches the W3C "click activation" spec: pointerdown →
            // mousedown → pointerup → mouseup → click. We then still call
            // el.click() so element-level click handlers (form submit /
            // anchor navigation) fire reliably even when intermediate
            // listeners stopPropagation.
            // dialog 应答 arm:点击可能同步触发 confirm/alert/prompt,override 据此抑制 + 应答。
            // armed 无时限覆盖整个派发;读 captured 后置 until grace 覆盖 setTimeout 异步弹框。
            (window as any).__vortexDialogPolicy = {
              armed: true, until: 0,
              answer: dialogAnswer === "accept" ? "accept" : "dismiss",
              promptText: dialogPromptText, captured: [],
            };
            dialogArmed = true;
            const ptrInit: PointerEventInit = {
              bubbles: true, cancelable: true, composed: true, view: window,
              button: 0, buttons: 1, clientX: cx, clientY: cy,
              pointerType: "mouse", pointerId: 1, isPrimary: true,
            };
            const mouseDown: MouseEventInit = {
              bubbles: true, cancelable: true, composed: true, view: window,
              button: 0, buttons: 1, clientX: cx, clientY: cy,
            };
            const mouseUp: MouseEventInit = {
              bubbles: true, cancelable: true, composed: true, view: window,
              button: 0, buttons: 0, clientX: cx, clientY: cy,
            };
            inputStarted = true;
            try { el.dispatchEvent(new PointerEvent("pointerdown", ptrInit)); } catch { /* PointerEvent unsupported */ }
            if (stale()) return staleError();
            el.dispatchEvent(new MouseEvent("mousedown", mouseDown));
            if (stale()) return staleError();
            try { el.dispatchEvent(new PointerEvent("pointerup", { ...ptrInit, buttons: 0 })); } catch { /* */ }
            if (stale()) return staleError();
            el.dispatchEvent(new MouseEvent("mouseup", mouseUp));
            if (stale()) return staleError();
            // 原生 .click() 仅 HTMLElement 有,SVGElement(<g role=slider>/<rect> 等)、MathML
            // 等无此方法 → 裸调抛 "X.click is not a function"(2026-06-22 APG multi-thumb
            // slider dogfood)。有则调(触发表单提交/锚点跳转等默认动作),无则派发合成 click
            // 事件触发监听器(非 HTML 元素无默认 click 动作,事件已够)。
            if (typeof (el as { click?: unknown }).click === "function") {
              el.click();
            } else {
              el.dispatchEvent(new MouseEvent("click", mouseUp));
            }
            // GAP-G(N0062): 派发后采集效果信号(await windowMs 窗口)。success 恒 true,effect
            // 仅作旁证;__effectToken 为空(未 opt-in / 模块未就绪)时不带 effect,保持零开销。
            const __effect = __effectToken && __ce ? await __ce.end(__effectToken) : undefined;
            // 读 dialog captured 并以 grace 时间戳 disarm(覆盖派发后短窗内的异步弹框)。
            const __dlg = (window as any).__vortexDialogPolicy;
            const __dialogs = (__dlg?.captured ?? []) as Array<{ type: string; message: string }>;
            if (__dlg) { __dlg.armed = false; __dlg.until = Date.now() + 1000; }
            return {
              result: {
                success: true,
                element: {
                  tag: el.tagName.toLowerCase(),
                  id: el.id || undefined,
                  text: el.innerText?.slice(0, 200),
                },
                ...(__effect ? { effect: __effect } : {}),
                ...(__dialogs.length ? { dialogs: __dialogs } : {}),
              },
            };
          } catch (err) {
            const dialog = (window as any).__vortexDialogPolicy;
            if (dialog?.armed) { dialog.armed = false; dialog.until = Date.now() + 1000; }
            return { error: err instanceof Error ? err.message : String(err), ...(pagination && inputStarted ? { extras: { actionMayHaveExecuted: true } } : {}) };
          }
        };

export const DOM_TYPE_PAGE_FUNC = (sel: string, selectAll: boolean, pagination?: { snapshotId: string; nodeIndex: number } | null, delayMs = 0) => {
          const captured: Element | null = pagination ? (window as any).__vortexPageSnapshots?.[pagination.snapshotId]?.validate?.(pagination.nodeIndex, sel, true) ?? null : null;
          const stale = () => !!pagination && (!captured || (window as any).__vortexPageSnapshots?.[pagination.snapshotId]?.validate?.(pagination.nodeIndex, sel, true, true) !== captured);
          if (stale()) return { errorCode: "STALE_SNAPSHOT", error: "Page changed since the snapshot was captured" };
          const els = captured ? [captured] : (window as any).__vortexDomResolve.queryAllDeep(sel) as Element[];
          if (els.length === 0) {
            return { errorCode: "ELEMENT_NOT_FOUND", error: `Element not found: ${sel}` };
          }
          if (els.length > 1) {
            const attrNames = new Set<string>();
            if (sel.includes("#")) attrNames.add("id");
            if (sel.includes(".")) attrNames.add("class");
            for (const match of sel.matchAll(/\[\s*([\w:-]+)/g)) attrNames.add(match[1]);
            const cleanCandidate = (value: unknown) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
            const descendantText = (node: Node): string => {
              if (node.nodeType === 3) return node.nodeValue ?? "";
              if (node.nodeType !== 1) return "";
              const tagName = (node as Element).tagName.toLowerCase();
              if (tagName === "style" || tagName === "script") return "";
              return Array.from(node.childNodes).map(descendantText).join(" ");
            };
            const candidates = els.slice(0, 10).map((el, index) => {
              const attributes: Record<string, string> = {};
              for (const name of attrNames) { const value = el.getAttribute(name); if (value) attributes[name] = cleanCandidate(value); }
              const rect = el.getBoundingClientRect();
              const style = getComputedStyle(el);
              const directText = Array.from(el.childNodes)
                .filter((node) => node.nodeType === 3)
                .map((node) => node.nodeValue ?? "")
                .join(" ");
              const text = cleanCandidate(directText || descendantText(el));
              const accessibleName = cleanCandidate(el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("alt") || "");
              return { index: index + 1, tag: cleanCandidate(el.tagName).toLowerCase(), accessibleName, text, attributes, visible: style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0 };
            });
            return {
              errorCode: "SELECTOR_AMBIGUOUS",
              error: `Selector "${sel}" matched ${els.length} elements`,
              extras: { matchCount: els.length, candidates },
            };
          }
          const el = els[0] as HTMLElement;
          if (pagination && delayMs > 0 && el.isContentEditable) {
            return { errorCode: "INVALID_PARAMS", error: "Delayed typing into a contenteditable pagination target is unsafe; use delay=0" };
          }
          // 探测 disabled 走门同款 isEnabled(含 aria-disabled),与 CLICK/FILL 一致(#26)。
          if (!(window as any).__vortexDomResolve.isEnabled(el)) {
            return { errorCode: "ELEMENT_DISABLED", error: `Element ${sel} is disabled` };
          }
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) {
            return {
              errorCode: "ELEMENT_DETACHED",
              error: `Element ${sel} has zero dimensions (detached or hidden)`,
            };
          }
          // 终端/编辑器的隐藏输入代理（xterm.js / Monaco 的 1x1 离屏 textarea）：
          // 离屏是设计如此，不是"页面上误点的不可见目标"——报 ELEMENT_OFFSCREEN 会让
          // agent 无法向终端键入。放行条件收得很窄（与模块级 isTerminalInputProxy 同款，
          // 内联副本：executeScript 注入丢模块作用域，不能裸引用模块 helper）。
          const __isTerminalProxy = ((): boolean => {
            const __tag = el.tagName;
            if (__tag !== "TEXTAREA" && __tag !== "INPUT") return false;
            const __field = el as HTMLTextAreaElement;
            if (__field.disabled || __field.readOnly) return false;
            for (let __p: Element | null = el.parentElement; __p; __p = __p.parentElement) {
              if (!__p.classList) continue;
              if (
                __p.classList.contains("xterm") ||
                __p.classList.contains("monaco-editor") ||
                __p.classList.contains("cm-editor")
              ) return true;
            }
            return false;
          })();
          if (__isTerminalProxy) {
            // 聚焦代理（preventScroll：别把页面滚到离屏坐标）；焦点没落到代理上说明
            // 页面把焦点抢走了——此时拒绝，不送按键。
            el.focus({ preventScroll: true } as FocusOptions);
            if (document.activeElement !== el) {
              return {
                errorCode: "INVALID_PARAMS",
                error: `Element ${sel} is a terminal input proxy but focus did not land on it (page took focus); type rejected before dispatch`,
              };
            }
            return { ok: true, extras: { terminalProxy: true } };
          }
          const inView =
            rect.top < window.innerHeight &&
            rect.bottom > 0 &&
            rect.left < window.innerWidth &&
            rect.right > 0;
          if (!inView) {
            return {
              errorCode: "ELEMENT_OFFSCREEN",
              error: `Element ${sel} is outside the viewport`,
            };
          }
          if (stale()) return { errorCode: "STALE_SNAPSHOT", error: "Page changed since the snapshot was captured" };
          // Pre-focus so the upcoming CDP insertText / dispatch
          // event chain has a focused element to land on. focus()
          // is idempotent if the element is already active.
          el.focus();
          if (stale()) return { errorCode: "STALE_SNAPSHOT", error: "Page changed since the snapshot was captured", extras: { actionMayHaveExecuted: true } };
          // contentEditable clear-before:CDP Input.insertText 在选区/光标处插入,
          // 空选区时残留旧内容拼接(live 实测 type 一段文本得到 "NEWexisting")。
          // type 语义是「把这段文本写入字段」,故先全选已有内容,让 insertText 替换
          // 选区(产生合规 beforeinput,ProseMirror/Slate/Lexical 接受)——等价人手
          // Ctrl+A 后输入。仅对 contentEditable 且有文本要写时全选,type("") 保持
          // no-op,对齐 input/textarea 分支契约(2026-06-04 多 agent 审计 #4)。
          if (selectAll && el.isContentEditable) {
            const editSel = window.getSelection();
            if (editSel) {
              const range = document.createRange();
              range.selectNodeContents(el);
              editSel.removeAllRanges();
              editSel.addRange(range);
            }
          }
          return {
            ok: true,
            isContentEditable: el.isContentEditable === true,
            // 回读校验基线:contentEditable 写入前的文本(select-all 不改 textContent,
            // 此处捕获安全)。host 端 insertText 后比对,识别编辑器拒收(族 A 护栏)。
            ceText: el.isContentEditable ? (el.textContent ?? "") : undefined,
          };
        };

export const DOM_FILL_PAGE_FUNC = (sel: string, val: string, pagination?: { snapshotId: string; nodeIndex: number } | null) => {
          let inputStarted = false;
          try {
            const captured: Element | null = pagination ? (window as any).__vortexPageSnapshots?.[pagination.snapshotId]?.validate?.(pagination.nodeIndex, sel, true) ?? null : null;
            const stale = () => !!pagination && (!captured || (window as any).__vortexPageSnapshots?.[pagination.snapshotId]?.validate?.(pagination.nodeIndex, sel, true, true) !== captured);
            if (stale()) return { errorCode: "STALE_SNAPSHOT", error: "Page changed since the snapshot was captured" };
            // === element probes (in sync with CLICK) ===
            const els = captured ? [captured] : (window as any).__vortexDomResolve.queryAllDeep(sel) as Element[];
            if (els.length === 0) {
              return { errorCode: "ELEMENT_NOT_FOUND", error: `Element not found: ${sel}` };
            }
            if (els.length > 1) {
              const attrNames = new Set<string>();
              if (sel.includes("#")) attrNames.add("id");
              if (sel.includes(".")) attrNames.add("class");
              for (const match of sel.matchAll(/\[\s*([\w:-]+)/g)) attrNames.add(match[1]);
              const cleanCandidate = (value: unknown) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
              const descendantText = (node: Node): string => {
                if (node.nodeType === 3) return node.nodeValue ?? "";
                if (node.nodeType !== 1) return "";
                const tagName = (node as Element).tagName.toLowerCase();
                if (tagName === "style" || tagName === "script") return "";
                return Array.from(node.childNodes).map(descendantText).join(" ");
              };
              const candidates = els.slice(0, 10).map((el, index) => {
                const attributes: Record<string, string> = {};
                for (const name of attrNames) { const value = el.getAttribute(name); if (value) attributes[name] = cleanCandidate(value); }
                const rect = el.getBoundingClientRect();
                const style = getComputedStyle(el);
                const directText = Array.from(el.childNodes)
                  .filter((node) => node.nodeType === 3)
                  .map((node) => node.nodeValue ?? "")
                  .join(" ");
                const text = cleanCandidate(directText || descendantText(el));
                const accessibleName = cleanCandidate(el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("alt") || "");
                return { index: index + 1, tag: cleanCandidate(el.tagName).toLowerCase(), accessibleName, text, attributes, visible: style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0 };
              });
              return {
                errorCode: "SELECTOR_AMBIGUOUS",
                error: `Selector "${sel}" matched ${els.length} elements`,
                extras: { matchCount: els.length, candidates },
              };
            }
            const el = els[0] as HTMLInputElement;
            // 终端/编辑器的隐藏输入代理:fill 写进去的不是终端内容(终端靠按键流),
            // 只会污染代理并让 agent 以为命令已执行——拒绝并指向 type/press。
            // 内联副本(与模块级 isTerminalInputProxy 同款):executeScript 注入丢模块作用域。
            if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
              let __isProxy = false;
              if (!el.disabled && !el.readOnly) {
                for (let __p: Element | null = el.parentElement; __p; __p = __p.parentElement) {
                  if (!__p.classList) continue;
                  if (
                    __p.classList.contains("xterm") ||
                    __p.classList.contains("monaco-editor") ||
                    __p.classList.contains("cm-editor")
                  ) { __isProxy = true; break; }
                }
              }
              if (__isProxy) {
                return {
                  errorCode: "INVALID_PARAMS",
                  error: `Element ${sel} is a terminal input proxy (hidden helper of a terminal/editor); use type or press to send keys, not fill`,
                };
              }
            }
            // 探测 disabled 走门同款 isEnabled(含 aria-disabled),与 CLICK/TYPE 一致(#26)。
            if (!(window as any).__vortexDomResolve.isEnabled(el)) {
              return { errorCode: "ELEMENT_DISABLED", error: `Element ${sel} is disabled` };
            }
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) {
              return {
                errorCode: "ELEMENT_DETACHED",
                error: `Element ${sel} has zero dimensions (detached or hidden)`,
              };
            }
            const inView =
              rect.top < window.innerHeight &&
              rect.bottom > 0 &&
              rect.left < window.innerWidth &&
              rect.right > 0;
            if (!inView) {
              return {
                errorCode: "ELEMENT_OFFSCREEN",
                error: `Element ${sel} is outside the viewport`,
              };
            }
            // 元素类型分流:isEditable 门放行的类型(input/textarea/select/
            // contenteditable)比 fill 写值逻辑能正确处理的多。对非 text-like 的元素,
            // 回退 `el.value = val` 要么被原生静默忽略、要么写错属性,伪装成
            // success:true 实则页面无变化(silent false-success)。逐类响亮报错指引正确 action。
            // (2026-06-03 act 原语白盒审计族 B)
            //
            // contenteditable → type(走 CDP Input.insertText 正确驱动)。
            if (el.isContentEditable) {
              return {
                errorCode: "INVALID_TARGET",
                error: `Element ${sel} is contentEditable; use action "type" instead of "fill"`,
              };
            }
            // 原生 <select> → select(fill 设 el.value 仅按 option value 匹配,传可见
            // 文本会被静默忽略并清空选中;SELECT handler 有 value→文本→label 回退)。
            if (el instanceof HTMLSelectElement) {
              return {
                errorCode: "INVALID_TARGET",
                error: `Element ${sel} is a <select>; use action "select" instead of "fill"`,
              };
            }
            // checkbox/radio → click(fill 的原生 value setter 写的是 value 属性即
            // 提交值,不是 checked 状态;勾选/取消勾选要靠 click 切换)。
            if (
              el instanceof HTMLInputElement &&
              (el.type === "checkbox" || el.type === "radio")
            ) {
              return {
                errorCode: "INVALID_TARGET",
                error: `Element ${sel} is a ${el.type}; use action "click" to toggle it instead of "fill"`,
              };
            }
            if (stale()) return { errorCode: "STALE_SNAPSHOT", error: "Page changed since the snapshot was captured" };
            // === fill operation ===
            // 走原生 value setter 是为绕过 React 受控组件覆盖的 setter,但必须按元素
            // 实际类型取:textarea 用 HTMLTextAreaElement、input 用 HTMLInputElement。
            // 用错类型(如对 <textarea> 调用 HTMLInputElement 的 setter)会触发浏览器
            // 对原生访问器的品牌检查抛 "Illegal invocation"——Bing/Google 搜索框、评论框
            // 等都是 textarea,误用 input setter 会让 fill 对整类失效。
            const valueProto =
              el instanceof HTMLTextAreaElement
                ? window.HTMLTextAreaElement.prototype
                : el instanceof HTMLInputElement
                  ? window.HTMLInputElement.prototype
                  : null;
            const nativeValueSetter = valueProto
              ? Object.getOwnPropertyDescriptor(valueProto, "value")?.set
              : undefined;
            inputStarted = true;
            if (nativeValueSetter) {
              nativeValueSetter.call(el, val);
            } else {
              el.value = val;
            }
            el.dispatchEvent(new Event("input", { bubbles: true }));
            if (stale()) return { errorCode: "STALE_SNAPSHOT", error: "Page changed since the snapshot was captured", extras: { actionMayHaveExecuted: true } };
            el.dispatchEvent(new Event("change", { bubbles: true }));
            // 回读校验副作用真发生:type=number/date/email 等对非法格式的值,原生 setter
            // 静默置空(el.value="")。传了非空值却读回空 = 输入被拒,报 NO_EFFECT 而非
            // 假成功(2026-06-03 act 原语白盒审计族 A,#7)。仅判「非空→空」的明确拒绝,
            // 不误伤值规范化(如 number "007"→"7")。
            if (String(val) !== "" && (el as HTMLInputElement).value === "") {
              return {
                errorCode: "NO_EFFECT",
                error: `Element ${sel} rejected value "${String(val)}" (likely a format/type constraint, e.g. type=number/date); value is empty after fill`,
                extras: { attempted: String(val), type: (el as HTMLInputElement).type, ...(pagination ? { actionMayHaveExecuted: true } : {}) },
              };
            }
            // DESIGN-002 (N0063): fill 成功后显式 focus,让后续 vortex_press/Enter 落在 input 上。
            // 原生 value setter 不触发 focus,React 受控组件 click→fill 链路常使 activeElement
            // 停在 BODY(实测 bytenew 搜索框 fill 后 activeElement=BODY → 搜索+回车整类失效)。
            // preventScroll 避免 sticky 容器 fill 后视口跳变;不支持该选项的环境兜底裸 focus。
            if (stale()) return { errorCode: "STALE_SNAPSHOT", error: "Page changed since the snapshot was captured", extras: { actionMayHaveExecuted: true } };
            if (typeof el.focus === "function") {
              try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch { /* focus 非所有元素可用 */ } }
            }
            if (stale()) return { errorCode: "STALE_SNAPSHOT", error: "Page changed since the snapshot was captured", extras: { actionMayHaveExecuted: true } };
            // focused 反映真实结果(focus 在 disabled/hidden 上不抛错但静默 no-op,review N0063):
            // 取 el 所在 root(穿 shadow)的 activeElement 是否就是 el,而非硬编码 true。
            const __root = (el.getRootNode?.() ?? el.ownerDocument) as Document | ShadowRoot;
            const focused = __root?.activeElement === el;
            // focus 监听器可能同步清空输入。判定和返回使用同一次最终回读。
            const finalValue = el.value;
            if (val !== "" && finalValue === "") {
              return {
                errorCode: "NO_EFFECT",
                error: `Element ${sel} was cleared during focus after fill`,
                ...(pagination ? { extras: { actionMayHaveExecuted: true } } : {}),
              };
            }
            // 回读值随成功返回:success 不说明填进去的是什么,受控组件常回滚
            // 与 type 同口径封顶 500:大 textarea 会把整段内容回传给模型
            return {
              result: {
                success: true, focused,
                value: finalValue.length > 500 ? finalValue.slice(0, 500) + "…" : finalValue,
              },
            };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err), ...(pagination && inputStarted ? { extras: { actionMayHaveExecuted: true } } : {}) };
          }
        };

export const DOM_SELECT_PAGE_FUNC = async (sel: string, val: string | string[], timeoutMs: number, pagination?: { snapshotId: string; nodeIndex: number } | null) => {
          try {
            const captured: Element | null = pagination ? (window as any).__vortexPageSnapshots?.[pagination.snapshotId]?.validate?.(pagination.nodeIndex, sel, true) ?? null : null;
            const stale = () => !!pagination && (!captured || (window as any).__vortexPageSnapshots?.[pagination.snapshotId]?.validate?.(pagination.nodeIndex, sel) !== captured);
            const staleError = () => ({ errorCode: "STALE_SNAPSHOT", error: "Page changed since the snapshot was captured" });
            if (stale()) return staleError();
            // === 探测（与 CLICK 同步）===
            const els = captured ? [captured] : (window as any).__vortexDomResolve.queryAllDeep(sel) as Element[];
            if (els.length === 0) {
              return { errorCode: "ELEMENT_NOT_FOUND", error: `Element not found: ${sel}` };
            }
            if (els.length > 1) {
              const attrNames = new Set<string>();
              if (sel.includes("#")) attrNames.add("id");
              if (sel.includes(".")) attrNames.add("class");
              for (const match of sel.matchAll(/\[\s*([\w:-]+)/g)) attrNames.add(match[1]);
              const cleanCandidate = (value: unknown) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
              const descendantText = (node: Node): string => {
                if (node.nodeType === 3) return node.nodeValue ?? "";
                if (node.nodeType !== 1) return "";
                const tagName = (node as Element).tagName.toLowerCase();
                if (tagName === "style" || tagName === "script") return "";
                return Array.from(node.childNodes).map(descendantText).join(" ");
              };
              const candidates = els.slice(0, 10).map((el, index) => {
                const attributes: Record<string, string> = {};
                for (const name of attrNames) { const value = el.getAttribute(name); if (value) attributes[name] = cleanCandidate(value); }
                const rect = el.getBoundingClientRect();
                const style = getComputedStyle(el);
                const directText = Array.from(el.childNodes)
                  .filter((node) => node.nodeType === 3)
                  .map((node) => node.nodeValue ?? "")
                  .join(" ");
                const text = cleanCandidate(directText || descendantText(el));
                const accessibleName = cleanCandidate(el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("alt") || "");
                return { index: index + 1, tag: cleanCandidate(el.tagName).toLowerCase(), accessibleName, text, attributes, visible: style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0 };
              });
              return {
                errorCode: "SELECTOR_AMBIGUOUS",
                error: `Selector "${sel}" matched ${els.length} elements`,
                extras: { matchCount: els.length, candidates },
              };
            }
            const el = els[0] as HTMLSelectElement;
            // 探测 disabled 走门同款 isEnabled(含 aria-disabled),与 CLICK/TYPE/FILL 一致(#26)。
            if (!(window as any).__vortexDomResolve.isEnabled(el)) {
              return { errorCode: "ELEMENT_DISABLED", error: `Element ${sel} is disabled` };
            }
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) {
              return {
                errorCode: "ELEMENT_DETACHED",
                error: `Element ${sel} has zero dimensions (detached or hidden)`,
              };
            }
            const inView =
              rect.top < window.innerHeight &&
              rect.bottom > 0 &&
              rect.left < window.innerWidth &&
              rect.right > 0;
            if (!inView) {
              return {
                errorCode: "ELEMENT_OFFSCREEN",
                error: `Element ${sel} is outside the viewport`,
              };
            }
            // === select 操作 ===
            // 原生 <select>:el.value=val 仅按 option 的 value 属性匹配,且选不中时
            // value 静默变 "" / selectedIndex 变 -1。调用方(尤其 agent)常只看得到可见
            // 文本(observe 不枚举 option),故按 value → 可见文本(label) → label 属性
            // 依次回退;全不中则报错而非假成功(2026-06-01 native-select dogfood)。
            let opts = Array.from(el.options);
            const norm = (s: string) => s.replace(/\s+/g, " ").trim();
            const matchOption = (one: string): HTMLOptionElement | null => {
              const t = norm(String(one));
              return (
                opts.find((o) => o.value === one) ??
                opts.find((o) => norm(o.text) === t) ??
                opts.find((o) => o.label != null && norm(o.label) === t) ??
                null
              );
            };

            // 轮询等异步选项渲染:options 被 Ajax/远程填充,首帧可能为空,同步枚举一次
            // 会误报 NO_MATCHING_OPTION(2026-06-03 act 原语白盒审计族 I #23)。el.options
            // 是 live collection,每轮重读即可拾取后插入的 option。common case 首次即全
            // 匹配,不进轮询(零额外开销,与原同步行为一致,低回归风险)。
            const wantList = Array.isArray(val) ? (val as string[]) : [val as string];
            const allMatchable = () => wantList.every((one) => matchOption(one) != null);
            if (!allMatchable()) {
              const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
              const deadline = Date.now() + Math.min(timeoutMs, 4000);
              while (Date.now() < deadline) {
                await sleep(50);
                if (stale()) return staleError();
                opts = Array.from(el.options);
                if (allMatchable()) break;
              }
            }

            const dispatchSelection = () => {
              el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
              if (stale()) return { ...staleError(), extras: { actionMayHaveExecuted: true } };
              el.dispatchEvent(new Event("change", { bubbles: true }));
            };

            // 数组 value = 多选(原生 <select multiple>)。单值赋值 el.value 只能选中
            // 一个 option,多选必须逐 option 设 .selected;全中才提交,任一不中报错而非
            // 部分假成功(2026-06-03 多选 dogfood,act 原语白盒审计族 E)。
            if (Array.isArray(val)) {
              if (!el.multiple) {
                return {
                  errorCode: "INVALID_PARAMS",
                  error: `<select> ${sel} is not multiple; pass a single value, not an array`,
                };
              }
              // 去重:数组里两项可能解析到同一 option(如 ["Apple","Apple"],或一个按
              // value、一个按可见文本命中同一项)。不去重则 matched 计数 > selectedOptions
              // 实际选中数,下面回读校验会误报 NO_EFFECT。
              const matched: HTMLOptionElement[] = [];
              const seen = new Set<HTMLOptionElement>();
              const unmatched: string[] = [];
              for (const one of val as string[]) {
                const m = matchOption(one);
                if (!m) {
                  unmatched.push(String(one));
                  continue;
                }
                if (!seen.has(m)) {
                  seen.add(m);
                  matched.push(m);
                }
              }
              if (unmatched.length > 0) {
                return {
                  errorCode: "NO_MATCHING_OPTION",
                  error: `<select> ${sel} has no option matching ${JSON.stringify(unmatched)} (by value or visible text)`,
                  extras: {
                    unmatched,
                    available: opts.map((o) => o.value || o.text).slice(0, 30),
                  },
                };
              }
              // disabled option 可被程序赋值选中(HTML 规范 disabled 只挡用户交互),
              // 选中后回读计数相等会假成功(族 I #21)。命中禁用项直接报错而非假选中。
              const disabledMatched = matched.filter((m) => m.disabled);
              if (disabledMatched.length > 0) {
                return {
                  errorCode: "INVALID_PARAMS",
                  error: `<select> ${sel} option(s) disabled and cannot be selected: ${disabledMatched.map((m) => norm(m.text)).join(", ")}`,
                  extras: { disabled: disabledMatched.map((m) => m.value || m.text) },
                };
              }
              if (stale()) return staleError();
              const expected = matched.map((o) => o.value).sort();
              for (const o of opts) o.selected = false;
              for (const m of matched) m.selected = true;
              const error = dispatchSelection();
              if (error) return error;
              // change 可能把选项回弹为相同数量的其它值。忽略请求顺序，保留返回值的 DOM 顺序。
              const selectedNow = Array.from(el.selectedOptions).map((o) => o.value);
              if (selectedNow.length !== expected.length || [...selectedNow].sort().some((v, i) => v !== expected[i])) {
                return {
                  errorCode: "NO_EFFECT",
                  error: `<select> ${sel} multi-select did not fully apply: selected values differ after change`,
                  extras: { selected: selectedNow },
                };
              }
              return { result: { success: true, value: selectedNow } };
            }

            // 单值
            const opt = matchOption(val as string);
            if (!opt) {
              return {
                errorCode: "NO_MATCHING_OPTION",
                error: `<select> ${sel} has no option matching "${String(val)}" (by value or visible text)`,
                extras: {
                  available: opts.map((o) => o.value || o.text).slice(0, 30),
                },
              };
            }
            // disabled option 可被 el.value 程序赋值选中 → 假成功(族 I #21)。明确报错。
            if (opt.disabled) {
              return {
                errorCode: "INVALID_PARAMS",
                error: `<select> ${sel} option "${String(val)}" is disabled and cannot be selected`,
                extras: { disabled: opt.value || opt.text },
              };
            }
            if (stale()) return staleError();
            el.value = opt.value;
            const error = dispatchSelection();
            if (error) return error;
            // 回读校验副作用真发生(对齐多选路径 selectedNow 校验):受控/约束 <select>
            // 可能在 change 监听中把选择 snap-back 还原(React 受控拒收、业务约束回弹),
            // el.value 读回 ≠ 意图 = 选择被拒,报 NO_EFFECT 而非假成功(2026-06-20 白盒复现)。
            // option value 是精确值无规范化(不同于 FILL 自由文本的克制空判),严格比对无假阳。
            if (el.value !== opt.value) {
              return {
                errorCode: "NO_EFFECT",
                error: `<select> ${sel} did not retain selection "${String(val)}" (value is "${el.value}" after change; likely a controlled/constrained select reverting)`,
                extras: { intended: opt.value, actual: el.value },
              };
            }
            return { result: { success: true, value: el.value } };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
          }
        };

export const DOM_HOVER_PAGE_FUNC = (sel: string, pagination?: { snapshotId: string; nodeIndex: number } | null) => {
          try {
            const captured: Element | null = pagination ? (window as any).__vortexPageSnapshots?.[pagination.snapshotId]?.validate?.(pagination.nodeIndex, sel, true) ?? null : null;
            const stale = () => !!pagination && (!captured || (window as any).__vortexPageSnapshots?.[pagination.snapshotId]?.validate?.(pagination.nodeIndex, sel) !== captured);
            const staleError = () => ({ errorCode: "STALE_SNAPSHOT", error: "Page changed since the snapshot was captured" });
            if (stale()) return staleError();
            // === 探测（与 CLICK 同步；HOVER 不检查 disabled，disabled 元素仍可收 hover 事件）===
            const els = captured ? [captured] : (window as any).__vortexDomResolve.queryAllDeep(sel) as Element[];
            if (els.length === 0) {
              return { errorCode: "ELEMENT_NOT_FOUND", error: `Element not found: ${sel}` };
            }
            if (els.length > 1) {
              const attrNames = new Set<string>();
              if (sel.includes("#")) attrNames.add("id");
              if (sel.includes(".")) attrNames.add("class");
              for (const match of sel.matchAll(/\[\s*([\w:-]+)/g)) attrNames.add(match[1]);
              const cleanCandidate = (value: unknown) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
              const descendantText = (node: Node): string => {
                if (node.nodeType === 3) return node.nodeValue ?? "";
                if (node.nodeType !== 1) return "";
                const tagName = (node as Element).tagName.toLowerCase();
                if (tagName === "style" || tagName === "script") return "";
                return Array.from(node.childNodes).map(descendantText).join(" ");
              };
              const candidates = els.slice(0, 10).map((el, index) => {
                const attributes: Record<string, string> = {};
                for (const name of attrNames) { const value = el.getAttribute(name); if (value) attributes[name] = cleanCandidate(value); }
                const rect = el.getBoundingClientRect();
                const style = getComputedStyle(el);
                const directText = Array.from(el.childNodes)
                  .filter((node) => node.nodeType === 3)
                  .map((node) => node.nodeValue ?? "")
                  .join(" ");
                const text = cleanCandidate(directText || descendantText(el));
                const accessibleName = cleanCandidate(el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("alt") || "");
                return { index: index + 1, tag: cleanCandidate(el.tagName).toLowerCase(), accessibleName, text, attributes, visible: style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0 };
              });
              return {
                errorCode: "SELECTOR_AMBIGUOUS",
                error: `Selector "${sel}" matched ${els.length} elements`,
                extras: { matchCount: els.length, candidates },
              };
            }
            const el = els[0] as HTMLElement;
            // 滚入视口:真鼠标(下面 CDP mouseMoved)只能移到视口内坐标,离屏元素
            // hover 无效。滚动后再取 rect 算中心(2026-06-03 act 原语白盒审计族 C)。
            el.scrollIntoView({ block: "center", inline: "center" });
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) {
              return {
                errorCode: "ELEMENT_DETACHED",
                error: `Element ${sel} has zero dimensions (detached or hidden)`,
              };
            }
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            // === hover 操作(合成事件回退)===
            // 合成事件供监听 page-side mouseover 的库即时反应;真实 CSS :hover 态由
            // handler 侧的 CDP mouseMoved 触发(合成 JS 事件不更新浏览器 hover 态)。
            // mouseenter 规范上不冒泡,用 bubbles:false 修正语义。
            if (stale()) return staleError();
            el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true }));
            if (stale()) return staleError();
            el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, cancelable: true }));
            // 静态 tooltip 信息：CSS `title` 的 OS 级 tooltip 不依赖 JS 事件
            // 触发（需要鼠标在元素上真停留），JS 无法可靠等到。所以直接读
            // 元素的 tooltip 相关属性返回，调用方不再依赖 DOM 渲染（P2-8,
            // 2026-05-21）。
            const tooltipInfo: Record<string, string> = {};
            const title = el.getAttribute("title");
            if (title) tooltipInfo.title = title;
            const ariaLabel = el.getAttribute("aria-label");
            if (ariaLabel) tooltipInfo.ariaLabel = ariaLabel;
            const ariaDescribedBy = el.getAttribute("aria-describedby");
            if (ariaDescribedBy) {
              tooltipInfo.ariaDescribedBy = ariaDescribedBy;
              const desc = document.getElementById(ariaDescribedBy);
              if (desc) {
                const t = (desc.textContent || "").replace(/\s+/g, " ").trim();
                if (t) tooltipInfo.ariaDescription = t.slice(0, 200);
              }
            }
            const dataTooltip = el.getAttribute("data-tooltip") || el.getAttribute("data-original-title");
            if (dataTooltip) tooltipInfo.dataTooltip = dataTooltip;
            return { result: { cx, cy, tooltip: tooltipInfo } };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
          }
        };

export const DOM_COMMIT_PAGE_FUNC = (
          sel: string,
          closestSelector: string,
          ariaClosest: string,
          val: unknown,
          timeoutMs: number,
          driverId: string,
        ) => {
          const w = window as any;
          if (driverId === "element-plus-checkbox-group") {
            return w.__vortexCommitCheckboxGroup.run(sel, closestSelector, val, timeoutMs);
          }
          if (driverId === "generic-aria-select") {
            return w.__vortexCommitAriaSelect.run(sel, ariaClosest, val, timeoutMs);
          }
          if (driverId === "element-plus-select") {
            // kind="select" 二段路由:先认 Element Plus el-select(其专属 driver 处理
            // filterable 虚拟列表等 EP 特有交互),否则回退通用 ARIA combobox/listbox
            // driver。原生 <select> 不属任一组件 driver,明确指引改用 action "select"。
            const els = document.querySelectorAll(sel);
            if (els.length === 0)
              return { error: `Element not found: ${sel}`, errorCode: "ELEMENT_NOT_FOUND" };
            if (els.length > 1) {
              const attrNames = new Set<string>();
              if (sel.includes("#")) attrNames.add("id");
              if (sel.includes(".")) attrNames.add("class");
              for (const match of sel.matchAll(/\[\s*([\w:-]+)/g)) attrNames.add(match[1]);
              const cleanCandidate = (value: unknown) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
              const descendantText = (node: Node): string => {
                if (node.nodeType === 3) return node.nodeValue ?? "";
                if (node.nodeType !== 1) return "";
                const tagName = (node as Element).tagName.toLowerCase();
                if (tagName === "style" || tagName === "script") return "";
                return Array.from(node.childNodes).map(descendantText).join(" ");
              };
              const candidates = Array.from(els).slice(0, 10).map((el, index) => {
                const attributes: Record<string, string> = {};
                for (const name of attrNames) { const value = el.getAttribute(name); if (value) attributes[name] = cleanCandidate(value); }
                const rect = el.getBoundingClientRect();
                const style = getComputedStyle(el);
                const directText = Array.from(el.childNodes)
                  .filter((node) => node.nodeType === 3)
                  .map((node) => node.nodeValue ?? "")
                  .join(" ");
                const text = cleanCandidate(directText || descendantText(el));
                const accessibleName = cleanCandidate(el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("alt") || "");
                return { index: index + 1, tag: cleanCandidate(el.tagName).toLowerCase(), accessibleName, text, attributes, visible: style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0 };
              });
              return {
                error: `Selector "${sel}" matched ${els.length} elements`,
                errorCode: "SELECTOR_AMBIGUOUS",
                extras: { matchCount: els.length, candidates },
              };
            }
            const target = els[0] as HTMLElement;
            if (target.closest(closestSelector) || target.querySelector(closestSelector)) {
              return w.__vortexCommitSelect.run(sel, closestSelector, val, timeoutMs);
            }
            if (target.tagName === "SELECT" || target.closest("select")) {
              return {
                error: `Target is a native <select>; kind="select" is for component-library widgets (Element Plus / Headless UI / MUI / Radix / antd …). Use action "select" (vortex_act) or vortex_fill_form without kind.`,
                errorCode: "UNSUPPORTED_TARGET",
                extras: { driverId: "element-plus-select", nativeSelect: true },
              };
            }
            return w.__vortexCommitAriaSelect.run(sel, ariaClosest, val, timeoutMs);
          }
          return { error: `Unknown driver id: ${driverId}`, errorCode: "INVALID_PARAMS" };
        };

export function registerDomHandlers(
  router: ActionRouter,
  debuggerMgr: DebuggerManager,
): void {
  router.registerAll({
    [DomActions.QUERY]: async (args, tabId) => {
      const __t = resolveTarget(args);
      const selector = __t.selector;
      const tid = await getActiveTabId(__t.boundTabId ?? (args.tabId as number | undefined) ?? tabId);
      const frameId = __t.boundFrameId ?? (args.frameId as number | undefined);
      if (frameId != null) await ensureFrameAttached(tid, frameId);
      const res = await nativePageQuery<{ result?: unknown; error?: string } | undefined>(
        tid,
        frameId,
        (sel: string) => {
          try {
            const el = document.querySelector(sel);
            if (!el) return { result: null };
            const attrs: Record<string, string> = {};
            for (const attr of Array.from(el.attributes)) {
              attrs[attr.name] = attr.value;
            }
            return {
              result: {
                tag: el.tagName.toLowerCase(),
                id: el.id || undefined,
                classes: Array.from(el.classList),
                text: (el as HTMLElement).innerText?.slice(0, 500),
                attributes: attrs,
              },
            };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
          }
        },
        [selector],
      );
      if (res?.error) mapPageError(res, selector);
      return res?.result;
    },

    [DomActions.QUERY_ALL]: async (args, tabId) => {
      const __t = resolveTarget(args);
      const selector = __t.selector;
      const tid = await getActiveTabId(__t.boundTabId ?? (args.tabId as number | undefined) ?? tabId);
      const frameId = __t.boundFrameId ?? (args.frameId as number | undefined);
      if (frameId != null) await ensureFrameAttached(tid, frameId);
      const res = await nativePageQuery<{ result?: unknown; error?: string } | undefined>(
        tid,
        frameId,
        (sel: string) => {
          try {
            const elements = Array.from(document.querySelectorAll(sel)).slice(0, 100);
            return {
              result: elements.map((el) => {
                const attrs: Record<string, string> = {};
                for (const attr of Array.from(el.attributes)) {
                  attrs[attr.name] = attr.value;
                }
                return {
                  tag: el.tagName.toLowerCase(),
                  id: el.id || undefined,
                  classes: Array.from(el.classList),
                  text: (el as HTMLElement).innerText?.slice(0, 200),
                  attributes: attrs,
                };
              }),
            };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
          }
        },
        [selector],
      );
      if (res?.error) mapPageError(res, selector);
      return res?.result;
    },

    [DomActions.CLICK]: async (args, tabId, request, deadlineAt) => {
      const __t = resolveTarget(args, true);
      const css = request?.batchId ? undefined : args.readTextAfterClick;
      if (css === undefined) return executeClick();
      if (typeof css !== "string" || !css.trim() || (__t.boundFrameId ?? args.frameId ?? 0) !== 0) {
        throw vtxError(VtxErrorCode.INVALID_PARAMS, "readTextAfterClick requires main-frame CSS");
      }
      const { boundTabId, boundDocumentId } = __t;
      if (boundTabId == null || !boundDocumentId) {
        throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Missing snapshot document identity");
      }
      const result = await executeClick();
      const { value, diagnosis } = splitDiagnosis(result);
      if (!value || typeof value !== "object" || !("success" in value) || value.success !== true) return result;
      const postText = await readClickText(boundTabId, boundDocumentId, css, deadlineAt);
      return withDiagnosis({ ...value, postText }, diagnosis);

      async function executeClick(): Promise<unknown> {
      // let 声明：gate 自愈后用 __heal.selector 重绑，下游所有引用统一用 selector。
      let selector = __t.selector;
      const tid = await getActiveTabId(__t.boundTabId ?? (args.tabId as number | undefined) ?? tabId);
      const frameId = __t.boundFrameId ?? (args.frameId as number | undefined);
      if (frameId != null) {
        try {
          await ensureFrameAttached(tid, frameId);
        } catch (err) {
          if (__t.pagination) throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Snapshot frame is no longer attached");
          throw err;
        }
      }
      const useRealMouse = args.useRealMouse as boolean | undefined;
      // flag-自适应:server 在 trusted Chrome(带 --silent-debugger-extension-api)下注入
      // trustedMode=true。此时 click 默认走 CDP trusted(无黄条、广覆盖 isTrusted-gated),
      // 等价于隐式 useRealMouse。非 trusted 时落到下方合成 + submit-intent 路径(不变)。
      const trustedMode = args.trustedMode === true;
      // GAP-G(N0062): click 效果信号采集。opt-in,默认关(零开销)。开启时派发前后采集
      // 非判定性证据(domMutations/urlChanged/focusChanged/ariaChanged),让 agent 自判
      // silent failure——success 不翻转。见知识库 N0062 GAP-G 设计 / page-side/click-effect.ts。
      const observeEffect = args.observeEffect === true;
      const windowMs = args.windowMs as number | undefined;
      const explicitOnDialog = args.onDialog !== undefined;

      // L2 integration: actionability + descriptor 自愈 gate。
      // NOT_ATTACHED 自旋到 TIMEOUT 且有 descriptor 时，healAwareGate 按 descriptor
      // 重匹配元素、换选择器再跑一次 gate。无 descriptor 或非 stale 错误则原样抛。
      // NOT_STABLE 自动 force 重试逻辑在 waitActionableAutoForce 内已覆盖。
      const validatePagination = async () => {
        if (!__t.pagination) return;
        let valid = false;
        try {
          const results = await chrome.scripting.executeScript({
            target: buildExecuteTarget(tid, frameId), world: "MAIN",
            func: (token: string, index: number, sel: string) => !!(window as any).__vortexPageSnapshots?.[token]?.validate?.(index, sel),
            args: [__t.pagination.snapshotId, __t.pagination.nodeIndex, selector],
          });
          valid = results[0]?.result === true;
        } catch (err) {
          console.warn("[vortex.dom] pagination validation failed", err);
        }
        if (!valid || !getSnapshotEntry(__t.pagination.snapshotId)) throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Page changed since the snapshot was captured");
      };
      await validatePagination();
      let __heal: Awaited<ReturnType<typeof healAwareGate>>;
      try {
        if (__t.pagination) {
          const ok = await waitActionableAutoForce(tid, frameId, selector,
            { timeout: args.timeout as number | undefined, pagination: __t.pagination }, args.force as boolean | undefined);
          __heal = { selector, healed: false, revealed: ok?.revealed };
        } else {
          __heal = await healAwareGate(tid, frameId, selector,
            { timeout: args.timeout as number | undefined }, args.force as boolean | undefined,
            __t.descriptor, debuggerMgr);
        }
      } catch (err) {
        await validatePagination();
        throw err;
      }
      await validatePagination();
      // 重绑 selector：若已自愈则改为 healed selector，下游所有路径（早返回/CDP/合成）统一引用。
      selector = __heal.selector;

      // 把 page-side 返回的 raw dialogs 数组转成对外 dialogHandled 字段 + 默认 dismiss 的 warning。
      // 定义前置(原在 deferToCdp 段下方)——使下方 useRealMouse/trustedMode 早返回分支也能套用。
      // 否则 trusted 模式(Chrome 带 flag,click 默认走 CDP)下该分支返回 raw dialogs 无
      // dialogHandled,a05536b 漏覆盖此路径。(2026-06-13 antd Pro dogfood bench 副产)
      const attachDialogHandled = (r: unknown): unknown => {
        const obj = r as { dialogs?: Array<{ type: string; message: string }> } | undefined;
        if (!obj?.dialogs?.length) return r;
        const first = obj.dialogs[0];
        const policy = (args.onDialog as string) === "accept" ? "accepted" : "dismissed";
        const needsWarn = !explicitOnDialog && (first.type === "confirm" || first.type === "prompt");
        const { dialogs, ...restResult } = obj;
        return {
          ...restResult,
          dialogHandled: {
            type: first.type, message: first.message, policy,
            ...(needsWarn ? { warning: "未设 onDialog,已默认 dismiss;若本意是确认请带 onDialog:accept 重试" } : {}),
          },
        };
      };

      const cdpBinding = () => {
        if (__t.pagination) return { pagination: __t.pagination };
        if (!__t.fromObserve || args.force === true) return {};
        if (!__t.boundDocumentId) throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Missing snapshot document identity");
        return { guardDocumentId: __t.boundDocumentId, checkFrameOwner: (frameId ?? 0) !== 0 };
      };
      const cdpClickPath = async (): Promise<unknown> => {
        // 预加载 dom-resolve,使 cdpClickElement 的 page-side 探测能经
        // __vortexDomResolve 穿 open shadow + 走门同款 isEnabled——与同步路径一致,
        // 堵 shadow-internal ref 假阴 ELEMENT_NOT_FOUND(#14)。
        await loadPageSideModule(tid, frameId, "dom-resolve");
        if (observeEffect) await loadPageSideModule(tid, frameId, "click-effect");
        await validatePagination();
        const cdpResult = attachDialogHandled(await cdpClickElement(debuggerMgr, tid, frameId, selector, {
          deadlineAt,
          force: args.force as boolean | undefined,
          observeEffect,
          windowMs,
          onDialog: args.onDialog as string | undefined,
          promptText: (args.promptText as string | undefined) ?? null,
          ...cdpBinding(),
        }));
        return withGateEvidence(cdpResult as object, __heal);
      };

      // CDP 拿不到也别让调用方弃 tab:合成路径就在本 handler 内(2026-08-18 日志)
      let degradeNote: string | null = null;
      const isCdpAttachFailure = (err: unknown): err is VtxError =>
        err instanceof VtxError && err.code === VtxErrorCode.CDP_NOT_ATTACHED;
      const noteFor = (err: VtxError): string =>
        isDebuggerBusyMessage(err.message)
          ? CDP_BUSY_SYNTHETIC_DIAGNOSIS
          : cdpUnavailableDiagnosis(err.message);

      if (useRealMouse || trustedMode) {
        try {
          return await cdpClickPath();
        } catch (err) {
          if (!isCdpAttachFailure(err) || err.extra?.context?.extras?.actionMayHaveExecuted === true) throw err;
          degradeNote = noteFor(err);
        }
      }

      // 降级换了不等价做法,不给证据模型只能信一个可能是假的 success,故强制采效果信号
      const effectOn = observeEffect || degradeNote !== null;
      const finishSynthetic = (r: unknown): unknown => {
        const healed = withGateEvidence(r as object, __heal);
        if (!degradeNote) return healed;
        return withDiagnosis(
          { ...(healed as object), degraded: "cdp-busy-synthetic" as const },
          degradeNote,
        );
      };

      // 普通 element.click() 路径（含失败探测）
      // 加载 dom-resolve 模块，使 inline func 能通过 shadow 穿透解析 selector
      await loadPageSideModule(tid, frameId, "dom-resolve");
      if (effectOn) await loadPageSideModule(tid, frameId, "click-effect");
      // 方案 A:可重跑闭包。cdpAvailable=true 时页内 func 对 submit-intent 元素返回
      // deferToCdp(不合成点击)→ handler 改走 CDP trusted。
      const runSyntheticClick = async (cdpAvailable: boolean, withEffect: boolean) => {
      if (__t.pagination) await validatePagination();
      if (degradeNote !== null && deadlineAt !== undefined && performance.now() >= deadlineAt) {
        throw vtxError(VtxErrorCode.TIMEOUT, "Click dispatch deadline expired");
      }
      let results: chrome.scripting.InjectionResult[];
      try {
        results = await chrome.scripting.executeScript({
        target: buildExecuteTarget(tid, frameId),
        func: DOM_CLICK_PAGE_FUNC,
        // BUG-001 (N0063): windowMs 缺省时为 undefined,chrome.scripting.executeScript 的
        // args 走 structured clone 拒 undefined(报 "unserializable at index 3"),非 trusted
        // 合成路径默认 click 100% 崩。默认 300 对齐 page-side click-effect.ts 的 `windowMs ?? 300`
        // ——observeEffect=false 时该值不被使用(begin 不调),observeEffect=true 且未传时给回正确
        // 的 300ms 窗口(用 ?? 0 会因 0 非 nullish 把窗口塌成 0ms,故不可用 0)。observeEffect
        // 恒为 boolean(args.observeEffect === true),无需兜底。
        args: [selector, cdpAvailable, withEffect, windowMs ?? 300, (args.onDialog as string) ?? "dismiss", (args.promptText as string | undefined) ?? null, args.force === true, __t.pagination ?? null],
        world: "MAIN",
        });
        if (__t.pagination && !results[0]?.result) throw vtxError(VtxErrorCode.INTERNAL_ERROR, "Synthetic CLICK returned an invalid result");
      } catch (err) {
        if (!__t.pagination) throw err;
        try { await readDialogCapturedAndDisarm(tid, frameId); } catch (cleanupError) { console.error("[vortex.dom] dialog cleanup failed after CLICK error", cleanupError); }
        const message = err instanceof Error ? err.message : String(err);
        const code = message.includes("No tab") ? VtxErrorCode.TAB_NOT_FOUND : message.includes("Cannot access") ? VtxErrorCode.PERMISSION_DENIED : VtxErrorCode.JS_EXECUTION_ERROR;
        const original = err instanceof VtxError ? err : vtxError(code, message);
        throw new VtxError(original.code, original.message, { ...original.extra, context: { ...original.extra?.context, extras: { ...original.extra?.context?.extras, actionMayHaveExecuted: true } }, hint: "Action may have been executed; check the page state; do not retry directly." });
      }
      return results[0]?.result as {
        result?: { deferToCdp?: boolean } | unknown;
        error?: string;
        errorCode?: string;
        extras?: Record<string, unknown>;
      };
      };
      // 走 mapPageError:祖先命中的话术/hint 覆盖只在那一处
      const throwIfClickError = (r: { error?: string; errorCode?: string; extras?: Record<string, unknown> } | undefined) => {
        if (r?.error) mapPageError(enrichAmbiguousError(r, selector), selector);
      };
      // 首跑:cdpAvailable=!!debuggerMgr。submit-intent 会返回 deferToCdp(未点击)。
      const res = await runSyntheticClick(!degradeNote && !!debuggerMgr, effectOn);
      throwIfClickError(res);
      const inner = res?.result as { deferToCdp?: boolean } | undefined;
      // observeEffect 透传:reactClickable 元素(如京东"加入购物车" div)走此 defer 分支,
      // 正是 GAP-G silent success 现场——CDP 路径同样需采集效果信号。click-effect 模块
      // 已在 runSyntheticClick 前预注入。
      if (inner?.deferToCdp) {
        await validatePagination();
        // 失败可能发生在输入已发出之后，不能再合成点击。
        let deferResult: unknown;
        try {
          deferResult = attachDialogHandled(await cdpClickElement(debuggerMgr, tid, frameId, selector, {
            deadlineAt,
            force: args.force as boolean | undefined,
            observeEffect: effectOn,
            windowMs,
            onDialog: args.onDialog as string | undefined,
            promptText: (args.promptText as string | undefined) ?? null,
            ...cdpBinding(),
          }));
        } catch (err) {
          const warning = "Action may have been executed; check the page state before deciding whether another action is needed; do not retry directly.";
          if (err instanceof VtxError) {
            throw new VtxError(err.code, err.message, { ...err.extra, hint: warning });
          }
          const message = err instanceof Error ? err.message : String(err);
          const code = message.includes("No tab") ? VtxErrorCode.TAB_NOT_FOUND :
            message.includes("Cannot access") ? VtxErrorCode.PERMISSION_DENIED : VtxErrorCode.JS_EXECUTION_ERROR;
          throw vtxError(code, message, undefined, { hint: warning });
        }
        return finishSynthetic(deferResult);
      }
      return finishSynthetic(attachDialogHandled(res?.result));
      }
    },

    [DomActions.TYPE]: withPaginationInputHint(async (args, tabId, markInputAttempted) => {
      const __t = resolveTarget(args, true);
      // let 声明：gate 自愈后用 __heal.selector 重绑，下游所有引用统一用 selector。
      let selector = __t.selector;
      const text = args.text as string;
      const delay = (args.delay as number | undefined) ?? 0;
      if (text == null) throw vtxError(VtxErrorCode.INVALID_PARAMS, "Missing required param: text");
      const tid = await getActiveTabId(__t.boundTabId ?? (args.tabId as number | undefined) ?? tabId);
      const frameId = __t.boundFrameId ?? (args.frameId as number | undefined);
      if (frameId != null) {
        try { await ensureFrameAttached(tid, frameId); }
        catch (err) {
          if (__t.pagination) throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Snapshot frame is no longer attached");
          throw err;
        }
      }

      // L2 integration: actionability + descriptor 自愈 gate。
      // needsEditable:true 保持与原 waitActionableAutoForce 调用一致（type 需可编辑元素）。
      // NOT_STABLE 自动 force 重试逻辑在 waitActionableAutoForce 内已覆盖。
      const __healType = await inputGate(tid, frameId, selector, args, __t, debuggerMgr);
      // 重绑 selector：若已自愈则改为 healed selector，下游所有引用统一用 selector。
      selector = __healType.selector;

      // Probe target: shared validation + contentEditable detection.
      // The page-side handler below runs the legacy
      // dispatch-KeyboardEvent + el.value path used by every
      // input/textarea case in bench. Rich-text editors
      // (ProseMirror / Slate / Lexical / Notion / Confluence) reject
      // synthetic events (isTrusted=false) and don't expose .value,
      // so the host-side code routes them through CDP Input.insertText
      // — the only path that produces a native browser-source input
      // event capable of driving a real rich-text editor's
      // beforeinput → transaction pipeline.
      // 加载 dom-resolve 模块，使 inline func 能通过 shadow 穿透解析 selector。
      // 此处单次加载同时覆盖下方两处查询站点：probe（actionability 检测）与 input/textarea dispatch。
      await loadPageSideModule(tid, frameId, "dom-resolve");
      if (__t.pagination) await validateInputPagination(tid, frameId, selector, __t.pagination);
      const probe = await nativePageQuery<{
        ok?: true;
        isContentEditable?: boolean;
        ceText?: string;
        errorCode?: string;
        error?: string;
        extras?: Record<string, unknown>;
      } | undefined>(
        tid,
        frameId,
        DOM_TYPE_PAGE_FUNC,
        __t.pagination ? [selector, text !== "", __t.pagination, delay] : [selector, text !== ""],
      ).catch((err) => {
        markInputAttempted();
        throw err;
      });
      if (__t.pagination && (!probe || (probe.ok !== true && !probe.error))) {
        markInputAttempted();
        throw vtxError(VtxErrorCode.JS_EXECUTION_ERROR, "TYPE probe returned an invalid result");
      }
      if (probe?.error) {
        mapPageError(enrichAmbiguousError(probe, selector), selector);
      }
      if (probe?.ok) markInputAttempted();

      // dialog arm:type 操作(键盘事件序列 / CDP insertText)可能触发同步 confirm,默认 dismiss 防冻屏。
      await armDialogPolicy(tid, frameId, "dismiss", null);
      let inputFailed = false;
      try {

      // 终端输入代理:页面侧已聚焦(焦点没落在代理上时已拒绝),改走 CDP 受信任按键。
      const probeExtras = (probe as { extras?: Record<string, unknown> } | undefined)?.extras;
      if (probeExtras?.terminalProxy === true) {
        await debuggerMgr.attach(tid);
        const typed = await typeText(debuggerMgr, tid, text);
        return { success: true, path: "cdp-keys", typed };
      }

      if (probe?.isContentEditable) {
        // contentEditable path — Input.insertText is the only way to
        // produce a trusted beforeinput event that ProseMirror /
        // Slate / Lexical / Notion / Confluence will accept.
        // Delay is honored by chunking per character; default 0
        // sends the whole text in one IPC roundtrip.
        await debuggerMgr.attach(tid);
        if (delay > 0) {
          for (const ch of text) {
            await validateInputPagination(tid, frameId, selector, __t.pagination, true);
            await debuggerMgr.sendCommand(tid, "Input.insertText", { text: ch });
            await new Promise((r) => setTimeout(r, delay));
          }
        } else {
          await validateInputPagination(tid, frameId, selector, __t.pagination, true);
          await debuggerMgr.sendCommand(tid, "Input.insertText", { text });
        }
        // 族 A silent-false-success 护栏(对齐 input/textarea 路径 786-793 的回读校验):
        // CDP Input.insertText 即便被编辑器 beforeinput.preventDefault(只读/受限富文本)
        // 拒绝也不抛错。回读 textContent,若非空文本写完内容完全未变(now===before)且未含
        // 写入文本(now!==txt)→ 编辑器拒收,报 NO_EFFECT 而非假成功(2026-06-20 白盒复现)。
        // now!==txt 排除「重输相同文本」假阳;成功插入必改 textContent(now!==before)已先排除。
        let verifiedValue: string | undefined;
        if (text !== "") {
          const verify = await nativePageQuery<{
            errorCode?: string;
            error?: string;
            extras?: Record<string, unknown>;
            value?: string;
          } | undefined>(
            tid,
            frameId,
            (sel: string, before: string, txt: string, page?: { snapshotId: string; nodeIndex: number } | null) => {
              const els = (window as any).__vortexDomResolve.queryAllDeep(sel) as Element[];
              if (page) {
                const captured = (window as any).__vortexPageSnapshots?.[page.snapshotId]?.nodes?.[page.nodeIndex] as Element | undefined;
                if (!captured?.isConnected || captured.ownerDocument !== document || els.length !== 1 || els[0] !== captured) {
                  return { errorCode: "STALE_SNAPSHOT", error: "Captured target changed before TYPE readback" };
                }
              }
              const now = els.length ? ((els[0] as HTMLElement).textContent ?? "") : "";
              if (now === before && now !== txt) {
                return {
                  errorCode: "NO_EFFECT",
                  error: `Element ${sel} rejected typed text "${txt}" (contentEditable unchanged; likely a read-only or input-guarded editor)`,
                  extras: { attempted: txt },
                };
              }
              // 500 与 schema 回读同口径:contentEditable 可能是整篇文档,不能原样回传
              return { value: now.length > 500 ? now.slice(0, 500) + "…" : now };
            },
            [selector, probe?.ceText ?? "", text, __t.pagination ?? null],
          );
          if (verify?.error) mapPageError(verify, selector);
          if (__t.pagination && typeof verify?.value !== "string") throw vtxError(VtxErrorCode.JS_EXECUTION_ERROR, "TYPE readback returned an invalid result");
          if (typeof verify?.value === "string") verifiedValue = verify.value;
        }
        // typed 是入参字符数,不等于实写入;编辑器规范化时以 verify 实读为准
        const cdpTypeResult = {
          success: true,
          typed: text.length,
          path: "cdp-insertText",
          ...(typeof verifiedValue === "string" ? { value: verifiedValue } : {}),
        };
        return withGateEvidence(cdpTypeResult, __healType);
      }

      if (__t.pagination) await validateInputPagination(tid, frameId, selector, __t.pagination);
      // input / textarea path — legacy synthetic dispatch (kept
      // byte-identical to v0.8 for every passing case in bench).
      const res = await nativePageQuery<{
        result?: unknown;
        error?: string;
        errorCode?: string;
        extras?: Record<string, unknown>;
      } | undefined>(
        tid,
        frameId,
        async (sel: string, txt: string, delayMs: number, pagination: { snapshotId: string; nodeIndex: number } | null) => {
          try {
            const captured: Element | null = pagination ? (window as any).__vortexPageSnapshots?.[pagination.snapshotId]?.validate?.(pagination.nodeIndex, sel) ?? null : null;
            const stale = () => !!pagination && (!captured || (window as any).__vortexPageSnapshots?.[pagination.snapshotId]?.validate?.(pagination.nodeIndex, sel, true, true) !== captured || (captured.getRootNode() as Document | ShadowRoot).activeElement !== captured);
            let inputStarted = false;
            const staleError = () => ({ errorCode: "STALE_SNAPSHOT", error: "Page changed since the snapshot was captured", ...(inputStarted ? { extras: { actionMayHaveExecuted: true } } : {}) });
            if (pagination && !captured) return staleError();
            const els = captured ? [captured] : (window as any).__vortexDomResolve.queryAllDeep(sel) as Element[];
            if (els.length === 0) {
              return { errorCode: "ELEMENT_NOT_FOUND", error: `Element not found: ${sel}` };
            }
            // 探测时的 focus 可能使其他输入框也匹配，不能直接改写首项。
            if (els.length > 1) {
              return {
                errorCode: "SELECTOR_AMBIGUOUS",
                error: `Selector "${sel}" matched ${els.length} elements`,
                extras: { matchCount: els.length },
              };
            }
            const el = els[0] as HTMLInputElement;
            inputStarted = true;
            el.focus();
            if (stale()) return staleError();
            // 原生 value setter:直接对 el.value 累加赋值会绕过 React/Vue 受控组件的
            // value tracker → onChange 读不到变化 → state 把值覆盖回去,逐字被吞(族 F #8)。
            // 用元素类型匹配的原生 setter(同 FILL 的受控绕过),plain input 结果相同、
            // 受控 input 才能正确同步(2026-06-03 act 原语白盒审计族 F)。
            const proto =
              el instanceof HTMLTextAreaElement
                ? window.HTMLTextAreaElement.prototype
                : el instanceof HTMLInputElement
                  ? window.HTMLInputElement.prototype
                  : null;
            const nativeSet = proto
              ? Object.getOwnPropertyDescriptor(proto, "value")?.set
              : undefined;
            const setValue = (v: string) => {
              if (nativeSet) nativeSet.call(el, v);
              else (el as HTMLInputElement).value = v;
            };
            // clear-before:type 语义是「把这段文本输入到字段」,不清空会得到 旧值+新值
            // 的拼接(族 F #9)。先清空再输入。仅在有文本要输入时清空——type("") 保持
            // no-op,避免破坏性清空已有值(评审 M2)。
            if (String(txt) !== "") {
              if (stale()) return staleError();
              setValue("");
              el.dispatchEvent(new InputEvent("input", { bubbles: true }));
            }

            // number/date/range 等非 text 类型逐字累加会产生无效中间态(如 "1"→"1.")
            // 被原生置空,final value≠text(族 F #10)。这类整体写入一次,不逐字模拟。
            const inputType = el instanceof HTMLInputElement ? el.type : "textarea";
            const charByChar =
              el instanceof HTMLTextAreaElement ||
              ["text", "search", "tel", "url", "email", "password", ""].includes(inputType);
            if (!charByChar) {
              if (stale()) return staleError();
              setValue(txt);
              el.dispatchEvent(new InputEvent("input", { bubbles: true }));
              if (stale()) return staleError();
              el.dispatchEvent(new Event("change", { bubbles: true }));
            } else {
              // 用累加器而非每次读 el.value:delay>0 时受控组件可能在 setTimeout 间隙把
              // el.value 改回 state 值,读回累加会错乱(只剩末字符/重复,评审 M1)。
              let acc = "";
              for (const char of txt) {
                if (stale()) return staleError();
                const eventInit = { key: char, bubbles: true, cancelable: true };
                el.dispatchEvent(new KeyboardEvent("keydown", eventInit));
                if (stale()) return staleError();
                el.dispatchEvent(new KeyboardEvent("keypress", eventInit));
                if (stale()) return staleError();
                acc += char;
                setValue(acc);
                el.dispatchEvent(new InputEvent("input", { bubbles: true, data: char }));
                if (stale()) return staleError();
                el.dispatchEvent(new KeyboardEvent("keyup", eventInit));
                if (delayMs > 0) {
                  await new Promise((r) => setTimeout(r, delayMs));
                }
              }
            }
            if (stale()) return staleError();
            // 回读校验副作用真发生(族 A 一致):非空 text 却读回空 = 被类型/格式约束拒绝。
            if (String(txt) !== "" && (el as HTMLInputElement).value === "") {
              return {
                errorCode: "NO_EFFECT",
                error: `Element ${sel} rejected typed text "${String(txt)}" (likely a format/type constraint, e.g. type=number/date); value is empty after type`,
                extras: { attempted: String(txt), type: inputType },
              };
            }
            return {
              result: {
                success: true,
                typed: txt.length,
                path: "page-side-dispatch",
                value: (el as HTMLInputElement).value,
              },
            };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
          }
        },
        [selector, text, delay ?? 0, __t.pagination ?? null],
      );
      if (__t.pagination && (!res || (!res.error && (typeof res.result !== "object" || res.result === null || (res.result as { success?: unknown }).success !== true)))) throw vtxError(VtxErrorCode.JS_EXECUTION_ERROR, "TYPE returned an invalid result");
      if (res?.error) mapPageError(res, selector);
      const typeResult = res?.result;
      return withGateEvidence(typeResult as object, __healType);
      } catch (err) {
        inputFailed = true;
        throw err;
      } finally {
        await readDialogCapturedAndDisarm(tid, frameId).catch((err) => {
          // 清理仍执行；分页输入的主错误（含 throw undefined）优先。
          if (!(__t.pagination && inputFailed)) throw err;
          console.error("[vortex.dom] dialog cleanup failed after TYPE error", err);
        });
      }
    }),

    [DomActions.FILL]: withPaginationInputHint(async (args, tabId, markInputAttempted) => {
      const __t = resolveTarget(args, true);
      // let 声明：gate 自愈后用 __heal.selector 重绑，下游所有引用统一用 selector。
      let selector = __t.selector;
      const fallbackToNative = args.fallbackToNative === true;
      const rawValue = args.value;
      if (rawValue == null) throw vtxError(VtxErrorCode.INVALID_PARAMS, "Missing required param: value");
      // 非标量 value 拒绝:schema 允许任意 JSON,但对象/数组传到原生 value setter
      // 会被 String 化成 "[object Object]"/"1,2" readback 非空 → 静默写入垃圾报
      // success(2026-06-04 审计 #nv,LIVE 确认)。响亮报错指引;number/boolean 等
      // 标量经 String() 强转为正常字符串下传(原生 setter 本就如此,显式化保证
      // value 永远是 string)。
      if (typeof rawValue === "object") {
        throw vtxError(
          VtxErrorCode.INVALID_PARAMS,
          `fill value must be a string (or scalar), got ${Array.isArray(rawValue) ? "array" : "object"}`,
        );
      }
      const value = String(rawValue);
      const tid = await getActiveTabId(__t.boundTabId ?? (args.tabId as number | undefined) ?? tabId);
      const frameId = __t.boundFrameId ?? (args.frameId as number | undefined);
      if (frameId != null) {
        try { await ensureFrameAttached(tid, frameId); }
        catch (err) {
          if (__t.pagination) throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Snapshot frame is no longer attached");
          throw err;
        }
      }

      // L2 integration: actionability + descriptor 自愈 gate。
      // needsEditable:true 保持与原 waitActionableAutoForce 调用一致（fill 需可编辑元素）。
      // NOT_STABLE 自动 force 重试(对齐 BUG-011 / CLICK)逻辑在 waitActionableAutoForce 内已覆盖。
      const __healFill = await inputGate(tid, frameId, selector, args, __t, debuggerMgr);
      // 重绑 selector：若已自愈则改为 healed selector，下游所有引用统一用 selector。
      selector = __healFill.selector;

      // === framework-aware rejection via page-side bundle (@since 0.4.0, migrated T2.7a) ===
      if (!fallbackToNative) {
        await loadPageSideModule(tid, frameId, "fill-reject");
        const rejectResult = await nativePageQuery<
          | { rejected: false }
          | { rejected: true; errorCode: string; error: string; extras: Record<string, unknown> }
          | undefined
        >(
          tid,
          frameId,
          (sel: string, patterns: unknown) =>
            (window as any).__vortexFillReject.checkRejectPattern(sel, patterns),
          [selector, FILL_REJECT_PATTERNS],
        );
        await validateInputPagination(tid, frameId, selector, __t.pagination);
        if (rejectResult?.rejected) {
          const r = rejectResult as { rejected: true; errorCode: string; error: string; extras: Record<string, unknown> };
          mapPageError(r, selector);
        }
      }

      // 加载 dom-resolve 模块，使 inline func 能通过 shadow 穿透解析 selector
      await loadPageSideModule(tid, frameId, "dom-resolve");
      // dialog arm:fill 操作(input 事件 / React onChange 处理)可能触发同步 confirm,默认 dismiss 防冻屏。
      await armDialogPolicy(tid, frameId, "dismiss", null);
      let inputFailed = false;
      let res: {
        result?: unknown;
        error?: string;
        errorCode?: string;
        extras?: Record<string, unknown>;
      } | undefined;
      try {
      if (__t.pagination) await validateInputPagination(tid, frameId, selector, __t.pagination);
      res = await nativePageQuery<{
        result?: unknown;
        error?: string;
        errorCode?: string;
        extras?: Record<string, unknown>;
      } | undefined>(
        tid,
        frameId,
        DOM_FILL_PAGE_FUNC,
        [selector, value, __t.pagination ?? null],
      ).catch((err) => {
        markInputAttempted();
        throw err;
      });
      if (__t.pagination && (!res || (!res.error && (typeof res.result !== "object" || res.result === null || (res.result as { success?: unknown }).success !== true)))) {
        markInputAttempted();
        throw vtxError(VtxErrorCode.JS_EXECUTION_ERROR, "FILL returned an invalid result");
      }
      if (res?.result || res?.extras?.actionMayHaveExecuted === true) markInputAttempted();
      if (res?.error) mapPageError(enrichAmbiguousError(res, selector), selector);
      } catch (err) {
        inputFailed = true;
        throw err;
      } finally {
        await readDialogCapturedAndDisarm(tid, frameId).catch((err) => {
          if (!(__t.pagination && inputFailed)) throw err;
          console.error("[vortex.dom] dialog cleanup failed after FILL error", err);
        });
      }
      const fillResult = res?.result;
      return withGateEvidence(fillResult as object, __healFill);
    }),

    [DomActions.SELECT]: async (args, tabId) => {
      const __t = resolveTarget(args, true);
      // let 声明：gate 自愈后用 __heal.selector 重绑，下游所有引用统一用 selector。
      let selector = __t.selector;
      // value 可为单值(string)或数组(string[],原生 <select multiple> 多选)。
      const value = args.value as string | string[];
      if (value == null) throw vtxError(VtxErrorCode.INVALID_PARAMS, "Missing required param: value");
      const tid = await getActiveTabId(__t.boundTabId ?? (args.tabId as number | undefined) ?? tabId);
      const frameId = __t.boundFrameId ?? (args.frameId as number | undefined);
      if (frameId != null) {
        try { await ensureFrameAttached(tid, frameId); }
        catch (err) {
          if (__t.pagination) throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Snapshot frame is no longer attached");
          throw err;
        }
      }

      // L2 integration: actionability + descriptor 自愈 gate。
      const __healSelect = __t.pagination
        ? await inputGate(tid, frameId, selector, args, __t, debuggerMgr, false)
        : await healAwareGate(tid, frameId, selector, { timeout: args.timeout as number | undefined }, args.force as boolean | undefined, __t.descriptor, debuggerMgr);
      // 重绑 selector：若已自愈则改为 healed selector，下游所有引用统一用 selector。
      selector = __healSelect.selector;

      // 加载 dom-resolve 模块，使 inline func 能通过 shadow 穿透解析 selector
      await loadPageSideModule(tid, frameId, "dom-resolve");
      // dialog arm:select 操作(change 事件)可能触发同步 confirm,默认 dismiss 防冻屏。
      await armDialogPolicy(tid, frameId, "dismiss", null);
      let res: {
        result?: unknown;
        error?: string;
        errorCode?: string;
        extras?: Record<string, unknown>;
      } | undefined;
      try {
      if (__t.pagination) await validateInputPagination(tid, frameId, selector, __t.pagination);
      res = await nativePageQuery<{
        result?: unknown;
        error?: string;
        errorCode?: string;
        extras?: Record<string, unknown>;
      } | undefined>(
        tid,
        frameId,
        DOM_SELECT_PAGE_FUNC,
        [selector, value, (args.timeout as number | undefined) ?? 5000, __t.pagination ?? null],
      );
      } finally {
        await readDialogCapturedAndDisarm(tid, frameId);
      }
      if (res?.error) mapPageError(enrichAmbiguousError(res, selector), selector);
      const selectResult = res?.result;
      return withGateEvidence(selectResult as object, __healSelect);
    },

    [DomActions.SCROLL]: async (args, tabId) => {
      const __t = resolveTargetOptional(args);
      // let 声明：gate 自愈后重绑，下游统一用 selector。
      let selector = __t?.selector;
      const container = args.container as string | undefined;
      const positionRaw = args.position as string | undefined;
      // 词表校准放扩展侧:词表外直接 INVALID_PARAMS,不再走到 page 侧被静默忽略。
      const position = positionRaw?.trim().toLowerCase();
      if (position && !SCROLL_POSITIONS.has(position)) {
        throw vtxError(
          VtxErrorCode.INVALID_PARAMS,
          `Unsupported scroll position: ${positionRaw}. Supported: ${[...SCROLL_POSITIONS].join("|")}; absolute offsets use x/y coordinates.`,
        );
      }
      const x = args.x as number | undefined;
      const y = args.y as number | undefined;
      if (!selector && !position && x === undefined && y === undefined) {
        throw vtxError(
          VtxErrorCode.INVALID_PARAMS,
          "Must specify selector/index, position, or x/y coordinates",
        );
      }
      const tid = await getActiveTabId(__t?.boundTabId ?? (args.tabId as number | undefined) ?? tabId);
      const frameId = __t?.boundFrameId ?? (args.frameId as number | undefined);
      if (frameId != null) await ensureFrameAttached(tid, frameId);
      // SCROLL 原本不走 actionability 门（目标按定义可能在视口外）
      // force=true 只借 NOT_ATTACHED 检测触发 descriptor 自愈，不引入严格门
      if (selector) {
        const __healScroll = await healAwareGate(
          tid,
          frameId,
          selector,
          { timeout: args.timeout as number | undefined },
          /* force */ true,
          __t?.descriptor,
          debuggerMgr,
        );
        selector = __healScroll.selector;
      }
      const res = await nativePageQuery<{ result?: unknown; error?: string } | undefined>(
        tid,
        frameId,
        (
          sel: string | undefined,
          cont: string | undefined,
          pos: string | undefined,
          sx: number | undefined,
          sy: number | undefined,
        ) => {
          try {
            // 找最近 scrollable 祖先：沿 parentElement 链找 overflow:auto|scroll
            // 且 scrollHeight > clientHeight 的元素。modal 内 overflow:auto 容器
            // 是最常见的"卡在 window 不动"场景（P1-5, 2026-05-21）。
            const findScrollableAncestor = (el: Element | null): Element | null => {
              for (let cur: Element | null = el; cur; cur = cur.parentElement) {
                if (cur === document.documentElement || cur === document.body) break;
                const cs = getComputedStyle(cur);
                const overflowY = cs.overflowY;
                const overflowX = cs.overflowX;
                const scrolls = (overflowY === "auto" || overflowY === "scroll" || overflowX === "auto" || overflowX === "scroll");
                if (scrolls && (cur.scrollHeight > cur.clientHeight || cur.scrollWidth > cur.clientWidth)) {
                  return cur;
                }
              }
              return null;
            };

            // 读滚动位置(回读校验副作用:scroll 必须返回是否真滚动,否则到边界/
            // 容器解析错时静默假成功,agent 以为滚到了实际没动 → 后续 act 找不到目标
            // 陷入循环。2026-06-03 act 原语白盒审计族 A,#18/#19)。
            const readPos = (t: Element | Window): { top: number; left: number } =>
              t instanceof Window
                ? { top: t.scrollY, left: t.scrollX }
                : { top: (t as Element).scrollTop, left: (t as Element).scrollLeft };

            // 确定滚动容器
            let scrollTarget: Element | Window = window;
            // 指纹靠它判断身份与位置是否同源,滚了祖先就不能挂目标的身份
            let scrolledSelf = false;
            if (cont) {
              const containerEl = document.querySelector(cont);
              if (!containerEl) return { error: `Container not found: ${cont}` };
              scrollTarget = containerEl;
            }

            // selector + position 组合：滚动 selector 元素的最近 scrollable 祖先
            // 而不是把元素居中（scrollIntoView 对 modal 内 overflow 容器无效，
            // 是用户 P1-5 报告的根因）
            if (sel && pos && !cont) {
              const el = document.querySelector(sel);
              if (!el) return { error: `Element not found: ${sel}` };
              const ancestor = findScrollableAncestor(el);
              if (ancestor) {
                scrollTarget = ancestor;
                scrolledSelf = ancestor === el;
              }
              // fall through to position branch（scrollTarget 已切换）
            } else if (sel) {
              // 仅 selector（无 position）：scrollIntoView 把元素居中。用 behavior:"auto"
              // (instant)而非 smooth——平滑动画异步,scrollTo 立即返回而滚动未完成,
              // 后续 observe/act 读到中途位置(#19)。回读元素 rect 判断是否真移动 + 是否
              // 已在视口。
              const el = document.querySelector(sel);
              if (!el) return { error: `Element not found: ${sel}` };
              const beforeTop = el.getBoundingClientRect().top;
              el.scrollIntoView({ behavior: "auto", block: "center" });
              const afterRect = el.getBoundingClientRect();
              const inView =
                afterRect.top < window.innerHeight && afterRect.bottom > 0;
              return {
                result: {
                  success: true,
                  moved: Math.abs(afterRect.top - beforeTop) > 1,
                  inView,
                },
              };
            }

            const doScroll = (opts: ScrollToOptions): { success: true; moved: boolean; scrollTop: number; scrollLeft: number; scrolledSelf: boolean } => {
              const before = readPos(scrollTarget);
              const scrollOpts: ScrollToOptions = { ...opts, behavior: "auto" };
              if (scrollTarget instanceof Window) {
                scrollTarget.scrollTo(scrollOpts);
              } else {
                (scrollTarget as Element).scrollTo(scrollOpts);
              }
              const after = readPos(scrollTarget);
              return {
                success: true,
                // 回读:位置无变化(已在目标边界 / 容器不可滚 / 容器解析错)时 moved:false,
                // agent 据此判断是否真滚动而非盲信 success(#18)。
                moved:
                  Math.abs(after.top - before.top) > 1 ||
                  Math.abs(after.left - before.left) > 1,
                scrollTop: after.top,
                scrollLeft: after.left,
                scrolledSelf,
              };
            };

            // 根据 position 滚动(behavior:auto instant,#19)
            if (pos) {
              const scrollOpts: ScrollToOptions = {};
              if (pos === "top") { scrollOpts.top = 0; }
              else if (pos === "bottom") { scrollOpts.top = 999999; }
              else if (pos === "left") { scrollOpts.left = 0; }
              else if (pos === "right") { scrollOpts.left = 999999; }
              return { result: doScroll(scrollOpts) };
            }

            // 滚动到指定坐标
            if (sx !== undefined || sy !== undefined) {
              const scrollOpts: ScrollToOptions = {};
              if (sx !== undefined) scrollOpts.left = sx;
              if (sy !== undefined) scrollOpts.top = sy;
              return { result: doScroll(scrollOpts) };
            }

            return { error: "Must specify selector, position, or x/y coordinates" };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
          }
        },
        [selector ?? null, container ?? null, position ?? null, x ?? null, y ?? null],
      );
      if (res?.error) mapPageError(res, selector);
      return res?.result;
    },

    [DomActions.HOVER]: async (args, tabId) => {
      const __t = resolveTarget(args, true);
      // let 声明：gate 自愈后用 __heal.selector 重绑，下游所有引用统一用 selector。
      let selector = __t.selector;
      const tid = await getActiveTabId(__t.boundTabId ?? (args.tabId as number | undefined) ?? tabId);
      const frameId = __t.boundFrameId ?? (args.frameId as number | undefined);
      if (frameId != null) {
        try { await ensureFrameAttached(tid, frameId); }
        catch (err) {
          if (__t.pagination) throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Snapshot frame is no longer attached");
          throw err;
        }
      }

      // L2 integration: descriptor 自愈 gate。HOVER 原本不走 actionability 门；
      // 此处加入 healAwareGate 使 stale ref 能重匹配元素后重试。HOVER 不检查
      // disabled，故用 force=true 跳过 actionability 严格门，仅借助 waitActionable
      // 的 NOT_ATTACHED 检测触发自愈路径（与原行为兼容）。
      const __healHover = __t.pagination
        ? await inputGate(tid, frameId, selector, { ...args, force: true }, __t, debuggerMgr, false)
        : await healAwareGate(tid, frameId, selector, { timeout: args.timeout as number | undefined }, true, __t.descriptor, debuggerMgr);
      // 重绑 selector：若已自愈则改为 healed selector，下游所有引用统一用 selector。
      selector = __healHover.selector;

      // 加载 dom-resolve 模块，使 inline func 能通过 shadow 穿透解析 selector
      await loadPageSideModule(tid, frameId, "dom-resolve");
      // dialog arm:hover 操作(mouseover/mouseenter + CDP mouseMoved)可能触发同步 confirm,默认 dismiss 防冻屏。
      await armDialogPolicy(tid, frameId, "dismiss", null);
      try {
      if (__t.pagination) await validateInputPagination(tid, frameId, selector, __t.pagination);
      const res = await nativePageQuery<{
        result?: unknown;
        error?: string;
        errorCode?: string;
        extras?: Record<string, unknown>;
      } | undefined>(
        tid,
        frameId,
        DOM_HOVER_PAGE_FUNC,
        [selector, __t.pagination ?? null],
      );
      if (res?.error) mapPageError(enrichAmbiguousError(res, selector), selector);
      const hr = res?.result as
        | { cx: number; cy: number; tooltip: Record<string, string> }
        | undefined;
      // CDP 真鼠标移到元素中心:更新浏览器 hover 态,触发 CSS :hover + 原生
      // pointerover/mousemove/mouseover——合成 JS 事件无法触发 CSS :hover,纯 CSS
      // 悬停菜单/tooltip 因此永不展开(2026-06-03 act 原语白盒审计族 C,P0)。
      if (hr) {
        const { x: ox, y: oy } = await getIframeOffset(tid, frameId);
        await debuggerMgr.attach(tid);
        let point = { x: hr.cx, y: hr.cy };
        if (__t.pagination) {
          let current: { x: number; y: number } | null = null;
          try {
            const results = await chrome.scripting.executeScript({
              target: buildExecuteTarget(tid, frameId), world: "MAIN",
              func: (token: string, index: number, sel: string) => {
                const el = (window as any).__vortexPageSnapshots?.[token]?.validate?.(index, sel) as Element | null;
                if (!el) return null;
                const rect = el.getBoundingClientRect();
                return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
              },
              args: [__t.pagination.snapshotId, __t.pagination.nodeIndex, selector],
            });
            current = results[0]?.result ?? null;
          } catch (err) {
            console.warn("[vortex.dom] pagination validation failed", err);
          }
          if (!current || !getSnapshotEntry(__t.pagination.snapshotId)) throw vtxError(VtxErrorCode.STALE_SNAPSHOT, "Page changed since the snapshot was captured");
          point = current;
        }
        await debuggerMgr.sendCommand(tid, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: point.x + ox,
          y: point.y + oy,
        });
      }
      const hoverResult = { success: true, ...(hr?.tooltip ?? {}) };
      return withGateEvidence(hoverResult, __healHover);
      } finally {
        await readDialogCapturedAndDisarm(tid, frameId);
      }
    },

    [DomActions.GET_ATTRIBUTE]: async (args, tabId) => {
      const __t = resolveTarget(args);
      const selector = __t.selector;
      const attribute = args.attribute as string;
      if (!attribute) throw vtxError(VtxErrorCode.INVALID_PARAMS, "Missing required param: attribute");
      const tid = await getActiveTabId(__t.boundTabId ?? (args.tabId as number | undefined) ?? tabId);
      const frameId = __t.boundFrameId ?? (args.frameId as number | undefined);
      if (frameId != null) await ensureFrameAttached(tid, frameId);
      const res = await nativePageQuery<{ result?: unknown; error?: string } | undefined>(
        tid,
        frameId,
        (sel: string, attr: string) => {
          try {
            const el = document.querySelector(sel);
            if (!el) return { error: `Element not found: ${sel}` };
            return { result: el.getAttribute(attr) };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
          }
        },
        [selector, attribute],
      );
      if (res?.error) mapPageError(res, selector);
      return res?.result;
    },

    [DomActions.GET_SCROLL_INFO]: async (args, tabId) => {
      const __t = resolveTargetOptional(args);
      const selector = __t?.selector;
      const tid = await getActiveTabId(__t?.boundTabId ?? (args.tabId as number | undefined) ?? tabId);
      const frameId = __t?.boundFrameId ?? (args.frameId as number | undefined);
      if (frameId != null) await ensureFrameAttached(tid, frameId);
      const res = await nativePageQuery<{ result?: unknown; error?: string } | undefined>(
        tid,
        frameId,
        (sel: string | undefined) => {
          try {
            if (sel) {
              const el = document.querySelector(sel);
              if (!el) return { error: `Element not found: ${sel}` };
              return {
                result: {
                  scrollTop: el.scrollTop,
                  scrollLeft: el.scrollLeft,
                  scrollHeight: el.scrollHeight,
                  scrollWidth: el.scrollWidth,
                  clientHeight: el.clientHeight,
                  clientWidth: el.clientWidth,
                },
              };
            }
            return {
              result: {
                scrollTop: window.scrollY,
                scrollLeft: window.scrollX,
                scrollHeight: document.documentElement.scrollHeight,
                scrollWidth: document.documentElement.scrollWidth,
                clientHeight: document.documentElement.clientHeight,
                clientWidth: document.documentElement.clientWidth,
              },
            };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
          }
        },
        [selector ?? null],
      );
      if (res?.error) mapPageError(res, selector);
      return res?.result;
    },

    [DomActions.WAIT_FOR_MUTATION]: async (args, tabId) => {
      const __t = resolveTarget(args);
      const selector = __t.selector;
      const timeout = (args.timeout as number | undefined) ?? 10000;
      const tid = await getActiveTabId(__t.boundTabId ?? (args.tabId as number | undefined) ?? tabId);
      const frameId = __t.boundFrameId ?? (args.frameId as number | undefined);
      if (frameId != null) await ensureFrameAttached(tid, frameId);
      const res = await nativePageQuery<{ result?: unknown; error?: string } | undefined>(
        tid,
        frameId,
        (sel: string, timeoutMs: number) => {
          return new Promise<{ result?: unknown; error?: string }>((resolve) => {
            try {
              const el = document.querySelector(sel);
              if (!el) {
                resolve({ error: `Element not found: ${sel}` });
                return;
              }
              let settled = false;
              const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                observer.disconnect();
                resolve({ result: { mutated: false } });
              }, timeoutMs);

              const observer = new MutationObserver(() => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                observer.disconnect();
                resolve({ result: { mutated: true } });
              });

              observer.observe(el, { childList: true, subtree: true });
            } catch (err) {
              resolve({ error: err instanceof Error ? err.message : String(err) });
            }
          });
        },
        [selector, timeout],
      );
      if (res?.error) mapPageError(res, selector);
      return res?.result;
    },

    [DomActions.WAIT_SETTLED]: async (args, tabId) => {
      // selector 可选；无 selector 时监视 document.body 整棵
      const __t = resolveTargetOptional(args);
      const selector = __t?.selector;
      const quietMs = (args.quietMs as number | undefined) ?? 300;
      const timeout = (args.timeout as number | undefined) ?? 8000;
      const tid = await getActiveTabId(
        __t?.boundTabId ?? (args.tabId as number | undefined) ?? tabId,
      );
      const frameId = __t?.boundFrameId ?? (args.frameId as number | undefined);
      if (frameId != null) await ensureFrameAttached(tid, frameId);
      const res = await nativePageQuery<{ result?: unknown; error?: string } | undefined>(
        tid,
        frameId,
        (sel: string | null, quiet: number, to: number) => {
          return new Promise<{ result?: unknown; error?: string }>((resolve) => {
            try {
              const root = sel ? document.querySelector(sel) : document.body;
              if (!root) {
                resolve({ error: sel ? `Element not found: ${sel}` : "document.body not found" });
                return;
              }
              const start = Date.now();
              let settled = false;
              let quietTimer: ReturnType<typeof setTimeout> | null = null;
              let mutationsSeen = 0;

              const timeoutTimer = setTimeout(() => {
                if (settled) return;
                settled = true;
                obs.disconnect();
                if (quietTimer) clearTimeout(quietTimer);
                resolve({
                  error: `DOM did not settle within ${to}ms (${mutationsSeen} mutations observed)`,
                  // 标识 TIMEOUT，便于 handler 分类
                  // 约定：以 "DOM did not settle" 开头 → TIMEOUT
                });
              }, to);

              const startQuiet = () => {
                if (quietTimer) clearTimeout(quietTimer);
                quietTimer = setTimeout(() => {
                  if (settled) return;
                  settled = true;
                  obs.disconnect();
                  clearTimeout(timeoutTimer);
                  resolve({
                    result: {
                      settled: true,
                      waitedMs: Date.now() - start,
                      mutationsSeen,
                    },
                  });
                }, quiet);
              };

              const obs = new MutationObserver(() => {
                mutationsSeen++;
                startQuiet();
              });
              obs.observe(root, { childList: true, subtree: true, attributes: true });
              // 立即开 quiet 窗口（"已经静止"情况下直接到期 resolve）
              startQuiet();
            } catch (err) {
              resolve({ error: err instanceof Error ? err.message : String(err) });
            }
          });
        },
        [selector ?? null, quietMs, timeout],
      );
      if (res?.error) {
        const isTimeout = res.error.startsWith("DOM did not settle");
        const isNotFound =
          res.error.startsWith("Element not found:") ||
          res.error.startsWith("document.body not found");
        const code = isTimeout
          ? VtxErrorCode.TIMEOUT
          : isNotFound
            ? VtxErrorCode.ELEMENT_NOT_FOUND
            : VtxErrorCode.JS_EXECUTION_ERROR;
        throw vtxError(code, res.error, selector ? { selector } : undefined);
      }
      return res?.result;
    },

    [DomActions.COMMIT]: async (args, tabId) => {
      const kind = args.kind as CommitKind | undefined;
      const value = args.value as unknown;
      const timeout = (args.timeout as number | undefined) ?? 8000;
      if (!kind) throw vtxError(VtxErrorCode.INVALID_PARAMS, "Missing required param: kind");
      if (value == null) throw vtxError(VtxErrorCode.INVALID_PARAMS, "Missing required param: value");
      const driver = findDriver(kind);
      if (!driver) {
        const known = COMMIT_DRIVERS.map((d) => d.kind);
        throw vtxError(
          VtxErrorCode.INVALID_PARAMS,
          `No commit driver for kind=${kind}. Known: ${known.join(", ")}`,
        );
      }

      const __t = resolveTarget(args);
      const selector = __t.selector;
      const tid = await getActiveTabId(__t.boundTabId ?? (args.tabId as number | undefined) ?? tabId);
      const frameId = __t.boundFrameId ?? (args.frameId as number | undefined);
      if (frameId != null) await ensureFrameAttached(tid, frameId);

      if (driver.kind === "daterange" || driver.kind === "datetimerange") {
        const rangeOpts = {
          tid,
          frameId,
          selector,
          closestSelector: driver.closestSelector,
          isDateTime: driver.kind === "datetimerange",
          value: value as { start?: string; end?: string },
          timeout,
          debuggerMgr,
        };
        const deadline = Date.now() + timeout;
        const result = await runRangePicker(rangeOpts);
        if (result !== null) return result;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw vtxError(VtxErrorCode.COMMIT_FAILED, "Date range routing exceeded the timeout", {
            selector, extras: { stage: "resolve" },
          });
        }
        // Element Plus uses trusted CDP mouse events to update v-model.
        return await runDateRangeDriverCDP({ ...rangeOpts, timeout: remaining });
      }

      // cascader 也走 CDP：trigger 对 JS .click() 不响应，但 panel 内 node labels
      // 用 page-side .click() 可以逐级展开，混合路径省一堆 CDP 往返。
      if (driver.kind === "cascader") {
        return await runCascaderDriverCDP({
          tid,
          frameId,
          selector,
          closestSelector: driver.closestSelector,
          value: value as unknown[],
          timeout,
          debuggerMgr,
        });
      }

      // time picker：CDP 打开 panel + 三列 spinner click + 点 OK
      if (driver.kind === "time") {
        return await runTimePickerDriverCDP({
          tid,
          frameId,
          selector,
          closestSelector: driver.closestSelector,
          value: String(value),
          timeout,
          debuggerMgr,
        });
      }

      // Load page-side bundle for drivers that have been migrated out of inline func.
      if (driver.kind === "checkbox-group") {
        await loadPageSideModule(tid, frameId, "commit-checkbox-group");
      } else if (driver.kind === "select") {
        // kind="select" 是「select-like 控件」统一入口:不再独占绑定 Element Plus。
        // 同时加载 EP 专用 driver 与通用 ARIA driver,page-side 按要素结构二段路由
        // (DEF-006:Headless UI / MUI / Radix / antd / react-select 等非 EP 的
        // combobox/listbox 此前必须显式 kind="aria-select" 才能命中,代理凭直觉用
        // kind="select" 100% UNSUPPORTED_TARGET)。
        await loadPageSideModule(tid, frameId, "commit-select");
        await loadPageSideModule(tid, frameId, "commit-aria-select");
      } else if (driver.kind === "aria-select") {
        await loadPageSideModule(tid, frameId, "commit-aria-select");
      }

      // 通用 ARIA driver 的 closestSelector:kind="select" 二段路由的 EP 未命中回退用。
      const ariaClosestSelector =
        findDriver("aria-select")?.closestSelector ??
        '[role="combobox"], [aria-haspopup="listbox"], [role="listbox"]';

      const res = await nativePageQuery<{
        result?: unknown;
        error?: string;
        errorCode?: string;
        stage?: string;
        extras?: Record<string, unknown>;
      } | undefined>(
        tid,
        frameId,
        DOM_COMMIT_PAGE_FUNC,
        [selector, driver.closestSelector, ariaClosestSelector, value as never, timeout, driver.id],
      );

      if (res?.error) {
        const known = res.errorCode && res.errorCode in VtxErrorCode;
        const code = known ? (res.errorCode as VtxErrorCode) : VtxErrorCode.JS_EXECUTION_ERROR;
        const extras: Record<string, unknown> = { ...(res.extras ?? {}), driverId: driver.id };
        if (res.stage) extras.stage = res.stage;
        const enriched = enrichAmbiguousError(res, selector);
        throw vtxError(code, enriched?.error ?? res.error, { selector, extras: enriched?.extras ?? extras });
      }
      return res?.result;
    },
  });
}
