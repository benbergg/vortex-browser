import { beforeEach, describe, expect, it, vi } from "vitest";

const { sendRequestMock } = vi.hoisted(() => ({ sendRequestMock: vi.fn() }));

vi.mock("../src/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/client.js")>();
  return {
    ...actual,
    sendRequest: (...args: unknown[]) => sendRequestMock(...args),
  };
});

import { createProgram } from "../src/index.js";

let stdout: string[];

beforeEach(() => {
  stdout = [];
  sendRequestMock.mockReset();
  sendRequestMock.mockResolvedValue({
    action: "domainPolicy.get",
    id: "cli-1",
    result: { policyId: null, allowedDomains: [], blockedDomains: [] },
  });
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    stdout.push(args.map((value) => String(value)).join(" "));
  });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  await program.parseAsync(["node", "vortex", ...args]);
}

describe("vortex policy command", () => {
  it("policy get sends domainPolicy.get", async () => {
    await run(["policy", "get"]);
    expect(sendRequestMock).toHaveBeenCalledWith(
      "domainPolicy.get",
      {},
      expect.objectContaining({ port: 6800 }),
    );
    expect(stdout.join("\n")).toContain("policyId");
  });

  it("policy clear sends explicit null policy", async () => {
    await run(["policy", "clear"]);
    expect(sendRequestMock).toHaveBeenCalledWith(
      "domainPolicy.set",
      { policy: null },
      expect.anything(),
    );
  });

  it("policy set parses comma-separated allowed/blocked lists", async () => {
    await run([
      "policy",
      "set",
      "--allowed",
      "allowed.test, *.wild.test",
      "--blocked",
      "deny.test",
    ]);
    expect(sendRequestMock).toHaveBeenCalledWith(
      "domainPolicy.set",
      {
        policy: {
          allowedDomains: ["allowed.test", "*.wild.test"],
          blockedDomains: ["deny.test"],
        },
      },
      expect.anything(),
    );
  });

  it("preserves empty domain items for shared validation instead of silently clearing", async () => {
    await run(["policy", "set", "--allowed", ""]);
    expect(sendRequestMock).toHaveBeenCalledWith("domainPolicy.set", { policy: { allowedDomains: [""] } }, expect.anything());
  });

  it("policy set rejects invocation without any list flag", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit");
    }) as never);
    await expect(run(["policy", "set"])).rejects.toThrow("process.exit");
    expect(sendRequestMock).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
    exit.mockRestore();
  });
});
