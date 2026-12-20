import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Actor } from "./access.ts";
import type { CuelightClient, CuelightMedia, CuelightPlaylist, PlaylistInput } from "./cuelight.ts";
import { ConflictError, NotFoundError, ValidationError, type Block, type BlockSegment, type Channel, type PlaylistSlot } from "./domain.ts";
import { audit, scopedChannel } from "./mcp-actions.ts";
import { playableMedia } from "./presentation.ts";
import { cyclePeriod, cycleStart, halfHour, rotationFor, type Rotation } from "./rotation.ts";
import { blockBody } from "./schemas.ts";
import type { Store } from "./store.ts";

export interface ExtenderFiles { plan: string; owned: string }
type Booking = Pick<Block, "title" | "segments" | "padding" | "audioBed" | "seekPolicy">;
interface Template { anchor: string; minutes: number; block: Booking }
interface Snapshot {
  channel: Channel;
  blocks: Block[];
  rotation?: Rotation;
  template?: Template;
  overlay?: Template;
  owned: string[];
  rollers: string[];
}
interface Plan {
  input: PlaylistInput;
  rotation: PlaylistSlot[];
  blocks: Record<string, PlaylistSlot[]>;
  template?: PlaylistSlot[];
}
const op = "prepare_editor_playlist";
const changed = () => new ConflictError("Channel or schedule changed. Request the playlist again.");
const invalid = (message: string) => new ValidationError("channelId", message);
const templateSchema = z.strictObject({ anchor: z.iso.datetime({ offset: true }), minutes: z.int().min(30), block: z.record(z.string(), z.unknown()) });

function readTemplate(files: ExtenderFiles, channel: Channel): Template | undefined {
  const plan = z.object({ deploymentId: z.literal(channel.deploymentId), channels: z.record(z.string(), z.unknown()) })
    .parse(JSON.parse(readFileSync(files.plan, "utf8")));
  const entry = plan.channels[channel.id];
  if (entry === undefined) return;
  const { anchor, minutes, block } = templateSchema.parse(entry);
  const input = blockBody.parse({ ...block, startsAt: anchor, endsAt: new Date(Date.parse(anchor) + minutes * 60_000).toISOString() });
  if (!("segments" in input)) throw invalid("Invalid extender template");
  const { startsAt, endsAt, ...booking } = input;
  return { anchor, minutes, block: booking };
}

// The converted template is durable even while a lineup suspends rolling.
// It owns the fallback independently of any later rotation conversion.
function extenderOverlay(store: Store, channelId: string): Template | undefined {
  const row = store.db.prepare(`SELECT template FROM editor_conversions
    WHERE channel_id=? AND state='applied' AND template IS NOT NULL`).get(channelId);
  return row && JSON.parse(String(row.template));
}

function snapshot(store: Store, deployment: string, id: string, files?: ExtenderFiles): Snapshot {
  const channel = scopedChannel(store, deployment, id);
  const blocks = store.listBlocks(id);
  const rotation = rotationFor(store, channel);
  const template = files && readTemplate(files, channel);
  const owned = files ? new Set(z.array(z.string()).parse(JSON.parse(readFileSync(files.owned, "utf8")))) : undefined;
  const rollers = store.db.prepare(`SELECT id FROM blocks WHERE channel_id=? AND scheduled_by='roller' AND version=roller_version ORDER BY id`)
    .all(id).map(row => String(row.id));
  return { channel, blocks, rotation, template, overlay: extenderOverlay(store, id),
    owned: blocks.filter(b => owned?.has(b.id)).map(b => b.id), rollers };
}

// The scheduler reads this overlay, not a second writable copy of the roster.
// Swapping it together with the channel version fences every in-flight roll.
export function extenderSource(store: Store, id: string) {
  return store.transaction(() => {
    const channel = store.channel(id);
    const owned = store.db.prepare(`SELECT id,version FROM blocks WHERE channel_id=? AND scheduled_by='roller'
      AND version=roller_version AND version>1`).all(id);
    return { version: channel.version, recurring: !!channel.recurring,
      template: channel.recurring ? undefined : extenderOverlay(store, id),
      ownedVersions: Object.fromEntries(owned.map(b => [b.id, b.version])) };
  });
}

export function checkRoll(store: Store, block: Block) {
  const template = extenderOverlay(store, block.channelId);
  if (template) {
    if (!matches(block, template)) throw changed();
    return;
  }
  // After removing a lineup, a converted one-off booking can still be
  // active. Resume only the roster that existed when it was converted.
  const row = store.db.prepare(`SELECT json_extract(snapshot,'$.template') AS roster
    FROM editor_conversions WHERE channel_id=? AND state='applied'`).get(block.channelId);
  if (row && (!row.roster || !matches(block, JSON.parse(String(row.roster))))) throw changed();
}

function matches(block: Block, template: Template) {
  const { segments, title, seekPolicy, padding, audioBed } = block;
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const source = template.block;
  return Date.parse(block.endsAt) - Date.parse(block.startsAt) === template.minutes * 60_000 && title === source.title &&
    seekPolicy === source.seekPolicy && same(segments, source.segments) && same(padding, source.padding) && same(audioBed, source.audioBed);
}

// Rank by first effective airing, not by storage kind. A booking suppresses
// the whole overlapping slot; jump straight past long bookings rather than
// expanding every half-hour up to the end of the schedule.
function playlists({ blocks, rotation, template, overlay = template }: Snapshot, now: number) {
  const first = new Map<string, number>();
  function add(id: string | undefined, at: number) {
    if (!id) return;
    const previous = first.get(id);
    if (previous === undefined || previous > at) first.set(id, at);
  }
  for (const block of blocks) {
    const at = Date.parse(block.endsAt) <= now ? Number.MAX_SAFE_INTEGER : Date.parse(block.startsAt);
    for (const segment of block.segments) add(segment.playlistId, at);
  }
  if (rotation) {
    const period = cyclePeriod(rotation);
    let start = cycleStart(rotation, now, period);
    for (const item of rotation.items) {
      const duration = item.slots * halfHour;
      if (item.playlistId) {
        let at = start + (start + duration <= now ? period : 0);
        for (const block of blocks) {
          if (Date.parse(block.startsAt) >= at + duration) break;
          const end = Date.parse(block.endsAt);
          if (end > at) at += Math.ceil((end - at) / period) * period;
        }
        add(item.playlistId, at);
      }
      start += duration;
    }
  } else if (overlay) {
    const next = Math.max(now, Date.parse(overlay.anchor), blocks.length ? Date.parse(blocks.at(-1)!.endsAt) : 0);
    for (const segment of overlay.block.segments) add(segment.playlistId, next);
  }
  // Keep historical-only references in booking order, behind live programming.
  return [...first.keys()].sort((a, b) => first.get(a)! - first.get(b)!);
}

async function planConversion(source: Snapshot, client: CuelightClient, signal: AbortSignal, id: string) {
  const { channel, blocks, rotation, owned, rollers } = source;
  // Do not claim a converted extender's roster again for a new lineup.
  const template = source.overlay ? undefined : source.template;
  if (!channel.enabled || (!rotation && !blocks.length && !template)) throw invalid("Choose a channel with scheduled media");
  const plan: Plan = { input: { name: `${channel.number} · ${channel.name} · ${id.slice(0, 8)}`, items: [] }, rotation: [], blocks: {} };
  const media = new Map<string, CuelightMedia | undefined>();
  const slots: PlaylistSlot[] = [];
  async function append(booking: Pick<Booking, "title" | "segments">, seconds: number, cycle?: PlaylistSlot["cycle"]) {
    const result: PlaylistSlot[] = [];
    for (const segment of booking.segments) {
      const mediaId = z.uuid().parse(segment.mediaId);
      if (!media.has(mediaId)) media.set(mediaId, await client.media(mediaId, signal));
      const item = media.get(mediaId);
      if (!item || item.appAccess || !playableMedia(item)) throw invalid("A scheduled item is unavailable or protected");
      const duration = segment.durationSeconds ?? item.durationSeconds;
      const single = booking.segments.length === 1;
      if (duration == null && !single) throw invalid("A segment is missing its duration");
      const durationSeconds = duration ?? seconds;
      if (!Number.isSafeInteger(durationSeconds) || durationSeconds <= 0 || durationSeconds > 2147483647) {
        throw invalid("Playlist durations must be positive whole seconds");
      }
      const slot = { index: slots.length, count: 0, ...(duration == null && { hold: true }), cycle };
      slots.push(slot);
      result.push(slot);
      plan.input.items.push({ mediaId, position: slots.length, durationSeconds, title: single ? booking.title : "" });
    }
    return result;
  }
  if (rotation) {
    for (const item of rotation.items) {
      const [slot] = await append({ title: item.title, segments: [item] }, item.slots * halfHour / 1000);
      plan.rotation.push(slot!);
    }
  }
  const scheduled = new Set([...owned, ...rollers]);
  const cadence = template && { anchor: Date.parse(template.anchor), period: template.minutes * 60_000, stride: template.block.segments.length };
  for (const block of blocks) {
    // Only copies of a known extender cycle share offsets. Equal authored
    // items (including adjacent duplicates) are independent playlist entries.
    if (template && scheduled.has(block.id) && matches(block, template)) {
      plan.blocks[block.id] = plan.template ??= await append(template.block, template.minutes * 60, cadence);
    } else {
      plan.blocks[block.id] = await append(block, (Date.parse(block.endsAt) - Date.parse(block.startsAt)) / 1000);
    }
  }
  if (template && !rotation) plan.template ??= await append(template.block, template.minutes * 60, cadence);
  if (!slots.length) throw invalid("No media to convert");
  for (const slot of slots) slot.count = slots.length;
  return plan;
}

function checkPlaylist(actual: CuelightPlaylist | undefined, input: PlaylistInput) {
  if (!actual || actual.version !== 1 || actual.name !== input.name || actual.items.length !== input.items.length ||
    actual.items.some((item, i) => {
      const expected = input.items[i]!;
      return item.mediaId !== expected.mediaId || item.position !== expected.position || item.durationSeconds !== expected.durationSeconds ||
        item.title !== expected.title || item.subtitle;
    })) throw new ConflictError("The created playlist no longer matches the channel");
}

function repoint(booking: Booking, slots: PlaylistSlot[], playlistId: string) {
  return booking.segments.map(({ repeat }, i) => ({ playlistId, slot: slots[i]!, repeat }));
}

function changeChannel(store: Store, channel: Channel, rotation?: Rotation) {
  if (rotation) store.db.prepare("UPDATE channels SET rotation=? WHERE id=?").run(JSON.stringify(rotation), channel.id);
  return store.updateChannel(channel.id, channel.version, channel);
}

export async function prepareEditorPlaylist(store: Store, client: CuelightClient, deployment: string, channelId: string,
  actor: Actor, signal: AbortSignal, files?: ExtenderFiles) {
  const { db } = store;
  const read = () => snapshot(store, deployment, channelId, files);
  const pending = db.prepare("SELECT id,snapshot,request FROM editor_conversions WHERE channel_id=? AND state='pending'");
  const initial = store.transaction(() => {
    const source = read();
    // Also reconcile records left by earlier writers that removed the last
    // playlist reference without retiring the associated conversion.
    store.reconcileConversion(channelId);
    const row = pending.get(channelId);
    const ids = playlists(source, Date.now());
    if (row && row.snapshot !== JSON.stringify(source)) {
      db.prepare("UPDATE editor_conversions SET state='stale' WHERE id=?").run(row.id!);
      if (!ids.length) return { stale: true };
    }
    if (ids.length) {
      const owner = db.prepare("SELECT id FROM editor_conversions WHERE channel_id=? AND playlist_id=? AND state='applied'").get(channelId, ids[0]!);
      audit(store, actor, deployment, op, "ok", { after: source.channel, playlistId: ids[0], conversionId: owner && String(owner.id) });
      return { ids };
    }
    return { source, row };
  });
  if (initial.ids) return { playlistIds: initial.ids };
  if (!initial.source) throw changed();
  const { source, row } = initial;
  let id = row ? String(row.id) : randomUUID();
  let plan: Plan = row ? JSON.parse(String(row.request)) : await planConversion(source, client, signal, id);
  const saved = JSON.stringify(source);
  if (!row) {
    // Commit the complete recovery record BEFORE the first remote write. No
    // async work inside SQLite transactions; check the entire membership as
    // well as versions, since creating a block does not bump its channel.
    store.transaction(() => {
      const concurrent = pending.get(channelId);
      if (concurrent?.snapshot === saved) {
        id = String(concurrent.id);
        plan = JSON.parse(String(concurrent.request));
        return;
      }
      if (concurrent || JSON.stringify(read()) !== saved) throw changed();
      db.prepare(`INSERT INTO editor_conversions(id,channel_id,actor,created_at,snapshot,request,state)
        VALUES(?,?,?,unixepoch(),?,?,'pending')`).run(id, channelId, actor.id, saved, JSON.stringify(plan));
      audit(store, actor, deployment, "editor_snapshot", "ok", { before: source.channel, conversionId: id });
    });
  }
  signal.throwIfAborted();
  const created = await client.createPlaylist(plan.input, id, signal);
  const playlistId = z.uuid().parse(created.id);
  db.prepare("UPDATE editor_conversions SET playlist_id=? WHERE id=? AND state='pending'").run(playlistId, id);
  // A replay returns the original POST response. Do not wire an intervening
  // edit into the schedule if the previous process died after the POST.
  const live = await client.playlist(playlistId);
  try {
    checkPlaylist(live, plan.input);
  } catch (error) {
    if (error instanceof ConflictError) store.transaction(() => {
      const result = db.prepare("UPDATE editor_conversions SET state='stale' WHERE id=? AND state='pending'").run(id);
      if (result.changes) audit(store, actor, deployment, "editor_conflict", "failed", { before: source.channel, conversionId: id, playlistId });
    });
    throw error;
  }
  signal.throwIfAborted();
  const applied = store.transaction(() => {
    const active = db.prepare("SELECT state,playlist_id FROM editor_conversions WHERE id=? AND state IN ('pending','applied')").get(id);
    if (active?.playlist_id !== playlistId) throw changed();
    if (active.state === "applied") return true;
    if (JSON.stringify(read()) !== saved) {
      db.prepare("UPDATE editor_conversions SET state='stale' WHERE id=?").run(id);
      audit(store, actor, deployment, "editor_conflict", "failed", { before: source.channel, conversionId: id, playlistId });
      return false;
    }
    for (const block of source.blocks) store.repointBlock(block, repoint(block, plan.blocks[block.id]!, playlistId));
    const rotation = source.rotation && { anchor: source.rotation.anchor,
      items: source.rotation.items.map(({ id, title, author, slots }, i) => ({ id, title, author, slots, playlistId, slot: plan.rotation[i]! })) };
    const template = source.template && plan.template && { ...source.template,
      block: { ...source.template.block, segments: repoint(source.template.block, plan.template, playlistId) } };
    const after = changeChannel(store, source.channel, rotation);
    db.prepare("UPDATE editor_conversions SET state='applied',template=? WHERE id=?").run(template ? JSON.stringify(template) : null, id);
    audit(store, actor, deployment, op, "ok", { before: source.channel, after, conversionId: id, playlistId });
    return true;
  });
  if (!applied) throw changed();
  return { playlistIds: [playlistId] };
}

export function restoreEditorPlaylist(store: Store, id: string, files?: ExtenderFiles) {
  return store.transaction(() => {
    const { db } = store;
    const row = db.prepare("SELECT * FROM editor_conversions WHERE id=?").get(id);
    if (!row) throw new NotFoundError("conversion");
    if (row.state === "restored") return;
    if (row.state !== "applied") throw new ConflictError("Conversion is not applied");
    const source: Snapshot = JSON.parse(String(row.snapshot));
    const channel = store.channel(source.channel.id);
    if (channel.version !== source.channel.version + 1 || JSON.stringify(files && readTemplate(files, channel)) !== JSON.stringify(source.template)) throw changed();
    const remaining = new Map(source.blocks.map(b => [b.id, b]));
    const overlay: Template | undefined = row.template ? JSON.parse(String(row.template)) : undefined;
    const roller = db.prepare("SELECT 1 FROM blocks WHERE id=? AND scheduled_by='roller' AND version=roller_version");
    for (const block of store.listBlocks(channel.id)) {
      const original = remaining.get(block.id);
      if (original) {
        if (block.version !== original.version + 1) throw changed();
        store.repointBlock(block, original.segments);
        remaining.delete(block.id);
      } else {
        // Include subsequent rolls, but never overwrite an editor's addition.
        if (!overlay || !source.template || !roller.get(block.id) || !matches(block, overlay)) throw changed();
        store.repointBlock(block, source.template.block.segments);
      }
    }
    const pruned = db.prepare("SELECT 1 FROM editor_pruned WHERE conversion_id=? AND block_id=?");
    for (const block of remaining.values()) if (!pruned.get(id, block.id)) throw changed();
    const after = changeChannel(store, channel, source.rotation);
    db.prepare("UPDATE editor_conversions SET state='restored' WHERE id=?").run(id);
    const actor = { id: JSON.stringify(["local", "operator"]), name: "Operator", via: "cli", organizer: true, correlation: randomUUID() };
    audit(store, actor, channel.deploymentId, "editor_restore", "ok", { before: channel, after, conversionId: id, playlistId: String(row.playlist_id) });
  });
}
