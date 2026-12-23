import { beforeEach, describe, expect, it, vi } from "vitest";
import { sequenceConformanceCases } from "../../shared/tests/conformance/sequence-cases.js";
import { errorConformanceCases } from "../../shared/tests/conformance/error-cases.js";

vi.mock("../src/client.js", () => ({ sendRequest: vi.fn() }));
vi.mock("../src/lib/event-store.js", () => ({
  eventStore: { drain: vi.fn(() => []), subscribe: vi.fn(), unsubscribe: vi.fn() },
}));

import { sendRequest } from "../src/client.js";
import { handleCallTool } from "../src/server.js";

beforeEach(() => vi.mocked(sendRequest).mockReset());

describe("MCP caller-visible error conformance", () => {
  it.each(errorConformanceCases)("preserves the shared $name error", async ({ error }) => {
    vi.mocked(sendRequest).mockResolvedValueOnce({ error } as never);
    const response = await handleCallTool({ params: {
      name: "vortex_act", arguments: { action: "click", target: "#go" },
    } });
    expect(response.isError).toBe(true);
    const text = (response.content as Array<{ text: string }>).map((item) => item.text).join("\n");
    expect(text).toContain(error.code);
    expect(text).toContain(error.message);
    expect(text).toContain(error.hint);
  });
});

describe("MCP sequence host conformance", () => {
  it.each(sequenceConformanceCases)("$name", async (testCase) => {
    for (const reply of testCase.replies) {
      vi.mocked(sendRequest).mockResolvedValueOnce((reply.error
        ? { error: { code: "ELEMENT_NOT_FOUND", message: reply.error } }
        : { result: reply.result }) as never);
    }
    const response = await handleCallTool({ params: {
      name: "vortex_sequence",
      arguments: { steps: testCase.steps, onFailure: testCase.onFailure },
    } });
    expect(response.isError).not.toBe(true);
    const report = JSON.parse((response.content[0] as { text: string }).text) as {
      steps: Array<{ state: string }>;
    };
    expect(report.steps.map((step) => step.state)).toEqual(testCase.expectedStates);
    const calls = vi.mocked(sendRequest).mock.calls;
    expect(calls).toHaveLength(testCase.expectedCalls.length);
    testCase.expectedCalls.forEach(({ action, params }, index) => {
      expect(calls[index][0]).toBe(action);
      expect(calls[index][1]).toMatchObject(params);
    });
  });
});
