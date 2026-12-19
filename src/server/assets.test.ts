import { randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { expect, it } from "vitest";
import { createApp } from "./app.ts";
import { selectAssets } from "./assets.ts";
import { configFromEnv } from "./config.ts";
import { CachedCatalog, CuelightClient } from "./cuelight.ts";
import { parseBlockInput, parseChannelInput, parseDeploymentInput } from "./domain.ts";
import { buildPresentation } from "./presentation.ts";
import { presentationView, slicedView } from "./schemas.ts";
import { Store } from "./store.ts";
import { createFakeCuelight } from "./testing/fakeCuelight.ts";

it("bounds a dense looping channel without displacing its live item", async ({ onTestFinished }) => {
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  const deployment = store.createDeployment(parseDeploymentInput({ name: "Station", timezone: "UTC" }));
  const tuned = store.createChannel(deployment.id, parseChannelInput({ number: 2, name: "Clips" }));
  const now = Date.parse("2026-10-01T12:00:00Z");
  const ids = Array.from({ length: 130 }, () => randomUUID());
  for (let i = 0; i < ids.length; i += 65) {
    store.createBlock(tuned.id, parseBlockInput({
      startsAt: new Date(now + i * 1000).toISOString(), endsAt: new Date(now + (i + 65) * 1000).toISOString(),
      segments: ids.slice(i, i + 65).map(mediaId => ({ mediaId, durationSeconds: 1 })),
    }));
  }
  const assets = await selectAssets(store, {
    async media(id) {
      return { id, title: id, kind: "file", tags: [], appAccess: false, version: 1, createdBy: "", updatedBy: "", createdAt: "", updatedAt: "",
        artifact: { digest: "a".repeat(64), state: "ready", size: 2048, mediaType: "video/mp4" } };
    },
    async playlist() { throw new Error("Unexpected playlist lookup"); },
  }, deployment.id, { channelId: tuned.id }, now);
  expect(assets).toEqual(ids.slice(0, 128).map((id, priority) => ({ id, priority })));
});

it("nominates only published current and upcoming files with the app and deployment grants", async ({ onTestFinished }) => {
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  const current = randomUUID(), next = randomUUID(), spot = randomUUID(), bed = randomUUID(), last = randomUUID();
  const spare = randomUUID(), late = randomUUID(), hidden = randomUUID(), other = randomUUID(), web = randomUUID();
  const upstream = createFakeCuelight({ media: [current, next, spot, bed, last, spare, late, hidden, other, web].map(id => ({
    id, title: id, kind: id === web ? "web" : "file", url: id === web ? "https://example.org/" : undefined,
    mediaType: id === bed || id === last ? "audio/mpeg" : "video/mp4",
  })) });
  const sent: { auth: string | null; app: string | null; body: unknown }[] = [];
  const { promise, resolve } = Promise.withResolvers<number>();
  const server = serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    if (new URL(request.url).pathname !== "/api/v1/app-assets/nominations") return upstream.app.fetch(request);
    sent.push({ auth: request.headers.get("Authorization"), app: request.headers.get("X-Cuelight-App-Token"), body: await request.json() });
    return new Response(null, { status: 204 });
  } }, info => resolve(info.port));
  onTestFinished(() => { server.close(); });
  const cuelight = new CuelightClient({ url: `http://127.0.0.1:${await promise}`, token: upstream.operatorToken });
  const catalog = new CachedCatalog(cuelight);
  const deployment = store.createDeployment(parseDeploymentInput({ name: "TV", timezone: "UTC",
    bumperPools: [{ id: "spots", items: [{ mediaId: spot, durationSeconds: 10 }] }] }));
  const second = store.createDeployment(parseDeploymentInput({ name: "Other", timezone: "UTC" }));
  const id = deployment.id;
  const channel = (number: number, enabled = true, deploymentId = id) => store.createChannel(deploymentId,
    parseChannelInput({ name: `Channel ${number}`, enabled, number })).id;
  const one = channel(1), tuned = channel(2), off = channel(3, false), foreign = channel(4, true, second.id);
  const now = Date.now();
  const at = (s: number) => new Date(now + s * 1000).toISOString();
  const book = (channelId: string, mediaId: string, from = -60, to = 1800) => store.createBlock(channelId,
    parseBlockInput({ mediaId, startsAt: at(from), endsAt: at(to) }));
  book(one, spare);
  book(off, hidden);
  book(foreign, other);
  book(channel(5), web);
  book(tuned, late, 1820, 2400);
  store.createBlock(tuned, parseBlockInput({ startsAt: at(-65), endsAt: at(1600), padding: { intervalMinutes: 1, breakSeconds: 10 },
    segments: [{ mediaId: current, durationSeconds: 100 }, { mediaId: next, durationSeconds: 100 }],
    audioBed: { tracks: [{ mediaId: last, durationSeconds: 60 }, { mediaId: bed, durationSeconds: 300 }] } }));
  const opts = { store, cuelight, catalog, publicUrl: "https://cable.example.org" };
  const token = randomUUID();
  const env = { CUELIGHT_URL: "https://example.org", CUELIGHT_TOKEN: "operator", CABLE_APP_ASSETS: JSON.stringify([{ deploymentId: id, token }]) };
  const { appAssets } = configFromEnv(env);
  expect(() => configFromEnv({ ...env, CABLE_APP_ASSETS: `bad-${token}` })).toThrow(/^Invalid CABLE_APP_ASSETS configuration$/);
  const app = createApp({ ...opts, appAssets });
  const base = `/api/deployments/${id}`;
  const request = (body: object, target = app, credential = upstream.appToken) => target.request(`${base}/assets`, {
    method: "POST", headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  expect((await request({})).status).toBe(403);
  store.setDeploymentCuelightMedia(id, "wrong-guide");
  expect((await request({})).status).toBe(403);
  store.setDeploymentCuelightMedia(id, "guide-media");
  expect((await request({}, createApp(opts))).status).toBe(403);
  expect((await request({}, app, "invalid")).status).toBe(401);
  expect((await request({ channelId: foreign })).status).toBe(400);
  expect((await request({ channelId: off })).status).toBe(400);
  expect((await request({ assets: [{ id: other }] })).status).toBe(400);
  expect(sent).toEqual([]);
  const payload = await (await app.request(`${base}/presentation`)).json();
  expect(JSON.stringify(payload)).not.toContain(token);
  const { assetRevision } = presentationView.parse(payload);
  expect(assetRevision).toMatch(/^[0-9a-f]{64}$/);
  expect((await request({ channelId: tuned })).status).toBe(204);
  expect(sent).toEqual([{ auth: `Bearer ${token}`, app: upstream.appToken, body: { deploymentId: id,
    assets: [current, bed, spot, next, last].map((id, priority) => ({ id, priority })) } }]);
  expect((await selectAssets(store, catalog, id, { channelId: tuned }, now + 36_000))[0]?.id).toBe(spot);
  expect(await selectAssets(store, catalog, id, {}, now)).toEqual([]);
  const picture = "a".repeat(64);
  const aliases = {
    playlist: (key: string) => catalog.playlist(key),
    async media(key: string) {
      const entry = await catalog.media(key);
      if (!entry?.artifact) return entry;
      // A separate later media ID points at the same bytes as the live film.
      const digest = key === current || key === next ? picture : key === bed ? "b".repeat(64) : "c".repeat(64);
      return { ...entry, artifact: { ...entry.artifact, digest } };
    },
  };
  const legacy = await selectAssets(store, aliases, id, { channelId: tuned, lookaheadOnly: true }, now);
  expect(legacy.map(item => item.id)).toEqual([spot, last]);
  const streaming = await selectAssets(store, aliases, id, { channelId: tuned, streaming: [picture] }, now);
  expect(streaming.map(item => item.id)).toEqual([bed, spot, last]);
  const idle = await selectAssets(store, catalog, id, { channelId: tuned, adjacent: true }, now);
  expect(idle.map(item => item.id)).toEqual([current, bed, spot, next, last, spare]);
  const later = channel(6);
  book(later, other);
  const capped = await selectAssets(store, {
    playlist: key => catalog.playlist(key),
    async media(key) {
      const entry = await catalog.media(key);
      return entry && key === spare ? { ...entry, artifact: { ...entry.artifact!, size: 40 * 1024 * 1024 } } : entry;
    },
  }, id, { channelId: tuned, adjacent: true }, now);
  expect(capped.map(item => item.id)).toEqual([current, bed, spot, next, last]);
  const wire = slicedView.parse(await (await app.request(`${base}/presentation`, { headers: { "X-Cable-Slices": "1", "X-Cable-Profile": "720p" } })).json());
  expect((await request({ channelId: tuned, profile: "720p", revision: wire.assetRevision })).status).toBe(204);
  expect(sent.at(-1)?.body).toEqual(sent[0]!.body);
  expect((await request({ channelId: tuned, profile: "720p", revision: "f".repeat(64) })).status).toBe(409);
  store.deleteChannel(off, 1);
  expect((await buildPresentation(store, catalog, id, new Date(now), false, true)).assetRevision).not.toBe(assetRevision);
});
