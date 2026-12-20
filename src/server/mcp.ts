import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { actorFor, authenticates, Denied, type Access, type Actor, type Grant } from "./access.ts";
import { kioskOperations, operations, tools, type Operation, type Args } from "./contract.ts";
import { ConflictError, NotFoundError, OverlapError, parseChannelInput, ValidationError, type Channel } from "./domain.ts";
import { compileListings, type PresentationProgram } from "./presentation.ts";
import { cycleStart, halfHour, rotationFor, rotationStart, type LineupItem } from "./rotation.ts";
import { apiVersion } from "./openapi.ts";
import { prepareEditorPlaylist } from "./editor-playlist.ts";
import { audit, destructive, executeAction, page, playable, scopedChannel, type Context, type Call, type ChannelCall } from "./mcp-actions.ts";

function permitted(grant: Grant, name: Operation) {
  const { principal, scopes, maxRole } = grant;
  const { scope, role } = operations[name];
  if (scope === "editor_prepare" && ("sub" in principal || !grant.editorService)) return false;
  if (!scopes.includes(scope) || (scope === "deployments" && !("sub" in principal))) return false;
  return role === "member" || (maxRole === "organizer" && (!("sub" in principal) || principal.role === "organizer"));
}

function channelCall(call: Call): call is ChannelCall {
  return call.op === "channels" || call.op === "prepare_editor_playlist" || call.op.startsWith("channel_") || call.op.startsWith("lineup_");
}

function toolsFor(grant: Grant, deploymentName: string): Tool[] {
  return tools.filter(tool => permitted(grant, tool.name as Operation)).map(tool => {
    const { route } = operations[tool.name as Operation];
    const prefix = route.startsWith("channel") || route.startsWith("lineup") ? `${deploymentName} channel (a TV-guide channel shown on Cuelight screens), not a Discord channel or a screen.` : deploymentName;
    return { ...tool, description: `${prefix} ${tool.description}` };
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
        lineup: rotation?.items.map(({ id, title, mediaId, playlistId, slot, slots }) => ({ id, title, mediaId, playlistId, slot, minutes: slots * 30 })) ?? [] }) };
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

async function itemFor({ catalog, importMedia, signal, withGuide, store }: Context, deployment: string, input: Args<"lineup_add">, actor: Actor) {
  if (!!input.mediaId === !!input.webUrl) throw new ValidationError("mediaId", "provide one mediaId or webUrl");
  let id = input.mediaId;
  let warning: string | undefined;
  if (input.webUrl) {
    if (!importMedia) throw new ValidationError("webUrl", "URL imports are disabled. Provide a mediaId.");
    const origin = new URL(withGuide(store.deployment(deployment)).guideUrl).origin;
    try { ({ id, warning } = await importMedia(actor, input.webUrl, origin, signal)); }
    catch (error) {
      if (error instanceof ValidationError) throw error;
      if (error instanceof Error && error.name === "TimeoutError") throw new ValidationError("webUrl", "The import timed out.");
      throw new ValidationError("webUrl", "Could not complete the import. Check Cable’s control connection and import grant.");
    }
  }
  const media = await playable(catalog, id!);
  const duration = media.durationSeconds ?? 1800;
  if (duration < 5 || duration > 86400) throw new ValidationError("mediaId", "duration must be between 5 seconds and 24 hours");
  const item: LineupItem = { id: randomUUID(), title: input.title ?? media.title.slice(0, 100), mediaId: media.id, slots: Math.ceil(duration / 1800), author: actor.id };
  return { item, warning };
}

export async function executeChannel(ctx: Context, deployment: string, actor: Actor, call: ChannelCall) {
  const { store } = ctx;
  const { db } = store;
  const { op, input } = call;
  if (op === "prepare_editor_playlist") {
    const scheduled = ctx.scheduler?.deployment === deployment;
    if (scheduled && !ctx.extender) throw new ConflictError("The schedule extender is not configured");
    return prepareEditorPlaylist(store, ctx.cuelight, deployment, input.channelId, actor, ctx.signal, scheduled ? ctx.extender : undefined);
  }
  if (op === "channel_audit") {
    const id = input.channelId ?? null;
    return { events: db.prepare(`SELECT at,actor,origin,operation,resource,parent,previous_version,version,attempted_version,outcome,correlation,conversion_id,playlist_id FROM cable_audit
      WHERE deployment = ? AND (? IS NULL OR resource = ? OR parent = ?) ORDER BY id DESC LIMIT 100`).all(deployment, id, id, id) };
  }
  if (op === "channels") {
    const rows = store.listChannels(deployment).filter(c => !input.channelId || c.id === input.channelId);
    const { items, nextOffset } = page(rows, input);
    const channels = await summaries(ctx, deployment, items, !!input.channelId);
    if (actor.kioskSubject) audit(store, actor, deployment, op, "ok", { attempted: input });
    return { channels, nextOffset };
  }
  if (op === "channel_get") return scopedChannel(store, deployment, input.channelId);
  if (op === "lineup_get") return (await summaries(ctx, deployment, [scopedChannel(store, deployment, input.channelId)], true))[0]!;
  function checkTarget(target: { channelId: string; version: number }) {
    const channel = scopedChannel(store, deployment, target.channelId);
    if (channel.version !== target.version) throw new ConflictError("Channel changed. Read channels again.");
    return channel;
  }
  let added: LineupItem | undefined;
  let warning: string | undefined;
  if (op === "lineup_add") {
    const channel = checkTarget(input);
    if ((rotationFor(store, channel)?.items.length ?? 0) >= 100) throw new ConflictError("The lineup is full");
    ({ item: added, warning } = await itemFor(ctx, deployment, input, actor));
  }
  if (op === "channel_create" || op === "channel_update") {
    const previous = op === "channel_update" ? checkTarget(input) : undefined;
    if (input.audioBed) {
      const number = op === "channel_create" ? input.number ?? input.first ?? 2 : previous!.number;
      await ctx.validateBed(parseChannelInput({ ...previous, ...input, number }).audioBed);
    }
  }
  ctx.signal.throwIfAborted();
  const result = store.transaction(() => {
    function uniqueName(value: string, except?: string) {
      const key = (name: string) => name.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
      const existing = store.listChannels(deployment).find(c => c.id !== except && key(c.name) === key(value));
      if (existing) throw new ConflictError(`Channel already exists at number ${existing.number}`);
    }
    if (op === "channel_create") {
      const { first = 2, last = 99, ...fields } = input;
      uniqueName(fields.name);
      if (!fields.number) {
        const used = new Set(store.listChannels(deployment).map(c => c.number));
        let slot = first;
        while (slot <= last && used.has(slot)) slot++;
        if (slot > last) throw new ConflictError("No free channel in that range");
        fields.number = slot;
      }
      const created = store.createChannel(deployment, parseChannelInput(fields));
      db.prepare("UPDATE channels SET created_by = ?, created_via = ? WHERE id = ?").run(JSON.stringify({ id: actor.id, name: actor.name }), actor.via, created.id);
      audit(store, actor, deployment, op, "ok", { after: created });
      return created;
    }
    const before = checkTarget(input);
    const { id, version } = before;
    const rotation = rotationFor(store, before);
    let updated = before;
    function snapshot(deleting = false) {
      // Preserve every cascading row, including ownership, scheduler markers
      // and exact segment positions. Never put this material in cable_audit.
      const children = deleting ? {
        channel: db.prepare("SELECT * FROM channels WHERE id=?").get(id),
        blocks: db.prepare("SELECT * FROM blocks WHERE channel_id=?").all(id),
        segments: db.prepare(`SELECT s.* FROM block_segments s JOIN blocks b ON s.block_id=b.id
          WHERE b.channel_id=? ORDER BY s.block_id, s.position`).all(id),
        programs: db.prepare("SELECT * FROM program_entries WHERE channel_id=?").all(id),
      } : undefined;
      db.prepare("INSERT INTO channel_revisions VALUES (?, ?, ?)").run(id, version, JSON.stringify({ ...before, rotation, children }));
    }
    if (op === "channel_delete" || op === "channel_retire" || op === "channel_standby") {
      destructive(store, actor, db.prepare("SELECT json_extract(created_by, '$.id') owner FROM channels WHERE id = ?").get(id)?.owner);
      if (op === "channel_delete") {
        if (before.enabled) throw new ConflictError("Retire the channel before deleting it");
        if (!actor.organizer && (rotation?.items.some(item => item.author !== actor.id) || db.prepare(`SELECT 1 FROM blocks WHERE channel_id = ?
          UNION ALL SELECT 1 FROM program_entries WHERE channel_id = ? LIMIT 1`).get(id, id))) throw new Denied();
        snapshot(true);
        audit(store, actor, deployment, op, "ok", { before });
        store.deleteChannel(id, version);
        return { deleted: id };
      }
      updated = op === "channel_standby" ? { ...before, standby: input.standby } : { ...before, enabled: input.restore ?? false };
    } else if (op === "channel_update") {
      const { channelId, version: _, ...changes } = input;
      if (!Object.keys(changes).length) throw new ValidationError("channel", "provide a change");
      if (changes.name) uniqueName(changes.name, id);
      updated = { ...before, ...parseChannelInput({ ...before, ...changes }) };
    } else {
      const items = rotation?.items ?? [];
      let ordered: LineupItem[];
      if (op === "lineup_add") ordered = [...items, added!];
      else if (op === "lineup_remove") {
        const item = items.find(item => item.id === input.itemId);
        if (!item) throw new NotFoundError("lineup item");
        destructive(store, actor, item.author);
        ordered = items.filter(row => row !== item);
      } else {
        const { order } = input;
        const byId = new Map(items.map(item => [item.id, item]));
        if (new Set(order).size !== items.length || order.length !== items.length || order.some(id => !byId.has(id))) throw new ValidationError("order", "include each item exactly once");
        ordered = order.map(id => byId.get(id)!);
      }
      const now = Date.now();
      const anchor = added && rotation ? cycleStart(rotation, now) : Math.floor(now / halfHour) * halfHour;
      db.prepare("UPDATE channels SET rotation = ? WHERE id = ?").run(ordered.length ? JSON.stringify({ anchor, items: ordered }) : null, id);
      if (op === "lineup_remove") store.reconcileConversion(id);
    }
    snapshot();
    const after = store.updateChannel(id, version, updated);
    audit(store, actor, deployment, op, "ok", { before, after });
    return after;
  });
  if ("deleted" in result) return result;
  // A catalog failure after commit must not turn a successful mutation into a
  // retry or a second, contradictory audit row.
  try {
    const summary = (await summaries(ctx, deployment, [result], true))[0]!;
    return warning ? { ...summary, warning } : summary;
  } catch {
    return { channelId: result.id, name: result.name, number: result.number, version: result.version, listingsUnavailable: true, warning };
  }
}

export async function mcpRequest(request: Request, access: Access, ctx: Context): Promise<Response> {
  const grant = access.grants.find(g => authenticates(request.headers.get("Authorization") ?? undefined, g.sha256));
  if (!grant) return new Response(null, { status: 401 });
  const server = new Server({ name: "cuelight-cable", version: apiVersion }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, ({ params }) => {
    const available = toolsFor(grant, ctx.store.deployment(grant.deployment).name);
    const start = params?.cursor === undefined ? 0 : Number(z.string().regex(/^[1-9]\d*$/).parse(params.cursor));
    if (start >= available.length && start !== 0) throw new Error("Invalid cursor");
    const end = start + 16;
    return { tools: available.slice(start, end), ...(end < available.length && { nextCursor: String(end) }) };
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const op = params.name;
    const args = params.arguments ?? {};
    let actor: Actor | undefined;
    try {
      actor = actorFor(ctx.store, grant, request.headers.get("X-MCP-Delegation") ?? undefined, op, args);
      if (!Object.hasOwn(operations, op) || !permitted(grant, op as Operation)) throw new Denied();
      const policy = operations[op as Operation];
      if (policy.role === "organizer" && !actor.organizer) throw new Denied();
      if (actor.kioskSubject && (!kioskOperations.includes(op as Operation) || op === "channel_create" &&
          Object.keys(args).some(key => !["name", "number", "callsign", "description", "first", "last"].includes(key)))) throw new Denied();
      const call = { op, input: policy.input.parse(args) } as Call;
      const data = channelCall(call) ? await executeChannel(ctx, grant.deployment, actor, call)
        : await executeAction(ctx, grant.deployment, actor, call);
      const text = JSON.stringify(data);
      if (Buffer.byteLength(text) > 400_000) {
        if (policy.effect === "read") throw new ValidationError("result", "Response too large. Request a smaller page.");
        const receipt = { saved: true, resource: "id" in data ? data.id : "channelId" in data ? data.channelId : grant.deployment,
          version: "version" in data ? data.version : undefined };
        return { content: [{ type: "text", text: JSON.stringify(receipt) }], structuredContent: receipt };
      }
      return { content: [{ type: "text", text }], structuredContent: data };
    } catch (error) {
      audit(ctx.store, actor, grant.deployment, Object.hasOwn(operations, op) ? op : "unknown",
        !actor || error instanceof Denied ? "denied" : "failed", { attempted: args });
      const text = error instanceof Denied ? "Permission denied" : error instanceof ValidationError || error instanceof ConflictError || error instanceof NotFoundError
        ? error.message : error instanceof OverlapError ? "Schedule overlaps another booking" : error instanceof z.ZodError ? "Invalid Cable arguments" : "Cable request failed";
      return { isError: true, content: [{ type: "text", text }] };
    }
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: 65536 });
  await server.connect(transport);
  try { return await transport.handleRequest(request); }
  finally { await server.close(); }
}
