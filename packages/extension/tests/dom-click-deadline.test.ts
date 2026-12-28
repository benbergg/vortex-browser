import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DomActions, innerDeadlineFor, splitDiagnosis } from "@vortex-browser/shared";
import { ActionRouter } from "../src/lib/router.js";
import { DebuggerManager } from "../src/lib/debugger-manager.js";
import { setSnapshot } from "../src/lib/snapshot-store.js";
import { DOM_CLICK_PAGE_FUNC, registerDomHandlers } from "../src/handlers/dom.js";
import { cdpClickElement } from "../src/adapter/cdp.js";
import { loadPageSideModule } from "../src/adapter/page-side-loader.js";

vi.mock("../src/action/auto-wait.js", () => ({ waitActionable: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../src/adapter/page-side-loader.js", () => ({ loadPageSideModule: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../src/lib/liveness-probe.js", () => ({ probeLiveness: async () => "page-alive" }));

const budget = innerDeadlineFor(DomActions.CLICK, undefined);
const busy = new Error("Another debugger is already attached to the tab with id: 42.");
const sequence = ["mouseMoved", "mousePressed", "mouseReleased"];
const expired = { code: "TIMEOUT", message: /click dispatch deadline/i };

function gate() {
  let open!: () => void;
  let fail!: (err: Error) => void;
  const promise = new Promise<void>((resolve, reject) => { open = resolve; fail = reject; });
  return { promise, open, fail };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.mocked(loadPageSideModule).mockReset().mockResolvedValue(undefined);
});

function fixture() {
  const mouse: string[] = [];
  const scripts: boolean[] = [];
  const dialogs: string[] = [];
  const attach = vi.fn(async () => {});
  const press = vi.fn(async () => {});
  const validate = vi.fn(async () => true);
  const listener = { addListener: vi.fn() };
  vi.stubGlobal("chrome", {
    tabs: { onRemoved: listener },
    debugger: {
      onEvent: listener, onDetach: listener, attach,
      async sendCommand(_target: unknown, method: string, params: { type: string }) {
        if (method !== "Input.dispatchMouseEvent") return;
        mouse.push(params.type);
        if (params.type === "mousePressed") await press();
      },
    },
    scripting: {
      async executeScript({ func, args, target }: { func: unknown; args?: unknown[]; target: chrome.scripting.InjectionTarget }) {
        if (target.documentIds?.[0] === 'original') {
          const valid = await validate();
          return [{ documentId: valid ? 'original' : 'next', frameId: 0, result: true }];
        }
        if (func === DOM_CLICK_PAGE_FUNC) {
          const defer = args?.[1] === true;
          scripts.push(defer);
          return [{ result: { result: defer ? { deferToCdp: true } : { success: true } } }];
        }
        if (args?.[0] === "#go") {
          if (args[3] === true) {
            expect(args[4]).toEqual({ armed: true, until: 0, answer: 'dismiss', promptText: null, captured: [] });
            dialogs.push('arm');
          }
          return [{ result: { result: { x: 20, y: 10, tag: "button", guard: { node: 'a', hit: 'a', external: false } } } }];
        }
        if (args?.[0] === "page") return [{ result: await validate() }];
        if (args?.[0] === "dismiss") dialogs.push("arm");
        else if (!args) dialogs.push("disarm");
        else throw new Error(`Unexpected script args: ${JSON.stringify(args)}`);
        return [{ result: [] }];
      },
    },
  });
  const manager = new DebuggerManager();
  // 路由超时先返回；保留真实 handler 的完成信号，避免在后台派发前就断言零输入。
  let finished!: Promise<unknown>;
  class TrackedRouter extends ActionRouter {
    override register(...[action, handler]: Parameters<ActionRouter["register"]>) {
      super.register(action, action === DomActions.CLICK ? (...args) => (finished = handler(...args)) : handler);
    }
  }
  const router = new TrackedRouter();
  registerDomHandlers(router, manager);
  function click(useRealMouse = true) {
    return router.dispatch({ type: "tool_request", requestId: "click", tabId: 42, tool: DomActions.CLICK,
      args: { selector: "#go", tabId: 42, useRealMouse } });
  }
  return { manager, click, attach, press, validate, mouse, scripts, dialogs, done: () => finished };
}

it.each(["success", "busy", "defer"])("does not start input when attach settles after TIMEOUT: %s", async mode => {
  const f = fixture();
  const pending = gate();
  f.attach.mockReturnValue(pending.promise);
  const response = f.click(mode !== "defer");
  await vi.advanceTimersByTimeAsync(0);
  expect(f.attach).toHaveBeenCalledOnce();
  expect(f.mouse).toEqual([]);
  await vi.advanceTimersByTimeAsync(budget);
  expect((await response).error?.code).toBe("TIMEOUT");
  if (mode === "busy") pending.fail(busy);
  else pending.open();
  const result = await Promise.allSettled([f.done()]);
  expect(f.mouse).toEqual([]);
  expect(f.scripts).toEqual(mode === "defer" ? [true] : []);
  expect(f.dialogs).toEqual(["arm", "disarm"]);
  expect(result).toMatchObject([{ status: "rejected", reason: expired }]);
});

it("does not inject a fallback when module preparation crosses the deadline", async () => {
  const f = fixture();
  const pending = gate();
  const loading = gate();
  f.attach.mockReturnValue(pending.promise);
  const response = f.click();
  await vi.advanceTimersByTimeAsync(budget - 10);
  expect(f.attach).toHaveBeenCalledOnce();
  vi.mocked(loadPageSideModule).mockReturnValueOnce(loading.promise);
  const calls = vi.mocked(loadPageSideModule).mock.calls.length;
  pending.fail(busy);
  await vi.advanceTimersByTimeAsync(0);
  expect(loadPageSideModule).toHaveBeenCalledTimes(calls + 1);
  await vi.advanceTimersByTimeAsync(10);
  expect((await response).error?.code).toBe("TIMEOUT");
  loading.open();
  const result = await Promise.allSettled([f.done()]);
  expect(f.scripts).toEqual([]);
  expect(f.mouse).toEqual([]);
  expect(result).toMatchObject([{ status: "rejected", reason: expired }]);
});

it("checks equality after the paginated pre-dispatch validation", async () => {
  const f = fixture();
  setSnapshot("page", { tabId: 42, capturedAt: Date.now(), pagination: true, elements: [] });
  const check = gate();
  f.validate.mockImplementationOnce(async () => { await check.promise; return true; });
  const options = { pagination: { snapshotId: "page", nodeIndex: 0 }, deadlineAt: performance.now() + 10 };
  const result = cdpClickElement(f.manager, 42, undefined, "#go", options);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.validate).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(10);
  check.open();
  await expect(result).rejects.toMatchObject(expired);
  expect(f.mouse).toEqual([]);
  expect(f.dialogs).toEqual(["arm", "disarm"]);
});

it.each(['timeout', 'navigation', 'injection'] as const)('never presses after post-move %s', async mode => {
  const f = fixture();
  f.validate.mockImplementationOnce(async () => {
    if (mode === 'timeout') vi.advanceTimersByTime(10);
    else if (mode === 'navigation') return false;
    else throw new Error('Injection failed');
    return true;
  });
  const click = cdpClickElement(f.manager, 42, 0, '#go', {
    guardDocumentId: 'original', deadlineAt: performance.now() + 10,
  });
  await expect(click).rejects.toMatchObject({
    code: mode === 'timeout' ? 'TIMEOUT' : 'STALE_SNAPSHOT',
    extra: { context: { extras: { actionMayHaveExecuted: true } } },
  });
  expect(f.mouse).toEqual(['mouseMoved']);
  expect(f.dialogs).toEqual(['arm', 'disarm']);
});

it("keeps the on-time busy fallback and diagnosis", async () => {
  const f = fixture();
  f.attach.mockRejectedValue(busy);
  const response = await f.click();
  expect(response.error).toBeUndefined();
  expect(splitDiagnosis(response.result).value).toMatchObject({ success: true, degraded: "cdp-busy-synthetic" });
  expect(f.scripts).toEqual([false]);
  expect(f.mouse).toEqual([]);
});

it("dispatches a single on-time click", async () => {
  const f = fixture();
  expect((await f.click()).result).toMatchObject({ success: true });
  expect(f.mouse).toEqual(sequence);
  expect(f.scripts).toEqual([]);
});

it("still releases after the press crosses the deadline", async () => {
  const f = fixture();
  const pressed = gate();
  f.press.mockReturnValue(pressed.promise);
  const response = f.click();
  await vi.advanceTimersByTimeAsync(budget);
  expect((await response).error?.code).toBe("TIMEOUT");
  expect(f.mouse).toEqual(["mouseMoved", "mousePressed"]);
  pressed.open();
  await f.done();
  expect(f.mouse).toEqual(sequence);
  expect(f.scripts).toEqual([]);
});
