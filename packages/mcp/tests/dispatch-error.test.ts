import { describe, it, expect } from "vitest";
import { DEFAULT_ERROR_META } from "@vortex-browser/shared";
import { formatDispatchError } from "../src/lib/dispatch-error.js";

describe("formatDispatchError：hint 三层兜底", () => {
  it("TAB_NOT_FOUND 使用默认恢复提示，但保留远端专用提示", () => {
    const error = { code: "TAB_NOT_FOUND", message: "No tab with id 999" };
    const prefix = "Error [TAB_NOT_FOUND]: No tab with id 999\nHint: ";
    expect(formatDispatchError(error)).toBe(prefix + DEFAULT_ERROR_META.TAB_NOT_FOUND.hint);
    const hint = "Specify tabId in strict mode.";
    expect(formatDispatchError({ ...error, hint })).toBe(prefix + hint);
  });

  it("远端带 hint 时优先用它", () => {
    const s = formatDispatchError({ code: "NO_EFFECT", message: "nothing happened", hint: "远端给的" });
    expect(s).toBe("Error [NO_EFFECT]: nothing happened\nHint: 远端给的");
  });

  it("ELEMENT_NOT_FOUND 无远端 hint 时回落 DEFAULT_ERROR_META", () => {
    const s = formatDispatchError({ code: "ELEMENT_NOT_FOUND", message: "Element not found: div > table" });
    expect(s).toContain("Error [ELEMENT_NOT_FOUND]: Element not found: div > table");
    // 这是真站 dogfood 里被序列丢掉的那句，调用方靠它才知道下一步该做什么
    expect(s).toContain("call vortex_observe");
  });

  it("STALE_SNAPSHOT 无远端 hint 时用中文兜底", () => {
    const s = formatDispatchError({ code: "STALE_SNAPSHOT", message: "expired" });
    expect(s).toContain("请重新调用 vortex_observe");
  });

  it("TIMEOUT 且 lastReason=NOT_ATTACHED 时追加第二条 hint（surface code 掩盖了根因）", () => {
    const s = formatDispatchError({
      code: "TIMEOUT",
      message: "timed out",
      context: { extras: { lastReason: "NOT_ATTACHED" } },
    });
    expect(s).toContain("Hint (lastReason=NOT_ATTACHED):");
  });

  it("远端安全 hint 不被 lastReason 的重试兜底冲淡", () => {
    const hint = "Execution state is uncertain. Call vortex_observe to check the page state; do not retry directly.";
    expect(formatDispatchError({
      code: "TIMEOUT", message: "timed out", hint,
      context: { extras: { lastReason: "NOT_ATTACHED" } },
    })).toBe(`Error [TIMEOUT]: timed out\nHint: ${hint}`);
  });

  it("只把 message 中的候选交给调用方，extras-only 候选不可见", () => {
    const visible = formatDispatchError({
      code: "SELECTOR_AMBIGUOUS",
      message: "matched 2 elements: #1 id=first",
      context: { extras: { candidates: ["extras-only-secret"] } },
    });
    expect(visible).toContain("id=first");
    expect(visible).not.toContain("extras-only-secret");
  });

  it("既无远端 hint 也无 meta 时只出正文，不编造", () => {
    const s = formatDispatchError({ code: "NOT_A_REAL_CODE", message: "boom" });
    expect(s).toBe("Error [NOT_A_REAL_CODE]: boom");
  });
});
