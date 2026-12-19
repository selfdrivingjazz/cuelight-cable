import { z } from "zod";
import type { CuelightCatalog, CuelightMedia } from "./cuelight.ts";
import { ValidationError } from "./domain.ts";
import { compileListings } from "./presentation.ts";
import { halfHour } from "./rotation.ts";
import { bedSlot } from "./shared/bed.ts";
import type { Store } from "./store.ts";

const mediaId = z.uuid();
const maxAssets = 128;
const spareBytes = 32 * 1024 * 1024;
export const assetRequest = z.strictObject({
  channelId: z.uuid().optional(), profile: z.enum(["720p", "1080p"]).optional(), revision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  adjacent: z.boolean().optional(), lookaheadOnly: z.boolean().optional(),
  // Exclusions only: these values can never nominate an asset.
  streaming: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(2).optional(),
});

/** Resolve once per request. Never mutate CachedCatalog's original or change
 * the duration used by the station clock. Only the chosen bytes go on air. */
export function screenCatalog(source: CuelightCatalog, profile?: "720p" | "1080p", pinned?: ReadonlyMap<string, string>) {
  const selected = new Map<string, Promise<CuelightMedia | undefined>>();
  return {
    playlist: (id: string) => source.playlist(id),
    media(id: string) {
      let pending = selected.get(id);
      if (!pending) {
        pending = source.media(id).then(media => {
          const versions = media?.renditions;
          if (!profile || !media?.artifact) return media;
          const chosen = pinned ? versions?.find(r => r.digest === pinned.get(id))
            : versions?.find(r => r.profile === profile) ?? versions?.find(r => r.profile === "720p");
          // A display size is not proof of HEVC hardware decoding. Preserve
          // the authored duration while an H.264 rendition is pending.
          if (!chosen) return /^(hevc|h[.]?265|hev1|hvc1)$/i.test(media.videoCodec ?? "") ? { ...media, artifact: undefined } : media;
          const { digest, size, mediaType } = chosen;
          return { ...media, artifact: { ...media.artifact, digest, size, mediaType } };
        });
        selected.set(id, pending);
      }
      return pending;
    },
  };
}

/** The screen chooses a channel, never the files. Compile the tuned clock
 * first, then optionally one instant on either side, never the full lineup. */
export async function selectAssets(store: Store, source: CuelightCatalog, deploymentId: string, request: z.infer<typeof assetRequest>, now: number, pinned?: ReadonlyMap<string, string>) {
  const { channelId, profile, adjacent, lookaheadOnly } = request;
  if (!channelId) return [];
  const deployment = store.deployment(deploymentId);
  const channels = store.listChannels(deploymentId).filter(channel => channel.enabled && !channel.standby);
  const index = channels.findIndex(channel => channel.id === channelId);
  if (index < 0) throw new ValidationError("channelId", "Channel unavailable");
  const catalog = screenCatalog(source, profile, pinned);
  const priorities = new Map<string, number>();
  const offer = (id: string, rank: number) => {
    const prior = priorities.get(id);
    if (prior === undefined ? mediaId.safeParse(id).success : rank < prior) priorities.set(id, rank);
  };
  const tuned = channels[index]!;
  const selected = new Set([tuned]);
  if (adjacent) {
    selected.add(channels[(index + 1) % channels.length]!);
    selected.add(channels[(index + channels.length - 1) % channels.length]!);
  }
  for (const channel of selected) {
    const base = channel === tuned ? 0 : halfHour;
    const until = now + (channel === tuned ? halfHour : 1);
    const { occurrences } = await compileListings(store, catalog, deployment, [channel], now, until, Number.MAX_SAFE_INTEGER);
    for (const cut of occurrences) {
      const start = Math.max(now, Date.parse(cut.startsAt));
      if (cut.media.kind === "video" || cut.media.kind === "image") offer(cut.media.mediaId, base + start);
      const bed = cut.audioBed;
      if (!bed) continue;
      const end = Math.min(until, Date.parse(cut.endsAt));
      const first = bedSlot(bed, start);
      const offset = bed.tracks.indexOf(first.track);
      let at = first.startsAt;
      for (let i = 0; i < bed.tracks.length && at < end; i++) {
        const track = bed.tracks[(offset + i) % bed.tracks.length]!;
        offer(track.mediaId, base + Math.max(start, at));
        at += Math.round(track.durationSeconds * 1000);
      }
    }
    if (priorities.size >= maxAssets) break;
  }
  const assets: { id: string; priority: number; sha256?: string }[] = [];
  const excluded = new Set(request.streaming);
  let spare = spareBytes;
  for (const [id, rank] of [...priorities].sort((a, b) => a[1] - b[1])) {
    // Older bridges cannot join a native download. Never nominate their
    // current stream, even if it appears again later in the same window.
    const media = await catalog.media(id);
    if (!media?.artifact || (pinned && media.artifact.digest !== pinned.get(id))) continue;
    if (lookaheadOnly && rank === now) excluded.add(media.artifact.digest);
    if (excluded.has(media.artifact.digest)) continue;
    if (rank >= now + halfHour) {
      if (media.artifact.size > spare) continue;
      spare -= media.artifact.size;
    }
    assets.push({ id, priority: assets.length, ...(profile && media.renditions?.length && { sha256: media.artifact.digest }) });
    if (assets.length === maxAssets) break;
  }
  return assets;
}
