import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.ts";
import { parseAccess } from "./access.ts";
import { CuelightClient } from "./cuelight.ts";
import type { ImportMedia } from "./control-import.ts";
import { parseChannelInput, parseDeploymentInput } from "./domain.ts";
import { buildPresentation } from "./presentation.ts";
import { Store } from "./store.ts";

const hash = (key: string) => createHash("sha256").update(key).digest("hex");
const keys = generateKeyPairSync("ed25519");
const stores: Store[] = [];
afterEach(() => { vi.useRealTimers(); for (const s of stores.splice(0)) s.close(); });
function harness(importMedia?: ImportMedia) {
  const store = new Store(":memory:");
  stores.push(store);
  const deployment = store.createDeployment(parseDeploymentInput({ name: "Mars Cable", timezone: "America/Los_Angeles" }));
  const other = store.createDeployment(parseDeploymentInput({ name: "Other", timezone: "UTC" }));
  const scopes = ["read", "channels", "lineup", "delete", "audit"];
  const issuer = "https://example.org";
  const audience = "http://127.0.0.1:4190/mcp";
  const access = parseAccess(JSON.stringify({ editor: hash("editor"), scheduler: { sha256: hash("scheduler"), deployment: deployment.id }, grants: [
    ...["alice", "bob", "admin"].map(sub => ({ deployment: deployment.id, scopes, sha256: hash(sub), maxRole: "organizer",
      principal: { sub, name: sub, role: sub === "admin" ? "organizer" : "member" } })),
    { deployment: deployment.id, scopes: ["read", "channels"], sha256: hash("gateway"), principal: { issuer, audience,
      publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url") } },
  ] }));
  access.importMedia = importMedia;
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
  it("imports under the contributor, never the channel owner, and rejects stale writes before import", async () => {
    const id = randomUUID();
    const importer = vi.fn<ImportMedia>().mockResolvedValue(id);
    const { rpc } = harness(importer);
    const { channelId } = await rpc("alice", "channel_create", { name: "Videos" });
    const source = { channelId, version: 1, webUrl: "https://example.org/show.mp4" };
    expect(await rpc("bob", "lineup_add", source)).toMatchObject({ version: 2, lineup: [{ mediaId: id, title: "Clip" }] });
    expect(await rpc("bob", "lineup_add", source)).toHaveProperty("error");
    expect(importer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: JSON.stringify(["local", "bob"]), name: "bob" }),
      source.webUrl, expect.any(AbortSignal));
    importer.mockRejectedValueOnce(new Error("private cause"));
    expect(await rpc("bob", "lineup_add", { ...source, version: 2 })).toMatchObject({ error: expect.stringMatching(/could not import/) });
    expect((await rpc("bob", "channels", { channelId })).channels[0].version).toBe(2);
  });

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

  it("does not treat the reverse proxy as an internal scheduler", async () => {
    const { app, store, deployment } = harness();
    const channel = store.createChannel(deployment.id, parseChannelInput({ name: "Slot", number: 1 }));
    const path = `/api/channels/${channel.id}/blocks`;
    const body = JSON.stringify({ title: "Legacy", mediaId: randomUUID(), startsAt: "2025-01-01T00:00:00Z", endsAt: "2025-01-01T00:30:00Z" });
    const call = (token: string, headers = {}) => app.request(path, { method: "POST", body, headers: { Authorization: `Bearer ${token}`, ...headers } },
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
    const proxy = { "X-Forwarded-For": "127.0.0.1", "X-Forwarded-Proto": "https" };
    expect((await call("scheduler", proxy)).status).toBe(401);
    expect((await call("editor", { ...proxy, Origin: "https://cable.example.org" })).status).toBe(201);
    const [block] = store.listBlocks(channel.id);
    const del = await app.request(`/api/blocks/${block!.id}`, { method: "DELETE", headers: { Authorization: "Bearer scheduler", "If-Match": '"v1"' } },
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
    expect(del.status).toBe(403);
  });

  it("logs attempted targets, not descriptions, and rolls back changes if auditing fails", async () => {
    const { store, rpc } = harness();
    const { channelId } = await rpc("alice", "channel_create", { name: "Secret title", description: "Private text" });
    await rpc("bob", "channel_retire", { channelId, version: 1 });
    await rpc("alice", "channel_update", { channelId, version: 99, name: "Wrong" });
    const { events } = await rpc("admin", "channel_audit", { channelId });
    expect(events).toMatchObject([{ outcome: "failed", attempted_version: 99 }, { outcome: "denied", attempted_version: 1 }, { outcome: "ok" }]);
    store.db.exec(`CREATE TRIGGER fail BEFORE INSERT ON cable_audit WHEN NEW.outcome='ok' BEGIN SELECT RAISE(ABORT, 'failed'); END`);
    expect(await rpc("alice", "channel_update", { channelId, version: 1, name: "Updated" })).toHaveProperty("error");
    expect(store.channel(channelId).name).toBe("Secret title");
    expect(store.db.prepare("SELECT * FROM channel_revisions").all()).toEqual([]);
    store.db.exec("DROP TRIGGER fail");
    expect(await rpc("alice", "channel_update", { channelId, version: 1, name: "Updated" })).toMatchObject({ version: 2 });
    expect(store.db.prepare("SELECT snapshot FROM channel_revisions").get()?.snapshot).toContain("Private text");
    expect(JSON.stringify(store.db.prepare("SELECT * FROM cable_audit").all())).not.toMatch(/Private text|Secret title/);
  });

  it("does not infer legacy owners, cascade other contributions or let a member clear the guide", async () => {
    const { store, deployment, rpc } = harness();
    const legacy = store.createChannel(deployment.id, parseChannelInput({ name: "Legacy", number: 1 }));
    expect(await rpc("alice", "channel_retire", { channelId: legacy.id, version: 1 })).toHaveProperty("error");
    expect(await rpc("admin", "channel_retire", { channelId: legacy.id, version: 1 })).toMatchObject({ retired: true });
    const { channelId } = await rpc("alice", "channel_create", { name: "Together" });
    await rpc("bob", "lineup_add", { channelId, version: 1, mediaId: randomUUID() });
    await rpc("alice", "channel_retire", { channelId, version: 2 });
    expect(await rpc("alice", "channel_delete", { channelId, version: 3 })).toHaveProperty("error");
    for (let i = 1; i <= 5; i++) {
      const created = await rpc("alice", "channel_create", { name: `Show ${i}` });
      const result = await rpc("alice", "channel_retire", { channelId: created.channelId, version: 1 });
      if (i === 5) expect(result).toHaveProperty("error");
      else expect(result.retired).toBe(true);
    }
  });

  it("preserves mid-cycle programming on append and reports a clipped, padded legacy transition", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-02T00:01:00Z"));
    const { rpc, store } = harness();
    const { channelId } = await rpc("alice", "channel_create", { name: "Loop" });
    const add = (title: string, version: number) => rpc("bob", "lineup_add", { channelId, title, version, mediaId: randomUUID() });
    await add("First", 1);
    await add("Second", 2);
    vi.setSystemTime(new Date("2026-01-02T03:35:00Z"));
    expect((await add("Third", 3)).now.title).toBe("Second");
    for (const [start, end] of [[30, 40], [55, 59]] as const) {
      store.createBlock(channelId, { title: "Event", mediaId: randomUUID(), startsAt: `2026-01-02T03:${start}:00Z`, endsAt: `2026-01-02T03:${end}:00Z`, padding: { intervalMinutes: 30 } });
    }
    vi.setSystemTime(new Date("2026-01-02T03:52:00Z"));
    const row = (await rpc("alice", "channels", { channelId })).channels[0];
    expect(row.now).toMatchObject({ title: "Station slate", endsAt: "2026-01-02T03:55:00.000Z" });
    expect(row.rotationStartsAt).toBe("2026-01-02T04:00:00.000Z");
  });

  it("clips old padding against earlier slots just like the guide", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-02T00:02:00Z"));
    const { rpc, store, catalog, deployment } = harness();
    const { channelId } = await rpc("alice", "channel_create", { name: "Signal" });
    await rpc("alice", "lineup_add", { channelId, version: 1, mediaId: randomUUID() });
    store.createBlock(channelId, { title: "Booked", mediaId: randomUUID(), startsAt: "2026-01-02T00:00:00Z",
      endsAt: "2026-01-02T00:15:00Z", padding: { intervalMinutes: 120 } });
    store.createBlock(channelId, { title: "Booked", mediaId: randomUUID(), startsAt: "2026-01-02T01:15:00Z", endsAt: "2026-01-02T01:30:00Z" });
    vi.setSystemTime(new Date("2026-01-02T01:05:00Z"));
    const guide = await buildPresentation(store, catalog, deployment.id);
    const next = guide.occurrences.find(p => Date.parse(p.endsAt) > Date.now());
    expect(next?.startsAt).toBe("2026-01-02T01:15:00.000Z");
    const row = (await rpc("bob", "channels", { channelId })).channels[0];
    expect(row.now).toBeNull();
    expect(row.next).toMatchObject({ title: "Booked", startsAt: next?.startsAt });
  });

  it("keeps independently validated attempt fields without claiming an unverified identity", async () => {
    const { store, rpc } = harness();
    const { channelId } = await rpc("alice", "channel_create", { name: "Signal" });
    await rpc("alice", "channel_retire", { channelId, version: 0 });
    await rpc("alice", "channel_retire", { channelId: "bad", version: 5 });
    await rpc("gateway", "channel_update", { channelId, version: 1, name: "Imposter" });
    expect(store.db.prepare("SELECT resource,attempted_version,actor,outcome FROM cable_audit WHERE outcome!='ok' ORDER BY id").all()).toMatchObject([
      { resource: channelId, attempted_version: null, outcome: "failed" },
      { resource: null, attempted_version: 5, outcome: "failed" },
      { resource: channelId, attempted_version: 1, actor: null, outcome: "denied" },
    ]);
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
    const start = Date.parse(sorted.rotationStartsAt) + 8 * 86400_000;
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
