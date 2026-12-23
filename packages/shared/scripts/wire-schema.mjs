#!/usr/bin/env node
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const generator = require("typescript-json-schema");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const program = generator.programFromConfig(resolve(root, "tsconfig.json"));
const artifacts = [
  ["VtxClientIngress", "schema/wire-client-ingress.schema.json"],
  ["VtxAgentIngress", "schema/wire-agent-ingress.schema.json"],
  ["VtxFrameFromClient", "schema/wire-from-client.schema.json"],
  ["VtxFrameFromAgent", "schema/wire-from-agent.schema.json"],
  ["VtxFrameToClient", "schema/wire-to-client.schema.json"],
  ["VtxFrameToAgent", "schema/wire-to-agent.schema.json"],
  ["NmMessageFromServer", "schema/nm-from-server.schema.json"],
  ["NmMessageFromExtension", "schema/nm-from-extension.schema.json"],
];
const check = process.argv.includes("--check");
for (const [symbol, relative] of artifacts) {
  const schema = generator.generateSchema(program, symbol, { required: true, strictNullChecks: true });
  if (!schema) throw new Error(`Could not generate schema for ${symbol}`);
  // typescript-json-schema omits optional `never`, but the legacy discriminator
  // explicitly requires the type property to be absent (not merely unrestricted).
  if (symbol === "VtxClientIngress") {
    if (!schema.definitions?.LegacyRequest) throw new Error("LegacyRequest definition missing from generated schema");
    schema.definitions.LegacyRequest.not = { required: ["type"] };
  }
  const expected = `${JSON.stringify(schema, null, 2)}\n`;
  const path = resolve(root, relative);
  if (check) {
    let actual;
    try { actual = await readFile(path, "utf8"); } catch { actual = null; }
    if (actual !== expected) {
      console.error(`${relative} is missing or out of date; run pnpm -C packages/shared schema:generate`);
      process.exitCode = 1;
    }
  } else {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, expected);
    console.log(`generated ${relative}`);
  }
}
