/**
 * Extension-side domain policy controller: sync state, DNR application, frame guard
 * and popup-after-create guard.
 */
import {
  VtxErrorCode,
  VtxEventType,
  TABLESS_ACTIONS,
  getDomainPolicyDecision,
  isAboutBlankUrl,
  isHttpUrl,
  normalizeDomainPolicy,
  vtxError,
  type NormalizedDomainPolicy,
  type NmRequest,
  type VtxErrorPayload,
  type VtxPolicyEntry,
} from "@vortex-browser/shared";
import {
  DomainPolicyDnrManager,
  type DomainPolicyDnrApi,
  type DomainPolicyRuleSession,
} from "./domain-policy-dnr.js";
import { ensureSnapshotHydrated, getSnapshotEntry } from "./snapshot-store.js";

const STATE_STORAGE_KEY = "vtx:domain-policy-state";
const POPUP_WATCH_TIMEOUT_MS = 5_000;

interface PersistedPolicyState {
  epoch: string;
  revision: number;
  policies: VtxPolicyEntry[];
}

export interface DomainPolicyControllerDeps {
  sendAck: (ack: {
    epoch: string;
    revision: number;
    error?: VtxErrorPayload;
  }) => void;
  emitBlocked?: (data: Record<string, unknown>, tabId: number) => void;
  createDnrApi?: () => DomainPolicyDnrApi;
  now?: () => number;
}

function defaultDnrApi(): DomainPolicyDnrApi {
  const api = (globalThis as { chrome?: typeof chrome }).chrome?.declarativeNetRequest;
  if (!api) throw vtxError(VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE, "chrome.declarativeNetRequest is unavailable");
  return api as unknown as DomainPolicyDnrApi;
}

function policyFromEntry(entry: VtxPolicyEntry): NormalizedDomainPolicy | null {
  return normalizeDomainPolicy({
    allowedDomains: entry.allowedDomains,
    blockedDomains: entry.blockedDomains,
  });
}

function blockedPayload(args: {
  policyId: string | null;
  action: string;
  url?: string;
  tabId?: number;
  reason: "allowedDomains" | "blockedDomains" | "unsupported-scheme" | "policy-stale";
  message?: string;
}): VtxErrorPayload {
  let hostname: string | null = null;
  if (args.url) {
    try {
      hostname = new URL(args.url).hostname || null;
    } catch {
      hostname = null;
    }
  }
  const message = args.message ??
    `Blocked by session domain policy (${args.reason})${args.url ? `: ${args.url}` : ""}`;
  return vtxError(
    VtxErrorCode.DOMAIN_POLICY_BLOCKED,
    message,
    {
      ...(args.tabId !== undefined ? { tabId: args.tabId } : {}),
      extras: {
        policyId: args.policyId,
        action: args.action,
        url: args.url ?? null,
        hostname,
        reason: args.reason,
        ...(args.tabId !== undefined ? { tabId: args.tabId } : {}),
      },
    },
  ).toJSON();
}

function evaluatePopupUrl(
  entry: VtxPolicyEntry,
  url: string,
): "allowed" | { reason: "allowedDomains" | "blockedDomains" | "unsupported-scheme" } {
  if (isAboutBlankUrl(url)) return "allowed";
  if (!isHttpUrl(url)) return { reason: "unsupported-scheme" };
  const policy = policyFromEntry(entry);
  const decision = getDomainPolicyDecision(url, policy);
  if (decision.action === "block") return { reason: decision.reason };
  return "allowed";
}

export class DomainPolicyController {
  private readonly deps: DomainPolicyControllerDeps;
  private readonly now: () => number;
  private dnrManager: DomainPolicyDnrManager | null = null;
  private dnrSession: DomainPolicyRuleSession | null = null;
  private state: PersistedPolicyState | null = null;
  private readonly pendingPopups = new Map<number, number>(); // popup tabId → opener tabId
  private readonly claimedPopups = new Set<number>();
  private initPromise: Promise<void>;
  private listenersRegistered = false;
  private controlQueue: Promise<void> = Promise.resolve();
  private connectionGeneration = 0;

  constructor(deps: DomainPolicyControllerDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.initPromise = this.initialize();
    this.registerListeners();
  }

  /** Resolves when persisted state/DNR initialization finished (never rejects). */
  ready(): Promise<void> {
    return this.initPromise;
  }

  private async ensureDnrSession(): Promise<DomainPolicyRuleSession> {
    if (this.dnrSession) return this.dnrSession;
    if (!this.dnrManager) {
      const api = this.deps.createDnrApi ? this.deps.createDnrApi() : defaultDnrApi();
      this.dnrManager = new DomainPolicyDnrManager(api);
    }
    this.dnrSession = await this.dnrManager.openSession();
    return this.dnrSession;
  }

  private async initialize(): Promise<void> {
    try {
      const session = await this.ensureDnrSession();
      const persisted = await this.readPersistedState();
      if (persisted) {
        const validated = this.validatePolicies(persisted.policies);
        await session.replace(validated);
        this.state = { ...persisted, policies: validated };
      } else {
        this.state = null;
      }
    } catch (error: unknown) {
      console.warn("[vortex] domain policy init failed:", error instanceof Error ? error.message : error);
      this.state = null;
    }
  }

  private validatePolicies(policies: VtxPolicyEntry[]): VtxPolicyEntry[] {
    return policies.map((entry) => ({
      sessionId: String(entry.sessionId),
      policyId: String(entry.policyId),
      allowedDomains: Array.isArray(entry.allowedDomains) ? [...entry.allowedDomains] : [],
      blockedDomains: Array.isArray(entry.blockedDomains) ? [...entry.blockedDomains] : [],
      tabIds: Array.isArray(entry.tabIds)
        ? [...new Set(entry.tabIds.filter((tabId) => Number.isInteger(tabId)))].sort((a, b) => a - b)
        : [],
    }));
  }

  private async readPersistedState(): Promise<PersistedPolicyState | null> {
    try {
      const storage = (globalThis as { chrome?: typeof chrome }).chrome?.storage?.session;
      if (!storage) return null;
      const raw = await storage.get(STATE_STORAGE_KEY);
      const value = (raw as Record<string, unknown>)?.[STATE_STORAGE_KEY];
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const state = value as Partial<PersistedPolicyState>;
      if (typeof state.epoch !== "string" || typeof state.revision !== "number" || !Array.isArray(state.policies)) {
        return null;
      }
      return { epoch: state.epoch, revision: state.revision, policies: state.policies as VtxPolicyEntry[] };
    } catch {
      return null;
    }
  }

  private async persistState(state: PersistedPolicyState | null): Promise<void> {
    try {
      const storage = (globalThis as { chrome?: typeof chrome }).chrome?.storage?.session;
      if (!storage) return;
      if (state === null) await storage.remove(STATE_STORAGE_KEY);
      else await storage.set({ [STATE_STORAGE_KEY]: state });
    } catch {
      // Persistence is best-effort; hub re-syncs on reconnect.
    }
  }

  /** Apply syncs and disconnect cleanup in order, including persistence and acknowledgements. */
  applySync(input: { epoch: unknown; revision: unknown; policies: unknown }): Promise<void> {
    const generation = this.connectionGeneration;
    return this.enqueueControl(() => this.applySyncInOrder(input, generation));
  }

  private async applySyncInOrder(input: {
    epoch: unknown;
    revision: unknown;
    policies: unknown;
  }, generation: number): Promise<void> {
    if (typeof input.epoch !== "string" || typeof input.revision !== "number" || !Array.isArray(input.policies)) {
      return;
    }
    const epoch = input.epoch;
    const revision = input.revision;
    const incoming = this.validatePolicies(input.policies as VtxPolicyEntry[]);
    await this.initPromise;
    if (generation !== this.connectionGeneration) return;
    if (
      this.state &&
      this.state.epoch === epoch &&
      revision < this.state.revision
    ) {
      this.deps.sendAck({
        epoch, revision,
        error: vtxError(VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE,
          `Stale domain policy revision ${revision}; extension has ${this.state.revision}`).toJSON(),
      });
      return;
    }
    try {
      const session = await this.ensureDnrSession();
      await session.replace(incoming);
      this.state = { epoch, revision, policies: incoming };
      for (const [popupId, openerId] of this.pendingPopups) {
        const popupOwner = this.findPolicyForTab(popupId);
        const openerOwner = this.findPolicyForTab(openerId);
        if (popupOwner) this.claimedPopups.add(popupId);
        if (!openerOwner || (this.claimedPopups.has(popupId) && popupOwner?.sessionId !== openerOwner.sessionId)) {
          this.pendingPopups.delete(popupId);
          this.claimedPopups.delete(popupId);
        }
      }
      await this.persistState(this.state);
      if (generation === this.connectionGeneration) this.deps.sendAck({ epoch, revision });
    } catch (error: unknown) {
      if (generation !== this.connectionGeneration) return;
      const message = error instanceof Error ? error.message : String(error);
      this.deps.sendAck({
        epoch,
        revision,
        error: vtxError(
          VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE,
          `Extension could not apply domain policy: ${message}`,
          { extras: { reason: "dnr-apply-failed", epoch, revision } },
        ).toJSON(),
      });
    }
  }

  /** Clear rules/mapping after earlier sync work; invalidate its ACK immediately. */
  resetOnDisconnect(): Promise<void> {
    this.connectionGeneration++;
    return this.enqueueControl(async () => {
      await this.initPromise;
      this.pendingPopups.clear();
      this.claimedPopups.clear();
      this.state = null;
      await this.persistState(null);
      const session = this.dnrSession;
      this.dnrSession = null;
      if (session) await session.close();
    });
  }

  private enqueueControl(work: () => Promise<void>): Promise<void> {
    const result = this.controlQueue.then(work);
    this.controlQueue = result.catch(() => undefined);
    return result;
  }

  /** Router guard: stale policy or denied iframe => fail closed before handler. */
  async guardRequest(request: NmRequest): Promise<void> {
    if (!request.policyId) return;
    await this.initPromise;
    const entry = this.findPolicyEntry(request.sessionId, request.policyId);
    if (!entry) {
      throw vtxError(
        VtxErrorCode.DOMAIN_POLICY_BLOCKED,
        `Domain policy ${request.policyId} is not present in the extension; refusing ${request.tool}`,
        {
          ...(request.tabId !== undefined ? { tabId: request.tabId } : {}),
          extras: {
            policyId: request.policyId,
            sessionId: request.sessionId ?? null,
            action: request.tool,
            reason: "policy-stale",
          },
        },
      );
    }
    if (!TABLESS_ACTIONS.has(request.tool) &&
        (request.tabId === undefined || !entry.tabIds.includes(request.tabId))) {
      throw vtxError(VtxErrorCode.DOMAIN_POLICY_BLOCKED,
        "Target tab is no longer managed by this session's domain policy",
        { ...(request.tabId !== undefined ? { tabId: request.tabId } : {}), extras: { reason: "policy-tab-mismatch" } });
    }
    const frameIds = new Set<number>();
    const knownFrameUrls = new Map<number, string>();
    if (typeof request.args?.frameId === "number") frameIds.add(request.args.frameId);
    // Observe may scan child frames explicitly or via its automatic iframe fallback.
    // Refuse the observation if any potential target is disallowed, instead of
    // returning data from a frame outside the session policy.
    if (request.tool === "observe.snapshot" && typeof request.tabId === "number" &&
        request.args?.frameId === undefined && request.args?.frames !== "main") {
      let frames: chrome.webNavigation.GetAllFrameResultDetails[] | null;
      try {
        frames = await chrome.webNavigation.getAllFrames({ tabId: request.tabId });
      } catch {
        throw vtxError(VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE,
          "Could not verify observation frame URLs against the session domain policy",
          { tabId: request.tabId });
      }
      if (!frames) {
        throw vtxError(VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE,
          "Observation frame URLs are unavailable for domain policy verification",
          { tabId: request.tabId });
      }
      for (const frame of frames) {
        frameIds.add(frame.frameId);
        knownFrameUrls.set(frame.frameId, frame.url);
      }
    }
    const refs = [
      [request.args?.snapshotId, request.args?.index],
      [request.args?.startSnapshotId, request.args?.startIndex],
      [request.args?.endSnapshotId, request.args?.endIndex],
    ];
    if (refs.some(([id, index]) => typeof id === "string" && typeof index === "number")) {
      await ensureSnapshotHydrated();
      for (const [id, index] of refs) {
        if (typeof id !== "string" || typeof index !== "number") continue;
        const snapshot = getSnapshotEntry(id);
        const element = snapshot?.elements.find((item) => item.index === index);
        if (!snapshot || !element) continue; // handler reports stale/invalid refs
        if (snapshot.tabId !== request.tabId) {
          throw vtxError(VtxErrorCode.DOMAIN_POLICY_BLOCKED,
            "Snapshot target belongs to a different tab than the policy-checked request",
            { tabId: snapshot.tabId, extras: { reason: "snapshot-tab-mismatch" } });
        }
        const frameId = element.frameId ?? snapshot.frameId;
        if (frameId !== undefined) frameIds.add(frameId);
      }
    }
    for (const frameId of frameIds) {
      if (typeof request.tabId !== "number") {
        throw vtxError(VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE, "Cannot verify frame without a tabId");
      }
      let frameUrl: string | undefined = knownFrameUrls.get(frameId);
      if (frameUrl === undefined) {
        try {
          const frame = await chrome.webNavigation.getFrame({
            tabId: request.tabId,
            frameId,
          });
          frameUrl = frame?.url;
        } catch {
          throw vtxError(VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE,
            "Could not verify target frame URL against the session domain policy",
            { tabId: request.tabId, frameId });
        }
      }
      if (!frameUrl) {
        throw vtxError(VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE,
          "Target frame URL is unavailable for domain policy verification",
          { tabId: request.tabId, frameId });
      }
      if (isHttpUrl(frameUrl)) {
        const policy = policyFromEntry(entry);
        const decision = getDomainPolicyDecision(frameUrl, policy);
        if (decision.action === "block") {
          throw vtxError(
            VtxErrorCode.DOMAIN_POLICY_BLOCKED,
            `Action ${request.tool} blocked by session domain policy (${decision.reason}): ${frameUrl}`,
            {
              tabId: request.tabId,
              frameId,
              extras: {
                policyId: entry.policyId,
                action: request.tool,
                url: frameUrl,
                reason: decision.reason,
                tabId: request.tabId,
                frameId,
              },
            },
          );
        }
      }
    }
    const currentEntry = this.findPolicyEntry(request.sessionId, request.policyId);
    if (!currentEntry || (!TABLESS_ACTIONS.has(request.tool) &&
        (request.tabId === undefined || !currentEntry.tabIds.includes(request.tabId)))) {
      throw vtxError(VtxErrorCode.DOMAIN_POLICY_BLOCKED,
        "Session domain policy changed while verifying the action; retry with the current policy",
        { extras: { reason: "policy-stale", policyId: request.policyId } });
    }
  }

  private findPolicyEntry(sessionId: string | undefined, policyId: string | undefined): VtxPolicyEntry | undefined {
    if (!policyId) return undefined;
    const policies = this.state?.policies ?? [];
    return policies.find((entry) =>
      entry.policyId === policyId && (sessionId === undefined || entry.sessionId === sessionId));
  }

  private findPolicyForTab(tabId: number | undefined): VtxPolicyEntry | undefined {
    if (tabId === undefined) return undefined;
    return (this.state?.policies ?? []).find((entry) => entry.tabIds.includes(tabId));
  }

  private registerListeners(): void {
    if (this.listenersRegistered) return;
    const chromeApi = (globalThis as { chrome?: typeof chrome }).chrome;
    if (!chromeApi?.tabs?.onCreated || !chromeApi?.tabs?.onUpdated) return;
    this.listenersRegistered = true;
    chromeApi.tabs.onCreated.addListener((tab) => {
      void this.handleTabCreated(tab);
    });
    chromeApi.tabs.onUpdated.addListener((tabId, _changeInfo, tab) => {
      if (!this.pendingPopups.has(tabId)) return;
      const url = this.popupUrlOf(tab);
      if (url) void this.checkPopupUrl(tabId, url);
    });
    if (chromeApi.webNavigation?.onBeforeNavigate) {
      chromeApi.webNavigation.onBeforeNavigate.addListener((details) => {
        if (details.frameId !== 0 || !this.pendingPopups.has(details.tabId)) return;
        if (typeof details.url === "string" && details.url.length > 0) {
          void this.checkPopupUrl(details.tabId, details.url);
        }
      });
    }
  }

  private popupUrlOf(tab: chrome.tabs.Tab): string | undefined {
    const pending = (tab as chrome.tabs.Tab & { pendingUrl?: string }).pendingUrl;
    if (typeof pending === "string" && pending.length > 0) return pending;
    if (typeof tab.url === "string" && tab.url.length > 0) return tab.url;
    return undefined;
  }

  private handleTabCreated(tab: chrome.tabs.Tab): Promise<void> {
    const tabId = tab.id;
    if (tabId === undefined || tab.openerTabId === undefined) return Promise.resolve();
    const openerPolicy = this.findPolicyForTab(tab.openerTabId);
    if (!openerPolicy) return Promise.resolve();
    const url = this.popupUrlOf(tab);
    if (url && !isAboutBlankUrl(url)) return this.checkPopupUrl(tabId, url, openerPolicy);
    this.pendingPopups.set(tabId, tab.openerTabId);
    setTimeout(() => {
      this.pendingPopups.delete(tabId);
      this.claimedPopups.delete(tabId);
    }, POPUP_WATCH_TIMEOUT_MS);
    return Promise.resolve();
  }

  private async checkPopupUrl(
    tabId: number,
    url: string,
    explicitPolicy?: VtxPolicyEntry,
  ): Promise<void> {
    const openerTabId = this.pendingPopups.get(tabId);
    const entry = explicitPolicy ?? this.findPolicyForTab(openerTabId);
    if (!entry) {
      this.pendingPopups.delete(tabId);
      this.claimedPopups.delete(tabId);
      return;
    }
    // about:blank is the initial document for many popups, not their eventual destination.
    if (isAboutBlankUrl(url)) return;
    const verdict = evaluatePopupUrl(entry, url);
    if (verdict === "allowed") {
      this.pendingPopups.delete(tabId);
      this.claimedPopups.delete(tabId);
      return;
    }
    this.pendingPopups.delete(tabId);
    this.claimedPopups.delete(tabId);
    try {
      await chrome.tabs.remove(tabId);
    } catch {
      // Tab already closed.
    }
    const data = {
      url,
      reason: verdict.reason,
      sessionId: entry.sessionId,
      policyId: entry.policyId,
      tabId,
      at: this.now(),
    };
    this.deps.emitBlocked?.(data, tabId);
  }

  /** Test/diagnostics helper: current synced state. */
  getState(): PersistedPolicyState | null {
    return this.state ? { ...this.state, policies: this.state.policies.map((p) => ({ ...p })) } : null;
  }

  static eventType(): string {
    return VtxEventType.POLICY_BLOCKED;
  }
}
