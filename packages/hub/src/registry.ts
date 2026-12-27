import type { NormalizedDomainPolicy, VtxErrorPayload, VtxRequest, WireCompatibility } from "@vortex-browser/shared";
import type { WebSocket } from "ws";
import { compareBrowsers, matchBrowser } from "./browser-match.js";

export interface BrowserEntry {
  browserId: string;
  label: string;
  // 暂态字段：Step 3 引入 ws 依赖后再收窄为 WebSocket。
  ws: WebSocket | undefined;
  peerVersion: string;
  extensionVersion?: string;
  /** browser-agent hello 携带的 server/extension wire 版本及判定结果（health 证据）。 */
  serverWireVersion?: number;
  extensionWireVersion?: number;
  wireCompatible?: boolean;
  wireVerdict?: { server: WireCompatibility; extension: WireCompatibility };
  /** browser-agent hello 声明的能力（如 "domain-policy"）。 */
  capabilities?: Set<string>;
  /** 域名策略同步：最近一次下发 revision / 已确认 revision / 失败信息。 */
  policySyncRevision?: number;
  policyAckRevision?: number;
  policySyncError?: VtxErrorPayload;
  policyLastFingerprint?: string;
  /** Tabs whose previous owner's DNR rules have not yet been cleared successfully. */
  policyCleanupTabs?: Map<number, number>;
  policyManagedTabs?: Set<number>;
  buildStamp?: string;
  extDist?: string;
  repoRoot?: string;
  connectedAt: number;
  lastSeenAt: number;
  nmConnected: boolean;
  sessions: Set<string>;
  tabOwner: Map<number, string>;
  opener: Map<number, { openerTabId: number; at: number }>;
}

export type RequestSource = { session: SessionEntry; ws: WebSocket } |
  { session: SessionEntry; ws: null; sink: SessionEntry["sink"] };

export interface QueuedRequest {
  request: VtxRequest;
  source: RequestSource;
  browserId: string;
  deadline: number;
  retryCount: number;
  rebindUntil: number;
  timer: ReturnType<typeof setTimeout>;
}

export interface SessionEntry {
  sessionId: string;
  role: "mcp" | "cli";
  label: string;
  // 暂态字段：Step 3 引入 ws 依赖后再收窄为 WebSocket。
  ws: WebSocket | null;
  // HTTP/CLI 建的会话：跨进程调用间存活，不随附着上来的 WS 一起销毁
  virtual?: boolean;
  sink?: (frame: object) => void;
  wireVersion: number;
  connectedAt: number;
  lastSeenAt: number;
  browserId: string | null;
  lastBrowserId: string | null;
  rebindUntil: number;
  buffer: (QueuedRequest | { request: VtxRequest })[];
  ownedTabs: Set<number>;
  currentTabId: number | null;
  claiming: Promise<number> | null;
  /** 用户指定的浏览器偏好，存原始字符串以便浏览器晚到时仍能绑上 */
  browserPref: string | null;
  strictTab: boolean;
  /** 会话级域名策略（默认 null = 关闭）与 hub 权威 policyId。 */
  domainPolicy: NormalizedDomainPolicy | null;
  policyId: string | null;
}

export class SessionRegistry {
  private readonly records = new Map<string, SessionEntry>();

  get(sessionId: string): SessionEntry | undefined {
    return this.records.get(sessionId);
  }

  set(entry: SessionEntry): void {
    this.records.set(entry.sessionId, entry);
  }

  delete(sessionId: string): boolean {
    return this.records.delete(sessionId);
  }

  has(sessionId: string): boolean {
    return this.records.has(sessionId);
  }

  values(): MapIterator<SessionEntry> {
    return this.records.values();
  }

  entries(): MapIterator<[string, SessionEntry]> {
    return this.records.entries();
  }

  get size(): number {
    return this.records.size;
  }
}

export class BrowserRegistry {
  private readonly records = new Map<string, BrowserEntry>();

  get(browserId: string): BrowserEntry | undefined {
    return this.records.get(browserId);
  }

  set(entry: BrowserEntry): void {
    this.records.set(entry.browserId, entry);
  }

  delete(browserId: string): boolean {
    return this.records.delete(browserId);
  }

  has(browserId: string): boolean {
    return this.records.has(browserId);
  }

  values(): MapIterator<BrowserEntry> {
    return this.records.values();
  }

  entries(): MapIterator<[string, BrowserEntry]> {
    return this.records.entries();
  }

  keys(): MapIterator<string> {
    return this.records.keys();
  }

  forEach(callback: (value: BrowserEntry, key: string, map: BrowserRegistry) => void): void {
    this.records.forEach((value, key) => callback(value, key, this));
  }

  [Symbol.iterator](): MapIterator<[string, BrowserEntry]> {
    return this.records[Symbol.iterator]();
  }

  get size(): number {
    return this.records.size;
  }
}

/** 返回 null 表示当前无可用浏览器。纯函数，便于表驱动测试。 */
export type BrowserMapLike = Pick<ReadonlyMap<string, BrowserEntry>, "has" | "values">;

export function allocate(
  s: SessionEntry,
  browsers: BrowserMapLike,
): string | null {
  const compatible = (b: BrowserEntry): boolean => b.wireCompatible !== false;
  // 有偏好就每次现算，不降级到别的浏览器，避免静默跑错
  if (s.browserPref) {
    const matched = matchBrowser(s.browserPref, browsers);
    return matched && compatible(matched) ? matched.browserId : null;
  }
  // 粘性绑定优先保持不动（不兼容 wire 的浏览器不参与分配）。
  if (s.browserId) {
    const bound = [...browsers.values()].find((b) => b.browserId === s.browserId);
    if (bound && compatible(bound)) return bound.browserId;
  }
  // 原浏览器复归时优先恢复，保护 tab 状态。
  if (s.lastBrowserId) {
    const last = [...browsers.values()].find((b) => b.browserId === s.lastBrowserId);
    if (last && compatible(last)) return last.browserId;
  }

  const cands = [...browsers.values()].filter((b) => b.nmConnected && compatible(b));
  if (cands.length === 0) return null;
  cands.sort(compareBrowsers);
  return cands[0].browserId;
}
