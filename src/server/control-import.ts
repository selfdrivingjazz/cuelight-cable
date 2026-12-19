import { createHash, createPrivateKey, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Agent } from "undici";
import { z } from "zod";
import type { Actor } from "./access.ts";
import { screenStatus } from "./contract.ts";
import { ValidationError } from "./domain.ts";
import { controlGuide } from "./screen-control.ts";
import pkg from "../../package.json" with { type: "json" };

const settings = z.strictObject({ url: z.url(), issuer: z.string().min(1), caFile: z.string().min(1),
  bearer: z.string().regex(/^[\w-]{43,128}$/), privateKey: z.string() });

const imported = z.object({ id: z.uuid(), warning: z.string().max(512).optional() });
export type ImportMedia = (actor: Actor, source: string, frameOrigin: string, signal: AbortSignal) => Promise<z.infer<typeof imported>>;

export type ControlScreen = (actor: Actor, input: { node: string; mediaId: string; key?: string; channelId?: string },
  signal: AbortSignal) => Promise<z.infer<typeof screenStatus>>;

// This client has no operator credential. Control pins the allowed Cable app.
export function controlClient(raw: string): { importMedia: ImportMedia; controlScreen: ControlScreen } {
  try {
    const { url, issuer, caFile, bearer, privateKey } = settings.parse(JSON.parse(raw));
    const endpoint = new URL(url);
    const key = createPrivateKey({ key: Buffer.from(privateKey, "base64url"), type: "pkcs8", format: "der" });
    if (key.asymmetricKeyType !== "ed25519" || url !== `https://${endpoint.host}/mcp` ||
        isIP(endpoint.hostname) || endpoint.hostname.startsWith("[")) throw new Error();
    const dispatcher = new Agent({ maxResponseSize: 1024 * 1024, autoSelectFamily: false, connect: {
      ca: readFileSync(caFile), rejectUnauthorized: true,
      lookup: (_host, _options, done) => done(null, "127.0.0.1", 4),
    } });
    type Call = (op: "import_media" | "cable_tune" | "cable_now_playing" | "node_signal" | "get_program_state", args: Record<string, unknown>) => Promise<unknown>;
    async function run<T>(actor: Actor, signal: AbortSignal, timeout: number, work: (call: Call, client: Client) => Promise<T>) {
      const client = new Client({ name: "cuelight-cable", version: pkg.version });
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
      const transport = new StreamableHTTPClientTransport(endpoint, {
        fetch: (destination, init) => {
          if (String(destination) !== url) throw new Error("Unexpected control destination");
          const headers = new Headers(init?.headers);
          headers.set("Authorization", `Bearer ${bearer}`);
          const rpc = typeof init?.body === "string" && JSON.parse(init.body);
          if (rpc?.method === "tools/call") {
            const { name: op, arguments: args } = rpc.params;
            const iat = Math.floor(Date.now() / 1000);
            const claims = { type: "mcp-delegation-v1", iss: issuer, aud: url, sub: actor.kioskSubject ?? actor.id, name: actor.name,
              via: "service:cable", role: actor.kioskSubject ? "kiosk" : "member", op, iat, exp: iat + 45, jti: randomUUID(),
              hash: createHash("sha256").update(JSON.stringify(args)).digest("hex") };
            const encoded = Buffer.from(JSON.stringify(claims)).toString("base64url");
            headers.set("X-MCP-Delegation", `${encoded}.${sign(null, Buffer.from(encoded), key).toString("base64url")}`);
          }
          return fetch(endpoint, { ...init, headers, dispatcher, redirect: "error",
            signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline });
        },
      });
      const call: Call = async (op, args) => {
        const result = await client.callTool({ name: op, arguments: args }, undefined, { signal: deadline, timeout });
        const [item] = z.array(z.object({ type: z.literal("text"), text: z.string() })).parse(result.content);
        if (result.isError) {
          // Only relay the controller's public MCP result, never exception or transport details.
          if (op === "import_media" && item?.text && item.text.length <= 512) throw new ValidationError("webUrl", item.text);
          if (item?.text === "Too Many Requests") throw new ValidationError("node", "Too many channel changes. Wait 10 seconds and try again.");
          if (item?.text === "Not Found") throw new ValidationError("node", "Screen not found. Use its exact name or node ID.");
          if (item?.text.startsWith("Conflict.")) throw new ValidationError("node", "Screen name is ambiguous or the assignment changed. Check the node ID.");
          throw new Error("Control operation failed");
        }
        return JSON.parse(item!.text) as unknown;
      };
      try {
        await client.connect(transport, { signal: deadline });
        return await work(call, client);
      } finally { await client.close(); }
    }
    return {
      importMedia: (actor, source, frameOrigin, signal) => run(actor, signal, 250_000, async call =>
        imported.parse(await call("import_media", { frameOrigin, url: source }))),
      controlScreen: (actor, input, signal) => run(actor, signal, 15_000, async (call, client) => {
        // Discover on each operation so a controller upgrade needs no Cable
        // restart. Never replay a possibly executed command on another protocol.
        let cursor: string | undefined;
        const names = new Set<string>();
        do {
          const page = await client.listTools({ cursor });
          for (const { name } of page.tools) names.add(name);
          cursor = page.nextCursor;
        } while (cursor);
        if (names.has("node_signal") || names.has("get_program_state")) {
          return controlGuide(call, input, actor.correlation.toLowerCase());
        }
        const legacy = input.key ? "cable_tune" : "cable_now_playing";
        if (!names.has(legacy)) throw new Error("Control lacks screen access");
        return screenStatus.parse(await call(legacy, input));
      }),
    };
  } catch { throw new Error("Invalid CABLE_CONTROL_IMPORT configuration"); }
}
