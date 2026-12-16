import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { DomActions, VtxErrorCode } from "@vortex-browser/shared";
import { registerDomHandlers } from "../src/handlers/dom.js";
import { ActionRouter } from "../src/lib/router.js";

const dateTime = { start: "2026-11-30 09:10:11", end: "2026-12-01 18:19:20" };
const dates = { start: "2026-11-12", end: "2026-11-18" };

async function fixture(options: {
  prefix?: string;
  dateOnly?: boolean;
  existing?: boolean;
  readonlyEnd?: boolean;
  mouseDownOnly?: "both" | "end";
  replaceStartOnMouseDown?: boolean;
  disabledConfirm?: boolean;
  noAdvance?: boolean;
  noFinalize?: boolean;
  rollback?: boolean;
  popup?: "stale-only" | "ambiguous" | "linked" | "linked-hidden";
  unavailableModule?: boolean;
  deferredExecution?: boolean;
} = {}) {
  const { prefix = "ant", dateOnly = false } = options;
  const picker = `${prefix}-picker`;
  const dom = new JSDOM(`
    <form id="filters">
      <div id="target" class="${picker} ${picker}-range">
        <div class="${picker}-input"><input id="start"></div>
        <div class="${picker}-input"><input id="end" readonly></div>
      </div>
      <div class="${picker} ${picker}-range"><input id="other" value="untouched"><input></div>
      <button id="query">查询</button>
    </form>
    <div class="${picker}-dropdown" id="stale"><div class="${picker}-ok"><button>OK</button></div></div>
    <div class="${picker}-dropdown" id="popup" hidden>
      <div id="panel">${dateOnly ? "" : `<ul><li class="${picker}-ok"><button>确定</button></li></ul>`}</div>
    </div>
    <div class="${picker}-dropdown" id="ambiguous" hidden></div>
  `, { pretendToBeVisual: true, runScripts: "outside-only" });
  const { window } = dom;
  const { document } = window;
  // jsdom has no CSS global; this fixture uses only simple identifiers.
  Object.defineProperty(window, "CSS", { value: { escape: (id: string) => {
    if (!/^[\w-]+$/.test(id)) throw new Error(`Unexpected CSS identifier: ${id}`);
    return id;
  } } });
  for (const el of document.querySelectorAll<HTMLElement>("input, button, ." + picker + "-dropdown")) {
    // jsdom does not lay out even visible elements.
    el.getClientRects = () => (el.closest("[hidden]") ? [] : [{}]) as unknown as DOMRectList;
  }
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  const start = document.querySelector<HTMLInputElement>("#start")!;
  const end = document.querySelector<HTMLInputElement>("#end")!;
  const fields = [start, end];
  const popup = document.querySelector<HTMLElement>("#popup")!;
  const stale = document.querySelector<HTMLElement>("#stale")!;
  const ambiguous = document.querySelector<HTMLElement>("#ambiguous")!;
  const ok = popup.querySelector<HTMLButtonElement>("button");
  const initial = options.existing
    ? ["2026-10-20 07:00:00", "2026-10-22 17:00:00"]
    : ["", ""];
  let committed = [...initial];
  let draft = [...initial];
  let confirms = 0;
  let queryClicks = 0;
  let staleClicks = 0;
  const writes: string[] = [];
  const activations: string[] = [];
  fields.forEach((field, i) => { field.value = draft[i]; });
  if (options.popup === "linked" || options.popup === "linked-hidden") start.setAttribute("aria-controls", "panel");
  if (options.popup === "linked-hidden") stale.hidden = true;
  if (ok) ok.disabled = !!options.disabledConfirm;
  stale.querySelector("button")!.addEventListener("click", () => { staleClicks++; });
  document.querySelector("#filters")!.addEventListener("submit", (event) => {
    event.preventDefault();
    queryClicks++;
  });
  function finish() {
    if (!options.rollback) committed = [...draft];
    // Controlled rerender on close, including the case where close discards the draft.
    queueMicrotask(() => { fields.forEach((field, i) => { field.value = committed[i]; }); });
    popup.hidden = true;
  }
  fields.forEach((field, i) => {
    const mouseDownOnly = options.mouseDownOnly === "both" || (i === 1 && options.mouseDownOnly === "end");
    if (mouseDownOnly) field.readOnly = true;
    for (const type of ["mousedown", "mouseup", "click"] as const) {
      field.addEventListener(type, (event) => { activations.push(`${field.id}:${type}:${event.buttons}`); });
    }
    if (i === 0 && options.replaceStartOnMouseDown) {
      field.addEventListener("mousedown", () => { field.replaceWith(field.cloneNode()); });
    }
    field.addEventListener(mouseDownOnly ? "mousedown" : "click", (event) => {
      if (mouseDownOnly && (event.button !== 0 || event.buttons !== 1)) return;
      if (options.popup === "stale-only") return;
      if (options.popup === "linked-hidden") {
        stale.hidden = false;
        return;
      }
      popup.hidden = false;
      if (options.popup === "ambiguous" || options.popup === "linked") ambiguous.hidden = false;
      if (mouseDownOnly) field.readOnly = false;
      else if (i === 1 && !options.readonlyEnd) queueMicrotask(() => { end.readOnly = false; });
    });
    field.addEventListener("input", () => {
      writes.push(field.id);
      draft[i] = field.value;
    });
  });
  if (dateOnly) end.addEventListener("blur", () => finish());
  if (options.noFinalize) end.addEventListener("blur", () => { popup.hidden = true; });
  ok?.addEventListener("click", () => {
    confirms++;
    if (options.noAdvance) return;
    if (confirms === 1) {
      if (options.popup === "linked") end.focus(); // active end, still readonly until clicked
      else popup.hidden = true; // first confirmation closed, end needs opening again
    } else if (!options.noFinalize) finish();
  });

  const main = window as unknown as Record<string, unknown>;
  main.__vortexFillReject = { version: 1, checkRejectPattern: () => ({ rejected: false }) };
  const targets: chrome.scripting.InjectionTarget[] = [];
  let resumePageCall: (() => void) | undefined;
  let bundleRequested = false;
  vi.stubGlobal("chrome", {
    webNavigation: { getAllFrames: async () => [{ frameId: 7 }] },
    scripting: {
      executeScript: async (request: chrome.scripting.ScriptInjection) => {
        targets.push(request.target);
        if (request.files?.includes("page-side/fill-reject.js")) {
          bundleRequested = true;
          if (!options.unavailableModule) {
            vi.resetModules();
            await import("../src/page-side/fill-reject.js");
          }
          return [{ frameId: 7 }];
        }
        if (options.deferredExecution && bundleRequested) {
          await new Promise<void>((resolve) => { resumePageCall = resolve; });
        }
        // Chrome serializes the page function; executing it with host closures would hide injection bugs.
        const run = window.eval(`(${String(request.func)})`) as (...args: unknown[]) => unknown;
        return [{ frameId: 7, result: await run(...(request.args ?? [])) }];
      },
    },
  });
  const router = new ActionRouter();
  registerDomHandlers(router, { sendCommand: vi.fn(() => { throw new Error("Unexpected CDP action"); }) } as never);
  const commit = (value = dateOnly ? dates : dateTime, timeout = 800, selector = "#start") => router.dispatch({
    type: "tool_request",
    tool: DomActions.COMMIT,
    tabId: 42,
    requestId: "controlled-range",
    args: { selector, frameId: 7, kind: dateOnly ? "daterange" : "datetimerange", value, timeout },
  });
  return {
    commit, writes, activations, initial, targets,
    releasePageCall: () => resumePageCall?.(),
    get confirms() { return confirms; },
    get committed() { return committed; },
    get displayed() { return fields.map((field) => field.value); },
    assertInScope() {
      expect(queryClicks).toBe(0);
      expect(staleClicks).toBe(0);
      expect(document.querySelector<HTMLInputElement>("#other")!.value).toBe("untouched");
      expect(targets.length).toBeGreaterThan(0);
      expect(targets.every((target) => target.tabId === 42 && target.frameIds?.join() === "7")).toBe(true);
    },
    close: () => window.close(),
  };
}

let page: Awaited<ReturnType<typeof fixture>>;
afterEach(() => {
  page.close();
  vi.unstubAllGlobals();
});

function stage(response: Awaited<ReturnType<typeof page.commit>>, expected: string, code: VtxErrorCode = VtxErrorCode.COMMIT_FAILED) {
  expect(response.result).toBeUndefined();
  expect(response.error).toMatchObject({ code, context: { extras: { stage: expected } } });
  page.assertInScope();
}

describe("dom.commit drives an isolated controlled RangePicker", () => {
  it("commits a custom-prefix cross-month datetime range with two confirmations", async () => {
    page = await fixture({ prefix: "goods-manage", existing: true });
    const response = await page.commit();
    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({
      success: true, startValue: "2026-11-30 09:10:11", endValue: "2026-12-01 18:19:20",
      driver: expect.any(String), transport: expect.any(String),
    });
    const { committed } = page;
    expect(committed).toEqual(['2026-11-30 09:10:11','2026-12-01 18:19:20']);
    expect(page.confirms).toBe(2);
    page.assertInScope();
  });

  it.each([["both endpoints", "both"], ["only the end endpoint", "end"]] as const)("commits when mouse down alone unlocks %s", async (_, mouseDownOnly) => {
    page = await fixture({ mouseDownOnly });
    const response = await page.commit();
    expect(response.error, response.error?.message).toBeUndefined();
    expect(response.result).toMatchObject({ success: true });
    expect(page.committed).toEqual([dateTime.start, dateTime.end]);
    expect(page.writes).toEqual(["start", "end"]);
    expect(page.confirms).toBe(2);
    expect(page.activations).toEqual([
      "start:mousedown:1", "start:mouseup:0", "start:click:0",
      "end:mousedown:1", "end:mouseup:0", "end:click:0",
    ]);
    page.assertInScope();
  });

  it("stops the mouse activation sequence if the endpoint is replaced on mouse down", async () => {
    page = await fixture({ replaceStartOnMouseDown: true });
    stage(await page.commit(), "open-start");
    expect(page.activations).toEqual(["start:mousedown:1"]);
    expect(page.writes).toEqual([]);
    expect(page.confirms).toBe(0);
    expect(page.committed).toEqual(page.initial);
  });

  it("commits an empty standard date-only range in the same month without a confirm button", async () => {
    page = await fixture({ dateOnly: true });
    const response = await page.commit(undefined, 800, "#end");
    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({ success: true, startValue: "2026-11-12", endValue: "2026-11-18" });
    expect(page.committed).toEqual(["2026-11-12", "2026-11-18"]);
    expect(page.confirms).toBe(0);
    page.assertInScope();
  });

  it("uses only the explicitly linked portal with simultaneous popups and a temporarily readonly end", async () => {
    page = await fixture({ popup: "linked" });
    expect((await page.commit(undefined, 800, "#target")).error).toBeUndefined();
    expect(page.committed).toEqual([dateTime.start, dateTime.end]);
    expect(page.confirms).toBe(2);
    page.assertInScope();
  });

  it.each(["stale-only", "ambiguous", "linked-hidden"] as const)("does not touch any popup or input when association is %s", async (popup) => {
    page = await fixture({ popup });
    stage(await page.commit(undefined, 350), "open-start");
    expect(page.writes).toEqual([]);
    expect(page.confirms).toBe(0);
  });

  it("does not force a permanently readonly end or replay the first confirmation", async () => {
    page = await fixture({ readonlyEnd: true });
    stage(await page.commit(undefined, 350), "edit-end");
    expect(page.writes).toEqual(["start"]);
    expect(page.confirms).toBe(1);
    expect(page.committed).toEqual(page.initial);
  });

  it("does not count a displayed draft as committed when the confirmation is disabled", async () => {
    page = await fixture({ disabledConfirm: true });
    stage(await page.commit(undefined, 350), "confirm-start");
    expect(page.displayed[0]).toBe(dateTime.start);
    expect(page.confirms).toBe(0);
    expect(page.committed).toEqual(page.initial);
  });

  it("presses a confirmation only once if it neither advances nor closes", async () => {
    page = await fixture({ noAdvance: true });
    stage(await page.commit(undefined, 350), "advance-start");
    expect(page.confirms).toBe(1);
    expect(page.writes).toEqual(["start"]);
    expect(page.committed).toEqual(page.initial);
  });

  it("does not mistake closing on blur for a successful end confirmation", async () => {
    page = await fixture({ noFinalize: true });
    const response = await page.commit(undefined, 350);
    stage(response, "close");
    expect(response.error?.message).toContain("[close]");
    expect(response.error?.recoverable).toBe(false);
    expect(response.error?.hint).toContain("do not retry directly");
    expect(page.confirms).toBe(2);
    expect(page.committed).toEqual(page.initial);
  });

  it("rejects a range reverted by the controlled rerender after closing", async () => {
    page = await fixture({ rollback: true, existing: true });
    stage(await page.commit(undefined, 350), "verify");
    expect(page.confirms).toBe(2);
    expect(page.displayed).toEqual(page.initial);
    expect(page.committed).toEqual(page.initial);
  });

  it.each([
    ["nonexistent day", { start: "2026-02-30 09:10:11", end: dateTime.end }],
    ["reversed", { start: dateTime.end, end: dateTime.start }],
    ["wrong format", { start: "2026-11-30T09:10:11", end: dateTime.end }],
    ["invalid time", { start: "2026-11-30 24:00:00", end: dateTime.end }],
  ])("validates a %s range before writing", async (_, value) => {
    page = await fixture();
    stage(await page.commit(value), "validate", VtxErrorCode.INVALID_PARAMS);
    expect(page.writes).toEqual([]);
    expect(page.confirms).toBe(0);
  });

  it("does not fall back to the old driver when the RangePicker module cannot load", async () => {
    page = await fixture({ unavailableModule: true });
    stage(await page.commit(), "resolve");
    expect(page.writes).toEqual([]);
  });

  it("does not write when a queued page function executes after the deadline", async () => {
    page = await fixture({ deferredExecution: true });
    stage(await page.commit(undefined, 350), "execute");
    page.releasePageCall();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(page.writes).toEqual([]);
    expect(page.confirms).toBe(0);
  });
});
