import type { Block, Channel, PlaylistSlot, SegmentSource } from "./domain.ts";
import type { Store } from "./store.ts";

export type LineupItem = SegmentSource & {
  id: string;
  title: string;
  slots: number;
  author: string;
};
export interface Rotation { anchor: number; items: LineupItem[] }
export const halfHour = 1_800_000;

export function rotationFor(store: Store, channel: Channel): Rotation | undefined {
  if (!channel.recurring) return;
  const row = store.db.prepare("SELECT rotation FROM channels WHERE id = ?").get(channel.id)!;
  return JSON.parse(String(row.rotation));
}

export function cyclePeriod(rotation: Rotation) {
  return rotation.items.reduce((sum, item) => sum + item.slots * halfHour, 0);
}

// On append, keep the start of the *current cycle*, not the first cycle:
// retaining the original anchor would change the phase once cycle length grows.
export function cycleStart(rotation: Rotation, at: number, period = cyclePeriod(rotation)) {
  const { anchor } = rotation;
  return anchor + Math.max(0, Math.floor((at - anchor) / period)) * period;
}

// Only the projection gets a clock. The stored lineup owns order, lengths and
// anchor, not a second copy of the cycle from the day the playlist was made.
// Direct media add time but no playlist positions. After removals, close gaps
// between surviving offsets for advancing through a resized playlist, while
// retaining their original order under an explicit lineup reorder.
function projectCycles({ anchor, items }: Rotation, period: number) {
  let byPlaylist: Map<string, PlaylistSlot[]> | undefined;
  for (const { playlistId, slot } of items) {
    if (!playlistId || !slot) continue;
    byPlaylist ??= new Map();
    const slots = byPlaylist.get(playlistId);
    if (slots) slots.push(slot);
    else byPlaylist.set(playlistId, [slot]);
  }
  if (!byPlaylist) return;
  for (const slots of byPlaylist.values()) {
    slots.sort((a, b) => a.index - b.index);
    for (const [ordinal, slot] of slots.entries()) slot.cycle = { anchor, period, stride: slots.length, ordinal };
  }
}

// Skip occupied spans directly; a long legacy schedule must not cause us to
// expand months of virtual programming just to find the next available slot.
export function rotationStart(rotation: Rotation, booked: Block[], at: number) {
  let pos = 0;
  for (;;) {
    let start = cycleStart(rotation, at);
    for (const item of rotation.items) {
      const end = start + item.slots * halfHour;
      if (end > at) {
        while (pos < booked.length && Date.parse(booked[pos]!.endsAt) <= start) pos++;
        const clash = booked[pos];
        if (!clash || Date.parse(clash.startsAt) >= end) return new Date(start).toISOString();
        at = Math.max(end, Date.parse(clash.endsAt));
        break;
      }
      start = end;
    }
  }
}

/** The same stable slots drive guide playback, editor listings and MCP. A booking
 * overrides an entire overlapping slot without shifting later repeats. */
export function effectiveBlocks(store: Store, channel: Channel, from: number, until: number): Block[] {
  const booked = store.listBlocks(channel.id);
  const rotation = rotationFor(store, channel);
  if (!rotation || !channel.enabled) return booked;
  const { items } = rotation;
  const period = cyclePeriod(rotation);
  projectCycles(rotation, period);
  let start = cycleStart(rotation, from, period);
  const blocks: Block[] = [];
  let pos = 0;
  for (let i = 0; start < until; i++) {
    const item = items[i % items.length]!;
    const end = start + item.slots * halfHour;
    while (pos < booked.length && Date.parse(booked[pos]!.endsAt) <= start) blocks.push(booked[pos++]!);
    if (end > from && (pos === booked.length || Date.parse(booked[pos]!.startsAt) >= end)) {
      blocks.push({ id: `${item.id}:${start}`, channelId: channel.id, recurring: true,
        title: item.title, startsAt: new Date(start).toISOString(), endsAt: new Date(end).toISOString(),
        padding: { intervalMinutes: 30 }, segments: [item.playlistId
          ? { playlistId: item.playlistId, slot: item.slot, repeat: "fill" }
          : { mediaId: item.mediaId!, repeat: "fill" }],
        version: channel.version, createdAt: channel.createdAt, updatedAt: channel.updatedAt });
    }
    start = end;
  }
  while (pos < booked.length) blocks.push(booked[pos++]!);
  return blocks;
}
