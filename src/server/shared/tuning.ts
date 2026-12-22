import { z } from "zod";
import type { components } from "../../cuelight-api.d.ts";

export const tuneType = "cable.tune.v1";
const channelId = z.string().min(1).max(80);
const direction = z.enum(["Guide", "ChannelUp", "ChannelDown"]);
export const tunePayload = z.union([
  z.strictObject({ key: direction }),
  z.strictObject({ key: z.string().regex(/^ChannelNumber:[1-9][0-9]{0,3}$/), channelId }),
]);
// A phone restoring the guide has a key, not the lineup's channel UUID.
// Keep this separate from the pinned channel required for Cable MCP tunes.
export const remoteTunePayload = z.strictObject({
  key: z.union([direction, z.string().regex(/^ChannelNumber:[0-9]{1,3}$/)]),
});
const picture = z.strictObject({
  state: z.enum(["guide", "opening", "playing", "error"]),
  channel: z.strictObject({ id: channelId, number: z.int().min(1).max(9999), name: z.string().min(1).max(512) }).optional(),
  program: z.string().max(2048).optional(),
});
export const cableState = picture.extend({
  lineupReady: z.literal(true).optional(),
  programId: z.string().min(1).max(128).optional(),
  mediaId: z.string().min(1).max(80).optional(),
  resumeLabel: z.string().min(1).max(512).optional(),
});
export type CableState = z.infer<typeof cableState>;
export type SignalAck = components["schemas"]["SignalAck"];
export type SignalExchange = components["schemas"]["SignalExchange"];
export type SignalPage = components["schemas"]["SignalPage"];

// Oldest first. A bounded snapshot travels with every choice so even an
// out-of-order save retains the preceding resolutions.
export const ledgerLimit = 32;
const resolution = z.strictObject({
  id: z.string().min(1).max(64), result: z.enum(["accepted", "ignored", "unsupported", "failed"]),
  channelId: z.uuid().nullable(), causal: z.boolean(), at: z.int().nonnegative(),
});
export const screenChoice = z.strictObject({ channelId: z.uuid().nullable(), ledger: z.array(resolution).max(ledgerLimit) });
export type ScreenChoice = z.infer<typeof screenChoice>;

// Both protocols count UTF-8 bytes. Keep JSON escapes within the state
// budget too, even for a title made entirely of control characters.
export function boundedTitle(value: string, bytes: number) {
  value = value.toWellFormed().replace(/[\x00-\x1f]/g, " ");
  if (value.length * 3 <= bytes) return value;
  const { read } = new TextEncoder().encodeInto(value, new Uint8Array(bytes));
  return value.slice(0, read);
}

// The first resolution is immutable, even if another input wins before playback.
export function accepted(id: string, channelId?: string): SignalAck {
  return { id, result: "accepted", status: channelId ? { channelId } : { guide: true } };
}

// Control 0.5.2 and guides already open during the upgrade.
export const legacyReport = picture.extend({
  ack: z.string().max(64).optional(), ackChannelId: channelId.optional(), rejected: z.boolean().optional(),
});
export type LegacyReport = z.infer<typeof legacyReport>;
export type LegacyCommand = { id: string; expiresAt: string; key: string; channelId?: string };
