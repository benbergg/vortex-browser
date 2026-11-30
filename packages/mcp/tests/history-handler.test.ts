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

describe("vortex_history handler", () => {
  it.each(["sideways", "", null, 0, false, {}, []])("拒绝非法 direction %j 且不发送请求", async (direction) => {
    const result = await handleCallTool({ params: { name: "vortex_history", arguments: { direction, tabId: 42 } } });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("INVALID_PARAMS");
    expect(sendRequest).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, "page.back"],
    ["back", "page.back"],
    ["forward", "page.forward"],
  ])("direction %s 发送 %s", async (direction, action) => {
    const result = await handleCallTool({ params: { name: "vortex_history", arguments: { direction, tabId: 42 } } });
    expect(result.isError).not.toBe(true);
    expect(sendRequest).toHaveBeenCalledWith(action, {}, expect.anything(), 42, expect.anything());
  });
});
