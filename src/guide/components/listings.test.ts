import { expect, it } from "vitest";
import { presentationFixture } from "../presentation";
import { clockFor, onAir } from "./listings";

it("plays the exact boundary cut while skipping breaks in Next", () => {
  const program = presentationFixture.occurrences[0]!;
  const bumper = { ...program, id: "ident", kind: "bumper" as const };
  const next = { ...program, id: "next" };
  const shows = [{ item: program, start: 0, end: 30 }, { item: bumper, start: 30, end: 35 }, { item: next, start: 40, end: 60 }];
  expect(onAir(shows, 29).next).toBe(next);
  expect(onAir(shows, 30)).toEqual({ current: bumper, progress: 0, next });
  expect(onAir(shows, 35)).toEqual({ current: undefined, progress: 0, next });
  expect(onAir(shows, 40).current).toBe(next);
});

it("anchors slots to local wall time even with a quarter-hour timezone offset", () => {
  const clock = clockFor("Asia/Kathmandu");
  const now = Date.parse("2026-12-14T16:01:21Z");
  expect(clock.slotStart(now, 30)).toBe(Date.parse("2026-12-14T15:45:00Z"));
  expect(clock.slotStart(now + 600_000, 30)).toBe(clock.slotStart(now, 30));
});
