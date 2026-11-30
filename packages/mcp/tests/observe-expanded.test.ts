import { describe, expect, it, vi } from "vitest";
import { parseObserveSnapshot } from "../../vortex-bench/src/runner/observe-parser.js";

vi.mock("../src/client.js", () => ({ sendRequest: vi.fn() }));
vi.mock("../src/lib/event-store.js", () => ({
  eventStore: { drain: vi.fn(() => []), subscribe: vi.fn(() => "sub_test"), unsubscribe: vi.fn(() => true) },
}));

describe("vortex_observe expanded state", () => {
  it("renders the default collapsed state, preserves false in full JSON, then renders expanded", async () => {
    const { sendRequest } = await import("../src/client.js");
    const snapshot = (expanded: boolean) => ({ result: {
      snapshotId: expanded ? "open" : "closed", url: "https://x/", elements: [
        { index: 0, frameId: 0, tag: "button", role: "button", name: "Menu", state: { expanded, required: true } },
      ],
    } });
    vi.mocked(sendRequest).mockReset().mockResolvedValueOnce(snapshot(false) as never)
      .mockResolvedValueOnce(snapshot(false) as never).mockResolvedValueOnce(snapshot(true) as never);
    const { handleCallTool } = await import("../src/server.js");
    const observe = (args: Record<string, unknown>) => handleCallTool({ params: { name: "vortex_observe", arguments: { tabId: 42, ...args } } });
    const text = (result: Awaited<ReturnType<typeof observe>>) => (result.content[0] as { text: string }).text;
    const closed = parseObserveSnapshot(text(await observe({})));
    expect(closed.rows).toHaveLength(1);
    expect(closed.rows[0]).toMatchObject({ role: "button", name: "Menu", flags: ["required", "collapsed"], depth: 0 });
    expect(closed.rows[0].ref).toMatch(/^@[a-f0-9]{4}:e0$/);
    const full = JSON.parse(text(await observe({ detail: "full" })));
    expect(full.elements[0].state.expanded).toBe(false);
    const open = parseObserveSnapshot(text(await observe({})));
    expect(open.rows).toHaveLength(1);
    expect(open.rows[0]).toMatchObject({ name: "Menu", flags: ["required", "expanded"] });
  });
});
