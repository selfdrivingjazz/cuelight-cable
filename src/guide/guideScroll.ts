import { useLayoutEffect, useRef } from "react";
import type { ScrollSettings } from "../server/shared/scroll";

export const idleMs = 12_000;

// Each iteration ends on the final row. The next one starts at zero, with
// no keyframe interpolating back up the list. Only the track is animated.
export function crawlPlan(distance: number, pitch: number, settings: ScrollSettings, pageSize = 0) {
  const top = settings.topHoldSeconds * 1000;
  const travel = distance / pitch * 60_000 / settings.rowsPerMinute;
  const duration = top + travel + settings.bottomHoldSeconds * 1000;
  const timeAt = (y: number) => y <= 0 ? 0 : top + travel * Math.min(1, y / distance);
  const frame = (y: number, at: number): Keyframe => ({ transform: `translate3d(0, ${-y}px, 0)`, offset: at / duration, easing: pageSize ? "step-end" : "linear" });
  const frames = [frame(0, 0), frame(0, top)];
  if (pageSize) {
    for (let y = pageSize * pitch; y < distance - 1; y += pageSize * pitch) frames.push(frame(y, timeAt(y)));
  }
  frames.push(frame(distance, top + travel), frame(distance, duration));
  return { frames, duration, timeAt };
}

// Input lives above the guide route so returning from a programme or changing
// layouts cannot lose the remaining idle interval.
export class GuideInput {
  private until = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private stop?: () => void;
  private start?: () => void;

  pause = () => {
    this.until = Date.now() + idleMs;
    this.stop?.();
    this.schedule();
  };

  private schedule() {
    clearTimeout(this.timer);
    if (!this.start) return;
    const delay = this.until - Date.now();
    if (delay > 0) this.timer = setTimeout(this.start, delay);
    else this.start();
  }

  attach(start: () => void, stop: () => void) {
    this.start = start;
    this.stop = stop;
    this.schedule();
    return () => {
      clearTimeout(this.timer);
      this.start = this.stop = undefined;
      stop();
    };
  }
}

export function useGuideScroll(input: GuideInput, settings: ScrollSettings, layout: string, view: string, count: number, selectedId: string | null) {
  const { autoScroll, rowsPerMinute, topHoldSeconds, bottomHoldSeconds } = settings;
  const reveal = useRef<() => void>(undefined);
  useLayoutEffect(() => {
    const viewport = document.querySelector<HTMLElement>("[data-guide-scroll]");
    const track = viewport?.firstElementChild;
    if (!viewport || !(track instanceof HTMLElement)) return;
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    let animation: Animation | undefined;
    const stop = () => {
      if (!animation) return;
      // Transfer the compositor position to native scrolling for manual input.
      const offset = -new DOMMatrixReadOnly(getComputedStyle(track).transform).m42;
      animation.cancel();
      animation = undefined;
      viewport.scrollTop = offset;
    };
    const paged = viewport.dataset.guideScroll === "paged";
    const measure = () => {
      if (track.childElementCount < 2) return;
      const pitch = track.children[1]!.getBoundingClientRect().top - track.children[0]!.getBoundingClientRect().top;
      if (pitch <= 0) return;
      const page = paged ? Math.max(1, Math.round(viewport.clientHeight / pitch)) : 0;
      return { pitch, page };
    };
    const showSelected = () => {
      const selected = track.querySelector<HTMLElement>("[data-guide-selected]");
      if (!selected) return;
      const size = paged && measure();
      if (size) {
        const index = Array.prototype.indexOf.call(track.children, selected);
        viewport.scrollTop = Math.floor(index / size.page) * size.page * size.pitch;
      } else {
        selected.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      }
    };
    reveal.current = showSelected;
    const start = () => {
      const distance = viewport.scrollHeight - viewport.clientHeight;
      if (!autoScroll || motion.matches || distance < 2) return;
      const size = measure();
      if (!size) return;
      const { pitch, page } = size;
      const plan = crawlPlan(distance, pitch, { autoScroll, rowsPerMinute, topHoldSeconds, bottomHoldSeconds }, page);
      // Native scrollTop rounds fractional pitches. Start exactly on the
      // selected page's step, never a fraction before its cut.
      const pageHeight = page * pitch;
      const time = plan.timeAt(page ? Math.round(viewport.scrollTop / pageHeight) * pageHeight : viewport.scrollTop);
      viewport.scrollTop = 0;
      animation = track.animate(plan.frames, { duration: plan.duration, iterations: Infinity });
      animation.currentTime = time;
    };
    let detach: (() => void) | undefined;
    const setup = () => {
      detach?.();
      showSelected();
      detach = input.attach(start, stop);
    };
    setup();
    const resize = new ResizeObserver(setup);
    resize.observe(viewport);
    resize.observe(track);
    motion.addEventListener("change", setup);
    window.addEventListener("pointerdown", input.pause, true);
    window.addEventListener("wheel", input.pause, { capture: true, passive: true });
    window.addEventListener("keydown", input.pause, true);
    return () => {
      detach?.();
      reveal.current = undefined;
      resize.disconnect();
      motion.removeEventListener("change", setup);
      window.removeEventListener("pointerdown", input.pause, true);
      window.removeEventListener("wheel", input.pause, true);
      window.removeEventListener("keydown", input.pause, true);
    };
  }, [input, autoScroll, rowsPerMinute, topHoldSeconds, bottomHoldSeconds, layout, view, count]);
  useLayoutEffect(() => { reveal.current?.(); }, [selectedId]);
}
