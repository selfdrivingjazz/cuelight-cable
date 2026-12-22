import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parseAccess } from "./access.ts";
import { parseDeploymentInput } from "./domain.ts";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.ts";
import { configFromEnv } from "./config.ts";
import { CachedCatalog, CuelightClient } from "./cuelight.ts";
import { Store } from "./store.ts";
import { createFakeCuelight, type FakeCuelightOptions } from "./testing/fakeCuelight.ts";

const servers: ServerType[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function harness(options: FakeCuelightOptions = {}, distDir?: string) {
  const fake = createFakeCuelight({
    media: [{ id: "clip", kind: "file", title: "Clip", mediaType: "video/mp4" }, { id: "page", kind: "web", title: "Page", url: "https://example.com/" }],
    playlists: [{ id: "pl", name: "Rotation", items: [{ id: "i1", mediaId: "clip", assetId: "clip", position: 1, durationSeconds: 600, title: "Clip", subtitle: "" }] }],
    ...options,
  });
  const { promise, resolve } = Promise.withResolvers<AddressInfo>();
  servers.push(serve({ fetch: fake.app.fetch, hostname: "127.0.0.1", port: 0 }, resolve));
  const address = await promise;
  const cuelight = new CuelightClient({ url: `http://127.0.0.1:${address.port}`, token: fake.operatorToken });
  const store = new Store(":memory:");
  const app = createApp({ store, cuelight, catalog: new CachedCatalog(cuelight), publicUrl: "http://cable.lan:4190", distDir });
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await app.request(path, { method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, etag: response.headers.get("ETag"), body: text ? JSON.parse(text) : undefined, contentType: response.headers.get("Content-Type") };
  };
  return { fake, store, app, call, cuelight };
}

async function projectionServer(store: Store, cuelight: CuelightClient, deployment: string) {
  const token = randomBytes(32).toString("hex");
  const { viewer } = configFromEnv({
    CUELIGHT_URL: "http://127.0.0.1", CUELIGHT_TOKEN: "operator",
    CABLE_VIEWER_DEPLOYMENT: deployment, CABLE_VIEWER_SHA256: createHash("sha256").update(token).digest("hex"),
  });
  const app = createApp({ store, viewer, cuelight, catalog: new CachedCatalog(cuelight), publicUrl: "http://cable.lan:4190" });
  const { promise, resolve } = Promise.withResolvers<AddressInfo>();
  servers.push(serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, resolve));
  const origin = `http://127.0.0.1:${(await promise).port}`;
  return { base: `${origin}/api/deployments/${deployment}`, headers: { Authorization: `Bearer ${token}` } };
}

describe("Cable server", () => {
  it("serves the SDK bounded picker data and publishes only the configured guide with app access", async () => {
    const mediaId = randomUUID(), playlistId = randomUUID(), fileId = randomUUID();
    // Cuelight fixtures/v1/media/phase0.jpg (one pixel).
    const bytes = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAH/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAEFAqf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/AX//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/AX//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oARWAAAgEBIQA/2gAMAwEAAgADAAAAEP/EABQQAQAAAAAAAAAAAAAAAAAAABD/2gAIAQMBAT8Qf//EABQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQIBAT8Qf//EABQQAQAAAAAAAAAAAAAAAAAAABD/2gAIAQEAAT8Qf//Z", "base64");
    const poster = { bytes, type: "image/jpeg", digest: createHash("sha256").update(bytes).digest("hex") };
    const { store, fake, cuelight } = await harness({
      media: [{ id: mediaId, kind: "web", title: "News", url: "https://example.org/?private=query", poster: { ...poster, source: "node" } },
        { id: fileId, kind: "file", title: "File", poster }],
      playlists: [{ id: playlistId, name: "Rotation", items: [{ id: randomUUID(), mediaId, title: "News", subtitle: "", position: 1, durationSeconds: 600 }] }],
    });
    const deployment = store.createDeployment(parseDeploymentInput({ name: "Guide", timezone: "UTC" }));
    const key = randomBytes(32).toString("hex");
    const access = parseAccess(JSON.stringify({ editor: randomBytes(32).toString("hex"), grants: [{
      sha256: createHash("sha256").update(key).digest("hex"), deployment: deployment.id, scopes: ["library", "publish", "schedule", "channels"],
      maxRole: "organizer", principal: { sub: "editor", name: "Editor", role: "organizer" },
    }] }));
    const publicUrl = "https://cable.example.org";
    const app = createApp({ store, access, cuelight, catalog: new CachedCatalog(cuelight), publicUrl });
    const { promise, resolve } = Promise.withResolvers<AddressInfo>();
    servers.push(serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, resolve));
    const client = new Client({ name: "sdk", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(await promise).port}/mcp`),
        { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
      const run = (name: string, args = {}) => client.callTool({ name, arguments: args });
      const list = await run("media", { kind: "web" });
      expect(list.structuredContent).toMatchObject({ items: [{ id: mediaId, title: "News" }], page: { nextCursor: null } });
      expect(JSON.stringify(list)).not.toContain("private=query");
      expect(JSON.stringify(await run("media_get", { mediaId }))).not.toContain("private=query");
      expect((await run("playlists")).structuredContent).toMatchObject({ items: [{ name: "Rotation", count: 1 }] });
      expect((await run("playlist_get", { playlistId })).structuredContent).toMatchObject({ items: [{ mediaId }] });
      const request = { mediaId: fileId };
      expect((await run("thumbnail", request)).structuredContent).toEqual({ contentType: "image/jpeg", base64: bytes.toString("base64") });
      expect((await run("thumbnail", { mediaId })).isError).toBe(true);
      for (const change of [{ bytes: Buffer.alloc(256 * 1024 + 1) }, { digest: "0".repeat(64) }, { type: "image/svg+xml" },
          { redirect: `/api/v1/media/${mediaId}/thumbnail` }]) {
        fake.media.get(fileId)!.poster = { ...poster, ...change };
        expect((await run("thumbnail", request)).isError).toBe(true);
      }
      expect(fake.requests).not.toContain(`GET /api/v1/media/${mediaId}/thumbnail`);
      expect((await run("guide_publish", { url: "https://example.org/" })).isError).toBe(true);
      const published = await run("guide_publish");
      expect(published.structuredContent).toMatchObject({ deployment: { version: 2 }, media: { appAccess: true } });
      expect((await run("guide_publish")).structuredContent).toEqual(published.structuredContent);
      const guideId = store.deployment(deployment.id).cuelightMediaId!;
      expect(fake.media.get(guideId)?.url).toBe(`${publicUrl}/guide/?deployment=${deployment.id}`);
      const channel = await run("channel_create", { name: "Bookings" });
      const channelId = store.listChannels(deployment.id)[0]!.id;
      expect(channel.structuredContent).toMatchObject({ channelId });
      const block = { startsAt: "2026-10-10T10:00:00Z", endsAt: "2026-10-10T11:00:00Z", mediaId: guideId };
      expect((await run("block_create", { channelId, block })).isError).toBe(true);
      expect(store.listBlocks(channelId)).toEqual([]);
    } finally {
      await client.close();
      store.close();
    }
  });

  it("revalidates guide and editor HTML and caches only content-hashed assets across upgrades", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cable-dist-"));
    const { app, store } = await harness({}, dir);
    try {
      for (const folder of ["guide", "assets"]) await mkdir(join(dir, folder));
      for (const file of ["index.html", "guide/index.html", "assets/guide-Ab_12-xy.js", "assets/theme.css"]) {
        await writeFile(join(dir, file), "content");
      }
      for (const path of ["/", "/index.html", "/guide/?deployment=one", "/guide/index.html"]) {
        const page = await app.request(path);
        expect(page.headers.get("Cache-Control")).toBe("no-cache");
        await page.text();
      }
      const asset = await app.request("/assets/guide-Ab_12-xy.js");
      expect(asset.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
      await asset.text();
      for (const path of ["/assets/theme.css", "/assets/missing-Ab_12-xy.js"]) {
        const other = await app.request(path);
        expect(other.headers.get("Cache-Control")).toBeNull();
        await other.text();
      }
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("binds resume to the published screen and ignores late changes across flips and reboots", async () => {
    const { call, store, fake, cuelight } = await harness();
    try {
      const { id } = store.createDeployment(parseDeploymentInput({ name: "Guide", timezone: "UTC" }));
      const channel = store.createChannel(id, { number: 1, name: "Fast", callsign: "", description: "", accent: "", enabled: true, standby: false });
      const path = `/api/deployments/${id}/screen/resume`;
      const headers = { Authorization: `Bearer ${fake.appToken}` };
      const start = (boot: number) => call("POST", path, { boot }, headers);
      expect((await call("POST", path, { boot: 1 })).status).toBe(401);
      expect((await start(1)).status).toBe(403);
      store.setDeploymentCuelightMedia(id, "guide-media");
      const pending = Promise.withResolvers<void>();
      const context = cuelight.screenContext.bind(cuelight);
      vi.spyOn(cuelight, "screenContext").mockImplementationOnce(async auth => {
        await pending.promise;
        return context(auth);
      });
      const older = start(1);
      expect((await start(2)).status).toBe(200);
      pending.resolve();
      expect((await older).status).toBe(409);
      const ledger = [
        { id: randomUUID(), result: "ignored", channelId: null, causal: false, at: Date.now() },
        { id: randomUUID(), result: "accepted", channelId: channel.id, causal: true, at: Date.now() },
      ];
      const save = (seq: number, channelId: string | null) => call("PUT", path,
        { boot: 2, seq, channelId, ledger }, headers);
      expect((await save(2, channel.id)).status).toBe(204);
      expect((await start(2)).body).toEqual({ channelId: channel.id, ledger });
      expect((await call("PUT", path, { boot: 2, seq: 3, channelId: null,
        ledger: Array.from({ length: 33 }, () => ({ ...ledger[0], id: randomUUID() })) }, headers)).status).toBe(400);
      expect((await save(1, null)).status).toBe(409);
      expect((await save(2, channel.id)).status).toBe(204);
      expect((await save(3, null)).status).toBe(204);
      expect((await start(2)).body.channelId).toBeNull();
      expect((await save(4, channel.id)).status).toBe(204);
      expect(store.startScreen(id, "other", 1).channelId).toBeNull();
      expect((await start(3)).body.channelId).toBe(channel.id);
      expect((await save(5, null)).status).toBe(409);
      expect((await start(4)).body).toEqual({ channelId: channel.id, ledger });
      expect(store.screen(id, "node-1").version).toBe(0);
      store.deleteChannel(channel.id, channel.version);
      expect((await start(5)).body.channelId).toBeNull();
    } finally {
      store.close();
    }
  });

  it("keeps phone changes on the authenticated screen and preserves deployment crawl settings", async () => {
    const { call, store, fake } = await harness();
    try {
      const scroll = { autoScroll: false, rowsPerMinute: 9, topHoldSeconds: 0, bottomHoldSeconds: 2.5 };
      const input = { name: "Lineup", timezone: "UTC", skin: "mars-cable", fit: "black", banner: "on-every-item", bannerSeconds: 3.5, ...scroll };
      const created = await call("POST", "/api/deployments", input);
      const base = `/api/deployments/${created.body.id}`;
      const headers = { Authorization: `Bearer ${fake.appToken}` };
      const patch = { autoScroll: true, skin: "digibox", banner: "off", fit: "blur-fill" };
      expect((await call("PUT", `${base}/screen`, { fit: "stretch" }, headers)).status).toBe(400);
      expect((await call("PUT", `${base}/screen`, { banner: "unknown" }, headers)).status).toBe(400);
      expect((await call("PUT", `${base}/screen`, patch)).status).toBe(401);
      expect((await call("PUT", `${base}/screen`, { ...patch, nodeId: "another" }, headers)).status).toBe(400);
      expect((await call("PUT", `${base}/screen`, patch, headers)).status).toBe(204);
      expect((await call("GET", `${base}/screen`, undefined, headers)).body).toEqual(patch);
      expect(store.screenOverrides(created.body.id, "another")).toEqual({});
      const channel = { number: 3, name: "Forecast" };
      const added = await call("POST", `${base}/channels`, { ...channel, fit: "blur-fill" });
      expect((await call("GET", `${base}/presentation`)).body).toMatchObject({
        skin: "mars-cable", fit: "black", banner: "on-every-item", bannerSeconds: 3.5, ...scroll,
        channels: [{ ...channel, fit: "blur-fill" }],
      });
      const path = `/api/channels/${added.body.id}`;
      const match = { "If-Match": added.etag! };
      expect((await call("PATCH", path, { ...channel, fit: "stretch" }, match)).status).toBe(400);
      expect((await call("PATCH", path, channel, match)).status).toBe(200);
      expect((await call("GET", `${base}/presentation`)).body.channels[0]).not.toHaveProperty("fit");
      expect((await call("PATCH", base, { ...input, bannerSeconds: 0 }, { "If-Match": created.etag! })).status).toBe(400);
      expect((await call("PATCH", base, { ...input, rowsPerMinute: 0 }, { "If-Match": created.etag! })).status).toBe(400);
      await call("PUT", `${base}/screen`, {}, headers);
      expect((await call("GET", `${base}/screen`, undefined, headers)).body).toEqual({});
    } finally { store.close(); }
  });

  it("delivers every cut of a long loop in order, including Unicode titles", async () => {
    const { call, store } = await harness();
    try {
      const { body: deployment } = await call("POST", "/api/deployments", { name: "Radio", timezone: "UTC" });
      const { body: channel } = await call("POST", `/api/deployments/${deployment.id}/channels`, { number: 8, name: "Station" });
      const start = Date.now();
      const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
      await call("POST", `/api/channels/${channel.id}/blocks`, {
        title: "SHADE™", startsAt: at(0), endsAt: at(1000), segments: [{ mediaId: "clip", durationSeconds: 5 }],
      });
      const { body } = await call("GET", `/api/deployments/${deployment.id}/presentation`);
      expect(body.occurrences.map((cut: { title: string; startsAt: string }) => [cut.title, cut.startsAt]))
        .toEqual(Array.from({ length: 200 }, (_, i) => ["SHADE™", at(i * 5)]));
    } finally { store.close(); }
  });

  it("requires the dedicated viewer grant, exact deployment and direct loopback on the private route", async () => {
    const { store, cuelight, call } = await harness();
    try {
      const deployment = store.createDeployment(parseDeploymentInput({ name: "Mars", timezone: "UTC" }));
      const other = store.createDeployment(parseDeploymentInput({ name: "Other", timezone: "UTC" }));
      const { base, headers } = await projectionServer(store, cuelight, deployment.id);
      const path = `${base}/viewer-presentation`;
      expect((await fetch(path)).status).toBe(401);
      expect((await fetch(path, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
      expect((await fetch(path.replace(deployment.id, other.id), { headers })).status).toBe(403);
      expect((await fetch(path, { headers: { ...headers, "X-Forwarded-For": "127.0.0.1" } })).status).toBe(403);
      expect((await fetch(path, { headers })).status).toBe(200);
      expect((await call("GET", `/api/deployments/${deployment.id}/viewer-presentation`, undefined, headers)).status).toBe(401);
      expect((await fetch(`${base}/presentation?window=viewer`)).status).toBe(400);
      expect((await fetch(`${base}/presentation?window=viewer`, { headers })).status).toBe(400);
      expect((await fetch(`${base}/presentation`)).status).toBe(200);
    } finally { store.close(); }
  });

  it("bounds viewer playout before expanding a dense 31-day rotation with a 100-track bed", async () => {
    const tracks = Array.from({ length: 100 }, (_, i) => ({ mediaId: `radio-${i}`, durationSeconds: 300 }));
    const { store, cuelight } = await harness({ media: [
      { id: "clip", kind: "file", title: "Clip", mediaType: "video/mp4" },
      ...tracks.map(({ mediaId }) => ({ id: mediaId, kind: "file" as const, title: mediaId, mediaType: "audio/mpeg" })),
    ] });
    try {
      const day = 86400_000;
      const now = Date.now();
      const at = (ms: number) => new Date(now + ms).toISOString();
      const deployment = store.createDeployment(parseDeploymentInput({ name: "Dense", timezone: "UTC", guideHorizonSeconds: 31 * 86400 }));
      const channel = store.createChannel(deployment.id, { number: 1, name: "Fast", callsign: "", description: "", accent: "", enabled: true, standby: false });
      store.createBlock(channel.id, {
        title: "Loop", startsAt: at(-7200_000), endsAt: at(3600_000),
        segments: [{ mediaId: "clip", durationSeconds: 0.1 }], audioBed: { level: 1, policy: "replace", tracks },
      });
      store.createBlock(channel.id, { title: "Later", startsAt: at(3600_000), endsAt: at(2 * 3600_000), mediaId: "clip" });
      store.createBlock(channel.id, { title: "Long", startsAt: at(day), endsAt: at(31 * day), segments: [{ mediaId: "clip", durationSeconds: 0.1 }] });
      const { base, headers } = await projectionServer(store, cuelight, deployment.id);
      const response = await fetch(`${base}/viewer-presentation`, { headers });
      expect(response.status).toBe(200);
      const body = JSON.parse(await response.text());
      expect(body.blocks.map((b: { title: string }) => b.title)).toEqual(["Loop", "Later"]);
      expect(body.occurrences.length).toBeGreaterThanOrEqual(1800);
      expect(body.occurrences.length).toBeLessThanOrEqual(1801);
      expect(body.occurrences[0].audioBed).toMatchObject({ startsAt: at(0), tracks: [{ mediaId: "radio-24" }] });
      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(2 * 1024 * 1024);
    } finally { store.close(); }
  });

  it("authors a deployment and serves its live presentation from Cuelight media", async () => {
    const { call } = await harness();
    const deployment = await call("POST", "/api/deployments", { name: "Lineup", timezone: "UTC" });
    expect(deployment.status).toBe(201);
    expect(deployment.body.guideUrl).toBe(`http://cable.lan:4190/guide/?deployment=${deployment.body.id}`);
    const channel = await call("POST", `/api/deployments/${deployment.body.id}/channels`, { number: 4, name: "Four" });
    const now = Date.now();
    const block = await call("POST", `/api/channels/${channel.body.id}/blocks`, { playlistId: "pl", title: "Rotation", startsAt: new Date(now - 5 * 60_000).toISOString(), endsAt: new Date(now + 25 * 60_000).toISOString() });
    expect(block.status).toBe(201);
    const clash = await call("POST", `/api/channels/${channel.body.id}/blocks`, { mediaId: "clip", startsAt: new Date(now).toISOString(), endsAt: new Date(now + 60_000).toISOString() });
    expect([clash.status, clash.body.error]).toEqual([409, 'overlaps block "Rotation" on this channel']);

    const presentation = await call("GET", `/api/deployments/${deployment.body.id}/presentation`);
    expect(presentation.status).toBe(200);
    expect(presentation.body.channels).toEqual([expect.objectContaining({ id: channel.body.id, number: 4 })]);
    expect(presentation.body.occurrences.map((item: { media: { mediaId: string }; startsAt: string }) => [item.media.mediaId, item.startsAt])).toEqual([
      ["clip", new Date(now - 5 * 60_000).toISOString()],
      ["clip", new Date(now + 5 * 60_000).toISOString()],
      ["clip", new Date(now + 15 * 60_000).toISOString()],
    ]);
  });

  it("accepts catalog durations and still requires a manual duration when absent", async () => {
    const { call, store } = await harness({ media: [
      { id: "clip", kind: "file", title: "Clip", durationSeconds: 5 },
      { id: "still", kind: "file", title: "Still", mediaType: "image/png", durationSeconds: null },
    ] });
    try {
      const deployment = (items: { mediaId: string; durationSeconds?: number }[]) => ({
        name: "Lineup", timezone: "UTC", bumperPools: [{ id: "spots", items }],
      });
      const missing = await call("POST", "/api/deployments", deployment([{ mediaId: "still" }]));
      expect([missing.status, missing.body.field]).toEqual([400, "durationSeconds"]);
      const created = await call("POST", "/api/deployments", deployment([{ mediaId: "clip" }, { mediaId: "still", durationSeconds: 12 }]));
      expect(created.status).toBe(201);
      expect(created.body.bumperPools[0].items).toEqual([{ mediaId: "clip" }, { mediaId: "still", durationSeconds: 12 }]);

      const channel = await call("POST", `/api/deployments/${created.body.id}/channels`, { number: 1, name: "One" });
      const addBlock = (durationSeconds?: number) => call("POST", `/api/channels/${channel.body.id}/blocks`, {
        startsAt: "2026-10-04T12:00:00Z", endsAt: "2026-10-04T13:00:00Z",
        segments: [{ mediaId: "clip" }, { mediaId: "still", durationSeconds }],
      });
      const invalidBlock = await addBlock();
      expect([invalidBlock.status, invalidBlock.body.field]).toEqual([400, "durationSeconds"]);
      const block = await addBlock(12);
      expect(block.status).toBe(201);
      expect(block.body.segments).toEqual([{ mediaId: "clip", repeat: 1 }, { mediaId: "still", durationSeconds: 12, repeat: 1 }]);
    } finally { store.close(); }
  });

  it("requires the current ETag to edit", async () => {
    const { call } = await harness();
    const deployment = await call("POST", "/api/deployments", { name: "Lineup", timezone: "UTC" });
    const missing = await call("PATCH", `/api/deployments/${deployment.body.id}`, { name: "X", timezone: "UTC" });
    expect(missing.status).toBe(409);
    const updated = await call("PATCH", `/api/deployments/${deployment.body.id}`, { name: "X", timezone: "UTC" }, { "If-Match": deployment.etag! });
    expect([updated.status, updated.body.version, updated.etag]).toEqual([200, 2, '"v2"']);
    const stale = await call("DELETE", `/api/deployments/${deployment.body.id}`, undefined, { "If-Match": deployment.etag! });
    expect(stale.status).toBe(409);
    const invalid = await call("POST", "/api/deployments", { name: "Bad", timezone: "UTC", theme: "pastel" });
    expect([invalid.status, invalid.body.field]).toEqual([400, "theme"]);
  });

  it("adds the guide to Cuelight as an app-access web media item", async () => {
    const { call, fake } = await harness();
    const deployment = await call("POST", "/api/deployments", { name: "Lineup", timezone: "UTC" });
    const added = await call("POST", `/api/deployments/${deployment.body.id}/cuelight-media`);
    expect(added.status).toBe(200);
    expect(added.body.media).toMatchObject({ kind: "web", url: deployment.body.guideUrl, appAccess: true, title: "Cable · Lineup" });
    expect(added.body.deployment.cuelightMediaId).toBe(added.body.media.id);

    // Re-adding a URL Cuelight already knows enables app access on that item instead of duplicating it.
    fake.media.get(added.body.media.id)!.appAccess = false;
    const again = await call("POST", `/api/deployments/${deployment.body.id}/cuelight-media`);
    expect([again.body.media.id, again.body.media.appAccess]).toEqual([added.body.media.id, true]);
  });

  it("hands back the guide URL when the token cannot write media", async () => {
    const { call } = await harness({ scopes: ["media_read"] });
    const status = await call("GET", "/api/cuelight/status");
    expect(status.body).toMatchObject({ reachable: true, canWriteMedia: false });
    const deployment = await call("POST", "/api/deployments", { name: "Lineup", timezone: "UTC" });
    const refused = await call("POST", `/api/deployments/${deployment.body.id}/cuelight-media`);
    expect([refused.status, refused.body.guideUrl]).toEqual([403, deployment.body.guideUrl]);
  });

  it("lists the Cuelight library for pickers and proxies thumbnails", async () => {
    const { call, app } = await harness();
    const media = await call("GET", "/api/cuelight/media?kind=file");
    expect(media.body.items.map((item: { id: string }) => item.id)).toEqual(["clip"]);
    const playlists = await call("GET", "/api/cuelight/playlists");
    expect(playlists.body.items.map((item: { name: string }) => item.name)).toEqual(["Rotation"]);
    const thumbnail = await app.request("/api/media/clip/thumbnail");
    expect([thumbnail.status, thumbnail.headers.get("Content-Type")]).toEqual([200, "image/svg+xml"]);
    expect((await app.request("/api/media/nope/thumbnail")).status).toBe(404);
  });

  it("relays phone input, game registrations and renewal with the screen's credential only", async () => {
    const { app, fake, call } = await harness();
    const headers = { Authorization: `Bearer ${fake.appToken}` };
    const events = "/api/v1/app/remote/events";
    fake.pressKey("ArrowUp");
    fake.pressKey("ArrowDown");
    const poll = await app.request(`${events}?after=1&waitSeconds=0`, { headers });
    expect(await poll.json()).toEqual({ events: [{ sequence: 2, type: "key", key: "ArrowDown" }], nextSequence: 2 });
    expect(poll.headers.has("Access-Control-Allow-Origin")).toBe(false);
    expect((await call("POST", "/api/v1/app/remote/controls", { revision: "test", controls: null }, headers)).status).toBe(204);
    expect((await call("POST", "/api/v1/app/token:renew", undefined, headers)).body.token).toBe(fake.appToken);
    expect((await app.request(events, { headers: { Authorization: `Bearer ${fake.operatorToken}` } })).status).toBe(401);
    expect((await app.request(`${events}?access_token=${fake.appToken}`)).status).toBe(401);
    expect((await app.request(events, { headers: { Origin: "null" } })).status).toBe(401);
  });

  it("keeps a pre-upgrade poll on 0.5.2 and never uses the operator token", async () => {
    const command = { key: "ChannelUp", id: randomUUID(), expiresAt: new Date(Date.now() + 45000).toISOString() };
    const { call, fake } = await harness({ legacyTune: () => ({ command }) });
    const headers = { Authorization: `Bearer ${fake.appToken}` };
    const path = "/api/v1/app/remote/tuning";
    expect((await call("POST", path, { state: "guide" }, headers)).body).toEqual({ command });
    expect((await call("POST", path, { state: "guide" }, { Authorization: `Bearer ${fake.operatorToken}` })).status).toBe(401);
  });

  it("bridges an open 0.5.2 guide without retargeting an old receipt or confirming a phone change", async () => {
    const id = randomUUID(), expiresAt = new Date(Date.now() + 45000).toISOString();
    const signal = { type: "cable.tune.v1", id, generation: 2, expiresAt, payload: { key: "ChannelDown" } };
    const reports: Record<string, unknown>[] = [];
    const { call, fake } = await harness({ signals: report => {
      reports.push(report);
      return { generation: 2, signal: reports.length === 1 ? signal : null };
    } });
    const headers = { Authorization: `Bearer ${fake.appToken}` };
    const path = "/api/v1/app/remote/tuning";
    const channel = { id: randomUUID(), name: "Movie Night", number: 3 };
    const command = (await call("POST", path, { state: "playing", channel, ack: randomUUID(), ackChannelId: channel.id }, headers)).body.command;
    expect(command).toEqual({ id: `sig:${id}`, key: "ChannelDown", expiresAt });
    expect(reports[0]).not.toHaveProperty("ack");
    expect(reports[0]).not.toHaveProperty("causedBy");
    const target = { ...channel, number: 2, id: randomUUID() };
    const receipt = { ack: command.id, ackChannelId: target.id };
    await call("POST", path, { ...receipt, state: "opening", channel: target }, headers);
    await call("POST", path, { ...receipt, state: "playing", channel: target, program: "Shorts" }, headers);
    await call("POST", path, { ...receipt, state: "playing", channel, rejected: true }, headers);
    // A phone retune to the same target during opening is indistinguishable
    // from normal playback on 0.5.2: both echo the original receipt.
    expect(reports[1]).toMatchObject({ state: { state: "opening", channel: target },
      ack: { id, result: "accepted", status: { channelId: target.id, legacy: true } } });
    expect(reports[1]).not.toHaveProperty("causedBy");
    expect(reports[2]).toMatchObject({ state: { state: "playing", channel: target, program: "Shorts" } });
    expect(reports[2]).not.toHaveProperty("causedBy");
    expect(reports[3]).toMatchObject({ state: { state: "playing", channel }, ack: { id, result: "failed" } });
    expect(reports[3]).not.toHaveProperty("causedBy");
    expect(reports[3]!.seq).toBeGreaterThan(Number(reports[2]!.seq));
    expect((await call("POST", path, { state: "guide", padding: "x".repeat(16384) }, headers)).status).toBe(413);
  });

  it("reserves newer sequences for the replacement guide, even within the same millisecond", async ({ onTestFinished }) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    onTestFinished(() => clock.mockRestore());
    const reports: Record<string, unknown>[] = [];
    const { call, fake } = await harness({ signals: report => {
      reports.push(report);
      return { generation: 2, signal: null };
    } });
    const headers = { Authorization: `Bearer ${fake.appToken}` };
    const sequence = "/api/v1/app/signals:sequence";
    expect((await call("GET", sequence)).status).toBe(401);
    expect((await call("GET", sequence, undefined, { Authorization: `Bearer ${fake.operatorToken}` })).status).toBe(401);
    await call("POST", "/api/v1/app/remote/tuning", { state: "guide" }, headers);
    const first = (await call("GET", sequence, undefined, headers)).body.seq;
    const second = (await call("GET", sequence, undefined, headers)).body.seq;
    expect(first).toBeGreaterThan(Number(reports[0]!.seq));
    expect(second).toBeGreaterThan(first);
    await call("POST", "/api/v1/app/remote/tuning", { state: "guide" }, headers);
    expect(reports[1]!.seq).toBeGreaterThan(second);
  });

  it("relays a local channel choice with the screen's revision and rejects stale or unauthenticated changes", async () => {
    const { call, fake } = await harness({ choiceRevision: 1 });
    const headers = { Authorization: `Bearer ${fake.appToken}` };
    const path = "/api/v1/app/choice";
    const sequence = () => call("GET", "/api/v1/app/signals:sequence", undefined, headers);
    const body = { expectedChoiceRevision: (await sequence()).body.choiceRevision };
    expect((await call("POST", `${path}?access_token=${fake.appToken}`, body)).status).toBe(401);
    expect((await call("POST", path, body, { Authorization: `Bearer ${fake.operatorToken}` })).status).toBe(401);
    expect((await call("POST", path, body, headers)).body).toEqual({ choiceRevision: 2 });
    expect((await call("POST", path, body, headers)).status).toBe(412);
    expect((await sequence()).body.choiceRevision).toBe(2);
  });

  it("relays signals only with the app bearer, not query credentials or any player route", async () => {
    const reports: object[] = [];
    const { call, fake } = await harness({ signals: report => {
      reports.push(report);
      return { generation: 2, signal: null };
    } });
    const headers = { Authorization: `Bearer ${fake.appToken}` };
    const path = "/api/v1/app/signals:exchange";
    const body = { state: { state: "guide" }, seq: 1, waitSeconds: 10 };
    expect((await call("POST", path, body, headers)).body).toEqual({ generation: 2, signal: null });
    expect((await call("POST", `${path}?access_token=${fake.appToken}`, body)).status).toBe(401);
    expect((await call("POST", path, body, { Authorization: `Bearer ${fake.operatorToken}` })).status).toBe(401);
    expect((await call("POST", "/api/v1/player/signals:exchange", body, headers)).status).toBe(404);
    expect(reports).toEqual([body]);
  });

  it("streams authenticated media without opening a general controller proxy", async () => {
    const { app, fake } = await harness();
    const media = "/api/v1/app/media/clip/content";
    expect((await app.request(media)).status).toBe(401);
    const response = await app.request(`${media}?access_token=${fake.appToken}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect(response.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(await response.text()).toContain("<svg");
    for (const path of ["/api/v1/operator/me", "/api/v1/app/operator/me", "/api/v1/app/media", "/api/v1/app/media/a%2Fb/content", "/api/v1/app/remote/controls"]) {
      expect((await app.request(path, { headers: { Authorization: `Bearer ${fake.operatorToken}` } })).status).toBe(404);
    }
    expect(fake.requests).toEqual(["GET /api/v1/app/media/clip/content"]);
  });

  it("preserves the app range across a brief outage without replaying commands or denials", async () => {
    const seen: Request[] = [];
    const { promise, resolve } = Promise.withResolvers<AddressInfo>();
    servers.push(serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
      seen.push(request);
      if (request.method === "POST") return new Response(null, { status: 503 });
      if (request.headers.get("Authorization") !== "Bearer screen") return new Response(null, { status: 401 });
      if (seen.length === 1) return new Response("Restarting", { status: 503 });
      return new Response("end", { status: 206, headers: { "Content-Range": "bytes 7-9/10" } });
    } }, resolve));
    const client = new CuelightClient({ url: `http://127.0.0.1:${(await promise).port}`, token: "operator" });
    const url = "http://cable/api/v1/app/media/clip/content?v=revision";
    const response = await client.guideRequest(new Request(url, {
      headers: { Authorization: "Bearer screen", Range: "bytes=7-", "If-Range": '"file"' },
    }));
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 7-9/10");
    expect(await response.text()).toBe("end");
    expect(seen.map(req => [req.headers.get("range"), req.headers.get("if-range"), new URL(req.url).search]))
      .toEqual(Array(2).fill(["bytes=7-", '"file"', "?v=revision"]));
    expect((await client.guideRequest(new Request(url, { headers: { Authorization: "Bearer denied" } }))).status).toBe(401);
    expect((await client.guideRequest(new Request("http://cable/api/v1/app/token:renew", {
      method: "POST", headers: { Authorization: "Bearer screen" },
    }))).status).toBe(503);
    expect(seen.map(r => r.method)).toEqual(["GET", "GET", "GET", "POST"]);
  });

  it("stops retrying content on disconnect or sustained upstream failure", async () => {
    const { promise, resolve } = Promise.withResolvers<AddressInfo>();
    const first = Promise.withResolvers<void>();
    let attempts = 0;
    servers.push(serve({ hostname: "127.0.0.1", port: 0, fetch: () => {
      attempts++;
      first.resolve();
      return new Response(null, { status: 504 });
    } }, resolve));
    const client = new CuelightClient({ url: `http://127.0.0.1:${(await promise).port}`, token: "operator" });
    const get = (signal?: AbortSignal) => client.guideRequest(new Request("http://cable/api/v1/app/media/clip/content",
      { headers: { Authorization: "Bearer screen" }, signal }));
    const controller = new AbortController();
    const pending = get(controller.signal);
    await first.promise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 502 });
    expect(attempts).toBe(1);
    const result = await get();
    expect(result.status).toBe(504);
    expect(attempts).toBeGreaterThan(2);
    expect(attempts).toBeLessThanOrEqual(7);
  }, 8000);

  it("reports an unreachable Cuelight as a bad gateway", async () => {
    const store = new Store(":memory:");
    const cuelight = new CuelightClient({ url: "http://127.0.0.1:9", token: "t" });
    const app = createApp({ store, cuelight, catalog: new CachedCatalog(cuelight), publicUrl: "http://cable.lan" });
    const response = await app.request("/api/cuelight/playlists");
    expect(response.status).toBe(502);
    expect((await response.json() as { error: string }).error).toMatch(/unreachable/);
  });
});
