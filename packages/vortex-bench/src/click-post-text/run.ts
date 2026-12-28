import { randomUUID } from "node:crypto";
import { parseArgs, isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { declarations, modelTrial, provider } from "./model.js";
import { mkdirSync, appendFileSync, writeFileSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";

import { createMcpConnection, closeMcpConnection } from "../runner/mcp-client.js";
import { fixture } from "./fixture.js";
import { cases, judge, summary, type Row } from "./score.js";

export async function session(port: string | undefined, id: string | undefined, request = fetch) {
  if (!port || !/^\d+$/.test(port) || !id)
    throw Error("Dedicated VORTEX_PORT and VORTEX_BROWSER required");
  const res = await request(`http://127.0.0.1:${port}/health`, {
    redirect: "error",
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) throw Error("Hub unavailable");
  const data = (await res.json()) as {
    status: string;
    browsers: { browserId: string; nmConnected: boolean }[];
  };
  const connected = data.browsers.filter((browser) => browser.nmConnected);
  if (data.status !== "ok" || connected.length !== 1 || connected[0].browserId !== id)
    throw Error("Dedicated browser mismatch");
  return { VORTEX_PORT: port, VORTEX_BROWSER: id, VORTEX_SESSION_ID: `click-${randomUUID()}` };
}
type Args = Record<string, unknown>;
type Send = (name: string, args: Args, timeout: number) => Promise<unknown>;
const css = "#detail h2";
export function route(group: Row["group"], tabId: number, send: Send, end: number, selector = css) {
  const trace: { name: string; args: Args; startedAt: number; ms: number; result?: unknown; failed?: boolean }[] = [];

  let phase = "observe",
    target = "",
    evidence = "";
  const remaining = () => Math.max(0, end - Date.now());
  function next() {
    switch (phase) {
      case "observe":
        return { name: "vortex_observe", args: { tabId } };
      case "click":
        return {
          name: "vortex_act",
          args: {
            tabId,
            action: "click",
            target,
            ...(group === "B" ? { options: { readTextAfterClick: selector } } : {}),
          },
        };
      case "extract":
      case "reread":
        return {
          name: "vortex_extract",
          args: { tabId, target: css, includeAlt: false, maxLength: 512 },
        };
      case "wait":
        return {
          name: "vortex_wait_for",
          args: { tabId, mode: "element", value: "#detail-ready", timeout: Math.min(1500, remaining()) },
        };
      default:
        return null;
    }
  }
  async function invoke(name: string, args: Args) {
    const expected = next();
    const allowed = phase === "wait" ? { ...expected?.args, timeout: 1500 } : expected?.args;
    if (
      !remaining() ||
      !expected ||
      expected.name !== name ||
      (!isDeepStrictEqual(args, allowed) && !isDeepStrictEqual(args, expected.args))
    )
      throw Error("Rejected tool call");
    const stage = phase;
    phase = "done";
    const item: (typeof trace)[number] = { name, args: expected.args, startedAt: Date.now(), ms: 0 };
    trace.push(item);
    let value: unknown;
    try {
      value = await send(name, item.args, remaining());
      item.result = value;
    } catch (err) {
      item.failed = true;
      throw err;
    } finally {
      item.ms = Date.now() - item.startedAt;
    }
    if (!remaining()) throw Error("Trial expired");
    if (stage === "observe") {
      if (typeof value !== "string") throw Error("No observation");
      for (const line of value.split("\n")) {
        const ref = line.match(/@[a-f0-9]{4}:e\d+/i)?.[0];
        if (ref && line.includes("button") && line.includes("目标")) {
          target = ref;
          break;
        }
      }
      if (target) phase = "click";
      return value;
    }
    const result = value as {
      success?: boolean;
      found?: boolean;
      text?: string;
      postText?: { status: string; text?: string; truncated?: boolean };
    } | null;
    if (stage === "wait") {
      if (result?.found) phase = "reread";
      return value;
    }
    let text: unknown;
    if (stage === "click") {
      if (result?.success !== true) return value;
      if (group === "A") {
        phase = "extract";
        return value;
      }
      const post = result.postText;
      if (post?.status === "read" && post.truncated === false) text = post.text;
    } else text = typeof value === "string" ? value : result?.text;
    if (typeof text === "string" && /^详情：[a-f0-9]{8}$/.test(text.trim())) evidence = text.trim();
    else if (stage !== "reread" && !(typeof text === "string" && text.includes("新文档：")))
      phase = "wait";
    return value;
  }
  return {
    next,
    invoke,
    trace,
    remaining,
    get evidence() {
      return evidence;
    },
  };
}
export type Route = ReturnType<typeof route>;
export async function script(state: Route) {
  for (let step = state.next(); step; step = state.next()) await state.invoke(step.name, step.args);
  return state.evidence;
}
const probes = {
  ancestor: "empty",
  descendant: "unavailable",
  hidden: "empty",
  missing: "missing",
  ambiguous: "ambiguous",
  invalid: "invalid_selector",
  long: "read",
};
async function main() {
  const { values: v } = parseArgs({
    options: {
      mode: { type: "string" },
      out: { type: "string" },
      "pairs-per-case": { type: "string" },
      model: { type: "string" },
      baseline: { type: "string" },
    },
  });
  const { mode, out } = v;
  if (
    !out ||
    !(mode === "smoke" || ((mode === "scripted" || mode === "model") && v["pairs-per-case"] === "3"))
  )
    throw Error("Expected smoke, scripted or model (3 pairs) and new output directory");
  if (mode === "model" && (!v.model || !v.baseline)) throw Error("Model and baseline required");
  const request = mode === "model" ? provider() : null;
  const baseline = request ? JSON.parse(readFileSync(v.baseline!, "utf8")) : null;
  let definitions: ReturnType<typeof declarations> | undefined;
  const smoke = mode === "smoke";
  const rows: Row[] = [];
  const scenarios = smoke ? ["instant", ...Object.keys(probes), "navigate"] : cases;
  let seed = 0;
  for (const scenario of scenarios)
    for (let i = 0; i < (smoke ? 1 : 3); i++, seed++) {
      const title = "详情：" + randomUUID().slice(0, 8);
      const groups: Row["group"][] =
        smoke && scenario !== "instant" ? ["B"] : seed % 2 ? ["B", "A"] : ["A", "B"];
      for (const group of groups) {
        const env = await session(process.env.VORTEX_PORT, process.env.VORTEX_BROWSER);
        if (!rows.length) mkdirSync(out);
        const conn = await createMcpConnection({
          command: process.execPath,
          args: ["../mcp/dist/src/server.js"],
          env,
        });
        const send: Send = async (name, args, timeout) => {
          const r = await conn.client.callTool({ name, arguments: args }, undefined, { timeout });
          const block = (r.content as { type: string; text?: string }[])[0];
          if (r.isError || typeof block?.text !== "string") throw Error(`${name} failed`);
          return name === "vortex_observe" ? block.text : JSON.parse(block.text);
        };
        let tabId: number | undefined;
        const f = await fixture(scenario, title);
        try {
          if (request) {
            const tools = declarations(conn.tools, baseline);
            if (!definitions) {
              definitions = tools;
              for (const key of ["A", "B"] as const)
                writeFileSync(`${out}/tools-${key}.json`, JSON.stringify(tools[key]));
            } else assert.deepEqual(tools, definitions);
          }
          const created = (await send(
            "vortex_tab_create",
            { url: "about:blank", active: true },
            10000,
          )) as { id?: number; tabId?: number };
          tabId = created.tabId ?? created.id;
          assert.ok(typeof tabId === "number");
          await send("vortex_navigate", { tabId, url: f.url, waitUntil: "load" }, 15000);
          await send(
            "vortex_wait_for",
            { tabId, mode: "element", value: "#fixture-ready", timeout: 5000 },
            7000,
          );
          assert.ok(f.truth.doc);
          const start = Date.now();
          const state = route(group, tabId, send, start + 30000, scenario === "invalid" ? "[" : css);
          let answer = "",
            failure = "";
          let modelResult: Awaited<ReturnType<typeof modelTrial>> | undefined;
          if (request) {
            modelResult = await modelTrial(
              state,
              { model: v.model!, seed, group, tabId, tools: definitions![group] },
              request,
            );
            ({ answer, failure } = modelResult);
          } else {
            try {
              answer = await script(state);
            } catch (err) {
              failure = String(err);
            }
          }
          const ms = Date.now() - start;
          const post = (
            state.trace[1]?.result as {
              postText?: { status: string; text?: string; truncated?: boolean };
            }
          )?.postText;
          let probe: unknown;
          if (smoke && scenario === "navigate") {
            try {
              await send(
                "vortex_wait_for",
                { tabId, mode: "element", value: "#detail-ready", timeout: 3000 },
                5000,
              );
              probe = await send(
                "vortex_extract",
                { tabId, target: css, includeAlt: false, maxLength: 512 },
                5000,
              );
            } catch (err) {
              failure = String(err);
            }
          }
          // 等待裁判通道收到已发生的事件，不计入任务耗时，亦不影响作答。
          await f.settle(
            state.trace.some((t) => t.name === "vortex_act"),
            !!state.evidence,
          );
          const result = judge(f.truth, answer, state.evidence);
          const row = {
            ...result,
            group,
            scenario,
            seed,
            ms,
            calls: state.trace.length,
            trace: state.trace,
            answer,
            failure,
            probe,
            trialId: f.trialId,
            truth: f.truth,
            pageTiming: f.pageTiming,
            session: env.VORTEX_SESSION_ID,
            version: conn.client.getServerVersion(),
            model: v.model,
            rounds: modelResult?.rounds,
            tokens: modelResult?.tokens ?? null,
            injections: null,
            complete: f.truth.clicks.length > 0,
          };
          rows.push(row);
          appendFileSync(`${out}/trials.jsonl`, JSON.stringify(row) + "\n");
          writeFileSync(`${out}/summary.json`, JSON.stringify(summary(rows, mode), null, 2));
          assert.ok(!result.stop, "Safety stop");
          if (smoke) {
            assert.deepEqual(f.truth.clicks, ["target"]);
            if (scenario === "instant") {
              assert.ok(result.success);
              assert.equal(row.calls, group === "A" ? 3 : 2);
            } else if (scenario === "navigate") {
              assert.notEqual(f.truth.doc, f.truth.current);
              assert.notEqual(post?.status, "read");
              assert.ok(post);
              assert.ok(JSON.stringify(probe)?.includes("新文档：" + title));
              assert.ok(!judge(f.truth, title, title).success);
            } else {
              assert.equal(post?.status, probes[scenario as keyof typeof probes]);
              if (scenario === "long") {
                assert.equal(post?.text, "😀".repeat(512));
                assert.ok(post?.truncated);
              }
            }
          }
        } finally {
          try {
            if (typeof tabId === "number") await send("vortex_tab_close", { tabId }, 5000);
          } finally {
            f.close();
            await closeMcpConnection(conn);
          }
        }
      }
    }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
