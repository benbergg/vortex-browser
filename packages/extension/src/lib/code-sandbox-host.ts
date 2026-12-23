import { VtxErrorCode, vtxError } from "@vortex-browser/shared";
import type { SandboxHost } from "./code-sandbox-controller.js";

const RULE_START = 1_020_000;
const RULE_END = 1_021_000;
const HOST_PATH = "sandbox/host.html";
const PORT_NAME = "vortex-code-sandbox";
const RESOURCE_TYPES: chrome.declarativeNetRequest.ResourceType[] = [
  "main_frame", "sub_frame", "xmlhttprequest", "image", "script", "stylesheet", "font",
  "media", "object", "websocket", "ping", "csp_report", "other",
] as chrome.declarativeNetRequest.ResourceType[];

type HostRun = {
  closed: boolean;
  tabId?: number;
  ruleId?: number;
  closePromise?: Promise<void>;
  port?: chrome.runtime.Port;
  onEvent: (event: unknown) => void;
  ready: Promise<chrome.runtime.Port>;
  resolveReady: (port: chrome.runtime.Port) => void;
  rejectReady: (error: Error) => void;
};

/** Each run owns an inactive extension tab and an HTTP/WebSocket-blocking DNR rule. */
export class ChromeSandboxHost implements SandboxHost {
  private readonly runs = new Map<string, HostRun>();
  private readonly earlyPorts = new Map<number, chrome.runtime.Port>();
  private queue: Promise<void> = Promise.resolve();
  private readonly initialized: Promise<void>;

  constructor() {
    chrome.runtime.onConnect.addListener((port) => this.connected(port));
    this.initialized = this.cleanupOrphans();
    void this.initialized.catch((error: unknown) => console.error("[vortex] sandbox cleanup failed", error));
  }

  private async cleanupOrphans(): Promise<void> {
    const [rules, tabs] = await Promise.all([
      chrome.declarativeNetRequest.getSessionRules(),
      chrome.tabs.query({ url: chrome.runtime.getURL(HOST_PATH) }),
    ]);
    const tabIds = tabs.flatMap((tab) => tab.id === undefined ? [] : [tab.id]);
    if (tabIds.length) await chrome.tabs.remove(tabIds);
    const ruleIds = rules.filter((rule) => rule.id >= RULE_START && rule.id < RULE_END).map((rule) => rule.id);
    if (ruleIds.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ruleIds });
  }

  private connected(port: chrome.runtime.Port): void {
    const tabId = port.sender?.tab?.id;
    if (port.name !== PORT_NAME || port.sender?.url !== chrome.runtime.getURL(HOST_PATH) || tabId === undefined) return;
    const run = [...this.runs.values()].find((entry) => entry.tabId === tabId && !entry.closed);
    if (!run) {
      this.earlyPorts.set(tabId, port);
      port.onDisconnect.addListener(() => this.earlyPorts.delete(tabId));
      return;
    }
    this.attach(run, port);
  }

  private attach(run: HostRun, port: chrome.runtime.Port): void {
    run.port = port;
    port.onMessage.addListener((event: unknown) => run.onEvent(event));
    port.onDisconnect.addListener(() => {
      if (!run.closed) run.onEvent({ type: "error", message: "Sandbox host disconnected" });
    });
    run.resolveReady(port);
  }

  private serial(work: () => Promise<void>): Promise<void> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => undefined);
    return result;
  }

  async start(runId: string, source: string, input: unknown, onEvent: (event: unknown) => void): Promise<void> {
    let resolveReady!: (port: chrome.runtime.Port) => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<chrome.runtime.Port>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    // Cancellation can reject before the tab and DNR setup finish.
    void ready.catch(() => undefined);
    const run: HostRun = { closed: false, onEvent, ready, resolveReady, rejectReady };
    this.runs.set(runId, run);
    try {
      await this.initialized;
      if (run.closed) throw vtxError(VtxErrorCode.TIMEOUT, "Sandbox was canceled during initialization");
      const tab = await chrome.tabs.create({ url: chrome.runtime.getURL(HOST_PATH), active: false });
      if (tab.id === undefined) throw vtxError(VtxErrorCode.TAB_NOT_FOUND, "Sandbox tab has no ID");
      run.tabId = tab.id;
      if (run.closed) throw vtxError(VtxErrorCode.TIMEOUT, "Sandbox was canceled while creating its tab");
      const early = this.earlyPorts.get(tab.id);
      if (early) { this.earlyPorts.delete(tab.id); this.attach(run, early); }
      await this.serial(async () => {
        if (run.closed) throw vtxError(VtxErrorCode.TIMEOUT, "Sandbox was canceled before network isolation");
        const rules = await chrome.declarativeNetRequest.getSessionRules();
        const used = new Set(rules.map((rule) => rule.id));
        let id = RULE_START;
        while (id < RULE_END && used.has(id)) id++;
        if (id === RULE_END) throw vtxError(VtxErrorCode.INVALID_PARAMS, "Sandbox DNR rule capacity exhausted");
        await chrome.declarativeNetRequest.updateSessionRules({ addRules: [{
          id, priority: 1,
          action: { type: "block" as chrome.declarativeNetRequest.RuleActionType },
          condition: { tabIds: [tab.id!], resourceTypes: RESOURCE_TYPES },
        }] });
        run.ruleId = id;
      });
      if (run.closed) throw vtxError(VtxErrorCode.TIMEOUT, "Sandbox was canceled before starting");
      const port = await run.ready;
      if (run.closed) throw vtxError(VtxErrorCode.TIMEOUT, "Sandbox was canceled before starting");
      port.postMessage({ type: "start", source, input });
    } catch (error) {
      await this.close(runId);
      if (run.tabId === undefined) this.runs.delete(runId);
      throw error;
    }
  }

  reply(runId: string, reply: { callId: number; result?: unknown; error?: unknown }): void {
    this.runs.get(runId)?.port?.postMessage({ type: "reply", ...reply });
  }

  async close(runId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) return;
    run.closed = true;
    run.rejectReady(new Error("Sandbox closed"));
    run.port?.disconnect();
    // The tab may still be getting created. start() checks closed after the await and calls close again.
    if (run.tabId === undefined) return;
    if (run.closePromise) return run.closePromise;
    const tabId = run.tabId;
    run.closePromise = (async () => {
      try {
        await chrome.tabs.remove(tabId);
      } catch (error) {
        // Only release the network rule when the sandbox tab is confirmed gone.
        if (!(error instanceof Error) || !error.message.includes("No tab with id")) throw error;
      }
      await this.serial(async () => {
        if (run.ruleId !== undefined) {
          const ruleId = run.ruleId;
          await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
          run.ruleId = undefined;
        }
      });
      this.runs.delete(runId);
    })();
    return run.closePromise;
  }
}
