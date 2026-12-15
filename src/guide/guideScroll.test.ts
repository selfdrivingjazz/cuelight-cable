import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultScroll, scrollQuery } from "../server/shared/scroll";
import { crawlPlan, GuideInput, idleMs } from "./guideScroll";

afterEach(() => { vi.useRealTimers(); });

describe("channel crawl", () => {
  it("holds both ends and cuts to zero with no upward travel, independent of resolution", () => {
    const options = { ...defaultScroll, rowsPerMinute: 30, topHoldSeconds: 3, bottomHoldSeconds: 2 };
    for (const pitch of [95.5, 191]) {
      const distance = pitch * 25;
      const { frames, duration, timeAt } = crawlPlan(distance, pitch, options);
      expect(duration).toBe(55_000);
      expect(timeAt(pitch * 7)).toBeCloseTo(17_000);
      const sequence = [...frames, frames[0]!];
      expect(sequence.map(frame => frame.transform)).toEqual([0, 0, -distance, -distance, 0].map(y => `translate3d(0, ${y}px, 0)`));
      expect(frames.map(frame => Math.round(frame.offset! * duration))).toEqual([0, 3000, 53000, 55000]);
    }
  });

  it("cuts between whole teletext pages even at fractional row pitches", () => {
    const { frames } = crawlPlan(1505, 62.7, defaultScroll, 8);
    expect(frames.every(frame => frame.easing === "step-end")).toBe(true);
    expect(frames.map(frame => frame.transform)).toEqual([0, 0, -501.6, -1003.2, -1505, -1505].map(y => `translate3d(0, ${y}px, 0)`));
  });

  it("pauses on every input, resumes only the current layout, and cancels on tune", () => {
    vi.useFakeTimers();
    const input = new GuideInput();
    let running = false;
    const detach = input.attach(() => { running = true; }, () => { running = false; });
    expect(running).toBe(true);
    input.pause();
    expect(running).toBe(false);
    vi.advanceTimersByTime(idleMs - 1);
    input.pause();
    detach();
    const start = vi.fn();
    const tune = input.attach(start, () => { running = false; });
    vi.advanceTimersByTime(idleMs - 1);
    expect(start).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(start).toHaveBeenCalledOnce();
    expect(running).toBe(false);
    input.pause();
    tune();
    vi.advanceTimersByTime(idleMs);
    expect(start).toHaveBeenCalledOnce();
  });

  it("honours a zero hold and ignores invalid individual overrides", () => {
    expect(scrollQuery(new URLSearchParams("autoScroll=false&rowsPerMinute=0&topHoldSeconds=0&bottomHoldSeconds=bad"))).toEqual({ autoScroll: false, topHoldSeconds: 0 });
  });
});
