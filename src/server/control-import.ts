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

const settings = z.strictObject({ url: z.url(), issuer: z.string().min(1), caFile: z.string().min(1),
  bearer: z.string().regex(/^[\w-]{43,128}$/), privateKey: z.string() });

export type ImportMedia = (actor: Actor, source: string, signal: AbortSignal) => Promise<string>;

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
    async function call(actor: Actor, op: "import_media" | "cable_tune" | "cable_now_playing", args: Record<string, unknown>, signal: AbortSignal) {
      const client = new Client({ name: "cuelight-cable", version: "0.3.6" });
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(op === "import_media" ? 250_000 : 15_000)]);
      const transport = new StreamableHTTPClientTransport(endpoint, {
        fetch: (destination, init) => {
          if (String(destination) !== url) throw new Error("Unexpected control destination");
          const headers = new Headers(init?.headers);
          headers.set("Authorization", `Bearer ${bearer}`);
          if (typeof init?.body === "string" && JSON.parse(init.body).method === "tools/call") {
            const iat = Math.floor(Date.now() / 1000);
            const claims = { type: "mcp-delegation-v1", iss: issuer, aud: url, sub: actor.id, name: actor.name,
              via: "cable", role: "member", op, iat, exp: iat + 45, jti: randomUUID(),
              hash: createHash("sha256").update(JSON.stringify(args)).digest("hex") };
            const encoded = Buffer.from(JSON.stringify(claims)).toString("base64url");
            headers.set("X-MCP-Delegation", `${encoded}.${sign(null, Buffer.from(encoded), key).toString("base64url")}`);
          }
          return fetch(endpoint, { ...init, headers, dispatcher, redirect: "error",
            signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline });
        },
      });
      try {
        await client.connect(transport, { signal: deadline });
        const result = await client.callTool({ name: op, arguments: args }, undefined, { signal: deadline, timeout: 250_000 });
        const [item] = z.array(z.object({ type: z.literal("text"), text: z.string() })).parse(result.content);
        if (result.isError) {
          if (item?.text === "Too Many Requests") throw new ValidationError("node", "Too many channel changes. Wait 10 seconds and try again.");
          if (item?.text === "Not Found") throw new ValidationError("node", "Screen not found. Use its exact name or node ID.");
          if (item?.text.startsWith("Conflict.")) throw new ValidationError("node", "Screen name is ambiguous or the assignment changed. Check the node ID.");
          throw new Error("Control operation failed");
        }
        return JSON.parse(item!.text) as unknown;
      } finally { await client.close(); }
    }
    return {
      importMedia: async (actor, source, signal) => z.object({ id: z.uuid() }).parse(await call(actor, "import_media", { url: source }, signal)).id,
      controlScreen: async (actor, input, signal) => screenStatus.parse(await call(actor, input.key ? "cable_tune" : "cable_now_playing", input, signal)),
    };
  } catch { throw new Error("Invalid CABLE_CONTROL_IMPORT configuration"); }
}
