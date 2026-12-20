import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import openapiTS from "openapi-typescript";
import { z } from "zod";
import { createApp } from "../src/server/app.ts";
import { parseAccess } from "../src/server/access.ts";
import { CuelightClient } from "../src/server/cuelight.ts";
import { parseDeploymentInput } from "../src/server/domain.ts";
import { names, operations, routeNames, routes, type Route } from "../src/server/contract.ts";
import { openapi, openPath } from "../src/server/openapi.ts";
import { Store } from "../src/server/store.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const document = openapi();
if (process.argv.includes("--openapi")) {
  console.log(JSON.stringify(document, null, 2));
  process.exit(0);
}
await openapiTS(JSON.stringify(document));
const store = new Store(":memory:");
const deployment = store.createDeployment(parseDeploymentInput({ name: "Cable", timezone: "UTC" }));
const publicUrl = "http://127.0.0.1";
const cuelight = new CuelightClient({ url: publicUrl, token: randomBytes(32).toString("hex") });
const key = randomBytes(32).toString("hex");
const scopes = [...new Set(names.map(name => operations[name].scope))];
const delegated = randomBytes(32).toString("hex");
const access = parseAccess(JSON.stringify({ editor: randomBytes(32).toString("hex"), grants: [{
  sha256: hash(key), deployment: deployment.id, scopes, maxRole: "organizer", principal: { sub: "contract", name: "Contract", role: "organizer" },
}, {
  sha256: hash(delegated), deployment: deployment.id, scopes: ["editor_prepare"], editorService: "service:contract",
  principal: { issuer: "contract", audience: publicUrl, publicKey: generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64url") },
}] }));
const app = createApp({ store, access, publicUrl, cuelight, catalog: cuelight });
async function discover(key: string, discovered: Map<string, Tool>) {
  const client = new Client({ name: "contract", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", publicUrl), {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  try {
    await client.connect(transport);
    let cursor: string | undefined;
    do {
      const page = await client.listTools({ cursor });
      for (const tool of page.tools) {
        assert(!discovered.has(tool.name), `duplicate tool: ${tool.name}`);
        discovered.set(tool.name, tool);
      }
      cursor = page.nextCursor;
    } while (cursor);
  } finally {
    await client.close();
  }
}
const binding = ToolSchema.extend({ scope: z.string(), role: z.enum(["member", "organizer"]), effect: z.string() });
const operation = z.object({ operationId: z.string(), "x-mcp-tools": z.array(binding).optional(), "x-native-only": z.string().min(1).optional() });
const report = ["METHOD\tPATH\tOPERATION\tTOOL\tSCOPE\tROLE\tEFFECT\tREAD_ONLY\tDESTRUCTIVE\tIDEMPOTENT\tCONTRACT_SHA256"];
try {
  // Hono's ALL middleware entries are not additional endpoints. The only
  // wildcard path in the API-only app is the editor gate + 404 fallback.
  const live = app.routes.filter(r => !(r.method === "ALL" && (r.path === "/api/*" || r.path === routes.presentation.path)));
  assert.deepEqual(live.map(r => `${r.method} ${r.path}`).sort(), routeNames.map(n => `${routes[n].method} ${routes[n].path}`).sort(), "Hono inventory differs");
  assert.equal(Object.values(document.paths).flatMap(path => Object.keys(path)).length, live.length, "OpenAPI collision or missing operation");
  const response = await app.request("/api/openapi.json");
  assert.deepEqual(await response.json(), JSON.parse(JSON.stringify(document)));
  const discovered = new Map<string, Tool>();
  await discover(key, discovered);
  assert(!discovered.has("prepare_editor_playlist"));
  await discover(delegated, discovered);
  assert.deepEqual([...discovered.keys()].sort(), [...names].sort(), "SDK discovery differs");
  for (const name of routeNames) {
    const route: Route = routes[name];
    const path = openPath(route.path);
    const entry = document.paths[path]?.[route.method.toLowerCase()];
    const op = operation.parse(entry);
    assert.equal(op.operationId, name);
    const digest = hash(JSON.stringify(entry));
    const row = [route.method, path, name];
    if (route.native) {
      assert.equal(op["x-native-only"], route.native);
      assert(!op["x-mcp-tools"]);
      report.push([...row, route.native, "-", "-", "native", "-", "-", "-", digest].join("\t"));
      continue;
    }
    const bound = op["x-mcp-tools"];
    assert(bound?.length, `no tool policy for ${name}`);
    for (const descriptor of bound) {
      const { scope, role, effect, ...metadata } = descriptor;
      const tool = discovered.get(metadata.name);
      assert(tool, `missing or repeated binding ${metadata.name}`);
      assert(tool.description?.endsWith(metadata.description ?? ""));
      assert.deepEqual(tool.inputSchema, metadata.inputSchema);
      assert.equal(tool._meta?.["mcp/role"], role);
      assert.deepEqual(tool.annotations, metadata.annotations);
      const flags = [tool.annotations?.readOnlyHint, tool.annotations?.destructiveHint, tool.annotations?.idempotentHint];
      assert(flags.every(flag => typeof flag === "boolean"));
      assert.equal(flags[0], route.method === "GET");
      if (route.method === "DELETE") assert(flags[1]);
      report.push([...row, tool.name, scope, role, effect, ...flags, digest].join("\t"));
      discovered.delete(tool.name);
    }
  }
  assert.equal(discovered.size, 0, "orphan tool");
  const file = new URL("../cable-coverage.tsv", import.meta.url);
  const text = report.join("\n") + "\n";
  if (process.argv.includes("--write")) await writeFile(file, text);
  else assert.equal(await readFile(file, "utf8"), text, "Review changes and run pnpm generate:cable-contract");
  console.log(`${live.length} Hono/OpenAPI operations; ${names.length} SDK tools; ${report.length - 1 - names.length} native only`);
} finally {
  store.close();
}
