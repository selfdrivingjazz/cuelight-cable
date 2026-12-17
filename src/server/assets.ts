import { z } from "zod";
import type { CuelightCatalog } from "./cuelight.ts";
import { ValidationError } from "./domain.ts";
import { compileListings } from "./presentation.ts";
import { halfHour } from "./rotation.ts";
import { bedSlot } from "./shared/bed.ts";
import type { Store } from "./store.ts";

const mediaId = z.uuid();
const maxAssets = 128;

/** The screen chooses a channel, never the files. Use the same expanded cuts
 * as playout, including overrides, padding, rotations and the bed clock. */
export async function selectAssets(store: Store, catalog: CuelightCatalog, deploymentId: string, tuned: string | undefined, now: number) {
  const deployment = store.deployment(deploymentId);
  const channels = store.listChannels(deploymentId).filter(channel => channel.enabled && !channel.standby);
  if (tuned) {
    const index = channels.findIndex(channel => channel.id === tuned);
    if (index < 0) throw new ValidationError("channelId", "Channel unavailable");
    if (index > 0) channels.unshift(...channels.splice(index, 1));
  }
  const until = now + halfHour;
  const priorities = new Map<string, number>();
  const offer = (id: string, rank: number) => {
    const prior = priorities.get(id);
    if (prior === undefined ? mediaId.safeParse(id).success : rank < prior) priorities.set(id, rank);
  };
  // Expand one channel at a time. No need to retain an entire station's
  // schedule or replay a looping bed beyond one cycle per cut.
  for (const channel of channels) {
    const base = channel.id === tuned ? 0 : halfHour;
    const { occurrences } = await compileListings(store, catalog, deployment, [channel], now, until, Number.MAX_SAFE_INTEGER);
    for (const cut of occurrences) {
      const start = Math.max(now, Date.parse(cut.startsAt));
      if (cut.media.kind === "video" || cut.media.kind === "image") offer(cut.media.mediaId, base + start);
      const bed = cut.audioBed;
      if (!bed) continue;
      const end = Math.min(until, Date.parse(cut.endsAt));
      const first = bedSlot(bed, start);
      const index = bed.tracks.indexOf(first.track);
      let at = first.startsAt;
      for (let i = 0; i < bed.tracks.length && at < end; i++) {
        const track = bed.tracks[(index + i) % bed.tracks.length]!;
        offer(track.mediaId, base + Math.max(start, at));
        at += Math.round(track.durationSeconds * 1000);
      }
    }
    if (channel.id === tuned && priorities.size >= maxAssets) break;
  }
  return [...priorities].sort((a, b) => a[1] - b[1]).slice(0, maxAssets).map(([id], priority) => ({ id, priority }));
}
