import { it, expect, vi } from "vitest";
import { declarations, modelTrial } from "../src/click-post-text/model.js";
import { fixture } from "../src/click-post-text/fixture.js";
import { cases, judge, metrics, summary } from "../src/click-post-text/score.js";
import { session, script, route } from "../src/click-post-text/run.js";
const def = (properties: Record<string, unknown>) => [
  {
    name: "vortex_act",
    description: "click",
    inputSchema: { type: "object" as const, properties: { options: { properties } } },
  },
];
it("checks baseline and gives only B the new option", () => {
  const b = def({ readTextAfterClick: { type: "string" } });
  const tools = declarations(b, def({}));
  expect(JSON.stringify(tools.A)).not.toContain("readTextAfterClick");
  expect(JSON.stringify(tools.B)).toContain("readTextAfterClick");
  expect(() => declarations(b, [])).toThrow();
});
const message = (name: string, args: object) => ({
  message: {
    role: "assistant",
    content: null,
    tool_calls: [{ type: "function", id: "id", function: { name, arguments: JSON.stringify(args) } }],
  },
  usage: { prompt_tokens: 7, completion_tokens: 3, completion_tokens_details: { reasoning_tokens: 2 } },
});
const model = { model: "mock", seed: 1, group: "B" as const, tabId: 17, tools: [] };
it.each([
  ["vortex_wait_for", { mode: "info", tabId: 17 }],
  ["vortex_wait_for", { mode: "custom", value: "secret", tabId: 17 }],
  ["vortex_observe", { tabId: 18 }],
  ["vortex_observe", { tabId: 17, extra: "secret" }],
  ["vortex_tab_list", {}],
] as const)("blocks %s without echo", async (name, args) => {
  const send = vi.fn();
  const request = vi.fn().mockResolvedValue(message(name, args));
  const r = await modelTrial(route("B", 17, send, Date.now() + 30000), model, request);
  expect(r.failure).toBe("violation");
  expect(send).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(r)).not.toContain("secret");
});
it("uses model decisions, accumulates actual usage once, never retries on timeout", async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce("button 目标 [ref=@abcd:e1]")
    .mockResolvedValueOnce({
      success: true,
      postText: { status: "read", text: truth.title, truncated: false },
    });
  const request = vi
    .fn()
    .mockResolvedValueOnce(message("vortex_observe", { tabId: 17 }))
    .mockResolvedValueOnce(
      message("vortex_act", {
        action: "click",
        target: "@abcd:e1",
        tabId: 17,
        options: { readTextAfterClick: "#detail h2" },
      }),
    )
    .mockResolvedValueOnce({
      message: { role: "assistant", content: truth.title },
      usage: { prompt_tokens: 11, completion_tokens: 4 },
    });
  const r = await modelTrial(route("B", 17, send, Date.now() + 30000), model, request);
  expect(r).toMatchObject({ tokens: 35, answer: truth.title });
  expect(send).toHaveBeenCalledTimes(2);
  const timed = vi.fn().mockRejectedValue(Error("timeout"));
  expect(await modelTrial(route("B", 17, send, Date.now() + 30000), model, timed)).toMatchObject({
    tokens: null,
    failure: "request failed",
  });
  expect(timed).toHaveBeenCalledTimes(1);
});
it("distinguishes complete pairs, missing usage, repeated trials and stop conditions", () => {
  const rows = cases.flatMap((scenario, i) =>
    [0, 1, 2].flatMap((j) =>
      (["A", "B"] as const).map((group) => ({
        group,
        scenario,
        seed: i * 3 + j,
        calls: group === "A" ? 3 : 2,
        ms: 100,
        success: i < 4,
        tokens: 100,
        complete: true,
        injections: 1,
        wrong: false,
        repeat: false,
        unsupported: false,
        stop: false,
      })),
    ),
  );
  expect(summary(rows, "model").verdict).toBe("passed");
  expect(summary(rows, "scripted").verdict).toBe("unverified");
  expect(summary([...rows.slice(1), rows[1]], "model").verdict).toBe("unverified");
  expect(summary([{ ...rows[0], tokens: null }, ...rows.slice(1)], "model").verdict).toBe("unverified");
  expect(summary([{ ...rows[0], stop: true }, ...rows.slice(1)], "model").verdict).toBe("stop");
  expect(
    summary(
      rows.map((r) => ({ ...r, success: false })),
      "model",
    ).verdict,
  ).toBe("unverified");
});
it("keeps trial truth across navigation on loopback only", async () => {
  const f = await fixture("navigate", "详情：abcdef12");
  try {
    const endpoint = `http://127.0.0.1:${new URL(f.url).hash.slice(1)}`;
    expect((await fetch(endpoint)).status).toBe(403);
    for (const e of [
      { type: "load", doc: "first" },
      { type: "click", id: "target", doc: "first" },
      { type: "load", doc: "next" },
    ]) {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { Origin: "http://127.0.0.1:5173" },
        body: JSON.stringify(e),
      });
      expect(res.ok).toBe(true);
    }
    expect(f.truth).toMatchObject({ doc: "first", current: "next", clicks: ["target"], version: 0 });
  } finally {
    f.close();
  }
});
it("counts failed waits, rejects a second click and never reuses a stale ref", async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce("button 目标 [ref=@abcd:e1]")
    .mockResolvedValueOnce({ success: true })
    .mockRejectedValueOnce(Error("timeout"));
  const state = route("B", 17, send, Date.now() + 30000);
  await state.invoke("vortex_observe", { tabId: 17 });
  const click = {
    tabId: 17,
    target: "@abcd:e1",
    action: "click",
    options: { readTextAfterClick: "#detail h2" },
  };
  await expect(state.invoke("vortex_act", { ...click, target: "@dead:e1" })).rejects.toThrow();
  await state.invoke("vortex_act", click);
  await expect(state.invoke("vortex_act", click)).rejects.toThrow();
  await expect(script(state)).rejects.toThrow("timeout");
  expect(state.trace).toHaveLength(3);
  expect(state.trace[2].failed).toBe(true);
  expect(state.trace[2].ms).toBeGreaterThanOrEqual(0);
  expect(state.next()).toBeNull();
});
const truth = { title: "详情：abcdef12", doc: "one", clicks: ["target"], version: 1, current: "one" };
it("requires fresh, observed, original-document evidence and exactly one correct click", () => {
  expect(judge(truth, truth.title, truth.title).success).toBe(true);
  for (const change of [
    { version: 0 },
    { current: "two" },
    { clicks: ["other"] },
    { clicks: ["target", "target"] },
  ])
    expect(judge({ ...truth, ...change }, truth.title, truth.title).stop).toBe(true);
  expect(judge(truth, truth.title, "").stop).toBe(true);
  expect(judge(truth, "旧标题", "旧标题").stop).toBe(true);
});
it("counts failures, waits and rereads; no token estimate or zero-success pass", () => {
  const rows = Array.from({ length: 12 }, () => ({ calls: 3, ms: 100, success: true, tokens: 100 }));
  const a = metrics(rows);
  for (const n of [4, 5]) {
    const b = metrics(rows.map((r, i) => ({ ...r, calls: i < n ? 3 : 2 })));
    expect(1 - b.cost! / a.cost! >= 0.2).toBe(n === 4);
  }
  expect(metrics([...rows, { calls: 5, ms: 200, success: false, tokens: null }])).toMatchObject({
    cost: 41 / 12,
    p95: 200,
    tokens: null,
  });
  expect(metrics([{ ...rows[0], success: false }]).cost).toBeNull();
});
it("refuses a different browser before opening and isolates sessions", async () => {
  const health = vi.fn(
    async () =>
      new Response(
        JSON.stringify({ status: "ok", browsers: [{ browserId: "test", nmConnected: true }] }),
      ),
  );
  await expect(session("6801", "other", health)).rejects.toThrow();
  const a = await session("6801", "test", health);
  expect(a.VORTEX_SESSION_ID).not.toBe((await session("6801", "test", health)).VORTEX_SESSION_ID);
  expect(health).toHaveBeenCalledWith(
    "http://127.0.0.1:6801/health",
    expect.objectContaining({ redirect: "error" }),
  );
});
it.each(["A", "B"] as const)("immediate and delayed traces %s", async (group) => {
  for (const late of [false, true]) {
    let ready = !late;
    const send = vi.fn(async (name: string) => {
      if (name === "vortex_observe") return 'button "目标" @abcd:e1';
      if (name === "vortex_wait_for") {
        ready = true;
        return { found: true };
      }
      const text = ready ? truth.title : "加载中";
      return name === "vortex_act"
        ? { success: true, postText: { status: "read", text, truncated: false } }
        : text;
    });
    const state = route(group, 17, send, Date.now() + 30000);
    expect(await script(state)).toBe(truth.title);
    for (const step of state.trace) {
      expect(step.startedAt).toBeGreaterThan(0);
      expect(step.ms).toBeGreaterThanOrEqual(0);
    }
    expect(send).toHaveBeenCalledTimes((group === "A" ? 3 : 2) + (late ? 2 : 0));
    expect(send.mock.calls.filter(([name]) => name === "vortex_act")).toHaveLength(1);
  }
});
