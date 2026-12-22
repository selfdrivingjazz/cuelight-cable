import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createApp } from "./app.ts";
import { selectAssets } from "./assets.ts";
import { CuelightClient, type CuelightMedia } from "./cuelight.ts";
import { parseBlockInput, parseChannelInput, parseDeploymentInput } from "./domain.ts";
import { Store } from "./store.ts";
import { slicedView } from "./schemas.ts";

it("revalidates slices, preserves the station clock and adopts edits atomically", async ({ onTestFinished }) => {
  const start = Date.parse("2026-12-14T12:00Z");
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  onTestFinished(() => { vi.useRealTimers(); });
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  const { id } = store.createDeployment(parseDeploymentInput({ name: "TV", timezone: "UTC", guideHorizonSeconds: 21600 }));
  store.setDeploymentCuelightMedia(id, "guide");
  const channelId = store.createChannel(id, parseChannelInput({ number: 81, name: "Loop" })).id;
  const clip = randomUUID(), track = randomUUID(), other = randomUUID();
  const at = (minute: number) => new Date(start + minute * 60_000).toISOString();
  const block = (from: number, to: number, mediaId: string) => parseBlockInput({
    mediaId, startsAt: at(from), endsAt: at(to), durationSeconds: 225,
    audioBed: { tracks: [{ mediaId: track, durationSeconds: 300 }] },
  });
  store.createBlock(channelId, block(-90, 30, clip));
  const edited = store.createBlock(channelId, block(30, 60, clip));
  store.createBlock(channelId, block(60, 600, clip));
  const original = "0".repeat(64), hd = "1".repeat(64), full = "2".repeat(64);
  const media: CuelightMedia = { id: clip, title: "Loop", kind: "file", tags: [], appAccess: false, version: 1,
    createdBy: "", updatedBy: "", createdAt: "", updatedAt: "", artifact: { digest: original, size: 9000, mediaType: "video/mp4" },
    thumbnail: { digest: "3".repeat(64), width: 320, height: 180, mediaType: "image/jpeg" },
    renditions: [
      { profile: "720p", digest: hd, width: 1280, height: 720, size: 1000, mediaType: "video/mp4" },
      { profile: "1080p", digest: full, width: 1920, height: 1080, size: 2000, mediaType: "video/mp4" },
    ],
  };
  const catalog = { async media(id: string): Promise<CuelightMedia> {
    if (id === clip) return media;
    return { ...media, id, renditions: undefined, artifact: { digest: "4".repeat(64), size: 500, mediaType: id === track ? "audio/mpeg" : "video/mp4" } };
  }, async playlist() { throw new Error("unexpected playlist"); } };
  const publicUrl = "http://127.0.0.1";
  const app = createApp({ store, catalog, publicUrl, appAssets: new Map([[id, "grant"]]), cuelight: new CuelightClient({ url: publicUrl, token: "test" }) });
  const request = (tag?: string) => app.request(`/api/deployments/${id}/presentation`, { headers: {
    "X-Cable-Slices": "1", "X-Cable-Profile": "720p", ...(tag && { "If-None-Match": tag }),
  } });
  const live = await app.request(`/api/deployments/${id}/presentation`, { headers: {
    "X-Cable-Slices": "1", "X-Cable-Profile": "720p", "X-Cable-Live": "1", "Accept-Encoding": "gzip",
  } });
  expect(live.headers.get("Content-Encoding")).toBe("gzip");
  expect(live.headers.get("X-Cable-Live")).toBe("1");
  const boot = slicedView.parse(await new Response(live.body!.pipeThrough(new DecompressionStream("gzip"))).json());
  const cuts = boot.slices.flatMap(s => s.data!.occurrences);
  expect(live.headers.get("X-Cable-Until")).toBe(at(10));
  expect(cuts.map(cut => cut.startsAt)).toEqual([at(-3.75), at(0), at(3.75), at(7.5)]);
  expect(cuts.at(-1)!.endsAt).toBe(at(11.25));
  expect(boot.slices.flatMap(s => s.data!.beds)[0]!.startsAt).toBe(at(-90));
  const initial = await request();
  const validator = initial.headers.get("ETag")!;
  const raw = await initial.text();
  expect(raw).not.toContain(full);
  expect(raw).not.toContain(original);
  const first = slicedView.parse(JSON.parse(raw));
  expect(boot.assetRevision).toBe(first.assetRevision);
  expect((await request(live.headers.get("ETag")!)).status).toBe(200);
  const slice = first.slices[0]!.data!;
  expect(slice.beds).toHaveLength(1);
  expect(slice.beds[0]!.startsAt).toBe(at(-90));
  expect(slice.occurrences.every(cut => cut.audioBed === 0 && cut.artifactRevision === hd)).toBe(true);
  for (const profile of ["720p", "1080p"] as const) {
    const [current] = await selectAssets(store, catalog, id, { channelId, profile }, start);
    expect(current).toMatchObject({ id: clip, sha256: profile === "720p" ? hd : full });
  }
  expect(media.artifact?.digest).toBe(original);
  // A higher quality file appeared after the viewer read a 720p schedule.
  const pinned = new Map([[clip, hd], [track, "4".repeat(64)]]);
  const current = await selectAssets(store, catalog, id, { channelId, profile: "1080p" }, start, pinned);
  expect(current[0]).toMatchObject({ id: clip, sha256: hd });
  vi.setSystemTime(start + 60_000);
  const unchanged = await request(validator);
  expect(unchanged.status).toBe(304);
  expect(unchanged.headers.get("X-Cable-Generated-At")).toBe(at(1));
  expect(unchanged.headers.get("X-Cable-Until")).toBe(at(390));
  store.updateBlock(edited.id, edited.version, block(30, 60, other));
  const updated = await request(validator);
  const patch = slicedView.parse(await updated.json());
  const changes = patch.slices.filter(slice => slice.data);
  expect(changes).toHaveLength(1);
  expect(changes[0]!.data!.occurrences[0]!.media.mediaId).toBe(other);
  vi.setSystemTime(Date.parse(at(59)));
  const advanced = slicedView.parse(await (await request(updated.headers.get("ETag")!)).json());
  expect(advanced.slices[0]!.id).not.toBe(first.slices[0]!.id);
  expect(advanced.slices.at(-1)!.data!.occurrences.at(-1)!.endsAt).toBe(at(420));
  expect(advanced.slices.filter(slice => !slice.data).length).toBeGreaterThan(10);
  media.thumbnail!.digest = "5".repeat(64);
  const poster = slicedView.parse(await (await request()).json());
  expect(poster.revision.digest).not.toBe(advanced.revision.digest);
  expect(poster.slices[0]!.data!.occurrences[0]!.posterRevision).toBe(media.thumbnail!.digest);
  media.renditions!.shift();
  const changed = await selectAssets(store, catalog, id, { channelId, profile: "1080p" }, start, pinned);
  expect(changed.some(asset => asset.id === clip)).toBe(false);
  const fallback = slicedView.parse(await (await request()).json());
  expect(fallback.assetRevision).not.toBe(poster.assetRevision);
  expect(fallback.slices[0]!.data!.occurrences[0]!.artifactRevision).toBe(original);
  media.videoCodec = "hevc";
  const pending = slicedView.parse(await (await request()).json());
  expect(pending.slices.flatMap(slice => slice.data!.occurrences).some(cut => cut.media.mediaId === clip)).toBe(false);
  const playable = await selectAssets(store, catalog, id, { channelId, profile: "1080p" }, start);
  expect(playable[0]).toMatchObject({ id: clip, sha256: full });
});
