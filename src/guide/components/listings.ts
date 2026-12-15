import type { Channel, Occurrence, Presentation } from "../presentation";

interface Timed<T> { start: number; end: number; item: T }
type Block = Presentation["blocks"][number];
export interface Row {
  channel: Channel;
  shows: Timed<Occurrence>[];
  blocks: Timed<Block>[];
}

export function indexListings(presentation: Presentation) {
  const rows = new Map<string, Row>();
  for (const channel of presentation.channels) {
    if (channel.enabled) rows.set(channel.id, { channel, shows: [], blocks: [] });
  }
  for (const item of presentation.occurrences) {
    rows.get(item.channelId)?.shows.push({ start: Date.parse(item.startsAt), end: Date.parse(item.endsAt), item });
  }
  for (const item of presentation.blocks) {
    rows.get(item.channelId)?.blocks.push({ start: Date.parse(item.startsAt), end: Date.parse(item.endsAt), item });
  }
  for (const row of rows.values()) {
    row.shows.sort((a, b) => a.start - b.start);
    row.blocks.sort((a, b) => a.start - b.start);
  }
  return [...rows.values()];
}

export function isProgram(item: Occurrence) {
  return !("kind" in item) || item.kind === "program";
}

// A long repeating block can have thousands of short cuts. Find the first
// unexpired cut; playout includes idents, listings skip them for Next.
export function onAir(shows: Timed<Occurrence>[], now: number) {
  let low = 0, high = shows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (shows[mid]!.end <= now) low = mid + 1;
    else high = mid;
  }
  const show = shows[low];
  const current = show && show.start <= now ? show.item : undefined;
  const progress = current && show ? 100 * (now - show.start) / (show.end - show.start) : 0;
  if (current) low++;
  while (low < shows.length && !isProgram(shows[low]!.item)) low++;
  return { current, progress, next: shows[low]?.item };
}

export function clockFor(timeZone: string) {
  const time = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" });
  const date = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", month: "short", day: "numeric" });
  const minute = new Intl.DateTimeFormat("en-US", { timeZone, minute: "numeric" });
  return {
    time: (at: number | string) => time.format(typeof at === "number" ? at : Date.parse(at)),
    date: date.format,
    slotStart(now: number, minutes: number) {
      return now - now % 60_000 - Number(minute.format(now)) % minutes * 60_000;
    },
  };
}
