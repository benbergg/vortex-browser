import type { VtxErrorPayload } from "../../src/errors.js";

/** Transport errors both hosts must preserve for their callers. */
export const errorConformanceCases: Array<{ name: string; error: VtxErrorPayload }> = [
  {
    name: "stale snapshot",
    error: {
      code: "STALE_SNAPSHOT",
      message: "Snapshot no longer matches the page",
      hint: "Call vortex_observe and retry with a fresh ref.",
      recoverable: true,
    },
  },
  {
    name: "policy refusal",
    error: {
      code: "DOMAIN_POLICY_BLOCKED",
      message: "The target hostname is blocked",
      hint: "Use an allowed URL or update the session policy before retrying.",
      recoverable: false,
    },
  },
];
