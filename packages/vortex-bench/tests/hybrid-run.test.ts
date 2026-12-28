import { it, expect, vi } from "vitest";
import { schedule, execute, offline } from "../src/hybrid/run.js";
import { summary } from "../src/hybrid/report.js";
it("rotates matched triples; retains no-action truth", async () => {
  const jobs = schedule();
  expect(jobs).toHaveLength(108);
  for (const round of [1, 2])
    expect(
      jobs
        .filter((j) => j.scene === "canvas" && j.round === round)
        .map((j) => j.group)
        .join(""),
    ).toBe(
      round === 1
        ? "ABCBCACABABCBCACAB"
        : "CB AACB BAC CBA ACB BAC".replaceAll(" ", ""),
    );
  const results = await execute(jobs, offline());
  expect(results).toEqual(await execute(jobs, offline()));
  expect(summary(results).pairs).toBe(36);
  for (const group of ["A", "B", "C"]) {
    const rows = results.filter(
      (r) => r.group === group && r.scene === "canvas" && !r.sent,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.truth?.achieved).toBe(false);
      expect(row.after).toBe(0);
      expect(row.first).toBe(false);
    }
  }
  expect(results.some((r) => r.choice === null)).toBe(true);
});
it("stops on unknown execution even when the action finishes later", async () => {
  const io = offline();
  const reset = vi.spyOn(io, "reset");
  const late = vi.fn();
  io.act = vi.fn(async () => {
    setTimeout(late, 10);
    throw Error("timeout");
  });
  const rows = await execute(
    schedule().filter((j) => j.scene === "control"),
    io,
  );
  await new Promise((r) => setTimeout(r, 20));
  expect(late).toHaveBeenCalledOnce();
  expect(io.act).toHaveBeenCalledOnce();
  expect(reset).toHaveBeenCalledOnce();
  expect(rows[0].stop).toBe(true);
  expect(rows[0].verdict).toBe("unknown");
});
