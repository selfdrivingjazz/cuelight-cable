import { z } from "zod";
import { overridesSchema, skinId } from "./shared/manifest.ts";
import { fitSchema } from "./shared/fit.ts";
import { parseBlockInput, parseChannelInput, parseDeploymentInput, parseProgramInput, playlistSlot } from "./domain.ts";

// The wire formats include the editor's nullable defaults, legacy single-source
// bookings and imported (not necessarily UUID) identifiers. Domain parsers
// canonicalize times and defaults, and enforce cross-field invariants.
export const id = z.string().trim().min(1);
export const version = z.int().positive();
const text = z.string().trim();
const unit = z.number().min(0).max(1);
const seek = z.enum(["restart", "live"]);
const repeat = z.union([z.int().min(1).max(100), z.literal("fill")]).nullish();
const catalogId = id.regex(/^[\w-]+$/);
const timed = z.object({ mediaId: catalogId, durationSeconds: z.number().min(0.1).max(86400).nullish() });
const bed = z.object({ tracks: z.array(timed).min(1).max(100), level: unit.nullish(), policy: z.enum(["mix", "replace"]).nullish() });
const pool = z.object({ id, name: text.nullish(), order: z.enum(["ordered", "shuffle"]).nullish(), items: z.array(timed).max(100), slateMediaId: z.union([catalogId, z.literal("")]).nullish() });
const metadata = z.record(z.string(), z.string());
const scale = z.enum(["auto", "compact", "normal", "large", "extra-large"]);
const theme = z.enum(["nebula", "gallery", "noir"]);
const density = z.enum(["quarter-hour", "half-hour", "hour"]);
const stamp = { id, version, createdAt: z.string(), updatedAt: z.string() };
const time = z.string().describe("RFC 3339 timestamp with UTC offset").meta({ format: "date-time" });
const window = { startsAt: time, endsAt: time, title: text.nullish() };
const guide = { ...overridesSchema.shape, theme: theme.nullish(), uiScale: scale.nullish(), seekPolicy: seek.nullish(), gallery: z.boolean().nullish() };
export const deployment = z.object({ ...guide, name: id, timezone: id, bumperPools: z.array(pool).max(32).nullish(),
  guideHorizonSeconds: z.int().min(3600).max(2678400).nullish(), guideDensity: density.nullish(),
  placardDefaults: metadata.nullish(), fallbackMetadata: metadata.nullish() });
export const channel = z.object({ name: id, number: z.int().positive(), callsign: text.nullish(), description: text.nullish(),
  accent: text.nullish(), artworkMediaId: text.nullish(), enabled: z.boolean().nullish(), standby: z.boolean().nullish(),
  fit: fitSchema.nullish(), audioBed: bed.nullish() });
const segment = z.union([timed.extend({ repeat }).strict(), z.strictObject({ playlistId: id, slot: playlistSlot.optional(), repeat })]);
const block = z.object({ ...window, segments: z.array(segment).min(1).max(100).optional(),
  mediaId: text.nullish(), playlistId: text.nullish(), durationSeconds: timed.shape.durationSeconds, repeat,
  padding: z.object({ intervalMinutes: z.int().min(1).max(1440), poolId: text.nullish(), breakSeconds: z.number().min(0).max(3600).nullish() }).nullish(),
  seekPolicy: seek.nullish(), audioBed: bed.nullish() });
const program = z.object({ ...window, mediaId: id, subtitle: text.nullish(), tag: text.nullish(), artist: text.nullish(),
  description: text.nullish(), artworkMediaId: text.nullish(), placardPolicy: z.enum(["default", "always", "start", "never", ""]).nullish(),
  fit: z.enum(["fit", "fill", ""]).nullish(), availabilityPolicy: z.enum(["fail", "skip", "fallback", "hold", ""]).nullish(),
  loop: z.boolean().nullish(), mute: z.boolean().nullish(), volume: unit.nullish() });

// Preserve case-insensitive legacy HTTP input without weakening tool enums.
const lower = text.toLowerCase();
export const deploymentBody = deployment.extend({ theme: lower.nullish(), guideDensity: lower.nullish(), skin: skinId.nullish() }).transform(parseDeploymentInput);
export const channelBody = channel.transform(parseChannelInput);
export const blockBody = block.transform(parseBlockInput);
export const programBody = program.extend({ availabilityPolicy: lower.nullish(), placardPolicy: lower.nullish() }).transform(parseProgramInput);
export const blockTool = block.strict().transform(parseBlockInput);
export const programTool = program.strict().transform(parseProgramInput);
export const deploymentView = deployment.extend({ ...stamp, guideUrl: id, cuelightMediaId: id.optional() });
export const channelView = channel.extend({ ...stamp, deploymentId: id, recurring: z.boolean().optional() });
export const blockView = block.omit({ mediaId: true, playlistId: true, durationSeconds: true, repeat: true }).extend({
  ...stamp, channelId: id, segments: z.array(segment), recurring: z.boolean().optional() });
export const programView = program.extend({ ...stamp, channelId: id });
export const mediaView = z.looseObject({ id, title: z.string(), kind: z.enum(["file", "web"]), version, appAccess: z.boolean().optional(),
  durationSeconds: z.number().nullish(), url: z.string().nullish() });
export const playlistView = z.looseObject({ id, name: z.string(), version, items: z.array(z.looseObject({ id, mediaId: z.string().nullish(), durationSeconds: z.number() })) });
export const items = (schema: z.ZodType) => z.object({ items: z.array(schema) });
export const page = (schema: z.ZodType) => items(schema).extend({ page: z.looseObject({ nextCursor: z.string().nullable() }) });
export const presentationView = z.object({ ...guide, timezone: id, guideDensity: density,
  assetRevision: id.optional(),
  revision: z.object({ id, digest: id, generatedAt: time, timezone: id, stale: z.boolean(), guideDensity: density }),
  bridge: z.object({ protocolVersion: id, state: z.literal("online") }),
  channels: z.array(z.object({ id, number: z.number(), name: id, callsign: text, accent: text, enabled: z.boolean(), fit: fitSchema.optional(), standbyMessage: text.optional() })),
  blocks: z.array(z.object({ id, channelId: id, ...window, source: z.enum(["playlist", "media", "segments"]) })),
  occurrences: z.array(z.looseObject({ id, channelId: id, blockId: id, ...window, kind: z.enum(["program", "bumper", "slate"]),
    media: z.looseObject({ kind: z.enum(["video", "image", "web", "slate"]), mediaId: id.optional(), url: id.optional() }),
    seekPolicy: seek, audioBed: bed.optional(), loop: z.boolean(), muted: z.boolean(), volume: z.number(), fit: z.enum(["fit", "fill"]) })),
});
export const slicedView = presentationView.omit({ blocks: true, occurrences: true }).extend({
  slices: z.array(z.object({ id, data: z.object({
    blocks: presentationView.shape.blocks, beds: z.array(bed.extend({ startsAt: time })),
    occurrences: z.array(presentationView.shape.occurrences.element.extend({ audioBed: z.int().nonnegative().optional() })),
  }).optional() })),
});
