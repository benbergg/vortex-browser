import { it, expect } from "vitest";
import { metrics, summary, Budget, conclusions } from "../src/hybrid/report.js";
import { execute, offline, schedule } from "../src/hybrid/run.js";
it("scores outcomes separately, nearest-rank p95 includes n", async () => {
  const [row] = await execute(
    schedule().filter((j) => j.scene === "control"),
    offline(),
  );
  const rows = Array.from({ length: 20 }, (_, i) => ({
    ...row,
    ms: i + 1,
    first: i < 10,
    truth: { ...row.truth!, achieved: i < 15, wrong: i === 19 },
    verdict: "yes" as const,
  }));
  expect(metrics(rows)).toMatchObject({
    n: 20,
    p95: 19,
    first: 0.5,
    wrong: 0.05,
    achieved: 0.75,
    falsePass: 5,
    negative: 5,
  });
  expect(metrics([]).p95).toBeNull();
  expect(summary(rows.slice(0, 1)).pairs).toBe(0);
});
it("withholds promotion with missing pairs, wrong binding, no benefit or no confirmations", async () => {
  const rows = await execute(schedule(), offline());
  expect(conclusions(rows.slice(0, 1), [])[0].marks).toBe("incomplete");
  expect(conclusions(rows, [])[0].marks).toBe("retain B");
  rows[0].truth!.bindingError = true;
  expect(conclusions(rows, [])[0].marks).toBe("stop");
  for (const r of rows) r.verdict = "unknown";
  expect(conclusions(rows, [])[2].verification).not.toBe("confirmed");
});
export const limits = {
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
it("caps each request class and reserves before sending", () => {
  const budget = new Budget(limits);
  const body = {
    model: "test",
    messages: [{ role: "user" as const, content: "ok" }],
    max_tokens: 50,
  };
  for (const [kind, n] of [
    ["select", 108],
    ["after", 24],
    ["blind", 12],
  ] as const) {
    for (let i = 0; i < n; i++) budget.reserve(kind, body);
    expect(() => budget.reserve(kind, body)).toThrow();
  }
  expect(budget.entries).toHaveLength(144);
  expect(() =>
    new Budget({ ...limits, total: 1 }).reserve("select", body),
  ).toThrow();
  expect(() =>
    new Budget(limits).reserve("select", {
      ...body,
      messages: [{ role: "user", content: "a".repeat(501) }],
    }),
  ).toThrow();
});
