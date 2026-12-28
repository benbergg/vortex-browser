import {
  choose,
  type Choice,
  type Group,
  type Scene,
  type Size,
  type candidates,
} from "./trial.js";
import type { JudgeImage } from "../runner/judge-llm.js";
export interface Job {
  scene: Scene;
  group: Group;
  seed: number;
  round: number;
  fault?: string;
}
export interface View {
  snapshot: ReturnType<typeof candidates>;
  binding: string;
  viewport: Size;
  image?: JudgeImage;
  size?: Size;
}
export type Verdict = "yes" | "no" | "unknown";
export interface Truth {
  host?: boolean;
  range?: Size;
  model?: string[];
  format?: boolean;
  receiver: string | null;
  achieved: boolean;
  wrong: boolean;
  target: string;
  selected: string | null;
  version: string;
  point?: Size;
  center?: Size;
  late?: boolean;
  bindingError?: boolean;
}
export interface Row extends Job {
  choice?: Choice;
  first: boolean;
  sent: boolean;
  truth?: Truth;
  verdict: Verdict;
  error?: string;
  missing?: string;
  stop?: boolean;
  before: number;
  after: number;
  mcp: number;
  model: number;
  ms: number;
  resetMs: number;
  scoreMs: number;
  phases?: Record<string, number>;
  sentBytes?: number;
  recheckBytes?: number;
  environment?: string;
  intended?: string | null;
}
export interface IO {
  now(): number;
  counts(): { mcp: number; model: number };
  reset(j: Job): Promise<void>;
  observe(): Promise<View>;
  select(view: View): Promise<string>;
  bound(view: View): Promise<boolean>;
  act(
    action: { ref: string } | { x: number; y: number },
  ): Promise<string | undefined>;
  freeze(sent: boolean): Promise<string>;
  judge(version: string, row: Row): Promise<Verdict>;
  score(view: View, action: Row["intended"], version: string): Promise<Truth>;
}
export function css(p: { x: number; y: number }, [w, h]: Size, [iw, ih]: Size) {
  return { x: (p.x * w) / iw, y: (p.y * h) / ih };
}
export function png(image: JudgeImage): Size {
  const b = Buffer.from(image.base64, "base64");
  if (
    image.mimeType !== "image/png" ||
    b.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
    b.toString("ascii", 12, 16) !== "IHDR" ||
    !b.readUInt32BE(16) ||
    !b.readUInt32BE(20)
  )
    throw Error("invalid PNG");
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}
export function intended(view: View, choice: Choice): string | null {
  if (!choice || "abstain" in choice) return null;
  if ("index" in choice) return view.snapshot.refs.get(choice.index)!;
  const { x, y } = css(choice, view.viewport, view.size!);
  return JSON.stringify([x, y]);
}
export async function trial(job: Job, io: IO): Promise<Row> {
  const r: Row = {
    ...job,
    first: false,
    sent: false,
    verdict: "unknown",
    before: 0,
    after: 0,
    mcp: 0,
    model: 0,
    ms: 0,
    resetMs: 0,
    scoreMs: 0,
  };
  const counts = io.counts(),
    reset = io.now();
  let start = reset,
    locked: number | undefined,
    phase = "reset";
  try {
    await io.reset(job);
    start = io.now();
    r.resetMs = start - reset;
    phase = "observe";
    const v = await io.observe();
    r.environment = v.binding;
    if (v.image) r.before = Buffer.byteLength(v.image.base64, "base64");
    phase = "select";
    const choice = choose(
      await io.select(v),
      job.scene,
      v.snapshot.refs,
      v.size,
    );
    r.choice = choice;
    phase = "binding";
    if (!(await io.bound(v))) {
      r.missing = "binding";
      return r;
    }
    r.intended = intended(v, choice);
    if (choice && !("abstain" in choice)) {
      phase = "action";
      r.sent = true;
      r.error = await io.act(
        "index" in choice
          ? { ref: v.snapshot.refs.get(choice.index)! }
          : css(choice, v.viewport, v.size!),
      );
    } else locked = io.now();
    phase = "freeze";
    const version = await io.freeze(r.sent);
    if (r.sent && !r.error) {
      phase = "judge";
      try {
        r.verdict = await io.judge(version, r);
      } catch (e) {
        if (e instanceof SessionAbort) throw e;
        // The action has settled. Preserve its side effects even if the post-image request failed.
        r.error =
          e instanceof HybridError ? e.message : "post evidence unavailable";
        r.stop = true;
      }
    }
    locked ??= io.now();
    phase = "truth";
    const truth = await io.score(v, r.intended, version);
    if (!version || truth.version !== version) {
      r.verdict = "unknown";
      r.missing = "version";
      return r;
    }
    r.truth = truth;
    r.first = r.sent && truth.selected === truth.target;
  } catch (e) {
    r.missing = phase;
    r.error =
      e instanceof Error && e.name === "HybridError" ? e.message : phase;
    r.verdict = "unknown";
    r.stop = true;
  } finally {
    const end = io.now();
    r.ms = (locked ?? end) - start;
    r.scoreMs = locked === undefined ? 0 : end - locked;
    const now = io.counts();
    r.mcp = now.mcp - counts.mcp;
    r.model = now.model - counts.model;
  }
  return r;
}
export class HybridError extends Error {
  override name = "HybridError";
}
export class SessionAbort extends HybridError {}
