import type { Occurrence, OccurrenceBed, Presentation } from "./presentation";

export function liveOccurrence(presentation: Presentation, channelId: string, now: number): Occurrence | undefined {
  if (!presentation.channels.some((channel) => channel.id === channelId && channel.enabled)) return undefined;
  return presentation.occurrences.find((item) => item.channelId === channelId && Date.parse(item.startsAt) <= now && now < Date.parse(item.endsAt));
}

/** The source identity does not include credentials, metadata or the timer's deadline. */
export function playbackKey(item: Occurrence): string {
  const media = item.media;
  return JSON.stringify([item.id, media.kind, media.kind === "web" ? media.url : media.kind === "slate" ? null : media.mediaId, item.artifactRevision]);
}

/** Undefined means the slot ended (or moved) during startup; reselect, don't play it. */
export function joinOffset(item: Occurrence, now: number, duration: number): number | undefined {
  const start = Date.parse(item.startsAt);
  if (now < start || now >= Date.parse(item.endsAt)) return undefined;
  if (item.seekPolicy !== "live") return 0;
  const elapsed = (now - start) / 1000;
  if (!Number.isFinite(duration) || duration <= 0) return elapsed;
  if (item.loop) return elapsed % duration;
  // Do not seek to the exact ended frame on a non-looping programme.
  return Math.min(elapsed, Math.max(0, duration - 0.05));
}

export interface BedSlot {
  key: string;
  track: OccurrenceBed["tracks"][number];
  startsAt: number;
  endsAt: number;
}

/** Beds follow the block even when video playback restarts at tune-in. */
export function bedSlot(bed: OccurrenceBed, now: number): BedSlot {
  const start = Date.parse(bed.startsAt);
  const elapsed = Math.max(0, now - start);
  const cycle = bed.tracks.reduce((sum, track) => sum + Math.round(track.durationSeconds * 1000), 0);
  let offset = elapsed % cycle;
  let cursor = start + elapsed - offset;
  for (const track of bed.tracks) {
    const length = Math.round(track.durationSeconds * 1000);
    if (offset < length) {
      return { key: JSON.stringify([cursor, track.mediaId, track.artifactRevision]), track, startsAt: cursor, endsAt: cursor + length };
    }
    offset -= length;
    cursor += length;
  }
  throw new Error("Audio bed must have a duration");
}
