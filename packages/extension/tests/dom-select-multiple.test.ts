// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DOM_SELECT_PAGE_FUNC } from "../src/handlers/dom.js";

beforeEach(() => {
  document.body.innerHTML = `<select multiple><option selected>A</option><option selected>B</option><option>C</option></select>`;
  vi.stubGlobal("__vortexDomResolve", {
    queryAllDeep: (sel: string) => document.querySelectorAll(sel),
    isEnabled: (el: HTMLSelectElement) => !el.disabled,
  });
  vi.spyOn(document.querySelector("select")!, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 80, 40));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it.each([false, true])("选择后依次派发 input 和 change，联动读取新值 (multiple=%s)", async (multiple) => {
  const select = document.querySelector("select")!;
  select.multiple = multiple;
  const events: string[] = [];
  const output = document.createElement("output");
  select.oninput = (event) => {
    events.push(`${event.type}:${event.bubbles}:${event.composed}`);
    output.value = Array.from(select.selectedOptions, o => o.value).join(",");
  };
  select.onchange = (event) => events.push(`${event.type}:${event.bubbles}:${event.composed}`);
  await DOM_SELECT_PAGE_FUNC("select", multiple ? ["B", "C"] : "C", 100);
  expect(events).toEqual(["input:true:true", "change:true:false"]);
  expect(output.value).toBe(multiple ? "B,C" : "C");
});

it("分页目标在 input 后失效时不继续派发 change", async () => {
  const select = document.querySelector("select")!;
  vi.stubGlobal("__vortexPageSnapshots", { snap: { validate: () => select.isConnected ? select : null } });
  select.oninput = () => select.remove();
  const change = vi.fn();
  select.onchange = change;
  expect(await DOM_SELECT_PAGE_FUNC("select", "C", 100, { snapshotId: "snap", nodeIndex: 0 }))
    .toMatchObject({ errorCode: "STALE_SNAPSHOT", extras: { actionMayHaveExecuted: true } });
  expect(change).not.toHaveBeenCalled();
});

it("同数量回弹也返回 NO_EFFECT 和实际选中值", async () => {
  const select = document.querySelector("select")!;
  select.onchange = () => {
    select.options[0].selected = true;
    select.options[2].selected = false;
  };
  expect(await DOM_SELECT_PAGE_FUNC("select", ["B", "C"], 100)).toMatchObject({
    errorCode: "NO_EFFECT", extras: { selected: ["A", "B"] },
  });
});

it("逆序和重复请求按选项去重，返回 DOM 顺序", async () => {
  expect(await DOM_SELECT_PAGE_FUNC("select", ["C", "B", "C"], 100)).toMatchObject({
    result: { success: true, value: ["B", "C"] },
  });
});
