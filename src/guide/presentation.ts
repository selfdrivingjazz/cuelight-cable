import { z } from "zod";
import { scrollSchema } from "../server/shared/scroll";
import { bannerSchema } from "../server/shared/banner";
import { fitSchema } from "../server/shared/fit";

// Mirrors the server's Presentation (src/server/presentation.ts). Media carry
// Cuelight media ids; the guide resolves files against the Cuelight app API
// (or the Cable server's thumbnail proxy in preview mode) and frames web
// pages at their URL.
const mediaSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("video"), mediaId: z.string().min(1), mime: z.literal("video/mp4") }),
  z.object({ kind: z.literal("image"), mediaId: z.string().min(1), mime: z.enum(["image/jpeg", "image/png", "image/webp"]) }),
  z.object({ kind: z.literal("web"), mediaId: z.string().min(1), url: z.url({ protocol: /^https?$/ }) }),
  z.object({ kind: z.literal("slate") }),
]);
const seekSchema = z.enum(["restart", "live"]);
const audioBedSchema = z.object({
  startsAt: z.iso.datetime(),
  level: z.number().min(0).max(1),
  policy: z.enum(["mix", "replace"]),
  tracks: z.array(z.object({ mediaId: z.string().min(1), durationSeconds: z.number().positive(), artifactRevision: z.string().optional() })).min(1),
});
const occurrenceSchema = z.object({
  id: z.string(), blockId: z.string().optional(), itemId: z.string().optional(),
  kind: z.enum(["program", "bumper", "slate"]).optional(),
  itemPosition: z.number().int().positive().optional(), occurrence: z.number().int().positive().optional(),
  channelId: z.string(), startsAt: z.iso.datetime(), endsAt: z.iso.datetime(),
  title: z.string(), subtitle: z.string().optional(), artist: z.string().optional(), credit: z.string().optional(),
  artifactRevision: z.string().optional(), media: mediaSchema, hasThumbnail: z.boolean().optional(),
  seekPolicy: seekSchema.optional(), audioBed: audioBedSchema.optional(),
  placard: z.enum(["always", "start", "never"]), fit: z.enum(["fit", "fill"]).optional(),
  loop: z.boolean().optional(), muted: z.boolean().optional(), volume: z.number().min(0).max(100).optional(),
});
const blockSchema = z.object({ id: z.string(), channelId: z.string(), startsAt: z.iso.datetime(), endsAt: z.iso.datetime(), title: z.string(), source: z.enum(["playlist", "media", "segments"]) });
const channelSchema = z.object({ id: z.string(), number: z.number().int().positive(), name: z.string(), callsign: z.string(), accent: z.string(), enabled: z.boolean(), fit: fitSchema.optional(), standbyMessage: z.string().optional() });
export const presentationSchema = z.object({
  assetRevision: z.string().min(1).optional(),
  ...scrollSchema.partial().shape,
  ...bannerSchema.partial().shape,
  fit: fitSchema.optional(),
  revision: z.object({ id: z.string(), digest: z.string(), generatedAt: z.iso.datetime(), timezone: z.string(), stale: z.boolean(), guideDensity: z.string().optional() }),
  channels: z.array(channelSchema), blocks: z.array(blockSchema), occurrences: z.array(occurrenceSchema),
  bridge: z.object({ protocolVersion: z.string(), state: z.enum(["online", "offline", "stale"]) }),
  theme: z.enum(["nebula", "gallery", "noir"]),
  skin: z.string().optional(),
  uiScale: z.enum(["auto", "compact", "normal", "large", "extra-large"]).optional(),
  gallery: z.boolean().optional(),
  seekPolicy: seekSchema.optional(),
});
export type Presentation = z.infer<typeof presentationSchema>;
export type Channel = Presentation["channels"][number];
export type Occurrence = Presentation["occurrences"][number];
export type OccurrenceMedia = Occurrence["media"];
export type OccurrenceBed = z.infer<typeof audioBedSchema>;

export interface PresentationSource {
  read(): Promise<unknown>;
}

export class PresentationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PresentationError";
  }
}

export async function loadPresentation(source: PresentationSource): Promise<Presentation> {
  let payload: unknown;
  try {
    payload = await source.read();
  } catch (error) {
    if (error instanceof PresentationError) throw error;
    throw new PresentationError("The Cable guide could not be reached.");
  }
  const result = presentationSchema.safeParse(payload);
  if (!result.success) throw new PresentationError("The Cable guide returned an invalid presentation.");
  return result.data;
}

export const presentationFixture: Presentation = { revision: { id: "revision-demo", digest: "sha256:demo-revision", generatedAt: "2026-08-27T17:00:00.000Z", timezone: "UTC", stale: false }, bridge: { protocolVersion: "2", state: "online" }, theme: "nebula", channels: [{ id: "channel-1", number: 1, name: "Main", callsign: "MAIN", accent: "#5eead4", enabled: true }, { id: "channel-2", number: 2, name: "Gallery", callsign: "GALL", accent: "#7dd3fc", enabled: true }], blocks: [{ id: "block-1", channelId: "channel-1", startsAt: "2026-08-27T18:00:00.000Z", endsAt: "2026-08-27T19:00:00.000Z", title: "Signal / Sea", source: "media" }, { id: "block-2", channelId: "channel-2", startsAt: "2026-08-27T18:30:00.000Z", endsAt: "2026-08-27T19:30:00.000Z", title: "Night archive", source: "playlist" }], occurrences: [{ id: "program-1", blockId: "block-1", channelId: "channel-1", startsAt: "2026-08-27T18:00:00.000Z", endsAt: "2026-08-27T19:00:00.000Z", title: "Signal / Sea", subtitle: "A visual interlude", media: { kind: "video", mediaId: "media-signal-sea", mime: "video/mp4" }, placard: "start" }, { id: "program-2", blockId: "block-2", channelId: "channel-2", startsAt: "2026-08-27T18:30:00.000Z", endsAt: "2026-08-27T19:30:00.000Z", title: "Night archive", media: { kind: "image", mediaId: "media-night-archive", mime: "image/png" }, placard: "always" }] };
