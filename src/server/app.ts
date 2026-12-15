import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { builtins, overridesSchema, packageLimit, parsePackage, skinId, type SkinOption } from "./shared/manifest.ts";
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
  parseBlockInput,
  parseChannelInput,
  parseDeploymentInput,
  parseProgramInput,
  versionFromIfMatch,
  type AudioBed,
  type BlockInput,
  type BumperPool,
  type Deployment,
} from "./domain.ts";
import { buildPresentation, playableMedia, presentationJSON } from "./presentation.ts";
import type { Store } from "./store.ts";
import { authenticates, type Access } from "./access.ts";
import { effectiveBlocks } from "./rotation.ts";
import { mcpRequest } from "./mcp.ts";

export interface AppOptions {
  access?: Access;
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
  if (error instanceof ValidationError) return c.json({ error: error.message, field: error.field }, 400);
  if (error instanceof NotFoundError) return c.json({ error: error.message }, 404);
  if (error instanceof ConflictError || error instanceof OverlapError) return c.json({ error: error.message }, 409);
  if (error instanceof CuelightError) return c.json({ error: error.message, cuelightStatus: error.status }, 502);
  if (error instanceof SyntaxError) return c.json({ error: "request body must be valid JSON" }, 400);
  console.error(error);
  return c.json({ error: "internal error" }, 500);
}

export function createApp({ store, cuelight, catalog, publicUrl, distDir, access }: AppOptions): Hono {
  const app = new Hono();
  const withGuide = (deployment: Deployment) => ({ ...deployment, guideUrl: guideUrl(publicUrl, deployment.id) });
  const ifMatch = (c: Context) => versionFromIfMatch(c.req.header("If-Match"));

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

  app.onError((error, c) => errorResponse(c, error));

  if (access) {
    app.post("/mcp", (c) => c.req.header("Origin") ? c.body(null, 403) :
      mcpRequest(c.req.raw, access, { store, catalog, importMedia: access.importMedia, signal: c.req.raw.signal }));
    // The guide authenticates separately with Cuelight app tokens. Never trust
    // the reverse proxy's loopback address as an editor login.
    app.use("/api/*", async (c, next) => {
      const { method, path } = c.req;
      if (method === "GET" || method === "HEAD" || path.startsWith("/api/v1/app/") ||
          method === "PUT" && /^\/api\/deployments\/[^/]+\/screen$/.test(path)) return next();
      const origin = c.req.header("Origin");
      const token = c.req.header("Authorization");
      if (origin && origin !== new URL(publicUrl).origin) return c.body(null, 403);
      if (authenticates(token, access.editor)) return next();
      const scheduler = access.scheduler;
      if (scheduler && !origin && !c.req.header("X-Forwarded-For") && !c.req.header("Forwarded") &&
          (c.env as HttpBindings | undefined)?.incoming?.socket?.remoteAddress === "127.0.0.1" && authenticates(token, scheduler.sha256)) {
        const channelId = /^\/api\/channels\/([\da-f-]+)\/blocks$/.exec(path)?.[1];
        if (method === "POST" && channelId) {
          const channel = store.channel(channelId);
          if (channel.deploymentId === scheduler.deployment && !channel.recurring && channel.enabled && !channel.standby) return next();
        }
        const blockId = /^\/api\/blocks\/([\da-f-]+)$/.exec(path)?.[1];
        if (method === "DELETE" && blockId && store.db.prepare(`SELECT 1 FROM blocks b JOIN channels c ON c.id = b.channel_id
            WHERE b.id = ? AND c.deployment_id = ? AND b.scheduled_by = 'roller' AND b.version = 1
            AND unixepoch(b.ends_at) < unixepoch()-172800`).get(blockId, scheduler.deployment)) return next();
        return c.body(null, 403);
      }
      return c.json({ error: "Editor token required" }, 401);
    });
  }

  app.get("/api/health", (c) => c.json({ ok: true }));

  app.get("/api/skins", async (c) => {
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
    return c.json({ items });
  });

  app.get("/api/config", (c) => c.json({ publicUrl, cuelightApi: cuelight.apiBase }));

  app.all("/api/v1/app/*", (c) => cuelight.guideRequest(c.req.raw));

  // Cuelight library (editor pickers) and connection status.
  app.get("/api/cuelight/status", async (c) => {
    try {
      const scopes = await cuelight.scopes();
      return c.json({ reachable: true, scopes, canWriteMedia: scopes.includes("media_write") });
    } catch (error) {
      return c.json({ reachable: false, scopes: [], canWriteMedia: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
  app.get("/api/cuelight/media", async (c) => {
    const kind = c.req.query("kind");
    return c.json(await cuelight.listMedia({ cursor: c.req.query("cursor"), search: c.req.query("search"), kind: kind === "file" || kind === "web" ? kind : undefined }));
  });
  app.get("/api/cuelight/media/:id", async (c) => {
    const media = await catalog.media(c.req.param("id"));
    return media ? c.json(media) : c.json({ error: "media not found in Cuelight" }, 404);
  });
  app.get("/api/cuelight/playlists", async (c) => c.json(await cuelight.listPlaylists({ cursor: c.req.query("cursor") })));
  app.get("/api/cuelight/playlists/:id", async (c) => {
    const playlist = await catalog.playlist(c.req.param("id"));
    return playlist ? c.json(playlist) : c.json({ error: "playlist not found in Cuelight" }, 404);
  });

  // Thumbnails for the editor and the guide's preview mode (no app token).
  app.get("/api/media/:id/thumbnail", async (c) => {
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
  app.get("/api/deployments", (c) => c.json({ items: store.listDeployments().map(withGuide) }));
  app.post("/api/deployments", async (c) => {
    const input = parseDeploymentInput(await c.req.json());
    await validatePools(input.bumperPools);
    const created = store.createDeployment(input);
    return c.json(withGuide(created), 201, { ETag: etag(created.version) });
  });
  app.get("/api/deployments/:id", (c) => {
    const deployment = store.deployment(c.req.param("id"));
    return c.json(withGuide(deployment), 200, { ETag: etag(deployment.version) });
  });
  app.patch("/api/deployments/:id", async (c) => {
    const version = ifMatch(c);
    const input = parseDeploymentInput(await c.req.json());
    await validatePools(input.bumperPools);
    const updated = store.updateDeployment(c.req.param("id"), version, input);
    return c.json(withGuide(updated), 200, { ETag: etag(updated.version) });
  });
  app.delete("/api/deployments/:id", (c) => {
    store.deleteDeployment(c.req.param("id"), ifMatch(c));
    return c.body(null, 204);
  });
  app.on(["GET", "PUT"], "/api/deployments/:id/screen", async (c) => {
    const auth = c.req.header("Authorization");
    const node = auth?.startsWith("Bearer ") && await cuelight.screenId(auth);
    if (!node) return c.body(null, 401);
    const deployment = store.deployment(c.req.param("id"));
    if (c.req.method === "PUT") {
      const settings = overridesSchema.safeParse(await c.req.json());
      if (!settings.success) throw new ValidationError("screen", "Invalid guide settings");
      store.setScreenOverrides(deployment.id, node, settings.data);
      return c.body(null, 204);
    }
    return c.json(store.screenOverrides(deployment.id, node), 200, { "Cache-Control": "no-store" });
  });
  app.get("/api/deployments/:id/presentation", compress(), async (c) => {
    const presentation = await buildPresentation(store, catalog, c.req.param("id"));
    const chunks = presentationJSON(presentation);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.next();
        if (chunk.done) controller.close();
        else controller.enqueue(Buffer.from(chunk.value));
      },
    });
    return new Response(stream, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  });
  app.post("/api/deployments/:id/cuelight-media", async (c) => {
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
  app.get("/api/deployments/:id/channels", (c) => c.json({ items: store.listChannels(c.req.param("id")) }));
  app.post("/api/deployments/:id/channels", async (c) => {
    const input = parseChannelInput(await c.req.json());
    await validateBed(input.audioBed);
    const created = store.createChannel(c.req.param("id"), input);
    return c.json(created, 201, { ETag: etag(created.version) });
  });
  app.get("/api/channels/:id", (c) => {
    const channel = store.channel(c.req.param("id"));
    return c.json(channel, 200, { ETag: etag(channel.version) });
  });
  app.patch("/api/channels/:id", async (c) => {
    const version = ifMatch(c);
    const input = parseChannelInput(await c.req.json());
    await validateBed(input.audioBed);
    const updated = store.updateChannel(c.req.param("id"), version, input);
    return c.json(updated, 200, { ETag: etag(updated.version) });
  });
  app.delete("/api/channels/:id", (c) => {
    store.deleteChannel(c.req.param("id"), ifMatch(c));
    return c.body(null, 204);
  });

  // Blocks
  app.get("/api/channels/:id/blocks", (c) => {
    const channel = store.channel(c.req.param("id"));
    const now = Date.now();
    return c.json({ items: c.req.query("authored") === "1" ? store.listBlocks(channel.id) :
      effectiveBlocks(store, channel, now, now + store.deployment(channel.deploymentId).guideHorizonSeconds * 1000) });
  });
  app.post("/api/channels/:id/blocks", async (c) => {
    const input = parseBlockInput(await c.req.json());
    await validateBlock(input);
    const rolling = access?.scheduler && authenticates(c.req.header("Authorization"), access.scheduler.sha256);
    if (rolling && store.channel(c.req.param("id")).recurring) throw new ConflictError("Channel has a repeating lineup");
    const created = store.createBlock(c.req.param("id"), input, rolling ? "roller" : undefined);
    return c.json(created, 201, { ETag: etag(created.version) });
  });
  app.get("/api/blocks/:id", (c) => {
    const block = store.block(c.req.param("id"));
    return c.json(block, 200, { ETag: etag(block.version) });
  });
  app.patch("/api/blocks/:id", async (c) => {
    const version = ifMatch(c);
    const input = parseBlockInput(await c.req.json());
    await validateBlock(input);
    const updated = store.updateBlock(c.req.param("id"), version, input);
    return c.json(updated, 200, { ETag: etag(updated.version) });
  });
  app.delete("/api/blocks/:id", (c) => {
    store.deleteBlock(c.req.param("id"), ifMatch(c));
    return c.body(null, 204);
  });

  // Program entries
  app.get("/api/channels/:id/programs", (c) => c.json({ items: store.listPrograms(c.req.param("id")) }));
  app.post("/api/channels/:id/programs", async (c) => {
    const created = store.createProgram(c.req.param("id"), parseProgramInput(await c.req.json()));
    return c.json(created, 201, { ETag: etag(created.version) });
  });
  app.get("/api/programs/:id", (c) => {
    const program = store.program(c.req.param("id"));
    return c.json(program, 200, { ETag: etag(program.version) });
  });
  app.patch("/api/programs/:id", async (c) => {
    const updated = store.updateProgram(c.req.param("id"), ifMatch(c), parseProgramInput(await c.req.json()));
    return c.json(updated, 200, { ETag: etag(updated.version) });
  });
  app.delete("/api/programs/:id", (c) => {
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
    app.use("/*", serveStatic({ root: distDir }));
  }
  return app;
}
