import { describe, expect, it } from "vitest";
import { isCodeBridgeAllowed } from "../src/code-bridge-policy.js";

describe("callback batch bridge policy", () => {
  it.each(["observe.snapshot", "query.queryPage", "page.info", "page.navigate", "dom.click", "dom.fill", "content.getText", "domainPolicy.get"])("allows %s", (action) => {
    expect(isCodeBridgeAllowed(action)).toBe(true);
  });
  it.each(["code.start", "code.next", "code.cancel", "dom.batch", "domainPolicy.set", "events.drain", "network.subscribe", "js.evaluate", "not.a.method"])("rejects %s", (action) => {
    expect(isCodeBridgeAllowed(action)).toBe(false);
  });
});
