import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sequenceConformanceCases } from "../../shared/tests/conformance/sequence-cases.js";

const { sendRequestMock } = vi.hoisted(() => ({ sendRequestMock: vi.fn() }));
vi.mock("../src/client.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/client.js")>(),
  sendRequest: (...args: unknown[]) => sendRequestMock(...args),
}));

import { createProgram } from "../src/index.js";

beforeEach(() => sendRequestMock.mockReset());
afterEach(() => { vi.restoreAllMocks(); process.exitCode = 0; });

describe("CLI sequence host conformance", () => {
  it.each(sequenceConformanceCases)("$name", async (testCase) => {
    const output: string[] = [];
    vi.spyOn(console, "log").mockImplementation((value) => output.push(String(value)));
    for (const reply of testCase.replies) {
      if (reply.error) sendRequestMock.mockRejectedValueOnce(new Error(reply.error));
      else sendRequestMock.mockResolvedValueOnce({ result: reply.result });
    }
    await createProgram().parseAsync([
      "sequence", "--steps", JSON.stringify(testCase.steps),
      "--on-failure", testCase.onFailure, "--json",
    ], { from: "user" });
    const report = JSON.parse(output.join("\n")) as { steps: Array<{ state: string }> };
    expect(report.steps.map((step) => step.state)).toEqual(testCase.expectedStates);
    const calls = sendRequestMock.mock.calls;
    expect(calls).toHaveLength(testCase.expectedCalls.length);
    testCase.expectedCalls.forEach(({ action, params }, index) => {
      expect(calls[index][0]).toBe(action);
      expect(calls[index][1]).toMatchObject(params);
    });
  });
});
