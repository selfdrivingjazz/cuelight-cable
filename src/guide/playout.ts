import type { Occurrence, Presentation } from "./presentation";

export function liveOccurrence(presentation: Presentation, channelId: string, now: number): Occurrence | undefined {
  if (!presentation.channels.some((channel) => channel.id === channelId && channel.enabled)) return undefined;
  return presentation.occurrences.find((item) => item.channelId === channelId && Date.parse(item.startsAt) <= now && now < Date.parse(item.endsAt));
}

export function viewerTune(presentation: Presentation, ch: string | null, now: number): Occurrence | undefined {
  if (!ch) return undefined;
  const channel = presentation.channels.find(row => String(row.number) === ch);
  return liveOccurrence(presentation, channel?.id ?? ch, now);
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
