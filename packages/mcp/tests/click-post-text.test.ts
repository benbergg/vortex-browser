import { beforeEach, expect, it, vi } from "vitest";
import { withDiagnosis } from "@vortex-browser/shared";
import { sendRequest } from "../src/client.js";
import { computeSnapshotHash, handleCallTool } from "../src/server.js";
import { dispatchNewTool } from "../src/tools/dispatch.js";

vi.mock("../src/client.js", () => ({ sendRequest: vi.fn() }));
const send = vi.mocked(sendRequest);
const call = (name: string, args: Record<string, unknown>) =>
  handleCallTool({ params: { name, arguments: args } });
const css = "#detail h2";
const options = { readTextAfterClick: css };
const target = `@${computeSnapshotHash("first")}:e1`;
const act = (extra: Record<string, unknown> = {}) =>
  call("vortex_act", { action: "click", tabId: 17, target, options, ...extra });
async function register(id: string, tabId?: number, query = false) {
  send.mockResolvedValueOnce({
    result: { snapshotId: id, url: "", elements: [{ index: 1, tag: "button", text: id }] },
  } as never);
  const result = await call(
    query ? "vortex_query" : "vortex_observe",
    query ? { mode: "elements", tabId } : { scope: "viewport", tabId },
  );
  expect(result.isError).not.toBe(true);
  send.mockClear();
  return `@${computeSnapshotHash(id)}:e1`;
}
beforeEach(async () => {
  send.mockReset().mockResolvedValue({ result: { success: true } } as never);
  await register("first", 17);
});
async function reject(extra: Record<string, unknown>, code = "INVALID_PARAMS") {
  const r = await act(extra);
  expect(send).not.toHaveBeenCalled();
  expect(r.isError).toBe(true);
  expect(r.content[0]).toMatchObject({ text: expect.stringContaining(code) });
}
it.each(
  Object.entries({
    missingTab: { tabId: undefined },
    stringTab: { tabId: "17" },
    frame: { frameId: 7, frameRef: "@f0" },
    normalized: { frameRef: "@f3" },
    child: { target: target.replace(":e", ":f7e"), frameRef: "@f0" },
    top: { readTextAfterClick: css, target: "@e1", options: undefined },
    both: { readTextAfterClick: css },
    missing: { target: undefined },
    selector: { target: "#go" },
    mixed: { selector: "#go" },
    bare: { target: "@e1" },
    blank: { options: { readTextAfterClick: " " } },
    number: { options: { readTextAfterClick: 3 } },
    hover: { action: "hover" },
    fingerprint: { options: { ...options, fingerprint: { mode: "record" } } },
  }),
)("reject %s", async (_, args) => reject(args));
it("requires explicit same tab on both sides", async () => {
  await reject({ tabId: 18 }, "STALE_SNAPSHOT");
  await register("first");
  await reject({}, "STALE_SNAPSHOT");
  await reject({ tabId: undefined });
  await act({ options: undefined, tabId: undefined, target: "@e1" });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1]).not.toHaveProperty("readTextAfterClick");
});
it("retains hash check across observations", async () => {
  await register("second", 17);
  await reject({}, "STALE_SNAPSHOT");
  await reject({ target: "@e1" });
});
it("only observe registers eligible refs", async () => {
  const ref = await register("query", 17, true);
  await reject({ target: ref }, "STALE_SNAPSHOT");
  await act({ target: ref, options: undefined });
  expect(send).toHaveBeenCalledTimes(1);
  await act({ target: await register("new", 17) });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1]).toMatchObject(options);
});
it("strips flat bypass in dispatch", () => {
  expect(dispatchNewTool("vortex_act", { action: "click", ...options })?.params).not.toHaveProperty(
    "readTextAfterClick",
  );
});
it("dispatches once and tolerates older extension", async () => {
  const r = await act({ options: { ...options, observeEffect: true } });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toBe("dom.click");
  expect(send.mock.calls[0][1]).toMatchObject({
    ...options,
    observeEffect: true,
    index: 1,
    snapshotId: "first",
  });
  expect(r.content[0]).toMatchObject({ text: JSON.stringify({ success: true }, null, 2) });
});
it("does not replay unknown actions", async () => {
  send.mockResolvedValueOnce({ error: { code: "INTERNAL_ERROR", message: "unknown outcome" } } as never);
  expect((await act()).isError).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
});
it.each([100, 99880, 99955])("keeps action and diagnosis at %i", async (size) => {
  const value = { success: true, data: "x".repeat(size) };
  const postText = { status: "read", text: "x".repeat(512), truncated: false };
  send.mockResolvedValueOnce({ result: withDiagnosis({ ...value, postText }, "degraded") } as never);
  const r = await act();
  expect(send).toHaveBeenCalledTimes(1);
  const expected =
    size === 100
      ? { ...value, postText }
      : size === 99880
        ? { ...value, postText: { status: "unavailable" } }
        : value;
  expect(r.content[0]).toMatchObject({ text: JSON.stringify(expected, null, 2) });
  expect(r.content[1]).toMatchObject({ text: expect.stringContaining("degraded") });
});
