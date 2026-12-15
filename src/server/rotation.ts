import type { Block, Channel } from "./domain.ts";
import type { Store } from "./store.ts";

export interface LineupItem {
  id: string;
  title: string;
  mediaId: string;
  slots: number;
  author: string;
}
export interface Rotation { anchor: number; items: LineupItem[] }
export const halfHour = 1_800_000;

export function rotationFor(store: Store, channel: Channel): Rotation | undefined {
  if (!channel.recurring) return;
  const row = store.db.prepare("SELECT rotation FROM channels WHERE id = ?").get(channel.id)!;
  return JSON.parse(String(row.rotation));
}

/** The same stable slots drive guide playback, editor listings and MCP. A booking
 * overrides an entire overlapping slot without shifting later repeats. */
export function effectiveBlocks(store: Store, channel: Channel, from: number, until: number): Block[] {
  const booked = store.listBlocks(channel.id);
  const rotation = rotationFor(store, channel);
  if (!rotation || !channel.enabled) return booked;
  const { anchor, items } = rotation;
  const cycle = items.reduce((sum, item) => sum + item.slots * halfHour, 0);
  let start = anchor + Math.max(0, Math.floor((from - anchor) / cycle)) * cycle;
  const blocks: Block[] = [];
  let pos = 0;
  for (let i = 0; start < until; i++) {
    const item = items[i % items.length]!;
    const end = start + item.slots * halfHour;
    while (pos < booked.length && Date.parse(booked[pos]!.endsAt) <= start) blocks.push(booked[pos++]!);
    if (end > from && (pos === booked.length || Date.parse(booked[pos]!.startsAt) >= end)) {
      blocks.push({ id: `${item.id}:${start}`, channelId: channel.id, recurring: true,
        title: item.title, startsAt: new Date(start).toISOString(), endsAt: new Date(end).toISOString(),
        padding: { intervalMinutes: 30 }, segments: [{ mediaId: item.mediaId, repeat: "fill" }],
        version: channel.version, createdAt: channel.createdAt, updatedAt: channel.updatedAt });
    }
    start = end;
  }
  while (pos < booked.length) blocks.push(booked[pos++]!);
  return blocks;
}
