import { randomUUID } from "node:crypto";
import { defaultScroll, scrollSchema, type ScrollSettings } from "./shared/scroll.ts";
import { defaultBanner, type BannerSettings } from "./shared/banner.ts";
import { defaultFit, type Fit } from "./shared/fit.ts";
import type { ScreenOverrides } from "./shared/manifest.ts";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  ConflictError,
  NotFoundError,
  OverlapError,
  ValidationError,
  type AudioBed,
  type Block,
  type BlockInput,
  type BlockSegment,
  type BumperPool,
  type Padding,
  type SeekPolicy,
  type UiScale,
  type Channel,
  type ChannelInput,
  type Deployment,
  type DeploymentInput,
  type GuideDensity,
  type ProgramEntry,
  type ProgramInput,
  type Theme,
  type AvailabilityPolicy,
  type PlacardPolicy,
} from "./domain.ts";

// Ported from the control plane's cable migrations (0003 deployments/channels/
// program entries, 0004 blocks, 0005 media blocks + no-overlap rule). Shell
// builds, revisions, profiles and guide tokens are gone: the guide is served
// live and authenticates against Cuelight with an app token. Overlap is
// enforced in the store because SQLite has no exclusion constraints.
const migrations = [
  `CREATE TABLE deployments (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    timezone TEXT NOT NULL,
    theme TEXT NOT NULL CHECK (theme IN ('nebula','gallery','noir')),
    guide_horizon_seconds INTEGER NOT NULL DEFAULT 86400 CHECK (guide_horizon_seconds > 0),
    guide_density TEXT NOT NULL DEFAULT 'half-hour',
    placard_defaults TEXT NOT NULL DEFAULT '{}',
    fallback_metadata TEXT NOT NULL DEFAULT '{}',
    cuelight_media_id TEXT,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE channels (
    id TEXT PRIMARY KEY,
    deployment_id TEXT NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
    number INTEGER NOT NULL CHECK (number > 0),
    name TEXT NOT NULL,
    callsign TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    accent TEXT NOT NULL DEFAULT '',
    artwork_media_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    standby INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (deployment_id, number)
  );
  CREATE TABLE blocks (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    playlist_id TEXT,
    media_id TEXT,
    title TEXT NOT NULL DEFAULT '',
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK ((playlist_id IS NULL) <> (media_id IS NULL)),
    CHECK (ends_at > starts_at)
  );
  CREATE INDEX blocks_channel_time_idx ON blocks (channel_id, starts_at, id);
  CREATE TABLE program_entries (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    media_id TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    subtitle TEXT NOT NULL DEFAULT '',
    tag TEXT NOT NULL DEFAULT '',
    artist TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    artwork_media_id TEXT,
    fit TEXT NOT NULL DEFAULT '',
    loop INTEGER NOT NULL DEFAULT 0,
    mute INTEGER NOT NULL DEFAULT 0,
    volume REAL NOT NULL DEFAULT 1 CHECK (volume >= 0 AND volume <= 1),
    placard_policy TEXT NOT NULL DEFAULT 'default',
    availability_policy TEXT NOT NULL DEFAULT 'fail',
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (ends_at > starts_at)
  );
  CREATE INDEX program_entries_channel_time_idx ON program_entries (channel_id, starts_at, id);`,
  `ALTER TABLE deployments ADD COLUMN skin TEXT NOT NULL DEFAULT 'classic';
  ALTER TABLE deployments ADD COLUMN ui_scale TEXT NOT NULL DEFAULT 'auto';
  ALTER TABLE deployments ADD COLUMN seek_policy TEXT NOT NULL DEFAULT 'restart';
  ALTER TABLE deployments ADD COLUMN gallery INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE deployments ADD COLUMN bumper_pools TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE channels ADD COLUMN audio_bed TEXT;

  ALTER TABLE blocks RENAME TO legacy_blocks;
  CREATE TABLE blocks (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT '',
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    padding TEXT,
    seek_policy TEXT,
    audio_bed TEXT,
    CHECK (ends_at > starts_at)
  );
  CREATE TABLE block_segments (
    block_id TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position >= 0),
    playlist_id TEXT,
    media_id TEXT,
    duration_seconds REAL,
    repeat_count INTEGER CHECK (repeat_count > 0),
    PRIMARY KEY (block_id, position),
    CHECK ((playlist_id IS NULL) <> (media_id IS NULL))
  );
  INSERT INTO blocks (id, channel_id, title, starts_at, ends_at, version, created_at, updated_at)
    SELECT id, channel_id, title, starts_at, ends_at, version, created_at, updated_at FROM legacy_blocks;
  INSERT INTO block_segments (block_id, position, playlist_id, media_id, repeat_count)
    SELECT id, 0, playlist_id, media_id, 1 FROM legacy_blocks;
  DROP TABLE legacy_blocks;
  CREATE INDEX blocks_channel_time_idx ON blocks (channel_id, starts_at, id);`,
  `ALTER TABLE deployments ADD COLUMN scroll TEXT NOT NULL DEFAULT '${JSON.stringify(defaultScroll)}';
  CREATE TABLE screen_overrides (
    deployment_id TEXT NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
    node_id TEXT NOT NULL,
    settings TEXT NOT NULL,
    PRIMARY KEY (deployment_id, node_id)
  );`,
  `ALTER TABLE deployments ADD COLUMN banner TEXT NOT NULL DEFAULT 'on-tune' CHECK (banner IN ('on-tune','on-every-item','off'));
   ALTER TABLE deployments ADD COLUMN banner_seconds REAL NOT NULL DEFAULT 4 CHECK (banner_seconds BETWEEN 1 AND 30);`,
  `ALTER TABLE deployments ADD COLUMN fit TEXT NOT NULL DEFAULT 'blur-fill' CHECK (fit IN ('blur-fill','black'));
   ALTER TABLE channels ADD COLUMN fit TEXT CHECK (fit IN ('blur-fill','black'));`,
  `ALTER TABLE channels ADD COLUMN created_by TEXT;
   ALTER TABLE channels ADD COLUMN created_via TEXT NOT NULL DEFAULT 'manual';
   ALTER TABLE channels ADD COLUMN rotation TEXT;
   ALTER TABLE blocks ADD COLUMN scheduled_by TEXT;
   CREATE TABLE mcp_nonces (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
   CREATE INDEX mcp_nonce_expiry ON mcp_nonces(expires);
   CREATE TABLE cable_audit (
     id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT, origin TEXT NOT NULL,
     operation TEXT NOT NULL, deployment TEXT NOT NULL, resource TEXT, previous_version INTEGER,
     version INTEGER, outcome TEXT NOT NULL, correlation TEXT NOT NULL, attempted_version INTEGER
   );
   CREATE INDEX cable_audit_actor_time ON cable_audit(actor, at);
   CREATE TABLE channel_revisions (
     resource TEXT NOT NULL, version INTEGER NOT NULL, snapshot TEXT NOT NULL,
     PRIMARY KEY(resource, version)
   );`,
  `ALTER TABLE screen_overrides ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE cable_audit ADD COLUMN parent TEXT;
   CREATE TABLE cable_creators (
     resource TEXT PRIMARY KEY, actor TEXT NOT NULL, name TEXT NOT NULL, origin TEXT NOT NULL
   );
   CREATE TABLE cable_revisions (
     deployment TEXT NOT NULL, kind TEXT NOT NULL, resource TEXT NOT NULL, version INTEGER NOT NULL,
     snapshot TEXT NOT NULL, PRIMARY KEY(deployment, kind, resource, version)
   );`,
  `ALTER TABLE block_segments ADD COLUMN playlist_slot TEXT;
   ALTER TABLE blocks ADD COLUMN roller_version INTEGER;
   UPDATE blocks SET roller_version=1 WHERE scheduled_by='roller';
   ALTER TABLE cable_audit ADD COLUMN conversion_id TEXT;
   ALTER TABLE cable_audit ADD COLUMN playlist_id TEXT;
   CREATE TABLE editor_conversions (
     id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, actor TEXT NOT NULL, created_at INTEGER NOT NULL,
     snapshot TEXT NOT NULL, request TEXT NOT NULL, playlist_id TEXT, template TEXT,
     state TEXT NOT NULL CHECK (state IN ('pending','applied','restored','stale'))
   );
   CREATE UNIQUE INDEX editor_current ON editor_conversions(channel_id) WHERE state IN ('pending','applied');
   CREATE TABLE editor_pruned (
     conversion_id TEXT NOT NULL REFERENCES editor_conversions(id), block_id TEXT NOT NULL,
     PRIMARY KEY(conversion_id,block_id)
   );`,
  // An applied extender remains the fallback when a lineup takes over.
  // Serialize new conversions without locking out that lineup.
  `DROP INDEX editor_current;
   CREATE UNIQUE INDEX editor_pending ON editor_conversions(channel_id) WHERE state='pending';
   CREATE UNIQUE INDEX editor_extender ON editor_conversions(channel_id) WHERE state='applied' AND template IS NOT NULL;
   CREATE INDEX editor_applied ON editor_conversions(channel_id,playlist_id) WHERE state='applied';`,
  `CREATE TABLE screen_resume (
     deployment_id TEXT NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
     node_id TEXT NOT NULL,
     channel_id TEXT REFERENCES channels(id) ON DELETE SET NULL,
     signal_id TEXT,
     causal INTEGER NOT NULL DEFAULT 0,
     boot INTEGER NOT NULL,
     seq INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (deployment_id, node_id)
   );`,
];

export interface ScreenSettings {
  nodeId: string;
  version: number;
  settings: ScreenOverrides;
}

type Row = Record<string, SQLInputValue>;

const nullable = (value: SQLInputValue | undefined): string | undefined => (value === null || value === undefined ? undefined : String(value));
const optionalJson = <T>(value: SQLInputValue | undefined): T | undefined => value == null ? undefined : JSON.parse(String(value)) as T;
const toJson = (value: unknown): string | null => value === undefined ? null : JSON.stringify(value);

function deploymentRow(row: Row): Deployment {
  return {
    id: String(row.id),
    name: String(row.name),
    timezone: String(row.timezone),
    theme: String(row.theme) as Theme,
    skin: String(row.skin),
    uiScale: String(row.ui_scale) as UiScale,
    ...JSON.parse(String(row.scroll)) as ScrollSettings,
    banner: String(row.banner) as BannerSettings["banner"],
    bannerSeconds: Number(row.banner_seconds),
    fit: row.fit as Fit,
    seekPolicy: String(row.seek_policy) as SeekPolicy,
    gallery: Boolean(row.gallery),
    bumperPools: JSON.parse(String(row.bumper_pools)) as BumperPool[],
    guideHorizonSeconds: Number(row.guide_horizon_seconds),
    guideDensity: String(row.guide_density) as GuideDensity,
    placardDefaults: JSON.parse(String(row.placard_defaults)) as Record<string, string>,
    fallbackMetadata: JSON.parse(String(row.fallback_metadata)) as Record<string, string>,
    cuelightMediaId: nullable(row.cuelight_media_id),
    version: Number(row.version),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function channelRow(row: Row): Channel {
  return {
    id: String(row.id),
    deploymentId: String(row.deployment_id),
    number: Number(row.number),
    name: String(row.name),
    callsign: String(row.callsign),
    description: String(row.description),
    accent: String(row.accent),
    artworkMediaId: nullable(row.artwork_media_id),
    enabled: Boolean(row.enabled),
    standby: Boolean(row.standby),
    recurring: row.rotation != null,
    fit: nullable(row.fit) as Fit | undefined,
    audioBed: optionalJson<AudioBed>(row.audio_bed),
    version: Number(row.version),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function blockRow(row: Row, segments: BlockSegment[]): Block {
  return {
    id: String(row.id),
    channelId: String(row.channel_id),
    segments,
    padding: optionalJson<Padding>(row.padding),
    seekPolicy: nullable(row.seek_policy) as SeekPolicy | undefined,
    audioBed: optionalJson<AudioBed | null>(row.audio_bed),
    title: String(row.title),
    startsAt: String(row.starts_at),
    endsAt: String(row.ends_at),
    version: Number(row.version),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function programRow(row: Row): ProgramEntry {
  return {
    id: String(row.id),
    channelId: String(row.channel_id),
    mediaId: String(row.media_id),
    startsAt: String(row.starts_at),
    endsAt: String(row.ends_at),
    title: String(row.title),
    subtitle: String(row.subtitle),
    tag: String(row.tag),
    artist: String(row.artist),
    description: String(row.description),
    artworkMediaId: nullable(row.artwork_media_id),
    placardPolicy: String(row.placard_policy) as PlacardPolicy,
    fit: String(row.fit),
    availabilityPolicy: String(row.availability_policy) as AvailabilityPolicy,
    loop: Boolean(row.loop),
    mute: Boolean(row.mute),
    volume: Number(row.volume),
    version: Number(row.version),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/.test(error.message);
}

export class Store {
  readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(path: string, now: () => Date = () => new Date()) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.now = now;
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  close() {
    this.db.close();
  }

  private migrate() {
    const current = Number((this.db.prepare("PRAGMA user_version").get() as Row).user_version);
    for (let index = current; index < migrations.length; index++) {
      this.transaction(() => {
        this.db.exec(migrations[index]!);
        this.db.exec(`PRAGMA user_version = ${index + 1}`);
      });
    }
  }

  transaction<T>(fn: () => T): T {
    // Block/program writes also participate in the enclosing MCP audit transaction.
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  /** Runs a versioned UPDATE/DELETE and maps "no row" to not-found or a stale version. */
  private versioned(table: string, id: string, expectedVersion: number, run: () => { changes: number | bigint }) {
    const result = run();
    if (Number(result.changes) === 1) return;
    const exists = this.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id);
    if (!exists) throw new NotFoundError();
    throw new ConflictError(`version ${expectedVersion} is stale`);
  }

  // Deployments

  listDeployments(): Deployment[] {
    return (this.db.prepare("SELECT * FROM deployments ORDER BY name, id").all() as Row[]).map(deploymentRow);
  }

  deployment(id: string): Deployment {
    const row = this.db.prepare("SELECT * FROM deployments WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new NotFoundError("deployment");
    return deploymentRow(row);
  }

  // Fence delayed writes from a previous page, independently of settings
  // versions and Cuelight's signal acknowledgement sequence.
  startScreen(deploymentId: string, nodeId: string, boot: number) {
    const row = this.db.prepare(`INSERT INTO screen_resume (deployment_id, node_id, boot) VALUES (?, ?, ?)
      ON CONFLICT (deployment_id, node_id) DO UPDATE SET boot = excluded.boot,
        seq = CASE WHEN excluded.boot > boot THEN 0 ELSE seq END
      WHERE excluded.boot >= boot
      RETURNING channel_id AS channelId, signal_id AS signalId, causal`).get(deploymentId, nodeId, boot) as
      { channelId: string | null; signalId: string | null; causal: number } | undefined;
    if (!row) throw new ConflictError("A newer guide has started");
    return { ...row, causal: Boolean(row.causal) };
  }

  rememberScreen(deploymentId: string, nodeId: string, choice: {
    boot: number; seq: number; channelId: string | null; signalId: string | null; causal: boolean;
  }) {
    const { boot, seq, channelId, signalId, causal } = choice;
    const result = this.db.prepare(`UPDATE screen_resume SET seq = ?, channel_id = ?, signal_id = ?, causal = ?
      WHERE deployment_id = ? AND node_id = ? AND boot = ?
        AND (seq < ? OR (seq = ? AND channel_id IS ? AND signal_id IS ? AND causal = ?))
        AND (? IS NULL OR EXISTS (SELECT 1 FROM channels WHERE deployment_id = ? AND id = ? AND enabled = 1))`)
      .run(seq, channelId, signalId, Number(causal), deploymentId, nodeId, boot,
        seq, seq, channelId, signalId, Number(causal), channelId, deploymentId, channelId);
    if (!result.changes) throw new ConflictError("Screen choice is no longer current");
  }

  screen(deploymentId: string, nodeId: string): ScreenSettings {
    const row = this.db.prepare("SELECT settings, version FROM screen_overrides WHERE deployment_id = ? AND node_id = ?").get(deploymentId, nodeId);
    return { nodeId, version: Number(row?.version ?? 0), settings: optionalJson<ScreenOverrides>(row?.settings) ?? {} };
  }

  screenOverrides(deploymentId: string, nodeId: string): ScreenOverrides {
    return this.screen(deploymentId, nodeId).settings;
  }

  setScreenOverrides(deploymentId: string, nodeId: string, settings: ScreenOverrides) {
    // Keep a version even when resetting to inherited settings (no ABA).
    this.db.prepare(`INSERT INTO screen_overrides (deployment_id, node_id, settings) VALUES (?, ?, ?)
      ON CONFLICT (deployment_id, node_id) DO UPDATE SET settings = excluded.settings, version = version + 1`)
      .run(deploymentId, nodeId, JSON.stringify(settings));
  }

  private deploymentValues(input: DeploymentInput): SQLInputValue[] {
    const scroll = scrollSchema.parse({ ...defaultScroll, ...input });
    return [input.name, input.timezone, input.theme, input.guideHorizonSeconds, input.guideDensity, JSON.stringify(input.placardDefaults), JSON.stringify(input.fallbackMetadata), input.skin ?? "classic", input.uiScale ?? "auto", input.seekPolicy ?? "restart", input.gallery ? 1 : 0, JSON.stringify(input.bumperPools ?? []), JSON.stringify(scroll), input.banner ?? defaultBanner.banner, input.bannerSeconds ?? defaultBanner.bannerSeconds, input.fit ?? defaultFit];
  }

  createDeployment(input: DeploymentInput): Deployment {
    const id = randomUUID();
    const at = this.stamp();
    this.db.prepare(`INSERT INTO deployments (id, name, timezone, theme, guide_horizon_seconds, guide_density, placard_defaults, fallback_metadata, skin, ui_scale, seek_policy, gallery, bumper_pools, scroll, banner, banner_seconds, fit, version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`).run(id, ...this.deploymentValues(input), at, at);
    return this.deployment(id);
  }

  updateDeployment(id: string, expectedVersion: number, input: DeploymentInput): Deployment {
    this.versioned("deployments", id, expectedVersion, () => this.db.prepare(`UPDATE deployments SET name = ?, timezone = ?, theme = ?, guide_horizon_seconds = ?, guide_density = ?, placard_defaults = ?, fallback_metadata = ?, skin = ?, ui_scale = ?, seek_policy = ?, gallery = ?, bumper_pools = ?, scroll = ?, banner = ?, banner_seconds = ?, fit = ?, version = version + 1, updated_at = ?
      WHERE id = ? AND version = ?`).run(...this.deploymentValues(input), this.stamp(), id, expectedVersion));
    return this.deployment(id);
  }

  /** Records the Cuelight web media item that shows this deployment's guide. */
  setDeploymentCuelightMedia(id: string, mediaId: string): Deployment {
    this.db.prepare(`UPDATE deployments SET cuelight_media_id = ?, version = version + 1, updated_at = ?
      WHERE id = ? AND cuelight_media_id IS NOT ?`).run(mediaId, this.stamp(), id, mediaId);
    return this.deployment(id);
  }

  deleteDeployment(id: string, expectedVersion: number) {
    this.versioned("deployments", id, expectedVersion, () => this.db.prepare("DELETE FROM deployments WHERE id = ? AND version = ?").run(id, expectedVersion));
  }

  // Channels

  listChannels(deploymentId: string): Channel[] {
    this.deployment(deploymentId);
    return (this.db.prepare("SELECT * FROM channels WHERE deployment_id = ? ORDER BY number, id").all(deploymentId) as Row[]).map(channelRow);
  }

  channel(id: string): Channel {
    const row = this.db.prepare("SELECT * FROM channels WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new NotFoundError("channel");
    return channelRow(row);
  }

  createChannel(deploymentId: string, input: ChannelInput): Channel {
    this.deployment(deploymentId);
    const id = randomUUID();
    const at = this.stamp();
    try {
      this.db.prepare(`INSERT INTO channels (id, deployment_id, number, name, callsign, description, accent, artwork_media_id, enabled, standby, audio_bed, fit, version, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`).run(id, deploymentId, input.number, input.name, input.callsign, input.description, input.accent, input.artworkMediaId ?? null, input.enabled ? 1 : 0, input.standby ? 1 : 0, toJson(input.audioBed), input.fit ?? null, at, at);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError(`channel ${input.number} already exists`);
      throw error;
    }
    return this.channel(id);
  }

  updateChannel(id: string, expectedVersion: number, input: ChannelInput): Channel {
    try {
      this.versioned("channels", id, expectedVersion, () => this.db.prepare(`UPDATE channels SET number = ?, name = ?, callsign = ?, description = ?, accent = ?, artwork_media_id = ?, enabled = ?, standby = ?, audio_bed = ?, fit = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND version = ?`).run(input.number, input.name, input.callsign, input.description, input.accent, input.artworkMediaId ?? null, input.enabled ? 1 : 0, input.standby ? 1 : 0, toJson(input.audioBed), input.fit ?? null, this.stamp(), id, expectedVersion));
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError(`channel ${input.number} already exists`);
      throw error;
    }
    return this.channel(id);
  }

  deleteChannel(id: string, expectedVersion: number) {
    this.versioned("channels", id, expectedVersion, () => this.db.prepare("DELETE FROM channels WHERE id = ? AND version = ?").run(id, expectedVersion));
  }

  // Blocks

  private readBlocks(where: "b.channel_id" | "b.id", id: string): Block[] {
    const rows = this.db.prepare(`SELECT b.*,
      (SELECT json_group_array(json_object('playlistId', playlist_id, 'slot', json(playlist_slot), 'mediaId', media_id, 'durationSeconds', duration_seconds, 'repeat', repeat_count) ORDER BY position)
        FROM block_segments WHERE block_id = b.id) AS segments
      FROM blocks b WHERE ${where} = ? ORDER BY starts_at, id`).all(id) as Row[];
    return rows.map((row) => {
      const sources = JSON.parse(String(row.segments)) as { playlistId: string | null; slot: BlockSegment["slot"] | null; mediaId: string | null; durationSeconds: number | null; repeat: number | null }[];
      return blockRow(row, sources.map((item) => item.playlistId
        ? { playlistId: item.playlistId, ...(item.slot && { slot: item.slot }), repeat: item.repeat ?? "fill" }
        : { mediaId: item.mediaId!, durationSeconds: item.durationSeconds ?? undefined, repeat: item.repeat ?? "fill" }));
    });
  }

  listBlocks(channelId: string): Block[] {
    this.channel(channelId);
    return this.readBlocks("b.channel_id", channelId);
  }

  block(id: string): Block {
    const row = this.readBlocks("b.id", id)[0];
    if (!row) throw new NotFoundError("block");
    return row;
  }

  private writeSegments(id: string, input: BlockInput) {
    const segments: BlockSegment[] = "segments" in input ? input.segments : input.playlistId ? [{ playlistId: input.playlistId }] : [{ mediaId: input.mediaId! }];
    const insert = this.db.prepare("INSERT INTO block_segments (block_id, position, playlist_id, media_id, duration_seconds, repeat_count, playlist_slot) VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const [position, segment] of segments.entries()) {
      insert.run(id, position, segment.playlistId ?? null, segment.mediaId ?? null, segment.durationSeconds ?? null, segment.repeat === "fill" ? null : segment.repeat ?? 1, toJson(segment.slot));
    }
  }

  private assertPool(deploymentId: string, input: BlockInput) {
    const id = input.padding?.poolId;
    if (id && !this.deployment(deploymentId).bumperPools.some((pool) => pool.id === id)) throw new ValidationError("poolId", "bumper pool is not in this deployment");
  }

  private assertNoBlockOverlap(channelId: string, input: BlockInput, exceptId = "") {
    const clash = this.db.prepare("SELECT title FROM blocks WHERE channel_id = ? AND id <> ? AND starts_at < ? AND ends_at > ? LIMIT 1").get(channelId, exceptId, input.endsAt, input.startsAt) as Row | undefined;
    if (clash) throw new OverlapError(`overlaps block "${String(clash.title)}" on this channel`);
  }

  createBlock(channelId: string, input: BlockInput, scheduler?: string): Block {
    return this.transaction(() => {
      const channel = this.channel(channelId);
      this.assertNoBlockOverlap(channelId, input);
      this.assertPool(channel.deploymentId, input);
      const id = randomUUID();
      const at = this.stamp();
      this.db.prepare(`INSERT INTO blocks (id, channel_id, title, starts_at, ends_at, padding, seek_policy, audio_bed, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, channelId, input.title, input.startsAt, input.endsAt, toJson(input.padding), input.seekPolicy ?? null, toJson(input.audioBed), at, at);
      if (scheduler) this.db.prepare("UPDATE blocks SET scheduled_by = ?, roller_version = 1 WHERE id = ?").run(scheduler, id);
      this.writeSegments(id, input);
      return this.block(id);
    });
  }

  updateBlock(id: string, expectedVersion: number, input: BlockInput): Block {
    return this.transaction(() => {
      const current = this.block(id);
      this.assertNoBlockOverlap(current.channelId, input, id);
      if (input.padding?.poolId) this.assertPool(this.channel(current.channelId).deploymentId, input);
      this.versioned("blocks", id, expectedVersion, () => this.db.prepare(`UPDATE blocks SET title = ?, starts_at = ?, ends_at = ?, padding = ?, seek_policy = ?, audio_bed = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND version = ?`).run(input.title, input.startsAt, input.endsAt, toJson(input.padding), input.seekPolicy ?? null, toJson(input.audioBed), this.stamp(), id, expectedVersion));
      this.db.prepare("DELETE FROM block_segments WHERE block_id = ?").run(id);
      this.writeSegments(id, input);
      if (current.segments.some(s => s.playlistId)) this.reconcileConversion(current.channelId);
      return this.block(id);
    });
  }

  /** Conversion is not a new booking: keep all timing, authorship and
   * scheduler metadata intact, including the right to prune unedited rolls. */
  repointBlock(block: Block, segments: BlockSegment[]) {
    this.transaction(() => {
      this.versioned("blocks", block.id, block.version, () => this.db.prepare(`UPDATE blocks SET version=version+1,
        roller_version=CASE WHEN scheduled_by='roller' AND roller_version=version THEN version+1 ELSE roller_version END,
        updated_at=? WHERE id=? AND version=?`).run(this.stamp(), block.id, block.version));
      this.db.prepare("DELETE FROM block_segments WHERE block_id=?").run(block.id);
      this.writeSegments(block.id, { ...block, segments });
    });
  }

  deleteBlock(id: string, expectedVersion: number) {
    this.transaction(() => {
      const block = this.block(id);
      this.versioned("blocks", id, expectedVersion, () => this.db.prepare("DELETE FROM blocks WHERE id = ? AND version = ?").run(id, expectedVersion));
      if (block.segments.some(s => s.playlistId)) this.reconcileConversion(block.channelId);
    });
  }

  /** Retire an unreferenced schedule but never its suspended extender.
   * Keep the original snapshot and playlist ID for recovery and audit. */
  reconcileConversion(channelId: string) {
    this.db.prepare(`UPDATE editor_conversions AS e SET state='stale'
      WHERE e.channel_id=? AND e.state='applied' AND e.template IS NULL
        AND NOT EXISTS (SELECT 1 FROM channels c, json_each(c.rotation,'$.items') item
          WHERE c.id=e.channel_id AND json_extract(item.value,'$.playlistId')=e.playlist_id)
        AND NOT EXISTS (SELECT 1 FROM blocks b JOIN block_segments s ON s.block_id=b.id
          WHERE b.channel_id=e.channel_id AND s.playlist_id=e.playlist_id)`).run(channelId);
  }

  // Program entries

  listPrograms(channelId: string): ProgramEntry[] {
    this.channel(channelId);
    return (this.db.prepare("SELECT * FROM program_entries WHERE channel_id = ? ORDER BY starts_at, id").all(channelId) as Row[]).map(programRow);
  }

  program(id: string): ProgramEntry {
    const row = this.db.prepare("SELECT * FROM program_entries WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new NotFoundError("program");
    return programRow(row);
  }

  private assertNoProgramOverlap(channelId: string, input: ProgramInput, exceptId = "") {
    const clash = this.db.prepare("SELECT 1 FROM program_entries WHERE channel_id = ? AND id <> ? AND starts_at < ? AND ends_at > ? LIMIT 1").get(channelId, exceptId, input.endsAt, input.startsAt);
    if (clash) throw new OverlapError("overlaps another program on this channel");
  }

  private programValues(input: ProgramInput): SQLInputValue[] {
    return [input.mediaId, input.startsAt, input.endsAt, input.title, input.subtitle, input.tag, input.artist, input.description, input.artworkMediaId ?? null, input.fit, input.loop ? 1 : 0, input.mute ? 1 : 0, input.volume, input.placardPolicy, input.availabilityPolicy];
  }

  createProgram(channelId: string, input: ProgramInput): ProgramEntry {
    return this.transaction(() => {
      this.channel(channelId);
      this.assertNoProgramOverlap(channelId, input);
      const id = randomUUID();
      const at = this.stamp();
      this.db.prepare(`INSERT INTO program_entries (id, channel_id, media_id, starts_at, ends_at, title, subtitle, tag, artist, description, artwork_media_id, fit, loop, mute, volume, placard_policy, availability_policy, version, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`).run(id, channelId, ...this.programValues(input), at, at);
      return this.program(id);
    });
  }

  updateProgram(id: string, expectedVersion: number, input: ProgramInput): ProgramEntry {
    return this.transaction(() => {
      const current = this.program(id);
      this.assertNoProgramOverlap(current.channelId, input, id);
      this.versioned("program_entries", id, expectedVersion, () => this.db.prepare(`UPDATE program_entries SET media_id = ?, starts_at = ?, ends_at = ?, title = ?, subtitle = ?, tag = ?, artist = ?, description = ?, artwork_media_id = ?, fit = ?, loop = ?, mute = ?, volume = ?, placard_policy = ?, availability_policy = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND version = ?`).run(...this.programValues(input), this.stamp(), id, expectedVersion));
      return this.program(id);
    });
  }

  deleteProgram(id: string, expectedVersion: number) {
    this.versioned("program_entries", id, expectedVersion, () => this.db.prepare("DELETE FROM program_entries WHERE id = ? AND version = ?").run(id, expectedVersion));
  }
}
