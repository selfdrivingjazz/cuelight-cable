import { once } from "node:events";
import { gzipSync } from "node:zlib";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Agent, buildConnector, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, expect, it, vi } from "vitest";
import { createViewer } from "./viewer.ts";

const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map(async server => {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  }));
});

async function listen(server: Server) {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const video = "/viewer/media/clip/content";
const presentation = "/viewer/presentation";
const weather = "https://weather.example/forecast";
async function station(publicScheme?: "https" | "http") {
  const now = Date.now();
  const time = { startsAt: new Date(now - 60_000), endsAt: new Date(now + 3600_000) };
  const cut = { ...time, channelId: "live", id: "one", title: "On air", credit: "private source", artifactRevision: "digest",
    media: { kind: "video", mediaId: "clip", mime: "video/mp4" },
    audioBed: { startsAt: time.startsAt, tracks: [{ mediaId: "bed", artifactRevision: "digest", durationSeconds: 20 }] } };
  const guide = {
    revision: { stale: false, generatedAt: new Date(now) }, bridge: { state: "online" }, blocks: [],
    channels: [{ id: "live", enabled: true }, { id: "off", enabled: true, standbyMessage: "Off air" }, { id: "hidden", enabled: false }],
    occurrences: [cut, ...["off", "hidden"].map(channelId => ({ ...cut, channelId, media: { ...cut.media, mediaId: channelId } })),
      { ...cut, endsAt: new Date(now - 1000), media: { ...cut.media, mediaId: "yesterday" } },
      { ...cut, startsAt: new Date(now + 600_000), media: { ...cut.media, mediaId: "later" } },
      { ...cut, media: { kind: "web", mediaId: "weather", url: weather } },
      { ...cut, media: { kind: "web", mediaId: "game", url: "https://private.example/game" } }],
  };
  const held = new Set<ServerResponse>();
  const state = { offline: false, oversized: false, redirect: false, scopes: ["media_read"], hold: false, etag: '"digest"', upstream: [] as string[] };
  const upstream = await listen(createServer((req, res) => {
    state.upstream.push(req.url!);
    if (req.url === "/api/deployments/mars/viewer-presentation" && req.headers.authorization === "Bearer private-cable" && !state.offline) {
      if (state.redirect) return res.writeHead(302, { Location: "/unexpected" }).end();
      if (state.oversized) {
        // Valid JSON with a tiny compressed Content-Length. The decoded stream
        // must be rejected before it can grant an otherwise playable station.
        res.setHeader("Content-Encoding", "gzip");
        return res.end(gzipSync(JSON.stringify(guide) + " ".repeat(8 * 1024 * 1024)));
      }
      if (req.headers["accept-encoding"] === "gzip") {
        res.setHeader("Content-Encoding", "gzip");
        return res.end(gzipSync(JSON.stringify(guide)));
      }
      return res.end(JSON.stringify(guide));
    }
    if (req.headers.authorization !== "Bearer private") return res.writeHead(401).end();
    if (req.url === "/api/v1/operator/me") return res.end(JSON.stringify({ scopes: state.scopes }));
    if (req.url !== "/api/v1/media/clip/content" && !/^\/api\/v1\/media\/bed\d*\/content$/.test(req.url!)) return res.writeHead(404).end();
    res.setHeader("Content-Type", req.url!.includes("bed") ? "audio/mpeg" : "video/mp4");
    res.setHeader("ETag", state.etag);
    res.setHeader("Set-Cookie", "operator=private");
    if (state.hold) {
      held.add(res);
      return res.write("x");
    }
    if (req.headers.range === "bytes=1-2") return res.writeHead(206, { "Content-Range": "bytes 1-2/4" }).end("bc");
    res.end("abcd");
  }));
  const start = (deployment: string, cable = upstream) => listen(createViewer({
    cable, control: upstream, deployment, publicScheme, token: "private", cableToken: "private-cable", web: new Set([weather]), bytesPerSecond: 12500000,
    assets: new Map([["/", { data: Buffer.from("guide"), type: "text/html" }]]),
  }));
  const base = await start("mars");
  const get = (path: string, headers: Record<string, string> = {}, method = "GET") => fetch(base + path, { method, headers });
  async function grant(ip?: string) {
    const result = await get(presentation, ip ? { "X-Real-IP": ip } : {});
    expect(result.status).toBe(200);
    return result.headers.get("set-cookie")!.split(";")[0]!;
  }
  return { state, guide, held, get, start, grant, upstream };
}

it("reads the compressed guide on Cable's Fetch-blocked default port without following redirects", async () => {
  const { start, upstream, state } = await station();
  // Exercise the real origin and HTTP client without reserving a developer's 4190.
  const previous = getGlobalDispatcher();
  const connect = buildConnector({});
  const agent = new Agent({ connect(options, callback) {
    return connect(options.port === "4190" ? { ...options, port: new URL(upstream).port } : options, callback);
  } });
  setGlobalDispatcher(agent);
  try {
    const base = await start("mars", "http://127.0.0.1:4190");
    const response = await fetch(base + presentation);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ channels: [{ id: "live" }] });
    state.redirect = true;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16_000);
    const denied = await fetch(base + presentation);
    expect(denied.status).toBe(503);
    expect(denied.headers.has("set-cookie")).toBe(false);
    expect(state.upstream).not.toContain("/unexpected");
  } finally {
    setGlobalDispatcher(previous);
    await agent.close();
  }
});

it("serves only exact paths and methods; no private fallthrough", async () => {
  const { get, state } = await station();
  const root = await get("/");
  expect(await root.text()).toBe("guide");
  const id = "d0fe4f53-b401-49aa-9d96-46b5625470fe";
  for (const path of ["/?ch=1", "/?ch=66", "/?ch=9999", `/?ch=${id}`]) {
    const page = await get(path);
    expect(await page.text()).toBe("guide");
    expect(page.headers.get("content-security-policy")).toBe(root.headers.get("content-security-policy"));
  }
  for (const value of ["", "10000", "<", "%00", "/", "%20", "channel-1", id.slice(1), id + "0", "a".repeat(36)]) {
    expect((await get(`/?ch=${value}`)).status, value).toBe(404);
  }
  for (const path of ["/?ch=66&deployment=other", "/?ch=1&ch=2", `${presentation}?ch=66`, `${video}?ch=66`]) {
    expect((await get(path)).status, path).toBe(404);
  }
  for (const path of ["/editor/", "/index.html", "/guide/", "/assets/editor.js", "/skins/unknown.json", "/mcp", "/node/", "/api/media", "/api/config", "/api/v1/app/context", "/api/v1/media", "/api/media/clip/thumbnail", "/api/deployments/other/presentation", "/viewer/other/presentation", "/viewer/media/clip/thumbnail", "/?deployment=other", `${presentation}?id=other`, `${video}?access_token=x`, "/bell-below/", "/doom-tv/"]) {
    expect((await get(path)).status, path).toBe(404);
  }
  for (const method of ["OPTIONS", "PUT", "POST", "DELETE", "PATCH"]) expect((await get(presentation, {}, method)).status).toBe(405);
  expect((await get(`/viewer/media/${"a".repeat(80)}/content`)).status).toBe(403);
  expect((await get(`/viewer/media/${"a".repeat(81)}/content`)).status).toBe(404);
  expect(state.upstream).toEqual([]);
});

it.each([undefined, "http"] as const)("requires a fresh, intact grant for this IP and deployment (scheme: %s)", async scheme => {
  const { get, grant, start } = await station(scheme);
  const cookie = await grant();
  expect((await get(video)).status).toBe(403);
  expect((await get(video, { cookie: cookie.slice(0, -1) + (cookie.endsWith("x") ? "y" : "x") })).status).toBe(403);
  expect((await get(video, { cookie, "X-Real-IP": "192.0.2.1" })).status).toBe(403);
  const other = await start("other");
  expect((await fetch(other + video, { headers: { cookie } })).status).toBe(403);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 181_000);
  expect((await get(video, { cookie })).status).toBe(403);
});

it.each([undefined, "http"] as const)("issues a usable media cookie according to configuration, not forwarded headers (scheme: %s)", async scheme => {
  const { get } = await station(scheme);
  const plain = scheme === "http";
  const response = await get(presentation, { "X-Forwarded-Proto": plain ? "https" : "http" });
  const [cookie, ...attributes] = response.headers.get("set-cookie")!.split("; ");
  expect(cookie!.split("=")[0]).toBe(plain ? "CableViewer" : "__Host-CableViewer");
  const scope = plain ? ["Path=/viewer/media/"] : ["Path=/", "Secure"];
  expect(attributes.sort()).toEqual([...scope, "HttpOnly", "SameSite=Strict", "Max-Age=180"].sort());
  const range = await get(video, { cookie: cookie!, Range: "bytes=1-2" });
  expect(range.status).toBe(206);
  expect(await range.text()).toBe("bc");
  const otherName = plain ? "__Host-CableViewer" : "CableViewer";
  expect((await get(video, { cookie: cookie!.replace(/^[^=]+/, otherName) })).status).toBe(403);
});

it("projects approved web programs only and grants only recent scheduled files and beds", async () => {
  const { get, guide, state } = await station();
  const response = await get(presentation);
  const set = response.headers.get("set-cookie")!;
  const cookie = set.split(";")[0]!;
  const body = await response.text();
  expect(body).toContain(weather);
  expect(body).toContain("Unavailable in browser");
  expect(body).not.toMatch(/private|hidden|yesterday|later/);
  for (const id of ["unscheduled", "off", "hidden", "weather", "game", "later", "yesterday"]) {
    expect((await get(`/viewer/media/${id}/content`, { cookie })).status).toBe(404);
  }
  expect(state.upstream).not.toContainEqual(expect.stringContaining("/media/"));
  expect((await get("/viewer/media/bed/content", { cookie })).status).toBe(200);
  guide.occurrences = [];
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16_000);
  expect((await get(video, { cookie })).status).toBe(404);
});

it.each([
  { elapsed: 99 * 120 + 90, duration: 1800, audible: [99, 0, 1] },
  { elapsed: 42 * 120 + 90, duration: 30, audible: [42] },
  { elapsed: 3 * 120 + 60, duration: 1800, audible: [3, 4] },
])("grants only overlapping slots of a 100-track bed at $elapsed seconds", async ({ elapsed, duration, audible }) => {
  const { get, guide, state } = await station();
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const cut = guide.occurrences[0]!;
  guide.occurrences = [cut];
  cut.audioBed.startsAt = new Date(now - elapsed * 1000);
  cut.audioBed.tracks = Array.from({ length: 100 }, (_, i) => ({ mediaId: `bed${i}`, artifactRevision: "digest", durationSeconds: 120 }));
  cut.endsAt = new Date(now + duration * 1000);
  const result = await get(presentation);
  expect(await result.json()).toMatchObject({
    occurrences: [{ audioBed: {
      startsAt: new Date(now - elapsed % 120 * 1000).toISOString(),
      tracks: audible.map(i => ({ mediaId: `bed${i}` })),
    } }],
  });
  const cookie = result.headers.get("set-cookie")!.split(";")[0]!;
  for (let i = 0; i < 100; i++) {
    const response = await get(`/viewer/media/bed${i}/content`, { cookie }, "HEAD");
    expect(response.status, `track ${i}`).toBe(audible.includes(i) ? 200 : 404);
  }
  expect(state.upstream.filter(path => path.includes("/media/"))).toHaveLength(audible.length);
});

it("does not loop a clipped bed into a blocked web cut during projection transit", async () => {
  const { guide, get, grant, state } = await station();
  const generated = guide.revision.generatedAt.getTime();
  vi.spyOn(Date, "now").mockReturnValue(generated + 5000);
  const bed = { startsAt: new Date(generated), tracks: [
    { mediaId: "bed0", durationSeconds: 60, artifactRevision: "digest" },
    { mediaId: "bed1", durationSeconds: 120, artifactRevision: "digest" },
  ] };
  const boundary = new Date(generated + 60_000);
  guide.occurrences = [
    { ...guide.occurrences[0]!, startsAt: new Date(generated), endsAt: boundary, audioBed: bed,
      media: { kind: "web", mediaId: "blocked", url: "https://private.example/game" } },
    { ...guide.occurrences[0]!, startsAt: boundary, audioBed: bed },
  ];
  const cookie = await grant();
  expect((await get("/viewer/media/bed0/content", { cookie })).status).toBe(404);
  expect(state.upstream).not.toContain("/api/v1/media/bed0/content");
  expect((await get("/viewer/media/bed1/content", { cookie })).status).toBe(200);
});

it("rejects a compressed response over the decoded byte cap without a grant", async () => {
  const { state, get } = await station();
  state.oversized = true;
  const response = await get(presentation);
  expect(response.status).toBe(503);
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(await response.text()).toBe("Off air");
});

it("relays a single range and HEAD without upstream credentials, pins the digest", async () => {
  const { get, grant, state } = await station();
  const cookie = await grant();
  const response = await get(video, { cookie, Range: "bytes=1-2", Authorization: "Bearer unrelated" });
  expect(response.status).toBe(206);
  expect(response.headers.get("Content-Range")).toBe("bytes 1-2/4");
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(await response.text()).toBe("bc");
  expect((await get(video, { cookie }, "HEAD")).status).toBe(200);
  expect((await get(video, { cookie, Range: "bytes=1-2,3-4" })).status).toBe(416);
  state.etag = '"changed"';
  expect((await get(video, { cookie })).status).toBe(502);
});

it.each(["offline", "overprivileged"])("fails closed when %s", async reason => {
  const { get, state } = await station();
  if (reason === "offline") state.offline = true;
  else state.scopes.push("media_write");
  const response = await get(presentation);
  expect(response.status).toBe(503);
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(await response.text()).toBe("Off air");
});

it("caps simultaneous streams per IP and globally, releasing slots after completion", async () => {
  const { get, grant, state, held } = await station();
  state.hold = true;
  const pending: Response[] = [];
  for (let i = 1; i <= 8; i++) {
    const ip = `192.0.2.${i}`;
    const headers = { cookie: await grant(ip), "X-Real-IP": ip };
    pending.push(...await Promise.all(Array.from({ length: 6 }, () => get(video, headers))));
    expect((await get(video, headers)).status).toBe(429);
  }
  expect(held.size).toBe(48);
  const cookie = await grant();
  expect((await get(video, { cookie })).status).toBe(429);
  state.hold = false;
  for (const response of held) response.end();
  await Promise.all(pending.map(response => response.text()));
  expect((await get(video, { cookie })).status).toBe(200);
});
