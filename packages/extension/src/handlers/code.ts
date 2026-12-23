import { VtxErrorCode, vtxError } from "@vortex-browser/shared";
import type { ActionRouter } from "../lib/router.js";
import { CodeSandboxController } from "../lib/code-sandbox-controller.js";

export function registerCodeHandlers(router: ActionRouter, controller: CodeSandboxController): void {
  router.register("code.start", async (args, tabId, request) => {
    if (typeof args.runId !== "string" || typeof args.source !== "string" || typeof request?.sessionId !== "string" || typeof tabId !== "number" ||
        request.batchId !== args.runId || typeof request.batchDeadline !== "number") {
      throw vtxError(VtxErrorCode.INVALID_PARAMS, "Sandbox batch requires source, session and target tab");
    }
    const requestedTimeout = typeof args.timeout === "number" ? args.timeout : 30_000;
    const remaining = request.batchDeadline - Date.now();
    if (remaining <= 0) throw vtxError(VtxErrorCode.TIMEOUT, "Callback batch expired before sandbox startup");
    return controller.start({
      runId: args.runId,
      source: args.source,
      input: args.input ?? null,
      timeout: Math.min(requestedTimeout, remaining),
      sessionId: request.sessionId,
      tabId,
    });
  });
  router.register("code.next", async (args, _tabId, request) => {
    if (typeof args.runId !== "string" || typeof request?.sessionId !== "string") {
      throw vtxError(VtxErrorCode.INVALID_PARAMS, "Sandbox next requires runId and session");
    }
    const reply = args.reply;
    if (reply !== undefined && (!reply || typeof reply !== "object" || Array.isArray(reply) || !Number.isSafeInteger((reply as { callId?: unknown }).callId))) {
      throw vtxError(VtxErrorCode.INVALID_PARAMS, "Sandbox reply must include a callId");
    }
    return controller.next(request.sessionId, args.runId, reply as { callId: number; result?: unknown; error?: unknown } | undefined);
  });
  router.register("code.cancel", async (args, _tabId, request) => {
    if (typeof args.runId !== "string" || typeof request?.sessionId !== "string") {
      throw vtxError(VtxErrorCode.INVALID_PARAMS, "Sandbox cancel requires runId and session");
    }
    await controller.cancel(request.sessionId, args.runId);
    return { canceled: true };
  });
}
