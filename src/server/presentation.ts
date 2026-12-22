import { createHash, type Hash } from "node:crypto";
import type { ScrollSettings } from "./shared/scroll.ts";
import type { BannerSettings } from "./shared/banner.ts";
import type { Fit } from "./shared/fit.ts";
import type { CuelightCatalog, CuelightMedia, CuelightPlaylist } from "./cuelight.ts";
import { type AudioBed, type Block, type BumperPool, type Channel, type GuideDensity, type SeekPolicy, type Theme, type UiScale } from "./domain.ts";
import type { Store } from "./store.ts";
import { effectiveBlocks } from "./rotation.ts";
import { bedWindow } from "./shared/bed.ts";
import { viewerByteLimit, viewerGridMs, viewerWindowMs } from "./viewer-lineup.ts";

export const guideBridgeProtocol = "2";
const minuteMs = 60_000;
const guideLookbackMs = 60 * minuteMs;

export interface PresentationChannel {
  fit?: Fit;
  id: string;
  number: number;
  name: string;
  callsign: string;
  accent: string;
  enabled: boolean;
  standbyMessage?: string;
}

export interface PresentationBlock {
  id: string;
  channelId: string;
  startsAt: string;
  endsAt: string;
  title: string;
  source: "playlist" | "media" | "segments";
}

export type PresentationMedia =
  | { kind: "video"; mediaId: string; mime: "video/mp4" }
  | { kind: "image"; mediaId: string; mime: "image/jpeg" | "image/png" | "image/webp" }
  | { kind: "web"; mediaId: string; url: string }
  | { kind: "slate" };

export interface PresentationAudioBed extends Omit<AudioBed, "tracks"> {
  startsAt: string;
  tracks: { mediaId: string; durationSeconds: number; artifactRevision?: string }[];
}

export interface PresentationProgram {
  id: string;
  kind: "program" | "bumper" | "slate";
  blockId: string;
  itemId?: string;
  itemPosition?: number;
  occurrence?: number;
  channelId: string;
  startsAt: string;
  endsAt: string;
  title: string;
  subtitle?: string;
  artist?: string;
  credit?: string;
  artifactRevision?: string;
  media: PresentationMedia;
  hasThumbnail: boolean;
  posterRevision?: string;
  seekPolicy: SeekPolicy;
  audioBed?: PresentationAudioBed;
  placard: "start";
  fit: "fit" | "fill";
  loop: boolean;
  muted: boolean;
  volume: number;
}

/** The document parsed by the guide. */
export interface Presentation extends ScrollSettings, BannerSettings {
  assetRevision?: string;
  fit: Fit;
  revision: { id: string; digest: string; generatedAt: string; timezone: string; stale: boolean; guideDensity: GuideDensity };
  channels: PresentationChannel[];
  blocks: PresentationBlock[];
  occurrences: PresentationProgram[];
  bridge: { protocolVersion: string; state: "online" };
  theme: Theme;
  skin: string;
  uiScale: UiScale;
  gallery: boolean;
  seekPolicy: SeekPolicy;
}

/** Maps catalog media to what Cable can actually play in the browser. */
export function playableMedia(media: CuelightMedia): PresentationMedia | undefined {
  if (media.kind === "web") return media.url && /^https?:\/\//i.test(media.url) ? { kind: "web", mediaId: media.id, url: media.url } : undefined;
  const mime = readyMime(media);
  if (mime === "video/mp4") return { kind: "video", mediaId: media.id, mime };
  if (mime === "image/jpeg" || mime === "image/png" || mime === "image/webp") return { kind: "image", mediaId: media.id, mime };
  return undefined;
}

function readyMime(media: CuelightMedia | undefined): string | undefined {
  const artifact = media?.artifact;
  return artifact && (!artifact.state || artifact.state === "ready") ? artifact.mediaType.trim().toLowerCase() : undefined;
}

type Art = Pick<PresentationProgram, "title" | "artist" | "credit" | "artifactRevision" | "media" | "hasThumbnail" | "posterRevision" | "fit" | "loop" | "muted" | "volume">;
type Item = { ms: number; art?: Art; itemId?: string; itemPosition?: number; subtitle?: string; wholeBlock?: boolean };
type Run = { items: Item[]; ms: number; repeat: number | "fill" };
type Fill = { spots: (Art & { ms: number })[]; slate: Art };
type Resolve = (id: string) => Promise<CuelightMedia | undefined>;
const ms = (seconds: number) => Math.max(1, Math.round(seconds * 1000));

function artwork(media: CuelightMedia | undefined, title?: string): Art | undefined {
  if (!media) return undefined;
  const playable = playableMedia(media);
  if (!playable) return undefined;
  const { credit, source } = media;
  // Older catalog imports carry credits in the description.
  const lines = media.description?.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const tagged = lines?.find((line) => /^Credit:/i.test(line))?.slice(7).trim();
  const sourceLine = lines?.findIndex((line) => /^Source:/i.test(line));
  const byline = sourceLine === 1 || sourceLine === 2 ? lines?.[0] : undefined;
  const web = playable.kind === "web";
  return {
    title: title || media.title, artist: media.artist || (web ? byline : undefined),
    credit: credit || tagged || (web ? (sourceLine === 2 ? lines?.[1] : undefined) || source || new URL(playable.url).hostname : byline || source),
    artifactRevision: media.artifact?.digest, media: playable, hasThumbnail: !!media.thumbnail,
    posterRevision: web ? undefined : media.thumbnail?.digest,
    fit: media.playback?.fit ?? "fill", loop: media.playback?.loop ?? true,
    muted: media.playback?.muted ?? false, volume: media.playback?.volume ?? 100,
  };
}

/** Round up to an on-air wall-clock mark, anchored at local midnight. Walk
 * real instants so skipped labels do not exist and repeated labels air twice. */
function padToNext(end: number, interval: number, clock: Intl.DateTimeFormat): number {
  for (let at = Math.ceil(end / minuteMs) * minuteMs; ; at += minuteMs) {
    const parts = clock.formatToParts(at);
    const hours = Number(parts.find((part) => part.type === "hour")!.value);
    const minutes = Number(parts.find((part) => part.type === "minute")!.value);
    if ((hours * 60 + minutes) % interval === 0) return at;
  }
}

async function resolveBed(resolve: Resolve, bed: AudioBed | null | undefined, startsAt: string): Promise<PresentationAudioBed | undefined> {
  if (!bed) return undefined;
  const tracks = (await Promise.all(bed.tracks.map(async (track) => {
    const media = await resolve(track.mediaId);
    const durationSeconds = track.durationSeconds ?? media?.durationSeconds;
    if (durationSeconds == null || !readyMime(media)?.startsWith("audio/")) return undefined;
    return { ...track, durationSeconds, artifactRevision: media?.artifact?.digest };
  }))).filter((track) => track !== undefined);
  return tracks.length ? { ...bed, startsAt, tracks } : undefined;
}

async function resolveFill(resolve: Resolve, pool: BumperPool | undefined, seed: string): Promise<Fill> {
  const candidates = await Promise.all((pool?.items ?? []).map(async (spot, index) => {
    const media = await resolve(spot.mediaId);
    const duration = spot.durationSeconds ?? media?.durationSeconds;
    const art = artwork(media);
    if (duration == null || !art || art.media.kind === "web") return undefined;
    return { ...art, loop: false, ms: ms(duration), rank: pool?.order === "shuffle" ? createHash("sha256").update(`${seed}:${index}`).digest("hex") : "" };
  }));
  const spots = candidates.filter((item) => item !== undefined);
  if (pool?.order === "shuffle") spots.sort((a, b) => a.rank.localeCompare(b.rank));
  const slate = pool?.slateMediaId ? artwork(await resolve(pool.slateMediaId)) : undefined;
  return { spots, slate: slate && slate.media.kind !== "web" ? { ...slate, loop: true } : { title: "Station slate", media: { kind: "slate" }, hasThumbnail: false, fit: "fit", loop: true, muted: true, volume: 0 } };
}

async function stationWindow(store: Store, catalog: CuelightCatalog, deploymentId: string, now: Date, viewer: boolean, appAssets: boolean, align = 0) {
  const deployment = store.deployment(deploymentId);
  const { theme, timezone, guideDensity, skin, uiScale, gallery, seekPolicy, fit, banner, bannerSeconds, autoScroll, rowsPerMinute, topHoldSeconds, bottomHoldSeconds } = deployment;
  const horizon = Math.min(deployment.guideHorizonSeconds * 1000, viewer ? viewerGridMs : Infinity);
  // Unlike the moving guide digest, the asset revision follows edits, not
  // every short cut entering or leaving the guide window.
  const edits = appAssets && deployment.cuelightMediaId ? createHash("sha256").update(`${deployment.version};`) : undefined;
  const at = align ? Math.floor(now.getTime() / align) * align : now.getTime();
  const end = align ? at + (Math.ceil(horizon / align) + 1) * align : at + horizon;
  const { channels, blocks, occurrences } = await compileListings(store, catalog, deployment, store.listChannels(deploymentId),
    at, end, Infinity, viewer, edits);
  const content = { theme, timezone, guideDensity, skin, uiScale, gallery, seekPolicy, fit, banner, bannerSeconds, autoScroll, rowsPerMinute, topHoldSeconds, bottomHoldSeconds, channels, blocks, occurrences };
  return { content, version: deployment.version, assetRevision: edits?.digest("hex"), at, end };
}

/** Compile stable slots in a moving window without replaying old rotations. */
export async function buildPresentation(store: Store, catalog: CuelightCatalog, deploymentId: string, now = new Date(), viewer = false, appAssets = false): Promise<Presentation> {
  const { content, version, assetRevision } = await stationWindow(store, catalog, deploymentId, now, viewer, appAssets);
  const hash = createHash("sha256");
  let remaining = viewerByteLimit;
  for (const chunk of presentationJSON({ deploymentId, version, ...content })) {
    if (viewer) {
      remaining -= Buffer.byteLength(chunk);
      if (remaining < 0) throw new Error("Viewer presentation too large");
    }
    hash.update(chunk);
  }
  const digest = hash.digest("hex");
  const { timezone, guideDensity } = content;
  return { ...content, ...(assetRevision && { assetRevision }), revision: { id: digest, digest: `sha256:${digest}`, generatedAt: now.toISOString(), timezone, stale: false, guideDensity }, bridge: { protocolVersion: guideBridgeProtocol, state: "online" } };
}

const sliceMs = 30 * minuteMs;

/** Every cut belongs to its start slice. Carry a spanning cut or block into
 * the first retained slice only, without clipping its original clock. */
export async function listingSlices(store: Store, catalog: CuelightCatalog, deploymentId: string, appAssets: boolean, now = new Date(), live = false) {
  const { content, version, assetRevision, at, end } = await stationWindow(store, catalog, deploymentId, now, false, appAssets, sliceMs);
  const { blocks, occurrences, ...settings } = content;
  const first = at - guideLookbackMs;
  type Slice = { blocks: PresentationBlock[]; occurrences: PresentationProgram[] };
  const slices = new Map<number, Slice>();
  const slice = (item: { startsAt: string }) => {
    const start = Math.max(first, Math.floor(Date.parse(item.startsAt) / sliceMs) * sliceMs);
    let entry = slices.get(start);
    if (!entry) slices.set(start, entry = { blocks: [], occurrences: [] });
    return entry;
  };
  // Keep the same asset revision and rendition pins as the full guide. Only
  // narrow the wire window, preserving original clocks across both reads.
  // A screen clock slightly behind the station still needs the preceding cut.
  const from = new Date(now.getTime() - 15_000).toISOString();
  const until = new Date(live ? now.getTime() + 10 * minuteMs : end).toISOString();
  const overlaps = (item: { startsAt: string; endsAt: string }) => item.startsAt < until && item.endsAt > from;
  for (const block of blocks) if (!live || overlaps(block)) slice(block).blocks.push(block);
  for (const cut of occurrences) if (!live || overlaps(cut)) slice(cut).occurrences.push(cut);
  const hash = createHash("sha256").update(JSON.stringify({ deploymentId, version, assetRevision, settings }));
  const parts = [...slices].sort(([a], [b]) => a - b).map(([start, slice]) => {
    const digest = createHash("sha256");
    for (const chunk of compactJSON(slice)) digest.update(chunk);
    const id = digest.digest("base64url");
    hash.update(`${start}:${id};`);
    return { id, slice };
  });
  const digest = hash.digest("hex");
  const { timezone, guideDensity } = settings;
  const header = { ...settings, assetRevision, revision: { id: digest, digest: `sha256:${digest}`, generatedAt: now.toISOString(), timezone, stale: false, guideDensity },
    bridge: { protocolVersion: guideBridgeProtocol, state: "online" } };
  function* encode(known?: Set<string>) {
    yield JSON.stringify(header).slice(0, -1) + ',"slices":[';
    for (const [index, { id, slice }] of parts.entries()) {
      yield `${index ? "," : ""}{"id":"${id}"`;
      if (!known?.has(id)) {
        yield ',"data":';
        yield* compactJSON(slice);
      }
      yield "}";
    }
    yield "]}";
  }
  const files = new Map<string, string>();
  if (assetRevision) {
    const seen = new Set<PresentationAudioBed>();
    for (const cut of occurrences) {
      if (cut.artifactRevision && (cut.media.kind === "video" || cut.media.kind === "image")) files.set(cut.media.mediaId, cut.artifactRevision);
      if (!cut.audioBed || seen.has(cut.audioBed)) continue;
      seen.add(cut.audioBed);
      for (const track of cut.audioBed.tracks) if (track.artifactRevision) files.set(track.mediaId, track.artifactRevision);
    }
  }
  return { tag: `W/"${digest}"`, ids: new Set(parts.map(part => part.id)), assetRevision, files, encode,
    generatedAt: header.revision.generatedAt, until };
}

// The compiler shares a bed across its block. Intern the track list rather
// than repeating it on every cut, retaining the block's independent clock.
function* compactJSON({ blocks, occurrences }: Pick<Presentation, "blocks" | "occurrences">) {
  const beds = new Map<PresentationAudioBed, number>();
  yield '{"blocks":' + JSON.stringify(blocks) + ',"occurrences":[';
  for (let i = 0; i < occurrences.length; i += 64) {
    const batch = occurrences.slice(i, i + 64).map(cut => {
      const bed = cut.audioBed;
      if (!bed) return cut;
      if (!beds.has(bed)) beds.set(bed, beds.size);
      return { ...cut, audioBed: beds.get(bed) };
    });
    yield (i ? "," : "") + JSON.stringify(batch).slice(1, -1);
  }
  yield '],"beds":' + JSON.stringify([...beds.keys()]) + "}";
}

export async function compileListings(store: Store, catalog: CuelightCatalog, deployment: ReturnType<Store["deployment"]>,
  selected: Channel[], at: number, gridEnd: number, perChannel = Infinity, viewer = false, edits?: Hash) {
  const { timezone, seekPolicy } = deployment;
  const lookback = at - guideLookbackMs;
  const windowStart = !viewer && perChannel === Infinity ? lookback : at;
  const windowEnd = viewer ? Math.min(gridEnd, at + viewerWindowMs) : gridEnd;
  // Fail rather than return incomplete playout for an exceptionally dense station.
  const viewerLimit = 8192;
  const clock = new Intl.DateTimeFormat("en", { timeZone: timezone, hourCycle: "h23", hour: "numeric", minute: "numeric" });
  const mediaCache = new Map<string, Promise<CuelightMedia | undefined>>();
  const resolve: Resolve = (id) => {
    let request = mediaCache.get(id);
    if (!request) {
      request = catalog.media(id);
      mediaCache.set(id, request);
    }
    return request;
  };
  const playlistCache = new Map<string, Promise<CuelightPlaylist | undefined>>();
  const getPlaylist: CuelightCatalog["playlist"] = (id) => {
    let request = playlistCache.get(id);
    if (!request) {
      request = catalog.playlist(id);
      playlistCache.set(id, request);
    }
    return request;
  };
  const channels: PresentationChannel[] = [];
  const blocks: PresentationBlock[] = [];
  const occurrences: PresentationProgram[] = [];
  for (const channel of selected) {
    if (viewer && (!channel.enabled || channel.standby)) continue;
    const limit = viewer ? viewerLimit + 1 : occurrences.length + perChannel;
    channels.push({ id: channel.id, number: channel.number, name: channel.name, callsign: channel.callsign, accent: channel.accent, enabled: channel.enabled, fit: channel.fit, ...(channel.standby ? { standbyMessage: "Off air" } : {}) });
    edits?.update(`${channel.id}:${channel.version};`);
    const authored = effectiveBlocks(store, channel, lookback, gridEnd);
    for (const [index, block] of authored.entries()) {
      const blockStart = Date.parse(block.startsAt);
      if (blockStart >= gridEnd) break;
      const authoredEnd = Date.parse(block.endsAt);
      const next = authored[index + 1];
      // Padding can claim otherwise empty air, never an adjacent booked slot.
      const blockEnd = Math.min(block.padding ? padToNext(authoredEnd, block.padding.intervalMinutes, clock) : authoredEnd, next ? Date.parse(next.startsAt) : Infinity);
      if (blockEnd <= windowStart || blockEnd <= blockStart) continue;
      if (!block.recurring) edits?.update(`${block.id}:${block.version};`);
      if (viewer && blocks.length >= viewerLimit) throw new Error("Viewer grid too dense");
      blocks.push({ id: block.id, channelId: channel.id, startsAt: block.startsAt, endsAt: new Date(blockEnd).toISOString(), title: block.title, source: block.segments.length !== 1 ? "segments" : block.segments[0]!.mediaId ? "media" : "playlist" });
      if (blockStart >= windowEnd) continue;
      const pool = block.padding?.poolId ? deployment.bumperPools.find((pool) => pool.id === block.padding?.poolId) : deployment.bumperPools[0];
      const [runs, bed, fill] = await Promise.all([
        resolveRuns(resolve, getPlaylist, block, authoredEnd - blockStart),
        resolveBed(resolve, block.audioBed === undefined ? channel.audioBed : block.audioBed, block.startsAt),
        block.padding && resolveFill(resolve, pool, block.id),
      ]);
      // Trim once per block, before the wire encoder repeats the bed on every cut.
      const audio = viewer && bed
        ? { ...bed, ...bedWindow(bed, Math.max(blockStart, at), Math.min(blockEnd, windowEnd)) }
        : bed;
      compile({ block, blockStart, blockEnd, windowStart, windowEnd, runs, bed: audio, fill, seekPolicy: block.seekPolicy ?? seekPolicy, out: occurrences, limit });
      if (viewer && occurrences.length > viewerLimit) throw new Error("Viewer playout too dense");
      if (occurrences.length >= limit) break;
    }
  }
  if (edits) {
    for (const id of [...playlistCache.keys()].sort()) edits.update(`${id}:${(await playlistCache.get(id))?.version};`);
    for (const id of [...mediaCache.keys()].sort()) edits.update(`${id}:${(await mediaCache.get(id))?.artifact?.digest};`);
  }
  return { channels, blocks, occurrences };
}

// Thousands of short cuts can make a single UTF-16 JSON string larger than
// the rest of the heap. Bound both digest and wire encoding to small batches.
export function* presentationJSON<T extends Pick<Presentation, "occurrences">>({ occurrences, ...metadata }: T) {
  yield JSON.stringify(metadata).slice(0, -1) + ',"occurrences":[';
  const batchSize = 64;
  for (let i = 0; i < occurrences.length; i += batchSize) {
    const batch = JSON.stringify(occurrences.slice(i, i + batchSize));
    yield (i ? "," : "") + batch.slice(1, -1);
  }
  yield "]}";
}

async function resolveRuns(resolve: Resolve, playlist: CuelightCatalog["playlist"], block: Block, authoredMs: number): Promise<Run[]> {
  const runs = await Promise.all(block.segments.map(async (segment) => {
    let items: Item[];
    if (segment.mediaId) {
      const media = await resolve(segment.mediaId);
      const duration = segment.durationSeconds ?? media?.durationSeconds;
      const single = block.segments.length === 1;
      if (duration == null && !single) return { items: [], ms: 0, repeat: segment.repeat ?? 1 };
      const art = artwork(media, single ? block.title : undefined);
      if (duration == null) {
        if (art) art.loop = true;
        items = [{ ms: authoredMs, art, wholeBlock: true }];
      } else {
        items = [{ ms: ms(duration), art }];
      }
    } else {
      const source = await playlist(segment.playlistId!);
      // Control returns position order. A converted segment keeps its own
      // repeat and padding boundary even when the playlist length changes.
      let selected = source?.items ?? [];
      const slot = segment.slot;
      if (slot && selected.length > 1) {
        const { index, count, cycle } = slot;
        const n = selected.length;
        if (cycle && n !== count) {
          // Advance through the new order across successive turns. Packing two
          // full-length items into a padded slot would replace both by filler.
          const turn = Math.floor((Date.parse(block.startsAt) - cycle.anchor) / cycle.period);
          // One-off bookings have playlist positions but consume no recurring slots.
          const position = ((cycle.ordinal ?? index) + (turn % n) * cycle.stride) % n;
          selected = [selected[(position + n) % n]!];
        } else if (n <= count) selected = [selected[index % n]!];
        else selected = selected.slice(Math.floor(index * n / count), Math.floor((index + 1) * n / count));
      }
      const resolved = await Promise.all(selected.map(async (item) => {
        const media = item.mediaId ? await resolve(item.mediaId) : undefined;
        const duration = item.durationSeconds > 0 ? item.durationSeconds : media?.durationSeconds;
        if (duration == null) return undefined;
        const art = artwork(media, item.title);
        const wholeBlock = !!slot?.hold && ms(duration) === authoredMs;
        if (art && wholeBlock) art.loop = true;
        return { ms: ms(duration), art, wholeBlock, itemId: item.id, itemPosition: item.position, subtitle: item.subtitle || undefined };
      }));
      items = resolved.filter((item) => item !== undefined).sort((a, b) => a.itemPosition - b.itemPosition || a.itemId.localeCompare(b.itemId));
    }
    return { items, ms: items.reduce((sum, item) => sum + item.ms, 0), repeat: segment.repeat ?? 1 };
  }));
  return runs.filter((run) => run.ms > 0);
}

interface CompileOptions {
  block: Block;
  blockStart: number;
  blockEnd: number;
  windowStart: number;
  windowEnd: number;
  runs: Run[];
  bed?: PresentationAudioBed;
  fill?: Fill;
  seekPolicy: SeekPolicy;
  out: PresentationProgram[];
  limit: number;
}

function compile({ block, blockStart, blockEnd, windowStart, windowEnd, runs, bed, fill, seekPolicy, out, limit }: CompileOptions) {
  let cursor = blockStart;
  let ordinal = 0;
  const pod = block.padding?.breakSeconds ? ms(block.padding.breakSeconds) : 0;
  let horizonEnd = Math.min(blockEnd, windowEnd);
  const emit = (kind: PresentationProgram["kind"], art: Art | undefined, start: number, end: number, index: number, item?: Item) => {
    if (!art || start >= windowEnd || end <= windowStart || out.length >= limit) return;
    if (out.length === limit - 1) horizonEnd = start;
    const single = !fill && item?.wholeBlock;
    out.push({ ...art, id: kind === "program" ? single ? block.id : `${block.id}:${index}` : `${block.id}:${kind}:${start}`, kind, channelId: block.channelId, blockId: block.id, startsAt: new Date(start).toISOString(), endsAt: new Date(end).toISOString(), seekPolicy, audioBed: bed, placard: "start", ...(item?.itemId ? { itemId: item.itemId, itemPosition: item.itemPosition, occurrence: index } : {}), ...(item?.subtitle ? { subtitle: item.subtitle } : {}) });
  };
  const insertFill = (length: number) => {
    const end = cursor + length;
    if (fill && cursor < windowEnd && end > windowStart) {
      const spots = fill.spots;
      let next = 0;
      while (cursor < end && cursor < windowEnd && out.length < limit) {
        let spot: Fill["spots"][number] | undefined;
        for (let attempt = 0; attempt < spots.length; attempt++) {
          const candidate = spots[next]!;
          next = (next + 1) % spots.length;
          if (candidate.ms <= end - cursor) { spot = candidate; break; }
        }
        if (!spot) {
          emit("slate", fill.slate, cursor, end, 0);
          break;
        }
        emit("bumper", spot, cursor, cursor + spot.ms, 0);
        cursor += spot.ms;
      }
    }
    cursor = end;
  };
  const runMs = (run: Run) => run.ms + pod * run.items.length;
  const playRun = (run: Run): boolean => {
    if (fill && cursor + runMs(run) - (ordinal === 0 ? pod : 0) > blockEnd) return false;
    for (const item of run.items) {
      if (cursor >= horizonEnd) break;
      if (ordinal > 0 && pod) insertFill(pod);
      const end = Math.min(cursor + item.ms, blockEnd);
      emit("program", item.art, cursor, end, ++ordinal, item);
      cursor = end;
    }
    return true;
  };
  const playRepeats = (run: Run, count: number): boolean => {
    const available = Math.min(windowStart, blockEnd) - cursor + (ordinal === 0 ? pod : 0);
    const skip = Math.max(0, Math.min(count, Math.floor(available / runMs(run))));
    if (skip) {
      cursor += skip * runMs(run) - (ordinal === 0 ? pod : 0);
      ordinal += skip * run.items.length;
    }
    for (let turn = skip; turn < count && cursor < horizonEnd; turn++) if (!playRun(run)) return false;
    return true;
  };
  const cycleMs = runs.reduce((sum, run) => sum + (run.repeat === "fill" ? 0 : runMs(run) * run.repeat), 0);
  if (runs.length && !runs.some((run) => run.repeat === "fill")) {
    const skip = Math.max(0, Math.floor((Math.min(windowStart, blockEnd) - cursor + pod) / cycleMs));
    if (skip) {
      cursor += skip * cycleMs - pod;
      ordinal = skip * runs.reduce((count, run) => count + run.items.length * (run.repeat as number), 0);
    }
  }
  cycle: while (runs.length && cursor < horizonEnd) {
    for (const run of runs) {
      if (!playRepeats(run, run.repeat === "fill" ? Infinity : run.repeat)) break cycle;
    }
  }
  if (fill && cursor < horizonEnd) insertFill(blockEnd - cursor);
}
