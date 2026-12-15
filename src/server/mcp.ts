import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import ipaddr from "ipaddr.js";
import { z } from "zod";
import { actorFor, authenticates, Denied, type Access, type Actor, type Grant } from "./access.ts";
import type { CuelightCatalog } from "./cuelight.ts";
import { ConflictError, NotFoundError, parseChannelInput, ValidationError, type Channel } from "./domain.ts";
import { compileListings, playableMedia, type PresentationProgram } from "./presentation.ts";
import { cycleStart, halfHour, rotationFor, rotationStart, type LineupItem } from "./rotation.ts";
import type { Store } from "./store.ts";

const number = z.int().min(1).max(9999);
const name = z.string().trim().min(1).max(100);
const fields = { name, number: number.optional(), callsign: z.string().trim().max(16).optional(), description: z.string().trim().max(500).optional() };
const target = { channelId: z.uuid(), version: z.int().positive().describe("Current channel version from channels") };
const operations = {
  channels: ["read", "List numbers, now and next. Pass channelId to see the ordered lineup and item IDs.", z.strictObject({ channelId: z.uuid().optional() })],
  channel_create: ["channels", "Create an empty channel. Omit number to take the first free slot (default 2–99).", z.strictObject({ ...fields, first: number.optional(), last: number.optional() })],
  channel_update: ["channels", "Rename, renumber or change a channel’s callsign or description.", z.strictObject({ ...target, ...fields, name: name.optional() })],
  lineup_add: ["lineup", "Add a media ID or import a public HTTPS video or page with webUrl for the repeating half-hour schedule.", z.strictObject({ ...target, mediaId: z.uuid().optional(), webUrl: z.url({ protocol: /^https$/ }).max(2048).optional(), title: name.optional() })],
  lineup_reorder: ["lineup", "Restart the lineup immediately from this half-hour boundary. Include each item ID exactly once. Bookings still take priority.", z.strictObject({ ...target, order: z.array(z.uuid()).min(1).max(100) })],
  channel_retire: ["delete", "Hide a channel from the guide. Pass restore=true to bring it back.", z.strictObject({ ...target, restore: z.boolean().optional() })],
  channel_delete: ["delete", "Permanently delete one retired channel and its schedule.", z.strictObject(target)],
  channel_audit: ["audit", "Review recent channel changes as an organizer.", z.strictObject({ channelId: z.uuid().optional() })],
} as const;

type Operation = keyof typeof operations;
type Context = { store: Store; catalog: CuelightCatalog; importMedia?: Access["importMedia"]; signal: AbortSignal };
function toolsFor(grant: Grant, deploymentName: string): Tool[] {
  return (Object.keys(operations) as Operation[]).flatMap(op => {
    const [scope, description, schema] = operations[op];
    if (!grant.scopes.includes(scope) || (scope === "audit" && grant.maxRole !== "organizer")) return [];
    const read = scope === "read" || scope === "audit";
    return [{ name: op, description: `${deploymentName} channel (a TV-guide channel shown on Cuelight screens), not a Discord channel or a screen. ${description}`,
      inputSchema: z.toJSONSchema(schema, { io: "input" }) as Tool["inputSchema"],
      ...(scope === "audit" && { _meta: { "mcp/role": "organizer" } }),
      annotations: { readOnlyHint: read, destructiveHint: scope === "delete", idempotentHint: read || op !== "lineup_add" && op !== "channel_create" } }];
  });
}

async function summaries({ store, catalog }: Context, deployment: string, selected: Channel[], detail: boolean) {
  const now = Date.now();
  const rows = selected.map(channel => {
    const { id, name, number, enabled, version } = channel;
    const rotation = detail && channel.recurring ? rotationFor(store, channel) : undefined;
    return { channelId: id, name, number, version, retired: !enabled,
      ...(detail && { callsign: channel.callsign, description: channel.description,
        rotationStartsAt: enabled && rotation ? rotationStart(rotation, store.listBlocks(id), now) : null,
        lineup: rotation?.items.map(({ id, title, mediaId, slots }) => ({ id, title, mediaId, minutes: slots * 30 })) ?? [] }) };
  });
  const { occurrences } = await compileListings(store, catalog, store.deployment(deployment),
    selected.filter(c => c.enabled), now, now + 49 * 3600_000, 2);
  const byChannel = Map.groupBy(occurrences, item => item.channelId);
  const show = (item?: PresentationProgram) => item ? { title: item.title, startsAt: item.startsAt, endsAt: item.endsAt } : null;
  return rows.map(row => {
    const [first, second] = byChannel.get(row.channelId) ?? [];
    const current = first && Date.parse(first.startsAt) <= now;
    return { ...row, now: current ? show(first) : null, next: show(current ? second : first) };
  });
}

async function publicPage(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port || !url.hostname.includes(".")) throw new Denied();
  const addresses = await lookup(url.hostname, { all: true });
  if (!addresses.length || addresses.some(({ address }) => ipaddr.process(address).range() !== "unicast")) throw new Denied();
}

async function itemFor({ catalog, importMedia, signal }: Context, input: z.output<typeof operations.lineup_add[2]>, actor: Actor): Promise<LineupItem> {
  if (!!input.mediaId === !!input.webUrl) throw new ValidationError("mediaId", "provide one mediaId or webUrl");
  let id = input.mediaId;
  if (input.webUrl) {
    if (!importMedia) throw new ValidationError("webUrl", "URL imports are disabled. Provide a mediaId.");
    try { id = await importMedia(actor, input.webUrl, signal); }
    catch { throw new ValidationError("webUrl", "Cuelight could not import this URL."); }
  }
  const media = await catalog.media(id!);
  if (!media || !playableMedia(media) || media.appAccess) throw new ValidationError("mediaId", "choose a playable file or ordinary web page");
  if (media.kind === "web") await publicPage(media.url!);
  const duration = media.durationSeconds ?? 1800;
  if (duration < 5 || duration > 86400) throw new ValidationError("mediaId", "duration must be between 5 seconds and 24 hours");
  return { id: randomUUID(), title: input.title ?? media.title.slice(0, 100), mediaId: media.id, slots: Math.ceil(duration / 1800), author: actor.id };
}

function audit(store: Store, actor: Actor | undefined, deployment: string, operation: string, outcome: string, before?: Channel, after?: Channel, attempted?: Record<string, unknown>) {
  if (before && outcome === "ok") {
    store.db.prepare("INSERT INTO channel_revisions VALUES (?, ?, ?)").run(before.id, before.version,
      JSON.stringify({ ...before, rotation: rotationFor(store, before) }));
  }
  const resource = attempted && target.channelId.safeParse(attempted.channelId).data;
  const version = attempted && target.version.safeParse(attempted.version).data;
  store.db.prepare(`INSERT INTO cable_audit(at,actor,origin,operation,deployment,resource,previous_version,version,outcome,correlation,attempted_version)
    VALUES (unixepoch(),?,?,?,?,?,?,?,?,?,?)`).run(actor?.id ?? null, actor?.via ?? "unverified", operation, deployment,
    after?.id ?? before?.id ?? resource ?? null, before?.version ?? null, after?.version ?? null,
    outcome, actor?.correlation ?? randomUUID(), version ?? null);
}

const targetSchema = z.object(target);
function checkTarget(store: Store, deployment: string, input: z.output<typeof targetSchema>) {
  const channel = store.channel(input.channelId);
  if (channel.deploymentId !== deployment) throw new NotFoundError("channel");
  if (channel.version !== input.version) throw new ConflictError("Channel changed. Read channels again.");
  return channel;
}

async function execute(ctx: Context, grant: Grant, actor: Actor, op: Operation, args: unknown) {
  const { store } = ctx;
  const { deployment } = grant;
  const { db } = store;
  if (op === "channel_audit") {
    if (!actor.organizer) throw new Denied();
    const { channelId } = operations[op][2].parse(args);
    return { events: db.prepare(`SELECT at,actor,origin,operation,resource,previous_version,version,attempted_version,outcome,correlation FROM cable_audit
      WHERE deployment = ? AND (? IS NULL OR resource = ?) ORDER BY id DESC LIMIT 100`).all(deployment, channelId ?? null, channelId ?? null) };
  }
  if (op === "channels") {
    const { channelId } = operations[op][2].parse(args);
    const channels = store.listChannels(deployment).filter(c => !channelId || c.id === channelId);
    return { channels: await summaries(ctx, deployment, channels, !!channelId) };
  }
  const input = op === "channel_create" ? undefined : targetSchema.parse(args);
  let added: LineupItem | undefined;
  if (op === "lineup_add") {
    const channel = checkTarget(store, deployment, input!);
    if ((rotationFor(store, channel)?.items.length ?? 0) >= 100) throw new ConflictError("The lineup is full");
    added = await itemFor(ctx, operations[op][2].parse(args), actor);
    ctx.signal.throwIfAborted();
  }
  const result = store.transaction(() => {
    const before = input && checkTarget(store, deployment, input);
    const channels = store.listChannels(deployment);
    function uniqueName(value: string) {
      const key = (name: string) => name.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
      const existing = channels.find(c => c.id !== before?.id && key(c.name) === key(value));
      if (existing) throw new ConflictError(`Channel already exists at number ${existing.number}`);
    }
    if (!before) {
      const { first = 2, last = 99, ...fields } = operations.channel_create[2].parse(args);
      uniqueName(fields.name);
      if (!fields.number) {
        const used = new Set(channels.map(c => c.number));
        let slot = first;
        while (slot <= last && used.has(slot)) slot++;
        if (slot > last) throw new ConflictError("No free channel in that range");
        fields.number = slot;
      }
      const created = store.createChannel(deployment, parseChannelInput(fields));
      db.prepare("UPDATE channels SET created_by = ?, created_via = ? WHERE id = ?").run(JSON.stringify({ id: actor.id, name: actor.name }), actor.via, created.id);
      audit(store, actor, deployment, op, "ok", undefined, created);
      return created;
    }
    const { id, version } = before;
    const rotation = rotationFor(store, before);
    let updated = before;
    if (op === "channel_delete" || op === "channel_retire") {
      const row = db.prepare("SELECT json_extract(created_by, '$.id') owner FROM channels WHERE id = ?").get(id)!;
      if (!actor.organizer && row.owner !== actor.id) throw new Denied();
      if (!actor.organizer && db.prepare(`SELECT 1 FROM cable_audit WHERE actor = ? AND at > unixepoch()-60
          AND operation IN ('channel_delete','channel_retire') AND outcome = 'ok' LIMIT 1 OFFSET 4`).get(actor.id)) throw new Denied();
      if (op === "channel_delete") {
        operations[op][2].parse(args);
        if (before.enabled) throw new ConflictError("Retire the channel before deleting it");
        if (!actor.organizer && (rotation?.items.some(item => item.author !== actor.id) || db.prepare(`SELECT 1 FROM blocks WHERE channel_id = ?
          UNION ALL SELECT 1 FROM program_entries WHERE channel_id = ? LIMIT 1`).get(id, id))) throw new Denied();
        audit(store, actor, deployment, op, "ok", before);
        store.deleteChannel(id, version);
        return { deleted: id };
      }
      const { restore = false } = operations[op][2].parse(args);
      updated = { ...before, enabled: restore };
    } else if (op === "channel_update") {
      const { channelId, version: _, ...changes } = operations[op][2].parse(args);
      if (!Object.keys(changes).length) throw new ValidationError("channel", "provide a change");
      if (changes.name) uniqueName(changes.name);
      updated = { ...before, ...changes };
    } else {
      const items = rotation?.items ?? [];
      let ordered: LineupItem[];
      if (added) ordered = [...items, added];
      else {
        const { order } = operations.lineup_reorder[2].parse(args);
        const byId = new Map(items.map(item => [item.id, item]));
        if (new Set(order).size !== items.length || order.length !== items.length || order.some(id => !byId.has(id))) throw new ValidationError("order", "include each item exactly once");
        ordered = order.map(id => byId.get(id)!);
      }
      const now = Date.now();
      const anchor = added && rotation ? cycleStart(rotation, now) : Math.floor(now / halfHour) * halfHour;
      updated = { ...before, standby: false };
      const after = store.updateChannel(id, version, updated);
      audit(store, actor, deployment, op, "ok", before, after);
      db.prepare("UPDATE channels SET rotation = ? WHERE id = ?").run(JSON.stringify({ anchor, items: ordered }), id);
      return store.channel(id);
    }
    const after = store.updateChannel(id, version, updated);
    audit(store, actor, deployment, op, "ok", before, after);
    return after;
  });
  if ("deleted" in result) return result;
  // A catalog failure after commit must not turn a successful mutation into a
  // retry or a second, contradictory audit row.
  try { return (await summaries(ctx, deployment, [result], true))[0]!; }
  catch { return { channelId: result.id, name: result.name, number: result.number, version: result.version, listingsUnavailable: true }; }
}

export async function mcpRequest(request: Request, access: Access, ctx: Context): Promise<Response> {
  const grant = access.grants.find(g => authenticates(request.headers.get("Authorization") ?? undefined, g.sha256));
  if (!grant) return new Response(null, { status: 401 });
  const tools = toolsFor(grant, ctx.store.deployment(grant.deployment).name);
  const server = new Server({ name: "cuelight-cable", version: "0.3.6" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const op = params.name;
    const args = params.arguments ?? {};
    let actor: Actor | undefined;
    try {
      if (!tools.some(tool => tool.name === op)) throw new Denied();
      actor = actorFor(ctx.store, grant, request.headers.get("X-MCP-Delegation") ?? undefined, op, args);
      const data = await execute(ctx, grant, actor, op as Operation, args);
      return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    } catch (error) {
      audit(ctx.store, actor, grant.deployment, Object.hasOwn(operations, op) ? op : "unknown",
        !actor || error instanceof Denied ? "denied" : "failed", undefined, undefined, args);
      const text = error instanceof Denied ? "Permission denied" : error instanceof ValidationError || error instanceof ConflictError || error instanceof NotFoundError
        ? error.message : error instanceof z.ZodError ? "Invalid channel arguments" : "Channel request failed";
      return { isError: true, content: [{ type: "text", text }] };
    }
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: 65536 });
  await server.connect(transport);
  try { return await transport.handleRequest(request); }
  finally { await server.close(); }
}
