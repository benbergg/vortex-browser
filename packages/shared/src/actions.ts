/**
 * Author: qingwa
 * Description: Defines shared action names and tableless action membership.
 */
export const TabActions = {
  LIST: "tab.list",
  CREATE: "tab.create",
  CLOSE: "tab.close",
  ACTIVATE: "tab.activate",
  GET_INFO: "tab.getInfo",
} as const;

export const PageActions = {
  NAVIGATE: "page.navigate",
  RELOAD: "page.reload",
  BACK: "page.back",
  FORWARD: "page.forward",
  WAIT: "page.wait",
  INFO: "page.info",
  WAIT_FOR_NETWORK_IDLE: "page.waitForNetworkIdle",
  /** XHR/Fetch 专用 idle 等待。语义上是 WAIT_FOR_NETWORK_IDLE + requestTypes=["XHR","Fetch"]。@since 0.4.0 */
  WAIT_FOR_XHR_IDLE: "page.waitForXhrIdle",
  /** CDP Emulation 设备模拟改视口。不动用户真实窗口——vortex 接管的是日常 Chrome。@since 2.1.0 */
  SET_VIEWPORT: "page.setViewport",
  /** 等待 caller 传入的 JS 表达式返回 truthy。给 idle/element 无法表达的就绪信号
   *  （如 Alpine `document.body._x_dataStack`、Vue `app.config.globalProperties.$ready`、
   *  自定义 window flag）。@since 0.8.x */
  WAIT_FOR_EXPRESSION: "page.waitForExpression",
} as const;

export const JsActions = {
  EVALUATE: "js.evaluate",
  EVALUATE_ASYNC: "js.evaluateAsync",
  CALL_FUNCTION: "js.callFunction",
} as const;

export const DomActions = {
  QUERY: "dom.query",
  QUERY_ALL: "dom.queryAll",
  CLICK: "dom.click",
  TYPE: "dom.type",
  FILL: "dom.fill",
  SELECT: "dom.select",
  SCROLL: "dom.scroll",
  HOVER: "dom.hover",
  GET_ATTRIBUTE: "dom.getAttribute",
  GET_SCROLL_INFO: "dom.getScrollInfo",
  WAIT_FOR_MUTATION: "dom.waitForMutation",
  /** 等待 DOM 子树在 quietMs ms 内无任何 mutation 后返回。与 WAIT_FOR_MUTATION 语义互补。@since 0.4.0 */
  WAIT_SETTLED: "dom.waitSettled",
  /** 对 framework 受控组件（picker/cascader/select 等）提交值：打开→导航→点→确认的完整流程。@since 0.4.0 */
  COMMIT: "dom.commit",
  WATCH_MUTATIONS: "dom.watchMutations",
  UNWATCH_MUTATIONS: "dom.unwatchMutations",
} as const;

export const ContentActions = {
  GET_TEXT: "content.getText",
  GET_HTML: "content.getHTML",
  GET_ACCESSIBILITY_TREE: "content.getAccessibilityTree",
  GET_ELEMENT_TEXT: "content.getElementText",
  GET_COMPUTED_STYLE: "content.getComputedStyle",
} as const;

export const ConsoleActions = {
  GET_LOGS: "console.getLogs",
  GET_ERRORS: "console.getErrors",
  SUBSCRIBE: "console.subscribe",
  CLEAR: "console.clear",
} as const;

export const NetworkActions = {
  GET_LOGS: "network.getLogs",
  GET_ERRORS: "network.getErrors",
  SUBSCRIBE: "network.subscribe",
  FILTER: "network.filter",
  CLEAR: "network.clear",
  GET_RESPONSE_BODY: "network.getResponseBody",
  /** 按 requestId 返回单请求的 status+statusText+headers+body。@since 0.9 */
  GET_REQUEST_DETAIL: "network.getRequestDetail",
} as const;

export const CaptureActions = {
  SCREENSHOT: "capture.screenshot",
  ELEMENT: "capture.element",
  GIF_START: "capture.gifStart",
  GIF_STOP: "capture.gifStop",
  GIF_FRAME: "capture.gifFrame",
} as const;

export const StorageActions = {
  GET_COOKIES: "storage.getCookies",
  SET_COOKIE: "storage.setCookie",
  DELETE_COOKIE: "storage.deleteCookie",
  GET_LOCAL_STORAGE: "storage.getLocalStorage",
  SET_LOCAL_STORAGE: "storage.setLocalStorage",
  GET_SESSION_STORAGE: "storage.getSessionStorage",
  SET_SESSION_STORAGE: "storage.setSessionStorage",
  EXPORT_SESSION: "storage.exportSession",
  IMPORT_SESSION: "storage.importSession",
} as const;

export const KeyboardActions = {
  PRESS: "keyboard.press",
  SHORTCUT: "keyboard.shortcut",
} as const;

export const MouseActions = {
  CLICK: "mouse.click",
  DOUBLE_CLICK: "mouse.doubleClick",
  MOVE: "mouse.move",
  DRAG: "mouse.drag",
  /** 元素级 DnD：两个 ref 各取 getBoundingClientRect 中心，走 CDP trusted pointer 序列。@since v0.9 */
  DRAG_ELEMENT: "mouse.dragElement",
} as const;

export const FramesActions = {
  LIST: "frames.list",
  FIND: "frames.find",
} as const;

export const FileActions = {
  UPLOAD: "file.upload",
  DOWNLOAD: "file.download",
  GET_DOWNLOADS: "file.getDownloads",
  ON_DOWNLOAD_COMPLETE: "file.onDownloadComplete",
} as const;

export const ObserveActions = {
  SNAPSHOT: "observe.snapshot",
} as const;

export const EventsActions = {
  /** 强制立即 flush dispatcher 的 notice+info buffer，绕过节流窗口 */
  DRAIN: "events.drain",
} as const;

export const DiagnosticsActions = {
  /** 返回扩展版本 + 支持的 action 列表指纹，供 MCP ping 做版本协商。@since 0.4.0 */
  VERSION: "diagnostics.version",
} as const;

export const BrowserActions = {
  LIST: "browser.list",
  SELECT: "browser.select",
} as const;

export const DomainPolicyActions = {
  GET: "domainPolicy.get",
  SET: "domainPolicy.set",
} as const;

export const CodeActions = {
  START: "code.start",
  NEXT: "code.next",
  CANCEL: "code.cancel",
} as const;

export const TABLESS_ACTIONS = new Set<string>([
  TabActions.LIST,
  TabActions.CREATE,
  DiagnosticsActions.VERSION,
  EventsActions.DRAIN,
  CodeActions.NEXT,
  CodeActions.CANCEL,
]);

export const QueryActions = {
  /** 零 LLM 探测:text grep 页面可见文本 / css 查询元素。@since 0.9.x */
  QUERY_PAGE: "query.queryPage",
} as const;

/**
 * vortex_query 中 pattern 语义为「CSS 选择器」的 mode。
 * 只有这些 mode 接受 @ref —— MCP 的 lift 与 extension 的 resolveTarget 两侧
 * 必须同名单，各自硬编码会在新增 mode 时只改一侧（评审 Task 1 M-2）。
 */
export const QUERY_SELECTOR_MODES: ReadonlySet<string> = new Set([
  "css",
  "component",
  "geometry",
  "style",
]);

export const VerifyActions = {
  /** 走 observe AX 树比对的断言工具(testing cap opt-in)。@since tool-horizontal-opt */
  ASSERT: "verify.assert",
} as const;

export type ActionString =
  | (typeof BrowserActions)[keyof typeof BrowserActions]
  | (typeof DomainPolicyActions)[keyof typeof DomainPolicyActions]
  | (typeof CodeActions)[keyof typeof CodeActions]
  | (typeof TabActions)[keyof typeof TabActions]
  | (typeof PageActions)[keyof typeof PageActions]
  | (typeof JsActions)[keyof typeof JsActions]
  | (typeof DomActions)[keyof typeof DomActions]
  | (typeof ContentActions)[keyof typeof ContentActions]
  | (typeof ConsoleActions)[keyof typeof ConsoleActions]
  | (typeof NetworkActions)[keyof typeof NetworkActions]
  | (typeof CaptureActions)[keyof typeof CaptureActions]
  | (typeof StorageActions)[keyof typeof StorageActions]
  | (typeof KeyboardActions)[keyof typeof KeyboardActions]
  | (typeof MouseActions)[keyof typeof MouseActions]
  | (typeof FramesActions)[keyof typeof FramesActions]
  | (typeof FileActions)[keyof typeof FileActions]
  | (typeof ObserveActions)[keyof typeof ObserveActions]
  | (typeof EventsActions)[keyof typeof EventsActions]
  | (typeof DiagnosticsActions)[keyof typeof DiagnosticsActions]
  | (typeof QueryActions)[keyof typeof QueryActions]
  | (typeof VerifyActions)[keyof typeof VerifyActions];
