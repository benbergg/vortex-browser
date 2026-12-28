import { expect, it, vi } from "vitest";
import { callJudge, experimentRequest } from "../src/runner/judge-llm.js";
import { extractImage } from "../src/runner/judge.js";
import { candidates, choose, shot } from "../src/hybrid/trial.js";
import { Budget } from "../src/hybrid/report.js";
import { liveModel } from "../src/hybrid/live.js";
import { readFile } from "node:fs/promises";
const { create, init } = vi.hoisted(() => ({
  create: vi.fn(
    async (
      _body: unknown,
    ): Promise<{
      choices: { message: { content: string } }[];
      usage?: { total_tokens: number };
    }> => ({
      choices: [{ message: { content: "ok" } }],
      usage: { total_tokens: 8 },
    }),
  ),
  init: vi.fn(),
}));
vi.mock("openai", () => ({
  default: class {
    constructor(o: unknown) {
      init(o);
    }
    chat = { completions: { create } };
  },
}));
it("isolates SDK defaults and sends exactly the inspected body", async () => {
  const opts = { apiKey: "fake", model: "test", prompt: "go" };
  const image = await extractImage({
    content: [{ type: "image", mimeType: "image/png", data: "AA==" }],
  });
  expect(await callJudge({ ...opts, image })).toBe("ok");
  expect(init.mock.calls[0][0].maxRetries).toBeUndefined();
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      max_tokens: 1024,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,AA==" },
            },
            { type: "text", text: "go" },
          ],
        },
      ],
    }),
  );
  const check = vi.fn();
  const r = await experimentRequest({ ...opts, maxTokens: 16, check });
  expect(r.usage?.total_tokens).toBe(8);
  expect(init.mock.calls[1][0].maxRetries).toBe(0);
  expect(check.mock.calls[0][0]).toBe(create.mock.calls[1][0]);
  expect(check.mock.calls[0][0].messages[0].content).toBe("go");
  await expect(
    experimentRequest({
      ...opts,
      image,
      maxTokens: 16,
      check() {
        throw Error("budget");
      },
    }),
  ).rejects.toThrow("budget");
  expect(create).toHaveBeenCalledTimes(2);
  const file = "package.json";
  expect(
    (
      await extractImage({
        content: [
          { type: "text", text: JSON.stringify({ savedTo: file }) },
          { type: "text", text: "[vortex-events]" },
        ],
      })
    ).base64,
  ).toBe((await readFile(file)).toString("base64"));
});
it("rejects unpriced and oversized final requests before SDK; keeps reservation without usage", async () => {
  const limits = {
    model: "test",
    input: 1000,
    output: 50,
    unit: 1000,
    inPrice: 1,
    outPrice: 2,
    total: 2000,
    textBytes: 500,
    width: 100,
    height: 100,
    basis: "test envelope",
  };
  expect(() => new Budget({ ...limits, basis: "" })).toThrow();
  const b = new Budget(limits);
  const model = liveModel(b, "fake");
  const before = create.mock.calls.length;
  await expect(model.ask("select", "a".repeat(501))).rejects.toThrow();
  const png = Buffer.alloc(24);
  png.write("89504e470d0a1a0a0000000d49484452", "hex");
  png.writeUInt32BE(101, 16);
  png.writeUInt32BE(50, 20);
  await expect(
    model.ask("after", "ok", {
      base64: png.toString("base64"),
      mimeType: "image/png",
    }),
  ).rejects.toThrow();
  await expect(
    experimentRequest({
      apiKey: "fake",
      model: "test",
      maxTokens: 51,
      prompt: "ok",
      check: (body) => b.reserve("select", body),
    }),
  ).rejects.toThrow();
  expect(create.mock.calls.length).toBe(before);
  create.mockResolvedValueOnce({
    choices: [{ message: { content: "yes" } }],
    usage: undefined,
  });
  await model.ask("select", "ok");
  expect(b.entries[0].reserve).toBeGreaterThan(0);
  expect(b.entries[0].estimate).toBeUndefined();
});
it("retains original numbers and excludes metadata", () => {
  const c = candidates(
    'SnapshotId: secret\nURL: http://host\n- button "open" [ref=@hash:e7] bbox=[1,2,3,4]\n- button [ref=@hash:e2]\n- textbox [ref=@hash:f1e5]',
  );
  expect(c.refs.get(7)).toBe("@hash:e7");
  expect([...c.refs.keys()]).toEqual([7, 2]);
  expect(JSON.stringify(c.rows)).not.toMatch(/secret|host|hash/);
  expect(shot("A", "s")).toBeNull();
  expect(shot("B", "s")).toEqual({ format: "png" });
  expect(shot("C", "s")).toMatchObject({ marks: true, snapshotId: "s" });
  const pick = (s: string) => choose(s, "control", c.refs);
  expect(pick('{"index":7}')).toEqual({ index: 7 });
  expect(pick('{"abstain":true}')).toEqual({ abstain: true });
  for (const raw of [
    "{}",
    '{"index":1}',
    '{"index":"7"}',
    '{"index":7,"x":0}',
    "[]",
    "no",
  ])
    expect(pick(raw)).toBeNull();
  expect(choose('{"x":10,"y":0}', "canvas", c.refs, [10, 10])).toBeNull();
  expect(choose('{"x":0,"y":0}', "canvas", c.refs)).toBeNull();
});
