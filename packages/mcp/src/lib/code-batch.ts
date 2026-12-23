import {
  CODE_MAX_SOURCE_BYTES as MAX_SOURCE_BYTES,
  CODE_MAX_MESSAGE_BYTES as MAX_MESSAGE_BYTES,
  CODE_MAX_RESULT_BYTES as MAX_RESULT_BYTES,
  CODE_MAX_TIMEOUT_MS,
  isCodeBridgeAllowed, VtxErrorCode, vtxError, type VtxResponse,
} from "@vortex-browser/shared";
type BatchSignal = InstanceType<typeof AbortController>["signal"];
type Send = (action: string, params: Record<string, unknown>, tabId: number | undefined, signal?: BatchSignal, batchId?: string, onlyConnected?: boolean) => Promise<VtxResponse>;

type CodeEvent =
  | { type: "call"; callId: number; action: string; params: Record<string, unknown> }
  | { type: "done"; result: unknown }
  | { type: "error"; message: string; code?: string; hint?: string };

function invalid(message: string): Error { return vtxError(VtxErrorCode.INVALID_PARAMS, message); }
function checkSize(value: unknown, max: number): void {
  const encoded = JSON.stringify(value);
  if (encoded === undefined || Buffer.byteLength(encoded, "utf8") > max) throw invalid(`Sandbox message must be JSON and at most ${max} bytes`);
}
function waitFor<T>(promise: Promise<T>, signal: BatchSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", abort);
    const abort = () => { cleanup(); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => { cleanup(); resolve(value); },
      (error: unknown) => { cleanup(); reject(error); },
    );
  });
}
function eventFrom(value: unknown): CodeEvent {
  checkSize(value, MAX_RESULT_BYTES);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("Invalid sandbox event");
  const event = value as Record<string, unknown>;
  if (event.type === "call") {
    checkSize(event, MAX_MESSAGE_BYTES);
    if (!Number.isSafeInteger(event.callId) || typeof event.action !== "string" || !event.params || typeof event.params !== "object" || Array.isArray(event.params)) throw invalid("Invalid sandbox call");
    return event as CodeEvent;
  }
  if (event.type === "done" || (event.type === "error" && typeof event.message === "string")) return event as CodeEvent;
  throw invalid("Invalid sandbox event type");
}

/** The callback asks for one operation at a time; every operation is routed through the hub. */
export async function runCodeBatch(params: Record<string, unknown>, send: Send, callerSignal?: BatchSignal): Promise<unknown> {
  if (typeof params.source !== "string" || Buffer.byteLength(params.source, "utf8") > MAX_SOURCE_BYTES) throw invalid("Sandbox source is invalid or too large");
  const timeout = params.timeout === undefined ? 30_000 : params.timeout;
  if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1 || timeout > CODE_MAX_TIMEOUT_MS) throw invalid("Sandbox timeout must be between 1 and 60000ms");
  if (params.tabId !== undefined && (!Number.isInteger(params.tabId) || (params.tabId as number) <= 0)) throw invalid("Invalid target tabId");
  const input = params.input ?? null;
  checkSize(input, MAX_MESSAGE_BYTES);
  const deadline = Date.now() + timeout;
  const abort = new AbortController();
  const onCallerAbort = () => abort.abort(vtxError(VtxErrorCode.TIMEOUT, "Sandbox batch canceled; a dispatched action may still be in flight"));
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  if (callerSignal?.aborted) onCallerAbort();
  const timer = setTimeout(() => abort.abort(vtxError(VtxErrorCode.TIMEOUT, "Sandbox batch timed out; a dispatched action may still be in flight")), timeout);
  const runId = crypto.randomUUID();
  let startedRequest = false;
  let complete = false;
  try {
    abort.signal.throwIfAborted();
    startedRequest = true;
    const start = await waitFor(send("code.start", { runId, source: params.source, input, timeout, deadline }, params.tabId as number | undefined, abort.signal), abort.signal);
    if (start.error) throw vtxError(start.error.code, start.error.message, start.error.context, start.error);
    const started = start.result as { runId?: unknown; tabId?: unknown } | undefined;
    if (!started || started.runId !== runId || (!Number.isInteger(started.tabId) || (started.tabId as number) <= 0)) throw invalid("Invalid sandbox start response");
    const tabId = started.tabId as number;
    let reply: { callId: number; result?: unknown; error?: unknown } | undefined;
    for (;;) {
      abort.signal.throwIfAborted();
      const next = await waitFor(send("code.next", { runId, timeout: Math.max(1, deadline - Date.now()), ...(reply ? { reply } : {}) }, undefined, abort.signal), abort.signal);
      if (next.error) throw vtxError(next.error.code, next.error.message, next.error.context, next.error);
      const event = eventFrom(next.result);
      if (event.type === "done") { complete = true; return event.result; }
      if (event.type === "error") {
        complete = true;
        const code = Object.values(VtxErrorCode).find((candidate) => candidate === event.code) ?? VtxErrorCode.JS_EXECUTION_ERROR;
        throw vtxError(code, `Sandbox callback failed: ${event.message}`, undefined, event.hint ? { hint: event.hint } : undefined);
      }
      if (!isCodeBridgeAllowed(event.action)) throw invalid(`Sandbox bridge denied action ${event.action}`);
      if (Object.hasOwn(event.params, "tabId") || Object.hasOwn(event.params, "sessionId") || Object.hasOwn(event.params, "policyId")) throw invalid("Sandbox bridge cannot override the target tab or session");
      abort.signal.throwIfAborted();
      const result = await waitFor(send(event.action, event.params, tabId, abort.signal, runId), abort.signal);
      reply = result.error ? { callId: event.callId, error: result.error } : { callId: event.callId, result: result.result ?? null };
      checkSize(reply, MAX_RESULT_BYTES);
    }
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
    if (startedRequest && !complete) void send("code.cancel", { runId }, undefined, undefined, undefined, true).catch(() => undefined);
  }
}
