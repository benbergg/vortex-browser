import WebSocket from "ws";
import type { VtxEvent, VtxRequest, VtxResponse } from "@vortex-browser/shared";
import {
  hubDeadlineFor,
  transportTimeoutFor,
  VtxEventType,
  VTX_WIRE_VERSION,
  welcomeWireCompatibility,
} from "@vortex-browser/shared";
import { eventStore } from "./lib/event-store.js";
import { currentSessionId } from "./lib/session-id.js";

// hub 把连接的第一帧当 hello，不是 hello 就 close(1008)。等 welcome 而非 open 才算连上，
// 否则请求会赶在握手完成前发出去。超时后仍放行：对端可能是不认 hello 的旧 server。
const WELCOME_TIMEOUT_MS = 1500;

interface PendingRequest {
  resolve: (resp: VtxResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

// 瞬态错误白名单（请求未触达场景，可安全重试）
const TRANSIENT_PATTERNS = [
  "Cannot access contents",
  "No tab with id",
  "Connection closed",
  "Failed to connect",
];

function isTransient(err: unknown): boolean {
  const msg = String((err as any)?.message ?? err);
  return TRANSIENT_PATTERNS.some((p) => msg.includes(p));
}

export function buildHello(sessionId: string): Record<string, unknown> {
  const pref = process.env.VORTEX_BROWSER?.trim();
  return {
    type: "hello",
    wireVersion: VTX_WIRE_VERSION,
    role: "mcp",
    sessionId,
    label: sessionId,
    ...(pref ? { preferBrowser: pref } : {}),
  };
}

export class RequestOutcomeUnknownError extends Error {
  constructor(reason: string) {
    super(`${reason}。操作结果未知，未自动重发。请先确认原浏览器和标签，核对页面状态或提交记录，确认未生效后再操作。`);
  }
}

class VortexClient {
  private ws: WebSocket | null = null;
  private connecting: Promise<void> | null = null;
  private pending = new Map<string, PendingRequest>();
  private requestCounter = 0;
  private port: number;
  private readonly sessionId: string;

  constructor(port: number) {
    this.port = port;
    this.sessionId = currentSessionId();
  }

  private async ensureConnected(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) return;
    if (this.connecting) return this.connecting;

    this.connecting = new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${this.port}/ws`);
      const connectTimeout = setTimeout(() => {
        ws.close();
        reject(new Error(`Failed to connect to vortex-server at localhost:${this.port} (timeout)`));
      }, 5000);

      let settled = false;
      let welcomeTimer: ReturnType<typeof setTimeout> | undefined;
      const ready = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(welcomeTimer);
        this.ws = ws;
        this.connecting = null;
        resolve();
      };

      ws.on("open", () => {
        clearTimeout(connectTimeout);
        ws.send(JSON.stringify(buildHello(this.sessionId)));
        welcomeTimer = setTimeout(ready, WELCOME_TIMEOUT_MS);
      });

      ws.on("message", (data) => {
        try {
          const msg = JSON.parse(data.toString());
          if (msg.type === "welcome") {
            const compat = welcomeWireCompatibility(msg, VTX_WIRE_VERSION);
            if (compat.verdict !== "compatible") {
              const incompatible = new Error(
                `Wire protocol incompatible: client wire version ${VTX_WIRE_VERSION}, ` +
                `hub supports ${compat.min ?? "unknown"}-${compat.max ?? "unknown"} ` +
                `(hub wireVersion=${String(msg.wireVersion)}, verdict=${compat.verdict}). ` +
                "Update and restart the hub and MCP client to compatible versions.",
              );
              if (!settled) {
                settled = true;
                this.connecting = null;
                clearTimeout(connectTimeout);
                clearTimeout(welcomeTimer);
                ws.close();
                reject(incompatible);
              } else {
                ws.close();
              }
              return;
            }
            ready();
            return;
          }
          // tool response：按 id 路由到 pending
          if (msg.id && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            p.resolve(msg as VtxResponse);
            return;
          }
          // 事件：无 id，有 event 字段（来自 vortex-server 透传的 VtxEvent）
          if (typeof msg.event === "string" && typeof msg.timestamp === "number") {
            eventStore.ingest(msg as VtxEvent);
          }
        } catch (err) {
          console.error("[vortex-mcp] message parse error:", err);
        }
      });

      ws.on("error", (err) => {
        clearTimeout(connectTimeout);
        clearTimeout(welcomeTimer);
        if (!settled) {
          settled = true;
          this.connecting = null;
          reject(new Error(`Failed to connect to vortex-server at localhost:${this.port}: ${err.message}`));
        }
      });

      ws.on("close", () => {
        clearTimeout(welcomeTimer);
        const wasConnected = this.ws !== null;
        this.ws = null;
        this.connecting = null;
        // 握手期就被关掉（hub 对非法 hello 回 1008）：别等 welcome 超时把死连接当可用
        if (!settled) {
          settled = true;
          reject(new Error(`Connection closed during handshake with vortex-server at localhost:${this.port}`));
        }
        // reject all pending
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new RequestOutcomeUnknownError("Connection closed before response"));
        }
        this.pending.clear();
        // F5: 曾经成功连接过，则把意外断开作为 EXTENSION_DISCONNECTED 事件
        // 注入 eventStore。首次连接失败（wasConnected=false）不推，避免误报。
        if (wasConnected) {
          eventStore.ingest({
            event: VtxEventType.EXTENSION_DISCONNECTED,
            data: { reason: "vortex-server WebSocket closed" },
            level: "urgent",
            timestamp: Date.now(),
          });
        }
      });
    });

    return this.connecting;
  }

  private async requestOnce(
    ws: WebSocket,
    action: string,
    params: Record<string, unknown>,
    tabId: number | undefined,
    hubTimeoutMs: number,
    signal?: InstanceType<typeof AbortController>["signal"],
    batchId?: string,
  ): Promise<VtxResponse> {
    signal?.throwIfAborted();
    const id = `mcp-${++this.requestCounter}-${Date.now()}`;
    // 传输超时比 hub 多一档，让 hub 的 TIMEOUT（带 action 与 hint）先到达调用方，
    // 而不是双方同 deadline 竞 race 后返回本地的 "no response"。
    const transportMs = transportTimeoutFor(hubTimeoutMs);
    const req: VtxRequest = {
      type: "request", action, params, id, sessionId: this.sessionId, timeoutMs: hubTimeoutMs,
      ...(tabId != null ? { tabId } : {}),
      ...(batchId !== undefined ? { batchId } : {}),
    };
    const payload = JSON.stringify(req);
    let abort: (() => void) | undefined;
    const result = new Promise<VtxResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RequestOutcomeUnknownError(`Timeout: no response for ${action} after ${transportMs}ms`));
      }, transportMs);

      this.pending.set(id, { resolve, reject, timer });
      if (signal) {
        abort = () => {
          const pending = this.pending.get(id);
          if (!pending) return;
          this.pending.delete(id);
          clearTimeout(pending.timer);
          reject(signal.reason);
        };
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) { abort(); return; }
      }

      try {
        ws.send(payload);
      } catch {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new RequestOutcomeUnknownError("WebSocket send failed"));
      }
    });
    try { return await result; }
    finally { if (abort) signal?.removeEventListener("abort", abort); }
  }

  /**
   * 仅在业务请求发送前重试连接。
   * @param hubTimeoutMs hub pending 的 deadline；省略时按 action 预算推导，
   *   本地传输超时再由它加一档推出
   */
  async request(
    action: string,
    params: Record<string, unknown>,
    tabId?: number,
    hubTimeoutMs?: number,
    maxRetries = 1,
    signal?: InstanceType<typeof AbortController>["signal"],
    batchId?: string,
    onlyConnected = false,
  ): Promise<VtxResponse> {
    // 缺省不能是扁平常量:内层预算 >30s 的 action 会让 hub 先 fire,归因就丢了
    const hubMs = hubTimeoutMs ?? hubDeadlineFor(action, params.timeout as number | undefined);
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try {
        if (!onlyConnected) await this.ensureConnected();
        if (this.ws?.readyState !== WebSocket.OPEN) throw new Error("Connection closed before send");
        break;
      } catch (err) {
        signal?.throwIfAborted();
        if (!isTransient(err)) throw err;
        if (signal || onlyConnected || attempt >= maxRetries) {
          throw new Error(`请求未发出：${err instanceof Error ? err.message : String(err)}`);
        }
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
    return this.requestOnce(this.ws, action, params, tabId, hubMs, signal, batchId);
  }
}

// 单例
let singleton: VortexClient | null = null;

/**
 * 发送请求到 vortex-server 并等待响应（复用长连接 + 自动重试）。
 */
export function sendRequest(
  action: string,
  params: Record<string, unknown>,
  port: number,
  tabId?: number,
  hubTimeoutMs?: number,
  signal?: InstanceType<typeof AbortController>["signal"],
  batchId?: string,
  onlyConnected = false,
): Promise<VtxResponse> {
  if (!singleton) singleton = new VortexClient(port);
  return singleton.request(action, params, tabId, hubTimeoutMs, signal || onlyConnected ? 0 : 1, signal, batchId, onlyConnected);
}
