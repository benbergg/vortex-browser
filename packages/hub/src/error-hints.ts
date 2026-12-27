/**
 * Author: qingwa
 * Description: hub 抛错点的 case-specific hint，覆盖按错误码查表的通用文案。
 */

export const OUTCOME_UNKNOWN_HINT =
  "请先确认原浏览器和标签，核对提交记录或页面状态，确认未生效后再操作。";

export const RPC_TIMEOUT_HINT =
  `Check the extension connection with vortex_browser. ${OUTCOME_UNKNOWN_HINT}`;

// Only a read-only probe was sent; the requested action has not run.
export const PROBE_TIMEOUT_HINT =
  "The extension did not answer within the deadline; its own action budget should have " +
  "fired first, so the extension side is likely wedged or was reloaded. " +
  "Call vortex_browser to confirm the extension is connected, then retry. " +
  "Raising the timeout argument will not help.";
