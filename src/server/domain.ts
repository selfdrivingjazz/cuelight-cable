import { z } from "zod";
import { defaultScroll, scrollSchema, type ScrollSettings } from "./shared/scroll.ts";
import { bannerSchema, defaultBanner, type BannerSettings } from "./shared/banner.ts";
import { defaultFit, fitSchema, type Fit } from "./shared/fit.ts";

// Authored Cable schedule: deployments → channels → blocks (and program
// entries). Blocks reference Cuelight playlists or media by id; Cable stores
// only the references.

export class NotFoundError extends Error {
  constructor(what = "Cable resource") {
    super(`${what} not found`);
    this.name = "NotFoundError";
  }
}

/** Stale If-Match version or a uniqueness clash (e.g. duplicate channel number). */
export class ConflictError extends Error {
  constructor(message = "Cable resource version conflict") {
    super(message);
    this.name = "ConflictError";
  }
}

export class OverlapError extends Error {
  constructor(message = "scheduled blocks overlap") {
    super(message);
    this.name = "OverlapError";
  }
}

export class ValidationError extends Error {
  readonly field: string;
  readonly reason: string;
  constructor(field: string, reason: string) {
    super(`${field}: ${reason}`);
    this.name = "ValidationError";
    this.field = field;
    this.reason = reason;
  }
}

export const etag = (version: number) => `"v${version}"`;

/** Parses an If-Match ETag (`"v3"`, `W/"v3"` or a bare `3`) into a version. */
export function versionFromIfMatch(value: string | undefined): number {
  const match = value?.trim().match(/^(?:W\/)?"?v?(\d+)"?$/);
  if (!match) throw new ConflictError("If-Match with the current ETag is required");
  return Number(match[1]);
}

export type Theme = "nebula" | "gallery" | "noir";
export type GuideDensity = "quarter-hour" | "half-hour" | "hour";
export type SeekPolicy = "restart" | "live";
export type UiScale = "auto" | "compact" | "normal" | "large" | "extra-large";
export interface TimedMedia { mediaId: string; durationSeconds?: number }
export interface AudioBed { tracks: TimedMedia[]; level: number; policy: "mix" | "replace" }
export interface BumperPool {
  id: string;
  name: string;
  order: "ordered" | "shuffle";
  items: TimedMedia[];
  slateMediaId?: string;
}
export interface Padding { intervalMinutes: number; poolId?: string; breakSeconds?: number }
export const playlistSlot = z.strictObject({
  index: z.int().nonnegative(), count: z.int().positive(), hold: z.boolean().optional(),
  cycle: z.strictObject({ anchor: z.int(), period: z.int().positive(), stride: z.int().positive(), ordinal: z.int().nonnegative().optional() }).optional(),
})
  .refine(({ index, count }) => index < count, "Playlist slot is outside the cycle");
export type PlaylistSlot = z.output<typeof playlistSlot>;
export type SegmentSource = { mediaId: string; durationSeconds?: number; playlistId?: never; slot?: never }
  | { playlistId: string; slot?: PlaylistSlot; mediaId?: never; durationSeconds?: never };
export type BlockSegment = SegmentSource & { repeat?: number | "fill" };

export interface Deployment extends ScrollSettings, BannerSettings {
  fit: Fit;
  id: string;
  name: string;
  timezone: string;
  theme: Theme;
  skin: string;
  uiScale: UiScale;
  seekPolicy: SeekPolicy;
  gallery: boolean;
  bumperPools: BumperPool[];
  guideHorizonSeconds: number;
  guideDensity: GuideDensity;
  placardDefaults: Record<string, string>;
  fallbackMetadata: Record<string, string>;
  /** Web media item created in Cuelight for this deployment's guide, when added. */
  cuelightMediaId?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface Channel {
  recurring?: boolean;
  fit?: Fit;
  id: string;
  deploymentId: string;
  number: number;
  name: string;
  callsign: string;
  description: string;
  accent: string;
  artworkMediaId?: string;
  enabled: boolean;
  standby: boolean;
  audioBed?: AudioBed;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface Block extends BlockSettings {
  recurring?: boolean;
  id: string;
  channelId: string;
  segments: BlockSegment[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

export type PlacardPolicy = "default" | "always" | "start" | "never";
export type AvailabilityPolicy = "fail" | "skip" | "fallback" | "hold";

export interface ProgramEntry {
  id: string;
  channelId: string;
  mediaId: string;
  startsAt: string;
  endsAt: string;
  title: string;
  subtitle: string;
  tag: string;
  artist: string;
  description: string;
  artworkMediaId?: string;
  placardPolicy: PlacardPolicy;
  fit: string;
  availabilityPolicy: AvailabilityPolicy;
  loop: boolean;
  mute: boolean;
  volume: number;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentInput extends Partial<ScrollSettings>, Partial<BannerSettings> {
  fit?: Fit;
  name: string;
  timezone: string;
  theme: Theme;
  skin?: string;
  uiScale?: UiScale;
  seekPolicy?: SeekPolicy;
  gallery?: boolean;
  bumperPools?: BumperPool[];
  guideHorizonSeconds: number;
  guideDensity: GuideDensity;
  placardDefaults: Record<string, string>;
  fallbackMetadata: Record<string, string>;
}

export interface ChannelInput {
  fit?: Fit;
  number: number;
  name: string;
  callsign: string;
  description: string;
  accent: string;
  artworkMediaId?: string;
  enabled: boolean;
  standby: boolean;
  audioBed?: AudioBed;
}

interface BlockSettings {
  title: string;
  startsAt: string;
  endsAt: string;
  padding?: Padding;
  seekPolicy?: SeekPolicy;
  audioBed?: AudioBed | null;
}

export type BlockInput = BlockSettings & ({ segments: BlockSegment[] } | { playlistId: string; mediaId?: never } | { mediaId: string; playlistId?: never });

export interface ProgramInput {
  mediaId: string;
  startsAt: string;
  endsAt: string;
  title: string;
  subtitle: string;
  tag: string;
  artist: string;
  description: string;
  artworkMediaId?: string;
  placardPolicy: PlacardPolicy;
  fit: string;
  availabilityPolicy: AvailabilityPolicy;
  loop: boolean;
  mute: boolean;
  volume: number;
}

type Raw = Record<string, unknown>;

function record(value: unknown): Raw {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ValidationError("body", "must be a JSON object");
  return value as Raw;
}

function text(body: Raw, field: string, fallback = ""): string {
  const value = body[field];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string") throw new ValidationError(field, "must be a string");
  return value.trim();
}

function optionalId(body: Raw, field: string): string | undefined {
  return text(body, field) || undefined;
}

function bool(body: Raw, field: string, fallback: boolean): boolean {
  const value = body[field];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") throw new ValidationError(field, "must be a boolean");
  return value;
}

function integer(body: Raw, field: string, fallback?: number): number {
  const value = body[field] ?? fallback;
  if (typeof value !== "number" || !Number.isInteger(value)) throw new ValidationError(field, "must be an integer");
  return value;
}

function stringMap(body: Raw, field: string): Record<string, string> {
  const value = body[field];
  if (value === undefined || value === null) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record(value))) {
    if (typeof entry !== "string") throw new ValidationError(field, "values must be strings");
    out[key] = entry;
  }
  return out;
}

/** Parses an RFC 3339 instant into canonical UTC (`toISOString`). */
export function instant(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new ValidationError(field, "is required");
  const ms = Date.parse(value);
  if (Number.isNaN(ms) || !/(?:Z|[+-]\d\d:\d\d)$/i.test(value)) throw new ValidationError(field, "must be an RFC 3339 timestamp with an offset");
  return new Date(ms).toISOString();
}

export function normalizeTheme(value: string): Theme {
  const theme = value.trim().toLowerCase();
  if (theme === "nebula" || theme === "gallery" || theme === "noir") return theme;
  throw new ValidationError("theme", "must be one of nebula, gallery, or noir");
}

export function normalizeGuideDensity(value: string): GuideDensity {
  const density = value.trim().toLowerCase();
  if (density === "") return "half-hour";
  if (density === "quarter-hour" || density === "half-hour" || density === "hour") return density;
  throw new ValidationError("guideDensity", "must be one of quarter-hour, half-hour, or hour");
}

export function normalizeTimezone(value: string): string {
  const timezone = value.trim();
  if (!timezone) throw new ValidationError("timezone", "is required");
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: timezone }).resolvedOptions().timeZone;
  } catch {
    throw new ValidationError("timezone", "must be an IANA timezone");
  }
}

export function normalizePlacardPolicy(value: string): PlacardPolicy {
  const policy = value.trim().toLowerCase() || "default";
  if (policy === "default" || policy === "always" || policy === "start" || policy === "never") return policy;
  throw new ValidationError("placardPolicy", "must be one of default, always, start, or never");
}

export function normalizeAvailabilityPolicy(value: string): AvailabilityPolicy {
  const policy = value.trim().toLowerCase() || "fail";
  if (policy === "fail" || policy === "skip" || policy === "fallback" || policy === "hold") return policy;
  throw new ValidationError("availabilityPolicy", "must be one of fail, skip, fallback, or hold");
}

const hour = 60 * 60;

function oneOf<const T extends string>(body: Raw, field: string, values: readonly T[], fallback?: T): T {
  const value = text(body, field, fallback);
  if (!values.includes(value as T)) throw new ValidationError(field, `must be one of ${values.join(", ")}`);
  return value as T;
}

function finite(body: Raw, field: string, min: number, max: number, fallback?: number): number {
  const value = body[field] ?? fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) throw new ValidationError(field, `must be between ${min} and ${max}`);
  return value;
}

function list(value: unknown, field: string, max: number, min = 0): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new ValidationError(field, `must be an array with ${min}–${max} items`);
  return value;
}

function timedMedia(value: unknown): TimedMedia {
  const body = record(value);
  const mediaId = text(body, "mediaId");
  if (!mediaId) throw new ValidationError("mediaId", "is required");
  return { mediaId, durationSeconds: optionalDuration(body) };
}

function audioBed(value: unknown): AudioBed {
  const body = record(value);
  return { tracks: list(body.tracks, "tracks", 100, 1).map(timedMedia), level: finite(body, "level", 0, 1, 1), policy: oneOf(body, "policy", ["mix", "replace"], "mix") };
}

function bumperPools(value: unknown): BumperPool[] {
  const ids = new Set<string>();
  return list(value, "bumperPools", 32).map((item) => {
    const body = record(item);
    const id = text(body, "id");
    const name = text(body, "name", id);
    if (!id || ids.has(id)) throw new ValidationError("bumperPools", "each pool needs a unique id");
    ids.add(id);
    return { id, name, order: oneOf(body, "order", ["ordered", "shuffle"], "ordered"), items: list(body.items, "items", 100).map(timedMedia), slateMediaId: optionalId(body, "slateMediaId") };
  });
}

function padding(value: unknown): Padding {
  const body = record(value);
  const intervalMinutes = integer(body, "intervalMinutes");
  if (intervalMinutes < 1 || intervalMinutes > 1440) throw new ValidationError("intervalMinutes", "must be between 1 and 1440");
  return { intervalMinutes, poolId: optionalId(body, "poolId"), breakSeconds: finite(body, "breakSeconds", 0, hour, 0) };
}

function optionalDuration(body: Record<string, unknown>): number | undefined {
  return body.durationSeconds == null ? undefined : finite(body, "durationSeconds", 0.1, 24 * hour);
}

function blockSegment(value: unknown): BlockSegment {
  const body = record(value);
  const mediaId = optionalId(body, "mediaId");
  const playlistId = optionalId(body, "playlistId");
  if (Boolean(playlistId) === Boolean(mediaId)) throw new ValidationError("segments", "each segment must contain exactly one playlist or media item");
  const repeat = body.repeat === "fill" ? "fill" : integer(body, "repeat", 1);
  if (repeat !== "fill" && (repeat < 1 || repeat > 100)) throw new ValidationError("repeat", "must be between 1 and 100 or fill");
  if (playlistId) return { playlistId, repeat, ...(body.slot !== undefined && { slot: playlistSlot.parse(body.slot) }) };
  return { mediaId: mediaId!, durationSeconds: optionalDuration(body), repeat };
}

const guideSettings = scrollSchema.extend({ ...bannerSchema.shape, fit: fitSchema.default(defaultFit) });

export function parseDeploymentInput(value: unknown): DeploymentInput {
  const body = record(value);
  const name = text(body, "name");
  if (!name) throw new ValidationError("name", "is required");
  const guideHorizonSeconds = integer(body, "guideHorizonSeconds", 24 * hour);
  if (guideHorizonSeconds < hour || guideHorizonSeconds > 31 * 24 * hour) throw new ValidationError("guideHorizonSeconds", "must be between one hour and 31 days");
  const settings = guideSettings.safeParse({ ...defaultScroll, ...defaultBanner, ...body });
  if (!settings.success) {
    const issue = settings.error.issues[0]!;
    throw new ValidationError(String(issue.path[0]), issue.message);
  }
  const skin = text(body, "skin", "classic");
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(skin)) throw new ValidationError("skin", "use a lowercase skin ID (letters, numbers or hyphens)");
  return {
    name,
    timezone: normalizeTimezone(text(body, "timezone")),
    theme: normalizeTheme(text(body, "theme", "nebula")),
    skin,
    uiScale: oneOf(body, "uiScale", ["auto", "compact", "normal", "large", "extra-large"], "auto"),
    ...settings.data,
    seekPolicy: oneOf(body, "seekPolicy", ["restart", "live"], "restart"),
    gallery: bool(body, "gallery", false),
    bumperPools: body.bumperPools == null ? [] : bumperPools(body.bumperPools),
    guideHorizonSeconds,
    guideDensity: normalizeGuideDensity(text(body, "guideDensity")),
    placardDefaults: stringMap(body, "placardDefaults"),
    fallbackMetadata: stringMap(body, "fallbackMetadata"),
  };
}

export function parseChannelInput(value: unknown): ChannelInput {
  const body = record(value);
  const number = integer(body, "number");
  if (number <= 0) throw new ValidationError("number", "must be positive");
  const name = text(body, "name");
  if (!name) throw new ValidationError("name", "is required");
  return {
    number,
    name,
    callsign: text(body, "callsign"),
    description: text(body, "description"),
    accent: text(body, "accent"),
    artworkMediaId: optionalId(body, "artworkMediaId"),
    enabled: bool(body, "enabled", true),
    standby: bool(body, "standby", false),
    fit: body.fit == null ? undefined : oneOf(body, "fit", fitSchema.options),
    audioBed: body.audioBed == null ? undefined : audioBed(body.audioBed),
  };
}

export function parseBlockInput(value: unknown): BlockInput {
  const body = record(value);
  const startsAt = instant(body.startsAt, "startsAt");
  const endsAt = instant(body.endsAt, "endsAt");
  if (endsAt <= startsAt) throw new ValidationError("time", "endsAt must be after startsAt");
  const sources = body.segments === undefined ? [body] : list(body.segments, "segments", 100, 1);
  const segments = sources.map(blockSegment);
  if (segments.slice(0, -1).some((segment) => segment.repeat === "fill")) throw new ValidationError("repeat", "only the last segment can fill");
  return {
    segments, title: text(body, "title"), startsAt, endsAt,
    padding: body.padding == null ? undefined : padding(body.padding),
    seekPolicy: body.seekPolicy == null ? undefined : oneOf(body, "seekPolicy", ["restart", "live"]),
    audioBed: body.audioBed == null ? body.audioBed as null | undefined : audioBed(body.audioBed),
  };
}

export function parseProgramInput(value: unknown): ProgramInput {
  const body = record(value);
  const mediaId = text(body, "mediaId");
  if (!mediaId) throw new ValidationError("mediaId", "is required");
  const startsAt = instant(body.startsAt, "startsAt");
  const endsAt = instant(body.endsAt, "endsAt");
  if (endsAt <= startsAt) throw new ValidationError("time", "endsAt must be after startsAt");
  const volume = body.volume ?? 1;
  if (typeof volume !== "number" || volume < 0 || volume > 1) throw new ValidationError("volume", "must be between 0 and 1");
  const fit = text(body, "fit");
  if (fit !== "" && fit !== "fit" && fit !== "fill") throw new ValidationError("fit", "must be fit or fill");
  return {
    mediaId,
    startsAt,
    endsAt,
    title: text(body, "title"),
    subtitle: text(body, "subtitle"),
    tag: text(body, "tag"),
    artist: text(body, "artist"),
    description: text(body, "description"),
    artworkMediaId: optionalId(body, "artworkMediaId"),
    placardPolicy: normalizePlacardPolicy(text(body, "placardPolicy")),
    fit,
    availabilityPolicy: normalizeAvailabilityPolicy(text(body, "availabilityPolicy")),
    loop: bool(body, "loop", false),
    mute: bool(body, "mute", false),
    volume,
  };
}
