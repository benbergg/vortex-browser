import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/client.js", () => ({ sendRequest: vi.fn() }));
vi.mock("../src/lib/event-store.js", () => ({
  eventStore: { drain: vi.fn(() => []), subscribe: vi.fn(() => "sub_test"), unsubscribe: vi.fn(() => true) },
}));

import { sendRequest } from "../src/client.js";
import { handleCallTool } from "../src/server.js";

beforeEach(() => {
  vi.mocked(sendRequest).mockReset();
  vi.mocked(sendRequest).mockResolvedValue({ result: { success: true } } as never);
});

describe("vortex_wait_for idle handler", () => {
  it.each([["typo"], [""], [null], [false], [true], [0], [1], [{}], [[]]])("拒绝非法 value %j 且不发送请求", async (value) => {
    const result = await handleCallTool({ params: { name: "vortex_wait_for", arguments: { mode: "idle", value, tabId: 42 } } });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("INVALID_PARAMS");
    expect(sendRequest).not.toHaveBeenCalled();
  });

  it.each([
    [{}, "page.waitForXhrIdle"],
    [{ value: undefined }, "page.waitForXhrIdle"],
    [{ value: "xhr" }, "page.waitForXhrIdle"],
    [{ value: "net" }, "page.waitForNetworkIdle"],
    [{ value: "network" }, "page.waitForNetworkIdle"],
    [{ value: "dom" }, "dom.waitSettled"],
  ])("合法参数 %j 发送 %s 并透传等待参数", async (valueParam, action) => {
    const result = await handleCallTool({ params: { name: "vortex_wait_for", arguments: { mode: "idle", ...valueParam, tabId: 42, timeout: 1234, urlPattern: "/api/", minRequests: 2 } } });
    expect(result.isError).not.toBe(true);
    expect(sendRequest).toHaveBeenCalledWith(action, { timeout: 1234, urlPattern: "/api/", minRequests: 2 }, expect.anything(), 42, expect.anything());
  });
});
