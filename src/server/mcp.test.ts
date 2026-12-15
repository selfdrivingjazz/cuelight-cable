import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { parseAccess } from "./access.ts";
import { CuelightClient } from "./cuelight.ts";
import { parseChannelInput, parseDeploymentInput } from "./domain.ts";
import { buildPresentation } from "./presentation.ts";
import { Store } from "./store.ts";

const hash = (key: string) => createHash("sha256").update(key).digest("hex");
const keys = generateKeyPairSync("ed25519");
const stores: Store[] = [];
afterEach(() => { for (const s of stores.splice(0)) s.close(); });
function harness() {
  const store = new Store(":memory:");
  stores.push(store);
  const deployment = store.createDeployment(parseDeploymentInput({ name: "Mars Cable", timezone: "America/Los_Angeles" }));
  const other = store.createDeployment(parseDeploymentInput({ name: "Other", timezone: "UTC" }));
  const scopes = ["read", "channels", "lineup", "delete", "audit"];
  const issuer = "https://example.org";
  const audience = "http://127.0.0.1:4190/mcp";
  const access = parseAccess(JSON.stringify({ editor: hash("editor"), grants: [
    ...["alice", "bob", "admin"].map(sub => ({ deployment: deployment.id, scopes, sha256: hash(sub), maxRole: "organizer",
      principal: { sub, name: sub, role: sub === "admin" ? "organizer" : "member" } })),
    { deployment: deployment.id, scopes: ["read", "channels"], sha256: hash("gateway"), principal: { issuer, audience,
      publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url") } },
  ] }));
  const cuelight = new CuelightClient({ url: "http://localhost", token: "unused" });
  const catalog = { media: async (id: string) => ({ id, kind: "file" as const, title: "Clip", durationSeconds: 600,
    tags: [], appAccess: false, version: 1, createdBy: "a", updatedBy: "a", createdAt: "", updatedAt: "", assetId: id,
    artifact: { digest: "a", size: 5, mediaType: "video/mp4", state: "ready" as const } }), playlist: async () => undefined };
  const app = createApp({ store, access, cuelight, catalog, publicUrl: "https://cable.example.org" });
  async function rpc(token: string, name: string, args = {}, proof?: string) {
    const response = await app.request("/mcp", { method: "POST", headers: { Authorization: `Bearer ${token}`,
      "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(proof && { "X-MCP-Delegation": proof }) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: name ? "tools/call" : "tools/list", params: name ? { name, arguments: args } : {} }) });
    if (!response.ok) return { status: response.status };
    const { result } = JSON.parse(await response.text());
    return result.isError ? { error: result.content[0].text } : result.structuredContent ?? result;
  }
  return { app, store, deployment, other, issuer, audience, catalog, rpc };
}

describe("Cable MCP", () => {
  it("isolates editor credentials, deployments and destructive operations", async () => {
    const { app, store, rpc, deployment, other } = harness();
    const path = `/api/deployments/${deployment.id}/channels`;
    for (const token of ["", "alice", "gateway"]) {
      expect((await app.request(path, { method: "POST", headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    }
    expect((await app.request(path, { method: "POST", headers: { Authorization: "Bearer editor", Origin: "https://other.example.org" } })).status).toBe(403);
    expect((await app.request(path, { method: "POST", headers: { Authorization: "Bearer editor" }, body: JSON.stringify({ number: 2, name: "Local" }) })).status).toBe(201);
    expect(await rpc("editor", "")).toEqual({ status: 401 });
    const outside = store.createChannel(other.id, parseChannelInput({ number: 3, name: "Elsewhere" }));
    expect(await rpc("admin", "channel_update", { channelId: outside.id, version: 1, name: "No" })).toHaveProperty("error");
    const created = await rpc("alice", "channel_create", { name: "News" });
    expect(created).toMatchObject({ number: 3, version: 1, now: null });
    expect(await rpc("alice", "channel_create", { name: " NEWS " })).toHaveProperty("error");
    const id = { channelId: created.channelId };
    expect(await rpc("bob", "channel_update", { ...id, version: 1, name: "Shared" })).toMatchObject({ name: "Shared", version: 2 });
    expect(await rpc("bob", "channel_retire", { ...id, version: 2 })).toHaveProperty("error");
    expect(await rpc("alice", "channel_retire", { ...id, version: 1 })).toHaveProperty("error");
    expect(await rpc("alice", "channel_retire", { ...id, version: 2 })).toMatchObject({ retired: true });
    expect(await rpc("bob", "channel_delete", { ...id, version: 3 })).toHaveProperty("error");
    expect(await rpc("admin", "channel_retire", { ...id, version: 3, restore: true })).toMatchObject({ retired: false });
    await rpc("alice", "channel_retire", { ...id, version: 4 });
    expect(await rpc("alice", "channel_delete", { ...id, version: 5 })).toMatchObject({ deleted: id.channelId });
    expect((await rpc("admin", "channel_audit", id)).events[0]).toMatchObject({ operation: "channel_delete", previous_version: 5 });
    expect(store.listChannels(deployment.id).map(c => c.name)).toEqual(["Local"]);
  });

  it("binds signed delegations to tool, arguments, audience, lifetime and nonce", async () => {
    const { rpc, issuer, audience } = harness();
    const args = { name: "Signal" };
    const iat = Math.floor(Date.now() / 1000);
    const op = "channel_create";
    const proof = (overrides = {}) => {
      const encoded = Buffer.from(JSON.stringify({ type: "mcp-delegation-v1", sub: "a", name: "Alice", role: "member", via: "test",
        iss: issuer, aud: audience, hash: hash(JSON.stringify(args)), jti: randomUUID(), iat, exp: iat + 45, op, ...overrides })).toString("base64url");
      return `${encoded}.${sign(null, Buffer.from(encoded), keys.privateKey).toString("base64url")}`;
    };
    for (const invalid of [undefined, proof({ op: "channels" }), proof({ hash: hash("x") }), proof({ aud: issuer }), proof({ exp: iat - 1 })]) {
      expect(await rpc("gateway", op, args, invalid)).toEqual({ error: "Permission denied" });
    }
    const valid = proof();
    expect(await rpc("gateway", op, args, valid)).toMatchObject({ name: "Signal" });
    expect(await rpc("gateway", op, args, valid)).toEqual({ error: "Permission denied" });
  });

  it("keeps ordered recurring slots on air past a week and respects editor bookings", async () => {
    const { rpc, deployment, store, catalog } = harness();
    const { channelId } = await rpc("alice", "channel_create", { name: "Loop" });
    const a = await rpc("alice", "lineup_add", { channelId, version: 1, title: "One", mediaId: randomUUID() });
    const b = await rpc("bob", "lineup_add", { channelId, version: 2, title: "Two", mediaId: randomUUID() });
    const order = [b.lineup[1].id, a.lineup[0].id];
    expect(await rpc("bob", "lineup_reorder", { channelId, version: 3, order: order.slice(1) })).toHaveProperty("error");
    const sorted = await rpc("bob", "lineup_reorder", { channelId, version: 3, order });
    expect(sorted.now.title).toBe("Two");
    const start = Date.parse(sorted.now.startsAt) + 8 * 86400_000;
    expect(start % 1800000).toBe(0);
    store.createBlock(channelId, { title: "Special", startsAt: new Date(start).toISOString(), endsAt: new Date(start + 1800000).toISOString(), mediaId: randomUUID() });
    const guide = await buildPresentation(store, catalog, deployment.id, new Date(start));
    expect(guide.blocks.filter(b => Date.parse(b.startsAt) >= start).slice(0, 3).map(b => b.title)).toEqual(["Special", "One", "Two"]);
    expect(guide.occurrences.some(p => p.title === "Two" && Date.parse(p.startsAt) === start + 3600000)).toBe(true);
    await rpc("alice", "channel_retire", { channelId, version: 4 });
    expect(await rpc("alice", "channel_delete", { channelId, version: 5 })).toHaveProperty("error");
    expect(await rpc("admin", "channel_delete", { channelId, version: 5 })).toEqual({ deleted: channelId });
  });
});
