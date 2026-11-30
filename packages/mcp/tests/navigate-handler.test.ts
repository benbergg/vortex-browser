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

describe("vortex_navigate handler", () => {
  it.each([[null], [""], ["false"], ["true"], [0], [1], [[]], [{}]])("拒绝非法 reload %j 且不发送请求", async (reload) => {
    const result = await handleCallTool({ params: { name: "vortex_navigate", arguments: { reload, url: "http://e.com", tabId: 42 } } });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("INVALID_PARAMS");
    expect(sendRequest).not.toHaveBeenCalled();
  });

  it.each([
    [{}, "page.navigate"],
    [{ reload: undefined }, "page.navigate"],
    [{ reload: false }, "page.navigate"],
    [{ reload: true }, "page.reload"],
  ])("合法参数 %j 发送 %s 并透传其余参数", async (reloadParam, action) => {
    const result = await handleCallTool({ params: { name: "vortex_navigate", arguments: { ...reloadParam, url: "http://e.com", tabId: 42, timeout: 1234 } } });
    expect(result.isError).not.toBe(true);
    expect(sendRequest).toHaveBeenCalledWith(action, { url: "http://e.com", timeout: 1234 }, expect.anything(), 42, expect.anything());
  });
});
