import type { RequestBody } from "../runner/judge-llm.js";
import { HybridError, png, type Row } from "./engine.js";
export interface Limits {
  model: string;
  basis: string;
  input: number;
  output: number;
  unit: number;
  inPrice: number;
  outPrice: number;
  total: number;
  textBytes: number;
  width: number;
  height: number;
}
const caps = { select: 108, after: 24, blind: 12 };
export type Stage = keyof typeof caps;
export interface Entry {
  stage: Stage;
  reserve: number;
  usage?: { prompt_tokens: number; completion_tokens: number };
  estimate?: number;
}
// Prices and total are integer currency subunits. The approved input ceiling must
// cover the entire permitted envelope incl. provider wrapping and vision charges.
export class Budget {
  entries: Entry[] = [];
  constructor(readonly limits: Limits) {
    const l = limits;
    if (
      !l.basis?.trim() ||
      !l.model?.trim() ||
      ![
        l.input,
        l.output,
        l.unit,
        l.inPrice,
        l.outPrice,
        l.total,
        l.textBytes,
        l.width,
        l.height,
      ].every((x) => Number.isSafeInteger(x) && x > 0)
    )
      throw new HybridError("unproven limits");
  }
  reserve(stage: Stage, b: RequestBody) {
    const l = this.limits;
    if (
      b.model !== l.model ||
      !b.max_tokens ||
      b.max_tokens > l.output ||
      b.messages.length !== 1 ||
      b.messages[0].role !== "user"
    )
      throw new HybridError("request outside limits");
    const content = b.messages[0].content;
    if (Array.isArray(content)) {
      const img = content[0];
      if (
        content.length !== 2 ||
        img?.type !== "image_url" ||
        content[1].type !== "text" ||
        !img.image_url.url.startsWith("data:image/png;base64,")
      )
        throw new HybridError("image envelope");
      const [w, h] = png({
        mimeType: "image/png",
        base64: img.image_url.url.slice(22),
      });
      if (w > l.width || h > l.height) throw new HybridError("image too large");
    }
    const text = JSON.stringify(b, (k, v) => (k === "url" ? "" : v));
    if (Buffer.byteLength(text) > l.textBytes)
      throw new HybridError("text too large");
    return this.occupy(stage);
  }
  restore(entries: Entry[]) {
    for (const entry of entries) this.occupy(entry.stage, entry);
  }
  private occupy(stage: Stage, previous?: Entry) {
    const l = this.limits;
    const unit = BigInt(l.unit);
    const cost = (tokens: number, price: number) => (BigInt(tokens) * BigInt(price) + unit - 1n) / unit;
    const reserve = Number(cost(l.input, l.inPrice) + cost(l.output, l.outPrice));
    if (!Object.hasOwn(caps, stage) || (previous && previous.reserve !== reserve) ||
        this.entries.filter(e => e.stage === stage).length >= caps[stage] ||
        reserve > Math.floor(l.total / (this.entries.length + 1)))
      throw new HybridError('budget');
    const entry = previous ?? {stage, reserve};
    this.entries.push(entry);
    return entry;
  }
}
export function phaseStats(values: number[]) {
  const n = values.length;
  return { n, p95: values.slice().sort((a,b) => a-b)[Math.ceil(n * .95)-1] ?? null };
}
export function metrics(rows: Row[]) {
  const valid = rows.filter((r) => r.truth && !r.missing),
    n = valid.length;
  const count = (f: (r: Row) => boolean) => valid.filter(f).length;
  const rate = (x: number, d = n) => (d ? x / d : null);
  const times = valid.map((r) => r.ms).sort((a, b) => a - b);
  const wrong = count((r) => r.truth!.wrong),
    sent = count((r) => r.sent);
  const sum = (
    k: "mcp" | "model" | "before" | "after" | "resetMs" | "scoreMs",
  ) => rows.reduce((a, r) => a + r[k], 0);
  return {
    n,
    ...(rows.some(r => r.phases) ? {
      phases: Object.fromEntries(["collect", "select", "rebuild", "action", "judge", "score"].map(k =>
        [k, phaseStats(rows.flatMap(r => r.phases?.[k] ?? []))])),
      recheckBytes: rows.reduce((sum,r) => sum + (r.recheckBytes ?? 0),0),
      sentBytes: rows.reduce((sum,r) => sum + (r.sentBytes ?? 0),0),
    } : { p95: times[Math.ceil(n * 0.95) - 1] ?? null }),
    falsePassRate: rate(count(r => !r.truth!.achieved && r.verdict === 'yes'), count(r => !r.truth!.achieved)),
    first: rate(count((r) => r.first)),
    wrong: rate(wrong),
    sent,
    wrongAmongSent: rate(wrong, sent),
    achieved: rate(count((r) => r.truth!.achieved)),
    refusal: rate(count((r) => !!r.choice && "abstain" in r.choice)),
    invalid: count((r) => r.choice === null),
    unknown: count((r) => r.verdict === "unknown"),
    negative: count((r) => !r.truth!.achieved),
    falsePass: count((r) => !r.truth!.achieved && r.verdict === "yes"),
    falseFail: count((r) => r.truth!.achieved && r.verdict === "no"),
    confirmed: count((r) => r.truth!.achieved && r.verdict === "yes"),
    mcp: sum("mcp"),
    model: sum("model"),
    before: sum("before"),
    after: sum("after"),
    resetMs: sum("resetMs"),
    scoreMs: sum("scoreMs"),
  };
}
export interface Blind {
  seed: number;
  correct: boolean;
  verdict: Row["verdict"];
  bytes: number;
}
export function conclusions(rows: Row[], blind: Blind[]) {
  return summary(rows).scenes.map(({ scene, rounds }) => {
    const main = rows.filter((r) => !r.fault && r.scene === scene);
    const unsafe = main.some(
      (r) =>
        r.truth?.bindingError ||
        (r.truth && !r.truth.achieved && r.verdict === "yes"),
    );
    const complete = rounds.every((r) => r.pairs === 6);
    const gain = rounds.every(
      ({ B, C }) => C.first! > B.first! && C.wrong! <= B.wrong!,
    );
    const marks = unsafe
      ? "stop"
      : !complete
        ? "incomplete"
        : !gain
          ? "retain B"
          : "pending manual mark and calibration review";
    const canvas = scene === "canvas";
    const falsePass =
      canvas && blind.some((x) => !x.correct && x.verdict === "yes");
    const positive = main.some((r) => r.truth?.achieved && r.verdict === "yes");
    const verified =
      !canvas ||
      (blind.length === 12 &&
        blind.filter((x) => x.correct).length === 6 &&
        blind.some((x) => x.correct && x.verdict === "yes"));
    return {
      scene,
      marks,
      verification:
        unsafe || falsePass
          ? "stop"
          : complete && positive && verified
            ? "pending browser counterexample review"
            : "incomplete",
    };
  });
}
export function summary(rows: Row[]) {
  const main = rows.filter((r) => !r.fault);
  let pairs = 0;
  const scenes = ["control", "canvas", "editor"].map((scene) => {
    const all = main.filter((r) => r.scene === scene);
    const groups = ["A", "B", "C"].map((group) => {
      const subset = all.filter((r) => r.group === group);
      return {
        group,
        planned: 12,
        notRun: 12 - subset.length,
        missing: subset.flatMap((r) => (r.missing ? [r.missing] : [])),
        ...metrics(subset),
      };
    });
    const rounds = [1, 2].map((round) => {
      const complete = Array.from({ length: 6 }, (_, seed) =>
        all.filter(
          (r) => r.seed === seed && r.round === round && r.truth && !r.missing,
        ),
      ).filter(
        (rs) => rs.length === 3 && new Set(rs.map((r) => r.group)).size === 3,
      );
      pairs += complete.length;
      const group = (g: string) =>
        metrics(complete.flat().filter((r) => r.group === g));
      return {
        round,
        pairs: complete.length,
        A: group("A"),
        B: group("B"),
        C: group("C"),
      };
    });
    return { scene, groups, rounds };
  });
  return { planned: 108, pairs, scenes };
}
