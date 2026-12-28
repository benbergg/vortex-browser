import type { ActionString, NmRequest, NmResponse } from "@vortex-browser/shared";
import {
  DEFAULT_ERROR_META,
  TABLESS_ACTIONS,
  TIMEOUT_LIVENESS_META,
  VtxError,
  VtxErrorCode,
  innerDeadlineFor,
  vtxError,
} from "@vortex-browser/shared";
import { probeLiveness, type Liveness } from "./liveness-probe.js";
import { raceTimeout, TIMED_OUT } from "./race-timeout.js";
import { ensureSnapshotHydrated } from "./snapshot-store.js";
import { assertBatchSnapshotTab, assertSnapshotRefDocument, hasSnapshotRefArgs, needsSnapshotHydration } from "./snapshot-ref-guard.js";

type Handler = (args: Record<string, unknown>, tabId?: number, request?: NmRequest, deadlineAt?: number) => Promise<unknown>;
type StrictTabRequest = NmRequest & { strictTab?: boolean };

export { TABLESS_ACTIONS };

/** 探活自身抛错时不能把 TIMEOUT 降级成 JS_EXECUTION_ERROR，归因反而更差 */
async function attributeTimeout(tabId: number | undefined, frameId?: number): Promise<Liveness> {
  // tabless action 压根没探过，唯一诚实的说法是「原因未判定」而非页面活着
  if (tabId == null) return "probe-failed";
  try {
    // 必须探被超时那个 frame:只探主 frame 会把 OOPIF 卡死误判成 page-alive
    return await probeLiveness(tabId, undefined, frameId);
  } catch {
    return "probe-failed";
  }
}

// inFlight:raceTimeout 只是不再等,handler 还在跑;tab 没了则不可能再生效
function timeoutPayload(action: string, budgetMs: number, liveness: Liveness) {
  const meta = TIMEOUT_LIVENESS_META[liveness];
  return vtxError(
    VtxErrorCode.TIMEOUT,
    `Action ${action} exceeded its ${budgetMs}ms budget`,
    { extras: { action, budgetMs, liveness, inFlight: liveness !== "tab-gone" } },
    meta,
  );
}

export interface ActionRouterOptions {
  /** Optional domain-policy guard run before the action handler (throws VtxError on denial). */
  policyGuard?: (request: NmRequest) => Promise<void>;
  batchGuard?: (request: NmRequest) => void;
}

export class ActionRouter {
  private handlers = new Map<string, Handler>();
  private readonly policyGuard?: (request: NmRequest) => Promise<void>;
  private readonly batchGuard?: (request: NmRequest) => void;

  constructor(options: ActionRouterOptions = {}) {
    this.policyGuard = options.policyGuard;
    this.batchGuard = options.batchGuard;
  }

  register(action: ActionString, handler: Handler): void {
    this.handlers.set(action, handler);
  }

  registerAll(actions: Partial<Record<ActionString, Handler>>): void {
    for (const [action, handler] of Object.entries(actions)) {
      this.register(action as ActionString, handler);
    }
  }

  async dispatch(request: NmRequest): Promise<NmResponse> {
    const handler = this.handlers.get(request.tool);
    if (!handler) {
      return {
        type: "tool_response",
        requestId: request.requestId,
        error: { code: VtxErrorCode.UNKNOWN_ACTION, message: `Unknown action: ${request.tool}` },
      };
    }

    const strictTab = (request as StrictTabRequest).strictTab === true;
    if (strictTab && request.tabId == null && !TABLESS_ACTIONS.has(request.tool)) {
      return {
        type: "tool_response",
        requestId: request.requestId,
        error: {
          code: VtxErrorCode.TAB_NOT_FOUND,
          message: `strictTab requires tabId for ${request.tool}`,
          hint: "strictTab is enabled. Provide a tabId or let the hub backfill a current tab before retrying.",
          recoverable: false,
          context: { extras: { action: request.tool, strictTab: true } },
        },
      };
    }

    // 内层预算与调用方 timeout 同源推导，防止砍掉自管超时的 handler（如 js.evaluate）
    const budgetMs = innerDeadlineFor(request.tool, request.args?.timeout as number | undefined);
    const deadlineAt = performance.now() + budgetMs;
    let stoppedAfterTimeout = false;
    const run = async (): Promise<unknown> => {
      if (request.policyId && this.policyGuard) {
        await this.policyGuard(request);
        if (stoppedAfterTimeout) return TIMED_OUT;
      }
      // 仅涉及快照的动作需要先等持久化快照 hydrate 并校验文档身份；同样占用本次动作预算。
      // 无快照参数时不进入 await，handler 仍同步进入（事件订阅类 handler 依赖这一点）。
      if (needsSnapshotHydration(request.args)) {
        await ensureSnapshotHydrated();
        if (request.batchId) assertBatchSnapshotTab(request.args, request.tabId);
        if (hasSnapshotRefArgs(request.args)) await assertSnapshotRefDocument(request.args);
        // Snapshot hydration/probing can overlap a policy or ownership update.
        if (request.policyId && this.policyGuard) await this.policyGuard(request);
        // 探针/恢复期间已超时：不再进入 handler，避免超时后隐式继续执行动作
        if (stoppedAfterTimeout) return TIMED_OUT;
      }
      if (request.batchId && request.tool !== "code.start") this.batchGuard?.(request);
      return handler(request.args, request.tabId, request, deadlineAt);
    };
    try {
      const result = await raceTimeout(run(), budgetMs);
      if (result === TIMED_OUT) {
        stoppedAfterTimeout = true;
        // 超时后才探活：正常路径零开销
        const liveness = await attributeTimeout(
          request.tabId,
          request.args?.frameId as number | undefined,
        );
        return {
          type: "tool_response",
          requestId: request.requestId,
          error: timeoutPayload(request.tool, budgetMs, liveness).toJSON(),
        };
      }
      return { type: "tool_response", requestId: request.requestId, result };
    } catch (err) {
      // VtxError 走优先通道：保留完整 payload（code + hint + recoverable + context）
      if (err instanceof VtxError) {
        return {
          type: "tool_response",
          requestId: request.requestId,
          error: err.toJSON(),
        };
      }
      // 非 VtxError 的兜底：按 message 粗粒度推断 code（legacy 兼容）
      const message = err instanceof Error ? err.message : String(err);
      const code =
        message.includes("No tab") ? VtxErrorCode.TAB_NOT_FOUND :
        message.includes("Cannot access") ? VtxErrorCode.PERMISSION_DENIED :
        VtxErrorCode.JS_EXECUTION_ERROR;
      // ERR-1:回填 DEFAULT_ERROR_META 的 hint + recoverable。原兜底只回 {code,message},
      // 丢掉了该 code 已定义的恢复指引——CLI 等不经 server 渲染层 hint 回填的消费者
      // 拿到无指引裸错。VtxError 走上面的优先通道(自身 payload),此处仅补裸 Error。
      const meta = DEFAULT_ERROR_META[code];
      return {
        type: "tool_response",
        requestId: request.requestId,
        error: {
          code,
          message,
          ...(meta?.hint ? { hint: meta.hint } : {}),
          ...(meta?.recoverable !== undefined ? { recoverable: meta.recoverable } : {}),
        },
      };
    }
  }

  getRegisteredActions(): string[] {
    return Array.from(this.handlers.keys());
  }
}
