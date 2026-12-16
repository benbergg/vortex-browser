import { VtxErrorCode, vtxError } from "@vortex-browser/shared";
import { buildExecuteTarget } from "../../lib/tab-utils.js";
import { raceTimeout, TIMED_OUT } from "../../lib/race-timeout.js";
import { pageQuery } from "../native.js";
import type { runDateRangeDriverCDP } from "./daterange.js";

type PageResult =
  | { kind: "unmatched" }
  | { kind: "failure"; stage: string; message: string }
  | { kind: "committed"; startValue: string; endValue: string };

type FillRejectApi = {
  version: number;
  resolveRangePicker(el: Element): HTMLElement | null;
  queryAllDeep(selector: string): Element[];
};

function validRange(value: Parameters<typeof runDateRangeDriverCDP>[0]["value"], datetime: boolean) {
  const { start, end } = value ?? {};
  const format = datetime ? /^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/ : /^\d{4}-\d{2}-\d{2}$/;
  const valid = (value: unknown): value is string => {
    if (typeof value !== "string" || value.length !== (datetime ? 19 : 10) || !format.test(value)) return false;
    const day = value.slice(0, 10);
    const date = new Date(`${day}T00:00:00Z`);
    return !day.startsWith("0000") && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
  };
  return valid(start) && valid(end) && start <= end ? [start, end] as const : null;
}

// executeScript serializes this function; runtime dependencies must live in the page.
async function commitInPage(
  selector: string,
  values: readonly [string, string] | null,
  isDateTime: boolean,
  deadline: number,
): Promise<PageResult> {
  let stage = "resolve";
  const fail = (message: string): PageResult => ({ kind: "failure", stage, message });
  const checkTime = () => {
    if (Date.now() >= deadline) throw new Error("RangePicker deadline elapsed");
  };
  try {
    checkTime();
    const api = (window as Window & { __vortexFillReject?: FillRejectApi }).__vortexFillReject;
    if (api?.version !== 3 || typeof api.resolveRangePicker !== "function" || typeof api.queryAllDeep !== "function") {
      return fail("RangePicker detection module unavailable");
    }
    const targets = api.queryAllDeep(selector);
    if (targets.length !== 1) return fail(`Selector matched ${targets.length} elements; expected exactly one`);
    const [target] = targets;
    const matched = api.resolveRangePicker(target);
    if (!matched) return { kind: "unmatched" };
    const root = matched;
    const picker = Array.from(root.classList).find((cls) => cls.endsWith("-picker") && root.classList.contains(`${cls}-range`));
    if (!picker) return fail("RangePicker class prefix unavailable");
    const inputs = Array.from(root.querySelectorAll("input"));
    const [start, end] = inputs;
    const tree = root.getRootNode() as Document | ShadowRoot;
    if (inputs.some((input) => input.type !== "text" && input.type !== "search")) {
      return fail("RangePicker inputs must be text inputs");
    }
    if (!values) {
      stage = "validate";
      return fail(`Expected an ordered range of valid ${isDateTime ? "YYYY-MM-DD HH:mm:ss" : "YYYY-MM-DD"} values`);
    }
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!setter) return fail("Native input value setter unavailable");
    const setValue = setter;

    const active = () => tree.activeElement;
    const visible = (element: HTMLElement) => element.isConnected && element.getClientRects().length > 0 &&
      getComputedStyle(element).visibility === "visible";
    const enabled = (element: HTMLElement) => !element.closest(':disabled,[aria-disabled="true"],[inert]');
    const popupSelector = `.${CSS.escape(`${picker}-dropdown`)}`;
    const okSelector = `.${CSS.escape(`${picker}-ok`)}`;
    const popups = () => [
      ...Array.from(tree.querySelectorAll<HTMLElement>(popupSelector)),
      ...(tree === document ? [] : Array.from(document.querySelectorAll<HTMLElement>(popupSelector))),
    ];
    function checkTarget() {
      checkTime();
      const current = root.querySelectorAll("input");
      if (!root.isConnected || !root.contains(target) || current.length !== 2 || current[0] !== start || current[1] !== end) {
        throw new Error("RangePicker target changed during commit");
      }
    }
    const nextCheck = () => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, Math.min(16, deadline - Date.now()))));
    async function waitFor<T>(read: () => T | undefined, description: string): Promise<T> {
      while (Date.now() < deadline) {
        checkTarget();
        const result = read();
        if (result !== undefined) return result;
        await nextCheck();
      }
      throw new Error(description);
    }

    let panel: HTMLElement | undefined;
    let beforeOpen = new Set<HTMLElement>();
    function ownedPanel(input: HTMLInputElement) {
      const candidates = popups();
      const ids = [root, input, input.parentElement].flatMap((element) =>
        ["aria-controls", "aria-owns"].flatMap((attribute) => element?.getAttribute(attribute)?.split(/\s+/) ?? []),
      ).filter(Boolean);
      const linked = candidates.filter((p) => root.contains(p) || ids.some((id) =>
        p.id === id || p.querySelector(`#${CSS.escape(id)}`),
      ));
      const eligible = (linked.length ? linked : candidates.filter((p) => !beforeOpen.has(p) || p === panel)).filter(visible);
      if (eligible.length > 1) throw new Error("Multiple possible RangePicker popups");
      return eligible[0];
    }
    function activeEnd() {
      return active() === end || end.parentElement?.classList.contains(`${picker}-input-active`);
    }
    async function fillEndpoint(input: HTMLInputElement, value: string, side: "start" | "end") {
      stage = `open-${side}`;
      function checkInteractive() {
        checkTarget();
        if (!enabled(input) || !visible(input)) throw new Error(`RangePicker ${side} input is not interactive`);
      }
      checkInteractive();
      if (panel && !visible(panel)) panel = undefined;
      beforeOpen = new Set(popups().filter(visible));
      input.focus();
      // Some pickers open and unlock the input on mouse down, which .click() alone never emits.
      const mouse = { bubbles: true, cancelable: true, composed: true, view: window, button: 0 };
      checkInteractive();
      input.dispatchEvent(new MouseEvent("mousedown", { ...mouse, buttons: 1 }));
      checkInteractive();
      input.dispatchEvent(new MouseEvent("mouseup", { ...mouse, buttons: 0 }));
      checkInteractive();
      input.click();
      const popup = await waitFor(() => active() === input ? ownedPanel(input) : undefined, "No uniquely associated RangePicker popup opened");
      panel = popup;

      stage = `edit-${side}`;
      const editable = () => active() === input && !input.readOnly && enabled(input) && visible(input) && ownedPanel(input) === popup;
      await waitFor(() => editable() ? true : undefined, `RangePicker ${side} input did not become editable`);
      checkTarget();
      if (!editable()) throw new Error(`RangePicker ${side} lost write ownership`);
      setValue.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      await waitFor(() => input.value === value ? true : undefined, `RangePicker ${side} did not accept the input`);

      // For date-only inputs, moving to the next endpoint and blurring the last one can commit without OK.
      if (!isDateTime && !popup.querySelector(okSelector)) return false;
      stage = `confirm-${side}`;
      function confirmButton() {
        if (ownedPanel(input) !== popup || active() !== input) return undefined;
        const buttons = Array.from(popup.querySelectorAll<HTMLButtonElement>(`${okSelector} button, button${okSelector}`)).filter(visible);
        if (buttons.length !== 1) return undefined;
        const [button] = buttons;
        // An implicit form submit is not a picker confirmation.
        return enabled(button) && (!button.form || button.type === "button") ? button : undefined;
      }
      const confirm = await waitFor(confirmButton, `RangePicker ${side} confirmation unavailable or disabled`);
      checkTarget();
      if (confirmButton() !== confirm) throw new Error(`RangePicker ${side} lost confirmation ownership`);
      confirm.click();
      if (side === "start") {
        stage = "advance-start";
        await waitFor(() => !visible(popup) || activeEnd() ? true : undefined, "Start confirmation did not advance to end");
      }
      return true;
    }

    await fillEndpoint(start, values[0], "start");
    const endConfirmed = await fillEndpoint(end, values[1], "end");
    stage = "close";
    const closed = () => !(panel && visible(panel)) && !ownedPanel(end);
    // Do not turn an ineffective OK into a false success by closing its draft ourselves.
    if (endConfirmed) await waitFor(() => closed() ? true : undefined, "End confirmation did not close RangePicker");
    checkTarget();
    if (active() === end) end.blur();
    else if (active() === start) start.blur();
    const settled = () => closed() && active() !== start && active() !== end;
    await waitFor(() => settled() ? true : undefined, "RangePicker did not close after the end input");

    stage = "verify";
    // Yield after close so the controlled input can render its committed values (or roll back).
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    return await waitFor(() => settled() && start.value === values[0] && end.value === values[1]
      ? { kind: "committed", startValue: start.value, endValue: end.value } : undefined,
    "RangePicker values did not persist after closing");
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

/** Returns null only on a definite structural mismatch before any action. */
export async function runRangePicker(opts: Parameters<typeof runDateRangeDriverCDP>[0]): Promise<unknown> {
  const { tid, frameId, selector, isDateTime, value, timeout } = opts;
  const deadline = Date.now() + timeout;
  const fail = (stage: string, message: string) => {
    const actionMayHaveExecuted = stage !== "resolve" && stage !== "validate";
    return vtxError(
      stage === "validate" ? VtxErrorCode.INVALID_PARAMS : VtxErrorCode.COMMIT_FAILED,
      `RangePicker [${stage}]: ${message}`, { selector, extras: { stage, actionMayHaveExecuted } },
      actionMayHaveExecuted ? {
        hint: "RangePicker may have changed; inspect the page before taking another action; do not retry directly.",
        recoverable: false,
      } : undefined,
    );
  };
  let stage = "resolve";
  let result: PageResult;
  try {
    // Re-inject the idempotent module so a previous extension version or navigation cannot leave a stale global.
    const target = buildExecuteTarget(tid, frameId);
    const installed = await raceTimeout(chrome.scripting.executeScript({
      target, world: "MAIN", files: ["page-side/fill-reject.js"],
    }), Math.max(0, deadline - Date.now()));
    if (installed === TIMED_OUT || installed.length !== 1) throw new Error("RangePicker detection module did not load");
    stage = "execute";
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("RangePicker deadline elapsed before execution");
    // Keep headroom within the same budget for a stage-specific timeout from the page.
    const pageDeadline = deadline - Math.min(50, Math.floor(remaining / 4));
    result = await pageQuery(tid, frameId, commitInPage as (...args: unknown[]) => Promise<PageResult>,
      [selector, validRange(value, isDateTime), isDateTime, pageDeadline], remaining);
    if (!result) throw new Error("RangePicker did not return a result");
  } catch (error) {
    throw fail(stage, error instanceof Error ? error.message : String(error));
  }
  if (result.kind === "unmatched") return null;
  if (result.kind === "failure") throw fail(result.stage, result.message);
  return {
    success: true,
    driver: isDateTime ? "range-picker-datetimerange" : "range-picker-daterange",
    startValue: result.startValue,
    endValue: result.endValue,
    transport: "page-input-and-click",
  };
}
