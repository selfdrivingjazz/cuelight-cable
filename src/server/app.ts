import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { builtins, packageLimit, parsePackage, skinId, type ScreenOverrides, type SkinOption } from "./shared/manifest.ts";
import { z } from "zod";
import { operations, routes, type RouteName, type Route } from "./contract.ts";
import { openapi, params } from "./openapi.ts";
import { serveStatic } from "@hono/node-server/serve-static";
import type { HttpBindings } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { compress } from "hono/compress";
import { CuelightError, type CuelightCatalog, type CuelightClient } from "./cuelight.ts";
import {
  ConflictError,
  NotFoundError,
  OverlapError,
  ValidationError,
  etag,
  versionFromIfMatch,
  type AudioBed,
  type BlockInput,
  type BumperPool,
  type Deployment,
} from "./domain.ts";
import { buildPresentation, listingSlices, playableMedia, presentationJSON } from "./presentation.ts";
import type { Store } from "./store.ts";
import { authenticates, Denied, type Access, type ViewerGrant } from "./access.ts";
import { effectiveBlocks } from "./rotation.ts";
import { checkRoll, extenderSource } from "./editor-playlist.ts";
import { screenCatalog, selectAssets } from "./assets.ts";
import { executeChannel, mcpRequest } from "./mcp.ts";
import { executeAction, type ChannelCall } from "./mcp-actions.ts";

export interface AppOptions {
  appAssets?: ReadonlyMap<string, string>;
  access?: Access;
  viewer?: ViewerGrant;
  store: Store;
  cuelight: CuelightClient;
  /** Cached reads used by the presentation builder. */
  catalog: CuelightCatalog;
  /** Origin screens use to reach this server (guide URLs are built from it). */
  publicUrl: string;
  /** Built frontend (vite build output); omitted in API-only tests. */
  distDir?: string;
}

export function guideUrl(publicUrl: string, deploymentId: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/guide/?deployment=${encodeURIComponent(deploymentId)}`;
}

function errorResponse(c: Context, error: unknown) {
  if (error instanceof Denied) return c.json({ error: "Permission denied" }, 403);
  if (error instanceof z.ZodError) {
    const issue = error.issues[0]!;
    return c.json({ error: issue.message, field: String(issue.path[0] ?? "body") }, 400);
  }
  if (error instanceof ValidationError) return c.json({ error: error.message, field: error.field }, 400);
  if (error instanceof NotFoundError) return c.json({ error: error.message }, 404);
  if (error instanceof ConflictError || error instanceof OverlapError) return c.json({ error: error.message }, 409);
  if (error instanceof CuelightError) return c.json({ error: error.message, cuelightStatus: error.status }, 502);
  if (error instanceof SyntaxError) return c.json({ error: "request body must be valid JSON" }, 400);
  console.error(error);
  return c.json({ error: "internal error" }, 500);
}

type CableEnv = { Variables: { node: string; version: number } };
export function createApp({ store, cuelight, catalog, publicUrl, distDir, access, viewer, appAssets }: AppOptions) {
  const app = new Hono<CableEnv>();
  const withGuide = (deployment: Deployment) => ({ ...deployment, guideUrl: guideUrl(publicUrl, deployment.id) });
  const ifMatch = (c: Context<CableEnv>) => c.get("version");

  type Body<K extends RouteName> = (typeof routes)[K] extends { body: infer T extends z.ZodType } ? z.output<T> : undefined;
  function route<K extends RouteName>(key: K, handle: (c: Context<CableEnv, (typeof routes)[K]["path"]>, input: Body<K>) => Response | Promise<Response>) {
    const spec: Route = routes[key];
    const pathParams = params(spec.path);
    app.on(spec.method, routes[key].path, async c => {
      // App relays and MCP have their own streaming decoders and credentials.
      if (spec.auth === "mcp" || spec.path.startsWith("/api/v1/app/")) return handle(c, undefined as Body<K>);
      if (spec.auth === "viewer") {
        if (!viewer || !authenticates(c.req.header("Authorization"), viewer.sha256)) return c.body(null, 401);
        const peer = (c.env as HttpBindings | undefined)?.incoming?.socket?.remoteAddress;
        if (peer !== "127.0.0.1" || c.req.param("id") !== viewer.deployment ||
            ["Origin", "Forwarded", "X-Forwarded-For", "X-Real-IP"].some(name => c.req.header(name) !== undefined)) {
          return c.body(null, 403);
        }
      }
      if (access && spec.auth === "editor") {
        const denied = authorizeEditor(c, key, access);
        if (denied) return denied;
      }
      pathParams.parse(c.req.param());
      spec.query?.parse(c.req.query());
      if (spec.match !== undefined && (spec.match || c.req.header("If-Match") !== undefined)) {
        c.set("version", versionFromIfMatch(c.req.header("If-Match")));
      }
      if (spec.auth === "app") {
        const auth = c.req.header("Authorization");
        if (!auth?.startsWith("Bearer ")) return c.body(null, 401);
        const context = await cuelight.screenContext(auth, c.req.raw.signal);
        if (!context?.nodeId) return c.body(null, 401);
        if (key === "appAssets" || key === "appStart" || key === "appRemember") {
          const id = c.req.param("id")!;
          if (key === "appAssets" && !appAssets?.has(id)) return c.body(null, 403);
          if (!context.mediaId || store.deployment(id).cuelightMediaId !== context.mediaId) return c.body(null, 403);
        }
        c.set("node", context.nodeId);
      }
      const input = spec.body && spec.body.parse(await c.req.json());
      return handle(c, input as Body<K>);
    });
  }

  async function validateBed(bed: AudioBed | null | undefined) {
    for (const track of bed?.tracks ?? []) {
      const media = await catalog.media(track.mediaId);
      if (media?.kind !== "file" || !media.artifact?.mediaType.toLowerCase().startsWith("audio/") || (media.artifact.state && media.artifact.state !== "ready")) {
        throw new ValidationError("audioBed", `Choose a playable audio file: ${track.mediaId}`);
      }
      requireDuration(track.durationSeconds ?? media.durationSeconds);
    }
  }

  function requireDuration(seconds: number | null | undefined) {
    if (seconds == null) throw new ValidationError("durationSeconds", "is required when media has no catalog duration");
  }

  async function validatePools(pools: BumperPool[] | undefined) {
    const ids = new Map<string, boolean>();
    for (const pool of pools ?? []) {
      if (pool.slateMediaId && !ids.has(pool.slateMediaId)) ids.set(pool.slateMediaId, false);
      for (const item of pool.items) ids.set(item.mediaId, !!ids.get(item.mediaId) || item.durationSeconds === undefined);
    }
    await Promise.all(Array.from(ids, async ([id, needsDuration]) => {
      const media = await catalog.media(id);
      const playable = media && playableMedia(media);
      if (playable?.kind !== "video" && playable?.kind !== "image") throw new ValidationError("bumperPools", `Choose a playable video or image: ${id}`);
      if (needsDuration) requireDuration(media?.durationSeconds);
    }));
  }

  async function validateBlock(input: BlockInput) {
    if ("segments" in input && input.segments.length > 1) {
      for (const segment of input.segments) {
        if (segment.mediaId && segment.durationSeconds === undefined) requireDuration((await catalog.media(segment.mediaId))?.durationSeconds);
      }
    }
    await validateBed(input.audioBed);
  }

  async function validateSkin(id?: string) {
    if (id && !builtins.has(id) && !(await skins()).some(item => item.id === id)) {
      throw new ValidationError("skin", "Choose an installed skin");
    }
  }

  function setScreen(deploymentId: string, nodeId: string, settings: ScreenOverrides, version?: number) {
    return store.transaction(() => {
      store.deployment(deploymentId);
      if (version !== undefined && store.screen(deploymentId, nodeId).version !== version) throw new ConflictError("Screen settings changed");
      store.setScreenOverrides(deploymentId, nodeId, settings);
      return store.screen(deploymentId, nodeId);
    });
  }

  const services = { store, catalog, cuelight, withGuide, validateBed, validateBlock, validatePools, validateSkin, setScreen, skins,
    controlScreen: access?.controlScreen };

  app.onError((error, c) => errorResponse(c, error));

  if (access) {
    route("mcp", (c) => c.req.header("Origin") ? c.body(null, 403) :
      mcpRequest(c.req.raw, access, { ...services, importMedia: access.importMedia, scheduler: access.scheduler, extender: access.extender, signal: c.req.raw.signal }));
  }
  // Never trust the reverse proxy's loopback address as an editor login.
  function authorizeEditor(c: Context, key: RouteName, access: Access) {
    const origin = c.req.header("Origin");
    const token = c.req.header("Authorization");
    if (origin && origin !== new URL(publicUrl).origin) return c.body(null, 403);
    if (authenticates(token, access.editor)) return;
    const scheduler = access.scheduler;
    if (scheduler && !origin && !c.req.header("X-Forwarded-For") && !c.req.header("Forwarded") &&
        (c.env as HttpBindings | undefined)?.incoming?.socket?.remoteAddress === "127.0.0.1" && authenticates(token, scheduler.sha256)) {
      const id = c.req.param("id");
      if ((key === "block_create" || key === "extender") && id) {
        const channel = store.channel(id);
        if (channel.deploymentId === scheduler.deployment && (key === "extender" || !channel.recurring) && channel.enabled && !channel.standby) return;
      }
      if (key === "block_delete" && id && store.db.prepare(`SELECT 1 FROM blocks b JOIN channels c ON c.id = b.channel_id
          WHERE b.id = ? AND c.deployment_id = ? AND b.scheduled_by = 'roller' AND b.version = b.roller_version
          AND unixepoch(b.ends_at) < unixepoch()-172800`).get(id, scheduler.deployment)) return;
      return c.body(null, 403);
    }
    return c.json({ error: "Editor token required" }, 401);
  }

  route("health", (c) => c.json({ ok: true }));
  route("openapi", (c) => c.json(openapi()));

  async function skins() {
    const items: SkinOption[] = Array.from(builtins.values(), ({ id, name }) => ({ id, name }));
    const directory = join(distDir && existsSync(distDir) ? distDir : join(import.meta.dirname, "../../public"), "skins");
    if (existsSync(directory)) {
      for (const file of (await readdir(directory)).sort()) {
        const id = file.endsWith(".json") && skinId.safeParse(file.slice(0, -5)).data;
        if (!id || builtins.has(id)) continue;
        const path = join(directory, file);
        try {
          const info = await stat(path);
          if (!info.isFile() || info.size > packageLimit) continue;
          const skin = parsePackage(await readFile(path, "utf8"), id);
          items.push({ id, name: skin.name });
        } catch {
          // A broken package shouldn't hide the rest of the installed skins.
          console.warn(`Skipping invalid Cable skin: ${file}`);
        }
      }
    }
    return items;
  }
  route("skins", async c => c.json({ items: await skins() }));
  route("config", (c) => c.json({ publicUrl, cuelightApi: cuelight.apiBase }));
  function editorScreen(c: Context<CableEnv>, deployment: string, call: Parameters<typeof executeAction>[3]) {
    const actor = { id: JSON.stringify(["local", "editor"]), name: "Cable editor", via: "editor", organizer: true, correlation: randomUUID() };
    return executeAction({ ...services, signal: c.req.raw.signal }, deployment, actor, call);
  }
  route("tune", async (c, input) => c.json(await editorScreen(c, c.req.param("id"), { op: "tune", input })));
  route("now_playing", async c => c.json(await editorScreen(c, c.req.param("id"), { op: "now_playing", input: operations.now_playing.input.parse(c.req.query()) })));
  for (const key of ["appContent", "appThumbnail", "appEvents", "appControls", "appTuning", "appSignals", "appSequence", "appChoice", "appRenew"] as const) {
    route(key, c => cuelight.guideRequest(c.req.raw));
  }

  // Cuelight library (editor pickers) and connection status.
  route("status", async (c) => {
    try {
      const scopes = await cuelight.scopes();
      return c.json({ reachable: true, scopes, canWriteMedia: scopes.includes("media_write") });
    } catch (error) {
      return c.json({ reachable: false, scopes: [], canWriteMedia: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
  route("media", async (c) => {
    const kind = c.req.query("kind");
    return c.json(await cuelight.listMedia({ cursor: c.req.query("cursor"), search: c.req.query("search"), kind: kind === "file" || kind === "web" ? kind : undefined }));
  });
  route("media_get", async (c) => {
    const media = await catalog.media(c.req.param("id"));
    return media ? c.json(media) : c.json({ error: "media not found in Cuelight" }, 404);
  });
  route("playlists", async (c) => c.json(await cuelight.listPlaylists({ cursor: c.req.query("cursor") })));
  route("playlist_get", async (c) => {
    const playlist = await catalog.playlist(c.req.param("id"));
    return playlist ? c.json(playlist) : c.json({ error: "playlist not found in Cuelight" }, 404);
  });

  // Thumbnails for the editor and the guide's preview mode (no app token).
  route("thumbnail", async (c) => {
    const upstream = await cuelight.thumbnail(c.req.param("id"), c.req.query("v"));
    if (!upstream.ok) return c.body(null, upstream.status === 404 ? 404 : 502);
    const headers = new Headers({ "Cache-Control": upstream.headers.get("Cache-Control") ?? "public, max-age=60" });
    for (const name of ["Content-Type", "Content-Length", "ETag"]) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(upstream.body, { status: 200, headers });
  });

  // Deployments
  route("deployments", (c) => c.json({ items: store.listDeployments().map(withGuide) }));
  route("deployment_create", async (c, input) => {
    await validateSkin(input.skin);
    await validatePools(input.bumperPools);
    const created = store.createDeployment(input);
    return c.json(withGuide(created), 201, { ETag: etag(created.version) });
  });
  route("deployment_get", (c) => {
    const deployment = store.deployment(c.req.param("id"));
    return c.json(withGuide(deployment), 200, { ETag: etag(deployment.version) });
  });
  route("deployment_update", async (c, input) => {
    const version = ifMatch(c);
    await validateSkin(input.skin);
    await validatePools(input.bumperPools);
    const updated = store.updateDeployment(c.req.param("id"), version, input);
    return c.json(withGuide(updated), 200, { ETag: etag(updated.version) });
  });
  route("deployment_delete", (c) => {
    store.deleteDeployment(c.req.param("id"), ifMatch(c));
    return c.body(null, 204);
  });
  // Derivatives may finish between a schedule read and a tune. Nominate
  // only the representation the screen is actually about to open.
  const selections = new Map<string, ReadonlyMap<string, string>>();
  route("appAssets", async (c, request) => {
    const id = c.req.param("id");
    const pinned = request.revision ? selections.get(`${id}:${request.revision}`) : undefined;
    if (request.revision && !pinned) return c.body(null, 409);
    const assets = await selectAssets(store, catalog, id, request, Date.now(), pinned);
    await cuelight.nominateAssets(appAssets!.get(id)!, c.req.header("Authorization")!.slice(7), id, assets, c.req.raw.signal);
    return c.body(null, 204);
  });
  route("appStart", (c, { boot }) => {
    // Cable issues launch numbers from its sequence clock, not the screen's clock.
    if (boot > Date.now() + 60_000) throw new ValidationError("boot", "Invalid launch sequence");
    return c.json(store.startScreen(c.req.param("id"), c.get("node"), boot), 200, { "Cache-Control": "no-store" });
  });
  route("appRemember", (c, choice) => {
    store.rememberScreen(c.req.param("id"), c.get("node"), choice);
    return c.body(null, 204);
  });
  route("appScreen", c => {
    const current = store.screen(store.deployment(c.req.param("id")).id, c.get("node"));
    return c.json(current.settings, 200, { "Cache-Control": "no-store", ETag: etag(current.version) });
  });
  route("appScreenSet", async (c, input) => {
    await validateSkin(input.skin);
    const value = setScreen(c.req.param("id"), c.get("node"), input, c.req.header("If-Match") === undefined ? undefined : ifMatch(c));
    return c.body(null, 204, { ETag: etag(value.version) });
  });
  route("screen_get", c => {
    const current = store.screen(store.deployment(c.req.param("id")).id, c.req.param("nodeId"));
    return c.json(current, 200, { "Cache-Control": "no-store", ETag: etag(current.version) });
  });
  route("screen_update", async (c, input) => {
    await validateSkin(input.skin);
    const value = setScreen(c.req.param("id"), c.req.param("nodeId"), input, ifMatch(c));
    return c.json(value, 200, { ETag: etag(value.version) });
  });
  app.use(routes.presentation.path, compress());
  // Remember only revision → slice hashes, not the programmes. After a
  // restart or eviction the next changed response simply includes all data.
  const history = new Map<string, Set<string>>();
  route("presentation", async c => {
    const id = c.req.param("id");
    if (c.req.header("X-Cable-Slices") !== "1") return present(id, false);
    const profile = z.enum(["720p", "1080p"]).optional().parse(c.req.header("X-Cable-Profile"));
    const source = profile ? screenCatalog(catalog, profile) : catalog;
    const live = c.req.header("X-Cable-Live") === "1";
    const snapshot = await listingSlices(store, source, id, Boolean(appAssets?.has(id)), new Date(), live);
    if (snapshot.assetRevision) {
      selections.set(`${id}:${snapshot.assetRevision}`, snapshot.files);
      if (selections.size > 64) selections.delete(selections.keys().next().value!);
    }
    const prior = c.req.header("If-None-Match");
    const headers = { "Cache-Control": "no-store", ETag: snapshot.tag, Vary: "X-Cable-Slices, X-Cable-Profile, X-Cable-Live",
      // Coverage advances even when an unchanged schedule returns 304.
      "X-Cable-Until": snapshot.until, "X-Cable-Generated-At": snapshot.generatedAt,
      ...(live && { "X-Cable-Live": "1" }) };
    if (prior === snapshot.tag) return new Response(null, { status: 304, headers });
    const known = prior && history.get(prior);
    history.set(snapshot.tag, snapshot.ids);
    if (history.size > 64) history.delete(history.keys().next().value!);
    return streamJSON(snapshot.encode(known || undefined), headers);
  });
  route("viewerPresentation", c => present(c.req.param("id"), true));
  async function present(id: string, bounded: boolean) {
    const presentation = await buildPresentation(store, catalog, id, new Date(), bounded, !bounded && appAssets?.has(id));
    return streamJSON(presentationJSON(presentation), { "Cache-Control": "no-store" });
  }
  function streamJSON(chunks: Generator<string>, headers: Record<string, string>) {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.next();
        if (chunk.done) controller.close();
        else controller.enqueue(Buffer.from(chunk.value));
      },
    });
    return new Response(stream, { headers: { "Content-Type": "application/json", ...headers } });
  }
  route("guide_publish", async (c) => {
    const deployment = store.deployment(c.req.param("id"));
    const url = guideUrl(publicUrl, deployment.id);
    try {
      const media = await cuelight.ensureAppWebMedia(url, `Cable · ${deployment.name}`);
      return c.json({ deployment: withGuide(store.setDeploymentCuelightMedia(deployment.id, media.id)), media });
    } catch (error) {
      if (error instanceof CuelightError && (error.status === 401 || error.status === 403)) {
        return c.json({ error: `Cuelight refused to create the web media item (${error.message}). The token needs media_write; or add ${url} in Cuelight as a web item with "Cuelight app" access.`, guideUrl: url }, 403);
      }
      throw error;
    }
  });

  // Channels
  route("channels", (c) => c.json({ items: store.listChannels(c.req.param("id")) }));
  route("channel_create", async (c, input) => {
    await validateBed(input.audioBed);
    const created = store.createChannel(c.req.param("id"), input);
    return c.json(created, 201, { ETag: etag(created.version) });
  });
  route("channel_get", (c) => {
    const channel = store.channel(c.req.param("id"));
    return c.json(channel, 200, { ETag: etag(channel.version) });
  });
  route("channel_update", async (c, input) => {
    const version = ifMatch(c);
    await validateBed(input.audioBed);
    const updated = store.updateChannel(c.req.param("id"), version, input);
    return c.json(updated, 200, { ETag: etag(updated.version) });
  });
  route("channel_delete", (c) => {
    store.deleteChannel(c.req.param("id"), ifMatch(c));
    return c.body(null, 204);
  });

  // The native editor can add existing media, never import with a delegated identity.
  async function lineup(c: Context, call: Extract<ChannelCall, { op: `lineup_${string}` }>) {
    const actor = { id: "editor", name: "Editor", via: "editor", organizer: true, correlation: randomUUID() };
    const channel = store.channel(call.input.channelId);
    const value = await executeChannel({ ...services, signal: c.req.raw.signal }, channel.deploymentId, actor, call);
    if (!("version" in value) || value.version === undefined) throw new Error("Missing lineup version");
    return c.json(value, 200, { ETag: etag(value.version) });
  }
  route("lineup_get", c => lineup(c, { op: "lineup_get", input: { channelId: c.req.param("id") } }));
  route("lineup_add", (c, input) => lineup(c, { op: "lineup_add", input: { ...input, channelId: c.req.param("id"), version: ifMatch(c) } }));
  route("lineup_reorder", (c, input) => lineup(c, { op: "lineup_reorder", input: { ...input, channelId: c.req.param("id"), version: ifMatch(c) } }));
  route("lineup_remove", c => lineup(c, { op: "lineup_remove", input: { channelId: c.req.param("id"), version: ifMatch(c), itemId: c.req.param("itemId") } }));

  // Blocks
  route("extender", c => c.json(extenderSource(store, c.req.param("id")), 200, { "Cache-Control": "no-store" }));
  function schedulerWrite(c: Context, channelId: string) {
    if (!access?.scheduler || !authenticates(c.req.header("Authorization"), access.scheduler.sha256)) return false;
    const channel = store.channel(channelId);
    const version = c.req.header("X-Cable-Channel-Version");
    if (!channel.enabled || channel.standby || version !== String(channel.version)) {
      throw new ConflictError("Refresh the schedule template");
    }
    return true;
  }
  route("blocks", (c) => {
    const channel = store.channel(c.req.param("id"));
    const now = Date.now();
    return c.json({ items: c.req.query("authored") === "1" ? store.listBlocks(channel.id) :
      effectiveBlocks(store, channel, now, now + store.deployment(channel.deploymentId).guideHorizonSeconds * 1000) });
  });
  route("block_create", async (c, input) => {
    await validateBlock(input);
    const created = store.transaction(() => {
      const id = c.req.param("id");
      const rolling = schedulerWrite(c, id);
      if (rolling && store.channel(id).recurring) throw new ConflictError("Channel has a repeating lineup");
      const block = store.createBlock(id, input, rolling ? "roller" : undefined);
      if (rolling) checkRoll(store, block);
      return block;
    });
    return c.json(created, 201, { ETag: etag(created.version) });
  });
  route("block_get", (c) => {
    const block = store.block(c.req.param("id"));
    return c.json(block, 200, { ETag: etag(block.version) });
  });
  route("block_update", async (c, input) => {
    const version = ifMatch(c);
    await validateBlock(input);
    const updated = store.updateBlock(c.req.param("id"), version, input);
    return c.json(updated, 200, { ETag: etag(updated.version) });
  });
  route("block_delete", (c) => {
    store.transaction(() => {
      const id = c.req.param("id");
      const { channelId } = store.block(id);
      if (schedulerWrite(c, channelId)) {
        store.db.prepare(`INSERT INTO editor_pruned SELECT id,? FROM editor_conversions
          WHERE channel_id=? AND state='applied' AND playlist_id IN
          (SELECT playlist_id FROM block_segments WHERE block_id=?)`).run(id, channelId, id);
      }
      store.deleteBlock(id, ifMatch(c));
    });
    return c.body(null, 204);
  });

  // Program entries
  route("programs", (c) => c.json({ items: store.listPrograms(c.req.param("id")) }));
  route("program_create", (c, input) => {
    const created = store.createProgram(c.req.param("id"), input);
    return c.json(created, 201, { ETag: etag(created.version) });
  });
  route("program_get", (c) => {
    const program = store.program(c.req.param("id"));
    return c.json(program, 200, { ETag: etag(program.version) });
  });
  route("program_update", (c, input) => {
    const updated = store.updateProgram(c.req.param("id"), ifMatch(c), input);
    return c.json(updated, 200, { ETag: etag(updated.version) });
  });
  route("program_delete", (c) => {
    store.deleteProgram(c.req.param("id"), ifMatch(c));
    return c.body(null, 204);
  });

  app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

  if (distDir) {
    app.get("/guide", (c) => c.redirect(`/guide/${new URL(c.req.url).search}`));
    // An old entry page points at the old guide even on a fresh assignment.
    // Only files with Vite's content hash are safe to keep across upgrades.
    app.use("/*", async (c, next) => {
      await next();
      if (!c.res.ok) return;
      if (c.res.headers.get("Content-Type")?.startsWith("text/html")) c.header("Cache-Control", "no-cache");
      else if (/^\/assets\/[^/]+-[\w-]{8}\.\w+$/.test(c.req.path)) c.header("Cache-Control", "public, max-age=31536000, immutable");
    });
    app.use("/assets/*", compress());
    app.use("/*", serveStatic({ root: distDir }));
  }
  return app;
}
