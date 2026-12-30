/**
 * Author: qingwa
 * Description: Verifies CLI session-name resolution and Commander defaults.
 */
import { describe, expect, it, vi } from "vitest";
import { sendRequest } from "../src/client.js";
import { createProgram, resolveSessionName } from "../src/index.js";

vi.mock("../src/client.js", async (original) => ({
  ...await original<typeof import("../src/client.js")>(),
  sendRequest: vi.fn().mockResolvedValue({ result: {} }),
}));

describe("numeric options", () => {
  it.each([
    ["page wait --timeout 2500", "page.wait", { timeout: 2500 }],
    ["page waitForNetworkIdle --timeout 3500 --idle-time 800", "page.waitForNetworkIdle", { timeout: 3500, idleTime: 800 }],
    ["dom waitForMutation body --timeout 4500", "dom.waitForMutation", { timeout: 4500 }],
    ["capture gifStart --fps 10", "capture.gifStart", { fps: 10 }],
    ["file getDownloads --limit 15", "file.getDownloads", { limit: 15 }],
  ] as const)("passes decimal values for %s", async (args, action, params) => {
    await createProgram().parseAsync(["--quiet", "--port", "6801", ...args.split(" ")], { from: "user" });
    expect(sendRequest).toHaveBeenLastCalledWith(action, expect.objectContaining(params), expect.objectContaining({ port: 6801 }));
  });

  it("keeps default port and timeout", async () => {
    await createProgram().parseAsync(["--quiet", "page", "wait"], { from: "user" });
    expect(sendRequest).toHaveBeenLastCalledWith("page.wait", expect.objectContaining({ timeout: 10000 }), expect.objectContaining({ port: 6800 }));
  });
});

describe("resolveSessionName", () => {
  it.each([
    ["explicit option", "explicit", { VORTEX_SESSION_NAME: "env", USER: "user" }, "explicit"],
    ["environment option", undefined, { VORTEX_SESSION_NAME: "env", USER: "user" }, "env"],
    ["user default", undefined, { USER: "user" }, "cli-user"],
    ["missing user fallback", undefined, {}, "cli-default"],
  ] as const)("uses the %s precedence level", (_name, explicit, env, expected) => {
    expect(resolveSessionName(explicit, env)).toBe(expected);
  });

  it("uses the resolved session as the Commander default", () => {
    const program = createProgram();

    expect(program.opts().session).toBe(resolveSessionName(undefined, process.env));
  });
});
