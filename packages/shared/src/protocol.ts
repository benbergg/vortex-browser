import type { VtxErrorPayload } from "./errors.js";
import type { VtxEventLevel } from "./events.js";

export const VTX_WIRE_VERSION = 2;
/** 兼容门允许的 wire 版本区间；仅破坏性线缆变更才提升 min/max。 */
export const VTX_WIRE_MIN_VERSION = VTX_WIRE_VERSION;
export const VTX_WIRE_MAX_VERSION = VTX_WIRE_VERSION;
export const VTX_WIRE_VERSION_HEADER = "x-vortex-wire-version";

export interface WireRange {
  min: number;
  max: number;
}

export const VTX_WIRE_RANGE: WireRange = { min: VTX_WIRE_MIN_VERSION, max: VTX_WIRE_MAX_VERSION };

export type WireCompatibility =
  | "compatible"
  | "incompatible-below"
  | "incompatible-above"
  | "unknown-missing"
  | "unknown-unreadable";

export type VtxPeerRole = "mcp" | "cli" | "browser-agent";

export interface VtxHello {
  type: "hello";
  wireVersion: number;
  role: VtxPeerRole;
  sessionId?: string;
  browserId?: string;
  label?: string;
  peerVersion?: string;
  extensionVersion?: string;
  /** browser-agent：扩展 NmHello 报告的 wireVersion；缺失表示旧扩展（unknown）。 */
  extensionWireVersion?: number;
  /** browser-agent：连接扩展的 server 进程 wireVersion。 */
  serverWireVersion?: number;
  buildStamp?: string;
  extDist?: string;
  repoRoot?: string;
  preferBrowserId?: string;
  /** 浏览器偏好，可填 browserId 或可读的浏览器名（如 chrome / edge） */
  preferBrowser?: string;
  capabilities?: string[];
}

export interface VtxWelcome {
  type: "welcome";
  wireVersion: number;
  /** hub 支持的 wire 版本区间；旧 hub 缺失时客户端回退按 wireVersion 判定。 */
  minWireVersion?: number;
  maxWireVersion?: number;
  hubVersion: string;
  sessionId?: string;
  browserId?: string;
  assignedBrowserId?: string | null;
  assignedBrowserLabel?: string | null;
  strictTab?: boolean;
}

export interface VtxNotice {
  type: "notice";
  notice:
    | "browser-assigned"
    | "browser-lost"
    | "browser-restored"
    | "session-replaced"
    | "tab-adopted"
    | "hub-shutdown";
  browserId?: string | null;
  browserLabel?: string | null;
  tabId?: number;
  reason?: string;
}

export interface VtxHeartbeat {
  type: "heartbeat";
  timestamp: number;
  nmConnected?: boolean;
  tabCount?: number;
}

export interface VtxAgentCommand {
  type: "agent-command";
  id: string;
  command: "trusted-mode" | "relaunch-trusted" | "reload-extension" | "ext-dist-info";
  reason?: string;
}

export interface VtxBatchCancel {
  type: "batch-cancel";
  runId: string;
  sessionId: string;
  expiresAt: number;
}

export interface VtxAgentResult {
  type: "agent-result";
  id: string;
  result?: unknown;
  error?: VtxErrorPayload;
}

// ========== 客户端 <-> 中间件 ==========

export interface VtxRequest {
  type?: "request";
  action: string;
  params?: Record<string, unknown>;
  id: string;
  tabId?: number;
  sessionId?: string;
  /** 该请求所属会话当前激活的域名策略 id；无策略/旧端缺失。 */
  policyId?: string;
  /** Optional hub-validated callback batch scope for an individual bridge action. */
  batchId?: string;
  /** Hub-issued absolute expiry, checked again by the native-messaging bridge. */
  batchDeadline?: number;
  browserId?: string;
  tabIdBackfilled?: boolean;
  strictTab?: boolean;
  /** hub pending 的 deadline(ms)。缺省时 hub 用自身默认，见 timeout.ts 的阶梯 */
  timeoutMs?: number;
}

export interface VtxResponse {
  type?: "response";
  action: string;
  id: string;
  result?: unknown;
  error?: VtxErrorPayload;
  sessionId?: string;
  browserId?: string;
}

export interface VtxEvent {
  type?: "event";
  event: string;
  data: unknown;
  tabId?: number;
  frameId?: number;
  level?: VtxEventLevel;
  timestamp: number;
  browserId?: string;
  unowned?: boolean;
}

// ========== 中间件 <-> 扩展 (Native Messaging) ==========

export interface NmRequest {
  type: "tool_request";
  tool: string;
  args: Record<string, unknown>;
  requestId: string;
  tabId?: number;
  sessionId?: string;
  policyId?: string;
  batchId?: string;
  batchDeadline?: number;
  strictTab?: boolean;
}

export interface NmResponse {
  type: "tool_response";
  requestId: string;
  result?: unknown;
  error?: VtxErrorPayload;
}

export interface NmEvent {
  type: "event";
  event: string;
  data: unknown;
  tabId?: number;
  frameId?: number;
  level?: VtxEventLevel;
}

/** @deprecated 死类型：全仓没有生产者或消费者，仅保留协议兼容声明。 */
export interface NmResponseChunk {
  type: "tool_response_chunk";
  requestId: string;
  chunkIndex: number;
  totalChunks: number;
  data: string;
}

export interface NmPing {
  type: "ping";
}

export interface NmPong {
  type: "pong";
}

export interface NmHello {
  type: "hello";
  browserId: string;
  extensionVersion: string;
  /** 扩展构建期 wireVersion；旧扩展缺失，server/hub 按 unknown 处理。 */
  wireVersion?: number;
  /** 扩展支持的可选能力（如 "domain-policy"）；旧扩展缺失。 */
  capabilities?: string[];
  buildStamp?: string;
  label?: string;
}

/** 单个会话在一台浏览器上的域名策略快照。 */
export interface VtxPolicyEntry {
  sessionId: string;
  policyId: string;
  allowedDomains: string[];
  blockedDomains: string[];
  tabIds: number[];
}

/** Hub→browser-agent：全量重推当前活跃策略与受管 tabIds。 */
export interface VtxPolicySync {
  type: "policy-sync";
  epoch: string;
  revision: number;
  policies: VtxPolicyEntry[];
}

/** browser-agent→Hub：扩展应用 DNR 与映射后的确认（带失败原因）。 */
export interface VtxPolicyAck {
  type: "policy-ack";
  epoch: string;
  revision: number;
  error?: VtxErrorPayload;
}

/**
 * Server→Extension 控制消息。@since 0.4.0
 *
 * - `reload-extension`：server 端 watcher 检测到扩展 dist 变化后向扩展推送此消息，
 *   扩展侧调 `chrome.runtime.reload()` 自重载并读取新 dist，避免每次
 *   `pnpm -C packages/extension build` 后人工去 `chrome://extensions` 点刷新。
 * - `policy-sync`：转发 hub 下发的域名策略全量快照（@since 4.2.0）。
 */
export type NmControl =
  | { type: "control"; action: "reload-extension"; reason?: string }
  | {
    type: "control";
    action: "policy-sync";
    epoch: string;
    revision: number;
    policies: VtxPolicyEntry[];
  };

/** Extension→Server：域名策略 DNR/映射应用结果。 */
export interface NmPolicyAck {
  type: "policy_ack";
  epoch: string;
  revision: number;
  error?: VtxErrorPayload;
}

export type NmMessageFromServer = NmRequest | NmPing | NmControl;
export type NmMessageFromExtension = NmResponse | NmEvent | NmResponseChunk | NmPong | NmHello | NmPolicyAck;
export type NmMessage = NmMessageFromServer | NmMessageFromExtension;

export type VtxFrameFromClient = VtxHello | VtxRequest | VtxHeartbeat;
export type VtxFrameToClient = VtxWelcome | VtxNotice | VtxResponse | VtxEvent;
export type VtxFrameFromAgent = VtxHello | VtxHeartbeat | VtxResponse | VtxEvent | VtxAgentResult | VtxPolicyAck;
export type VtxFrameToAgent = VtxWelcome | VtxNotice | VtxRequest | VtxAgentCommand | VtxPolicySync | VtxBatchCancel;
