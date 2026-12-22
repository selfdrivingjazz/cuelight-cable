import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { expect, it, vi } from "vitest";
import { controlClient } from "./control-import.ts";
import { controlGuide } from "./screen-control.ts";

const node = "Room", mediaId = randomUUID(), nodeId = randomUUID(), signalId = randomUUID();
const input = { node, mediaId, key: "ChannelUp" };
const channel = { id: randomUUID(), name: "Forecast", number: 22 };
const screen = { node, nodeId, mediaId, generation: 1 };
const ack = { id: signalId, result: "accepted", status: { channelId: channel.id } };
const opening = { ...screen, delivery: "accepted", signalId, ack, causedBy: signalId, seq: 1, state: { state: "opening", channel } };
const playing = { ...opening, seq: 2, state: { state: "playing", channel, program: "Today" } };

it("pins the first resolved channel, generation and cause across the playback wait", async () => {
  const other = { ...channel, id: randomUUID() };
  for (const update of [
    { causedBy: undefined }, { causedBy: randomUUID() }, { generation: 2 }, { nodeId: randomUUID() },
    { mediaId: randomUUID() }, { signalId: randomUUID() }, { ack: { ...ack, id: randomUUID() } },
    { delivery: "superseded" }, { delivery: "expired" }, { delivery: "ignored" },
    { state: { state: "guide" } }, { state: { state: "playing", channel: other } },
    { state: { state: "playing", channel: other }, ack: { ...ack, status: { channelId: other.id } } },
  ]) {
    const call = vi.fn().mockResolvedValueOnce(opening).mockResolvedValueOnce({ ...playing, ...update });
    expect(await controlGuide(call, input, signalId)).toMatchObject({ confirmed: false, state: "error" });
  }
  const explicit = { node, mediaId, key: "ChannelNumber:22", channelId: other.id };
  expect(await controlGuide(async () => playing, explicit, signalId)).toMatchObject({ confirmed: false, state: "error" });
  expect(await controlGuide(async () => ({ ...playing, delivery: "pending" }), input, signalId)).toEqual({ node, nodeId, confirmed: false, state: "pending" });
  expect(await controlGuide(async () => opening, input, signalId)).toEqual({ node, nodeId, confirmed: false, ...opening.state });
  expect(await controlGuide(async () => ({ ...screen, signalId, delivery: "pending" }), input, signalId)).toMatchObject({ confirmed: false, state: "pending" });
  expect(await controlGuide(async () => ({ ...screen, signalId, delivery: "accepted", ack }), input, signalId)).toMatchObject({ confirmed: false, state: "error" });
  const guide = { ...playing, state: { state: "guide" }, ack: { ...ack, status: { guide: true } } };
  expect(await controlGuide(async () => guide, { ...input, key: "Guide" }, signalId)).toEqual({ node, nodeId, confirmed: true, state: "guide" });
});

it("reports an old guide's same-channel receipt without confirming the sender caused playback", async () => {
  const legacy = { ...ack, status: { ...ack.status, legacy: true } };
  for (const snapshot of [opening, playing]) {
    const reply = { ...snapshot, ack: legacy, causedBy: undefined };
    expect(await controlGuide(async () => reply, input, signalId)).toMatchObject({
      confirmed: false, state: snapshot.state.state, channel, message: expect.stringContaining("now_playing"),
    });
    expect(await controlGuide(async () => reply, { node, mediaId }, signalId)).toMatchObject({
      confirmed: snapshot.state.state === "playing", state: snapshot.state.state,
    });
  }
});

it("reports actual phone playback without a cause but not stale, malformed or other-program state", async () => {
  const now = (reply: object) => controlGuide(async () => ({ ...screen, delivery: "unknown", ...reply }), { node, mediaId }, signalId);
  expect(await now({ seq: 1, state: playing.state })).toEqual({ node, nodeId, confirmed: true, ...playing.state });
  const cut = { ...playing.state, programId: `${randomUUID()}:3`, mediaId: randomUUID(), resumeLabel: "22 Forecast" };
  expect(await now({ seq: 2, state: cut })).toEqual({ node, nodeId, confirmed: true, ...cut });
  expect(await now({ seq: 3, state: { state: "guide", mediaId: cut.mediaId } })).toMatchObject({ confirmed: false, state: "unknown" });
  expect(await now({})).toMatchObject({ confirmed: false, state: "unknown" });
  expect(await now({ seq: 1, state: { state: "playing" } })).toMatchObject({ confirmed: false, state: "unknown" });
  expect(await now({ mediaId: randomUUID(), seq: 1, state: playing.state })).toEqual({ node, nodeId, confirmed: false, state: "not_assigned" });
});

it("re-discovers control on upgrade, signs each call and never retries a refused signal as a legacy key", async () => {
  const temp = mkdtempSync(join(tmpdir(), "cable-bridge-"));
  const caFile = join(temp, "cert.pem"), keyFile = join(temp, "key.pem");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const bearer = randomBytes(32).toString("base64url");
  const actor = { id: "member", name: "Member", organizer: false, via: "direct", correlation: signalId };
  const calls: { name: string; args: Record<string, unknown>; claims: Record<string, unknown>; valid: boolean }[] = [];
  let upgraded = false, limited = false;
  let importError = "";
  const warning = "Site blocked the import check (HTTP 403). Added as a web page.";
  try {
    execFileSync("openssl", ["req", "-x509", "-nodes", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-keyout", keyFile, "-out", caFile, "-subj", "/CN=control.test", "-addext", "subjectAltName=DNS:control.test"], { stdio: "ignore" });
    const server = createServer({ key: readFileSync(keyFile), cert: readFileSync(caFile) }, async (req, res) => {
      if (req.method !== "POST" || req.headers.authorization !== `Bearer ${bearer}`) return res.writeHead(405).end();
      const { id, method, params } = await json(req) as { id: number; method: string; params: Record<string, unknown> };
      if (method === "notifications/initialized") return res.writeHead(202).end();
      let result: object;
      if (method === "initialize") result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "control", version: "test" } };
      else if (method === "tools/list") {
        const names = params.cursor ? ["node_signal", "get_program_state"] : ["cable_tune", "cable_now_playing"];
        result = { tools: names.map(name => ({ name, inputSchema: { type: "object" } })), nextCursor: upgraded && !params.cursor ? "more" : undefined };
      } else {
        const name = String(params.name), args = params.arguments as Record<string, unknown>;
        const [encoded, signature] = String(req.headers["x-mcp-delegation"]).split(".");
        const claims = JSON.parse(Buffer.from(encoded!, "base64url").toString());
        const valid = verify(null, Buffer.from(encoded!), publicKey, Buffer.from(signature!, "base64url")) &&
          claims.hash === createHash("sha256").update(JSON.stringify(args)).digest("hex");
        calls.push({ name, args, claims, valid });
        const data = name === "node_signal" ? opening : name === "get_program_state" ? playing : { node, nodeId, state: "guide", confirmed: true };
        result = name === "import_media"
          ? { isError: !!importError, content: [{ type: "text", text: importError || JSON.stringify({ id: mediaId, warning }) }] }
          : { isError: limited, content: [{ type: "text", text: limited ? "Too Many Requests" : JSON.stringify(data) }] };
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const url = `https://control.test:${(server.address() as AddressInfo).port}/mcp`;
      const client = controlClient(JSON.stringify({ url, issuer: "cable", caFile, bearer,
        privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url") }));
      const run = (args: { node: string; mediaId: string; key?: string }) => client.controlScreen(actor, args, AbortSignal.timeout(3000));
      expect(await run(input)).toMatchObject({ confirmed: true, state: "guide" });
      upgraded = true;
      expect(await run(input)).toEqual({ node, nodeId, confirmed: true, ...playing.state });
      expect(await run({ node, mediaId })).toEqual({ node, nodeId, confirmed: true, ...playing.state });
      limited = true;
      await expect(run(input)).rejects.toThrow("Too many channel changes");
      expect(calls.map(c => c.name)).toEqual(["cable_tune", "node_signal", "get_program_state", "get_program_state", "node_signal"]);
      expect(calls[1]!.args).toEqual({ node, type: "cable.tune.v1", ensureMediaId: mediaId, requestId: signalId, payload: { key: "ChannelUp" } });
      expect(calls[2]!.args).toMatchObject({ node: nodeId, signalId, expectedMediaId: mediaId, afterSeq: 1 });
      expect(calls[2]!.args.waitMs).toBeLessThanOrEqual(6000);
      expect(calls[3]!.args).toEqual({ node, expectedMediaId: mediaId });
      const source = "https://site.example.org/page", origin = "https://guide.example.org:8471";
      await expect(client.importMedia(actor, source, origin, AbortSignal.timeout(3000))).resolves.toEqual({ id: mediaId, warning });
      expect(calls.at(-1)).toMatchObject({ name: "import_media", args: { url: source, frameOrigin: origin } });
      importError = "Site refused embedding (HTTP 403; X-Frame-Options: SAMEORIGIN). Use the site's embed URL.";
      await expect(client.importMedia(actor, source, origin, AbortSignal.timeout(3000))).rejects.toMatchObject({ field: "webUrl", reason: importError });
      for (const call of calls) {
        expect(call.valid).toBe(true);
        expect(call.claims).toMatchObject({ op: call.name, sub: actor.id, name: actor.name, role: "member", via: "service:cable", aud: url });
      }
      expect(new Set(calls.map(c => c.claims.jti)).size).toBe(calls.length);
    } finally { server.close(); server.closeAllConnections(); }
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
