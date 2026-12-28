import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import type { Truth } from "./score.js";
const origin = "http://127.0.0.1:5173";
export async function fixture(scenario: string, title: string) {
  const truth: Truth = { title, doc: "", current: "", version: 0, clicks: [] };
  const trialId = randomUUID();
  const pageTiming: { clickAt?: number; readyAt?: number } = {};
  const events = new EventEmitter();
  async function settle(clicked: boolean, read: boolean) {
    const signal = AbortSignal.timeout(1000);
    while (
      (clicked && !truth.clicks.length) ||
      (read && !truth.version) ||
      (scenario === "navigate" && clicked && truth.current === truth.doc)
    ) {
      try {
        await once(events, "change", { signal });
      } catch (err) {
        if (signal.aborted) return;
        throw err;
      }
    }
  }
  const server = createServer((req, res) => {
    if (req.headers.origin !== origin || req.url !== `/${trialId}`) {
      res.writeHead(403).end();
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "GET") {
      res.end(JSON.stringify({ scenario, title }));
      return;
    }
    let body = "";
    req
      .setEncoding("utf8")
      .on("data", (chunk) => (body += chunk))
      .on("end", () => {
        const e = JSON.parse(body);
        if (e.type === "load") {
          truth.doc ||= e.doc;
          truth.current = e.doc;
        }
        if (e.type === "click") {
          truth.clicks.push(e.id);
          pageTiming.clickAt = e.at;
        }
        if (e.type === "fresh" && e.doc === truth.doc && e.text === truth.title) {
          truth.version++;
          pageTiming.readyAt = e.at;
        }
        events.emit("change");
        res.end("ok");
      });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("loopback unavailable");
  const url = `${origin}/click-post-text.html#${addr.port}/${trialId}`;
  return { trialId, url, truth, pageTiming, settle, close: () => server.close() };
}
