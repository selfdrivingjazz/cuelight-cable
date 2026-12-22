import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.ts";
import { parseAccess } from "./access.ts";
import { CuelightClient, type CuelightCatalog } from "./cuelight.ts";
import type { ControlScreen, ImportMedia } from "./control-import.ts";
import { parseChannelInput, parseDeploymentInput, ValidationError } from "./domain.ts";
import { buildPresentation } from "./presentation.ts";
import { Store } from "./store.ts";

const hash = (key: string) => createHash("sha256").update(key).digest("hex");
const keys = generateKeyPairSync("ed25519");
const stores: Store[] = [];
afterEach(() => { vi.useRealTimers(); for (const s of stores.splice(0)) s.close(); });
function harness(importMedia?: ImportMedia, controlScreen?: ControlScreen) {
  const store = new Store(":memory:");
  stores.push(store);
  const deployment = store.createDeployment(parseDeploymentInput({ name: "Mars Cable", timezone: "America/Los_Angeles" }));
  const other = store.createDeployment(parseDeploymentInput({ name: "Other", timezone: "UTC" }));
  const scopes = ["read", "channels", "lineup", "delete", "audit", "schedule", "appearance", "library", "publish", "screens", "deployments", "tune"];
  const issuer = "https://example.org";
  const audience = "http://127.0.0.1:4190/mcp";
  const access = parseAccess(JSON.stringify({ editor: hash("editor"), scheduler: { sha256: hash("scheduler"), deployment: deployment.id }, grants: [
    ...["alice", "bob", "admin"].map(sub => ({ deployment: deployment.id, scopes, sha256: hash(sub), maxRole: "organizer",
      principal: { sub, name: sub, role: sub === "admin" ? "organizer" : "member" } })),
    { deployment: deployment.id, scopes: ["schedule"], sha256: hash("author"), principal: { sub: "author", name: "Author", role: "organizer" } },
    { deployment: deployment.id, scopes, sha256: hash("organizer-mount"), principal: { issuer, audience, kioskSubject: "kiosk:lobby",
      publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url") }, maxRole: "organizer" },
    { deployment: deployment.id, scopes: ["read", "channels"], sha256: hash("gateway"), principal: { issuer, audience,
      publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url") } },
  ] }));
  access.importMedia = importMedia;
  access.controlScreen = controlScreen;
  const cuelight = new CuelightClient({ url: "http://localhost", token: "unused" });
  const catalog: CuelightCatalog = { media: async (id: string) => ({ id, kind: "file" as const, title: "Clip", durationSeconds: 600,
    tags: [], appAccess: false, version: 1, createdBy: "a", updatedBy: "a", createdAt: "", updatedAt: "", assetId: id,
    artifact: { digest: "a", size: 5, mediaType: "video/mp4", state: "ready" as const } }), playlist: async () => undefined };
  const app = createApp({ store, access, cuelight, catalog, publicUrl: "https://cable.example.org" });
  async function rpc(token: string, name: string, args = {}, proof?: string) {
    const response = await app.request("/mcp", { method: "POST", headers: { Authorization: `Bearer ${token}`,
      "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(proof && { "X-MCP-Delegation": proof }) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: name ? "tools/call" : "tools/list", params: name ? { name, arguments: args } : args }) });
    if (!response.ok) return { status: response.status };
    const { result } = JSON.parse(await response.text());
    return result.isError ? { error: result.content[0].text } : result.structuredContent ?? result;
  }
  return { app, store, deployment, other, issuer, audience, catalog, cuelight, rpc };
}

describe("Cable MCP", () => {
  it("resolves enabled channels before sending an attributed, deployment-bound screen command", async () => {
    const node = "Room", nodeId = randomUUID(), mediaId = randomUUID();
    const send = vi.fn<ControlScreen>().mockResolvedValue({ node, nodeId, state: "guide", confirmed: true });
    const { store, deployment, rpc } = harness(undefined, send);
    store.setDeploymentCuelightMedia(deployment.id, mediaId);
    const { channelId } = await rpc("alice", "channel_create", { name: "DooM tv", number: 66 });
    const input = { node, channel: " DOOM  TV " };
    expect(await rpc("author", "tune", input)).toHaveProperty("error");
    for (const args of [{ node }, { node, channel: 999 }, { ...input, direction: "up" }, { ...input, mediaId }]) {
      expect(await rpc("bob", "tune", args)).toHaveProperty("error");
    }
    expect(send).not.toHaveBeenCalled();
    for (const channel of [input.channel, 66, "66"]) {
      await rpc("bob", "tune", { node, channel });
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ name: "bob" }), { node, mediaId, key: "ChannelNumber:66", channelId }, expect.any(AbortSignal));
    }
    expect(store.db.prepare("SELECT actor,parent FROM cable_audit WHERE resource=? AND operation='tune' LIMIT 1").get(nodeId))
      .toMatchObject({ actor: JSON.stringify(["local", "bob"]), parent: channelId });
    for (const [direction, key] of Object.entries({ up: "ChannelUp", down: "ChannelDown", guide: "Guide" })) {
      await rpc("bob", "tune", { node, direction });
      expect(send).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ node, mediaId, key }), expect.anything());
    }
    send.mockResolvedValue({ node, nodeId, state: "unsupported", confirmed: false });
    expect(await rpc("bob", "now_playing", { node })).toMatchObject({ confirmed: false, message: expect.stringContaining("too old") });
    await rpc("alice", "channel_retire", { channelId, version: 1 });
    expect(await rpc("bob", "tune", input)).toHaveProperty("error");
  });
  it("intersects scope, direct role, and delegated requester role on every page and call", async () => {
    const { rpc, issuer, audience, store, deployment } = harness();
    async function names(token: string) {
      const names: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await rpc(token, "", { cursor });
        for (const tool of page.tools) names.push(tool.name);
        cursor = page.nextCursor;
      } while (cursor);
      return names;
    }
    expect(await names("author")).toEqual(["block_create", "block_update", "program_create", "program_update"]);
    expect(await rpc("author", "channels")).toEqual({ error: "Permission denied" });
    const member = await names("alice");
    expect(member).toContain("screen_update");
    for (const name of ["deployment_create", "guide_publish", "channel_audit"]) expect(member).not.toContain(name);
    const gateway = await names("organizer-mount");
    expect(gateway).toContain("guide_publish");
    expect(gateway).not.toContain("deployment_create");
    const iat = Math.floor(Date.now() / 1000);
    async function signed(op: string, args: object, role = "member") {
      const token = Buffer.from(JSON.stringify({ type: "mcp-delegation-v1", sub: "member", name: "Member", role,
        via: "test", iss: issuer, aud: audience, hash: hash(JSON.stringify(args)), jti: randomUUID(), iat, exp: iat + 45, op })).toString("base64url");
      return rpc("organizer-mount", op, args, `${token}.${sign(null, Buffer.from(token), keys.privateKey).toString("base64url")}`);
    }
    expect(await signed("skins", {})).toEqual(await rpc("alice", "skins"));
    expect(await signed("guide_publish", {})).toEqual({ error: "Permission denied" });
    expect(await signed("deployment_create", { name: "New", timezone: "UTC" }, "organizer")).toHaveProperty("error");
    expect(await signed("deployment_update", { version: 1, fit: "black" })).toMatchObject({ version: 2 });
    const history = await signed("channel_audit", {}, "organizer");
    expect(history.events[0]).toMatchObject({ actor: JSON.stringify([issuer, "member"]), resource: deployment.id, previous_version: 1, version: 2 });
    expect(store.listDeployments()).toHaveLength(2);
  });

  it("exposes exactly the Cable tools in the deployed Chiba kiosk guard", async () => {
    const { rpc } = harness();
    const eligible: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await rpc("organizer-mount", "", { cursor });
      for (const tool of page.tools) if (tool._meta?.["mcp/kiosk"]) eligible.push(`mars__cable__${tool.name}`);
      cursor = page.nextCursor;
    } while (cursor);
    // chiba/discord-guard/kiosk.js also mounts list_nodes and clear_override
    // directly from Control, not from Cable.
    expect(eligible.sort()).toEqual([
      "mars__cable__channels", "mars__cable__channel_create", "mars__cable__lineup_add",
      "mars__cable__lineup_reorder", "mars__cable__tune", "mars__cable__now_playing",
    ].sort());
  });

  it("permits signed kiosk lineup and screen operations, but not destructive changes even on its own channel", async () => {
    const node = "Lobby", nodeId = randomUUID();
    const send = vi.fn<ControlScreen>().mockResolvedValue({ node, nodeId, state: "guide", confirmed: true });
    const imported = vi.fn<ImportMedia>().mockResolvedValue({ id: randomUUID() });
    const { rpc, issuer, audience, store, deployment } = harness(imported, send);
    store.setDeploymentCuelightMedia(deployment.id, randomUUID());
    const sub = "kiosk:lobby", via = "service:bridge";
    const call = (op: string, args: object, role = "kiosk", subject = sub) => {
      const iat = Math.floor(Date.now() / 1000);
      const token = Buffer.from(JSON.stringify({ type: "mcp-delegation-v1", sub: subject, name: subject, role, via,
        iss: issuer, aud: audience, hash: hash(JSON.stringify(args)), jti: randomUUID(), iat, exp: iat + 45, op })).toString("base64url");
      return rpc("organizer-mount", op, args, `${token}.${sign(null, Buffer.from(token), keys.privateKey).toString("base64url")}`);
    };
    const denied = { error: "Permission denied" };
    expect(await call("channel_create", { name: "Hidden", standby: true })).toEqual(denied);
    const { channelId } = await call("channel_create", { name: "New show" });
    const first = await call("lineup_add", { channelId, version: 1, webUrl: "https://example.org/movie" });
    expect(imported.mock.calls[0]?.[0].kioskSubject).toBe(sub);
    const second = await call("lineup_add", { channelId, version: 2, mediaId: randomUUID() });
    const itemId = first.lineup[0].id;
    const order = [second.lineup[1].id, itemId];
    expect(await call("lineup_reorder", { channelId, version: 3, order })).toMatchObject({ version: 4 });
    expect((await call("channels", { channelId })).channels[0]).toMatchObject({
      name: "New show", lineup: order.map(id => ({ id })),
    });
    const tune = { node, channel: "New show" };
    expect(await call("tune", tune, "kiosk", "kiosk:other")).toEqual(denied);
    expect(await call("tune", tune, "organizer")).toEqual(denied);
    expect(await call("tune", tune)).toMatchObject({ nodeId, confirmed: true });
    expect(await call("now_playing", { node })).toMatchObject({ nodeId, confirmed: true });
    expect(send.mock.calls.map(([actor]) => actor.kioskSubject)).toEqual([sub, sub]);
    const target = { channelId, version: 4 };
    for (const op of ["channel_retire", "channel_delete", "lineup_remove", "channel_update", "guide_publish"]) {
      expect(await call(op, op === "lineup_remove" ? { ...target, itemId } : target)).toEqual(denied);
    }
    expect(store.channel(channelId)).toMatchObject({ version: 4, enabled: true });
    const audit = store.db.prepare("SELECT operation,outcome FROM cable_audit WHERE actor=? ORDER BY id").all(JSON.stringify([issuer, sub]));
    expect(audit.filter(row => row.outcome === "ok").map(row => row.operation)).toEqual(
      ["channel_create", "lineup_add", "lineup_add", "lineup_reorder", "channels", "tune", "now_playing"]);
    expect(audit.filter(row => row.outcome === "denied")).toHaveLength(6);
  });
  it("binds block and program writes to the real parent, shares ETags and rolls back the entire audit transaction", async () => {
    const { rpc, store, other, app } = harness();
    const { channelId } = await rpc("alice", "channel_create", { name: "Cable" });
    const outside = store.createChannel(other.id, parseChannelInput({ number: 1, name: "Elsewhere" }));
    const body = { mediaId: randomUUID(), startsAt: "2026-12-01T01:00:00Z", endsAt: "2026-12-01T01:30:00Z", title: "Title" };
    const foreign = store.createBlock(outside.id, body);
    for (const name of ["block_get", "block_delete", "block_update"]) {
      const args = { blockId: foreign.id, ...(name !== "block_get" && { version: 1 }), ...(name === "block_update" && { block: body }) };
      expect(await rpc("admin", name, args)).toHaveProperty("error");
    }
    expect(await rpc("bob", "blocks", { channelId: outside.id })).toHaveProperty("error");
    expect(store.block(foreign.id).version).toBe(1);
    for (const kind of ["block", "program"]) {
      const add = { channelId, [kind]: body };
      expect(await rpc("alice", `${kind}_create`, { ...add, channelId: outside.id })).toHaveProperty("error");
      store.db.exec(`CREATE TRIGGER reject BEFORE INSERT ON cable_audit WHEN NEW.outcome='ok' BEGIN SELECT RAISE(ABORT, 'failed'); END`);
      expect(await rpc("alice", `${kind}_create`, add)).toHaveProperty("error");
      expect((await rpc("alice", `${kind}s`, { channelId })).items).toEqual([]);
      store.db.exec("DROP TRIGGER reject");
      const { id } = await rpc("alice", `${kind}_create`, add);
      const target = { [`${kind}Id`]: id };
      const update = { ...target, version: 1, [kind]: { ...body, title: "Edited" } };
      expect(await rpc("bob", `${kind}_create`, add)).toHaveProperty("error");
      expect(await rpc("bob", `${kind}_update`, update)).toMatchObject({ id, version: 2 });
      expect(await rpc("alice", `${kind}_update`, update)).toHaveProperty("error");
      expect(await rpc("alice", `${kind}_get`, target)).toMatchObject({ title: "Edited" });
      expect((await app.request(`/api/${kind}s/${id}`)).headers.get("ETag")).toBe('"v2"');
      expect(await rpc("bob", `${kind}_delete`, { ...target, version: 2 })).toEqual({ error: "Permission denied" });
      expect(await rpc("alice", `${kind}_delete`, { ...target, version: 2 })).toEqual({ deleted: id });
      const { events } = await rpc("admin", "channel_audit", { channelId });
      expect(events[0]).toMatchObject({ resource: id, parent: channelId, previous_version: 2 });
      expect(JSON.stringify(events)).not.toContain("Edited");
      expect(store.db.prepare("SELECT snapshot FROM cable_revisions WHERE resource=? AND version=1").get(id)?.snapshot).toContain("Title");
    }
  });

  it("applies installed appearance and versioned single-screen overrides without accepting an app credential", async () => {
    const { rpc, app, store, deployment, other } = harness();
    const { items } = await rpc("alice", "skins");
    expect(items).toContainEqual(expect.objectContaining({ id: "vhs" }));
    expect(await rpc("alice", "deployment_update", { version: 1, skin: "not-installed" })).toHaveProperty("error");
    expect(await rpc("alice", "deployment_update", { version: 1, skin: { code: "script" } })).toHaveProperty("error");
    expect(await rpc("alice", "deployment_update", { version: 1, bumperPools: [] })).toEqual({ error: "Permission denied" });
    const settings = { fit: "black", banner: "off", skin: "vhs", autoScroll: false, rowsPerMinute: 2 };
    expect(await rpc("alice", "deployment_update", { version: 1, ...settings })).toMatchObject({ ...settings, version: 2 });
    expect(await rpc("bob", "deployment_update", { version: 1, skin: "classic" })).toHaveProperty("error");
    expect((await rpc("bob", "deployments")).items).toMatchObject([{ ...settings, id: deployment.id }]);
    const nodeId = randomUUID();
    const path = `/api/deployments/${deployment.id}/screens/${nodeId}`;
    expect((await app.request(path, { headers: { Authorization: "Bearer alice" } })).status).toBe(401);
    expect(await rpc("alice", "screen_update", { nodeId, version: 0, settings: { skin: "unknown" } })).toHaveProperty("error");
    expect(await rpc("alice", "screen_update", { nodeId, version: 0, settings })).toMatchObject({ version: 1, settings });
    const response = await app.request(path, { headers: { Authorization: "Bearer editor" } });
    expect(response.headers.get("ETag")).toBe('"v1"');
    expect(await response.json()).toEqual(await rpc("bob", "screen_get", { nodeId }));
    expect(store.screenOverrides(other.id, nodeId)).toEqual({});
    expect(await rpc("bob", "screen_update", { nodeId, version: 1, settings: {} })).toEqual({ nodeId, version: 2, settings: {} });
    expect(await rpc("bob", "screen_update", { nodeId, version: 0, settings })).toHaveProperty("error");
    expect((await rpc("alice", "screen_get", { nodeId })).settings).toEqual({});
  });

  it("keeps retirement and lineup removal owner-only and pages effective schedule cuts", async () => {
    const { rpc } = harness();
    const { channelId } = await rpc("alice", "channel_create", { name: "Cable" });
    const target = { channelId, version: 1 };
    for (const change of [{ standby: true }, { enabled: false }, { rotation: [] }]) {
      expect(await rpc("bob", "channel_update", { ...target, ...change })).toHaveProperty("error");
    }
    expect(await rpc("bob", "channel_standby", { ...target, standby: true })).toHaveProperty("error");
    const { lineup } = await rpc("bob", "lineup_add", { ...target, mediaId: randomUUID() });
    const a = await rpc("alice", "blocks", { channelId, limit: 1 });
    const b = await rpc("alice", "blocks", { channelId, limit: 1, offset: a.nextOffset });
    expect(a.items[0].endsAt).toBe(b.items[0].startsAt);
    expect((await rpc("alice", "blocks", { channelId, authored: "1" })).items).toEqual([]);
    const first = await rpc("alice", "presentation", { channelId, limit: 1 });
    const second = await rpc("alice", "presentation", { channelId, from: first.nextFrom, limit: 1 });
    expect(first.occurrences[0].endsAt).toBe(second.occurrences[0].startsAt);
    const remove = { channelId, version: 2, itemId: lineup[0].id };
    expect(await rpc("alice", "lineup_remove", remove)).toEqual({ error: "Permission denied" });
    expect(await rpc("bob", "lineup_remove", remove)).toMatchObject({ lineup: [], version: 3 });
    expect((await rpc("bob", "channel_get", { channelId })).recurring).toBe(false);
  });

  it("shares the same rotation, creator boundaries and ETags with the HTTP editor", async () => {
    const { rpc, app } = harness();
    const { channelId } = await rpc("alice", "channel_create", { name: "Radio" });
    const path = `/api/channels/${channelId}/lineup`;
    const body = JSON.stringify({ mediaId: randomUUID() });
    const headers = { Authorization: "Bearer editor", "If-Match": '"v1"' };
    expect((await app.request(path, { method: "POST", headers: { Authorization: "Bearer alice" }, body })).status).toBe(401);
    const added = await app.request(path, { method: "POST", headers, body });
    expect(added.headers.get("ETag")).toBe('"v2"');
    const { lineup } = await rpc("alice", "lineup_get", { channelId });
    expect(await added.json()).toMatchObject({ channelId, version: 2, lineup });
    const id = lineup[0].id;
    expect(await rpc("alice", "lineup_remove", { channelId, version: 2, itemId: id })).toHaveProperty("error");
    expect((await app.request(path, { method: "POST", headers, body })).status).toBe(409);
    const order = JSON.stringify({ order: [id] });
    const sorted = await app.request(path, { method: "PUT", headers: { ...headers, "If-Match": '"v2"' }, body: order });
    expect(sorted.headers.get("ETag")).toBe('"v3"');
    const result = await app.request(`${path}/${id}`, { method: "DELETE", headers: { ...headers, "If-Match": '"v3"' } });
    expect(await result.json()).toMatchObject({ version: 4, lineup: [] });
    expect(await (await app.request(path)).json()).toMatchObject({ version: 4, lineup: [] });
  });

  it("keeps screen history independent of deployment versions with the same UUID", async () => {
    const { rpc, store, deployment } = harness();
    const nodeId = deployment.id;
    await rpc("alice", "screen_update", { nodeId, settings: { banner: "off" }, version: 0 });
    expect(await rpc("alice", "screen_update", { nodeId, settings: {}, version: 1 })).toMatchObject({ version: 2 });
    expect(await rpc("bob", "deployment_update", { version: 1, banner: "off" })).toMatchObject({ version: 2 });
    const revisions = store.db.prepare("SELECT kind FROM cable_revisions WHERE resource=? AND version=1 ORDER BY kind").all(nodeId);
    expect(revisions).toEqual([{ kind: "deployment" }, { kind: "screen" }]);
  });

  it("archives cascading schedules and restores a retired channel from the delete revision", async () => {
    const { store, rpc } = harness();
    const { channelId } = await rpc("alice", "channel_create", { name: "Archive" });
    const window = { startsAt: "2026-12-01T01:00:00Z", endsAt: "2026-12-01T01:30:00Z" };
    const block = await rpc("bob", "block_create", { channelId, block: { ...window, segments: [
      { mediaId: randomUUID(), repeat: 2 }, { mediaId: randomUUID(), repeat: "fill" },
    ] } });
    const program = await rpc("bob", "program_create", { channelId, program: { ...window, mediaId: randomUUID() } });
    await rpc("alice", "channel_retire", { channelId, version: 1 });
    expect(await rpc("admin", "channel_delete", { channelId, version: 2 })).toEqual({ deleted: channelId });
    const revision = store.db.prepare("SELECT snapshot FROM channel_revisions WHERE resource=? AND version=2").get(channelId);
    const { children } = JSON.parse(String(revision?.snapshot));
    function restore(table: string, row: Record<string, string | number | null>) {
      const columns = Object.keys(row);
      store.db.prepare(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`).run(...Object.values(row));
    }
    store.transaction(() => {
      restore("channels", { ...children.channel, version: children.channel.version + 1 });
      for (const row of children.blocks) restore("blocks", row);
      for (const row of children.segments) restore("block_segments", row);
      for (const row of children.programs) restore("program_entries", row);
    });
    expect(await rpc("alice", "channel_retire", { channelId, version: 3, restore: true })).toMatchObject({ retired: false });
    expect(await rpc("alice", "block_get", { blockId: block.id })).toEqual(block);
    expect(await rpc("alice", "program_get", { programId: program.id })).toEqual(program);
    expect(await rpc("alice", "program_delete", { programId: program.id, version: 1 })).toHaveProperty("error");
    expect(await rpc("bob", "program_delete", { programId: program.id, version: 1 })).toEqual({ deleted: program.id });
  });

  it("requires a direct organizer lifecycle grant and refuses nonempty or foreign deployment deletion", async () => {
    const { rpc, deployment, other } = harness();
    const body = { name: "New", timezone: "UTC" };
    expect(await rpc("alice", "deployment_create", body)).toHaveProperty("error");
    expect(await rpc("admin", "deployment_create", body)).toMatchObject(body);
    expect(await rpc("admin", "deployment_delete", { deploymentId: other.id, version: 1 })).toHaveProperty("error");
    const channel = await rpc("alice", "channel_create", { name: "Owned" });
    const del = { deploymentId: deployment.id, version: 1 };
    expect(await rpc("admin", "deployment_delete", del)).toHaveProperty("error");
    await rpc("alice", "channel_retire", { channelId: channel.channelId, version: 1 });
    await rpc("alice", "channel_delete", { channelId: channel.channelId, version: 2 });
    expect(await rpc("admin", "deployment_delete", del)).toEqual({ deleted: deployment.id });
  });

  it("imports under the contributor, never the channel owner, and rejects stale writes before import", async () => {
    const id = randomUUID();
    const importer = vi.fn<ImportMedia>().mockResolvedValue({ id });
    const { rpc } = harness(importer);
    const { channelId } = await rpc("alice", "channel_create", { name: "Videos" });
    const source = { channelId, version: 1, webUrl: "https://example.org/show.mp4" };
    expect(await rpc("bob", "lineup_add", source)).toMatchObject({ version: 2, lineup: [{ mediaId: id, title: "Clip" }] });
    expect(await rpc("bob", "lineup_add", source)).toHaveProperty("error");
    expect(importer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: JSON.stringify(["local", "bob"]), name: "bob" }),
      source.webUrl, "https://cable.example.org", expect.any(AbortSignal));
    importer.mockRejectedValueOnce(new Error("private cause"));
    expect(await rpc("bob", "lineup_add", { ...source, version: 2 })).toEqual({
      error: "webUrl: Could not complete the import. Check Cable’s control connection and import grant.",
    });
    expect((await rpc("bob", "channels", { channelId })).channels[0].version).toBe(2);
  });

  it("reports blocked probes on the saved lineup and preserves control's public import errors without changing the lineup", async () => {
    const id = randomUUID();
    const warning = "Site blocked the import check (HTTP 403). Added as a web page.";
    const importer = vi.fn<ImportMedia>().mockResolvedValue({ id, warning });
    const { rpc, catalog } = harness(importer);
    const { channelId } = await rpc("alice", "channel_create", { name: "Shaders" });
    const webUrl = "https://1.1.1.1/embed/show?gui=0";
    vi.spyOn(catalog, "media").mockResolvedValue({ id, kind: "web", url: webUrl, title: "Shader",
      tags: [], appAccess: false, version: 1, createdBy: "a", updatedBy: "a", createdAt: "", updatedAt: "" });
    const source = { channelId, version: 1, webUrl };
    for (const reason of [
      "Site refused embedding (HTTP 403; X-Frame-Options: SAMEORIGIN). Use the site's embed URL.",
      "Site refused embedding (CSP frame-ancestors). Use the site's embed URL.",
      "The URL or a redirect is not a public address. Use a public HTTPS URL without credentials.",
      "The site timed out during the import check.",
      "Video import exceeded the size limit or returned an empty file. Use a video up to 256 MiB.",
      "Video import requires a non-live video with a known duration of at most 900 seconds.",
    ]) {
      importer.mockRejectedValueOnce(new ValidationError("webUrl", reason));
      expect(await rpc("bob", "lineup_add", source)).toEqual({ error: `webUrl: ${reason}` });
    }
    expect(await rpc("bob", "lineup_add", source)).toMatchObject({ version: 2, warning, lineup: [{ mediaId: id, title: "Shader" }] });
    expect(await rpc("bob", "lineup_get", { channelId })).not.toHaveProperty("warning");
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
