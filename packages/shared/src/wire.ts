import type {
  VtxAgentCommand,
  VtxAgentResult,
  VtxEvent,
  VtxFrameFromAgent,
  VtxFrameFromClient,
  VtxHeartbeat,
  VtxHello,
  VtxRequest,
  VtxResponse,
  VtxWelcome,
  VtxNotice,
  VtxPolicyAck,
  VtxPolicySync,
  WireCompatibility,
  WireRange,
} from "./protocol.js";

type FrameObject = Record<string, unknown>;

function asObject(raw: unknown): FrameObject | null {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as FrameObject)
    : null;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isHello(o: FrameObject): o is VtxHello & FrameObject {
  return (
    o.type === "hello" &&
    isNumber(o.wireVersion) &&
    (o.role === "mcp" || o.role === "cli" || o.role === "browser-agent")
  );
}

function isRequest(o: FrameObject): o is VtxRequest & FrameObject {
  return o.type === "request" && isString(o.action) && isString(o.id);
}

function isResponse(o: FrameObject): o is VtxResponse & FrameObject {
  return o.type === "response" && isString(o.action) && isString(o.id);
}

function isEvent(o: FrameObject): o is VtxEvent & FrameObject {
  return o.type === "event" && isString(o.event) && isNumber(o.timestamp) && "data" in o;
}

function isHeartbeat(o: FrameObject): o is VtxHeartbeat & FrameObject {
  return o.type === "heartbeat" && isNumber(o.timestamp);
}

function isWelcome(o: FrameObject): o is VtxWelcome & FrameObject {
  return o.type === "welcome" && isNumber(o.wireVersion) && isString(o.hubVersion);
}

function isNotice(o: FrameObject): o is VtxNotice & FrameObject {
  return (
    o.type === "notice" &&
    (o.notice === "browser-assigned" ||
      o.notice === "browser-lost" ||
      o.notice === "browser-restored" ||
      o.notice === "session-replaced" ||
      o.notice === "tab-adopted" ||
      o.notice === "hub-shutdown")
  );
}

function isAgentCommand(o: FrameObject): o is VtxAgentCommand & FrameObject {
  return (
    o.type === "agent-command" &&
    isString(o.id) &&
    (o.command === "trusted-mode" ||
      o.command === "relaunch-trusted" ||
      o.command === "reload-extension" ||
      o.command === "ext-dist-info")
  );
}

function isAgentResult(o: FrameObject): o is VtxAgentResult & FrameObject {
  return o.type === "agent-result" && isString(o.id);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString);
}

function isNumberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => typeof item === "number" && Number.isFinite(item));
}

function isPolicySync(o: FrameObject): o is VtxPolicySync & FrameObject {
  return (
    o.type === "policy-sync" &&
    isString(o.epoch) &&
    isNumber(o.revision) &&
    Array.isArray(o.policies) &&
    o.policies.every((entry) => {
      const p = asObject(entry);
      return !!p &&
        isString(p.sessionId) &&
        isString(p.policyId) &&
        isStringArray(p.allowedDomains) &&
        isStringArray(p.blockedDomains) &&
        isNumberArray(p.tabIds);
    })
  );
}

function isPolicyAck(o: FrameObject): o is VtxPolicyAck & FrameObject {
  return o.type === "policy-ack" && isString(o.epoch) && isNumber(o.revision);
}

/** legacy 请求必须没有 type，避免把显式 wire-2 帧误判为 wire-1。 */
export function isLegacyRequest(o: Record<string, unknown>): boolean {
  return o.type === undefined && isString(o.action) && isString(o.id);
}

export function classifyFromClient(raw: unknown): VtxFrameFromClient | null {
  const o = asObject(raw);
  if (!o) return null;
  if (isHello(o)) return o.role === "mcp" || o.role === "cli" ? o : null;
  if (isRequest(o) || isHeartbeat(o)) return o;
  if (isLegacyRequest(o)) return o as unknown as VtxRequest;
  return null;
}

export function classifyFromAgent(raw: unknown): VtxFrameFromAgent | null {
  const o = asObject(raw);
  if (!o) return null;
  if (isHello(o)) return o.role === "browser-agent" ? o : null;
  if (isHeartbeat(o) || isResponse(o) || isEvent(o) || isAgentResult(o) || isPolicyAck(o)) return o;
  return null;
}

/**
 * 判定对端报告的 wireVersion 是否落在本地支持区间内。
 * 缺失与不可解析分开报告，供调用方保留证据（不静默当作兼容）。
 */
export function negotiateWireCompatibility(
  required: WireRange,
  reported: unknown,
): WireCompatibility {
  if (reported === undefined || reported === null) return "unknown-missing";
  if (typeof reported !== "number" || !Number.isFinite(reported) || !Number.isInteger(reported) || reported <= 0) {
    return "unknown-unreadable";
  }
  if (reported < required.min) return "incompatible-below";
  if (reported > required.max) return "incompatible-above";
  return "compatible";
}

/**
 * 客户端按 welcome 校验自身 wireVersion 是否落在 hub 支持区间。
 * 兼容旧 hub：welcome 缺 min/max 时回退用 wireVersion 当单点区间。
 */
export function welcomeWireCompatibility(
  welcome: { wireVersion?: unknown; minWireVersion?: unknown; maxWireVersion?: unknown },
  clientVersion: number,
): { verdict: WireCompatibility; min: number | null; max: number | null } {
  const hasRange = welcome.minWireVersion !== undefined || welcome.maxWireVersion !== undefined;
  if (!hasRange) {
    const hubVersion = typeof welcome.wireVersion === "number" &&
      Number.isInteger(welcome.wireVersion) && welcome.wireVersion > 0
      ? welcome.wireVersion
      : undefined;
    if (hubVersion === undefined) return { verdict: "unknown-missing", min: null, max: null };
    return {
      verdict: negotiateWireCompatibility({ min: hubVersion, max: hubVersion }, clientVersion),
      min: hubVersion,
      max: hubVersion,
    };
  }
  if (
    typeof welcome.minWireVersion !== "number" ||
    typeof welcome.maxWireVersion !== "number" ||
    !Number.isInteger(welcome.minWireVersion) ||
    !Number.isInteger(welcome.maxWireVersion) ||
    welcome.minWireVersion <= 0 ||
    welcome.minWireVersion > welcome.maxWireVersion
  ) {
    return { verdict: "unknown-unreadable", min: null, max: null };
  }
  return {
    verdict: negotiateWireCompatibility(
      { min: welcome.minWireVersion, max: welcome.maxWireVersion },
      clientVersion,
    ),
    min: welcome.minWireVersion,
    max: welcome.maxWireVersion,
  };
}
