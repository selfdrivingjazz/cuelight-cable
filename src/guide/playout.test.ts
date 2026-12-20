import { expect, it } from "vitest";
import { bedSlot } from "../server/shared/bed";
import { joinOffset, playbackKey, viewerTune } from "./playout";
import { presentationFixture, type Occurrence } from "./presentation";

const item: Occurrence = { ...presentationFixture.occurrences[0]!, seekPolicy: "live" };
const start = Date.parse(item.startsAt);

it("opens only an enabled, live station by number or exact ID", () => {
  const station = presentationFixture.channels[0]!;
  const schedule = { ...presentationFixture, channels: [station], occurrences: [item] };
  for (const ch of [String(station.number), station.id]) {
    expect(viewerTune(schedule, ch, start)).toBe(item);
    expect(viewerTune(schedule, ch, Date.parse(item.endsAt))).toBeUndefined();
    expect(viewerTune({ ...schedule, channels: [{ ...station, enabled: false }] }, ch, start)).toBeUndefined();
  }
  for (const ch of [null, "", "1e0", "1.0", "CHANNEL-1", "999"]) {
    expect(viewerTune(schedule, ch, start)).toBeUndefined();
  }
});

it("joins 30 minutes into a programme, and wraps only a looping finite source", () => {
  const now = start + 30 * 60_000;
  expect(joinOffset(item, now, 5400)).toBe(1800);
  expect(joinOffset({ ...item, loop: true }, now, 70)).toBe(50);
  expect(joinOffset({ ...item, loop: true }, now, Infinity)).toBe(1800);
  expect(joinOffset(item, now, 70)).toBeCloseTo(69.95);
  expect(joinOffset({ ...item, seekPolicy: "restart" }, now, 5400)).toBe(0);
});

it("reselects rather than playing if the slot expired while metadata loaded", () => {
  const end = Date.parse(item.endsAt);
  expect(joinOffset(item, end - 1, 5400)).toBeCloseTo(3599.999);
  expect(joinOffset(item, end, 5400)).toBeUndefined();
  expect(joinOffset({ ...item, seekPolicy: "restart" }, end + 1000, 5400)).toBeUndefined();
  expect(joinOffset(item, start - 1, 5400)).toBeUndefined();
});

it("does not invalidate currently mounted media for display or timer edits", () => {
  const original = { ...item, title: "Opening", artifactRevision: "old" };
  expect(playbackKey({ ...original, title: "New title", endsAt: "2026-08-27T18:45:00.000Z" })).toBe(playbackKey(original));
  expect(playbackKey({ ...original, artifactRevision: "new" })).not.toBe(playbackKey(original));
  expect(playbackKey({ ...original, id: "next-airing" })).not.toBe(playbackKey(original));
});

it("joins the ordered audio bed independently of visual cuts and loops on the block clock", () => {
  const bed = { startsAt: item.startsAt, level: 0.7, policy: "replace" as const, tracks: [{ mediaId: "one", durationSeconds: 5.25 }, { mediaId: "two", durationSeconds: 12.75 }] };
  expect(bedSlot(bed, start + 5250)).toMatchObject({ track: { mediaId: "two" }, startsAt: start + 5250, endsAt: start + 18000 });
  expect(bedSlot(bed, start + 15000).key).toBe(bedSlot(bed, start + 16000).key);
  expect(bedSlot(bed, start + 2 * 18000 + 2)).toMatchObject({ track: { mediaId: "one" }, startsAt: start + 36000 });
});
