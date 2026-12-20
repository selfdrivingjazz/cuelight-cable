import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import ipaddr from "ipaddr.js";
import { z } from "zod";
import { Denied, type Access, type Actor } from "./access.ts";
import { operations, type Args, type Operation } from "./contract.ts";
import type { CuelightCatalog, CuelightClient, CuelightMedia } from "./cuelight.ts";
import { ConflictError, NotFoundError, parseDeploymentInput, ValidationError, type AudioBed, type BlockInput, type BumperPool, type Deployment } from "./domain.ts";
import { compileListings, playableMedia } from "./presentation.ts";
import { effectiveBlocks } from "./rotation.ts";
import type { ScreenOverrides, SkinOption } from "./shared/manifest.ts";
import type { ScreenSettings, Store } from "./store.ts";

export interface Context {
  store: Store;
  catalog: CuelightCatalog;
  cuelight: CuelightClient;
  importMedia?: Access["importMedia"];
  extender?: Access["extender"];
  scheduler?: Access["scheduler"];
  controlScreen?: Access["controlScreen"];
  signal: AbortSignal;
  withGuide(deployment: Deployment): Deployment & { guideUrl: string };
  skins(): Promise<SkinOption[]>;
  validateSkin(id?: string): Promise<void>;
  validateBed(bed?: AudioBed | null): Promise<void>;
  validateBlock(input: BlockInput): Promise<void>;
  validatePools(pools?: BumperPool[]): Promise<void>;
  setScreen(deployment: string, nodeId: string, settings: ScreenOverrides, version: number): ScreenSettings;
}
export type Call = { [K in Operation]: { op: K; input: Args<K> } }[Operation];
export type ChannelCall = Extract<Call, { op: `channel_${string}` | `lineup_${string}` | "channels" | "prepare_editor_playlist" }>;

type RecordVersion = { id: string; version: number };
interface Change {
  before?: RecordVersion;
  after?: RecordVersion;
  parent?: string;
  attempted?: Record<string, unknown>;
  nodeId?: string;
  conversionId?: string;
  playlistId?: string;
}
export function audit(store: Store, actor: Actor | undefined, deployment: string, operation: string,
  outcome: "ok" | "failed" | "denied", { before, after, parent, attempted, nodeId, conversionId, playlistId }: Change) {
  const resource = attempted && z.uuid().safeParse(attempted.blockId ?? attempted.programId ?? attempted.nodeId ?? attempted.channelId ?? attempted.deploymentId).data;
  const version = attempted && z.int().min(operation === "screen_update" ? 0 : 1).safeParse(attempted.version).data;
  store.db.prepare(`INSERT INTO cable_audit(at,actor,origin,operation,deployment,resource,previous_version,version,outcome,correlation,attempted_version,parent,conversion_id,playlist_id)
    VALUES (unixepoch(),?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(actor?.id ?? null, actor?.via ?? "unverified", operation, deployment,
    after?.id ?? before?.id ?? nodeId ?? resource ?? null, before?.version ?? null, after?.version ?? null,
    outcome, actor?.correlation ?? randomUUID(), version ?? null, parent ?? null, conversionId ?? null, playlistId ?? null);
}

export function destructive(store: Store, actor: Actor, owner: unknown) {
  if (actor.organizer) return;
  if (owner !== actor.id || store.db.prepare(`SELECT 1 FROM cable_audit WHERE actor = ? AND at > unixepoch()-60
      AND operation IN ('channel_delete','channel_retire','channel_standby','lineup_remove','block_delete','program_delete')
      AND outcome = 'ok' LIMIT 1 OFFSET 4`).get(actor.id)) throw new Denied();
}

export function scopedChannel(store: Store, deployment: string, channelId: string) {
  const channel = store.channel(channelId);
  if (channel.deploymentId !== deployment) throw new NotFoundError("channel");
  return channel;
}

export async function playable(catalog: CuelightCatalog, id: string) {
  const media = await catalog.media(z.uuid().parse(id));
  if (!media || !playableMedia(media) || media.appAccess) throw new ValidationError("mediaId", "choose a playable file or ordinary web page");
  if (media.kind === "web") {
    const url = new URL(media.url!);
    if (url.protocol !== "https:" || url.username || url.password || url.port || !url.hostname.includes(".")) throw new Denied();
    const addresses = await lookup(url.hostname, { all: true });
    if (!addresses.length || addresses.some(({ address }) => ipaddr.process(address).range() !== "unicast")) throw new Denied();
  }
  return media;
}

function picker({ id, kind, title, version, durationSeconds, artifact, appAccess }: CuelightMedia) {
  return { id, kind, title, version, durationSeconds, mediaType: artifact?.mediaType, appAccess };
}
export function page<T>(items: T[], { offset = 0, limit = 50 }: { offset?: number; limit?: number }) {
  const end = offset + limit;
  return { items: items.slice(offset, end), nextOffset: end < items.length ? end : null };
}

async function validateBooking(ctx: Context, block: BlockInput) {
  if ("segments" in block) {
    const ids = new Set<string>();
    for (const segment of block.segments) {
      if (segment.playlistId) {
        const list = await ctx.catalog.playlist(z.uuid().parse(segment.playlistId));
        if (!list?.items.length) throw new ValidationError("playlistId", "choose a nonempty playlist");
        for (const item of list.items) {
          if (!item.mediaId) throw new ValidationError("playlistId", "choose a playlist of playable media");
          ids.add(item.mediaId);
        }
      } else if (segment.mediaId) ids.add(segment.mediaId);
    }
    for (const id of ids) await playable(ctx.catalog, id);
  }
  await ctx.validateBlock(block);
}

export async function executeAction(ctx: Context, deployment: string, actor: Actor, call: Exclude<Call, ChannelCall>) {
  const { store, cuelight, catalog, withGuide } = ctx;
  const { op, input } = call;
  const { db } = store;
  const current = store.deployment(deployment);
  function record(kind: "deployment" | "screen" | "block" | "program", before?: RecordVersion, after?: RecordVersion, parent?: string) {
    if (before && before.version !== after?.version) db.prepare("INSERT INTO cable_revisions VALUES (?, ?, ?, ?, ?)")
      .run(deployment, kind, before.id, before.version, JSON.stringify(before));
    if (operations[op].effect === "create" && after) db.prepare("INSERT INTO cable_creators VALUES (?, ?, ?, ?)")
      .run(after.id, actor.id, actor.name, actor.via);
    audit(store, actor, deployment, op, "ok", { before, after, parent });
  }
  switch (op) {
    case "now_playing":
    case "tune": {
      const mediaId = current.cuelightMediaId;
      if (!ctx.controlScreen || !mediaId) throw new ValidationError("node", "Remote tuning is not configured for this guide.");
      let key: string | undefined, channelId: string | undefined;
      if (op === "tune") {
        if (input.direction) {
          key = { up: "ChannelUp", down: "ChannelDown", guide: "Guide" }[input.direction];
        } else {
          const normalize = (s: string) => s.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
          const query = normalize(String(input.channel));
          const matches = store.listChannels(deployment).filter(c => c.enabled &&
            (/^\d+$/.test(query) ? c.number === Number(query) : normalize(c.name) === query));
          if (matches.length !== 1) throw new ValidationError("channel", matches.length ? "Use the channel number." : "No active channel matches.");
          const channel = matches[0]!;
          key = `ChannelNumber:${channel.number}`;
          channelId = channel.id;
        }
      }
      const result = await ctx.controlScreen(actor, { node: input.node, mediaId, key, channelId }, ctx.signal);
      audit(store, actor, deployment, op, "ok", { nodeId: result.nodeId, parent: channelId ?? result.channel?.id ?? key });
      if (result.state === "unsupported") result.message = "This screen’s Cable guide is too old for remote tuning. Reload the guide.";
      if (result.state === "pending") result.message = "Waiting for the screen. Check now_playing before trying again.";
      if (result.state === "unknown") result.message = "No recent report from this screen.";
      if (result.state === "error") result.message = "The screen could not play this channel.";
      return result;
    }
    case "skins": return { items: await ctx.skins() };
    case "deployments": return { items: [withGuide(current)] };
    case "deployment_get": return withGuide(current);
    case "deployment_create": {
      const body = parseDeploymentInput(input);
      await ctx.validateSkin(body.skin);
      await ctx.validatePools(body.bumperPools);
      return store.transaction(() => {
        const created = store.createDeployment(body);
        record("deployment", undefined, created);
        return withGuide(created);
      });
    }
    case "deployment_update": {
      const { version, ...changes } = input;
      if (version !== current.version) throw new ConflictError();
      if (!Object.keys(changes).length) throw new ValidationError("deployment", "provide a change");
      if (!actor.organizer && (changes.bumperPools !== undefined || changes.placardDefaults !== undefined || changes.fallbackMetadata !== undefined)) throw new Denied();
      const body = parseDeploymentInput({ ...current, ...changes });
      await ctx.validateSkin(body.skin);
      if (changes.bumperPools !== undefined) await ctx.validatePools(body.bumperPools);
      return store.transaction(() => {
        const after = store.updateDeployment(deployment, version, body);
        record("deployment", current, after);
        return withGuide(after);
      });
    }
    case "deployment_delete": return store.transaction(() => {
      if (input.deploymentId !== deployment) throw new Denied();
      if (current.cuelightMediaId || store.listChannels(deployment).length || db.prepare("SELECT 1 FROM screen_overrides WHERE deployment_id=? AND settings!='{}'").get(deployment)) {
        throw new ConflictError("Only an empty, unpublished deployment can be deleted");
      }
      store.deleteDeployment(deployment, input.version);
      record("deployment", current);
      return { deleted: deployment };
    });
    case "screen_get": return store.screen(deployment, input.nodeId);
    case "screen_update": {
      await ctx.validateSkin(input.settings.skin);
      return store.transaction(() => {
        const before = store.screen(deployment, input.nodeId);
        const after = ctx.setScreen(deployment, input.nodeId, input.settings, input.version);
        record("screen", { id: input.nodeId, ...before }, { id: input.nodeId, ...after });
        return after;
      });
    }
    case "guide_publish": {
      const { guideUrl } = withGuide(current);
      const media = await cuelight.ensureAppWebMedia(guideUrl, `Cable · ${current.name}`);
      return store.transaction(() => {
        const before = store.deployment(deployment);
        const after = store.setDeploymentCuelightMedia(deployment, media.id);
        record("deployment", before, after);
        return { media: picker(media), deployment: withGuide(after) };
      });
    }
    case "media": {
      const result = await cuelight.listMedia(input);
      return { items: result.items.map(picker), page: result.page };
    }
    case "media_get": {
      const media = await catalog.media(input.mediaId);
      if (!media) throw new NotFoundError("media");
      return picker(media);
    }
    case "playlists": {
      const result = await cuelight.listPlaylists({ ...input, limit: 50 });
      return { items: result.items.map(({ id, name, version, items }) => ({ id, name, version, count: items.length })), page: result.page };
    }
    case "playlist_get": {
      const playlist = await catalog.playlist(input.playlistId);
      if (!playlist) throw new NotFoundError("playlist");
      const { id, name, version, items } = playlist;
      return { id, name, version, ...page(items, input) };
    }
    case "thumbnail": {
      // Web thumbnails may be adopted node screenshots. Pin the bytes to
      // an uncached file poster, not a client-controlled cache key.
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)]);
      const media = await cuelight.media(input.mediaId, signal);
      const poster = media?.thumbnail;
      if (media?.kind !== "file" || !poster || poster.source || poster.mediaType !== "image/jpeg") throw new NotFoundError("file poster");
      const response = await cuelight.thumbnail(input.mediaId, poster.digest, signal);
      if (response.status !== 200 || response.headers.get("Content-Type") !== poster.mediaType || !response.body) {
        await response.body?.cancel();
        throw new NotFoundError("file poster");
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > 256 * 1024) throw new ValidationError("thumbnail", "larger than 256 KiB");
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks, size);
      if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff || createHash("sha256").update(bytes).digest("hex") !== poster.digest) {
        throw new ConflictError("File poster changed");
      }
      return { contentType: poster.mediaType, base64: bytes.toString("base64") };
    }
    case "presentation": {
      const channel = scopedChannel(store, deployment, input.channelId);
      const at = input.from ? Date.parse(input.from) : Date.now();
      const limit = input.limit ?? 25;
      const { channels, occurrences } = await compileListings(store, catalog, current, [channel], at, at + current.guideHorizonSeconds * 1000, limit + 1);
      const nextFrom = occurrences.length > limit ? occurrences.pop()!.startsAt : null;
      return { channels, nextFrom, occurrences: occurrences.map(({ id, blockId, kind, title, startsAt, endsAt, media, seekPolicy }) =>
        ({ id, blockId, kind, title, startsAt, endsAt, seekPolicy, media: { kind: media.kind, mediaId: "mediaId" in media ? media.mediaId : undefined } })) };
    }
    case "blocks": {
      const channel = scopedChannel(store, deployment, input.channelId);
      const at = Date.now();
      return page(input.authored === "1" ? store.listBlocks(channel.id) : effectiveBlocks(store, channel, at, at + current.guideHorizonSeconds * 1000), input);
    }
    case "programs": return page(store.listPrograms(scopedChannel(store, deployment, input.channelId).id), input);
    case "block_get": case "program_get": {
      const row = op === "block_get" ? store.block(input.blockId) : store.program(input.programId);
      scopedChannel(store, deployment, row.channelId);
      return row;
    }
    case "block_create": case "program_create": {
      scopedChannel(store, deployment, input.channelId);
      if (op === "block_create") await validateBooking(ctx, input.block);
      else await playable(catalog, input.program.mediaId);
      return store.transaction(() => {
        scopedChannel(store, deployment, input.channelId);
        const row = op === "block_create" ? store.createBlock(input.channelId, input.block) : store.createProgram(input.channelId, input.program);
        record(op === "block_create" ? "block" : "program", undefined, row, input.channelId);
        return row;
      });
    }
    case "block_update": case "program_update": case "block_delete": case "program_delete": {
      const load = () => {
        const row = "blockId" in input ? store.block(input.blockId) : store.program(input.programId);
        scopedChannel(store, deployment, row.channelId);
        if (row.version !== input.version) throw new ConflictError();
        return row;
      };
      load();
      if (op === "block_update") await validateBooking(ctx, input.block);
      if (op === "program_update") await playable(catalog, input.program.mediaId);
      return store.transaction(() => {
        const before = load();
        if (op === "block_delete" || op === "program_delete") {
          destructive(store, actor, db.prepare("SELECT actor FROM cable_creators WHERE resource = ?").get(before.id)?.actor);
          if (op === "block_delete") store.deleteBlock(before.id, input.version);
          else store.deleteProgram(before.id, input.version);
          record(op === "block_delete" ? "block" : "program", before, undefined, before.channelId);
          return { deleted: before.id };
        }
        const after = op === "block_update" ? store.updateBlock(before.id, input.version, input.block) : store.updateProgram(before.id, input.version, input.program);
        record(op === "block_update" ? "block" : "program", before, after, before.channelId);
        return after;
      });
    }
    default: throw new Error(`No handler for ${op satisfies never}`);
  }
}
