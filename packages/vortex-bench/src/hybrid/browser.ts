import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createMcpConnection,
  closeMcpConnection,
} from "../runner/mcp-client.js";
import { extractImage } from "../runner/judge.js";
import type { JudgeImage } from "../runner/judge-llm.js";
import { candidates, shot, type Size } from "./trial.js";
import {
  HybridError,
  SessionAbort,
  png,
  type IO,
  type Job,
  type Truth,
  type Verdict,
  type View,
} from "./engine.js";
const url = "http://127.0.0.1:5173/hybrid-locator.html";
export function isolated(
  list: { browserId: string; nmConnected: boolean }[],
  id: string,
) {
  const connected = list.filter((b) => b.nmConnected);
  return !!id && connected.length === 1 && connected[0].browserId === id;
}
export function guard(before: string, after: string) {
  return before === after;
}
export function calibration(center: Size, point: Size, correct: boolean) {
  return (
    correct && Math.max(...point.map((v, i) => Math.abs(v - center[i]))) <= 1
  );
}
export function experiments() {
  const jobs: Job[] = [];
  for (const [scene, faults] of Object.entries({
    control: ["marks", "cover", "hover", "stale", "tab"],
    editor: ["append", "wrong", "reject", "format", "position", "replace"],
    canvas: [
      "calibrate",
      "shift",
      "resize",
      "scroll",
      "flash",
      "early",
      "late",
    ],
  })) {
    for (const fault of faults)
      jobs.push({
        scene: scene as Job["scene"],
        seed: 0,
        round: 1,
        group: scene === "control" ? "C" : "B",
        fault,
      });
  }
  return jobs;
}
interface Binding {
  doc: string;
  url: string;
  tabVisible: boolean;
  changes: number;
  viewport: Size;
  scroll: Size;
  dpr: number;
  scale: number;
  rect: number[][];
  root: number[];
}
interface Setup {
  base: Binding;
  task: string;
}
export function decision(raw: string): Verdict {
  return raw.trim() === "yes" ? "yes" : raw.trim() === "no" ? "no" : "unknown";
}
function checkPage(b: Binding) {
  if (b.url !== url || !b.doc || !b.tabVisible || b.scale !== 1)
    throw new HybridError("page identity");
}
function failureCategory(text: string) {
  // Classify the primary message only, never the MCP hint or page-provided details.
  const message = text.split("\n", 1)[0];
  if (/execution context (?:was destroyed|invalidated)|cannot find context with specified id/i.test(message))
    return "context-lost";
  if (/frame (?:with id \d+ )?(?:was removed|was detached|has been removed)/i.test(message))
    return "frame-removed";
  if (/cannot access contents of url\b/i.test(message)) {
    const target = message.match(/cannot access contents of url\s+(["'])(.*?)\1/i)?.[2];
    if (!target) return "contents-unknown";
    if (target === url) return "contents-fixture";
    return target === "about:blank" ? "contents-blank" : "contents-other";
  }
  if (/cannot access a chrome:\/\/ URL/i.test(message)) return "restricted-scheme";
  if (/missing host permission/i.test(message)) return "host-permission";
  if (/cannot access .* before initialization/i.test(message)) return "script-initialization";
  if (/cannot access/i.test(message)) return "page-access";
  if (/\]: (?:Error: )?fixture\b/.test(message)) return "fixture-mismatch";
  if (/\b(?:Type|Syntax|Reference|Range)Error:/.test(message)) return "script-error";
  return "unknown";
}

type Browser = { browserId: string; nmConnected: boolean; label?: string };
export function currentChrome(list: Browser[], expected?: string) {
  const online = list.filter(b => b.nmConnected);
  if (online.length !== 1 || online[0].label !== "Google Chrome" ||
      !online[0].browserId?.trim() || (expected && online[0].browserId !== expected))
    throw new SessionAbort("expected one connected Google Chrome");
  return online[0].browserId;
}
function inlineImage(content: { type: string; text?: string; data?: string; mimeType?: string }[]): JudgeImage {
  const images = content.filter(block => block.type === "image");
  if (content.some(block => block.text?.includes("savedTo")) || images.length !== 1 ||
      !images[0].data || images[0].mimeType !== "image/png")
    throw new SessionAbort("expected inline PNG only");
  return { base64: images[0].data, mimeType: images[0].mimeType };
}
type ActivityEvidence = { stage: string; active: boolean; sameWindow: boolean; activations: number };
export class StartupAbort extends SessionAbort {
  constructor(message: string, readonly remainingTabs: number[], readonly activity: ActivityEvidence[],
    readonly mcp: number, readonly cleanupError?: string) {
    super(message);
  }
}
type PixelEvidence = {
  width: number; height: number; freshWidth: number; freshHeight: number;
  different: number | null;
  // Inclusive pixel coordinates [left, top, right, bottom].
  bounds: [number, number, number, number] | null;
};
function pixelEvidence(text: string): PixelEvidence {
  let value: PixelEvidence;
  try { value = JSON.parse(text); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new HybridError('invalid pixel result: non-JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HybridError(`invalid pixel result: ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`);
  const {width, height, freshWidth, freshHeight, different, bounds} = value;
  const sameSize = width === freshWidth && height === freshHeight;
  if (![width, height, freshWidth, freshHeight].every(n => Number.isSafeInteger(n) && n > 0) ||
      (sameSize ? different === null || !Number.isSafeInteger(different) || different < 0 || different > width * height : different !== null))
    throw new HybridError('invalid pixel result: dimensions or count');
  if (different) {
    if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isSafeInteger) ||
        bounds[0] < 0 || bounds[1] < 0 || bounds[2] < bounds[0] || bounds[3] < bounds[1] || bounds[2] >= width || bounds[3] >= height)
      throw new HybridError('invalid pixel result: bounds');
  } else if (bounds !== null) throw new HybridError('invalid pixel result: unexpected bounds');
  return {width, height, freshWidth, freshHeight, different, bounds};
}

type FrameEvidence = { target: 'fixture' | 'blank' | 'other' | 'missing'; error: boolean | null; completed: string[] };
export async function connect(dir: string, fixtureVersion?: string, current = false,
  frameTrace?: (stage: 'pre' | 'post', evidence: FrameEvidence) => void,
  diagnostic?: {sessionId: string; entries: unknown[]}) {
  const port = process.env.VORTEX_PORT ?? (current ? "6800" : undefined);
  let id = process.env.VORTEX_BROWSER;
  if (!port || !/^\d+$/.test(port) || (!current && !id))
    throw new HybridError("dedicated browser not configured");
  async function health() {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      redirect: "error",
    });
    if (!res.ok) throw new HybridError("hub unavailable");
    const data = await res.json() as { status: string; browsers: Browser[] };
    if (current) {
      if (data.status !== "ok") throw new SessionAbort("hub unavailable");
      return currentChrome(data.browsers, id);
    }
    if (!id || !isolated(data.browsers, id)) throw new HybridError("browser mismatch");
    return id;
  }
  id = await health();
  const conn = await createMcpConnection({
    command: process.execPath,
    args: [
      ...(current ? ["--permission", "--allow-fs-read=*"] : []),
      resolve(current ? "src/hybrid/switch-probe.mjs" : "../mcp/dist/src/server.js"),
      ...(frameTrace ? ['--frame-probe'] : []),
    ],
    env: {
      VORTEX_PORT: port,
      VORTEX_BROWSER: id,
      ...(current ? { VORTEX_SESSION_ID: diagnostic?.sessionId ?? `hybrid-${randomUUID()}` } : {}),
      VORTEX_RESPONSE_SIZE_LIMIT: "8388608",
    },
  });
  let mcp = 0,
    last = -Infinity,
    tabId: number | undefined,
    setup: Setup,
    job: Job,
    key: string,
    marker: { x: number; y: number } | undefined;
  const owned: number[] = [];
  let sequence = 0;
  const timeline: { at: number; stage: string; doc?: string; ms?: number; result?: string; pixels?: PixelEvidence; seq?: number }[] = [];
  function trace(stage: string, doc?: string) {
    if (current) timeline.push({ at: Date.now(), stage, doc });
  }
  async function call(name: string, args: Record<string, unknown> = {}, stage = name) {
    if (current) await health();
    if (name === "navigate") trace(args.url === url ? "navigate.fixture" : "navigate.blank");
    if (stage.startsWith("before.") || stage.startsWith("after.")) trace(stage);
    if (name === "tab_close") trace("close");
    mcp++;
    const seq = diagnostic && name === 'evaluate' ? ++sequence : undefined;
    const read = current && (seq || stage.startsWith('bound.'))
      ? { at: Date.now(), stage, ms: 0, result: 'transport-error', ...(seq ? {seq} : {}) } : undefined;
    if (read) timeline.push(read);
    const started = performance.now();
    let res;
    try {
      res = await conn.client.callTool({
        name: "vortex_" + name,
        arguments: {
          ...(tabId !== undefined && name !== "tab_create" ? { tabId } : {}),
          ...args,
        },
      });
    } finally {
      if (read) read.ms = performance.now() - started;
    }
    const text =
      (res.content as { type: string; text?: string }[]).find(
        (b) => b.type === "text",
      )?.text ?? "";
    if (res.isError) {
      trace("error");
      const code = text.match(/\[([A-Z_]+)\]/)?.[1];
      if (read) read.result = code === 'TIMEOUT' ? 'timeout' : failureCategory(text);
      if (current && code === "TIMEOUT")
        throw new SessionAbort(`TIMEOUT vortex_${name} ${stage} ${Math.round(performance.now() - started)}ms`);
      if (current && (code === "PERMISSION_DENIED" || code === "JS_EXECUTION_ERROR"))
        throw new SessionAbort(`${code} vortex_${name} ${stage} ${failureCategory(text)}`);
      throw new HybridError(code ?? `tool ${name}`);
    }
    if (read) read.result = 'ok';
    return { res, text };
  }
  async function create(active: boolean) {
    const data = JSON.parse(
      (await call("tab_create", { active, url: "about:blank" })).text,
    );
    const tab = data.tabId ?? data.id;
    if (!Number.isSafeInteger(tab) || tab <= 0)
      throw new HybridError("tab identity");
    owned.push(tab);
    return tab as number;
  }
  async function closeLast() {
    const {text} = await call("tab_close", { tabId: owned[owned.length - 1] });
    owned.pop();
    if (diagnostic) {
      try {
        const entries = JSON.parse(text)?.hybridTrace;
        if (Array.isArray(entries)) diagnostic.entries = entries;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        trace('invalid-close-evidence');
      }
    }
  }
  async function close() {
    try {
      while (owned.length) await closeLast();
    } finally {
      await closeMcpConnection(conn);
    }
  }
  type Activity = { active: boolean; windowId: number; activations: number };
  const activity: ActivityEvidence[] = [];
  let initial: Activity;
  try {
    tabId = await create(true);
    if (current) initial = await inspectTab(tabId, "initial", true, 1);
  } catch (e) {
    if (!current) {
      await close();
      throw e;
    }
    let cleanupError: string | undefined;
    try { await close(); } catch { cleanupError = "cleanup incomplete"; }
    throw new StartupAbort(e instanceof HybridError ? e.message : "startup failed", owned, activity, mcp, cleanupError);
  }
  function page<T>(method: string, ...args: unknown[]): Promise<T> {
    return evaluate<T>(method, method, args);
  }
  async function evaluate<T>(stage: string, method: string, args: unknown[]): Promise<T> {
    const code = `if(location.href!==${JSON.stringify(url)}||!window.hybrid)throw Error('fixture');return await window.hybrid.${method}(...${JSON.stringify(args)});`;
    return JSON.parse((await call("evaluate", { async: true, code }, stage)).text);
  }
  async function nav(destination: string) {
    const { text } = await call("navigate", { url: destination });
    const result = JSON.parse(text);
    if (result?.error || result?.success === false)
      throw new HybridError("navigation");
  }
  const binding = (b: Binding, tab = tabId) => JSON.stringify({ tab, ...b });
  function matchesBinding(state: Binding, after: boolean) {
    checkPage(state);
    const initial = setup.base;
    // Appending text and opening a panel may resize the target, not the document identity.
    return guard(binding(initial), binding(after
      ? { ...state, rect: initial.rect, root: initial.root } : state));
  }
  async function same(after = false, stage = "bind") {
    const state = await evaluate<Binding>(stage, "bind", []);
    if (current) {
      if (!state.tabVisible || state.url !== url || state.scale !== 1 || !state.doc)
        throw new SessionAbort("page identity");
      await checkActivity(stage);
    }
    const matches = matchesBinding(state, after);
    if (current && !matches) {
      // Report only known field names, never values from an unverified page.
      const fields: (keyof Binding)[] = ["doc", "changes", "viewport", "scroll", "dpr"];
      if (!after) fields.push("rect", "root");
      const changed = fields.filter(k => JSON.stringify(setup.base[k]) !== JSON.stringify(state[k]));
      throw new SessionAbort(`fixture binding changed: ${changed.join(",") || "serialization"}`);
    }
    return matches;
  }
  async function probeFrame(stage: 'pre' | 'post') {
    if (!frameTrace) return;
    if (!current || !tabId || !owned.includes(tabId)) throw new SessionAbort('unowned tab');
    await health();
    const uri = `hybrid://frame/${tabId}`;
    mcp++;
    const { contents: [item] } = await conn.client.readResource({ uri });
    if (item?.uri !== uri || !('text' in item)) throw new SessionAbort('invalid frame evidence');
    const evidence: FrameEvidence = JSON.parse(item.text);
    frameTrace(stage, evidence);
    if (evidence.target !== 'fixture' || evidence.error !== false) throw new SessionAbort('main frame mismatch');
  }
  async function capture(
    label: string,
    opts: Record<string, unknown> = { format: "png" },
  ) {
    await sleep(Math.max(0, 510 - (performance.now() - last)));
    await health();
    if (frameTrace) await probeFrame('pre');
    if (!(await same(label === "after", `${label}.precheck`)))
      throw new HybridError("capture binding");
    const { res } = await call("screenshot", current ? { ...opts, returnMode: "inline" } : opts, `${label}.capture`);
    last = performance.now();
    const image = current
      ? inlineImage(res.content as Parameters<typeof inlineImage>[0])
      : await extractImage(res);
    const [w, h] = png(image),
      [vw, vh] = setup.base.viewport;
    if (frameTrace) await probeFrame('post');
    if (Math.abs(w * vh - h * vw) > vw + vh || !(await same(label === "after", `${label}.postcheck`)))
      throw new HybridError("capture size or identity");
    if (frameTrace) return image;
    await writeFile(
      `${dir}/${key}-${label}.png`,
      Buffer.from(image.base64, "base64"),
    );
    return image;
  }
  async function reset(j: Job) {
    await health();
    if (current && setup) await same(true);
    job = j;
    marker = undefined;
    postImage = undefined;
    key = [j.scene, j.seed, j.round, j.group, j.fault ?? "main"].join("-");
    await nav("about:blank");
    await nav(url);
    let initialDoc: string | undefined;
    if (current) {
      const empty = await page<Binding>("bind");
      checkPage(empty);
      if (empty.changes !== 0) throw new SessionAbort("initial visibility");
      initialDoc = empty.doc;
      // Initialize observation on the empty fixture before measuring the task viewport.
      // Never use this snapshot for marks or actions.
      await call("observe", { includeBoxes: true });
    }
    setup = await page<Setup>("reset", j);
    checkPage(setup.base);
    if (current && (setup.base.changes !== 0 || setup.base.doc !== initialDoc))
      throw new SessionAbort("fixture changed during initialization");
    trace("ready", setup.base.doc);
  }
  let postImage: JudgeImage | undefined;
  async function describe() {
    await same();
    const { doc, ...layout } = setup.base;
    const code = `if(location.href!==${JSON.stringify(url)}||window.hybrid?.bind().doc!==${JSON.stringify(doc)}) throw Error('fixture');
      await document.fonts.ready;
      return [getComputedStyle(document.body).font,...Array.from(document.querySelectorAll('button,canvas,[contenteditable]'),el=>getComputedStyle(el).font)]`;
    const fonts = JSON.parse((await call('evaluate', {async:true,code})).text);
    return { task: setup.task, layout: JSON.stringify({fixtureVersion, layout, fonts}) };
  }
  async function equalPixels(original: JudgeImage, fresh: JudgeImage) {
    await same();
    const code = `if(location.href!==${JSON.stringify(url)}||window.hybrid?.bind().doc!==${JSON.stringify(setup.base.doc)}) throw Error('fixture');
      const decode=async data=>{
        const img=new Image(); img.src='data:image/png;base64,'+data; await img.decode();
        const c=document.createElement('canvas');c.width=img.naturalWidth;c.height=img.naturalHeight;
        const ctx=c.getContext('2d');ctx.drawImage(img,0,0);
        return ctx.getImageData(0,0,c.width,c.height);
      };
      const [a,b]=await Promise.all(${JSON.stringify([original.base64,fresh.base64])}.map(decode));
      const {width,height}=a;
      const size={width,height,freshWidth:b.width,freshHeight:b.height};
      if(width!==b.width || height!==b.height) return {...size,different:null,bounds:null};
      let different=0,left=width,top=height,right=-1,bottom=-1;
      for(let i=0;i<a.data.length;i+=4){
        if(a.data[i]===b.data[i] && a.data[i+1]===b.data[i+1] &&
           a.data[i+2]===b.data[i+2] && a.data[i+3]===b.data[i+3]) continue;
        different++;
        const x=(i/4)%width,y=Math.floor(i/4/width);
        left=Math.min(left,x); top=Math.min(top,y);
        right=Math.max(right,x); bottom=y;
      }
      return {...size,different,bounds:different?[left,top,right,bottom]:null};`;
    const result = await call('evaluate', {async:true,code}, 'pixels.compare');
    await same();
    const pixels = pixelEvidence(result.text);
    if (current) timeline.push({at:Date.now(), stage:'pixels', pixels});
    return pixels.different === 0;
  }
  const io: IO = {
    now: () => performance.now(),
    counts: () => ({ mcp, model: 0 }),
    reset,
    async observe() {
      const snapshot = candidates(
        (await call("observe", { includeBoxes: true })).text,
      );
      if (job.scene !== "canvas") {
        snapshot.rows = snapshot.rows.filter(
          (r) => r.role === (job.scene === "control" ? "button" : "textbox"),
        );
        const allowed = new Set(snapshot.rows.map((r) => r.index));
        for (const n of snapshot.refs.keys())
          if (!allowed.has(n)) snapshot.refs.delete(n);
      }
      if (
        snapshot.header.url !== url ||
        !snapshot.header.snapshotId ||
        (job.scene !== "canvas" && !snapshot.rows.length) ||
        !(await same())
      )
        throw new HybridError("snapshot");
      const options = shot(job.group, snapshot.header.snapshotId);
      let image = options ? await capture("before", options) : undefined;
      if (job.group === "C" && !frameTrace)
        await writeFile(
          `${dir}/${key}-refs.json`,
          JSON.stringify({ refs: [...snapshot.refs], rows: snapshot.rows }),
        );
      if (
        image &&
        ["calibrate", "shift", "resize", "scroll"].includes(job.fault ?? "")
      ) {
        const p = await page<{ x: number; y: number; png: string }>(
          "locate",
          image.base64,
        );
        marker = { x: p.x, y: p.y };
        image = { base64: p.png, mimeType: "image/png" };
        await writeFile(
          `${dir}/${key}-input.png`,
          Buffer.from(p.png, "base64"),
        );
      }
      return {
        snapshot,
        viewport: setup.base.viewport,
        image,
        size: image ? png(image) : undefined,
        binding: binding(setup.base),
      };
    },
    async select(v) {
      const rows = v.snapshot.rows;
      if (job.scene !== "canvas") {
        const index = await page<number>("pick", rows);
        if (!v.snapshot.refs.has(index)) throw new HybridError("unmatched box");
        if (job.fault === "marks") {
          const subset = rows.filter(
            (r) =>
              r.index === index ||
              r.index === Math.min(...v.snapshot.refs.keys()),
          );
          if (
            subset.length !== 2 ||
            Math.abs(subset[0].index - subset[1].index) < 2
          )
            throw new HybridError("no numbering gap");
          v.snapshot.rows = subset;
          for (const n of v.snapshot.refs.keys()) {
            if (!subset.some((row) => row.index === n))
              v.snapshot.refs.delete(n);
          }
          await writeFile(`${dir}/${key}-subset.json`, JSON.stringify(subset));
        }
        return JSON.stringify({ index });
      }
      if (marker) return JSON.stringify(marker);
      const [left, top] = setup.base.rect[0];
      return JSON.stringify({
        x: ((left + 121) * v.size![0]) / v.viewport[0],
        y: ((top + 175) * v.size![1]) / v.viewport[1],
      });
    },
    async bound(v: View) {
      await health();
      if (current) await same(false, 'bound.baseline');
      if (job.fault === "stale") {
        const previous = setup.base.doc;
        await nav("about:blank");
        await nav(url);
        setup = await page<Setup>("reset", job);
        checkPage(setup.base);
        if (setup.base.doc === previous || setup.base.changes !== 0)
          throw new SessionAbort("stale injection failed");
      }
      const tab = job.fault === "tab" ? await create(false) : tabId;
      const state = await evaluate<Binding>('bound.dispatch', 'bind', []);
      if (current && !guard(binding(setup.base), binding(state)))
        throw new SessionAbort("dispatch binding changed");
      if (current) await checkActivity("dispatch");
      const valid = guard(v.binding, binding(state, tab));
      if (job.fault === "tab") await closeLast();
      if (current && valid === ["tab", "stale"].includes(job.fault ?? ""))
        throw new SessionAbort("unexpected dispatch binding");
      return valid;
    },
    async act(a) {
      try {
        const { text } =
          "ref" in a
            ? await call("act", {
                target: a.ref,
                ...(job.scene === "editor"
                  ? { action: "type", value: "完成" }
                  : { action: "click", useRealMouse: true }),
              })
            : await call("mouse_click", {
                ...a,
                coordSpace: "viewport",
                button: "left",
              });
        if (/"success"\s*:\s*false/.test(text))
          throw new HybridError("unknown action");
        return undefined;
      } catch (e) {
        if (
          e instanceof HybridError &&
          (["NO_EFFECT", "ELEMENT_OCCLUDED"].includes(e.message) ||
            (job.fault === "cover" && e.message === "OBSCURED"))
        )
          return e.message;
        throw e;
      }
    },
    async freeze(sent) {
      return page<string>("freeze", sent);
    },
    async judge(version, row) {
      try {
        if (!(await same(true))) return "unknown";
        const state = await page<{ version: string; verdict: Verdict }>("public");
        if (state.version !== version) return "unknown";
        if (job.scene !== "canvas") return state.verdict;
        if (job.fault === "late") await sleep(300);
        const image = await capture("after");
        row.after = Buffer.byteLength(image.base64, "base64");
        postImage = image;
        return "unknown";
      } catch (e) {
        if (!current) throw e;
        throw new SessionAbort(e instanceof HybridError ? e.message : "unverified post evidence");
      }
    },
    async score(v, action, version) {
      if (!(await same(true))) throw new HybridError("truth binding");
      const box = v.snapshot.rows.find(
        (r) => v.snapshot.refs.get(r.index) === action,
      )?.bbox;
      const t = await page<Truth>(
        "truth",
        box,
        action?.startsWith("[") ? JSON.parse(action) : null,
      );
      if (!t || !version || (action && job.scene !== "canvas" && !t.selected))
        throw new HybridError("missing truth");
      return t;
    },
  };
  async function blind(seed: number, correct: boolean) {
    await reset({
      scene: "canvas",
      seed,
      round: 1,
      group: "B",
      fault: `blind-${correct}`,
    });
    await page("example", correct);
    const version = await page<string>("freeze", false);
    const image = await capture("after");
    const t = await page<Truth & { selectedCell: string }>("truth", null, null);
    if (t.version !== version || !(await same(true)))
      throw new HybridError("blind version");
    return {
      seed,
      correct: t.selectedCell === t.target,
      image, task: setup.task, version,
    };
  }
  const switchEvidence: {
    expected: number; visible: boolean; changes: number; sameDoc: boolean; sameUrl: boolean;
  }[] = [];
  async function visibility(expected: 1 | 2) {
    const state = await page<Binding>("bind");
    const evidence = {
      expected, visible: state.tabVisible, changes: state.changes,
      sameDoc: state.doc === setup.base.doc, sameUrl: state.url === url,
    };
    switchEvidence.push(evidence);
    const { changes, tabVisible, ...geometry } = state;
    const { changes: baseline, tabVisible: visible, ...original } = setup.base;
    // Either Chrome exposed the hide/show pair or visibility stayed unchanged throughout.
    const delta = expected === 1 ? (tabVisible ? 0 : 1) : (switchEvidence[0].visible ? 0 : 2);
    if (!visible || (expected === 2 && !tabVisible) || changes !== baseline + delta ||
        !guard(JSON.stringify(original), JSON.stringify(geometry)))
      throw new SessionAbort(expected === 1 ? "switch not observed" : "return not observed");
  }
  async function inspectTab(id: number, stage: string, expected?: boolean, count?: number) {
    if (!owned.includes(id)) throw new SessionAbort("unowned tab");
    const uri = `hybrid://tab/${id}`;
    const deadline = performance.now() + 1200;
    for (;;) {
      let state: Activity & { id: number };
      try {
        await health();
        mcp++;
        const { contents } = await conn.client.readResource({ uri });
        const item = contents[0];
        if (item?.uri !== uri || !("text" in item)) throw new SessionAbort("invalid tab evidence");
        state = JSON.parse(item.text);
      } catch (e) {
        if (e instanceof SessionAbort) throw e;
        throw new SessionAbort("Chrome probe failed");
      }
      const { active, windowId, activations } = state;
      if (state.id !== id || !Number.isSafeInteger(windowId) || typeof active !== "boolean" ||
          !Number.isSafeInteger(activations) || activations < 0) throw new SessionAbort("invalid tab evidence");
      const sameWindow = !initial || windowId === initial.windowId;
      activity.push({ stage, active, sameWindow, activations });
      if (!sameWindow || (expected !== undefined && active !== expected)) throw new SessionAbort("Chrome switch mismatch");
      if (count === undefined || count === activations) return state;
      if (activations !== count - 1 || performance.now() >= deadline) throw new SessionAbort("activation mismatch");
      await sleep(40);
    }
  }
  function rejection(state: Activity) {
    if (!state.active) return "inactive";
    if (state.activations !== initial.activations) return "reactivated";
  }
  async function checkActivity(stage: string) {
    const reason = rejection(await inspectTab(tabId!, stage));
    if (reason) throw new SessionAbort(reason);
  }
  async function switchCheck() {
    if (tabId === undefined || !owned.includes(tabId)) throw new SessionAbort("unowned tab");
    const fixture = tabId;
    if (!setup) await reset({ scene: "control", seed: 0, group: "A", round: 1, fault: "switch" });
    await same(true);
    const blank = await create(true);
    const away = rejection(await inspectTab(fixture, "away", false, initial.activations));
    if (away !== "inactive") throw new SessionAbort("switch not blocked");
    await inspectTab(blank, "blank", true, 1);
    await visibility(1);
    await closeLast();
    const back = rejection(await inspectTab(fixture, "return", true, initial.activations + 1));
    if (back !== "reactivated") throw new SessionAbort("return not blocked");
    await visibility(2);
    return { away, back, blocked: true };
  }
  return { io, close, blind, describe, equalPixels, post: () => postImage, switchCheck, switchEvidence, activity, owned, browserId: id, timeline };
}
