import { parseObserveSnapshot } from "../runner/observe-parser.js";

export type Group = "A" | "B" | "C";
export type Scene = "canvas" | "control" | "editor";
export type Size = [number, number];
export type Choice =
  | { index: number }
  | { x: number; y: number }
  | { abstain: true }
  | null;

export function candidates(text: string) {
  const parsed = parseObserveSnapshot(text);
  const refs = new Map<number, string>();
  const rows = parsed.rows.flatMap(({ ref, role, name, bbox }) => {
    const match = /^@\w+:e(\d+)$/.exec(ref);
    if (!match) return [];
    const index = Number(match[1]);
    if (refs.has(index)) throw Error("duplicate index");
    refs.set(index, ref);
    return [{ index, role, name, bbox }];
  });
  return { refs, rows, header: parsed.header };
}

export function shot(group: Group, snapshotId: string) {
  return group === "A"
    ? null
    : { format: "png", ...(group === "C" && { marks: true, snapshotId }) };
}

export function choose(
  raw: string,
  scene: Scene,
  refs: Map<number, string>,
  image?: Size,
): Choice {
  let v;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const count = Object.keys(v).length;
  if (count === 1 && v.abstain === true) return { abstain: true };
  if (scene !== "canvas")
    return count === 1 && refs.has(v.index) ? { index: v.index } : null;
  const { x, y } = v;
  return image &&
    count === 2 &&
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    x >= 0 &&
    y >= 0 &&
    x < image[0] &&
    y < image[1]
    ? { x, y }
    : null;
}
