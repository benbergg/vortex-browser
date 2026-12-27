/**
 * Author: qingwa
 * Description: Routes hub requests, pending failures, browser recovery, and events.
 */
import {
  clampHubTimeout,
  CODE_BATCH_EXTENSION_CAPABILITY,
  CODE_BATCH_SERVER_CAPABILITY,
  hubDeadlineFor,
  negotiateWireCompatibility,
  normalizeDomainPolicy,
  VtxErrorCode,
  VtxEventType,
  TABLESS_ACTIONS,
  vtxError,
  type DomainPolicyInput,
  type NormalizedDomainPolicy,
  type VtxAgentCommand,
  type VtxAgentResult,
  type VtxErrorPayload,
  type VtxEvent,
  type VtxFrameFromAgent,
  type VtxPolicyAck,
  type VtxRequest,
  type VtxResponse,
} from "@vortex-browser/shared";
import {
  allocate,
  type BrowserEntry,
  BrowserRegistry,
  type SessionEntry,
  type RequestSource,
  type QueuedRequest,
  SessionRegistry,
} from "./registry.js";
import { matchBrowser, noBrowserHint, noBrowserMessage } from "./browser-match.js";
import { OUTCOME_UNKNOWN_HINT, PROBE_TIMEOUT_HINT, RPC_TIMEOUT_HINT } from "./error-hints.js";
import { BROWSER_CONTROL_ACTIONS, listBrowsers } from "./browser-control.js";
import { PendingTable, type HubPending } from "./pending.js";
import { CodeBatchLeases } from "./code-batch-leases.js";
import { prepareRequestWithState, shouldBecomeCurrentAfterCreate } from "./tab-ownership.js";
import {
  DOMAIN_POLICY_ACTIONS,
  DOMAIN_POLICY_EXEMPT_ACTIONS,
  domainPolicyBlockedPayload,
  domainPolicyUnavailablePayload,
  domainPolicySyncFailedPayload,
  evaluateCurrentTabUrl,
  evaluateDestinationUrl,
  hostnameOf,
  isTabAllowedForPolicy,
} from "./domain-policy-gate.js";
import {
  buildPolicySync,
  hasPolicyCapability,
  normalizedPolicyDisplay,
  policySyncFingerprint,
} from "./domain-policy-sync.js";
import {
  browserWireIncompatible,
  clientWireIncompatible,
  HUB_WIRE_RANGE,
  isBrowserWireCompatible,
} from "./wire-gate.js";

export const REQUEST_TIMEOUT_MS = 30_000;
export const REBIND_GRACE_MS = 15_000;

class DispatchRejected extends Error {}
class CreationUnknown extends Error {
  constructor(readonly timedOut: boolean) { super("标签创建结果未知"); }
}

interface InternalPending {
  browserId: string;
  sessionId: string;
  tabId?: number;
  resolve: (response: VtxResponse) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

interface AgentCommandPending {
  browserId: string;
  resolve: (result: VtxAgentResult) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

class InternalRequestTimeoutError extends Error {
  constructor(action: string) {
    super(`Internal request ${action} timed out`);
    this.name = "InternalRequestTimeoutError";
  }
}

export interface RouterOptions {
  sessions: SessionRegistry;
  browsers: BrowserRegistry;
  pending?: PendingTable;
  now?: () => number;
  requestTimeoutMs?: number;
  hubEpoch?: string;
  onWarn?: (message: string, details: object) => void;
  sendToSession: (sessionId: string, frame: object) => void;
  sendToBrowser: (browserId: string, frame: object) => boolean;
}

interface PolicyWaiter {
  resolve: () => void;
  reject: (error: VtxErrorPayload) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface LostBrowser {
  entry: BrowserEntry;
  expiresAt: number;
}

export class HubRouter {
  readonly pending: PendingTable;
  private readonly sessions: SessionRegistry;
  private readonly browsers: BrowserRegistry;
  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private readonly requestTimeoutExplicit: boolean;
  private readonly hubEpoch: string;
  private domainPolicyCounter = 0;
  private readonly policyWaiters = new Map<string, Set<PolicyWaiter>>();
  private readonly activationTransfers = new Set<string>();
  // Browser agents can reconnect without restarting the extension or its DNR state.
  private readonly policyRevisions = new Map<string, number>();
  private readonly onWarn: NonNullable<RouterOptions["onWarn"]>;
  private readonly sendToSession: RouterOptions["sendToSession"];
  private readonly sendToBrowser: RouterOptions["sendToBrowser"];
  private readonly lostBrowsers = new Map<string, LostBrowser>();
  private readonly codeBatchLeases: CodeBatchLeases;
  private readonly internalPending = new Map<string, InternalPending>();
  private readonly agentCommandPending = new Map<string, AgentCommandPending>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private requestCounter = 0;
  private internalRequestCounter = 0;
  private agentCommandCounter = 0;
  private acceptingRequests = true;
  private shutdownPromise: Promise<void> | undefined;

  constructor(options: RouterOptions) {
    this.sessions = options.sessions;
    this.browsers = options.browsers;
    this.pending = options.pending ?? new PendingTable();
    this.now = options.now ?? Date.now;
    this.codeBatchLeases = new CodeBatchLeases(this.now);
    // 与"回落到常量"分开记,否则 0 这个 kill switch 无法与缺省值区分
    this.requestTimeoutExplicit = options.requestTimeoutMs != null;
    this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.hubEpoch = options.hubEpoch ?? "hub-epoch-0";
    this.onWarn = options.onWarn ?? ((message, details) => {
      console.warn(`[hub] ${message}`, details);
    });
    this.sendToSession = options.sendToSession;
    this.sendToBrowser = options.sendToBrowser;
  }

  private sourceCurrent(source?: RequestSource): boolean {
    if (!source) return true; // Batch requests use their lease.
    const { session } = source;
    return this.sessions.get(session.sessionId) === session &&
      (source.ws === null ? session.sink === source.sink : session.ws === source.ws);
  }

  handleRequest(sessionId: string, request: VtxRequest, ws: SessionEntry["ws"], queued?: QueuedRequest): void {
    if (!this.acceptingRequests) {
      const session = this.sessions.get(sessionId);
      if (session) {
        this.sendResponse(sessionId, request, session.browserId ?? "", {
          error: this.error(VtxErrorCode.TIMEOUT, "Hub is shutting down"),
        });
      }
      return;
    }
    const session = this.sessions.get(sessionId);
    if (session) {
      const verdict = negotiateWireCompatibility(HUB_WIRE_RANGE, session.wireVersion);
      if (verdict !== "compatible") {
        this.sendResponse(sessionId, request, session.browserId ?? "", {
          error: clientWireIncompatible(session.wireVersion, verdict, "client"),
        });
        return;
      }
    }
    if (request.action === "code.start") {
      const error = this.codeBatchLeases.start(sessionId, request);
      if (error) { this.sendResponse(sessionId, request, session?.browserId ?? "", { error }); return; }
    } else if (request.action === "code.cancel") {
      const { lease, error } = this.codeBatchLeases.cancel(sessionId, request.params?.runId);
      if (error) { this.sendResponse(sessionId, request, session?.browserId ?? "", { error }); return; }
      if (lease?.browserId) this.sendToBrowser(lease.browserId, {
        type: "batch-cancel", runId: lease.runId, sessionId, expiresAt: lease.expiresAt,
      });
    }
    if (request.batchId !== undefined) {
      const error = this.codeBatchLeases.validate(sessionId, request, session?.browserId);
      if (error) { this.sendResponse(sessionId, request, session?.browserId ?? "", { error }); return; }
    }
    if (DOMAIN_POLICY_ACTIONS.has(request.action)) {
      this.handleDomainPolicyControl(sessionId, request);
      return;
    }
    if (BROWSER_CONTROL_ACTIONS.has(request.action)) {
      this.handleBrowserControl(sessionId, request);
      return;
    }
    if (!session) return;
    const source = request.batchId !== undefined || request.action.startsWith("code.") ? undefined :
      queued?.source ?? (ws ? { session, ws } : { session, ws, sink: session.sink });
    void this.track(this.forwardRequest(sessionId, request, source, queued?.retryCount, queued?.deadline));
  }

  private handleDomainPolicyControl(sessionId: string, request: VtxRequest): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (request.action === "domainPolicy.get") {
      const browser = session.browserId ? this.browsers.get(session.browserId) : undefined;
      this.sendResponse(sessionId, request, session.browserId ?? "", {
        result: {
          ...this.policyResult(session),
          policySync: browser ? {
            revision: browser.policySyncRevision ?? 0,
            ackRevision: browser.policyAckRevision ?? 0,
            error: browser.policySyncError ?? null,
          } : null,
        },
      });
      return;
    }
    const params = request.params;
    if (!params || !Object.prototype.hasOwnProperty.call(params, "policy") || params.policy === undefined) {
      this.sendResponse(sessionId, request, session.browserId ?? "", {
        error: this.error(
          VtxErrorCode.INVALID_PARAMS,
          "domainPolicy.set requires a policy argument (pass null to clear, or {allowedDomains, blockedDomains})",
        ),
      });
      return;
    }
    let normalized: NormalizedDomainPolicy | null;
    try {
      normalized = normalizeDomainPolicy(params.policy as DomainPolicyInput | null);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.sendResponse(sessionId, request, session.browserId ?? "", {
        error: this.error(VtxErrorCode.INVALID_PARAMS, `Invalid domain policy: ${message}`),
      });
      return;
    }
    if (normalized !== null) {
      const boundBrowser = session.browserId ? this.browsers.get(session.browserId) : undefined;
      if (boundBrowser && !hasPolicyCapability(boundBrowser)) {
        this.sendResponse(sessionId, request, boundBrowser.browserId, {
          error: domainPolicyUnavailablePayload({
            action: request.action,
            reason: "missing-capability",
            message: "Bound browser does not advertise the domain-policy capability; update and reload the extension before enabling a policy",
          }),
        });
        return;
      }
    }
    if (normalized === null) {
      session.domainPolicy = null;
      session.policyId = null;
    } else {
      session.domainPolicy = normalized;
      session.policyId = `pol-${++this.domainPolicyCounter}-${Math.random().toString(36).slice(2, 8)}`;
    }
    this.syncPoliciesForSession(sessionId);
    this.sendResponse(sessionId, request, session.browserId ?? "", {
      result: this.policyResult(session),
    });
  }

  private policyResult(session: SessionEntry): {
    policyId: string | null;
    allowedDomains: string[];
    blockedDomains: string[];
  } {
    const display = normalizedPolicyDisplay(session.domainPolicy);
    return {
      policyId: session.policyId,
      allowedDomains: display.allowedDomains,
      blockedDomains: display.blockedDomains,
    };
  }

  private handleBrowserControl(sessionId: string, request: VtxRequest): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (request.action === "browser.list") {
      this.sendResponse(sessionId, request, session.browserId ?? "", {
        result: listBrowsers(this.browsers, session),
      });
      return;
    }
    const pref = String((request.params as { browser?: unknown } | undefined)?.browser ?? "").trim();
    if (!pref) {
      this.sendResponse(sessionId, request, session.browserId ?? "", {
        error: this.error(VtxErrorCode.INVALID_PARAMS, "browser is required"),
      });
      return;
    }
    session.browserPref = pref;
    const matched = matchBrowser(pref, this.browsers);
    if (!matched) {
      this.clearSessionBinding(session);
      session.browserId = null;
      session.lastBrowserId = null;
      session.rebindUntil = 0;
      this.sendResponse(sessionId, request, "", {
        error: this.error(
          VtxErrorCode.EXTENSION_NOT_CONNECTED,
          noBrowserMessage(pref, this.browsers),
          noBrowserHint(pref, this.browsers),
        ),
      });
      return;
    }
    if (!isBrowserWireCompatible(matched)) {
      this.sendResponse(sessionId, request, matched.browserId, {
        error: browserWireIncompatible(matched),
      });
      return;
    }
    this.rebindSession(session, matched.browserId);
    this.sendResponse(sessionId, request, matched.browserId, {
      result: { current: matched.label, switched: true, online: matched.nmConnected },
    });
  }

  sendAgentCommand(
    browserId: string,
    command: VtxAgentCommand["command"],
    reason?: string,
  ): Promise<VtxAgentResult> {
    if (!this.acceptingRequests) return Promise.reject(new Error("Hub is shutting down"));
    if (!this.browsers.get(browserId)?.ws) {
      return Promise.reject(new Error("Browser agent is unavailable"));
    }
    if (this.requestTimeoutMs <= 0) {
      return Promise.reject(new Error(`Agent command ${command} timed out`));
    }

    const id = `agent-command-${++this.agentCommandCounter}`;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.agentCommandPending.delete(id);
        reject(new Error(`Agent command ${command} timed out`));
      }, this.requestTimeoutMs);
      this.agentCommandPending.set(id, { browserId, resolve, reject, timeout });
      try {
        const sent = this.sendToBrowser(browserId, {
          type: "agent-command",
          id,
          command,
          ...(reason !== undefined ? { reason } : {}),
        } satisfies VtxAgentCommand);
        if (!sent) {
          this.agentCommandPending.delete(id);
          clearTimeout(timeout);
          reject(new Error("Browser agent is unavailable"));
        }
      } catch (error: unknown) {
        this.agentCommandPending.delete(id);
        clearTimeout(timeout);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  beginShutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.acceptingRequests = false;
    const error = this.error(VtxErrorCode.TIMEOUT, "Hub is shutting down");
    for (const session of this.sessions.values()) {
      this.failQueued(session, error);
      for (const { request } of session.buffer.splice(0)) {
        this.sendResponse(session.sessionId, request, session.browserId ?? "", { error });
      }
    }
    this.failAllInternal(new InternalRequestTimeoutError("hub shutdown"));
    this.failAllAgentCommands(new Error("Hub is shutting down"));
    this.shutdownPromise = this.waitForInFlight();
    return this.shutdownPromise;
  }

  private async forwardRequest(
    sessionId: string,
    request: VtxRequest,
    source: RequestSource | undefined,
    retryCount = 0,
    // 显式值(caller timeoutMs / 部署方 requestTimeoutMs,含 0)一律照办
    deadline = this.now() +
      clampHubTimeout(
        request.timeoutMs,
        this.hubFallbackMs(request.action, request.params?.timeout as number | undefined),
      ),
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (request.batchId !== undefined) {
      const error = this.codeBatchLeases.validate(sessionId, request, session.browserId);
      if (error) { this.sendResponse(sessionId, request, session.browserId ?? "", { error }); return; }
    }
    const initialPolicyId = session.policyId;
    // Extension handlers may use args.tabId before the transport tabId. Under a
    // policy resolve that same target before tab lookup and prohibit conflicts.
    if (session.domainPolicy && !TABLESS_ACTIONS.has(request.action) && typeof request.params?.tabId === "number") {
      if (request.tabId !== undefined && request.tabId !== request.params.tabId) {
        this.sendResponse(sessionId, request, session.browserId ?? "", {
          error: this.error(VtxErrorCode.INVALID_PARAMS, "Conflicting tabId values in request and parameters"),
        });
        return;
      }
      request = { ...request, tabId: request.params.tabId };
    }
    if (!this.acceptingRequests) {
      this.sendResponse(sessionId, request, session.browserId ?? "", {
        error: this.error(VtxErrorCode.TIMEOUT, "Hub is shutting down"),
      });
      return;
    }
    const queue = (target: string | null) => this.bufferOrFail(session, request, source, target, deadline, retryCount);
    const browserId = this.ensureBrowser(session, request, queue);
    if (!browserId) return;
    if (request.action === "code.start") {
      const error = this.codeBatchLeases.bindStart(sessionId, request, browserId);
      if (error) { this.sendResponse(sessionId, request, browserId, { error }); return; }
    }
    const browser = this.browsers.get(browserId);
    if (browser && (request.action === "code.start" || request.batchId !== undefined) &&
        (!browser.capabilities?.has(CODE_BATCH_EXTENSION_CAPABILITY) || !browser.capabilities?.has(CODE_BATCH_SERVER_CAPABILITY))) {
      this.sendResponse(sessionId, request, browserId, {
        error: this.error(VtxErrorCode.WIRE_VERSION_INCOMPATIBLE, "Callback batches require compatible server and extension capabilities"),
      });
      return;
    }
    if (browser && !isBrowserWireCompatible(browser)) {
      this.sendResponse(sessionId, request, browserId, { error: browserWireIncompatible(browser) });
      return;
    }
    if (!browser?.ws) {
      queue(browserId);
      return;
    }
    if (!TABLESS_ACTIONS.has(request.action) && typeof request.params?.tabId === "number") {
      const parameterTabId = request.params.tabId;
      const ownerId = browser.tabOwner.get(parameterTabId);
      const guarded = (ownerId && this.sessions.get(ownerId)?.domainPolicy != null) ||
        browser.policyCleanupTabs?.has(parameterTabId);
      if (guarded) {
        if (request.tabId !== undefined && request.tabId !== parameterTabId) {
          this.sendResponse(sessionId, request, browserId, {
            error: this.error(VtxErrorCode.INVALID_PARAMS, "Conflicting tabId values in request and parameters"),
          });
          return;
        }
        request = { ...request, tabId: parameterTabId };
      }
    }
    if (session.domainPolicy && (request.action === "page.navigate" || request.action === "tab.create") &&
        typeof request.params?.url === "string") {
      const reason = evaluateDestinationUrl(request.params.url, session.domainPolicy);
      if (reason) {
        this.sendResponse(sessionId, request, browserId, {
          error: domainPolicyBlockedPayload({ policyId: session.policyId, action: request.action, url: request.params.url, reason }),
        });
        return;
      }
    }
    const requestedTabId = TABLESS_ACTIONS.has(request.action) ? undefined
      : request.action === "tab.activate" && typeof request.params?.tabId === "number"
        ? request.params.tabId : this.requestTabId(request);
    if (requestedTabId !== undefined && this.activationTransfers.has(`${browserId}:${requestedTabId}`)) {
      this.sendResponse(sessionId, request, browserId, {
        error: domainPolicyUnavailablePayload({ action: request.action, reason: "sync-failed", message: "Tab policy ownership transfer is in progress" }),
      });
      return;
    }
    if (requestedTabId !== undefined && browser.policyCleanupTabs?.has(requestedTabId)) {
      const cleanupRevision = browser.policyCleanupTabs.get(requestedTabId)!;
      const cleanupError = browser.policySyncError
        ? domainPolicySyncFailedPayload(request.action, browser.policySyncError)
        : !Number.isFinite(cleanupRevision)
          ? domainPolicyUnavailablePayload({ action: request.action, reason: "sync-timeout" })
          : await this.waitForPolicyAck(browser, request.action, deadline);
      if (!this.sourceCurrent(source)) return;
      if (cleanupError) {
        this.sendResponse(sessionId, request, browserId, { error: cleanupError });
        return;
      }
    }
    const policyReadyError = session.domainPolicy && session.policyId
      ? await this.ensurePolicyReadyForRequest(session, browser, request.action, deadline)
      : null;
    if (!this.sourceCurrent(source)) return;
    if (policyReadyError) {
      if (!this.acceptingRequests) {
        if (this.sessions.has(sessionId)) {
          this.sendResponse(sessionId, request, browserId, {
            error: this.error(VtxErrorCode.TIMEOUT, "Hub is shutting down"),
          });
        }
        return;
      }
      if (!this.sessions.has(sessionId)) return;
      if (!this.isBoundToBrowser(session, browserId, browser)) {
        this.failBindingMismatch(sessionId, browserId, request);
        return;
      }
      this.sendResponse(sessionId, request, browserId, { error: policyReadyError });
      return;
    }

    if (session.domainPolicy && request.action === "tab.create" &&
        typeof request.params?.url === "string" && request.params.url !== "about:blank") {
      await this.createPolicyTab(session, browser, request, initialPolicyId, deadline, source);
      return;
    }

    let prepared: VtxRequest = request;
    let needsTabResolution = false;
    let tabIdBackfilledByHub = false;
    try {
      const preparation = await prepareRequestWithState(
        session,
        browser,
        request,
        async (internalRequest) => {
          const creating = internalRequest.action === "tab.create";
          if (creating && (!this.sourceCurrent(source) || !this.isBoundToBrowser(session, browserId, browser) ||
              session.policyId !== initialPolicyId || !this.acceptingRequests || deadline <= this.now())) {
            throw new DispatchRejected("标签创建未派发");
          }
          try {
            return await this.callBrowser(browserId, sessionId, internalRequest, deadline - this.now());
          } catch (error) {
            if (!creating || error instanceof DispatchRejected) throw error;
            throw new CreationUnknown(error instanceof InternalRequestTimeoutError);
          }
        },
        (error) => error instanceof InternalRequestTimeoutError && deadline > this.now(),
        () => this.sourceCurrent(source) && this.acceptingRequests && deadline > this.now() &&
          session.policyId === initialPolicyId && this.isBoundToBrowser(session, browserId, browser),
        (tab) => isTabAllowedForPolicy(tab.url, session.domainPolicy),
      );
      if (!this.sourceCurrent(source)) return;
      prepared = preparation.request;
      needsTabResolution = preparation.needsTabResolution;
      tabIdBackfilledByHub = preparation.tabIdBackfilledByHub;
    } catch (error: unknown) {
      if (!this.sourceCurrent(source)) return;
      if (error instanceof CreationUnknown || error instanceof DispatchRejected) {
        const timedOut = error instanceof CreationUnknown ? error.timedOut : deadline <= this.now();
        const hint = error instanceof CreationUnknown ? OUTCOME_UNKNOWN_HINT : "请检查原浏览器连接和会话状态。";
        this.sendResponse(sessionId, request, browserId, {
          error: this.error(timedOut ? VtxErrorCode.TIMEOUT : VtxErrorCode.EXTENSION_NOT_CONNECTED,
            `${error.message}，主操作未派发。${hint}`, hint),
        });
        return;
      }
      if (!this.acceptingRequests) {
        if (this.sessions.has(sessionId)) {
          this.sendResponse(sessionId, request, browserId, {
            error: this.error(VtxErrorCode.TIMEOUT, "Hub is shutting down"),
          });
        }
        return;
      }
      if (!this.sessions.has(sessionId)) return;
      if (!this.browsers.get(browserId)?.ws) {
        if (session.browserId === null && session.lastBrowserId === browserId) {
          queue(browserId);
          return;
        }
        this.failBindingMismatch(sessionId, browserId, request);
        return;
      }
      if (!this.isBoundToBrowser(session, browserId, browser)) {
        this.failBindingMismatch(sessionId, browserId, request);
        return;
      }
      this.failTabResolution(sessionId, browserId, request, error);
      return;
    }
    if (!this.isBoundToBrowser(session, browserId, browser)) {
      this.failBindingMismatch(sessionId, browserId, request);
      return;
    }
    if (!this.acceptingRequests) {
      if (this.sessions.has(sessionId)) {
        this.sendResponse(sessionId, request, browserId, {
          error: this.error(VtxErrorCode.TIMEOUT, "Hub is shutting down"),
        });
      }
      return;
    }
    if (needsTabResolution && deadline <= this.now()) {
      if (!this.sessions.has(sessionId)) return;
      this.failTabResolution(
        sessionId,
        browserId,
        request,
        new InternalRequestTimeoutError(request.action),
      );
      return;
    }
    if (deadline <= this.now()) {
      if (!this.sessions.has(sessionId)) return;
      this.sendResponse(sessionId, request, browserId, {
        error: this.error(VtxErrorCode.TIMEOUT, `Request ${request.action} timed out，未派发`, PROBE_TIMEOUT_HINT),
      });
      return;
    }
    const resolvedTabId = TABLESS_ACTIONS.has(prepared.action) ? undefined : this.requestTabId(prepared);
    if (resolvedTabId !== undefined && browser.policyCleanupTabs?.has(resolvedTabId)) {
      const revision = browser.policyCleanupTabs.get(resolvedTabId)!;
      const error = browser.policySyncError
        ? domainPolicySyncFailedPayload(request.action, browser.policySyncError)
        : !Number.isFinite(revision)
          ? domainPolicyUnavailablePayload({ action: request.action, reason: "sync-timeout" })
          : await this.waitForPolicyAck(browser, request.action, deadline);
      if (!this.sourceCurrent(source)) return;
      if (error) {
        this.sendResponse(sessionId, request, browserId, { error });
        return;
      }
    }
    const policyGateError = session.domainPolicy && session.policyId
      ? await this.enforceTabPolicy(session, browser, prepared, deadline)
      : null;
    if (!this.sourceCurrent(source)) return;
    if (session.policyId !== initialPolicyId) {
      this.sendResponse(sessionId, request, browserId, {
        error: this.error(VtxErrorCode.DOMAIN_POLICY_BLOCKED, "Session domain policy changed while preparing the action; retry with the current policy"),
      });
      return;
    }
    if (policyGateError) {
      if (!this.acceptingRequests) {
        if (this.sessions.has(sessionId)) {
          this.sendResponse(sessionId, request, browserId, {
            error: this.error(VtxErrorCode.TIMEOUT, "Hub is shutting down"),
          });
        }
        return;
      }
      if (!this.sessions.has(sessionId)) return;
      if (!this.isBoundToBrowser(session, browserId, browser)) {
        this.failBindingMismatch(sessionId, browserId, request);
        return;
      }
      if (deadline <= this.now()) {
        this.sendResponse(sessionId, request, browserId, {
          error: this.error(VtxErrorCode.TIMEOUT, `Request ${request.action} timed out，未派发`, PROBE_TIMEOUT_HINT),
        });
        return;
      }
      this.sendResponse(sessionId, request, browserId, { error: policyGateError });
      return;
    }
    if (prepared.strictTab === undefined && session.strictTab) {
      prepared = { ...prepared, strictTab: true };
    }
    const activationTabId = request.action === "tab.activate" ? this.requestTabId(request) : undefined;
    const transferTabId = TABLESS_ACTIONS.has(request.action) ? undefined : activationTabId ?? request.tabId;
    const actualTabId = TABLESS_ACTIONS.has(request.action) ? undefined : activationTabId ?? prepared.tabId;
    if (actualTabId !== undefined && this.activationTransfers.has(`${browserId}:${actualTabId}`)) {
      this.sendResponse(sessionId, request, browserId, {
        error: domainPolicyUnavailablePayload({ action: request.action, reason: "sync-failed", message: "Tab policy ownership transfer is in progress" }),
      });
      return;
    }
    const previousOwnerId = transferTabId != null ? browser.tabOwner.get(transferTabId) : undefined;
    const previousOwner = previousOwnerId ? this.sessions.get(previousOwnerId) : undefined;
    const removesPreviousPolicy = previousOwnerId !== undefined && previousOwnerId !== sessionId &&
      previousOwner?.domainPolicy != null;
    if (removesPreviousPolicy && transferTabId !== undefined && previousOwnerId &&
        (this.pending.hasPendingForTab(browserId, previousOwnerId, transferTabId) ||
          [...this.internalPending.values()].some((item) =>
            item.browserId === browserId && item.sessionId === previousOwnerId && item.tabId === transferTabId))) {
      this.sendResponse(sessionId, request, browserId, {
        error: domainPolicyUnavailablePayload({ action: request.action, reason: "sync-failed", message: "Cannot transfer a protected tab while its owner's action is in flight" }),
      });
      return;
    }
    let finishActivationTransfer: ((restore: boolean) => void) | undefined;
    if (activationTabId !== undefined && removesPreviousPolicy && previousOwner) {
      const key = `${browserId}:${activationTabId}`;
      if (this.activationTransfers.has(key)) {
        this.sendResponse(sessionId, request, browserId, {
          error: domainPolicyUnavailablePayload({ action: request.action, reason: "sync-failed", message: "Tab policy ownership transfer is in progress" }),
        });
        return;
      }
      this.activationTransfers.add(key);
      const oldCurrent = previousOwner.currentTabId;
      this.claimTab(session, browser, activationTabId, false);
      finishActivationTransfer = (restore) => {
        this.activationTransfers.delete(key);
        if (restore && browser.tabOwner.get(activationTabId) === sessionId &&
            this.sessions.get(previousOwner.sessionId) === previousOwner &&
            this.browsers.get(browserId) === browser) {
          session.ownedTabs.delete(activationTabId);
          browser.tabOwner.set(activationTabId, previousOwner.sessionId);
          previousOwner.ownedTabs.add(activationTabId);
          if (oldCurrent === activationTabId && previousOwner.currentTabId === null) {
            previousOwner.currentTabId = activationTabId;
          }
          this.syncPoliciesForBrowser(browserId);
        }
      };
    } else if (!TABLESS_ACTIONS.has(request.action) && request.tabId != null) {
      this.adoptExplicitTab(session, browser, request.tabId);
    }
    if (removesPreviousPolicy && transferTabId != null) {
      (browser.policyCleanupTabs ??= new Map()).set(transferTabId, Number.POSITIVE_INFINITY);
    }
    // A tab transferred from a protected session must lose its old DNR rules before
    // an unprotected session can use it too.
    let syncedError: VtxErrorPayload | null = null;
    if (session.domainPolicy && session.policyId) {
      const sent = this.syncPoliciesForBrowser(browserId);
      if (sent && removesPreviousPolicy && transferTabId != null) {
        browser.policyCleanupTabs?.set(transferTabId, browser.policySyncRevision ?? 0);
      }
      syncedError = await this.ensurePolicyReadyForRequest(session, browser, prepared.action, deadline);
    } else if (removesPreviousPolicy) {
      if (!this.syncPoliciesForBrowser(browserId)) {
        syncedError = domainPolicyUnavailablePayload({ action: prepared.action, reason: "sync-timeout" });
      } else {
        if (transferTabId != null) browser.policyCleanupTabs?.set(transferTabId, browser.policySyncRevision ?? 0);
        syncedError = await this.waitForPolicyAck(browser, prepared.action, deadline);
      }
    }
    if (!this.sourceCurrent(source)) {
      finishActivationTransfer?.(true);
      return;
    }
    if (syncedError) {
      finishActivationTransfer?.(true);
      if (!this.acceptingRequests) {
        if (this.sessions.has(sessionId)) {
          this.sendResponse(sessionId, request, browserId, {
            error: this.error(VtxErrorCode.TIMEOUT, "Hub is shutting down"),
          });
        }
        return;
      }
      if (!this.sessions.has(sessionId)) return;
      if (!this.isBoundToBrowser(session, browserId, browser)) {
        this.failBindingMismatch(sessionId, browserId, request);
        return;
      }
      if (deadline <= this.now()) {
        this.sendResponse(sessionId, request, browserId, {
          error: this.error(VtxErrorCode.TIMEOUT, `Request ${prepared.action} timed out，未派发`, PROBE_TIMEOUT_HINT),
        });
        return;
      }
      this.sendResponse(sessionId, request, browserId, { error: syncedError });
      return;
    }

    if (!this.sessions.has(sessionId) || !this.isBoundToBrowser(session, browserId, browser)) {
      finishActivationTransfer?.(true);
      if (this.sessions.has(sessionId)) this.failBindingMismatch(sessionId, browserId, request);
      return;
    }
    if (!finishActivationTransfer && actualTabId !== undefined && this.activationTransfers.has(`${browserId}:${actualTabId}`)) {
      this.sendResponse(sessionId, request, browserId, {
        error: domainPolicyUnavailablePayload({ action: request.action, reason: "sync-failed", message: "Tab policy ownership transfer is in progress" }),
      });
      return;
    }
    if (session.domainPolicy && actualTabId !== undefined &&
        !DOMAIN_POLICY_EXEMPT_ACTIONS.has(prepared.action) &&
        browser.tabOwner.get(actualTabId) !== sessionId) {
      finishActivationTransfer?.(true);
      this.sendResponse(sessionId, request, browserId, {
        error: this.error(VtxErrorCode.DOMAIN_POLICY_BLOCKED, "Target tab ownership changed while preparing the action"),
      });
      return;
    }
    if (session.policyId !== initialPolicyId) {
      finishActivationTransfer?.(true);
      this.sendResponse(sessionId, request, browserId, {
        error: this.error(VtxErrorCode.DOMAIN_POLICY_BLOCKED, "Session domain policy changed while preparing the action; retry with the current policy"),
      });
      return;
    }
    if (request.action === "code.start") {
      const tabId = this.requestTabId(prepared);
      const error = tabId === undefined
        ? this.error(VtxErrorCode.TAB_NOT_FOUND, "Callback batch requires a target tab")
        : this.codeBatchLeases.bindStart(sessionId, request, browserId, tabId);
      if (error) { this.sendResponse(sessionId, request, browserId, { error }); return; }
    } else if (request.batchId !== undefined) {
      const error = this.codeBatchLeases.validate(sessionId, request, session.browserId);
      if (error) { this.sendResponse(sessionId, request, browserId, { error }); return; }
    }
    const remaining = deadline - this.now();
    if (source && (!this.acceptingRequests || remaining <= 0)) {
      finishActivationTransfer?.(true);
      this.sendResponse(sessionId, request, browserId, {
        error: this.error(VtxErrorCode.TIMEOUT, this.acceptingRequests ? "请求已超期，未派发" : "Hub is shutting down"),
      });
      return;
    }
    const hubRequestId = `${this.hubEpoch}:${session.sessionId}#${++this.requestCounter}`;
    const timeout = setTimeout(() => {
      const pending = this.pending.take(hubRequestId);
      pending?.fail(this.error(VtxErrorCode.TIMEOUT, `Request ${request.action} timed out`, RPC_TIMEOUT_HINT));
    }, Math.max(0, remaining));
    const pending: HubPending = {
      source,
      hubRequestId,
      sessionId,
      browserId,
      request: prepared,
      timeout,
      retryCount,
      deadline,
      tabIdBackfilledByHub,
      finishActivationTransfer,
      // A timeout/disconnect does not prove whether the activation happened.
      fail: (error) => {
        finishActivationTransfer?.(false);
        if (!this.sourceCurrent(source)) return;
        if (source) {
          error = {
            ...error,
            message: `${error.message}。操作结果未知。${OUTCOME_UNKNOWN_HINT}`,
            hint: error.code === VtxErrorCode.TIMEOUT ? RPC_TIMEOUT_HINT : OUTCOME_UNKNOWN_HINT,
          };
        }
        this.sendResponse(sessionId, prepared, browserId, { error });
      },
    };
    this.pending.add(pending);
    const codeRunId = request.action === "code.start" ? request.params?.runId : request.batchId;
    const codeLease = typeof codeRunId === "string" ? this.codeBatchLeases.get(codeRunId) : undefined;
    const sent = this.sendToBrowser(browserId, {
      ...prepared,
      ...(codeLease ? { batchId: codeLease.runId, batchDeadline: codeLease.expiresAt } : {}),
      type: "request",
      id: hubRequestId,
      sessionId,
      browserId,
      ...(session.domainPolicy && session.policyId ? { policyId: session.policyId } : {}),
    });
    if (!sent && source && this.pending.take(hubRequestId)) {
      finishActivationTransfer?.(true);
      this.sendResponse(sessionId, request, browserId, { error: this.notDispatched() });
    }
  }

  handleAgentFrame(browserId: string, frame: VtxFrameFromAgent, ws?: BrowserEntry["ws"]): void {
    if (ws !== undefined && this.browsers.get(browserId)?.ws !== ws) return;
    if (frame.type === "policy-ack") {
      this.handlePolicyAck(browserId, frame);
      return;
    }
    if (frame.type === "agent-result") {
      const pending = this.agentCommandPending.get(frame.id);
      if (!pending || pending.browserId !== browserId) return;
      this.agentCommandPending.delete(frame.id);
      clearTimeout(pending.timeout);
      pending.resolve(frame);
      return;
    }
    if (frame.type === "response") {
      const internal = this.internalPending.get(frame.id);
      if (internal) {
        this.internalPending.delete(frame.id);
        clearTimeout(internal.timeout);
        internal.resolve({ action: frame.action, id: frame.id, result: frame.result, error: frame.error });
        return;
      }
      const pending = this.pending.take(frame.id);
      if (!pending) return;
      if (!this.sourceCurrent(pending.source)) {
        pending.finishActivationTransfer?.(!!frame.error);
        return;
      }
      if (this.shouldHealTab(pending, frame)) {
        void this.track(this.healTab(pending));
        return;
      }
      if (pending.request.action === "code.next" &&
          (frame.error || (frame.result && typeof frame.result === "object" &&
            ["done", "error"].includes(String((frame.result as { type?: unknown }).type))))) {
        this.codeBatchLeases.cancel(pending.sessionId, pending.request.params?.runId);
      }
      if (frame.error) pending.finishActivationTransfer?.(true);
      this.updateTabState(pending, frame);
      if (!frame.error) pending.finishActivationTransfer?.(false);
      this.sendResponse(pending.sessionId, pending.request, browserId, {
        result: pending.request.action === "tab.list"
          ? this.annotateTabList(pending.sessionId, browserId, frame.result, pending.request)
          : frame.result,
        error: frame.error,
      });
      return;
    }
    if (frame.type === "event") {
      this.updateOwnershipFromEvent(browserId, frame);
      this.routeEvent(browserId, frame);
    }
  }

  handleBrowserHeartbeat(browserId: string, nmConnected: boolean, timestamp: number): void {
    const browser = this.browsers.get(browserId);
    if (!browser) return;
    browser.nmConnected = nmConnected;
    browser.lastSeenAt = timestamp;
  }

  /**
   * Push the full per-browser policy snapshot when its fingerprint changed (or force on
   * register/reconnect). Returns true when the browser's latest desired state is in flight
   * (or nothing needs sending); false when the transport is unavailable.
   */
  private syncPoliciesForBrowser(browserId: string, force = false): boolean {
    const browser = this.browsers.get(browserId);
    if (!browser) return true;
    const previousRevision = browser.policySyncRevision ?? 0;
    const nextRevision = previousRevision + 1;
    const sync = buildPolicySync(this.hubEpoch, nextRevision, this.sessions.values(), browser);
    const fingerprint = policySyncFingerprint(sync);
    // On register/reconnect also push an empty snapshot to capable extensions so any
    // rules left from a previous hub process are cleared (new hub epoch).
    const needsSend =
      sync.policies.length > 0 ||
      previousRevision > 0 ||
      (force && hasPolicyCapability(browser));
    if (!needsSend) return true;
    if (!force && browser.policyLastFingerprint === fingerprint) return true;
    const managedTabs = new Set(sync.policies.flatMap((policy) => policy.tabIds));
    const removedTabs = [...(browser.policyManagedTabs ?? [])].filter((tabId) => !managedTabs.has(tabId));
    for (const tabId of removedTabs) {
      (browser.policyCleanupTabs ??= new Map()).set(tabId, Number.POSITIVE_INFINITY);
    }
    if (!this.sendToBrowser(browserId, sync)) return false;
    for (const tabId of removedTabs) browser.policyCleanupTabs?.set(tabId, nextRevision);
    browser.policyManagedTabs = managedTabs;
    browser.policySyncRevision = nextRevision;
    this.policyRevisions.set(browserId, nextRevision);
    browser.policyLastFingerprint = fingerprint;
    browser.policySyncError = undefined;
    return true;
  }

  private syncPoliciesForSession(sessionId: string): void {
    const affected = new Set<string>();
    const session = this.sessions.get(sessionId);
    if (session?.browserId) affected.add(session.browserId);
    if (session?.lastBrowserId) affected.add(session.lastBrowserId);
    for (const browser of this.browsers.values()) {
      if (browser.sessions.has(sessionId)) affected.add(browser.browserId);
      for (const owner of browser.tabOwner.values()) {
        if (owner === sessionId) {
          affected.add(browser.browserId);
          break;
        }
      }
    }
    for (const browserId of affected) this.syncPoliciesForBrowser(browserId);
  }

  private browserIdsForSession(session: SessionEntry): Set<string> {
    const ids = new Set<string>();
    if (session.browserId) ids.add(session.browserId);
    if (session.lastBrowserId) ids.add(session.lastBrowserId);
    for (const browser of this.browsers.values()) {
      if (browser.sessions.has(session.sessionId)) ids.add(browser.browserId);
      for (const owner of browser.tabOwner.values()) {
        if (owner === session.sessionId) {
          ids.add(browser.browserId);
          break;
        }
      }
    }
    return ids;
  }

  private handlePolicyAck(browserId: string, ack: VtxPolicyAck): void {
    const browser = this.browsers.get(browserId);
    if (!browser) return;
    if (ack.epoch !== this.hubEpoch) return;
    const currentRevision = browser.policySyncRevision ?? 0;
    if (currentRevision <= 0 || ack.revision !== currentRevision) return;
    if (ack.error) {
      browser.policySyncError = ack.error;
      this.onWarn("domain policy sync ack failed", {
        browserId,
        revision: ack.revision,
        code: ack.error.code,
        message: ack.error.message,
      });
      this.rejectPolicyWaiters(browserId, domainPolicySyncFailedPayload("policy sync", ack.error));
      return;
    }
    browser.policyAckRevision = ack.revision;
    browser.policySyncError = undefined;
    for (const [tabId, revision] of browser.policyCleanupTabs ?? []) {
      if (revision <= ack.revision) browser.policyCleanupTabs?.delete(tabId);
    }
    this.resolvePolicyWaiters(browserId);
  }

  private addPolicyWaiter(browserId: string, waiter: PolicyWaiter): void {
    let bucket = this.policyWaiters.get(browserId);
    if (!bucket) {
      bucket = new Set();
      this.policyWaiters.set(browserId, bucket);
    }
    bucket.add(waiter);
  }

  private removePolicyWaiter(browserId: string, waiter: PolicyWaiter): void {
    const bucket = this.policyWaiters.get(browserId);
    if (!bucket) return;
    bucket.delete(waiter);
    if (bucket.size === 0) this.policyWaiters.delete(browserId);
  }

  private resolvePolicyWaiters(browserId: string): void {
    const bucket = this.policyWaiters.get(browserId);
    if (!bucket) return;
    this.policyWaiters.delete(browserId);
    for (const waiter of bucket) waiter.resolve();
  }

  private rejectPolicyWaiters(browserId: string, error: VtxErrorPayload): void {
    const bucket = this.policyWaiters.get(browserId);
    if (!bucket) return;
    this.policyWaiters.delete(browserId);
    for (const waiter of bucket) waiter.reject(error);
  }

  private waitForPolicyAck(
    browser: BrowserEntry,
    action: string,
    deadline: number,
  ): Promise<VtxErrorPayload | null> {
    const revision = browser.policySyncRevision ?? 0;
    if (revision > 0 && (browser.policyAckRevision ?? 0) === revision) {
      return Promise.resolve(null);
    }
    if (deadline <= this.now()) {
      return Promise.resolve(domainPolicyUnavailablePayload({ action, reason: "sync-timeout" }));
    }
    return new Promise((resolve) => {
      let waiter!: PolicyWaiter;
      const timer = setTimeout(() => {
        this.removePolicyWaiter(browser.browserId, waiter);
        resolve(domainPolicyUnavailablePayload({ action, reason: "sync-timeout" }));
      }, Math.max(0, deadline - this.now()));
      waiter = {
        timer,
        resolve: () => {
          clearTimeout(timer);
          resolve(null);
        },
        reject: (error) => {
          clearTimeout(timer);
          resolve(error);
        },
      };
      this.addPolicyWaiter(browser.browserId, waiter);
    });
  }

  private async ensurePolicyReadyForRequest(
    session: SessionEntry,
    browser: BrowserEntry,
    action: string,
    deadline: number,
  ): Promise<VtxErrorPayload | null> {
    if (!session.domainPolicy || !session.policyId) return null;
    if (!hasPolicyCapability(browser)) {
      return domainPolicyUnavailablePayload({
        action,
        reason: "missing-capability",
        message: `Browser does not advertise domain-policy capability for ${action}; update and reload the extension`,
      });
    }
    if (browser.policySyncError) {
      return domainPolicySyncFailedPayload(action, browser.policySyncError);
    }
    const synced = this.syncPoliciesForBrowser(browser.browserId);
    if (!synced) {
      return domainPolicyUnavailablePayload({
        action,
        reason: "sync-timeout",
        message: `Browser agent is unavailable for domain policy sync before ${action}`,
      });
    }
    if ((browser.policySyncRevision ?? 0) === 0) {
      return domainPolicyUnavailablePayload({
        action,
        reason: "sync-timeout",
        message: `Domain policy was not synced before ${action}`,
      });
    }
    return this.waitForPolicyAck(browser, action, deadline);
  }

  private async createPolicyTab(
    session: SessionEntry,
    browser: BrowserEntry,
    request: VtxRequest,
    policyId: string | null,
    deadline: number,
    source?: RequestSource,
  ): Promise<void> {
    const browserId = browser.browserId;
    const sessionId = session.sessionId;
    const params = request.params ?? {};
    let tabId: number | undefined;
    const respondError = (error: VtxErrorPayload, phase?: string) => {
      if (!this.sourceCurrent(source) || this.sessions.get(sessionId) !== session) return;
      if (tabId !== undefined || phase) {
        const prefix = tabId === undefined ? "" : `已创建标签 ${tabId}，`;
        const hint = tabId === undefined ? OUTCOME_UNKNOWN_HINT : `请核对原浏览器标签 ${tabId} 的页面状态，不要重复建页。`;
        error = { ...error, message: `${prefix}${phase ?? "导航未派发"}。${error.message}。${hint}`, hint };
      }
      this.sendResponse(sessionId, request, browserId, { error });
    };
    const canSend = () => {
      if (!this.sourceCurrent(source)) return false;
      if (!this.acceptingRequests || deadline <= this.now()) {
        respondError(this.error(VtxErrorCode.TIMEOUT, "Hub 已关闭或请求超期，未派发"));
        return false;
      }
      if (!this.isBoundToBrowser(session, browserId, browser) || session.policyId !== policyId ||
          (tabId !== undefined && browser.tabOwner.get(tabId) !== sessionId)) {
        respondError(this.error(VtxErrorCode.DOMAIN_POLICY_BLOCKED, "会话、标签归属或域名策略已变更，未派发"));
        return false;
      }
      return true;
    };
    if (!canSend()) return;
    try {
      const created = await this.callBrowser(browserId, sessionId, {
        action: "tab.create", id: request.id, params: { ...params, url: "about:blank" },
      }, deadline - this.now());
      if (created.error) { respondError(created.error); return; }
      const tab = created.result as { id?: unknown; tabId?: unknown } | undefined;
      tabId = typeof tab?.id === "number" ? tab.id : typeof tab?.tabId === "number" ? tab.tabId : undefined;
      if (tabId === undefined) {
        respondError(this.error(VtxErrorCode.INTERNAL_ERROR, "tab.create did not return a tab id"), "标签创建结果未知");
        return;
      }
      if (!this.sourceCurrent(source)) return;
      if (!this.isBoundToBrowser(session, browserId, browser) || session.policyId !== policyId) {
        respondError(this.error(VtxErrorCode.DOMAIN_POLICY_BLOCKED, "Session or domain policy changed after creating the blank tab"));
        return;
      }
      this.claimTab(session, browser, tabId, shouldBecomeCurrentAfterCreate(params));
      const sent = this.syncPoliciesForBrowser(browserId);
      const syncError = sent
        ? await this.ensurePolicyReadyForRequest(session, browser, request.action, deadline)
        : domainPolicyUnavailablePayload({ action: request.action, reason: "sync-timeout" });
      if (syncError) { respondError(syncError); return; }
      if (!canSend()) return;
      const navigated = await this.callBrowser(browserId, sessionId, {
        action: "page.navigate", id: request.id, tabId, policyId: policyId ?? undefined,
        params: { url: params.url, waitForLoad: false },
      }, Math.max(0, deadline - this.now()));
      if (navigated.error) { respondError(navigated.error, "导航失败"); return; }
      const result = typeof navigated.result === "object" && navigated.result !== null
        ? navigated.result as { url?: unknown; title?: unknown } : {};
      if (this.sourceCurrent(source) && this.sessions.get(sessionId) === session) {
        this.sendResponse(sessionId, request, browserId, {
          result: { id: tabId, url: result.url, title: result.title },
        });
      }
    } catch (error: unknown) {
      if (error instanceof DispatchRejected) {
        respondError(this.error(deadline <= this.now() ? VtxErrorCode.TIMEOUT : VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE, error.message));
        return;
      }
      const code = error instanceof InternalRequestTimeoutError ? VtxErrorCode.TIMEOUT : VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE;
      respondError(this.error(code, "未收到浏览器确认"), tabId === undefined ? "标签创建结果未知" : "导航结果未知");
    }
  }

  private async enforceTabPolicy(
    session: SessionEntry,
    browser: BrowserEntry,
    prepared: VtxRequest,
    deadline: number,
  ): Promise<VtxErrorPayload | null> {
    const policy = session.domainPolicy;
    if (!policy || !session.policyId) return null;
    const action = prepared.action;
    if (DOMAIN_POLICY_EXEMPT_ACTIONS.has(action)) return null;
    const params = prepared.params ?? {};
    if (action === "page.navigate" && typeof params.url === "string") {
      const reason = evaluateDestinationUrl(params.url, policy);
      if (reason) {
        return domainPolicyBlockedPayload({
          policyId: session.policyId,
          action,
          url: params.url,
          ...(prepared.tabId !== undefined ? { tabId: prepared.tabId } : {}),
          reason,
        });
      }
    }
    if (action === "tab.create") {
      if (typeof params.url === "string") {
        const reason = evaluateDestinationUrl(params.url, policy);
        if (reason) {
          return domainPolicyBlockedPayload({
            policyId: session.policyId,
            action,
            url: params.url,
            reason,
          });
        }
      }
      return null;
    }
    let targetTabId = prepared.tabId;
    if (
      (action === "tab.activate" || action === "tab.close" || action === "tab.getInfo") &&
      typeof params.tabId === "number"
    ) {
      targetTabId = params.tabId;
    }
    if (targetTabId === undefined) return null;
    let info: VtxResponse;
    try {
      info = await this.callBrowser(
        browser.browserId,
        session.sessionId,
        {
          action: "tab.getInfo",
          params: { tabId: targetTabId },
          id: `hub-policy-tab-info-${++this.internalRequestCounter}`,
        },
        Math.max(0, deadline - this.now()),
      );
    } catch (error: unknown) {
      if (error instanceof InternalRequestTimeoutError) {
        return vtxError(
          VtxErrorCode.TIMEOUT,
          `Request ${action} timed out while checking the target tab policy`,
          undefined,
          { hint: PROBE_TIMEOUT_HINT },
        ).toJSON();
      }
      const message = error instanceof Error ? error.message : String(error);
      return domainPolicyUnavailablePayload({
        action,
        reason: "sync-timeout",
        message: `Could not verify target tab URL before ${action}: ${message}`,
      });
    }
    if (info.error) return info.error;
    const result = typeof info.result === "object" && info.result !== null
      ? (info.result as { url?: unknown })
      : null;
    const tabUrl = typeof result?.url === "string" ? result.url : undefined;
    if (tabUrl === undefined) {
      return domainPolicyBlockedPayload({
        policyId: session.policyId,
        action,
        tabId: targetTabId,
        reason: "url-unavailable",
      });
    }
    const reason = evaluateCurrentTabUrl(tabUrl, policy);
    if (reason) {
      return domainPolicyBlockedPayload({
        policyId: session.policyId,
        action,
        url: tabUrl,
        tabId: targetTabId,
        hostname: hostnameOf(tabUrl),
        reason,
      });
    }
    return null;
  }

  registerBrowser(entry: BrowserEntry): void {
    const lost = this.lostBrowsers.get(entry.browserId);
    const restored = lost && lost.expiresAt > this.now();
    const next = restored
      ? { ...lost.entry, ...entry, sessions: lost.entry.sessions, tabOwner: lost.entry.tabOwner, opener: lost.entry.opener }
      : entry;
    this.lostBrowsers.delete(entry.browserId);
    this.browsers.set(next);
    // Every new browser-agent socket must re-ack the current policy state before policy actions run.
    next.policySyncRevision = this.policyRevisions.get(entry.browserId) ?? 0;
    next.policyAckRevision = 0;
    next.policySyncError = undefined;

    const restoredToFlush: SessionEntry[] = [];
    if (restored && isBrowserWireCompatible(next)) {
      for (const sessionId of next.sessions) {
        const session = this.sessions.get(sessionId);
        if (!session || session.lastBrowserId !== entry.browserId) continue;
        this.bindSession(session, entry.browserId, false);
        this.sendToSession(sessionId, {
          type: "notice",
          notice: "browser-restored",
          browserId: entry.browserId,
          browserLabel: entry.label,
        });
        restoredToFlush.push(session);
      }
    } else if (restored) {
      // 不兼容 wire 的浏览器复归：不恢复绑定，后续请求由 ensureBrowser 报 WIRE_VERSION_INCOMPATIBLE
      for (const sessionId of next.sessions) {
        const session = this.sessions.get(sessionId);
        if (!session) continue;
        this.failQueued(session, browserWireIncompatible(next));
        this.clearSessionBinding(session, entry.browserId);
        session.browserId = null;
        session.rebindUntil = 0;
      }
    }
    this.syncPoliciesForBrowser(entry.browserId, true);
    for (const session of restoredToFlush) this.flushBuffer(session);
    this.assignWaitingSessions(entry.browserId);
  }

  failAgentCommandsOnReconnect(browserId: string, ws: BrowserEntry["ws"]): void {
    if (this.browsers.get(browserId)?.ws !== ws) return;
    this.failAgentCommands(browserId, new Error("Browser agent disconnected"));
    const error = this.error(VtxErrorCode.EXTENSION_NOT_CONNECTED, "Browser agent replaced");
    this.pending.failBrowser(browserId, error);
    this.failInternal(browserId, new Error(error.message));
  }

  unregisterBrowser(browserId: string, ws: BrowserEntry["ws"]): void {
    const browser = this.browsers.get(browserId);
    if (!browser || browser.ws !== ws) return;
    this.browsers.delete(browserId);
    const expiresAt = this.now() + REBIND_GRACE_MS;
    const snapshot: BrowserEntry = {
      ...browser,
      ws: undefined,
      sessions: new Set(browser.sessions),
      tabOwner: new Map(browser.tabOwner),
      opener: new Map(browser.opener),
    };
    this.lostBrowsers.set(browserId, { entry: snapshot, expiresAt });
    this.rejectPolicyWaiters(
      browserId,
      domainPolicyUnavailablePayload({
        action: "policy sync",
        reason: "sync-timeout",
        message: "Browser agent disconnected while waiting for domain policy sync",
      }),
    );
    this.failInternal(browserId, new Error("Browser agent disconnected"));
    this.failAgentCommands(browserId, new Error("Browser agent disconnected"));
    for (const session of this.sessions.values()) {
      if (session.browserId !== browserId) continue;
      session.browserId = null;
      session.lastBrowserId = browserId;
      session.rebindUntil = expiresAt;
      this.sendToSession(session.sessionId, {
        type: "notice",
        notice: "browser-lost",
        browserId,
        browserLabel: browser.label,
      });
    }
    this.pending.failBrowser(browserId, this.error(VtxErrorCode.EXTENSION_NOT_CONNECTED, "Browser agent disconnected"));
    setTimeout(() => this.expireBrowser(browserId, expiresAt), REBIND_GRACE_MS);
  }

  cancelSessionBatches(sessionId: string): void {
    for (const lease of this.codeBatchLeases.cancelSession(sessionId)) {
      if (lease.browserId) this.sendToBrowser(lease.browserId, {
        type: "batch-cancel", runId: lease.runId, sessionId, expiresAt: lease.expiresAt,
      });
    }
  }

  unregisterSession(sessionId: string, ws: SessionEntry["ws"]): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.ws !== ws) return;
    if (ws) this.dropQueuedSocket(session, ws);
    this.cancelSessionBatches(sessionId);
    // HTTP 建的会话只是被 --follow 借用了一条 socket，断开不该连 currentTab 一起带走
    if (session.virtual) {
      session.ws = null;
      session.lastSeenAt = this.now();
      return;
    }
    const affectedBrowsers = this.browserIdsForSession(session);
    this.failInternalForSession(sessionId, new Error("Session disconnected"));
    this.pending.failSession(sessionId, this.error(VtxErrorCode.EXTENSION_NOT_CONNECTED, "Session disconnected"));
    if (session.browserId) {
      const browser = this.browsers.get(session.browserId);
      browser?.sessions.delete(sessionId);
      if (browser) {
        for (const tabId of session.ownedTabs) {
          if (browser.tabOwner.get(tabId) === sessionId) browser.tabOwner.delete(tabId);
        }
      }
    }
    this.sessions.delete(sessionId);
    for (const browserId of affectedBrowsers) this.syncPoliciesForBrowser(browserId);
  }

  assignSession(session: SessionEntry, notify = true): string | null {
    const browserId = allocate(session, this.browsers);
    if (!browserId) return null;
    this.bindSession(session, browserId, notify);
    return browserId;
  }

  hasPendingForSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return this.pending.countBySession(sessionId) > 0 ||
      [...this.internalPending.values()].some((pending) => pending.sessionId === sessionId) ||
      (session?.buffer.length ?? 0) > 0 ||
      session?.claiming != null;
  }

  cleanupSession(session: SessionEntry): void {
    this.cancelSessionBatches(session.sessionId);
    const affectedBrowsers = this.browserIdsForSession(session);
    const cleanupError = this.error(VtxErrorCode.EXTENSION_NOT_CONNECTED, "Virtual session was collected");
    this.pending.failSession(session.sessionId, cleanupError);
    this.failInternalForSession(session.sessionId, new Error(cleanupError.message));
    session.claiming = null;
    for (const item of session.buffer.splice(0)) if ("timer" in item) clearTimeout(item.timer);
    this.clearSessionBinding(session);
    session.domainPolicy = null;
    session.policyId = null;
    session.sink = undefined;
    for (const browserId of affectedBrowsers) this.syncPoliciesForBrowser(browserId);
  }

  rebindSession(session: SessionEntry, browserId: string, notify = false): string | null {
    if (
      session.browserId === browserId &&
      session.lastBrowserId === browserId &&
      this.browsers.get(browserId)?.sessions.has(session.sessionId)
    ) {
      return browserId;
    }
    const affectedBrowsers = this.browserIdsForSession(session);
    const rebindError = this.error(VtxErrorCode.EXTENSION_NOT_CONNECTED, "Session browser binding changed");
    this.pending.failSession(session.sessionId, rebindError);
    this.failInternalForSession(session.sessionId, new Error(rebindError.message));
    session.claiming = null;
    this.clearSessionBinding(session, browserId);
    session.browserId = browserId;
    session.lastBrowserId = browserId;
    session.rebindUntil = 0;
    const browser = this.browsers.get(browserId);
    if (!browser) return null;
    browser.sessions.add(session.sessionId);
    if (notify) {
      this.sendToSession(session.sessionId, {
        type: "notice",
        notice: "browser-assigned",
        browserId: browser.browserId,
        browserLabel: browser.label,
      });
    }
    for (const oldBrowserId of affectedBrowsers) {
      if (oldBrowserId !== browserId) this.syncPoliciesForBrowser(oldBrowserId);
    }
    this.syncPoliciesForBrowser(browserId);
    this.flushBuffer(session);
    return browserId;
  }

  routeEvent(browserId: string, event: VtxEvent): void {
    const browser = this.browsers.get(browserId);
    if (!browser) return;
    const stamped = { ...event, type: "event", browserId };
    if (event.event === VtxEventType.POLICY_BLOCKED) {
      const data = typeof event.data === "object" && event.data !== null
        ? event.data as { sessionId?: unknown } : {};
      if (typeof data.sessionId === "string" && browser.sessions.has(data.sessionId) && this.sessions.has(data.sessionId)) {
        this.sendToSession(data.sessionId, stamped);
      }
      return;
    }
    if (event.tabId != null) {
      const owner = browser.tabOwner.get(event.tabId);
      if (owner && this.sessions.has(owner)) {
        this.sendToSession(owner, stamped);
        return;
      }
      for (const sessionId of browser.sessions) {
        this.sendToSession(sessionId, { ...stamped, unowned: true });
      }
      return;
    }
    for (const sessionId of browser.sessions) this.sendToSession(sessionId, stamped);
  }

  private ensureBrowser(session: SessionEntry, request: VtxRequest, queue: (target: string | null) => void): string | null {
    // 只认还在册的绑定；指向已消失的 browserId 时必须放行到重新分配，否则该 session 永久 503
    if (session.browserId && this.browsers.has(session.browserId)) {
      const bound = this.browsers.get(session.browserId)!;
      if (!isBrowserWireCompatible(bound)) {
        this.sendResponse(session.sessionId, request, bound.browserId, {
          error: browserWireIncompatible(bound),
        });
        return null;
      }
      return session.browserId;
    }
    if (session.rebindUntil > this.now()) {
      queue(session.lastBrowserId);
      return null;
    }
    const browserId = this.assignSession(session);
    if (browserId) return browserId;
    const blocked = this.incompatibleBrowserFor(session);
    if (blocked) {
      this.sendResponse(session.sessionId, request, blocked.browserId, {
        error: browserWireIncompatible(blocked),
      });
      return null;
    }
    this.sendResponse(session.sessionId, request, "", {
      error: this.error(
        VtxErrorCode.EXTENSION_NOT_CONNECTED,
        noBrowserMessage(session.browserPref, this.browsers),
        noBrowserHint(session.browserPref, this.browsers),
      ),
    });
    return null;
  }

  /** 分配失败时找出应作为证据上报的不兼容浏览器，避免静默降级为「没有浏览器」。 */
  private incompatibleBrowserFor(session: SessionEntry): BrowserEntry | undefined {
    const all = [...this.browsers.values()].filter((browser) => !isBrowserWireCompatible(browser));
    if (all.length === 0) return undefined;
    if (session.browserPref) {
      const preferred = matchBrowser(session.browserPref, this.browsers);
      return preferred && !isBrowserWireCompatible(preferred) ? preferred : undefined;
    }
    if (session.lastBrowserId) {
      const last = all.find((browser) => browser.browserId === session.lastBrowserId);
      if (last) return last;
    }
    return all[0];
  }

  private bindSession(session: SessionEntry, browserId: string, notify: boolean): void {
    if (session.browserId && session.browserId !== browserId) {
      this.browsers.get(session.browserId)?.sessions.delete(session.sessionId);
    }
    const browser = this.browsers.get(browserId);
    if (!browser) return;
    session.browserId = browserId;
    session.lastBrowserId = browserId;
    session.rebindUntil = 0;
    browser.sessions.add(session.sessionId);
    if (notify) {
      this.sendToSession(session.sessionId, {
        type: "notice",
        notice: "browser-assigned",
        browserId,
        browserLabel: browser.label,
      });
    }
  }

  // 清理会话绑定及其 tab ownership
  clearSessionBinding(session: SessionEntry, targetBrowserId?: string): void {
    if (!targetBrowserId || targetBrowserId !== session.lastBrowserId || !this.browsers.has(targetBrowserId)) {
      this.failQueued(session);
    }
    const browserIds = new Set<string>();
    if (session.browserId) browserIds.add(session.browserId);
    if (session.lastBrowserId) browserIds.add(session.lastBrowserId);
    if (targetBrowserId) browserIds.add(targetBrowserId);
    for (const browserId of browserIds) {
      const browser = this.browsers.get(browserId);
      if (!browser) continue;
      browser.sessions.delete(session.sessionId);
      const ownedTabIds = new Set<number>();
      if (browserId === session.browserId || browserId === session.lastBrowserId) {
        for (const tabId of session.ownedTabs) ownedTabIds.add(tabId);
      }
      for (const [tabId, ownerSessionId] of browser.tabOwner) {
        if (ownerSessionId !== session.sessionId) continue;
        ownedTabIds.add(tabId);
        browser.tabOwner.delete(tabId);
      }
      for (const [tabId, relation] of browser.opener) {
        if (ownedTabIds.has(tabId) || ownedTabIds.has(relation.openerTabId)) browser.opener.delete(tabId);
      }
    }
    for (const browserId of browserIds) {
      const lost = this.lostBrowsers.get(browserId);
      if (!lost) continue;
      lost.entry.sessions.delete(session.sessionId);
      const ownedTabIds = new Set<number>();
      if (browserId === session.browserId || browserId === session.lastBrowserId) {
        for (const tabId of session.ownedTabs) ownedTabIds.add(tabId);
      }
      for (const [tabId, ownerSessionId] of lost.entry.tabOwner) {
        if (ownerSessionId !== session.sessionId) continue;
        ownedTabIds.add(tabId);
        lost.entry.tabOwner.delete(tabId);
      }
      for (const [tabId, relation] of lost.entry.opener) {
        if (ownedTabIds.has(tabId) || ownedTabIds.has(relation.openerTabId)) lost.entry.opener.delete(tabId);
      }
    }
    session.ownedTabs.clear();
    session.currentTabId = null;
  }

  private assignWaitingSessions(browserId: string): void {
    const browser = this.browsers.get(browserId);
    if (!browser) return;
    for (const session of this.sessions.values()) {
      if (session.browserPref !== null && session.browserId === browserId && !browser.sessions.has(session.sessionId)) {
        this.rebindSession(session, browserId, false);
        continue;
      }
      if (session.browserId) continue;
      if (session.rebindUntil > this.now() && session.lastBrowserId !== browserId) continue;
      if (this.assignSession(session)) this.flushBuffer(session);
    }
  }

  private notDispatched(): VtxErrorPayload {
    return this.error(VtxErrorCode.EXTENSION_NOT_CONNECTED, "原浏览器不可用，请求未派发", "请检查原浏览器连接与绑定。");
  }

  private takeQueued(item: QueuedRequest): boolean {
    const { buffer } = item.source.session;
    const index = buffer.indexOf(item);
    if (index < 0) return false;
    buffer.splice(index, 1);
    clearTimeout(item.timer);
    return true;
  }

  dropQueuedSocket(session: SessionEntry, ws: NonNullable<SessionEntry["ws"]>): void {
    for (const item of [...session.buffer]) {
      if ("source" in item && item.source.ws === ws) this.takeQueued(item);
    }
  }

  private finishQueued(item: QueuedRequest, error?: VtxErrorPayload): void {
    if (!this.takeQueued(item) || !this.sourceCurrent(item.source)) return;
    const { session, ws } = item.source;
    const now = this.now();
    if (item.deadline <= now && item.deadline <= item.rebindUntil) {
      error = this.error(VtxErrorCode.TIMEOUT, "排队请求已超期，未派发", "请确认原浏览器连接。");
    } else if (!error && (item.rebindUntil <= now || item.browserId !== session.browserId)) {
      error = this.notDispatched();
    }
    if (error) this.sendResponse(session.sessionId, item.request, item.browserId, { error });
    else this.handleRequest(session.sessionId, item.request, ws, item);
  }

  private failQueued(session: SessionEntry, error?: VtxErrorPayload): void {
    for (const item of [...session.buffer]) {
      if ("source" in item) this.finishQueued(item, error ?? this.notDispatched());
    }
  }

  private flushBuffer(session: SessionEntry): void {
    for (const item of [...session.buffer]) {
      if ("source" in item) this.finishQueued(item);
      else {
        session.buffer.splice(session.buffer.indexOf(item), 1);
        this.handleRequest(session.sessionId, item.request, session.ws);
      }
    }
  }

  private bufferOrFail(session: SessionEntry, request: VtxRequest, source: RequestSource | undefined,
    browserId: string | null, deadline: number, retryCount: number): void {
    const { rebindUntil } = session;
    const now = this.now();
    if (rebindUntil > now && session.buffer.length < 32) {
      if (!source) {
        session.buffer.push({ request });
        return;
      }
      if (browserId && browserId === session.lastBrowserId) {
        const item: QueuedRequest = {
          source, request, browserId, deadline, retryCount, rebindUntil,
          timer: setTimeout(() => this.finishQueued(item, this.notDispatched()), Math.min(deadline, rebindUntil) - now),
        };
        session.buffer.push(item);
        return;
      }
    }
    const error = session.buffer.length >= 32
      ? this.error(VtxErrorCode.EXTENSION_NOT_CONNECTED, "浏览器重连队列已满，请求未派发")
      : this.notDispatched();
    this.sendResponse(session.sessionId, request, browserId ?? "", { error });
  }

  private expireBrowser(browserId: string, expiresAt: number): void {
    const lost = this.lostBrowsers.get(browserId);
    if (!lost || lost.expiresAt !== expiresAt || expiresAt > this.now()) return;
    this.lostBrowsers.delete(browserId);
    for (const session of this.sessions.values()) {
      if (session.lastBrowserId !== browserId || session.rebindUntil > this.now()) continue;
      this.failQueued(session);
      session.lastBrowserId = null;
      session.rebindUntil = 0;
      session.ownedTabs.clear();
      session.currentTabId = null;
      this.assignSession(session);
      this.flushBuffer(session);
    }
  }

  private updateTabState(pending: HubPending, response: VtxResponse): void {
    const session = this.sessions.get(pending.sessionId);
    const browser = this.browsers.get(pending.browserId);
    if (!session || !browser || session.browserId !== pending.browserId || response.error) return;
    const result = response.result as { id?: unknown; tabId?: unknown } | undefined;
    const tabId = typeof result?.id === "number" ? result.id : typeof result?.tabId === "number" ? result.tabId : undefined;
    if (pending.request.action === "tab.create" && tabId !== undefined) {
      this.claimTab(session, browser, tabId, shouldBecomeCurrentAfterCreate(pending.request.params));
    }
    if (pending.request.action === "tab.activate") {
      const targetId = tabId ?? this.requestTabId(pending.request);
      if (targetId !== undefined) this.claimTab(session, browser, targetId, true);
    }
    if (pending.request.action === "tab.close") {
      const closedId = this.requestTabId(pending.request);
      if (closedId !== undefined) {
        session.ownedTabs.delete(closedId);
        browser.tabOwner.delete(closedId);
        if (session.currentTabId === closedId) session.currentTabId = null;
      }
    }
    if (
      pending.request.action === "tab.create" ||
      pending.request.action === "tab.activate" ||
      pending.request.action === "tab.close"
    ) {
      this.syncPoliciesForBrowser(pending.browserId);
    }
  }

  private shouldHealTab(pending: HubPending, response: VtxResponse): boolean {
    return response.error?.code === VtxErrorCode.TAB_NOT_FOUND &&
      !pending.finishActivationTransfer &&
      pending.tabIdBackfilledByHub &&
      (pending.retryCount ?? 0) === 0;
  }

  private async healTab(pending: HubPending): Promise<void> {
    const session = this.sessions.get(pending.sessionId);
    const browser = this.browsers.get(pending.browserId);
    if (!this.acceptingRequests || (pending.deadline !== undefined && pending.deadline <= this.now())) {
      this.sendResponse(pending.sessionId, pending.request, pending.browserId, {
        error: this.error(VtxErrorCode.TIMEOUT, this.acceptingRequests ? "标签恢复已超期，未派发" : "Hub is shutting down"),
      });
      return;
    }
    if (!session || !browser || session.browserId !== pending.browserId) {
      this.sendResponse(pending.sessionId, pending.request, pending.browserId, { error: this.notDispatched() });
      return;
    }
    const missingTabId = pending.request.tabId;
    if (missingTabId !== undefined && browser.tabOwner.get(missingTabId) === session.sessionId) {
      browser.tabOwner.delete(missingTabId);
      session.ownedTabs.delete(missingTabId);
      if (session.currentTabId === missingTabId) session.currentTabId = null;
    }
    const { tabId: _tabId, tabIdBackfilled: _backfilled, ...unboundRequest } = pending.request;
    await this.forwardRequest(pending.sessionId, unboundRequest, pending.source, 1, pending.deadline);
  }

  private requestTabId(request: VtxRequest): number | undefined {
    if ((request.action === "tab.activate" || request.action === "tab.close" || request.action === "tab.getInfo") &&
        typeof request.params?.tabId === "number") return request.params.tabId;
    if (typeof request.tabId === "number") return request.tabId;
    return typeof request.params?.tabId === "number" ? request.params.tabId : undefined;
  }

  // 写死常量会让 dom.click(内层 35s)被 30s 的 hub 抢先 fire
  // callerTimeoutMs 不可省:HTTP/CLI 路径不写 timeoutMs,漏了它大 timeout 又倒挂
  private hubFallbackMs(action: string, callerTimeoutMs?: number): number {
    return this.requestTimeoutExplicit
      ? this.requestTimeoutMs
      : hubDeadlineFor(action, callerTimeoutMs);
  }

  private isBoundToBrowser(session: SessionEntry, browserId: string, browser: BrowserEntry): boolean {
    return session.browserId === browserId && this.browsers.get(browserId) === browser;
  }

  private claimTab(session: SessionEntry, browser: BrowserEntry, tabId: number, makeCurrent: boolean): void {
    if (session.browserId !== browser.browserId || this.browsers.get(browser.browserId) !== browser) return;
    const previousOwnerId = browser.tabOwner.get(tabId);
    if (previousOwnerId && previousOwnerId !== session.sessionId) {
      const previousOwner = this.sessions.get(previousOwnerId);
      previousOwner?.ownedTabs.delete(tabId);
      if (previousOwner?.currentTabId === tabId) previousOwner.currentTabId = null;
    }
    browser.tabOwner.set(tabId, session.sessionId);
    session.ownedTabs.add(tabId);
    if (makeCurrent) session.currentTabId = tabId;
  }

  private adoptExplicitTab(session: SessionEntry, browser: BrowserEntry, tabId: number): void {
    const previousOwnerId = browser.tabOwner.get(tabId);
    this.claimTab(session, browser, tabId, true);
    if (previousOwnerId && previousOwnerId !== session.sessionId) {
      this.sendToSession(session.sessionId, {
        type: "notice",
        notice: "tab-adopted",
        browserId: browser.browserId,
        browserLabel: browser.label,
        tabId,
        reason: `adopted from session ${previousOwnerId}`,
      });
    }
  }

  private updateOwnershipFromEvent(browserId: string, event: VtxEvent): void {
    const browser = this.browsers.get(browserId);
    if (!browser || event.tabId === undefined) return;
    if (event.event === VtxEventType.USER_CLOSED_TAB) {
      const ownerId = browser.tabOwner.get(event.tabId);
      if (ownerId) {
        const owner = this.sessions.get(ownerId);
        owner?.ownedTabs.delete(event.tabId);
        if (owner?.currentTabId === event.tabId) owner.currentTabId = null;
      }
      browser.tabOwner.delete(event.tabId);
      browser.opener.delete(event.tabId);
      this.syncPoliciesForBrowser(browserId);
      return;
    }
    if (event.event !== VtxEventType.USER_OPENED_TAB) return;
    const data = typeof event.data === "object" && event.data !== null
      ? event.data as { openerTabId?: unknown }
      : {};
    if (typeof data.openerTabId !== "number") return;
    browser.opener.set(event.tabId, { openerTabId: data.openerTabId, at: this.now() });
    const ownerId = browser.tabOwner.get(data.openerTabId);
    const owner = ownerId ? this.sessions.get(ownerId) : undefined;
    if (owner) {
      this.claimTab(owner, browser, event.tabId, false);
      this.syncPoliciesForBrowser(browserId);
    }
  }

  private annotateTabList(
    sessionId: string,
    browserId: string,
    result: unknown,
    request: VtxRequest,
  ): unknown {
    if (!Array.isArray(result)) return result;
    const session = this.sessions.get(sessionId);
    const browser = this.browsers.get(browserId);
    if (!session || !browser) return result;
    const ownedOnly = request.params?.owned === true;
    const annotated = result
      .filter((tab): tab is Record<string, unknown> => typeof tab === "object" && tab !== null)
      .map((tab) => {
        const tabId = typeof tab.id === "number" ? tab.id : undefined;
        const ownerId = tabId === undefined ? undefined : browser.tabOwner.get(tabId);
        const ownerSession = ownerId ? this.sessions.get(ownerId) : undefined;
        const owner = ownerId === sessionId ? "self" : ownerSession ? "other" : "none";
        return {
          ...tab,
          owner,
          ownerLabel: ownerSession?.label ?? null,
          current: tabId !== undefined && session.currentTabId === tabId,
          browserId,
          browserLabel: browser.label,
        };
      });
    const filtered = ownedOnly ? annotated.filter((tab) => tab.owner === "self") : annotated;
    return filtered.sort((a, b) => Number(b.owner === "self") - Number(a.owner === "self"));
  }

  private callBrowser(
    browserId: string,
    sessionId: string,
    request: VtxRequest,
    timeoutMs: number,
  ): Promise<VtxResponse> {
    const business = request.action === "tab.create" || request.action === "page.navigate";
    if (!this.acceptingRequests || timeoutMs <= 0) {
      return Promise.reject(business ? new DispatchRejected(`${request.action} 未派发`) : new InternalRequestTimeoutError(request.action));
    }
    const id = `hub-internal-${this.hubEpoch}-${++this.internalRequestCounter}`;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.internalPending.delete(id);
        reject(new InternalRequestTimeoutError(request.action));
      }, timeoutMs);
      this.internalPending.set(id, { browserId, sessionId, tabId: request.tabId, resolve, reject, timeout });
      const sent = this.sendToBrowser(browserId, {
        ...request,
        type: "request",
        id,
        sessionId,
        browserId,
      });
      if (!sent && business) {
        clearTimeout(timeout);
        this.internalPending.delete(id);
        reject(new DispatchRejected(`${request.action} 未派发`));
      }
    });
  }

  private failInternal(browserId: string, error: Error): void {
    for (const [id, pending] of this.internalPending) {
      if (pending.browserId !== browserId) continue;
      this.internalPending.delete(id);
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
  }

  private failAgentCommands(browserId: string, error: Error): void {
    for (const [id, pending] of this.agentCommandPending) {
      if (pending.browserId !== browserId) continue;
      this.agentCommandPending.delete(id);
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
  }

  private failInternalForSession(sessionId: string, error: Error): void {
    for (const [id, pending] of this.internalPending) {
      if (pending.sessionId !== sessionId) continue;
      this.internalPending.delete(id);
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
  }

  private failAllInternal(error: Error): void {
    for (const [id, pending] of this.internalPending) {
      this.internalPending.delete(id);
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
  }

  private failAllAgentCommands(error: Error): void {
    for (const [id, pending] of this.agentCommandPending) {
      this.agentCommandPending.delete(id);
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
  }

  private track<T>(task: Promise<T>): Promise<T> {
    this.inFlight.add(task);
    void task.then(
      () => this.inFlight.delete(task),
      () => this.inFlight.delete(task),
    );
    return task;
  }

  private async waitForInFlight(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  private sendResponse(
    sessionId: string,
    request: VtxRequest,
    browserId: string,
    payload: { result?: unknown; error?: VtxErrorPayload },
  ): void {
    this.sendToSession(sessionId, {
      type: "response",
      action: request.action,
      id: request.id,
      ...payload,
      sessionId,
      browserId,
    });
  }

  private failTabResolution(
    sessionId: string,
    browserId: string,
    request: VtxRequest,
    cause: unknown,
  ): void {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const details = { sessionId, action: request.action, reason, browserId };
    try {
      this.onWarn("tab resolution failed", details);
    } catch {
      // Warning sinks are diagnostic only and must not prevent fail-closed responses.
    }
    this.sendResponse(sessionId, request, browserId, {
      error: vtxError(
        VtxErrorCode.TAB_NOT_FOUND,
        `Hub could not resolve current tab for ${request.action}: ${reason}`,
        { extras: details },
        { hint: "Hub tab resolution failed: unable to resolve the current tab; check the browser agent and retry." },
      ).toJSON(),
    });
  }

  private failBindingMismatch(sessionId: string, browserId: string, request: VtxRequest): void {
    if (!this.sessions.has(sessionId)) return;
    this.sendResponse(sessionId, request, browserId, {
      error: this.error(VtxErrorCode.EXTENSION_NOT_CONNECTED, "Session browser binding changed"),
    });
  }

  // hint 不传 override 就会被填成按错误码查表的通用文案，连接类故障因此长期
  // 指向错误动作（2026-08-13 日志）。override 是唯一的 case-specific 通道。
  private error(code: VtxErrorCode, message: string, hint?: string): VtxErrorPayload {
    return vtxError(code, message, undefined, hint ? { hint } : undefined).toJSON();
  }
}
