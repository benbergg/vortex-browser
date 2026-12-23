import {
  CODE_MAX_SOURCE_BYTES as MAX_SOURCE_BYTES,
  CODE_MAX_MESSAGE_BYTES as MAX_MESSAGE_BYTES,
  CODE_MAX_RESULT_BYTES as MAX_RESULT_BYTES,
  CODE_MAX_TIMEOUT_MS,
  VtxErrorCode, vtxError,
} from "@vortex-browser/shared";

export interface SandboxHost {
  start(runId: string, source: string, input: unknown, onEvent: (event: unknown) => void): Promise<void>;
  reply(runId: string, reply: { callId: number; result?: unknown; error?: unknown }): void;
  close(runId: string): Promise<void>;
}

type Event =
  | { type: "call"; callId: number; action: string; params: Record<string, unknown> }
  | { type: "done"; result: unknown }
  | { type: "error"; message: string };
type Reply = { callId: number; result?: unknown; error?: unknown };
type Run = {
  sessionId: string;
  tabId: number;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  event?: Event;
  waiter?: { resolve: (event: Event) => void; reject: (error: Error) => void };
  awaitingCall?: number;
  callQueued?: boolean;
};

function invalid(message: string): Error {
  return vtxError(VtxErrorCode.INVALID_PARAMS, message);
}
function byteLength(value: unknown): number {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw invalid("Value is not JSON serializable");
  return new TextEncoder().encode(serialized).byteLength;
}
function checkSize(value: unknown, max: number): void {
  if (byteLength(value) > max) throw invalid(`Sandbox message exceeds ${max} bytes`);
}

export class CodeSandboxController {
  private readonly runs = new Map<string, Run>();
  private readonly canceledStarts = new Map<string, { sessionId: string; expiresAt: number }>();
  constructor(private readonly host: SandboxHost) {}

  async start(options: { runId: string; sessionId: string; tabId: number; source: string; input: unknown; timeout: number }): Promise<{ runId: string; tabId: number }> {
    if (!options.sessionId || !options.runId || options.runId.length > 128 || !Number.isInteger(options.tabId) || options.tabId <= 0) throw invalid("Batch requires a run ID, session and target tab");
    const canceled = this.canceledStarts.get(options.runId);
    if (canceled && canceled.expiresAt <= Date.now()) this.canceledStarts.delete(options.runId);
    if (this.runs.has(options.runId) || this.canceledStarts.has(options.runId)) throw invalid("Sandbox run ID already exists or was canceled");
    if (typeof options.source !== "string" || new TextEncoder().encode(options.source).byteLength > MAX_SOURCE_BYTES) throw invalid("Sandbox source is invalid or too large");
    if (!Number.isInteger(options.timeout) || options.timeout < 1 || options.timeout > CODE_MAX_TIMEOUT_MS) throw invalid("Sandbox timeout must be between 1 and 60000ms");
    checkSize(options.input, MAX_MESSAGE_BYTES);
    const runId = options.runId;
    const timer = setTimeout(() => this.closeInBackground(runId, vtxError(VtxErrorCode.TIMEOUT, "Sandbox batch timed out")), options.timeout);
    const run: Run = { sessionId: options.sessionId, tabId: options.tabId, expiresAt: Date.now() + options.timeout, timer };
    this.runs.set(runId, run);
    try {
      await this.host.start(runId, options.source, options.input, (event) => this.deliver(runId, event));
      if (this.runs.get(runId) !== run) {
        await this.host.close(runId);
        throw vtxError(VtxErrorCode.TIMEOUT, "Sandbox batch ended while starting");
      }
      return { runId, tabId: options.tabId };
    } catch (error) {
      await this.end(runId, error instanceof Error ? error : invalid("Sandbox startup failed"));
      throw error;
    }
  }

  assertActive(sessionId: string | undefined, runId: string | undefined, tabId: number | undefined, deadline: number | undefined): void {
    const run = runId ? this.runs.get(runId) : undefined;
    if (!run || run.sessionId !== sessionId || run.tabId !== tabId || run.expiresAt <= Date.now() || typeof deadline !== "number" || deadline <= Date.now()) {
      throw vtxError(VtxErrorCode.TIMEOUT, "Callback batch ended before the action entered its handler");
    }
  }

  async next(sessionId: string, runId: string, reply?: Reply): Promise<Event> {
    const run = this.owned(sessionId, runId);
    if (run.waiter) throw invalid("A sandbox next request is already waiting");
    if (run.awaitingCall !== undefined) {
      if (!reply || reply.callId !== run.awaitingCall) throw invalid("Sandbox reply does not match the pending call");
      checkSize(reply, MAX_RESULT_BYTES);
      run.awaitingCall = undefined;
      this.host.reply(runId, reply);
    } else if (reply) throw invalid("Sandbox has no pending call");
    const event = run.event ?? await new Promise<Event>((resolve, reject) => { run.waiter = { resolve, reject }; });
    if (this.runs.get(runId) !== run) throw invalid("Sandbox run ended before delivery");
    run.event = undefined;
    if (event.type === "call") {
      run.callQueued = false;
      run.awaitingCall = event.callId;
    }
    else await this.end(runId);
    return event;
  }

  async cancel(sessionId: string, runId: string): Promise<void> {
    const run = this.runs.get(runId);
    const canceled = this.canceledStarts.get(runId);
    if ((run && run.sessionId !== sessionId) || (canceled && canceled.sessionId !== sessionId)) throw invalid("Sandbox run not found for this session");
    const tombstone = { sessionId, expiresAt: Date.now() + CODE_MAX_TIMEOUT_MS };
    this.canceledStarts.set(runId, tombstone);
    const timer = setTimeout(() => { if (this.canceledStarts.get(runId) === tombstone) this.canceledStarts.delete(runId); }, CODE_MAX_TIMEOUT_MS);
    if (typeof timer !== "number") timer.unref?.();
    if (run) await this.end(runId, vtxError(VtxErrorCode.TIMEOUT, "Sandbox batch canceled"));
  }

  closeAll(): void {
    for (const id of this.runs.keys()) this.closeInBackground(id, vtxError(VtxErrorCode.TIMEOUT, "Sandbox connection closed"));
  }

  private owned(sessionId: string, runId: string): Run {
    const run = this.runs.get(runId);
    if (!run || run.sessionId !== sessionId) throw invalid("Sandbox run not found for this session");
    return run;
  }

  private deliver(runId: string, raw: unknown): void {
    const run = this.runs.get(runId);
    if (!run) return;
    try {
      checkSize(raw, MAX_RESULT_BYTES);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("Invalid sandbox event");
      const event = raw as Record<string, unknown>;
      if (run.callQueued || run.awaitingCall !== undefined) throw invalid("Concurrent sandbox calls are not supported");
      if (event.type === "call") {
        checkSize(event, MAX_MESSAGE_BYTES);
        if (!Number.isSafeInteger(event.callId) || typeof event.action !== "string" || !event.params || typeof event.params !== "object" || Array.isArray(event.params)) throw invalid("Invalid sandbox call");
        if (run.event) throw invalid("Concurrent sandbox calls are not supported");
        run.callQueued = true;
      } else if (event.type !== "done" && !(event.type === "error" && typeof event.message === "string")) {
        throw invalid("Invalid sandbox event type");
      }
      if (run.waiter) {
        const waiter = run.waiter;
        run.waiter = undefined;
        waiter.resolve(event as Event);
      } else if (!run.event) run.event = event as Event;
      else throw invalid("Sandbox event queue is full");
    } catch (error) {
      this.closeInBackground(runId, error instanceof Error ? error : invalid("Invalid sandbox event"));
    }
  }

  private closeInBackground(runId: string, error: Error): void {
    void this.end(runId, error).catch((closeError: unknown) => console.error("[vortex] sandbox cleanup failed", closeError));
  }

  private async end(runId: string, error?: Error): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) return;
    this.runs.delete(runId);
    clearTimeout(run.timer);
    if (run.waiter) run.waiter.reject(error ?? invalid("Sandbox run ended"));
    await this.host.close(runId);
  }
}
