import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { afterEach, expect, it } from "vitest";
import { parseAccess } from "./access.ts";
import { createApp } from "./app.ts";
import { CuelightClient } from "./cuelight.ts";
import { parseBlockInput, parseChannelInput, parseDeploymentInput } from "./domain.ts";
import { restoreEditorPlaylist } from "./editor-playlist.ts";
import { compileListings } from "./presentation.ts";
import { halfHour, rotationFor } from "./rotation.ts";
import { Store } from "./store.ts";
import { createFakeCuelight } from "./testing/fakeCuelight.ts";

const keys = generateKeyPairSync("ed25519");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const start = Date.parse("2025-01-01T00:00:00Z");
const at = (slot: number) => new Date(start + slot * halfHour).toISOString();
const [a, b, page] = [randomUUID(), randomUUID(), randomUUID()] as const;
const sub = "123456789012345678";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

async function lab() {
  const dir = mkdtempSync(join(tmpdir(), "editor-playlist-"));
  const path = join(dir, "cable.db");
  let store = new Store(path);
  const deployment = store.createDeployment(parseDeploymentInput({ name: "Local", timezone: "UTC",
    bumperPools: [{ id: "break", name: "Break", order: "ordered", items: [{ mediaId: b, durationSeconds: 10 }] }] }));
  const channel = store.createChannel(deployment.id, parseChannelInput({ name: "Video", number: 42 }));
  const channelId = channel.id;
  const files = { plan: join(dir, "plan.json"), owned: join(dir, "owned.json") };
  writeFileSync(files.plan, JSON.stringify({ deploymentId: deployment.id, channels: {} }));
  writeFileSync(files.owned, "[]");
  const fake = createFakeCuelight({ media: [
    { id: a, title: "A", kind: "file", durationSeconds: 420 }, { id: b, title: "B", kind: "file", durationSeconds: 310 },
    { id: page, title: "Page", kind: "web", url: "https://example.com/" },
  ] });
  const { promise, resolve } = Promise.withResolvers<AddressInfo>();
  let onCreate: (() => Response | undefined) | undefined;
  const server = serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    const response = await fake.app.fetch(request);
    if (request.method === "POST" && new URL(request.url).pathname === "/api/v1/playlists") {
      const hook = onCreate;
      onCreate = undefined;
      return hook?.() ?? response;
    }
    return response;
  } }, resolve);
  cleanup.push(() => { server.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const cuelight = new CuelightClient({ url: `http://127.0.0.1:${(await promise).port}`, token: fake.operatorToken });
  const issuer = "https://gateway.example", audience = "https://cable.example/mcp", via = "service:chat";
  const grant = { deployment: deployment.id, scopes: ["editor_prepare"], editorService: via };
  const access = parseAccess(JSON.stringify({ editor: hash("editor"), scheduler: { deployment: deployment.id, sha256: hash("scheduler") }, grants: [
    { ...grant, sha256: hash("direct"), principal: { sub, name: "Direct", role: "member" } },
    { ...grant, sha256: hash("mount"), principal: { issuer, audience, kioskSubject: "kiosk:lobby", publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url") } },
  ] }));
  access.extender = files;
  function connect() { return createApp({ store, cuelight, catalog: cuelight, publicUrl: "https://cable.example", access }); }
  let app = connect();
  async function prepare(claims: Record<string, unknown> = {}, args = { channelId }, bearer = "mount") {
    const op = "prepare_editor_playlist";
    const iat = Math.floor(Date.now() / 1000);
    const token = Buffer.from(JSON.stringify({ type: "mcp-delegation-v1", jti: randomUUID(), sub, name: "Member", role: "member",
      via, iss: issuer, aud: audience, hash: hash(JSON.stringify(args)), iat, exp: iat + 45, op, ...claims })).toString("base64url");
    const response = await app.request("/mcp", { method: "POST", headers: { Authorization: `Bearer ${bearer}`,
      "X-MCP-Delegation": `${token}.${sign(null, Buffer.from(token), keys.privateKey).toString("base64url")}`,
      "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: op, arguments: args } }) });
    const { result } = JSON.parse(await response.text());
    if (result.isError) throw new Error(result.content[0].text);
    return result.structuredContent as { playlistIds: string[] };
  }
  async function scheduler(path: string, method = "GET", version?: number, body?: object, blockVersion?: number) {
    return app.request(`/api/${path}`, { method, headers: { Authorization: "Bearer scheduler", "Content-Type": "application/json",
      ...(version && { "X-Cable-Channel-Version": String(version) }), ...(blockVersion && { "If-Match": `"v${blockVersion}"` }) },
      body: body && JSON.stringify(body) }, { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
  }
  async function playback(from = 0, to = 10) {
    const { blocks, occurrences } = await compileListings(store, cuelight, deployment, [store.channel(channelId)], start + from * halfHour, start + to * halfHour);
    return { blocks: blocks.map(({ source, ...block }) => block),
      cuts: occurrences.map(({ itemId, itemPosition, occurrence, ...cut }) => cut) };
  }
  return { get store() { return store; }, deployment, channel, files, fake, prepare, playback, scheduler,
    async rotationTitles(count: number) {
      const { anchor } = rotationFor(store, store.channel(channelId))!;
      const offset = (anchor - start) / halfHour;
      const { cuts } = await playback(offset, offset + count);
      return cuts.filter(c => c.kind === "program" && (Date.parse(c.startsAt) - anchor) % halfHour === 0).map(c => c.title);
    },
    async lineup(input: { mediaId: string; title?: string } | { itemId: string } | { order: string[] }) {
      const remove = "itemId" in input;
      const response = await app.request(`/api/channels/${channelId}/lineup${remove ? `/${input.itemId}` : ""}`, {
        method: remove ? "DELETE" : "order" in input ? "PUT" : "POST", body: remove ? undefined : JSON.stringify(input),
        headers: { Authorization: "Bearer editor", "Content-Type": "application/json",
          "If-Match": `"v${store.channel(channelId).version}"` },
      });
      expect(response.status).toBe(200);
      return JSON.parse(await response.text());
    },
    restart() { store.close(); store = new Store(path); app = connect(); },
    duringCreate(hook: () => Response | undefined) { onCreate = hook; },
    conversion() { return store.db.prepare("SELECT * FROM editor_conversions").get()!; },
    book(slot: number, fields: object, roller?: string) {
      return store.createBlock(channelId, parseBlockInput({ startsAt: at(slot), endsAt: at(slot + 1), ...fields }), roller);
    } };
}

it("preserves a full nonuniform rotation through rollover, bookings, breaks and duplicates; edits follow position", async () => {
  const l = await lab();
  const { store, channel, deployment } = l;
  const rotation = { anchor: start, items: [a, b, a, page].map((mediaId, i) => ({ mediaId, id: randomUUID(), title: `Clip ${i}`, slots: i === 1 ? 2 : 1, author: `author-${i}` })) };
  store.db.prepare("UPDATE channels SET rotation=? WHERE id=?").run(JSON.stringify(rotation), channel.id);
  l.book(6, { title: "Special", segments: [{ mediaId: a, durationSeconds: 250, repeat: 2 }, { mediaId: b, durationSeconds: 311, repeat: "fill" }],
    seekPolicy: "live", padding: { intervalMinutes: 30, poolId: "break", breakSeconds: 30 }, audioBed: null });
  const before = await l.playback(0, 12);
  const result = await l.prepare();
  const playlistId = result.playlistIds[0]!;
  const playlist = l.fake.playlists.get(playlistId)!;
  expect(playlist.items.map(item => [item.mediaId, item.durationSeconds])).toEqual([[a, 420], [b, 310], [a, 420], [page, 1800], [a, 250], [b, 311]]);
  expect(await l.playback(0, 12)).toEqual(before);
  expect(await l.prepare()).toEqual(result);
  expect(l.fake.requests.filter(r => r.startsWith("POST"))).toHaveLength(1);
  const id = String(l.conversion().id);
  expect(store.db.prepare("SELECT actor,conversion_id,playlist_id,version FROM cable_audit WHERE operation='prepare_editor_playlist' AND deployment=? LIMIT 1").get(deployment.id))
    .toMatchObject({ actor: JSON.stringify(["https://gateway.example", sub]), conversion_id: id, playlist_id: playlistId, version: 2 });
  playlist.items[0]!.mediaId = b;
  expect((await l.playback()).cuts[0]!.media).toMatchObject({ mediaId: b });
  restoreEditorPlaylist(store, id, l.files);
  expect(rotationFor(store, store.channel(channel.id))).toEqual(rotation);
  expect(await l.playback(0, 12)).toEqual(before);
  expect(store.channel(channel.id).version).toBe(3);
});

it("visits every new playlist position across turns despite independent bookings", async () => {
  const l = await lab();
  const rotation = { anchor: start, items: [{ mediaId: a, id: randomUUID(), title: "Loop", slots: 1, author: "owner" }] };
  l.store.db.prepare("UPDATE channels SET rotation=? WHERE id=?").run(JSON.stringify(rotation), l.channel.id);
  l.book(8, { mediaId: b, title: "Special" });
  const { playlistIds } = await l.prepare();
  const playlist = l.fake.playlists.get(playlistIds[0]!)!;
  for (const position of [3, 4]) playlist.items.push({ ...playlist.items[0]!, id: randomUUID(), position, title: `New ${position}` });
  const cuts = (await l.playback(0, 8)).cuts.filter(c => c.kind === "program" && (Date.parse(c.startsAt) - start) % halfHour === 0);
  expect(cuts.map(c => c.title)).toEqual(["Loop", "Special", "New 3", "New 4", "Loop", "Special", "New 3", "New 4"]);
});

it("advances a resized playlist once per effective turn after append, reorder and removal of a media slot", async () => {
  const l = await lab();
  const first = await l.lineup({ mediaId: a });
  const { playlistIds } = await l.prepare();
  const updated = await l.lineup({ mediaId: b });
  const second = updated.lineup[1].id;
  const playlist = l.fake.playlists.get(playlistIds[0]!)!;
  playlist.items.push({ ...playlist.items[0]!, id: randomUUID(), position: 2, title: "Added" });
  expect(await l.rotationTitles(8)).toEqual(["A", "B", "Added", "B", "A", "B", "Added", "B"]);
  await l.lineup({ order: [second, first.lineup[0].id] });
  l.restart();
  expect(await l.rotationTitles(4)).toEqual(["B", "A", "B", "Added"]);
  await l.lineup({ itemId: second });
  expect(await l.rotationTitles(4)).toEqual(["A", "Added", "A", "Added"]);
});

it("closes holes in playlist advancement when a converted slot is removed without losing reordered positions", async () => {
  const l = await lab();
  await l.lineup({ mediaId: a });
  await l.lineup({ mediaId: b });
  const { lineup } = await l.lineup({ mediaId: a, title: "Third" });
  const { playlistIds } = await l.prepare();
  await l.lineup({ itemId: lineup[1].id });
  await l.lineup({ order: [lineup[2].id, lineup[0].id] });
  expect(await l.rotationTitles(4)).toEqual(["Third", "A", "Third", "A"]);
  const playlist = l.fake.playlists.get(playlistIds[0]!)!;
  playlist.items.push({ ...playlist.items[0]!, id: randomUUID(), position: 4, title: "Added" });
  expect(await l.rotationTitles(4)).toEqual(["B", "A", "Added", "Third"]);
});

it("retires a replaced lineup transactionally and preserves the previous conversion snapshot", async () => {
  const l = await lab();
  const first = await l.lineup({ mediaId: a });
  const original = await l.prepare();
  const record = l.conversion();
  await l.lineup({ itemId: first.lineup[0].id });
  expect(l.conversion()).toMatchObject({ id: record.id, state: "stale", snapshot: record.snapshot, playlist_id: original.playlistIds[0] });
  await l.lineup({ mediaId: b });
  const replacement = await l.prepare();
  expect(replacement.playlistIds).not.toEqual(original.playlistIds);
  expect(l.fake.playlists.get(replacement.playlistIds[0]!)!.items.map(item => item.mediaId)).toEqual([b]);
  await expect(l.prepare()).resolves.toEqual(replacement);
  expect(() => restoreEditorPlaylist(l.store, String(record.id), l.files)).toThrow("not applied");
});

it("keeps the conversion until its last booking disappears, then allows a new conversion", async () => {
  const l = await lab();
  const first = l.book(0, { mediaId: a });
  const last = l.book(1, { mediaId: b });
  const original = await l.prepare();
  l.store.updateBlock(first.id, 2, { ...first, segments: [{ mediaId: b }] });
  expect(l.conversion().state).toBe("applied");
  await expect(l.prepare()).resolves.toEqual(original);
  l.store.deleteBlock(last.id, 2);
  expect(l.conversion().state).toBe("stale");
  expect((await l.prepare()).playlistIds).not.toEqual(original.playlistIds);
});

it("prefers the on-air rotation over past and future bookings and respects an overlapping override", async () => {
  const l = await lab();
  const [past, next, current, later] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()] as const;
  const now = Date.now();
  const rotation = { anchor: now - 1.5 * halfHour, items: [next, current].map(playlistId =>
    ({ playlistId, title: "Regular", slots: 1, id: randomUUID(), author: "owner" })) };
  l.store.db.prepare("UPDATE channels SET rotation=? WHERE id=?").run(JSON.stringify(rotation), l.channel.id);
  l.book(0, { playlistId: past });
  const booking = (offset: number) => l.store.createBlock(l.channel.id, parseBlockInput({ playlistId: later,
    startsAt: new Date(now + offset * halfHour).toISOString(), endsAt: new Date(now + (offset + 1) * halfHour).toISOString() }));
  booking(3);
  await expect(l.prepare()).resolves.toEqual({ playlistIds: [current, next, later, past] });
  booking(-0.5);
  await expect(l.prepare()).resolves.toEqual({ playlistIds: [later, next, current, past] });
});

it("discovers the converted extender template on retry before its first booking", async () => {
  const l = await lab();
  const template = { anchor: at(0), minutes: 30, block: { title: "Next roll", segments: [{ mediaId: a, repeat: "fill" }] } };
  writeFileSync(l.files.plan, JSON.stringify({ deploymentId: l.deployment.id, channels: { [l.channel.id]: template } }));
  const result = await l.prepare();
  l.restart();
  await expect(l.prepare()).resolves.toEqual(result);
  expect(l.fake.requests.filter(r => r.startsWith("POST"))).toHaveLength(1);
  expect(l.store.listBlocks(l.channel.id)).toEqual([]);
  expect(l.conversion().state).toBe("applied");
  restoreEditorPlaylist(l.store, String(l.conversion().id), l.files);
  expect(await (await l.scheduler(`channels/${l.channel.id}/extender`)).json()).not.toHaveProperty("template");
});

it("resumes only the original roster when a lineup leaves converted one-off bookings behind", async () => {
  const l = await lab();
  const channelId = l.channel.id;
  const path = `channels/${channelId}/blocks`;
  const template = { anchor: at(0), minutes: 30, block: { title: "Regular", segments: [{ mediaId: a, repeat: "fill" }] } };
  writeFileSync(l.files.plan, JSON.stringify({ deploymentId: l.deployment.id, channels: { [channelId]: template } }));
  const { lineup } = await l.lineup({ mediaId: a });
  const booking = l.book(0, { mediaId: b });
  const result = await l.prepare();
  const { version } = await l.lineup({ itemId: lineup[0].id });
  const body = { ...template.block, startsAt: at(1), endsAt: at(2) };
  expect((await l.scheduler(path, "POST", version, { ...body, segments: [{ mediaId: b }] })).status).toBe(409);
  expect((await l.scheduler(path, "POST", version, body)).status).toBe(201);
  expect(l.store.block(booking.id).segments[0]!.playlistId).toBe(result.playlistIds[0]);
  await expect(l.prepare()).resolves.toEqual(result);
});

it.each([false, true])("suspends a converted extender, converts a new lineup and resumes the original overlay (prune=%s)", async prune => {
  const l = await lab();
  const channelId = l.channel.id;
  const path = `channels/${channelId}`;
  const template = { anchor: at(0), minutes: 30, block: { title: "Regular", segments: [{ mediaId: a, repeat: "fill" }] } };
  writeFileSync(l.files.plan, JSON.stringify({ deploymentId: l.deployment.id, channels: { [channelId]: template } }));
  const first = await l.prepare();
  const original = l.conversion();
  const overlay = await (await l.scheduler(`${path}/extender`)).json() as { version: number; template: { block: object } };
  const body = { ...overlay.template.block, startsAt: at(1), endsAt: at(2) };
  let old: { id: string; version: number } | undefined;
  if (prune) {
    const added = await l.scheduler(`${path}/blocks`, "POST", overlay.version, body);
    expect(added.status).toBe(201);
    old = await added.json() as { id: string; version: number };
    writeFileSync(l.files.owned, JSON.stringify([old.id]));
  }
  const { lineup, version } = await l.lineup({ mediaId: b });
  expect(await (await l.scheduler(`${path}/extender`)).json()).toEqual({ version, recurring: true, ownedVersions: {} });
  expect((await l.scheduler(`${path}/blocks`, "POST", overlay.version, body)).status).toBe(403);
  if (old) {
    expect((await l.scheduler(`blocks/${old.id}`, "DELETE", version, undefined, old.version)).status).toBe(204);
    writeFileSync(l.files.owned, "[]");
  }
  const active = await l.prepare();
  expect(active.playlistIds).not.toEqual(first.playlistIds);
  l.restart();
  await expect(l.prepare()).resolves.toEqual(active);
  expect(await l.rotationTitles(2)).toEqual(["B", "B"]);
  const converted = l.store.db.prepare("SELECT id FROM editor_conversions WHERE playlist_id=?").get(active.playlistIds[0]!)!;
  expect(() => restoreEditorPlaylist(l.store, String(original.id), l.files)).toThrow("changed");
  restoreEditorPlaylist(l.store, String(converted.id), l.files);
  expect(await l.rotationTitles(2)).toEqual(["B", "B"]);
  await l.prepare();
  const retired = l.store.channel(channelId);
  const disabled = l.store.updateChannel(channelId, retired.version, { ...retired, enabled: false });
  expect((await l.scheduler(`${path}/extender`)).status).toBe(403);
  l.store.updateChannel(channelId, disabled.version, { ...disabled, enabled: true });
  const resumed = await l.lineup({ itemId: lineup[0].id });
  expect(l.store.db.prepare("SELECT state,snapshot FROM editor_conversions WHERE id=?").get(original.id!))
    .toEqual({ state: "applied", snapshot: original.snapshot });
  await expect(l.prepare()).resolves.toEqual(first);
  expect(await (await l.scheduler(`${path}/extender`)).json()).toMatchObject({ version: resumed.version, recurring: false, template: overlay.template });
  expect((await l.scheduler(`${path}/blocks`, "POST", overlay.version, body)).status).toBe(409);
  expect((await l.scheduler(`${path}/blocks`, "POST", resumed.version, body)).status).toBe(201);
  expect(l.store.listBlocks(channelId)[0]!.segments[0]!.playlistId).toBe(first.playlistIds[0]);
});

it("returns ordered distinct playlists from mixed schedules only for the signed service and subject", async () => {
  const l = await lab();
  const first = randomUUID(), second = randomUUID();
  l.book(1, { playlistId: second });
  l.book(0, { segments: [{ mediaId: a, durationSeconds: 31 }, { playlistId: first }, { playlistId: first }] });
  const jti = randomUUID();
  await expect(l.prepare({ jti })).resolves.toEqual({ playlistIds: [first, second] });
  for (const claims of [{ jti }, { sub: "bot" }, { via: "service:other" }, { via: "oauth" }, { role: "kiosk", sub: "kiosk:lobby" }]) {
    await expect(l.prepare(claims)).rejects.toThrow("Permission denied");
  }
  await expect(l.prepare({}, undefined, "direct")).rejects.toThrow("Permission denied");
  const other = l.store.createDeployment(parseDeploymentInput({ name: "Other", timezone: "UTC" }));
  const another = l.store.createChannel(other.id, parseChannelInput({ number: 2, name: "Private" }));
  await expect(l.prepare({}, { channelId: another.id })).rejects.toThrow("not found");
  expect(l.fake.requests).toEqual([]);
  expect(l.store.channel(l.channel.id).version).toBe(1);
});

it("refuses empty, unavailable, ambiguous and non-integral schedules before any upstream mutation", async () => {
  const l = await lab();
  await expect(l.prepare()).rejects.toThrow("scheduled media");
  for (const input of [{ mediaId: randomUUID() }, { mediaId: a, durationSeconds: 0.5 }, { segments: [{ mediaId: page }, { mediaId: b }] }]) {
    const block = l.book(0, input);
    await expect(l.prepare()).rejects.toThrow();
    expect(l.store.block(block.id)).toEqual(block);
    l.store.deleteBlock(block.id, 1);
  }
  expect(l.fake.playlists.size).toBe(0);
});

it("replays the saved create after a lost HTTP response and rolls back an interrupted repoint", async () => {
  const l = await lab();
  const one = l.book(0, { mediaId: a });
  l.book(1, { mediaId: page });
  const before = await l.playback();
  l.duringCreate(() => new Response(null, { status: 502 }));
  await expect(l.prepare()).rejects.toThrow();
  const id = l.conversion().id;
  expect(l.fake.playlists.size).toBe(1);
  l.restart();
  l.store.db.exec(`CREATE TEMP TRIGGER interrupt BEFORE INSERT ON cable_audit WHEN NEW.operation='prepare_editor_playlist' AND NEW.outcome='ok' BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  await expect(l.prepare()).rejects.toThrow();
  expect(l.store.block(one.id)).toEqual(one);
  expect(l.conversion().state).toBe("pending");
  l.restart();
  expect((await l.prepare()).playlistIds).toEqual([...l.fake.playlists.keys()]);
  expect(l.conversion().id).toBe(id);
  expect(await l.playback()).toEqual(before);
  expect(l.fake.playlists.size).toBe(1);
});

it("does not adopt a remotely edited playlist on recovery", async () => {
  const l = await lab();
  const block = l.book(0, { mediaId: a });
  l.duringCreate(() => new Response(null, { status: 502 }));
  await expect(l.prepare()).rejects.toThrow();
  const created = [...l.fake.playlists.values()][0]!;
  created.items[0]!.durationSeconds++;
  l.restart();
  await expect(l.prepare()).rejects.toThrow("no longer matches");
  expect(l.store.block(block.id)).toEqual(block);
  expect(l.conversion().state).toBe("stale");
});

it.each(["block", "channel", "addition", "removal"])("rejects a concurrent %s change, including membership races", async kind => {
  const l = await lab();
  const block = l.book(0, { mediaId: a });
  l.duringCreate(() => {
    if (kind === "block") l.store.updateBlock(block.id, 1, { ...block, title: "Edited" });
    if (kind === "channel") l.store.updateChannel(l.channel.id, 1, { ...l.channel, name: "Edited" });
    if (kind === "addition") l.book(1, { mediaId: b });
    if (kind === "removal") l.store.deleteBlock(block.id, 1);
    return undefined;
  });
  await expect(l.prepare()).rejects.toThrow("changed");
  expect(l.store.listBlocks(l.channel.id).every(b => b.segments[0]!.mediaId)).toBe(true);
  expect(l.conversion().state).toBe("stale");
});

it("refuses to overwrite a later booking edit on restore and leaves all earlier slots converted", async () => {
  const l = await lab();
  const first = l.book(0, { mediaId: a });
  const last = l.book(1, { mediaId: b });
  const result = await l.prepare();
  l.store.updateBlock(last.id, 2, { ...last, title: "New" });
  expect(() => restoreEditorPlaylist(l.store, String(l.conversion().id), l.files)).toThrow("changed");
  expect(l.store.block(first.id)).toMatchObject({ version: 2, segments: [{ playlistId: result.playlistIds[0] }] });
  expect(l.store.block(last.id).title).toBe("New");
});

it("fences stale rolls on both sides of conversion and restores the current horizon, including prune and append", async () => {
  const l = await lab();
  const channelId = l.channel.id;
  const body = { title: "Long", segments: [{ mediaId: a, durationSeconds: 1770, repeat: 1 }], seekPolicy: "live",
    padding: { intervalMinutes: 30, poolId: "break", breakSeconds: 30 } };
  const template = { anchor: at(0), minutes: 30, block: body };
  writeFileSync(l.files.plan, JSON.stringify({ deploymentId: l.deployment.id, channels: { [channelId]: template } }));
  const owned = [0, 1, 2].map(slot => l.book(slot, body, "roller").id);
  writeFileSync(l.files.owned, JSON.stringify(owned));
  const before = await l.playback();
  const result = await l.prepare();
  expect(await l.playback()).toEqual(before);
  expect(l.fake.playlists.get(result.playlistIds[0]!)!.items).toHaveLength(1);
  const path = `channels/${channelId}`;
  const overlay = await (await l.scheduler(`${path}/extender`)).json() as { template: { block: object } };
  expect(overlay).toMatchObject({ version: 2, recurring: false, ownedVersions: Object.fromEntries(owned.map(id => [id, 2])),
    template: { anchor: at(0), minutes: 30, block: { segments: [{ playlistId: result.playlistIds[0] }] } } });
  const window = { startsAt: at(3), endsAt: at(4) };
  for (const version of [undefined, 1, 2]) expect((await l.scheduler(`${path}/blocks`, "POST", version, { ...body, ...window })).status).toBe(409);
  expect((await l.scheduler(`${path}/blocks`, "POST", 2, { ...overlay.template.block, ...window })).status).toBe(201);
  expect((await l.scheduler(`blocks/${owned[0]}`, "DELETE", 1, undefined, 2)).status).toBe(409);
  expect((await l.scheduler(`blocks/${owned[0]}`, "DELETE", 2, undefined, 2)).status).toBe(204);
  const playlist = l.fake.playlists.get(result.playlistIds[0]!)!;
  playlist.items.push({ ...playlist.items[0]!, mediaId: b, id: randomUUID(), position: 2 });
  expect((await l.playback()).cuts.filter(c => c.kind === "program")).toMatchObject([b, a, b].map(mediaId => ({ media: { mediaId } })));
  playlist.items.pop();
  const rolled = await l.playback();
  expect(rolled.cuts.filter(c => c.kind === "program")).toMatchObject([1, 2, 3].map(i => ({ startsAt: at(i), media: { mediaId: a } })));
  const id = String(l.conversion().id);
  restoreEditorPlaylist(l.store, id, l.files);
  expect(await l.playback()).toEqual(rolled);
  expect(l.store.listBlocks(channelId).map(b => b.segments)).toEqual([body.segments, body.segments, body.segments]);
  const restored = await (await l.scheduler(`${path}/extender`)).json();
  expect(restored).not.toHaveProperty("template");
  expect(restored).toMatchObject({ version: 3, ownedVersions: { [owned[1]!]: 3 } });
  expect((await l.scheduler(`${path}/blocks`, "POST", 2, { ...overlay.template.block, startsAt: at(4), endsAt: at(5) })).status).toBe(409);
  expect((await l.scheduler(`blocks/${owned[1]}`, "DELETE", 3, undefined, 3)).status).toBe(204);
});
