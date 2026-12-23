import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import Ajv from "ajv";
import { classifyFromAgent, classifyFromClient } from "../src/wire.js";

const fixtures: Array<{ direction: "client" | "agent"; value: unknown; accepted: boolean }> = [
  { direction: "client", value: { type: "hello", wireVersion: 2, role: "mcp" }, accepted: true },
  { direction: "client", value: { type: "hello", wireVersion: 2, role: "cli", sessionId: 42 }, accepted: true },
  { direction: "client", value: { type: "hello", wireVersion: 2, role: "browser-agent" }, accepted: false },
  { direction: "client", value: { type: "request", action: "dom.click", id: "1", tabId: "ignored by classifier" }, accepted: true },
  { direction: "client", value: { action: "dom.click", id: "1" }, accepted: true },
  { direction: "client", value: { type: "other", action: "dom.click", id: "1" }, accepted: false },
  { direction: "client", value: { type: "heartbeat", timestamp: 1 }, accepted: true },
  { direction: "client", value: { type: "request", action: 1, id: "1" }, accepted: false },
  { direction: "agent", value: { type: "hello", wireVersion: 2, role: "browser-agent" }, accepted: true },
  { direction: "agent", value: { type: "hello", wireVersion: 2, role: "mcp" }, accepted: false },
  { direction: "agent", value: { type: "response", action: "dom.click", id: "1" }, accepted: true },
  { direction: "agent", value: { type: "event", event: "page.navigated", timestamp: 1, data: null }, accepted: true },
  { direction: "agent", value: { type: "event", event: "page.navigated", timestamp: 1 }, accepted: false },
  { direction: "agent", value: { type: "heartbeat", timestamp: 1 }, accepted: true },
  { direction: "agent", value: { type: "agent-result", id: "1" }, accepted: true },
  { direction: "agent", value: { type: "policy-ack", epoch: "e", revision: 1 }, accepted: true },
  { direction: "agent", value: { type: "policy-ack", epoch: "e" }, accepted: false },
  { direction: "agent", value: { type: "request", action: "dom.click", id: "1" }, accepted: false },
  ...([null, [], "text", {}] as unknown[]).flatMap((value) => [
    { direction: "client" as const, value, accepted: false },
    { direction: "agent" as const, value, accepted: false },
  ]),
];

describe("generated ingress schemas", () => {
  it("are up to date with the TypeScript source", () => {
    expect(() => execFileSync(process.execPath, ["scripts/wire-schema.mjs", "--check"], { cwd: process.cwd(), stdio: "pipe" })).not.toThrow();
  });

  const ajv = new Ajv({ strict: false });
  it("preserves the documented distinction between declared frames and ingress classification", () => {
    const full = ajv.compile(JSON.parse(readFileSync(new URL("../schema/wire-from-client.schema.json", import.meta.url), "utf8")));
    // The classifier checks the route, but leaves optional payload fields to downstream handling.
    const invalidOptional = { type: "hello", wireVersion: 2, role: "cli", sessionId: 42 };
    expect(classifyFromClient(invalidOptional)).not.toBeNull();
    expect(full(invalidOptional)).toBe(false);
    // VtxHello is shared across directions; ingress restricts the role by connection direction.
    const wrongDirection = { type: "hello", wireVersion: 2, role: "browser-agent" };
    expect(full(wrongDirection)).toBe(true);
    expect(classifyFromClient(wrongDirection)).toBeNull();
  });

  it("agrees with runtime classification across envelope field mutations", () => {
    const schemas = {
      client: ajv.compile(JSON.parse(readFileSync(new URL("../schema/wire-client-ingress.schema.json", import.meta.url), "utf8"))),
      agent: ajv.compile(JSON.parse(readFileSync(new URL("../schema/wire-agent-ingress.schema.json", import.meta.url), "utf8"))),
    };
    const values: unknown[] = [null, "text", 2, {}, [], true];
    const seeds = fixtures.filter((fixture) => fixture.accepted && fixture.value && typeof fixture.value === "object" && !Array.isArray(fixture.value));
    for (const seed of seeds) {
      const original = seed.value as Record<string, unknown>;
      for (const key of ["type", "role", "wireVersion", "action", "id", "timestamp", "event", "data", "epoch", "revision"]) {
        for (const value of values) {
          const candidate = { ...original, [key]: value };
          const classified = seed.direction === "client" ? classifyFromClient(candidate) : classifyFromAgent(candidate);
          expect(schemas[seed.direction](candidate), JSON.stringify({ direction: seed.direction, candidate })).toBe(classified !== null);
        }
        const missing = { ...original };
        delete missing[key];
        const classified = seed.direction === "client" ? classifyFromClient(missing) : classifyFromAgent(missing);
        expect(schemas[seed.direction](missing), JSON.stringify({ direction: seed.direction, missing })).toBe(classified !== null);
      }
    }
  });

  it.each(fixtures)("$direction accepts $value: $accepted", ({ direction, value, accepted }) => {
    const schema = JSON.parse(readFileSync(new URL(`../schema/wire-${direction}-ingress.schema.json`, import.meta.url), "utf8"));
    const schemaAccepts = ajv.compile(schema)(value);
    const classified = direction === "client" ? classifyFromClient(value) : classifyFromAgent(value);
    expect(classified !== null).toBe(accepted);
    expect(schemaAccepts).toBe(accepted);
  });
});
