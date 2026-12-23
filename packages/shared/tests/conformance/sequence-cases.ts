import type { OnFailure, SequenceStepInput, StepState } from "../../src/sequence.js";

export interface SequenceConformanceCase {
  name: string;
  steps: SequenceStepInput[];
  onFailure: OnFailure;
  replies: Array<{ result?: Record<string, unknown>; error?: string }>;
  expectedStates: StepState[];
  expectedCalls: Array<{ action: string; params: Record<string, unknown> }>;
}

const effect = {
  domMutations: 1, networkRequests: 0, urlChanged: false,
  focusChanged: false, ariaChanged: false, userFeedback: "none",
};

/** Independent behavioral expectations shared by the MCP and CLI adapters. */
export const sequenceConformanceCases: SequenceConformanceCase[] = [
  {
    name: "confirmed click then matching fill",
    steps: [{ action: "click", target: "#go" }, { action: "fill", target: "#name", value: "alice" }],
    onFailure: "stop",
    replies: [{ result: { effect } }, { result: { value: "alice" } }],
    expectedStates: ["executed_verified", "executed_verified"],
    expectedCalls: [
      { action: "dom.click", params: { selector: "#go", observeEffect: true } },
      { action: "dom.fill", params: { selector: "#name", value: "alice" } },
    ],
  },
  {
    name: "unknown click stops without executing the next step",
    steps: [{ action: "click", target: "#go" }, { action: "fill", target: "#name", value: "alice" }],
    onFailure: "stop",
    replies: [{ result: {} }],
    expectedStates: ["executed_unverified", "not_executed"],
    expectedCalls: [{ action: "dom.click", params: { selector: "#go", observeEffect: true } }],
  },
  {
    name: "failed action stops without executing the next step",
    steps: [{ action: "click", target: "#go" }, { action: "fill", target: "#name", value: "alice" }],
    onFailure: "stop",
    replies: [{ error: "target unavailable" }],
    expectedStates: ["failed", "not_executed"],
    expectedCalls: [{ action: "dom.click", params: { selector: "#go", observeEffect: true } }],
  },
  {
    name: "continue proceeds after a failed action",
    steps: [{ action: "click", target: "#go" }, { action: "fill", target: "#name", value: "alice" }],
    onFailure: "continue",
    replies: [{ error: "target unavailable" }, { result: { value: "alice" } }],
    expectedStates: ["failed", "executed_verified"],
    expectedCalls: [
      { action: "dom.click", params: { selector: "#go", observeEffect: true } },
      { action: "dom.fill", params: { selector: "#name", value: "alice" } },
    ],
  },
  {
    name: "hover is not self-verifiable and does not stop the next step",
    steps: [{ action: "hover", target: "#menu" }, { action: "fill", target: "#name", value: "alice" }],
    onFailure: "stop",
    replies: [{ result: {} }, { result: { value: "alice" } }],
    expectedStates: ["executed_unverified", "executed_verified"],
    expectedCalls: [
      { action: "dom.hover", params: { selector: "#menu" } },
      { action: "dom.fill", params: { selector: "#name", value: "alice" } },
    ],
  },
];
