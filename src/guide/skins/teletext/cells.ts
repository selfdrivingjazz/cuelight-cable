// Character-cell helpers for the Teletext layout: everything sits on a
// 40 x 25 grid, so text is measured in cells (code points), not pixels.

export const COLUMNS = 40;
export const LINES = 25;

export type Colour = "red" | "green" | "yellow" | "blue" | "magenta" | "cyan" | "white";

/** Pads or hard-cuts to exactly `width` cells, as a character generator would. */
export function fit(text: string, width: number, align: "left" | "right" = "left") {
  const chars = Array.from(text).slice(0, Math.max(0, width));
  const pad = " ".repeat(Math.max(0, width - chars.length));
  return align === "left" ? chars.join("") + pad : pad + chars.join("");
}

/** Greedy word wrap into at most `lines` rows of `width` cells. Words longer
 * than a row are split; whatever does not fit is dropped. */
export function wrap(text: string, width: number, lines: number) {
  const out: string[] = [];
  let row = "";
  for (const word of text.trim().split(/\s+/).filter(Boolean)) {
    let rest = Array.from(word);
    if (row && Array.from(row).length + 1 + rest.length <= width) {
      row += ` ${word}`;
      continue;
    }
    if (row) out.push(row);
    row = "";
    while (rest.length > width) {
      out.push(rest.slice(0, width).join(""));
      rest = rest.slice(width);
    }
    row = rest.join("");
  }
  if (row) out.push(row);
  return Array.from({ length: lines }, (_, i) => fit(out[i] ?? "", width));
}

/** One mosaic character for a 2 x 3 block pattern (bit 1 top-left … 32 bottom-right). */
export function sextant(bits: number, separated = false) {
  return String.fromCharCode((separated ? 0xe240 : 0xe200) + (bits & 63));
}

/** Converts a drawing in mosaic pixels ('#' on) to rows of sextant characters. */
export function mosaic(pixels: readonly string[], separated = false) {
  const width = Math.max(...pixels.map((row) => row.length));
  const rows: string[] = [];
  for (let y = 0; y < pixels.length; y += 3) {
    let line = "";
    for (let x = 0; x < width; x += 2) {
      let bits = 0;
      for (let i = 0; i < 6; i++) if (pixels[y + (i >> 1)]?.[x + (i & 1)] === "#") bits |= 1 << i;
      line += sextant(bits, separated);
    }
    rows.push(line);
  }
  return rows;
}

/** A half-cell mosaic bar `cells` wide, `percent` full. */
export function meter(percent: number, cells: number) {
  const halves = Math.round(Math.max(0, Math.min(100, percent)) / 100 * cells * 2);
  const full = sextant(63), left = sextant(1 | 4 | 16);
  return { on: full.repeat(halves >> 1) + (halves & 1 ? left : ""), cells: cells - (halves >> 1) - (halves & 1) };
}

interface Span<T> { start: number; end: number; item: T }

/** Places blocks on a strip of `cells` character cells covering [from, to).
 * Edges round to the nearest cell, so neighbours share an edge and never
 * overlap; blocks that round to nothing are dropped. */
export function placeBlocks<T>(blocks: readonly Span<T>[], from: number, to: number, cells: number) {
  const at = (time: number) => Math.round((Math.min(Math.max(time, from), to) - from) / (to - from) * cells);
  return blocks.flatMap((block) => {
    const left = at(block.start), right = at(block.end);
    return right > left ? [{ ...block, left, width: right - left }] : [];
  });
}

/** Snaps an arbitrary accent to the nearest broadcast colour by hue. */
export function broadcastColour(hex: string): Colour {
  const value = /^#([0-9a-f]{6})$/i.exec(hex)?.[1];
  if (!value) return "white";
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16) / 255) as [number, number, number];
  const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
  const lightness = (max + min) / 2;
  const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * lightness - 1));
  if (saturation < 0.25 || delta < 0.12) return "white";
  const hue = (max === r ? ((g - b) / delta + 6) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4) * 60;
  return hue < 20 || hue >= 345 ? "red" : hue < 75 ? "yellow" : hue < 160 ? "green" : hue < 228 ? "cyan" : "magenta";
}

/** Listing times as period pages print them: "9.30", with "pm" on request. */
export function listingTime(timeZone: string) {
  const format = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit", hour12: true });
  return (at: number | string, period = false) => {
    const parts = format.formatToParts(typeof at === "number" ? at : Date.parse(at));
    const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    return `${part("hour")}.${part("minute")}${period ? part("dayPeriod").toLowerCase() : ""}`;
  };
}

/** Header line clock and date: "21:04/36", "Tue 15 Dec". */
export function headerClock(timeZone: string) {
  const time = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const date = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", day: "2-digit", month: "short" });
  return {
    time: (at: number) => time.format(at).replace(/:(\d\d)$/, "/$1"),
    date: (at: number) => date.format(at).replace(",", ""),
  };
}
