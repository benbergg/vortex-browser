import { CODE_MAX_TIMEOUT_MS, isCodeBridgeAllowed, VtxErrorCode, vtxError, type VtxErrorPayload, type VtxRequest } from "@vortex-browser/shared";

type Lease = {
  runId: string;
  sessionId: string;
  startRequestId: string;
  expiresAt: number;
  canceled: boolean;
  browserId?: string;
  tabId?: number;
  timer: ReturnType<typeof setTimeout>;
};

/** Hub-authoritative lifecycle and scope for callback batch operations. */
export class CodeBatchLeases {
  private readonly leases = new Map<string, Lease>();
  constructor(private readonly now: () => number) {}

  start(sessionId: string, request: VtxRequest): VtxErrorPayload | undefined {
    const runId = request.params?.runId;
    const timeout = request.params?.timeout;
    const deadline = request.params?.deadline;
    if (typeof runId !== "string" || !runId || runId.length > 128 || typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1 || timeout > CODE_MAX_TIMEOUT_MS ||
        (deadline !== undefined && (typeof deadline !== "number" || !Number.isFinite(deadline) || deadline <= this.now()))) {
      return this.error("Invalid callback batch identity or timeout");
    }
    const existing = this.leases.get(runId);
    if (existing) {
      if (existing.sessionId === sessionId && existing.startRequestId === request.id && !existing.canceled && existing.expiresAt > this.now()) return;
      return this.error("Callback batch ID is unavailable");
    }
    this.create(runId, sessionId, request.id, Math.min(this.now() + timeout, typeof deadline === "number" ? deadline : Infinity), false);
  }

  cancel(sessionId: string, runId: unknown): { lease?: Lease; error?: VtxErrorPayload } {
    if (typeof runId !== "string" || !runId || runId.length > 128) return { error: this.error("Invalid callback batch ID") };
    const existing = this.leases.get(runId);
    if (existing && existing.sessionId !== sessionId) return { error: this.error("Callback batch belongs to another session") };
    const lease = existing ?? this.create(runId, sessionId, "", this.now() + CODE_MAX_TIMEOUT_MS, true);
    lease.canceled = true;
    return { lease };
  }

  bindStart(sessionId: string, request: VtxRequest, browserId: string, tabId?: number): VtxErrorPayload | undefined {
    const runId = request.params?.runId;
    const lease = typeof runId === "string" ? this.leases.get(runId) : undefined;
    if (!lease || lease.sessionId !== sessionId || lease.startRequestId !== request.id || lease.canceled || lease.expiresAt <= this.now()) return this.error("Callback batch has ended");
    if (lease.browserId && lease.browserId !== browserId) return this.error("Callback batch browser changed");
    if (tabId !== undefined && (!Number.isInteger(tabId) || tabId <= 0 || (lease.tabId !== undefined && lease.tabId !== tabId))) return this.error("Callback batch tab changed");
    lease.browserId = browserId;
    if (tabId !== undefined) lease.tabId = tabId;
  }

  validate(sessionId: string, request: VtxRequest, browserId: string | null | undefined): VtxErrorPayload | undefined {
    if (typeof request.batchId !== "string") return this.error("Callback batch ID is required");
    const lease = this.leases.get(request.batchId);
    if (!lease || lease.sessionId !== sessionId || lease.canceled || lease.expiresAt <= this.now()) return this.error("Callback batch has ended");
    if (!lease.browserId || lease.browserId !== browserId || lease.tabId === undefined || request.tabId !== lease.tabId) return this.error("Callback batch browser or tab changed");
    if (!isCodeBridgeAllowed(request.action)) return this.error(`Callback batch action ${request.action} is not allowed`);
    if (request.params && ["tabId", "sessionId", "policyId"].some((key) => Object.hasOwn(request.params!, key))) return this.error("Callback batch cannot override its scope");
  }

  cancelSession(sessionId: string): Lease[] {
    const canceled: Lease[] = [];
    for (const lease of this.leases.values()) {
      if (lease.sessionId !== sessionId || lease.canceled) continue;
      lease.canceled = true;
      canceled.push(lease);
    }
    return canceled;
  }

  get(runId: string): Lease | undefined { return this.leases.get(runId); }

  private create(runId: string, sessionId: string, startRequestId: string, expiresAt: number, canceled: boolean): Lease {
    // Retain the expired binding long enough to route a late cancel to its original browser.
    const timer = setTimeout(() => this.leases.delete(runId), Math.max(1, expiresAt - this.now()) + CODE_MAX_TIMEOUT_MS);
    timer.unref?.();
    const lease = { runId, sessionId, startRequestId, expiresAt, canceled, timer };
    this.leases.set(runId, lease);
    return lease;
  }
  private error(message: string): VtxErrorPayload { return vtxError(VtxErrorCode.INVALID_PARAMS, message).toJSON(); }
}
