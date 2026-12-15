import { describe, expect, it } from "vitest";
import type { CuelightCatalog, CuelightMedia, CuelightPlaylist } from "./cuelight.ts";
import { buildPresentation } from "./presentation.ts";
import { parseBlockInput, parseChannelInput, parseDeploymentInput } from "./domain.ts";
import { Store } from "./store.ts";

const minute = 60_000;

function fileMedia(id: string, mediaType: string, state = "ready"): CuelightMedia {
  return { id, kind: "file", title: id, tags: [], appAccess: false, assetId: id, artifact: { digest: "0".repeat(64), size: 1, mediaType, state: state as "ready" }, version: 1, createdBy: "a", updatedBy: "a", createdAt: "", updatedAt: "" };
}

function catalog(media: CuelightMedia[], playlists: CuelightPlaylist[]): CuelightCatalog {
  return {
    async media(id) {
      return media.find((item) => item.id === id);
    },
    async playlist(id) {
      return playlists.find((item) => item.id === id);
    },
  };
}

describe("buildPresentation", () => {
  it("reflects live authored state with playable Cuelight media only", async () => {
    const now = new Date("2026-10-04T12:10:00Z");
    const store = new Store(":memory:");
    const deployment = store.createDeployment({ name: "Dep", timezone: "America/New_York", theme: "gallery", guideDensity: "hour", guideHorizonSeconds: 3 * 3600, placardDefaults: {}, fallbackMetadata: {} });
    const two = store.createChannel(deployment.id, { number: 2, name: "Two", callsign: "", description: "", accent: "", enabled: true, standby: false });
    const one = store.createChannel(deployment.id, { number: 1, name: "One", callsign: "ONE", description: "", accent: "", enabled: true, standby: true });
    const at = (offsetMinutes: number) => new Date(now.getTime() + offsetMinutes * minute).toISOString();
    store.createBlock(one.id, { mediaId: "clip", title: "Long gone", startsAt: at(-300), endsAt: at(-240) });
    const loop = store.createBlock(one.id, { playlistId: "pl", title: "Loop", startsAt: at(-10), endsAt: at(20) });
    store.createBlock(two.id, { playlistId: "missing-playlist", title: "Gone", startsAt: at(-10), endsAt: at(20) });
    const source = catalog(
      [fileMedia("clip", "video/mp4"), fileMedia("still", "image/png"), fileMedia("song", "audio/mpeg"), fileMedia("broken", "video/mp4", "missing")],
      [{ id: "pl", name: "pl", description: "", version: 1, createdBy: "a", createdAt: "", updatedAt: "", items: [
        { id: "b", playlistId: "pl", mediaId: "still", assetId: "still", position: 2, durationSeconds: 600, title: "Still", subtitle: "" },
        { id: "a", playlistId: "pl", mediaId: "clip", assetId: "clip", position: 1, durationSeconds: 600, title: "Clip", subtitle: "Sub" },
        { id: "web", playlistId: "pl", mediaId: "page", position: 3, durationSeconds: 600, title: "Web", subtitle: "" },
        { id: "audio", playlistId: "pl", mediaId: "song", assetId: "song", position: 4, durationSeconds: 600, title: "Song", subtitle: "" },
      ] }],
    );

    const first = await buildPresentation(store, source, deployment.id, now);
    expect([first.theme, first.revision.timezone, first.revision.guideDensity, first.bridge.state]).toEqual(["gallery", "America/New_York", "hour", "online"]);
    expect(first.channels.map((channel) => [channel.id, channel.standbyMessage])).toEqual([[one.id, "Standby"], [two.id, undefined]]);
    // Blocks outside the window are dropped; a block whose playlist vanished stays on the grid with nothing to play.
    expect(first.blocks.map((block) => [block.title, block.source])).toEqual([["Loop", "playlist"], ["Gone", "playlist"]]);
    // The 30-minute block plays clip, still, then the web item, which is not in the library (left out); audio never comes up.
    expect(first.occurrences).toHaveLength(2);
    const [clip, still] = first.occurrences;
    expect(clip).toMatchObject({ id: `${loop.id}:1`, blockId: loop.id, itemId: "a", itemPosition: 1, title: "Clip", subtitle: "Sub", media: { kind: "video", mediaId: "clip", mime: "video/mp4" }, startsAt: at(-10), endsAt: at(0) });
    expect(still).toMatchObject({ itemId: "b", media: { kind: "image", mediaId: "still", mime: "image/png" }, startsAt: at(0), endsAt: at(10) });
    expect(still).not.toHaveProperty("subtitle");

    // Authored edits show up on the next build with a new revision digest.
    store.updateChannel(two.id, two.version, { number: 2, name: "Renamed", callsign: "", description: "", accent: "", enabled: true, standby: false });
    const second = await buildPresentation(store, source, deployment.id, now);
    expect(second.channels[1]?.name).toBe("Renamed");
    expect(second.revision.digest).not.toBe(first.revision.digest);
    const third = await buildPresentation(store, source, deployment.id, new Date(now.getTime() + 1000));
    expect(third.revision.digest).toBe(second.revision.digest);
  });

  it("plays a media block for its whole window and skips media the guide cannot play", async () => {
    const now = new Date("2026-10-04T12:00:00Z");
    const store = new Store(":memory:");
    const deployment = store.createDeployment({ name: "Dep", timezone: "UTC", theme: "noir", guideDensity: "half-hour", guideHorizonSeconds: 86400, placardDefaults: {}, fallbackMetadata: {} });
    const channel = store.createChannel(deployment.id, { number: 3, name: "Three", callsign: "", description: "", accent: "", enabled: true, standby: false });
    const block = store.createBlock(channel.id, { mediaId: "clip", title: "Feature", startsAt: "2026-10-04T11:30:00Z", endsAt: "2026-10-04T13:00:00Z" });
    store.createBlock(channel.id, { mediaId: "broken", title: "Broken", startsAt: "2026-10-04T13:00:00Z", endsAt: "2026-10-04T14:00:00Z" });
    const source = catalog([{ ...fileMedia("clip", "video/mp4"), durationSeconds: null }, fileMedia("broken", "video/mp4", "quarantined")], []);
    const presentation = await buildPresentation(store, source, deployment.id, now);
    expect(presentation.occurrences).toEqual([expect.objectContaining({ id: block.id, blockId: block.id, title: "Feature", startsAt: "2026-10-04T11:30:00.000Z", endsAt: "2026-10-04T13:00:00.000Z", media: { kind: "video", mediaId: "clip", mime: "video/mp4" } })]);
    expect(presentation.blocks.map((item) => item.source)).toEqual(["media", "media"]);
  });

  it("plays web media for a whole direct block and for its duration inside a playlist", async () => {
    const now = new Date("2026-10-04T12:00:00Z");
    const day = 24 * 60 * minute;
    const at = (offsetMinutes: number) => new Date(now.getTime() + offsetMinutes * minute).toISOString();
    const store = new Store(":memory:");
    const deployment = store.createDeployment({ name: "Dep", timezone: "UTC", theme: "noir", guideDensity: "half-hour", guideHorizonSeconds: 3600, placardDefaults: {}, fallbackMetadata: {} });
    const direct = store.createChannel(deployment.id, { number: 1, name: "Turf", callsign: "", description: "", accent: "", enabled: true, standby: false });
    const rotating = store.createChannel(deployment.id, { number: 2, name: "Mix", callsign: "", description: "", accent: "", enabled: true, standby: false });
    // Year-long blocks that started 30 days ago.
    const blockStart = at(-30 * day / minute);
    const blockEnd = new Date(now.getTime() + 335 * day).toISOString();
    const feature = store.createBlock(direct.id, { mediaId: "turf", title: "Turf all year", startsAt: blockStart, endsAt: blockEnd });
    const mix = store.createBlock(rotating.id, { playlistId: "mix", title: "Mix", startsAt: blockStart, endsAt: blockEnd });
    const turf = { kind: "web", mediaId: "turf", url: "https://turf.example:8465/?seed=3" };
    const source = catalog([{ id: "turf", kind: "web", url: turf.url, title: "turf", tags: [], appAccess: false, version: 1, createdBy: "a", updatedBy: "a", createdAt: "", updatedAt: "" }, fileMedia("clip", "video/mp4")], [{ id: "mix", name: "mix", description: "", version: 1, createdBy: "a", createdAt: "", updatedAt: "", items: [
      { id: "page", playlistId: "mix", mediaId: "turf", position: 1, durationSeconds: 300, title: "Turf", subtitle: "" },
      { id: "film", playlistId: "mix", mediaId: "clip", assetId: "clip", position: 2, durationSeconds: 600, title: "Clip", subtitle: "" },
    ] }]);

    const presentation = await buildPresentation(store, source, deployment.id, now);
    const onDirect = presentation.occurrences.filter((occurrence) => occurrence.channelId === direct.id);
    expect(onDirect).toEqual([expect.objectContaining({ id: feature.id, title: "Turf all year", startsAt: new Date(blockStart).toISOString(), endsAt: blockEnd, media: turf })]);

    // 15-minute rotations since the block started: 2880 of them by now. The
    // window (now-1h to now+1h) holds 8 rotations, numbered from block start.
    const onMix = presentation.occurrences.filter((occurrence) => occurrence.channelId === rotating.id);
    expect(onMix).toHaveLength(16);
    expect(onMix.slice(0, 3)).toEqual([
      expect.objectContaining({ id: `${mix.id}:5753`, occurrence: 5753, itemId: "page", title: "Turf", media: turf, startsAt: at(-60), endsAt: at(-55) }),
      expect.objectContaining({ id: `${mix.id}:5754`, itemId: "film", media: { kind: "video", mediaId: "clip", mime: "video/mp4" }, startsAt: at(-55), endsAt: at(-45) }),
      expect.objectContaining({ id: `${mix.id}:5755`, itemId: "page", startsAt: at(-45), endsAt: at(-40) }),
    ]);
    expect(onMix.at(-1)).toMatchObject({ id: `${mix.id}:5768`, itemId: "film", startsAt: at(50), endsAt: at(60) });
  });
});

it("uses catalog durations for media and untimed playlist items without replacing authored durations", async () => {
  const store = new Store(":memory:");
  try {
    const deployment = store.createDeployment(parseDeploymentInput({ name: "Schedule", timezone: "UTC" }));
    const channel = store.createChannel(deployment.id, parseChannelInput({ number: 1, name: "Main" }));
    const start = "2026-12-14T09:00:00.000Z";
    store.createBlock(channel.id, parseBlockInput({
      startsAt: start, endsAt: "2026-12-14T09:00:26Z", segments: [
        { mediaId: "clip" }, { mediaId: "clip", durationSeconds: 7 }, { playlistId: "pl" },
      ],
    }));
    const playlistItem = (id: string, position: number, mediaId: string, durationSeconds: number) =>
      ({ id, position, playlistId: "pl", mediaId, title: id, subtitle: "", durationSeconds });
    const source = catalog([
      { ...fileMedia("clip", "video/mp4"), durationSeconds: 5 },
      { ...fileMedia("still", "image/png"), durationSeconds: null },
    ], [{
      id: "pl", version: 1, name: "Run", description: "", createdBy: "", createdAt: "", updatedAt: "", items: [
        playlistItem("untimed-still", 1, "still", 0),
        playlistItem("catalog", 2, "clip", 0),
        playlistItem("override", 3, "clip", 9),
      ],
    }]);

    const result = await buildPresentation(store, source, deployment.id, new Date(start));
    expect(result.occurrences.map((item) => [item.itemId, (Date.parse(item.endsAt) - Date.parse(item.startsAt)) / 1000])).toEqual([
      [undefined, 5], [undefined, 7], ["catalog", 5], ["override", 9],
    ]);
  } finally { store.close(); }
});

it("cycles successive media and playlist runs, repeats segments, and honours a final fill segment", async () => {
  const store = new Store(":memory:");
  try {
    const deployment = store.createDeployment(parseDeploymentInput({ name: "Schedule", timezone: "UTC", seekPolicy: "live", skin: "mars-cable", uiScale: "large", gallery: true }));
    const channel = store.createChannel(deployment.id, parseChannelInput({ number: 1, name: "Main" }));
    const start = "2026-12-14T09:00:00.000Z";
    const create = (startsAt: string, endsAt: string, fill: boolean) => store.createBlock(channel.id, parseBlockInput({
      startsAt, endsAt, title: "Mix", segments: [
        { mediaId: "a", durationSeconds: 60, repeat: 2 },
        { playlistId: "pl", repeat: fill ? "fill" : 1 },
      ], ...(fill ? { seekPolicy: "restart" } : {}),
    }));
    const cycle = create(start, "2026-12-14T09:08:30Z", false);
    const tail = create("2026-12-14T09:15:00Z", "2026-12-14T09:21:30Z", true);
    const source = catalog([fileMedia("a", "video/mp4"), fileMedia("b", "video/mp4"), fileMedia("c", "video/mp4")], [{
      id: "pl", version: 1, name: "Run", description: "", createdBy: "", createdAt: "", updatedAt: "", items: [
        { id: "two", position: 2, playlistId: "pl", mediaId: "c", title: "C", subtitle: "", durationSeconds: 60 },
        { id: "one", position: 1, playlistId: "pl", mediaId: "b", title: "B", subtitle: "", durationSeconds: 60 },
      ],
    }]);
    const presentation = await buildPresentation(store, source, deployment.id, new Date(start));
    const forBlock = (id: string) => presentation.occurrences.filter((item) => item.blockId === id);
    expect(presentation).toMatchObject({ skin: "mars-cable", uiScale: "large", gallery: true });
    expect(forBlock(cycle.id).map((item) => item.title)).toEqual(["a", "a", "B", "C", "a", "a", "B", "C", "a"]);
    expect(forBlock(cycle.id).at(-1)).toMatchObject({ startsAt: "2026-12-14T09:08:00.000Z", endsAt: cycle.endsAt, seekPolicy: "live" });
    expect(forBlock(tail.id).map((item) => item.title)).toEqual(["a", "a", "B", "C", "B", "C", "B"]);
    expect(forBlock(tail.id).at(-1)).toMatchObject({ seekPolicy: "restart", endsAt: tail.endsAt });
  } finally { store.close(); }
});

it("fills a :30 slot with whole programmes, bumpers and exact looping slate, with stable IDs and audio", async () => {
  const store = new Store(":memory:");
  try {
    const deployment = store.createDeployment(parseDeploymentInput({ name: "Schedule", timezone: "UTC", seekPolicy: "live", bumperPools: [
      { id: "spots", order: "ordered", items: [{ mediaId: "spot" }, { mediaId: "short", durationSeconds: 100 }], slateMediaId: "slate" },
    ] }));
    const channel = store.createChannel(deployment.id, parseChannelInput({ number: 1, name: "Main", audioBed: { tracks: [{ mediaId: "song", durationSeconds: 63.5 }], level: 0.4, policy: "replace" } }));
    const block = store.createBlock(channel.id, parseBlockInput({ startsAt: "2026-12-14T12:03:00Z", endsAt: "2026-12-14T12:22:00Z", segments: [{ mediaId: "main", durationSeconds: 420 }], padding: { intervalMinutes: 30, poolId: "spots" } }));
    const files = [
      fileMedia("main", "video/mp4"), { ...fileMedia("spot", "video/mp4"), artist: "Artist", credit: "Source", durationSeconds: 150 },
      { ...fileMedia("short", "video/mp4"), durationSeconds: 160 }, fileMedia("slate", "video/mp4"), fileMedia("song", "audio/mpeg"),
    ];
    const source = catalog(files, []);
    const now = new Date("2026-12-14T12:28:00Z");
    const result = await buildPresentation(store, source, deployment.id, now);
    expect(result.blocks).toMatchObject([{ id: block.id, endsAt: "2026-12-14T12:30:00.000Z" }]);
    expect(result.occurrences.map((item) => [item.kind, item.title, (Date.parse(item.endsAt) - Date.parse(item.startsAt)) / 1000])).toEqual([
      ["program", "main", 420], ["program", "main", 420], ["program", "main", 420],
      ["bumper", "spot", 150], ["bumper", "short", 100], ["bumper", "short", 100], ["slate", "slate", 10],
    ]);
    expect(result.occurrences[3]).toMatchObject({ artist: "Artist", credit: "Source", artifactRevision: files[1]!.artifact!.digest, loop: false, seekPolicy: "live" });
    expect(result.occurrences.at(-1)).toMatchObject({ loop: true, audioBed: { startsAt: block.startsAt, level: 0.4, policy: "replace", tracks: [{ mediaId: "song", durationSeconds: 63.5 }] } });
    const again = await buildPresentation(store, source, deployment.id, new Date(now.getTime() + 1000));
    expect(again.occurrences.map((item) => item.id)).toEqual(result.occurrences.map((item) => item.id));
    const updatedSource = catalog([{ ...files[0]!, artifact: { ...files[0]!.artifact!, digest: "b".repeat(64) } }, ...files.slice(1)], []);
    const updated = await buildPresentation(store, updatedSource, deployment.id, now);
    expect(updated.occurrences[0]).toMatchObject({ id: result.occurrences[0]!.id, artifactRevision: "b".repeat(64) });
  } finally { store.close(); }
});

it("places pods between items in a whole playlist run and never pads over another block", async () => {
  const store = new Store(":memory:");
  try {
    const deployment = store.createDeployment(parseDeploymentInput({ name: "Schedule", timezone: "UTC", bumperPools: [{ id: "pods", items: [{ mediaId: "ident", durationSeconds: 60 }] }] }));
    const channel = store.createChannel(deployment.id, parseChannelInput({ number: 1, name: "Main" }));
    const first = store.createBlock(channel.id, parseBlockInput({ startsAt: "2026-12-14T12:00:00Z", endsAt: "2026-12-14T12:09:00Z", playlistId: "pl", padding: { intervalMinutes: 30, breakSeconds: 90 } }));
    const booked = store.createBlock(channel.id, parseBlockInput({ startsAt: "2026-12-14T12:12:00Z", endsAt: "2026-12-14T12:20:00Z", mediaId: "main" }));
    const source = catalog([fileMedia("main", "video/mp4"), fileMedia("ident", "video/mp4")], [{
      id: "pl", version: 1, name: "Shows", description: "", createdBy: "", createdAt: "", updatedAt: "", items: [
        { id: "a", position: 1, playlistId: "pl", mediaId: "main", title: "Alpha", subtitle: "", durationSeconds: 240 },
        { id: "b", position: 2, playlistId: "pl", mediaId: "main", title: "Beta", subtitle: "", durationSeconds: 240 },
      ],
    }]);
    const result = await buildPresentation(store, source, deployment.id, new Date("2026-12-14T12:05:00Z"));
    expect(result.occurrences.slice(0, 4).map((item) => [item.kind, item.title, item.startsAt, item.endsAt])).toEqual([
      ["program", "Alpha", "2026-12-14T12:00:00.000Z", "2026-12-14T12:04:00.000Z"],
      ["bumper", "ident", "2026-12-14T12:04:00.000Z", "2026-12-14T12:05:00.000Z"],
      ["slate", "Station slate", "2026-12-14T12:05:00.000Z", "2026-12-14T12:05:30.000Z"],
      ["program", "Beta", "2026-12-14T12:05:30.000Z", "2026-12-14T12:09:30.000Z"],
    ]);
    expect(result.occurrences.at(-2)).toMatchObject({ blockId: first.id, kind: "slate", endsAt: booked.startsAt });
    expect(result.occurrences.at(-1)).toMatchObject({ blockId: booked.id, startsAt: booked.startsAt });
  } finally { store.close(); }
});

it.each([
  ["spring gap", "2026-03-08T06:48:00Z", "2026-03-08T06:57:00Z", 30, "2026-03-08T07:00:00.000Z"],
  ["autumn fold", "2026-11-01T05:48:00Z", "2026-11-01T05:57:00Z", 30, "2026-11-01T06:00:00.000Z"],
  ["second folded hour", "2026-11-01T06:03:00Z", "2026-11-01T06:14:00Z", 30, "2026-11-01T06:30:00.000Z"],
  ["custom local grid", "2026-03-08T06:06:00Z", "2026-03-08T06:14:00Z", 17, "2026-03-08T06:25:00.000Z"],
  ["already aligned", "2026-03-08T07:24:00Z", "2026-03-08T07:30:00Z", 30, "2026-03-08T07:30:00.000Z"],
])("aligns slots by local wall clock: %s", async (_label, startsAt, endsAt, intervalMinutes, boundary) => {
  const store = new Store(":memory:");
  try {
    const deployment = store.createDeployment(parseDeploymentInput({ name: "Schedule", timezone: "America/New_York" }));
    const channel = store.createChannel(deployment.id, parseChannelInput({ number: 1, name: "Main" }));
    store.createBlock(channel.id, parseBlockInput({ startsAt, endsAt, mediaId: "main", padding: { intervalMinutes } }));
    const result = await buildPresentation(store, catalog([fileMedia("main", "video/mp4")], []), deployment.id, new Date(startsAt));
    expect(result.blocks[0]?.endsAt).toBe(boundary);
    expect(result.occurrences.at(-1)?.endsAt).toBe(boundary);
  } finally { store.close(); }
});
