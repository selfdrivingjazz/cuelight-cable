import { z } from "zod";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Grant } from "./access.ts";
import { overridesSchema, skinId } from "./shared/manifest.ts";
import { cableState, screenChoice } from "./shared/tuning.ts";
import * as schema from "./schemas.ts";
import { assetRequest } from "./assets.ts";
import { playlistSlot } from "./domain.ts";

const { id, version, items, page, deploymentBody, channelBody, blockBody, programBody,
  deploymentView, channelView, blockView, programView, mediaView, playlistView } = schema;
const cursor = z.string().max(4096).optional();
const playlistQuery = z.strictObject({ cursor });
const mediaQuery = playlistQuery.extend({ kind: z.enum(["file", "web"]).optional(), search: z.string().max(500).optional() });
const thumbQuery = z.strictObject({ v: z.string().optional() });
const blocksQuery = z.strictObject({ authored: z.enum(["0", "1"]).optional() });
const appOnly = "Screen app token only";
const protocol = "Delegated to Cuelight with the screen app token";
const passthrough = z.looseObject({});
const editor = { auth: "editor" } as const;
const app = { auth: "app", native: appOnly } as const;
const read = { etag: true } as const;
const create = { ...editor, ...read, status: 201 } as const;
const update = { ...editor, ...read, match: true } as const;
const remove = { ...editor, match: true, status: 204 } as const;
const screenView = z.object({ nodeId: z.uuid(), version: z.int().nonnegative(), settings: overridesSchema });
const screenPath = "/api/deployments/:id/screens/:nodeId";
const screenApp = "/api/deployments/:id/screen";
const launch = z.strictObject({ boot: z.int().positive() });
const screenQuery = z.strictObject({ node: z.string().trim().min(1).max(200).describe("Exact screen name or node ID") });
const tuneRequest = screenQuery.extend({
  channel: z.union([z.int().min(1).max(9999), z.string().trim().min(1).max(100)]).optional(),
  direction: z.enum(["up", "down", "guide"]).optional(),
}).refine(input => (input.channel === undefined) !== (input.direction === undefined));
export const screenStatus = z.object({ node: z.string(), nodeId: z.uuid(), confirmed: z.boolean(),
  state: z.enum(["guide", "playing", "opening", "error", "unknown", "not_assigned", "unsupported", "pending"]),
  channel: cableState.shape.channel, program: cableState.shape.program, programId: cableState.shape.programId,
  mediaId: cableState.shape.mediaId, resumeLabel: cableState.shape.resumeLabel,
  lineupReady: cableState.shape.lineupReady, message: z.string().optional() });
const lineupPath = "/api/channels/:id/lineup";
const lineupSource = z.strictObject({ mediaId: z.uuid(), title: id.max(100).optional() });
const lineupOrder = z.strictObject({ order: z.array(z.uuid()).min(1).max(100) });
const lineupView = z.looseObject({ channelId: id, version, name: id, number: z.int(), rotationStartsAt: z.string().nullable().optional(),
  lineup: z.array(z.object({ id, mediaId: id.optional(), playlistId: id.optional(), slot: playlistSlot.optional(), title: z.string(), minutes: z.number() })).optional() });
export type Route = {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string; auth?: "editor" | "app" | "mcp" | "viewer"; native?: string;
  body?: z.ZodType; query?: z.ZodObject; result?: z.ZodType | "binary";
  match?: boolean; etag?: boolean; status?: number;
};

// Hono registers exactly these paths and methods. Native entries require a
// reason. A route may expose several smaller, policy-specific MCP actions.
export const routes = {
  mcp: { method: "POST", path: "/mcp", auth: "mcp", body: passthrough, result: passthrough },
  extender: { ...editor, method: "GET", path: "/api/channels/:id/extender", native: "Local schedule automation",
    result: z.object({ version, recurring: z.boolean(), template: passthrough.optional(), ownedVersions: z.record(z.string(), version) }) },
  openapi: { method: "GET", path: "/api/openapi.json", native: "API discovery", result: passthrough },
  health: { method: "GET", path: "/api/health", native: "Process liveness", result: z.object({ ok: z.boolean() }) },
  config: { method: "GET", path: "/api/config", native: "Editor connection configuration", result: z.object({ publicUrl: id, cuelightApi: id }) },
  status: { method: "GET", path: "/api/cuelight/status", native: "Editor operator scopes", result: z.object({ reachable: z.boolean(), scopes: z.array(id), canWriteMedia: z.boolean(), error: z.string().optional() }) },
  appContent: { ...app, method: "GET", path: "/api/v1/app/media/:id/content", native: protocol, result: "binary" },
  appThumbnail: { ...app, method: "GET", path: "/api/v1/app/media/:id/thumbnail", native: protocol, result: "binary" },
  appEvents: { ...app, method: "GET", path: "/api/v1/app/remote/events", native: protocol, result: passthrough },
  appControls: { ...app, method: "POST", path: "/api/v1/app/remote/controls", native: protocol, body: passthrough, status: 204 },
  appTuning: { ...app, method: "POST", path: "/api/v1/app/remote/tuning", native: protocol, body: passthrough, result: passthrough },
  appSignals: { ...app, method: "POST", path: "/api/v1/app/signals:exchange", native: protocol, body: passthrough, result: passthrough },
  appSequence: { ...app, method: "GET", path: "/api/v1/app/signals:sequence", result: z.object({ seq: z.int().positive(), choiceRevision: z.int().positive().optional() }) },
  appChoice: { ...app, method: "POST", path: "/api/v1/app/choice", native: protocol,
    body: z.strictObject({ expectedChoiceRevision: z.int().positive() }), result: z.object({ choiceRevision: z.int().positive() }) },
  appRenew: { ...app, method: "POST", path: "/api/v1/app/token:renew", native: protocol, result: passthrough },
  appAssets: { ...app, method: "POST", path: "/api/deployments/:id/assets", body: assetRequest, status: 204 },
  appStart: { ...app, method: "POST", path: `${screenApp}/resume`, body: launch, result: screenChoice },
  appRemember: { ...app, method: "PUT", path: `${screenApp}/resume`, status: 204,
    body: launch.extend({ ...screenChoice.shape, seq: z.int().positive() }) },
  appScreen: { ...app, ...read, method: "GET", path: screenApp, result: overridesSchema },
  appScreenSet: { ...app, ...read, method: "PUT", path: screenApp, match: false, body: overridesSchema, status: 204 },
  skins: { method: "GET", path: "/api/skins", result: items(z.object({ id: skinId, name: id })) },
  media: { method: "GET", path: "/api/cuelight/media", query: mediaQuery, result: page(mediaView) },
  media_get: { method: "GET", path: "/api/cuelight/media/:id", result: mediaView },
  playlists: { method: "GET", path: "/api/cuelight/playlists", query: playlistQuery, result: page(playlistView) },
  playlist_get: { method: "GET", path: "/api/cuelight/playlists/:id", result: playlistView },
  thumbnail: { method: "GET", path: "/api/media/:id/thumbnail", query: thumbQuery, result: "binary" },
  deployments: { method: "GET", path: "/api/deployments", result: items(deploymentView) },
  deployment_create: { ...create, method: "POST", path: "/api/deployments", body: deploymentBody, result: deploymentView },
  deployment_get: { ...read, method: "GET", path: "/api/deployments/:id", result: deploymentView },
  deployment_update: { ...update, method: "PATCH", path: "/api/deployments/:id", body: deploymentBody, result: deploymentView },
  deployment_delete: { ...remove, method: "DELETE", path: "/api/deployments/:id" },
  tune: { ...editor, method: "POST", path: "/api/deployments/:id/tune", body: tuneRequest, result: screenStatus },
  now_playing: { ...editor, method: "GET", path: "/api/deployments/:id/now-playing", query: screenQuery, result: screenStatus },
  screen_get: { ...editor, ...read, method: "GET", path: screenPath, result: screenView },
  screen_update: { ...update, method: "PUT", path: screenPath, body: overridesSchema, result: screenView },
  presentation: { method: "GET", path: "/api/deployments/:id/presentation", query: z.strictObject({}), result: z.union([schema.presentationView, schema.slicedView]) },
  viewerPresentation: { method: "GET", path: "/api/deployments/:id/viewer-presentation", auth: "viewer", native: "Deployment-scoped loopback viewer only", query: z.strictObject({}), result: schema.presentationView },
  guide_publish: { ...editor, method: "POST", path: "/api/deployments/:id/cuelight-media", result: z.object({ deployment: deploymentView, media: mediaView }) },
  channels: { method: "GET", path: "/api/deployments/:id/channels", result: items(channelView) },
  channel_create: { ...create, method: "POST", path: "/api/deployments/:id/channels", body: channelBody, result: channelView },
  channel_get: { ...read, method: "GET", path: "/api/channels/:id", result: channelView },
  channel_update: { ...update, method: "PATCH", path: "/api/channels/:id", body: channelBody, result: channelView },
  channel_delete: { ...remove, method: "DELETE", path: "/api/channels/:id" },
  lineup_get: { ...read, method: "GET", path: lineupPath, result: lineupView },
  lineup_add: { ...update, method: "POST", path: lineupPath, body: lineupSource, result: lineupView },
  lineup_reorder: { ...update, method: "PUT", path: lineupPath, body: lineupOrder, result: lineupView },
  lineup_remove: { ...update, method: "DELETE", path: `${lineupPath}/:itemId`, result: lineupView },
  blocks: { method: "GET", path: "/api/channels/:id/blocks", query: blocksQuery, result: items(blockView) },
  block_create: { ...create, method: "POST", path: "/api/channels/:id/blocks", body: blockBody, result: blockView },
  block_get: { ...read, method: "GET", path: "/api/blocks/:id", result: blockView },
  block_update: { ...update, method: "PATCH", path: "/api/blocks/:id", body: blockBody, result: blockView },
  block_delete: { ...remove, method: "DELETE", path: "/api/blocks/:id" },
  programs: { method: "GET", path: "/api/channels/:id/programs", result: items(programView) },
  program_create: { ...create, method: "POST", path: "/api/channels/:id/programs", body: programBody, result: programView },
  program_get: { ...read, method: "GET", path: "/api/programs/:id", result: programView },
  program_update: { ...update, method: "PATCH", path: "/api/programs/:id", body: programBody, result: programView },
  program_delete: { ...remove, method: "DELETE", path: "/api/programs/:id" },
} as const satisfies Record<string, Route>;
export type RouteName = keyof typeof routes;
export const routeNames = Object.keys(routes) as RouteName[];

const empty = z.strictObject({});
const channelId = z.uuid();
const range = z.int().min(1).max(9999);
const name = id.max(100);
const fields = { ...schema.channel.omit({ enabled: true, standby: true }).shape, name, number: range.optional(),
  callsign: z.string().trim().max(16).optional(), description: z.string().trim().max(500).optional() };
const target = { channelId, version: version.describe("Current channel version from channels") };
const list = { offset: z.int().nonnegative().optional(), limit: z.int().min(1).max(50).optional() };
const byChannel = z.strictObject({ channelId, ...list });
const nodeId = z.uuid();
const mediaId = z.uuid();
const blockId = z.uuid();
const programId = z.uuid();
type Scope = Grant["scopes"][number];
type Effect = "read" | "create" | "update" | "delete" | "publish" | "tune";
function operation<T extends z.ZodObject>(route: RouteName, scope: Scope, effect: Effect, description: string, input: T, role: "member" | "organizer" = "member") {
  return { route, scope, effect, description, input, role };
}
export const operations = {
  prepare_editor_playlist: operation("mcp", "editor_prepare", "update", "Find this channel’s playlists or convert its media schedule to a playlist.", z.strictObject({ channelId })),
  tune: operation("tune", "tune", "tune", "Tune one screen. Give either channel (number or exact name) or direction (up, down, guide). Ends any override and replaces non-Cable content. Only confirmed=true verifies the change.", tuneRequest),
  now_playing: operation("now_playing", "tune", "read", "Read the screen’s current Cable channel and program or guide state.", screenQuery),
  channels: operation("channels", "read", "read", "List numbers, now and next. Pass nextOffset as offset for more. Pass channelId to see the ordered lineup and item IDs.", z.strictObject({ channelId: channelId.optional(), ...list })),
  channel_get: operation("channel_get", "read", "read", "Read channel settings and version.", z.strictObject({ channelId })),
  channel_create: operation("channel_create", "channels", "create", "Create an empty channel. Omit number to take the first free slot (default 2–99).", z.strictObject({ ...fields, first: range.optional(), last: range.optional(), standby: z.boolean().optional() })),
  channel_update: operation("channel_update", "channels", "update", "Change channel details, picture background or audio bed. Omitted settings stay unchanged.", z.strictObject({ ...target, ...fields, name: name.optional() })),
  channel_standby: operation("channel_update", "delete", "delete", "Set or clear standby on your channel.", z.strictObject({ ...target, standby: z.boolean() })),
  lineup_get: operation("lineup_get", "read", "read", "Read a channel’s version, repeating items and next available slot.", z.strictObject({ channelId })),
  lineup_add: operation("lineup_add", "lineup", "create", "Add a mediaId or public HTTPS webUrl to the repeating half-hour schedule. Use an embed URL for pages. A warning means the site blocked the import check, not that playback succeeded.", lineupSource.partial().extend({ ...target, webUrl: z.url({ protocol: /^https$/ }).max(2048).optional() })),
  lineup_reorder: operation("lineup_reorder", "lineup", "update", "Restart at this half-hour boundary. Include each item ID exactly once. Bookings take priority.", lineupOrder.extend(target)),
  lineup_remove: operation("lineup_remove", "delete", "delete", "Remove one of your repeating items. Removing the last stops the rotation.", z.strictObject({ ...target, itemId: z.uuid() })),
  channel_retire: operation("channel_update", "delete", "delete", "Hide a channel from the guide. Pass restore=true to bring it back.", z.strictObject({ ...target, restore: z.boolean().optional() })),
  channel_delete: operation("channel_delete", "delete", "delete", "Permanently delete one retired channel and its schedule.", z.strictObject(target)),
  channel_audit: operation("channels", "audit", "read", "Review the last 100 changes in this deployment or on one channel.", z.strictObject({ channelId: channelId.optional() }), "organizer"),
  skins: operation("skins", "read", "read", "List installed skin IDs and names.", empty),
  deployments: operation("deployments", "read", "read", "List the deployment available to this grant.", empty),
  deployment_get: operation("deployment_get", "read", "read", "Read deployment settings, guide URL and version.", empty),
  deployment_create: operation("deployment_create", "deployments", "create", "Create a deployment. Access to it requires a separate grant.", schema.deployment.strict(), "organizer"),
  deployment_update: operation("deployment_update", "appearance", "update", "Change guide settings. Choose an installed skin from skins. Only organizers can replace bumper pools.", schema.deployment.partial().extend({ version }).strict()),
  deployment_delete: operation("deployment_delete", "deployments", "delete", "Delete the empty deployment identified by this grant.", z.strictObject({ deploymentId: z.uuid(), version }), "organizer"),
  presentation: operation("presentation", "read", "read", "Read on-air cuts for one channel. Pass nextFrom as from to continue.", z.strictObject({ channelId, from: z.iso.datetime({ offset: true }).optional(), limit: list.limit })),
  guide_publish: operation("guide_publish", "publish", "publish", "Publish this guide as a Cuelight app media item. Does not assign a screen.", empty, "organizer"),
  screen_get: operation("screen_get", "screens", "read", "Read one screen’s overrides and version for this guide.", z.strictObject({ nodeId })),
  screen_update: operation("screen_update", "screens", "update", "Replace this screen’s guide overrides. Use {} to inherit deployment settings.", z.strictObject({ nodeId, version: screenView.shape.version, settings: overridesSchema })),
  media: operation("media", "library", "read", "Search the Cuelight media picker.", mediaQuery),
  media_get: operation("media_get", "library", "read", "Read picker details for one media item.", z.strictObject({ mediaId })),
  thumbnail: operation("thumbnail", "library", "read", "Read a file’s JPEG poster as base64 (up to 256 KiB). Web captures are unavailable.", z.strictObject({ mediaId })),
  playlists: operation("playlists", "library", "read", "List playlists in the Cuelight picker.", playlistQuery),
  playlist_get: operation("playlist_get", "library", "read", "Read playlist items in playback order.", z.strictObject({ playlistId: z.uuid(), ...list })),
  blocks: operation("blocks", "read", "read", "List bookings and repeating slots. Set authored=1 for editable bookings only.", byChannel.extend(blocksQuery.shape)),
  block_get: operation("block_get", "read", "read", "Read one authored booking and version.", z.strictObject({ blockId })),
  block_create: operation("block_create", "schedule", "create", "Book a time window with segments, mediaId or playlistId.", z.strictObject({ channelId, block: schema.blockTool })),
  block_update: operation("block_update", "schedule", "update", "Replace one authored booking, including all segments.", z.strictObject({ blockId, version, block: schema.blockTool })),
  block_delete: operation("block_delete", "delete", "delete", "Delete one authored booking.", z.strictObject({ blockId, version })),
  programs: operation("programs", "read", "read", "List standalone program entries on a channel.", byChannel),
  program_get: operation("program_get", "read", "read", "Read one program entry and version.", z.strictObject({ programId })),
  program_create: operation("program_create", "schedule", "create", "Create a program entry. Use a block for playback.", z.strictObject({ channelId, program: schema.programTool })),
  program_update: operation("program_update", "schedule", "update", "Replace one program entry.", z.strictObject({ programId, version, program: schema.programTool })),
  program_delete: operation("program_delete", "delete", "delete", "Delete one program entry.", z.strictObject({ programId, version })),
};
export type Operation = keyof typeof operations;
export type Args<K extends Operation> = z.output<(typeof operations)[K]["input"]>;
export const names = Object.keys(operations) as Operation[];
export const kioskOperations: readonly Operation[] = ["channels", "channel_create", "lineup_add", "lineup_reorder", "tune", "now_playing"];
export const tools: Tool[] = names.map(name => {
  const { description, input, role, effect } = operations[name];
  return { name, description, inputSchema: z.toJSONSchema(input, { io: "input" }) as Tool["inputSchema"],
    _meta: { "mcp/role": role, ...(kioskOperations.includes(name) && { "mcp/kiosk": true }) }, annotations: { readOnlyHint: effect === "read", destructiveHint: effect === "delete" || effect === "tune",
      idempotentHint: effect !== "create" && effect !== "publish" && effect !== "tune" } };
});
