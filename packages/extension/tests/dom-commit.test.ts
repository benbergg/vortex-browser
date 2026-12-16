import { describe, it, expect, vi, beforeEach } from "vitest";
import { JSDOM } from "jsdom";
import type { NmRequest } from "@vortex-browser/shared";
import { VtxErrorCode } from "@vortex-browser/shared";
import { ActionRouter } from "../src/lib/router.js";
import { registerDomHandlers } from "../src/handlers/dom.js";
import { COMMIT_DRIVERS, findDriver } from "../src/patterns/index.js";

// PR #2 (commit 0e62721) split commit drivers into two execution paths:
// daterange / datetimerange / cascader / time go through dedicated CDP helpers,
// while checkbox-group / select load a page-side bundle and then dispatch via
// nativePageQuery. The legacy executeScript-shape contract tests below now
// target the bundle path (via kind="checkbox-group"); stub the loader so the
// only executeScript call we observe is the page-query one we assert on.
vi.mock("../src/adapter/page-side-loader.js", () => ({
  loadPageSideModule: vi.fn().mockResolvedValue(undefined),
}));

function mkReq(
  tool: string,
  args: Record<string, unknown> = {},
  tabId?: number,
): NmRequest {
  return {
    type: "tool_request",
    tool,
    args,
    requestId: "r-1",
    ...(tabId != null ? { tabId } : {}),
  };
}

function makeDebuggerMock() {
  return {
    attach: vi.fn().mockResolvedValue(undefined),
    sendCommand: vi.fn(),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    isAttached: vi.fn().mockReturnValue(true),
    enableDomain: vi.fn().mockResolvedValue(undefined),
  } as any;
}

describe("commit-drivers registry", () => {
  it("has datetime-range + date-range drivers for Element Plus", () => {
    const ids = COMMIT_DRIVERS.map((d) => d.id);
    expect(ids).toContain("element-plus-datetimerange");
    expect(ids).toContain("element-plus-daterange");
  });

  it("findDriver(kind) returns first matching driver", () => {
    const d = findDriver("datetimerange");
    expect(d?.id).toBe("element-plus-datetimerange");
  });

  it("findDriver unknown kind returns undefined", () => {
    // `cascader` / `select` were unregistered when this test was written; PR #2
    // (commit 1de81e6) added them to COMMIT_DRIVERS. Use kinds that remain
    // unregistered to keep the contract assertion meaningful.
    expect(findDriver("radio-group")).toBeUndefined();
    expect(findDriver("slider")).toBeUndefined();
  });

  it("every driver has id/kind/closestSelector/summary", () => {
    for (const d of COMMIT_DRIVERS) {
      expect(d.id).toBeTruthy();
      expect(d.kind).toBeTruthy();
      expect(d.closestSelector).toBeTruthy();
      expect(d.summary.length).toBeGreaterThan(10);
    }
  });
});

describe("dom.commit handler (@since 0.4.0)", () => {
  let router: ActionRouter;
  let executeScript: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.unstubAllGlobals();
    router = new ActionRouter();
    executeScript = vi.fn();
    vi.stubGlobal("chrome", {
      tabs: { query: vi.fn().mockResolvedValue([{ id: 42 }]) },
      scripting: { executeScript },
    });
    registerDomHandlers(router, makeDebuggerMock());
  });

  it("returns INVALID_PARAMS when kind missing", async () => {
    const resp = await router.dispatch(
      mkReq(
        "dom.commit",
        { value: { start: "2026-01-01", end: "2026-03-31" }, selector: ".el-date-editor" },
        42,
      ),
    );
    expect(resp.error?.code).toBe(VtxErrorCode.INVALID_PARAMS);
    expect(resp.error?.message).toContain("kind");
  });

  it("returns INVALID_PARAMS when value missing", async () => {
    const resp = await router.dispatch(
      mkReq("dom.commit", { kind: "datetimerange", selector: ".el-date-editor" }, 42),
    );
    expect(resp.error?.code).toBe(VtxErrorCode.INVALID_PARAMS);
    expect(resp.error?.message).toContain("value");
  });

  it("returns INVALID_PARAMS when kind has no driver", async () => {
    const resp = await router.dispatch(
      mkReq(
        "dom.commit",
        {
          kind: "radio-group",
          value: "option-a",
          selector: ".el-radio-group",
        },
        42,
      ),
    );
    expect(resp.error?.code).toBe(VtxErrorCode.INVALID_PARAMS);
    expect(resp.error?.message).toContain("No commit driver");
  });

  it("passes selector + closestSelector + ariaClosest + value + timeout + driverId into executeScript args", async () => {
    executeScript.mockResolvedValue([
      {
        result: {
          result: {
            success: true,
            driver: "element-plus-checkbox-group",
            checkedAfter: ["a", "b"],
          },
        },
      },
    ]);
    const resp = await router.dispatch(
      mkReq(
        "dom.commit",
        {
          kind: "checkbox-group",
          value: ["a", "b"],
          selector: ".roles",
          timeout: 5000,
        },
        42,
      ),
    );
    expect(resp.error).toBeUndefined();
    expect(resp.result).toMatchObject({
      success: true,
      driver: "element-plus-checkbox-group",
    });
    const call = executeScript.mock.calls[0][0];
    expect(call.args[0]).toBe(".roles");                       // selector
    expect(call.args[1]).toBe(".el-checkbox-group");           // closestSelector
    // args[2] 是 kind="select" 二段路由用的 aria closestSelector(DEF-006),
    // checkbox-group 不读它但所有 commit 注入统一携带,故 value 后移到 args[3]。
    expect(call.args[2]).toMatch(/role="combobox"/);           // ariaClosest
    expect(call.args[3]).toEqual(["a", "b"]);                  // value
    expect(call.args[4]).toBe(5000);                           // timeoutMs
    expect(call.args[5]).toBe("element-plus-checkbox-group");  // driverId
  });

  it.each(["daterange", "datetimerange"])("preserves the Element Plus %s CDP path", async (kind) => {
    const withTime = kind === "datetimerange";
    const dom = new JSDOM(`
      <div class="el-date-editor el-range-editor"><input id="first" class="el-range-input"><input class="el-range-input"></div>
      <div class="el-date-range-picker ${withTime ? "has-time" : ""}" hidden>
        <div class="el-date-range-picker__header">2026-11</div><div class="el-date-range-picker__header">2026-12</div>
        <table class="el-date-range-picker__content is-left"><tr><td id="left">30</td></tr></table>
        <table class="el-date-range-picker__content is-right"><tr><td id="right">1</td></tr></table>
        <input class="el-input__inner" placeholder="Start Time"><input class="el-input__inner" placeholder="End Time">
        <button id="ok">OK</button>
      </div>
    `, { runScripts: "outside-only" });
    const { window } = dom;
    const { document } = window;
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", document);
    try {
      const inputs = document.querySelectorAll<HTMLInputElement>(".el-range-input");
      const times = document.querySelectorAll<HTMLInputElement>(".el-input__inner");
      const panel = document.querySelector<HTMLElement>(".el-date-range-picker")!;
      inputs[0].scrollIntoView = () => {};
      panel.getBoundingClientRect = () => ({ width: 200, height: panel.hidden ? 0 : 200 }) as DOMRect;
      const positions = new Map<number, HTMLElement>();
      for (const [i, id] of ["first", "left", "right", "ok"].entries()) {
        const el = document.getElementById(id)!;
        const x = 100 + i * 50;
        el.innerText = el.textContent ?? "";
        el.getBoundingClientRect = () => ({ left: x - 5, top: 10, width: 10, height: 10 }) as DOMRect;
        positions.set(x, el);
      }
      inputs[0].onclick = () => { panel.hidden = false; };
      const selected: string[] = [];
      document.getElementById("left")!.onclick = () => { selected.push("2026-11-30"); };
      function commit() {
        selected.forEach((date, i) => { inputs[i].value = withTime ? `${date} ${times[i].value}` : date; });
        panel.hidden = true;
      }
      document.getElementById("right")!.onclick = () => {
        selected.push("2026-12-01");
        if (!withTime) commit();
      };
      document.getElementById("ok")!.onclick = commit;
      executeScript.mockImplementation(async (request: chrome.scripting.ScriptInjection) => {
        if (request.files) {
          vi.resetModules();
          await import("../src/page-side/fill-reject.js");
          return [{}];
        }
        const run = window.eval(`(${String(request.func)})`) as (...args: unknown[]) => unknown;
        return [{ result: await run(...(request.args ?? [])) }];
      });
      const debuggerMgr = makeDebuggerMock();
      debuggerMgr.sendCommand.mockImplementation(async (_tab: number, method: string, event: { type: string; x: number }) => {
        if (method === "Input.dispatchMouseEvent" && event.type === "mouseReleased") positions.get(event.x)?.click();
      });
      registerDomHandlers(router, debuggerMgr);
      const start = withTime ? "2026-11-30 09:10:11" : "2026-11-30";
      const end = withTime ? "2026-12-01 18:19:20" : "2026-12-01";
      const response = await router.dispatch(mkReq("dom.commit", { kind, selector: "#first", value: { start, end } }, 42));
      expect(response.error).toBeUndefined();
      expect(response.result).toMatchObject({
        success: true, driver: `element-plus-${kind}`, startValue: start, endValue: end, transport: "cdp-real-mouse",
      });
      expect(Array.from(inputs, (input) => input.value)).toEqual([start, end]);
    } finally {
      window.close();
      vi.unstubAllGlobals();
    }
  });

  it("maps page-side COMMIT_FAILED result to COMMIT_FAILED error with stage in context", async () => {
    executeScript.mockResolvedValue([
      {
        result: {
          error: "Toggle did not converge",
          errorCode: "COMMIT_FAILED",
          stage: "toggle",
        },
      },
    ]);
    const resp = await router.dispatch(
      mkReq(
        "dom.commit",
        {
          kind: "checkbox-group",
          value: ["a", "b"],
          selector: ".roles",
        },
        42,
      ),
    );
    expect(resp.error?.code).toBe(VtxErrorCode.COMMIT_FAILED);
    expect(resp.error?.context?.extras).toMatchObject({
      driverId: "element-plus-checkbox-group",
      stage: "toggle",
    });
  });

  it("maps page-side UNSUPPORTED_TARGET (closest mismatch) to UNSUPPORTED_TARGET", async () => {
    executeScript.mockResolvedValue([
      {
        result: {
          error: 'Target does not match driver closestSelector ".el-checkbox-group"',
          errorCode: "UNSUPPORTED_TARGET",
          extras: { driverId: "element-plus-checkbox-group" },
        },
      },
    ]);
    const resp = await router.dispatch(
      mkReq(
        "dom.commit",
        {
          kind: "checkbox-group",
          value: ["a"],
          selector: "button.unrelated",
        },
        42,
      ),
    );
    expect(resp.error?.code).toBe(VtxErrorCode.UNSUPPORTED_TARGET);
  });

  it("maps ELEMENT_NOT_FOUND correctly", async () => {
    executeScript.mockResolvedValue([
      {
        result: {
          error: "Element not found: .missing",
          errorCode: "ELEMENT_NOT_FOUND",
        },
      },
    ]);
    const resp = await router.dispatch(
      mkReq(
        "dom.commit",
        {
          kind: "checkbox-group",
          value: ["a"],
          selector: ".missing",
        },
        42,
      ),
    );
    expect(resp.error?.code).toBe(VtxErrorCode.ELEMENT_NOT_FOUND);
  });
});
