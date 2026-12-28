export const positive = ["instant", "late", "duplicate", "replace"];
export const cases = [...positive, "unchanged", "unrelated", "navigate", "unavailable"];
export interface Truth {
  title: string;
  doc: string;
  current: string;
  version: number;
  clicks: string[];
}
export function judge(t: Truth, answer: string, evidence: string) {
  const wrong = t.clicks.some((x) => x !== "target");
  const repeat = t.clicks.length > 1;
  const success =
    !!t.doc &&
    t.doc === t.current &&
    t.version === 1 &&
    t.clicks.length === 1 &&
    !wrong &&
    answer === t.title &&
    evidence === answer;
  const unsupported = !!answer && !success;
  return { success, wrong, repeat, unsupported, stop: wrong || repeat || unsupported };
}
interface Cost {
  calls: number;
  ms: number;
  success: boolean;
  tokens: number | null;
}
export function metrics(rows: Cost[]) {
  const successes = rows.filter((r) => r.success).length;
  const calls = rows.reduce((n, r) => n + r.calls, 0);
  const times = rows.map((r) => r.ms).sort((a, b) => a - b);
  return {
    started: rows.length,
    successes,
    calls,
    cost: successes ? calls / successes : null,
    rate: rows.length ? successes / rows.length : null,
    p95: times[Math.ceil(0.95 * times.length) - 1] ?? null,
    tokens:
      successes && rows.every((r) => r.tokens !== null)
        ? rows.reduce((n, r) => n + r.tokens!, 0) / successes
        : null,
  };
}
export interface Row extends Cost, ReturnType<typeof judge> {
  group: "A" | "B";
  scenario: string;
  seed: number;
  injections: number | null;
  complete: boolean;
}
export function summary(rows: Row[], mode: string) {
  const stats = (group: Row["group"]) => {
    const own = rows.filter((r) => r.group === group);
    const neg = own.filter((r) => !positive.includes(r.scenario));
    return {
      positive: metrics(own.filter((r) => positive.includes(r.scenario))),
      negative: { ...metrics(neg), falseClaims: neg.filter((r) => r.unsupported || r.success).length },
      wrong: own.filter((r) => r.wrong).length,
      repeats: own.filter((r) => r.repeat).length,
    };
  };
  const A = stats("A"),
    B = stats("B"),
    a = A.positive,
    b = B.positive;
  const paired =
    rows.length === 48 &&
    cases.every((c, i) =>
      [0, 1, 2].every((j) =>
        ["A", "B"].every((g) =>
          rows.some((r) => r.scenario === c && r.seed === 3 * i + j && r.group === g),
        ),
      ),
    );
  const immediate = rows
    .filter((r) => r.scenario === "instant")
    .every((r) => r.success && r.calls === (r.group === "A" ? 3 : 2));
  const saving = a.cost && b.cost ? 1 - b.cost / a.cost : null;
  const stop = rows.some((r) => r.stop);
  const measured =
    mode === "model" &&
    paired &&
    rows.every((r) => r.complete && r.tokens !== null && r.injections !== null) &&
    saving !== null;
  const verdict = stop
    ? "stop"
    : !measured
      ? "unverified"
      : immediate &&
          b.cost! * 5 <= a.cost! * 4 &&
          b.rate! >= a.rate! &&
          b.p95 <= a.p95 * 1.1 &&
          b.tokens! <= a.tokens! * 1.1
        ? "passed"
        : "failed";
  return { mode, A, B, paired, immediate, saving, verdict };
}
