import { createHash, createPrivateKey, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Agent } from "undici";
import { z } from "zod";
import type { Actor } from "./access.ts";

const settings = z.strictObject({ url: z.url(), issuer: z.string().min(1), caFile: z.string().min(1),
  bearer: z.string().regex(/^[\w-]{43,128}$/), privateKey: z.string() });

export type ImportMedia = (actor: Actor, source: string, signal: AbortSignal) => Promise<string>;

// This client has no operator credential and only one possible operation.
export function controlImport(raw: string): ImportMedia {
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
    return async (actor: Actor, source: string, signal: AbortSignal): Promise<string> => {
      const args = { url: source };
      const client = new Client({ name: "cuelight-cable", version: "0.3.6" });
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(250_000)]);
      const transport = new StreamableHTTPClientTransport(endpoint, {
        fetch: (destination, init) => {
          if (String(destination) !== url) throw new Error("Unexpected import destination");
          const headers = new Headers(init?.headers);
          headers.set("Authorization", `Bearer ${bearer}`);
          if (typeof init?.body === "string" && JSON.parse(init.body).method === "tools/call") {
            const iat = Math.floor(Date.now() / 1000);
            const claims = { type: "mcp-delegation-v1", iss: issuer, aud: url, sub: actor.id, name: actor.name,
              via: "cable", role: "member", op: "import_media", iat, exp: iat + 45, jti: randomUUID(),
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
        const result = await client.callTool({ name: "import_media", arguments: args }, undefined, { signal: deadline, timeout: 250_000 });
        if (result.isError) throw new Error("Import failed");
        const [item] = z.array(z.object({ type: z.literal("text"), text: z.string() })).parse(result.content);
        return z.object({ id: z.uuid() }).parse(JSON.parse(item!.text)).id;
      } finally { await client.close(); }
    };
  } catch { throw new Error("Invalid CABLE_CONTROL_IMPORT configuration"); }
}
