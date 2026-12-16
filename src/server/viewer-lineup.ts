import type { Presentation, PresentationProgram } from "./presentation.ts";
import { bedWindow } from "./shared/bed.ts";

export const viewerWindowMs = 180_000;
export const viewerGridMs = 3 * 3600_000;
export const viewerByteLimit = 8 * 1024 * 1024;

export interface ViewerFile { digest: string; mime: string }

// The upstream is the private Cable presentation, never a caller-supplied URL or catalog ID.
// Keep grid blocks for three hours but only send actual cuts for the next few refreshes.
export function viewerLineup(source: Presentation, web: ReadonlySet<string>, now: number) {
  const { revision, bridge, skin, theme, fit, banner, bannerSeconds, uiScale, gallery } = source;
  if (bridge.state !== "online" || revision.stale) throw new Error("Off air");
  const channels = source.channels.filter(c => c.enabled && !c.standbyMessage)
    .map(({ id, number, name, callsign, accent, enabled, fit }) => ({ id, number, name, callsign, accent, enabled, fit }));
  const enabled = new Set(channels.map(c => c.id));
  const blocks = source.blocks.filter(b => enabled.has(b.channelId) && Date.parse(b.endsAt) > now && Date.parse(b.startsAt) < now + viewerGridMs)
    .map(({ id, channelId, title, source, startsAt, endsAt }) => ({ id, channelId, title, source, startsAt, endsAt }));
  // Cable already clipped each bed at generation time. Don't loop that
  // shortened cycle into the gap introduced by delivery or clock skew.
  const horizon = Math.min(now, Date.parse(revision.generatedAt)) + viewerWindowMs;
  const files = new Map<string, ViewerFile>();
  const occurrences = [];
  for (const cut of source.occurrences) {
    const from = Math.max(now, Date.parse(cut.startsAt));
    const until = Math.min(horizon, Date.parse(cut.endsAt));
    if (!enabled.has(cut.channelId) || !(from < until)) continue;
    const { id, blockId, channelId, startsAt, endsAt, seekPolicy, loop, muted, volume, placard } = cut;
    const timing = { id, blockId, channelId, startsAt, endsAt, seekPolicy, loop, muted, volume, placard, hasThumbnail: false };
    const media = publicMedia(cut, web, files);
    if (!media) {
      occurrences.push({ ...timing, kind: "slate", title: "Unavailable in browser", media: { kind: "slate" } });
      continue;
    }
    const bed = cut.audioBed;
    // Only authorize tracks audible during this cut, not the entire bed or
    // even its other slots within the window (a blocked web cut may follow).
    const audible = bed && bedWindow(bed, from, until);
    const tracks = audible?.tracks.map(({ mediaId, durationSeconds, artifactRevision }) => {
      if (!artifactRevision) throw new Error("Missing bed revision");
      files.set(mediaId, { digest: artifactRevision, mime: "audio" });
      return { mediaId, durationSeconds, artifactRevision };
    });
    const audioBed = bed && audible && { startsAt: audible.startsAt, level: bed.level, policy: bed.policy, tracks };
    occurrences.push({ ...timing, kind: cut.kind, title: cut.title, artist: cut.artist, media, artifactRevision: cut.artifactRevision, audioBed });
  }
  const guide = { revision, bridge, skin, theme, fit, banner, bannerSeconds, uiScale, gallery, autoScroll: false, channels, blocks, occurrences };
  return { guide, files };
}

function publicMedia({ media, artifactRevision }: PresentationProgram, web: ReadonlySet<string>, files: Map<string, ViewerFile>) {
  if (media.kind === "slate") return { kind: media.kind };
  const { kind, mediaId } = media;
  if (media.kind === "web") return web.has(media.url) ? { kind, mediaId, url: media.url } : undefined;
  if (!artifactRevision) return undefined;
  files.set(mediaId, { digest: artifactRevision, mime: media.mime });
  return { kind, mediaId, mime: media.mime };
}
