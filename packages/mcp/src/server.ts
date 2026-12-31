#!/usr/bin/env node

import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { watch, type FSWatcher } from "node:fs";
import { dirname } from "node:path";
import { homedir, platform as osPlatform } from "node:os";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
import { ensureHubRunning } from "@vortex-browser/hub/spawn";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { RequestOutcomeUnknownError, sendRequest } from "./client.js";
import { getToolDefs, getToolDef, resolveToolDef, setEnabledCaps } from "./tools/registry.js";
import { computeSchemaHash } from "./tools/schema-fingerprint.js";
import { buildInstructions } from "./instructions.js";
import { dispatchNewTool } from "./tools/dispatch.js";
import { timeoutLadder, splitDiagnosis, hubDeadlineFor } from "@vortex-browser/shared";
import { liftWaitForRefToTarget } from "./lib/wait-for-ref.js";
import { liftQueryRefToTarget } from "./lib/query-ref.js";
import { applyFingerprint, extractSignals, shouldRecover, type FingerprintOpt } from "./lib/fingerprint-apply.js";
import { runSequence, type SequenceStepInput, type OnFailure } from "./lib/sequence-run.js";
import { runCodeBatch } from "./lib/code-batch.js";
import { formatDispatchError } from "./lib/dispatch-error.js";
import {
  appendUsage,
  sanitizeClientId,
  sanitizeErrorCode,
  sanitizeToolName,
  usageLogEnabled,
} from "./usage-log.js";
import { VtxErrorCode as VtxErrorCodes } from "@vortex-browser/shared";
import { lookupIdentity } from "./lib/observe-render.js";
import { pickOtherBrowsers, type HealthBrowser } from "./lib/other-browsers.js";
import { ensureBrowserRunning, installedBrowsers } from "./lib/launch-browser.js";
export { dispatchNewTool };

// Read package.json via createRequire so the bundle works under both ts-node
// and the compiled dist layout. The relative path is resolved against this
// file's URL; vitest occasionally re-roots that URL, so swallow resolution
// errors and fall back to a sentinel rather than refusing to load the
// module (handleCallTool is unit-tested through this path).
const require_ = createRequire(import.meta.url);
export let MCP_VERSION = "0.0.0-test";
try {
  MCP_VERSION = (require_("../../package.json") as { version: string }).version;
} catch {
  // package.json not resolvable (test sandbox); MCP_VERSION stays at the
  // sentinel — production paths always succeed because dist/ ships next to
  // package.json.
}

/**
 * 工具集指纹见 tools/schema-fingerprint.ts（覆盖 name/action/description/schema）。
 * ping 响应里的 schemaHash 让拿到响应的客户端对比自己缓存的版本，
 * 判断 MCP server 是否被重启过（典型场景：merge 了新 PR 但客户端还没重启）。
 */
import {
  saveBase64Image,
  getImageSize,
  estimateImageBytes,
  fullPageTruncationWarning,
} from "./lib/image-utils.js";
import { eventStore } from "./lib/event-store.js";
import { VtxError, VtxErrorCode, type VtxEventLevel } from "@vortex-browser/shared";

type ContentItem =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/**
 * autoRecover 成功时写入 actResult.recovered 的结构。
 * 两种形态:成功(带新快照 id + observe 文本)和失败(snapshotId null + 错误说明)。
 * drift 仍原样返回 —— re-observe 失败不掩盖 drift。
 */
type RecoveredOut =
  | { snapshotId: string; observeText: string }
  | { snapshotId: null; error: string };

/** 普通 tool response 附加 piggyback 事件 */
function formatError(err: unknown): string {
  if (err instanceof VtxError) {
    const hint = err.extra?.hint ? `\nHint: ${err.extra.hint}` : "";
    return `Error [${err.code}]: ${err.message}${hint}`;
  }
  return (err as Error)?.message ?? String(err);
}

/**
 * 注入超时(PAGE_NOT_READY)的结构化证据：向 stderr 输出一行 JSON，可 grep。
 *
 * 为什么需要这条额外通道：**当前 MCP 错误文本**(formatDispatchError)不输出 context，
 * agent 只拿到 `Error [CODE]: message` + `Hint:`；历史采样未见工具错误的结构化日志
 * (hub 启动时在 packages/hub/src/main.ts:32 写一行 listening，且 packages/hub/src/spawn.ts:88-95
 * 把 hub 的 stdout/stderr 一并重定向进该文件，故该文件并非"永远只有一行"；要害是**当前没有
 * 通用的工具响应日志 sink**)，于是这类失败的取证只能靠 client 侧 transcript 转述，
 * 运维与 DAST 无法交叉核对。
 *
 * **留存边界**：这里只向 stderr 输出一行。该行**是否被持久留存取决于 MCP 客户端对子进程
 * stderr 的处理**（MCP stdio 规范允许客户端捕获、转发或忽略）；本项目**未内置日志文件
 * sink**，本轮**也未验证客户端侧的留存行为**。
 *
 * 字段边界：只取 extras 里已有的四个诊断字段(module/tabId/frameId/timeoutMs)并逐个做类型
 * 校验；固定字段(code/ts/vortex/source)完全由代码构造，**不被 extras 里的同名键覆盖**；
 * message(可能含页面内容)、selector/snapshotId 以及 extras 中的任何多余键**一律不输出**；
 * 非 PAGE_NOT_READY 不输出，避免噪音。
 * **不改动**返回给 agent 的文本——这是额外通道，不是把内部字段泄给 agent。
 */
function logInjectTimeoutEvidence(err: { code: string; context?: { extras?: unknown } }): void {
  if (err.code !== "PAGE_NOT_READY") return;
  const extras = err.context?.extras;
  // 数组也是 object，排除掉：extras 的契约是键值对
  if (!extras || typeof extras !== "object" || Array.isArray(extras)) return;
  const rec = extras as Record<string, unknown>;
  // 先做类型校验再输出：module 与 timeoutMs 缺任一，说明这不是 page-side 注入超时
  // (未来别的 PAGE_NOT_READY 生产者可能不带这些字段)，输出了会污染注入超时的统计。
  if (typeof rec.module !== "string") return;
  if (typeof rec.timeoutMs !== "number") return;
  const line = JSON.stringify({
    // 固定字段在此构造，且下面只按名字取四个白名单字段 → extras 的同名键无法覆盖它们
    vortex: "page_not_ready",
    source: "page-side-loader",
    ts: new Date().toISOString(),
    code: err.code,
    module: rec.module,
    tabId: typeof rec.tabId === "number" ? rec.tabId : null,
    frameId: typeof rec.frameId === "number" ? rec.frameId : null,
    timeoutMs: rec.timeoutMs,
  });
  process.stderr.write(`${line}\n`);
}

function normalizeReloadError(
  error: unknown,
  fallbackMessage: string,
  fallbackHint: string,
): { code: VtxErrorCode; message: string; hint: string } {
  const payload = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const rawCode = payload.code;
  const hasMessage = typeof payload.message === "string" && payload.message.length > 0;
  const code =
    typeof rawCode === "string" && Object.values(VtxErrorCode).includes(rawCode as VtxErrorCode)
      ? rawCode as VtxErrorCode
      : VtxErrorCode.INTERNAL_ERROR;
  const message = hasMessage
    ? payload.message as string
    : fallbackMessage;
  const hint = typeof payload.hint === "string" && payload.hint.length > 0
    ? payload.hint
    : fallbackHint;
  return { code, message, hint };
}

function withEvents(content: ContentItem[]): { content: ContentItem[] } {
  const events = eventStore.drain();
  if (events.length > 0) {
    content.push({
      type: "text",
      text: `[vortex-events] ${events.length} event(s) delivered:\n${JSON.stringify(events, null, 2)}`,
    });
  }
  return { content };
}

export function computeSnapshotHash(id: string | null): string | null {
  if (!id) return null;
  return createHash("sha256").update(id).digest("hex").slice(0, 4);
}

let activeSnapshotId: string | null = null;
let activeSnapshotHash: string | null = null;
// 缺陷⑤ (2026-06-07 v4 淘宝评测): 同时记 active snapshot 的 tabId,
// 在 resolveTargetParam 入口与本次调用 args.tabId 比对, 防止 bare ref
// 跨导航/跨 tab 绕过 v0.8 hash 严判。null = 尚未 observe 过 (等同无 snapshot)。
let activeSnapshotTabId: number | null = null;
// query 产出第二个 snapshot 后，裸 ref 不再有安全的归属语义；新 observe
// 会把它重置为单 producer 兼容状态。
let querySnapshotRegistered = false;

const PORT = parseInt(process.env.VORTEX_PORT ?? "6800");
const DEFAULT_TIMEOUT = parseInt(process.env.VORTEX_TIMEOUT_MS ?? "30000");
const LARGE_IMAGE_BYTES = 500_000;   // 超过 500KB 的图片默认切 file 模式
// 非图片响应默认 100KB 截断,保护真 agent 上下文不被刷爆。可经 env 覆盖:
// 程序化客户端(如 vortex-bench 的 snapshot 序列化,结果 client→server→client 不进
// agent 上下文)需要完整大响应,设高 VORTEX_RESPONSE_SIZE_LIMIT 即可。非法值回落默认。
const RESPONSE_SIZE_LIMIT = (() => {
  const raw = process.env.VORTEX_RESPONSE_SIZE_LIMIT;
  const n = raw !== undefined ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 100_000;
})();

let lastUsedBrowser: string | null = null;

/**
 * 自重启机制（@since 0.4.0）：
 *
 * MCP server 作为 Claude Code 的 stdio 子进程长驻，每次 `pnpm -r build` 刷新 dist
 * 后，若 server 不重启，Claude 就永远看不到新工具 schema（典型踩坑）。
 *
 * 方案：watch 自身所在 dist 目录，`.js` 变更即标记 pendingRestart，等 inflight
 * 请求归零后 `process.exit(0)`。Claude Code 的 MCP stdio client 在子进程退出后
 * 下次 tool_call 触发自动 respawn，读到最新 schema。
 *
 * 关键安全点：
 *  - 必须等 inflight=0 才 exit，否则正在处理的请求会丢响应。
 *  - 不 watch src/（只 watch dist/），避免 dev 模式频繁误触发。
 *  - VORTEX_MCP_NO_AUTO_RESTART=1 提供 opt-out（CI 环境可关闭）。
 */
let inflight = 0;
let pendingRestart = false;
const AUTO_RESTART = process.env.VORTEX_MCP_NO_AUTO_RESTART !== "1";

function maybeExitAfterDrain(): void {
  if (pendingRestart && inflight === 0) {
    process.stderr.write(
      "[vortex-mcp] dist changed and inflight drained; exiting for Claude Code to respawn with fresh schema.\n",
    );
    // setImmediate 给 stderr 一次 flush 机会
    setImmediate(() => process.exit(0));
  }
}

function installAutoRestart(): void {
  if (!AUTO_RESTART) return;
  // supervised 下生命周期由 supervisor 接管,child 不自杀(否则与 supervisor 抢重启,
  // 且 child exit 会被 supervisor 当作崩溃二次拉起)。见 0010 设计文档。
  if (process.env.VORTEX_MCP_SUPERVISED === "1") {
    process.stderr.write(
      "[vortex-mcp] supervised mode; self-restart watcher disabled (supervisor owns lifecycle).\n",
    );
    return;
  }
  // __dirname 等价：本文件所在目录（dist/src/ 在运行期，src/ 在测试期——后者 fs.watch 也能跑）
  const here = dirname(fileURLToPath(import.meta.url));
  try {
    const watcher: FSWatcher = watch(here, { recursive: true }, (eventType, filename) => {
      if (eventType !== "change" && eventType !== "rename") return;
      if (!filename || !filename.endsWith(".js")) return;
      if (pendingRestart) return; // already armed
      pendingRestart = true;
      process.stderr.write(
        `[vortex-mcp] dist file changed (${filename}); will exit after current requests drain.\n`,
      );
      maybeExitAfterDrain();
    });
    // FSWatcher extends EventEmitter 但 @types/node 25 的 FSWatcher 接口经过
    // InternalEventEmitter<EventMap<...>> 重写, tsc 5.x 严格模式 + bundler 解析
    // 找不到 .on。运行时 watcher.on() 正确(继承自 EventEmitter), 仅类型层歧义。
    // 用 @ts-ignore 而不是 @ts-expect-error：类型层 on 的可见性随 @types/node 版本变化
    // (20.x 可见 / 25.x 不可见)，@ts-expect-error 在"无错"的那一侧会变成 TS2578 未使用指令。
    // 保留 watcher.on 字面量 (tests/self-restart.test.ts:62 source-lock 验证)。
    // @ts-ignore - 抑制类型层 on 缺失, 运行时正确。
    watcher.on("error", (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[vortex-mcp] fs.watch failed: ${msg}; auto-restart disabled.\n`);
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[vortex-mcp] fs.watch init failed: ${msg}; auto-restart disabled.\n`);
  }
}

export const SERVER_INFO = { name: "vortex", version: MCP_VERSION };

export const server = new Server(SERVER_INFO, {
  capabilities: { tools: {} },
  // 握手时把使用契约下发（同一份真值来自 contract.ts，见 instructions.ts）。
  instructions: buildInstructions(MCP_VERSION),
});

server.setRequestHandler(ListToolsRequestSchema, async () => {
  const defs = getToolDefs();
  return {
    tools: defs.map((def) => ({
      name: def.name,
      description: def.description,
      inputSchema: def.schema,
    })),
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  inflight++;
  try {
    return await handleToolCallWithUsage(request, extra.signal);
  } finally {
    inflight--;
    maybeExitAfterDrain();
  }
});

/**
 * 工具调用 + 使用遥测。抛出的异常也记一行（UNHANDLED）后原样抛出：
 * 不记就等于丢掉最需要诊断的一类失败。
 */
async function handleToolCallWithUsage(
  request: { params: { name: string; arguments?: unknown } },
  signal?: InstanceType<typeof AbortController>["signal"],
): Promise<{ content: ContentItem[]; isError?: boolean }> {
  const started = Date.now();
  try {
    const blocked = await precheckBrowser(request.params.name);
    const result = blocked ?? await handleCallTool(request, signal);
    recordUsage(request.params.name, request.params.arguments, result, Date.now() - started);
    return result;
  } catch (err) {
    recordUsage(
      request.params.name,
      request.params.arguments,
      { content: [{ type: "text", text: "" }], isError: true },
      Date.now() - started,
      "UNHANDLED",
    );
    throw err;
  }
}

/**
 * 落一行使用遥测（默认关，见 usage-log.ts）。
 * 只在服务端真跑过一次调用时才有意义，故挂在 SDK 入口（handleCallTool 的所有出口都经过它）。
 *
 * 隐私边界（2026-10-30 codex 复核后收紧）：**tool / errorCode / client 三个字段
 * 都是外部可控字符串**，直接落盘会把用户误填的 URL、客户端自报的敏感标识带进本机日志。
 * 故：tool 只保留**已注册**的工具名，errorCode 只保留**已知错误码**，client 只保留
 * 严格匹配 [A-Za-z0-9._-]{1,64} 的标识（否则归 unknown）。三个字段都不会原样落盘外部文本。
 */
function recordUsage(
  toolName: string,
  args: unknown,
  result: { content?: Array<{ type: string; text?: string }>; isError?: boolean },
  durationMs: number,
  errorCode?: string | null,
): void {
  if (!usageLogEnabled()) return;
  const text = (result.content ?? [])
    .map((c) => (typeof c?.text === "string" ? c.text : ""))
    .join("");
  const codeMatch = /Error \[([A-Z_]+)\]/.exec(text);
  let argLen = 0;
  try {
    argLen = JSON.stringify(args ?? {}).length;
  } catch {
    argLen = 0; // 不可序列化的入参不记长度，也不因此让调用失败
  }
  appendUsage({
    ts: new Date().toISOString(),
    tool: sanitizeToolName(toolName, (n) => Boolean(resolveToolDef(n))),
    outcome: result.isError ? "error" : "ok",
    // 只接受已知 vortex 错误码；未带错误码的失败（如 Unknown tool）标 UNKNOWN
    errorCode: result.isError
      ? sanitizeErrorCode(errorCode ?? (codeMatch ? codeMatch[1] : null), KNOWN_ERROR_CODES)
      : null,
    durationMs,
    argLen,
    resultLen: text.length,
    client: clientId(),
    pid: process.pid,
  });
}

/** 已知 vortex 错误码集合（外部给的大写文本不在其中 → 归 UNKNOWN） */
const KNOWN_ERROR_CODES = new Set<string>(Object.values(VtxErrorCodes));

/** 客户端标识：只保留严格形态的 name@version，否则归 unknown（不落外部原文） */
function clientId(): string | null {
  try {
    const v = (server as unknown as { getClientVersion?: () => { name?: string; version?: string } | undefined })
      .getClientVersion?.();
    const raw = v?.name ? (v.version ? `${v.name}@${v.version}` : v.name) : null;
    return sanitizeClientId(raw);
  } catch {
    return null;
  }
}

/**
 * 调用前确保有浏览器可用，没有就尝试拉起。
 *
 * 只挂在 SDK 入口，不进 handleCallTool —— 后者是单元测试的入口，
 * 放进去会让测试依赖本机是否真的开着浏览器。
 */
async function precheckBrowser(
  toolName: string,
): Promise<{ content: ContentItem[]; isError?: boolean } | null> {
  // vortex_browser 本身要能在零浏览器时应答，不能被预检挡住
  if (toolName === "vortex_browser" || !getToolDef(toolName)) return null;
  try {
    if (await ensureBrowserForCall() !== "launched-timeout") return null;
    return {
      isError: true,
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          error: "BROWSER_LAUNCHING",
          message: "Browser was launched but its extension has not connected yet; retry in a few seconds.",
        }, null, 2),
      }],
    };
  } catch (error) {
    return { isError: true, content: [{ type: "text" as const, text: formatError(error) }] };
  }
}

async function ensureBrowserForCall(): Promise<"ready" | "launched-timeout" | "unsupported"> {
  await ensureHubRunning({ port: PORT, role: "mcp" });
  return ensureBrowserRunning({
    pref: process.env.VORTEX_BROWSER?.trim(),
    lastUsed: lastUsedBrowser ?? undefined,
    installed: installedBrowsers(homedir(), osPlatform()),
    platform: osPlatform(),
  });
}

// Exported for unit tests so the vortex_observe special path (and the
// activeSnapshotId follow-on) can be exercised without standing up the MCP
// transport. Production callers still go through the SDK request handler
// registered above.
export async function handleCallTool(
  request: { params: { name: string; arguments?: unknown } },
  signal?: InstanceType<typeof AbortController>["signal"],
): Promise<{ content: ContentItem[]; isError?: boolean }> {
  const { name, arguments: args } = request.params;
  const toolDef = resolveToolDef(name);

  if (!toolDef) {
    return {
      isError: true,
      content: [{ type: "text" as const, text: `Unknown tool: ${name}` }],
    };
  }

  const params = (args ?? {}) as Record<string, unknown>;

  if (toolDef.action === "__mcp_code__") {
    try {
      const result = await runCodeBatch(params, (action, args, tabId, signal, batchId, onlyConnected) =>
        sendRequest(action, args, PORT, tabId, undefined, signal, batchId, onlyConnected), signal);
      return { content: [{ type: "text" as const, text: JSON.stringify({ result }) }] };
    } catch (error: unknown) {
      return { isError: true, content: [{ type: "text" as const, text: formatError(error) }] };
    }
  }

  // 特殊 tool: vortex_events（合并原三个 __mcp_events_*__ 分支）
  if (toolDef.name === "vortex_events") {
    const op = params.op as string;
    if (op === "subscribe") {
      const subId = eventStore.subscribe({
        types: params.types as string[] | undefined,
        minLevel: params.minLevel as VtxEventLevel | undefined,
        tabId: params.tabId as number | undefined,
      });
      return withEvents([{
        type: "text" as const,
        text: JSON.stringify({
          subscriptionId: subId,
          note: "Events will be piggybacked to subsequent tool responses in a `[vortex-events]` text item.",
        }, null, 2),
      }]);
    }
    if (op === "unsubscribe") {
      const ok = eventStore.unsubscribe(params.subscriptionId as string);
      return withEvents([{
        type: "text" as const,
        text: JSON.stringify({ unsubscribed: ok }, null, 2),
      }]);
    }
    if (op === "drain") {
      let flushed: { notice: number; info: number } = { notice: 0, info: 0 };
      try {
        const resp = await sendRequest("events.drain", {}, PORT, undefined, 5000);
        const result = (resp.result ?? {}) as { flushed?: { notice: number; info: number } };
        if (result.flushed) flushed = result.flushed;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const events = eventStore.drain();
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({ events, flushed, note: `flush failed: ${msg}` }, null, 2),
          }],
        };
      }
      const events = eventStore.drain();
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ events, flushed }, null, 2),
        }],
      };
    }
    return {
      isError: true,
      content: [{ type: "text" as const, text: `Unknown events op: ${op}` }],
    };
  }

  // 特殊 tool: vortex_domain_policy（cap:policy，session 级域名策略配置）
  if (toolDef.action === "__mcp_domain_policy__") {
    const op = params.op;
    if (op !== "get" && op !== "set") {
      return {
        isError: true,
        content: [{ type: "text" as const, text: "domain_policy: op must be 'get' or 'set'" }],
      };
    }
    const action = op === "set" ? "domainPolicy.set" : "domainPolicy.get";
    const requestParams: Record<string, unknown> = op === "set"
      ? (Object.prototype.hasOwnProperty.call(params, "policy") ? { policy: params.policy } : {})
      : {};
    try {
      const resp = await sendRequest(action, requestParams, PORT, undefined, 5000);
      if (resp.error) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: formatDispatchError(resp.error) }],
        };
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify(resp.result ?? null, null, 2) }],
      };
    } catch (error: unknown) {
      return {
        isError: true,
        content: [{
          type: "text" as const,
          text: formatError(error),
        }],
      };
    }
  }

  // 特殊 tool: vortex_ping（MCP 自身诊断 + 版本指纹，@since 0.4.0）
  if (toolDef.action === "__mcp_ping__") {
    try {
      const { getBareRefStats } = await import("./lib/ref-parser.js");
      const [tabsResp, versionResp] = await Promise.allSettled([
        sendRequest("tab.list", {}, PORT, undefined, 5000),
        sendRequest("diagnostics.version", {}, PORT, undefined, 5000),
      ]);
      const tabs =
        tabsResp.status === "fulfilled" && Array.isArray(tabsResp.value.result)
          ? tabsResp.value.result
          : [];
      const versionInfo =
        versionResp.status === "fulfilled"
          ? (versionResp.value.result as {
              extensionVersion?: string;
              actionCount?: number;
              actions?: string[];
            } | undefined) ?? {}
          : {};
      const toolCount = getToolDefs().length;
      const schemaHash = computeSchemaHash(getToolDefs());

      // 版本漂移检测：MCP 与扩展的语义主版本不一致时给出明显提示。
      const extVersion = versionInfo.extensionVersion;
      const versionDrift =
        extVersion && extVersion !== "unknown" && extVersion !== MCP_VERSION
          ? `MCP (${MCP_VERSION}) ≠ extension (${extVersion}). Rebuild + reload may be needed.`
          : undefined;
      // 扩展太旧时，它汇报的 actions 不会包含 diagnostics.version，此时 versionInfo 为空。
      const diagnosticsSupported = typeof extVersion === "string";

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "ok",
            vortexServer: `localhost:${PORT}`,
            tabCount: tabs.length,
            timeoutMs: DEFAULT_TIMEOUT,
            mcpVersion: MCP_VERSION,
            extensionVersion: extVersion ?? "unknown",
            schemaHash,
            toolCount,
            extensionActionCount: versionInfo.actionCount ?? null,
            diagnosticsSupported,
            bareRefUsage: getBareRefStats(),
            ...(versionDrift ? { warning: versionDrift } : {}),
          }, null, 2),
        }],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{
          type: "text" as const,
          text: `vortex-server unreachable at localhost:${PORT}.\n${err.message}\n\nTo start: cd /path/to/vortex && pnpm --filter @vortex-browser/server start`,
        }],
      };
    }
  }

  // dev-only: vortex_dev_reload —— rebuild 扩展后按需重载并验证新代码生效(cap:dev)。
  // 触发 server 推 reload-extension → chrome.runtime.reload() → 轮询 diagnostics.version
  // 的 buildStamp 直到变化(= 新 dist 已加载)。验证由**存活的本 MCP 进程**做,因为
  // 重载会杀掉触发它的 server 进程(新 SW spawn 新 host + killOldProcess 收旧)。
  if (toolDef.action === "__mcp_dev_reload__") {
    const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : 15000;
    const startedAt = Date.now();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    // 1. 记录重载前的 buildStamp(扩展未连则留空,触发步骤会给出明确错误)
    //    顺带取当前绑定的 browserId:多浏览器在线时 hub 无法自行选择(见步骤 2)
    let fromStamp: string | undefined;
    let boundBrowserId: string | undefined;
    try {
      const before = await sendRequest("diagnostics.version", {}, PORT, undefined, 5000);
      fromStamp = (before.result as { buildStamp?: string } | undefined)?.buildStamp;
      boundBrowserId = before.browserId;
    } catch {
      /* SW 可能此刻未连,继续尝试触发 */
    }

    // 2. 触发 server 推送 reload-extension 控制消息
    //    必须显式带 browserId:Chrome+Edge 同时在线时 hub 会以 "browserId 必填" 拒绝,
    //    而本工具 schema 无该参数 → 调用方无路可走(2026-08-11 live 实测)。语义上也该
    //    重载「当前绑定的那个浏览器」,而非要求调用方指定。
    let targetStamp: string | null = null;
    try {
      const r = await fetch(`http://localhost:${PORT}/dev/reload-extension`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(boundBrowserId ? { browserId: boundBrowserId } : {}),
      });
      const body = (await r.json()) as {
        ok?: boolean;
        targetStamp?: string | null;
        error?: { code?: unknown; message?: unknown; hint?: unknown };
      };
      if (!r.ok || body.ok === false) {
        const normalized = normalizeReloadError(
          body.error,
          `reload trigger failed (HTTP ${r.status})`,
          boundBrowserId === undefined
            ? "diagnostics.version 未返回 browserId；本次 reload 请求被 vortex-server 拒绝，请检查当前浏览器连接后重试。"
            : `diagnostics.version 曾返回 browserId=${boundBrowserId}；本次 reload 请求被 vortex-server 拒绝，请依据错误信息处理。`,
        );
        return {
          isError: true,
          content: [{ type: "text" as const, text: formatDispatchError(normalized) }],
        };
      }
      targetStamp = body.targetStamp ?? null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: "text" as const,
          text: formatDispatchError({
            code: VtxErrorCode.INTERNAL_ERROR,
            message: `vortex-server unreachable at localhost:${PORT} (cannot trigger reload).\n${msg}`,
            hint: `确认 localhost:${PORT} 的 vortex-server 正在运行后重试`,
          }) }],
      };
    }

    // 2.5 扩展已经就是这份 dist:stamp 不可能变,轮询必然空转到超时并报假失败
    //     (2026-08-11 live:白等 15s 后 RELOAD_TIMEOUT + 误导性 C1 路径错配提示)
    if (targetStamp && fromStamp && targetStamp === fromStamp) {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({
          reloaded: false,
          alreadyCurrent: true,
          fromStamp,
          targetStamp,
          waitedMs: Date.now() - startedAt,
          note: "Extension already runs this exact build; nothing to reload.",
        }, null, 2) }],
      };
    }

    // 3. 轮询 diagnostics.version,直到 buildStamp 变化(= SW 已重载并换到新 dist)
    await sleep(300); // 给 chrome.runtime.reload()(setTimeout 50ms + 进程切换)起步余地
    let toStamp: string | undefined;
    while (Date.now() - startedAt < timeoutMs) {
      try {
        const resp = await sendRequest("diagnostics.version", {}, PORT, undefined, 3000);
        const stamp = (resp.result as { buildStamp?: string } | undefined)?.buildStamp;
        if (stamp && stamp !== fromStamp) { toStamp = stamp; break; }
      } catch {
        /* 重载窗口内 server 进程被换/WS 断开 = 瞬态,继续轮询(client 懒重连) */
      }
      await sleep(500);
    }

    const waitedMs = Date.now() - startedAt;
    if (!toStamp) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: formatDispatchError({
          code: VtxErrorCode.TIMEOUT,
          message:
            `vortex_dev_reload timed out waiting for buildStamp to change; ` +
            `fromStamp=${fromStamp ?? "none"}; targetStamp=${targetStamp ?? "none"}; waitedMs=${waitedMs}`,
          hint:
            "buildStamp 未在超时内变化。可能:① chrome.runtime.reload() 未生效;" +
            "② Chrome 加载的扩展 dist 与本 server 服务的 dist 不是同一个(C1 路径错配)——" +
            "为当前 worktree 跑 `node packages/server/dist/bin/vortex-server.js install` 后重载扩展。",
        }) }],
      };
    }

    // 4. 强校验:扩展实际 buildStamp 应 == 本 server dist 的 targetStamp,不一致即 C1
    const mismatch = targetStamp != null && toStamp !== targetStamp;
    return {
      content: [{ type: "text" as const, text: JSON.stringify({
        reloaded: true,
        fromStamp: fromStamp ?? null,
        toStamp,
        targetStamp,
        waitedMs,
        ...(mismatch ? {
          warning:
            "加载的扩展 buildStamp 与本 server 服务的 dist 不一致(C1)。重载生效了,但 Chrome 里 " +
            "加载的可能是另一个 worktree 的 dist——确认你 rebuild 的 dist 正是 Chrome 加载的那个。",
        } : {}),
      }, null, 2) }],
    };
  }

  // observe.snapshot 专用分发：compact → 紧凑文本，full → 原 JSON pretty
  // PR #4 把 vortex_observe 的 toolDef.action 从 "observe.snapshot" 改成 "L4.observe"，
  // 这条 condition 必须同时识别两者，否则 v0.6 vortex_observe 会绕开整个 special
  // path（含 activeSnapshotId tracking + compact rendering），导致后续 @eN ref 全部
  // STALE_SNAPSHOT，且 observe 输出退化为 60KB raw JSON。
  const isObserveTool =
    toolDef.name === "vortex_observe" || toolDef.action === "observe.snapshot";
  if (isObserveTool) {
    const detail = (params.detail as "compact" | "full") ?? "compact";
    const { scope, filter, tabId, timeout, target, detail: _detail, ...rest } = params;
    // 专用路径曾把 timeout 摘走却没塞回 next，handler 拿不到内层预算，且传输与内层
    // 同 deadline 竞 race。与通用路径共用同一阶梯。
    const ladder = timeoutLadder(timeout as number | undefined, DEFAULT_TIMEOUT);
    // v0.6 schema 暴露 scope/filter 而非 v0.5 的 viewport/filter；在此 reshape，
    // 与 dispatch.ts case "vortex_observe" 保持等价（special path 会先 return，
    // 不会再落到 dispatchNewTool）。
    const next: Record<string, unknown> = { ...rest, ...(params.cursor === undefined ? { format: detail } : {}) };
    if (ladder.inner !== undefined) next.timeout = ladder.inner;
    if (scope === "full") next.viewport = "full";
    else if (scope === "viewport") next.viewport = "visible";
    if (filter !== undefined) next.filter = filter;
    // 目标局部观察:target = CSS selector 或旧快照里的 @ref。
    // ref 先用**当前活跃快照**解析成 index + snapshotId(旧 ref 在新快照前解析),
    // CSS 原样落成 selector —— 扩展只认 selector / index+snapshotId。
    if (typeof target === "string" && target !== "") {
      const { resolveTargetParam } = await import("./lib/ref-parser.js");
      const currentTabId = typeof tabId === "number" ? tabId : null;
      let resolved: Awaited<ReturnType<typeof resolveTargetParam>>;
      try {
        resolved = resolveTargetParam(
          target,
          activeSnapshotId,
          activeSnapshotHash,
          activeSnapshotTabId,
          currentTabId,
          querySnapshotRegistered,
        );
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: formatError(err) }],
        };
      }
      if (resolved.selector) next.selector = resolved.selector;
      if (resolved.index != null) {
        next.index = resolved.index;
        next.snapshotId = resolved.snapshotId;
        // 保留显式 frameId，让扩展校验它与 ref 绑定的 frame 是否一致。
        if (next.frameId == null && resolved.frameId != null && resolved.frameId !== 0) next.frameId = resolved.frameId;
      }
    }
    // 始终用显式 "observe.snapshot" 作为发到 extension 的 action（toolDef.action
    // 在 v0.6 是 "L4.observe"，extension 端无对应 handler）。
    // hub deadline 由 action 预算推导，不被调用方小 timeout 挤压
    const resp = await sendRequest(
      "observe.snapshot",
      next,
      PORT,
      tabId as number | undefined,
      hubDeadlineFor("observe.snapshot", timeout as number | undefined),
    );
    if (resp.error) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: `Error [${resp.error.code}]: ${resp.error.message}` }],
      };
    }
    // 追踪活跃 snapshotId，供后续动作工具 target 翻译使用
    const snapshotResult = resp.result as { snapshotId?: string };
    if (snapshotResult?.snapshotId) {
      activeSnapshotId = snapshotResult.snapshotId;
      activeSnapshotHash = computeSnapshotHash(snapshotResult.snapshotId);
      querySnapshotRegistered = false;
      // 缺陷⑤ (2026-06-07 v4 淘宝评测): 同步记 activeSnapshotTabId 用于
      // tab 维度校验, 防止 bare ref 跨导航绕过 v0.8 hash 严判。tabId 在
      // observe 调用 args 中, 上方 const { scope, filter, tabId, timeout, ...rest }
      // 已解构。若未传 tabId, 保持 null, resolveTargetParam 不强制校验。
      activeSnapshotTabId =
        typeof tabId === "number" ? tabId : null;
    }
    if (detail === "compact") {
      const { renderObserveTree } = await import("./lib/observe-render.js");
      // a11y-tree: compact 输出升级为嵌套树（设计 20260610）。includeBoxes 透传。
      const includeBoxes = params.includeBoxes === true;
      // T4-diff: 把 LLM 传入的 prevSnapshotId 合并进 result，渲染层负责 diff 计算。
      const prevSnapshotId = typeof params.prevSnapshotId === "string" ? params.prevSnapshotId : undefined;
      const resultWithDiff = prevSnapshotId
        ? { ...(resp.result as object), prevSnapshotId }
        : resp.result;
      let text = renderObserveTree(resultWithDiff as any, activeSnapshotHash, includeBoxes);
      const page = resp.result as { nextCursor?: string; meta?: { incomplete?: string } };
      if (page?.nextCursor) text += `\n# nextCursor: ${page.nextCursor}`;
      if (page?.meta?.incomplete) text += `\n# incomplete: ${page.meta.incomplete}`;
      return withEvents([{ type: "text" as const, text }]);
    }
    // detail=full：原 JSON pretty（与 v0.4 行为一致）
    // result 为 undefined(副作用型 eval:scrollTo/click/forEach/setItem… 极常见,
    // 或 async eval 漏写 return)时,旧 `resp.result ?? resp` 会回退成整个 VtxResponse,
    // JSON 丢掉 undefined 字段 → 吐出晦涩的 `{action,id}`(像空响应/错误,泄漏内部协议
    // 字段)。改用 `JSON.stringify(resp.result, null, 2) ?? "undefined"`:利用
    // JSON.stringify(undefined) 返回 JS undefined(非字符串)的特性,精确把 undefined
    // 渲染成 "undefined"、null 渲染成 "null";falsy 值(0/false/"")不受影响。见已关闭 #35。
    const resultText = JSON.stringify(resp.result, null, 2) ?? "undefined";
    return withEvents([{ type: "text" as const, text: resultText }]);
  }

  // 特殊 tool: vortex_fill_form（批量填表，部分成功语义）
  // 逐 field 串行执行，失败不中断后续，收集 results[] 返回。
  if (toolDef.name === "vortex_fill_form") {
    const fields = params.fields as Array<{
      target: string;
      value: unknown;
      widget?: string;
      force?: boolean;
    }>;
    const tabId = params.tabId as number | undefined;
    const currentTabId = typeof tabId === "number" ? tabId : null;

    // 空 fields 列表：报 INVALID_PARAMS
    if (!Array.isArray(fields) || fields.length === 0) {
      return {
        isError: true,
        content: [{
          type: "text" as const,
          text: "Error [INVALID_PARAMS]: vortex_fill_form: fields must be a non-empty array.",
        }],
      };
    }

    const { resolveTargetParam } = await import("./lib/ref-parser.js");
    const results: Array<{ index: number; target: string; ok: boolean; error?: string }> = [];

    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      const rawTarget = field.target;

      // 解析 target ref → selector / index+snapshotId（复用单工具路径相同逻辑）
      let fieldParams: Record<string, unknown> = {};
      try {
        const resolved = resolveTargetParam(
          rawTarget,
          activeSnapshotId,
          activeSnapshotHash,
          activeSnapshotTabId,
          currentTabId,
          querySnapshotRegistered,
        );
        if (resolved.selector) fieldParams.selector = resolved.selector;
        if (resolved.index != null) {
          fieldParams.index = resolved.index;
          fieldParams.snapshotId = resolved.snapshotId;
          if (resolved.frameId && resolved.frameId !== 0) fieldParams.frameId = resolved.frameId;
        }
      } catch (err) {
        // target 解析失败：记录错误，继续下一字段
        results.push({
          index: i,
          target: rawTarget,
          ok: false,
          error: formatError(err),
        });
        continue;
      }

      // 复用 vortex_fill dispatch 逻辑：widget 存在 → dom.commit；否则 → dom.fill。
      // 面向 LLM 的字段名是 widget，映射回 kind 下发给 extension dom.commit driver。
      let action: string;
      if (!field.widget) {
        action = "dom.fill";
        fieldParams.value = field.value;
      } else {
        action = "dom.commit";
        fieldParams.kind = field.widget;
        // 结构化 value 可能被 client 序列化为 JSON 字符串，还原
        const raw = field.value;
        if (typeof raw === "string") {
          try {
            const parsed: unknown = JSON.parse(raw);
            fieldParams.value = parsed !== null && typeof parsed === "object" ? parsed : raw;
          } catch {
            fieldParams.value = raw;
          }
        } else {
          fieldParams.value = raw;
        }
      }
      if (field.force !== undefined) fieldParams.force = field.force;

      // 发请求
      try {
        const resp = await sendRequest(action, fieldParams, PORT, tabId);
        if (resp.error) {
          results.push({
            index: i,
            target: rawTarget,
            ok: false,
            error: `[${resp.error.code}]: ${resp.error.message}`,
          });
        } else {
          results.push({ index: i, target: rawTarget, ok: true });
        }
      } catch (err) {
        results.push({
          index: i,
          target: rawTarget,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const successCount = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok);
    const summary = {
      total: fields.length,
      success: successCount,
      failed: failed.length,
      results,
    };
    return withEvents([{
      type: "text" as const,
      text: JSON.stringify(summary, null, 2),
    }]);
  }

  // 特殊 tool: vortex_sequence(多步序列,每步自证)
  // 与 fill_form 的差别:后者只回 ok/error,答不了「点了没有」;序列用三态区分,
  // 非幂等动作的重试边界才有依据。
  if (toolDef.name === "vortex_sequence") {
    const steps = params.steps as SequenceStepInput[] | undefined;
    if (!Array.isArray(steps) || steps.length === 0) {
      // 与 fill_form 同款错误形态(server.ts:600-608):本文件不用 McpError
      return {
        isError: true,
        content: [{
          type: "text" as const,
          text: "Error [INVALID_PARAMS]: vortex_sequence: steps must be a non-empty array.",
        }],
      };
    }
    const onFailure = (params.onFailure as OnFailure | undefined) ?? "stop";
    const tabId = params.tabId as number | undefined;
    const currentTabId = typeof tabId === "number" ? tabId : null;

    const { resolveTargetParam } = await import("./lib/ref-parser.js");

    const report = await runSequence(steps, onFailure, async (step) => {
      const actParams: Record<string, unknown> = { action: step.action };
      try {
        const resolved = resolveTargetParam(
          step.target, activeSnapshotId, activeSnapshotHash, activeSnapshotTabId, currentTabId,
          querySnapshotRegistered,
        );
        if (resolved.selector) actParams.selector = resolved.selector;
        if (resolved.index != null) {
          actParams.index = resolved.index;
          actParams.snapshotId = resolved.snapshotId;
          if (resolved.frameId && resolved.frameId !== 0) actParams.frameId = resolved.frameId;
        }
      } catch (err) {
        // 这里不能落到 runSequence 的兜底 catch:那只取 err.message,会把
        // STALE_SNAPSHOT 的错误码和「重新 observe」的 hint 一起丢掉
        return { ok: false, error: formatError(err) };
      }
      if (step.value !== undefined) actParams.value = step.value;
      // click 的自证只能靠副作用信号,不强开就永远是 unknown。
      // hover 不开:扩展侧 dom.hover 既不消费 observeEffect、结果里也没有 effect,
      // 「悬停有没有生效」没有自证通道 —— 开了也没人消费,只会留一个恒 unverified 的假承诺。
      // 这类步**不参与自证判定**(shared 的 supportsSelfVerification):不是判定失败,也不让序列停下。
      if (step.action === "click") {
        actParams.options = { observeEffect: true };
      }
      const d = dispatchNewTool("vortex_act", actParams);
      if (!d) return { ok: false, error: "Error [INVALID_PARAMS]: unsupported action" };
      const resp = await sendRequest(d.action, d.params, PORT, tabId);
      if (resp.error) return { ok: false, error: formatDispatchError(resp.error) };
      // 降级的 click 结果包在自陈信封里,不拆包单步自证就读不到 effect,恒退化成 unknown
      const { value: stepResult, diagnosis } = splitDiagnosis(resp.result);
      return {
        ok: true,
        result: (stepResult ?? {}) as Record<string, unknown>,
        ...(diagnosis ? { diagnosis } : {}),
      };
    });

    return withEvents([{
      type: "text" as const,
      text: JSON.stringify(report, null, 2),
    }]);
  }

  // BUG-002 (N0063): wait_for(mode=element) 的 @ref 经 value 字段传入,这里抬成 target,
  // 复用下方同一条翻译链 + STALE/tab 校验(dispatch 拿不到 snapshot 状态无法自译)。
  liftWaitForRefToTarget(toolDef.name, params);
  try {
    liftQueryRefToTarget(toolDef.name, params);
  } catch (err) {
    return { isError: true, content: [{ type: "text" as const, text: formatError(err) }] };
  }

  // target 翻译：@eN / @fNeM → { index, snapshotId, frameId }
  const target = params.target as string | undefined;
  const actOptions = toolDef.name === "vortex_act" ? params.options as Record<string, unknown> | undefined : undefined;
  const readCss = actOptions?.readTextAfterClick;
  const invalidRead = () => ({
    isError: true,
    content: [{ type: "text" as const, text: "Error [INVALID_PARAMS]: options.readTextAfterClick requires click, explicit tabId, main-frame hashed observe ref and nonempty CSS; no fingerprint" }],
  });
  if (toolDef.name === "vortex_act" && "readTextAfterClick" in params) return invalidRead();
  if (readCss !== undefined && (
    params.action !== "click" || typeof readCss !== "string" || !readCss.trim() ||
    typeof params.tabId !== "number" || typeof target !== "string" || !target.startsWith("@") ||
    params.selector !== undefined || actOptions?.fingerprint !== undefined ||
    (params.frameId !== undefined && params.frameId !== 0)
  )) return invalidRead();
  if (target) {
    try {
      const { resolveTargetParam } = await import("./lib/ref-parser.js");
      // 缺陷⑤ (2026-06-07 v4 淘宝评测): 传 activeTabId + currentTabId
      // 给 resolveTargetParam, 跨 tab/导航 throw STALE_SNAPSHOT。
      const currentTabId =
        typeof params.tabId === "number" ? params.tabId : null;
      if (readCss !== undefined && (querySnapshotRegistered || activeSnapshotTabId === null)) {
        return { isError: true, content: [{ type: "text" as const, text: "Error [STALE_SNAPSHOT]: call vortex_observe with explicit tabId before reading after click" }] };
      }
      const resolved = resolveTargetParam(
        target,
        activeSnapshotId,
        activeSnapshotHash,
        activeSnapshotTabId,
        currentTabId,
        querySnapshotRegistered || readCss !== undefined,
      );
      // frameRef 翻译会覆盖 frameId，先检查 ref 自身绑定的帧。
      if (readCss !== undefined && resolved.frameId) return invalidRead();
      delete params.target;
      if (resolved.selector) params.selector = resolved.selector;
      if (resolved.index != null) {
        params.index = resolved.index;
        params.snapshotId = resolved.snapshotId;
        // 跨 frame 时透传 frameId（frameId === 0 表示主 frame，不设即可）
        if (resolved.frameId && resolved.frameId !== 0) params.frameId = resolved.frameId;
      }
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: formatError(err) }],
      };
    }
  }

  // vortex_drag 双 ref 翻译：startRef/endRef 各翻成 startSelector/endSelector（或 index 变体）。
  // 设计：各 ref 独立翻译，结果字段加前缀（startSelector、endSelector / startIndex+startSnapshotId+startFrameId 等）。
  // handler(mouse.dragElement) 读 startSelector/endSelector (经 resolveTarget) 取元素。
  if (toolDef.name === "vortex_drag") {
    const { resolveTargetParam } = await import("./lib/ref-parser.js");
    const currentTabId = typeof params.tabId === "number" ? params.tabId : null;
    for (const side of ["start", "end"] as const) {
      const refField = `${side}Ref` as "startRef" | "endRef";
      const raw = params[refField] as string | undefined;
      if (!raw) continue;
      try {
        const resolved = resolveTargetParam(
          raw,
          activeSnapshotId,
          activeSnapshotHash,
          activeSnapshotTabId,
          currentTabId,
          querySnapshotRegistered,
        );
        delete params[refField];
        if (resolved.selector) {
          params[`${side}Selector`] = resolved.selector;
        } else if (resolved.index != null) {
          params[`${side}Index`] = resolved.index;
          params[`${side}SnapshotId`] = resolved.snapshotId;
          if (resolved.frameId && resolved.frameId !== 0) params[`${side}FrameId`] = resolved.frameId;
        }
      } catch (err) {
        return { isError: true, content: [{ type: "text" as const, text: formatError(err) }] };
      }
    }
  }

  // frameRef 翻译：@fN → frameId
  const frameRef = params.frameRef as string | undefined;
  if (frameRef) {
    const m = frameRef.match(/^@f(\d+)$/);
    if (!m) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: `Invalid frameRef: ${frameRef} (expected @fN)` }],
      };
    }
    delete params.frameRef;
    params.frameId = parseInt(m[1], 10);
    if (readCss !== undefined && params.frameId !== 0) return invalidRead();
  }

  // ── 可验证确定性重放(FP_ACTIONS 五种动作)──
  // 零开销契约:options.fingerprint 缺失时整段跳过,act 行为字节级不变。
  // 守卫双条件:① fpOpt 存在 ② action 在 FP_ACTIONS 内。
  // 注意 action 取 params.action(逻辑 act 动作),非下方 dispatch 后的 dom.click。
  // observeEffect 只为 click 强开:其余动作有确定量可回读,不需要副作用观测。
  const fpOpt = (params.options as { fingerprint?: FingerprintOpt } | undefined)?.fingerprint;
  const FP_ACTIONS = new Set(["click", "fill", "type", "select", "scroll"]);
  const fpActive = !!fpOpt && FP_ACTIONS.has(String(params.action));
  if (fpActive && params.action === "click") {
    // record/verify 都需要 effect 信号 → 强制 observeEffect(caller 未显式开时补上)。
    const opts = (params.options ?? {}) as Record<string, unknown>;
    if (opts.observeEffect === undefined) opts.observeEffect = true;
    params.options = opts;
  }

  try {
    const { tabId, returnMode, timeout, ...rest } = params;
    // 调用方 timeout 是内层预算,塞回 rest 才能经 dispatchNewTool 到 handler；
    // hub 与传输各再加一档 margin,见 shared/timeout.ts 的阶梯(族 O)。
    const ladder = timeoutLadder(timeout as number | undefined, DEFAULT_TIMEOUT);
    if (ladder.inner !== undefined) rest.timeout = ladder.inner;

    // dispatch 映射：新工具名 → 正确 action + 参数 reshape
    const mapped = dispatchNewTool(toolDef.name, rest);
    const action = mapped ? mapped.action : toolDef.action;
    const mappedParams = mapped ? mapped.params : rest;

    // hub deadline 由 action 预算推导，不被调用方小 timeout 挤压
    const resp = await sendRequest(
      action,
      mappedParams,
      PORT,
      tabId as number | undefined,
      hubDeadlineFor(action, timeout as number | undefined),
    );

    // Action 执行错误
    if (resp.error) {
      // 注入超时额外向 stderr 输出一行结构化 JSON；agent 可见文本不变
      logInjectTimeoutEvidence(resp.error);
      return {
        isError: true,
        content: [{
          type: "text" as const,
          text: formatDispatchError(resp.error),
        }],
      };
    }

    // query 也会产出 extension snapshot。登记 active snapshot，并在返回项上
    // 补带身份的 ref；裸 ref 在此之后由 resolveTargetParam 明确拒绝。
    if (toolDef.name === "vortex_query") {
      const queryResult = resp.result as {
        snapshotId?: string;
        elements?: Array<Record<string, unknown>>;
      } | undefined;
      if (queryResult?.snapshotId && Array.isArray(queryResult.elements)) {
        activeSnapshotId = queryResult.snapshotId;
        activeSnapshotHash = computeSnapshotHash(queryResult.snapshotId);
        activeSnapshotTabId = typeof params.tabId === "number" ? params.tabId : null;
        querySnapshotRegistered = true;
        const hash = activeSnapshotHash;
        if (hash) {
          (resp as { result: unknown }).result = {
            ...queryResult,
            elements: queryResult.elements.map((element) => {
              const index = element.index;
              if (typeof index !== "number") return element;
              const frameId = element.frameId;
              const tail = typeof frameId === "number" && frameId !== 0
                ? `f${frameId}e${index}`
                : `e${index}`;
              return { ...element, ref: `@${hash}:${tail}` };
            }),
          };
        }
      }
    }

    if (toolDef.name === "vortex_browser" && typeof params.browser === "string" && params.browser.trim()) {
      const result = resp.result as { current?: unknown } | undefined;
      if (typeof result?.current === "string") lastUsedBrowser = result.current;
    }

    // 空/降级结果的自陈信道:handler 只在结果为空时挂,拆出来单独成块,载荷保持原形。
    const { value: rawResult, diagnosis } = splitDiagnosis(resp.result);
    let resultForTool = rawResult;
    if (toolDef.name === "vortex_tab_list") {
      try {
        const healthResponse = await fetch(`http://localhost:${PORT}/health`);
        if (healthResponse.ok) {
          const health = await healthResponse.json() as { browsers?: HealthBrowser[] };
          const otherBrowsers = pickOtherBrowsers(health, resp.browserId);
          if (otherBrowsers.length > 0) {
            resultForTool = { tabs: resp.result, otherBrowsers };
          }
        }
      } catch {
        // health 是附加信息，失败时保留原 tab 数组
      }
    }

    // 图片返回（screenshot / element）
    if (toolDef.returnsImage && resp.result) {
      const result = resp.result as { dataUrl?: string; [k: string]: unknown };
      if (result.dataUrl) {
        const { width, height } = getImageSize(result.dataUrl);
        const bytes = estimateImageBytes(result.dataUrl);

        // 超大图自动切到 file 模式
        const mode =
          returnMode === "file" ||
          (returnMode !== "inline" && bytes > LARGE_IMAGE_BYTES)
            ? "file"
            : "inline";

        // CAP-1: fullPage 被裁断时,截断信息须显式 surface(图片块本身不带元数据)
        const truncWarning = fullPageTruncationWarning(result as {
          truncated?: boolean; contentHeight?: number; capturedHeight?: number;
        });

        if (mode === "file") {
          const prefix = action.replace(/\./g, "-");
          const { path, bytes: savedBytes } = saveBase64Image(result.dataUrl, prefix);
          return withEvents([{
            type: "text" as const,
            text: JSON.stringify({
              savedTo: path,
              width,
              height,
              bytes: savedBytes,
              ...(result.truncated
                ? { truncated: true, contentHeight: result.contentHeight, capturedHeight: result.capturedHeight }
                : {}),
              note: "Image saved to file to conserve tokens. Use the Read tool with the savedTo path to view it.",
            }, null, 2),
          }]);
        }

        // inline 模式
        const m = result.dataUrl.match(/^data:image\/(\w+);base64,(.+)$/);
        if (m) {
          const items: ContentItem[] = [];
          if (truncWarning) items.push({ type: "text" as const, text: truncWarning });
          items.push({ type: "image" as const, data: m[2], mimeType: `image/${m[1]}` });
          return withEvents(items);
        }
      }
    }

    // ── 可验证确定性重放:record/verify 在 act 正常 JSON 上挂 fingerprint/drift/recovered。──
    // 两信号正交:fingerprint drift 与 stale-ref 互不相干,本块只在 act 成功且有确定量信号后跑,
    // 不触碰 resolveTargetParam 的 STALE_SNAPSHOT 路径。
    if (fpActive && fpOpt && rawResult && typeof rawResult === "object") {
      const actResult = rawResult as Record<string, unknown>;
      // targetIdentity:由解析得的 {index, frameId} 经快照缓存反查语义身份(role::name::frameId)。
      // params.index/frameId/snapshotId 由上方 target 翻译写入;snapshotId 优先用解析结果,
      // 回退当前 activeSnapshotId。index 缺失(selector 直传无快照坐标)→ identity 为 null,
      // applyFingerprint 自然返回空,诚实不臆造。
      const snapId = (params.snapshotId as string | undefined) ?? activeSnapshotId;
      const idx = params.index as number | undefined;
      const frameId = (params.frameId as number | undefined) ?? 0;
      const identity =
        snapId != null && idx != null ? lookupIdentity(snapId, frameId, idx) : null;
      const fpOut = applyFingerprint(
        fpOpt, String(params.action), identity, extractSignals(String(params.action), actResult),
      );
      Object.assign(actResult, fpOut);
      // autoRecover:仅当 verify 检出 drift 且显式 autoRecover:true 时再 observe 一次,
      // 否则诚实交回调用方(不自动 re-observe)。
      if (shouldRecover(fpOpt, fpOut.drift ?? null)) {
        try {
          const reob = await handleCallTool({
            params: { name: "vortex_observe", arguments: { tabId } },
          });
          const observeText = reob.content
            .filter((c): c is { type: "text"; text: string } => c.type === "text")
            .map((c) => c.text)
            .join("\n");
          // re-observe 成功后 activeSnapshotId 已由 observe handler 更新。
          // "" 作为极端兜底(re-observe 完成但 handler 未能写入快照 id 的防御性分支)。
          const recovered: RecoveredOut = { snapshotId: activeSnapshotId ?? "", observeText };
          actResult.recovered = recovered;
        } catch (err) {
          // re-observe 失败不掩盖 drift:挂错误说明,drift 仍原样返回。
          const recovered: RecoveredOut = {
            snapshotId: null,
            error: err instanceof Error ? err.message : String(err),
          };
          actResult.recovered = recovered;
        }
      }
    }

    // 普通响应 + 超大截断
    // result 为 undefined(副作用型 eval:scrollTo/click/forEach/setItem… 极常见,
    // 或 async eval 漏写 return)时,旧 `resp.result ?? resp` 会回退成整个 VtxResponse,
    // JSON 丢掉 undefined 字段 → 吐出晦涩的 `{action,id}`(像空响应/错误,泄漏内部协议
    // 字段)。改用 `JSON.stringify(resp.result, null, 2) ?? "undefined"`:利用
    // JSON.stringify(undefined) 返回 JS undefined(非字符串)的特性,精确把 undefined
    // 渲染成 "undefined"、null 渲染成 "null";falsy 值(0/false/"")不受影响。见已关闭 #35。
    let resultText = JSON.stringify(resultForTool, null, 2) ?? "undefined";
    if (readCss !== undefined && resultText.length > RESPONSE_SIZE_LIMIT &&
        resultForTool && typeof resultForTool === "object" && "postText" in resultForTool) {
      const { postText: _evidence, ...action } = resultForTool;
      const compact = JSON.stringify({ ...action, postText: { status: "unavailable" } }, null, 2);
      resultText = compact.length <= RESPONSE_SIZE_LIMIT ? compact : JSON.stringify(action, null, 2);
    }
    // 仅在去掉缩进能完整交付时切换格式；仍超限保留原截断内容和长度提示。
    if (resultText.length > RESPONSE_SIZE_LIMIT && readCss === undefined &&
        resultForTool !== null && typeof resultForTool === "object") {
      const compact = JSON.stringify(resultForTool);
      if (compact.length <= RESPONSE_SIZE_LIMIT) resultText = compact;
    }
    // 自陈跟在载荷之后独立成块:载荷保持可 JSON.parse,截断也先截载荷不吃掉自陈。
    // 前置换行:客户端拼接相邻文本块时不加分隔符,否则会贴成 `}[vortex-diagnosis]`。
    const diagBlock = diagnosis
      ? [{ type: "text" as const, text: `\n[vortex-diagnosis] ${diagnosis}` }]
      : [];
    if (resultText.length > RESPONSE_SIZE_LIMIT) {
      const truncated = resultText.slice(0, RESPONSE_SIZE_LIMIT);
      return withEvents([{
        type: "text" as const,
        text: truncated + `\n\n[TRUNCATED: response was ${resultText.length} bytes, showing first ${RESPONSE_SIZE_LIMIT}. Use filter/pagination parameters for smaller responses.]`,
      }, ...diagBlock]);
    }

    return withEvents([{ type: "text" as const, text: resultText }, ...diagBlock]);
  } catch (err: any) {
    if (err instanceof VtxError) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: formatError(err) }],
      };
    }
    if (err instanceof RequestOutcomeUnknownError) {
      return { isError: true, content: [{ type: "text" as const, text: err.message }] };
    }
    const msg = err?.message ?? String(err);
    let friendly = msg;
    if (msg.includes("ECONNREFUSED") || msg.includes("Failed to connect")) {
      friendly =
        `vortex-server is not running at localhost:${PORT}.\n` +
        `To start: cd /path/to/vortex && pnpm --filter @vortex-browser/server start\n\n` +
        `Once it's running, retry your last tool call.\n\n` +
        `Original error: ${msg}`;
    } else if (msg.includes("Timeout")) {
      friendly =
        `${msg}\n\n` +
        `Possible causes:\n` +
        `- Tab is still loading (wait and retry, or use vortex_page_wait_for_network_idle)\n` +
        `- Extension not loaded/reloaded (check chrome://extensions)\n` +
        `- Native messaging disconnected (check vortex-server logs)\n` +
        `Set VORTEX_TIMEOUT_MS env var to override the ${DEFAULT_TIMEOUT}ms default.`;
    }
    return {
      isError: true,
      content: [{ type: "text" as const, text: friendly }],
    };
  }
}

/**
 * 从 process.argv 解析 `--caps=<csv>`（caps opt-in 机制）。
 *
 * 健壮性：
 * - 无 `--caps` → 返回空数组（默认面 20 工具，零回归）。
 * - `--caps=` 空值 / 全逗号 → trim 后丢空段，返回空数组。
 * - 多个 `--caps=a` `--caps=b,c` → 合并去重。
 * - 同时支持 `--caps=a,b`（等号形式）和 `--caps a,b`（空格形式）。
 * 未知 cap 不在此过滤（registry 提升时若无对应工具自然 no-op），保持解析纯净。
 */
export function parseCapsArg(argv: string[]): string[] {
  const caps = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    let raw: string | undefined;
    if (a.startsWith("--caps=")) {
      raw = a.slice("--caps=".length);
    } else if (a === "--caps") {
      raw = argv[i + 1];
      i++; // 跳过被消费的值
    }
    if (raw === undefined) continue;
    for (const part of raw.split(",")) {
      const t = part.trim();
      if (t) caps.add(t);
    }
  }
  return [...caps];
}

async function main(): Promise<void> {
  // caps opt-in：启动期解析 --caps=<csv>，提升对应 internal 工具进 public 面。
  setEnabledCaps(parseCapsArg(process.argv.slice(2)));
  installAutoRestart();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// CLI-entry guard：仅在直接作为 `node server.js` 启动时执行 main()。被 vitest
// import 时 process.argv[1] 指向 vitest runner，main() 不再触发，避免每个
// worker 都跑 fs.watch + stdio.connect 造成 EMFILE 与 5s 以上的导入毛刺。
// 比较走 realpathSync 以兼容 pnpm/npm 的 .bin/ 符号链接。
const isMainModule = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isMainModule) {
  main().catch((err) => {
    console.error("Failed to start vortex MCP server:", err);
    process.exit(1);
  });
}
