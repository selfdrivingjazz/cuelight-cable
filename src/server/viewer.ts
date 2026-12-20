import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { getGlobalDispatcher, interceptors, request, type Dispatcher } from "undici";
import type { Presentation } from "./presentation.ts";
import { viewerByteLimit, viewerLineup, viewerWindowMs, type ViewerFile } from "./viewer-lineup.ts";

const staticMime: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".woff2": "font/woff2", ".png": "image/png", ".svg": "image/svg+xml", ".webp": "image/webp",
};
type Asset = { type: string; data: Buffer };

/** Follow Vite's guide graph only. Even the editor's hashed assets stay private. */
export function guideAssets(dist: string) {
  type Entry = { file: string; imports?: string[]; dynamicImports?: string[]; css?: string[]; assets?: string[] };
  const manifest: Record<string, Entry> = JSON.parse(readFileSync(join(dist, ".vite/manifest.json"), "utf8"));
  const assets = new Map<string, Asset>();
  function add(path: string, file: string) {
    const type = staticMime[extname(file)];
    if (!type) throw new Error(`Unknown guide asset type: ${file}`);
    assets.set(path, { type, data: readFileSync(join(dist, file)) });
  }
  add("/", "guide/index.html");
  const pending = new Set(["guide/index.html"]);
  for (const name of pending) {
    const entry = manifest[name];
    if (!entry) throw new Error(`Missing guide asset: ${name}`);
    for (const child of [...entry.imports ?? [], ...entry.dynamicImports ?? []]) pending.add(child);
    for (const file of [entry.file, ...entry.css ?? [], ...entry.assets ?? []]) {
      if (/^assets\/[\w.-]+$/.test(file) && !assets.has(`/${file}`)) add(`/${file}`, file);
    }
  }
  for (const file of readdirSync(join(dist, "skins"))) {
    if (/^[a-z0-9-]+\.json$/.test(file)) add(`/skins/${file}`, `skins/${file}`);
  }
  return assets;
}

interface ViewerOptions {
  deployment: string;
  publicScheme?: "https" | "http";
  cable: string;
  cableToken: string;
  control: string;
  token: string;
  dispatcher?: Dispatcher;
  assets: Map<string, Asset>;
  web: ReadonlySet<string>;
  bytesPerSecond: number;
}

const lifetime = viewerWindowMs / 1000;
const mediaPath = /^\/viewer\/media\/([\w-]{1,80})\/content$/;
const mediaCsp = "sandbox; default-src 'none'; frame-ancestors 'none'";
const cacheMs = 15_000;
const maxStreams = 48;
const streamsPerIP = 6;

function finish(res: ServerResponse, status: number, text = "") {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(text);
}

// Count decoded bytes, not Content-Length: private Cable streams gzip and an
// older server may ignore the projection parameter. Cancel at the first excess.
async function boundedJSON(response: Dispatcher.ResponseData, limit: number): Promise<unknown> {
  if (response.statusCode !== 200) {
    await response.body.dump({ limit: 1024 });
    throw new Error("Off air");
  }
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of response.body) {
    limit -= chunk.byteLength;
    if (limit < 0) throw new Error("Viewer upstream response too large");
    text += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

function throttle(bytesPerSecond: number) {
  // Reserve successive transmission slots across all responses. Backpressure reaches control.
  let next = 0;
  return async function* pace(body: AsyncIterable<Buffer>, signal: AbortSignal) {
    for await (const chunk of body) {
      const now = performance.now();
      const start = Math.max(next, now);
      next = start + chunk.length * 1000 / bytesPerSecond;
      if (start > now) await delay(start - now, undefined, { signal });
      yield chunk;
    }
  };
}

export function createViewer(options: ViewerOptions) {
  const { deployment, control, token, cableToken, dispatcher, web, assets } = options;
  // The loopback hop is always HTTP. Only the configured public origin determines cookie policy.
  const plain = options.publicScheme === "http";
  const cookieName = plain ? "CableViewer" : "__Host-CableViewer";
  const cookieScope = plain ? "Path=/viewer/media/; HttpOnly" : "Path=/; HttpOnly; Secure";
  const upstream = new URL(options.cable);
  if (upstream.protocol !== "http:" || upstream.hostname !== "127.0.0.1" || upstream.origin !== options.cable) {
    throw new Error("Viewer requires a direct loopback Cable origin");
  }
  if (!cableToken || cableToken === token) throw new Error("Expected a dedicated Cable viewer credential");
  const secret = randomBytes(32);
  const sign = (ip: string, until: number) => createHmac("sha256", secret).update(`${deployment}:${ip}:${until}`).digest("base64url");
  function authorized(ip: string, cookie = "") {
    const value = cookie.split(/;\s*/).find(c => c.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    const parts = /^(\d{13})\.([\w-]{43})$/.exec(value ?? "");
    if (!parts || Number(parts[1]) <= Date.now()) return false;
    return timingSafeEqual(Buffer.from(parts[2]!), Buffer.from(sign(ip, Number(parts[1]))));
  }

  const frameOrigins = new Set(Array.from(web, value => new URL(value).origin));
  const pageCsp = `default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; frame-src ${[...frameOrigins].join(" ") || "'none'"}`;
  const pace = throttle(options.bytesPerSecond);
  const auth = { authorization: `Bearer ${token}`, "accept-encoding": "identity" };
  // Fetch forbids Cable's default port (4190). request doesn't follow redirects;
  // decode before applying the byte budget, including for compressed responses.
  const projection = getGlobalDispatcher().compose(interceptors.decompress({ maxSize: viewerByteLimit }));
  async function readGuide() {
    const signal = AbortSignal.timeout(12_000);
    const me = await request(`${control}/api/v1/operator/me`, { dispatcher, signal, headers: auth });
    const { scopes } = await boundedJSON(me, 64 * 1024) as { scopes: string[] };
    if (!scopes || scopes.length !== 1 || scopes[0] !== "media_read") throw new Error("Expected media_read only");
    const response = await request(`${upstream.origin}/api/deployments/${deployment}/viewer-presentation`, {
      headers: { authorization: `Bearer ${cableToken}`, "accept-encoding": "gzip" }, dispatcher: projection, signal,
    });
    const source = await boundedJSON(response, viewerByteLimit) as Presentation;
    const { files, guide } = viewerLineup(source, web, Date.now());
    const json = Buffer.from(JSON.stringify(guide));
    return { files, json, gzip: gzipSync(json, { level: 1 }) };
  }
  let snapshot: Promise<{ files: Map<string, ViewerFile>; json: Buffer; gzip: Buffer }> | undefined;
  let expires = 0;
  function current() {
    if (!snapshot || Date.now() >= expires) {
      expires = Date.now() + cacheMs;
      snapshot = readGuide(); // Also coalesce failures. Never authorize against a stale snapshot.
    }
    return snapshot;
  }

  async function stream(req: IncomingMessage, res: ServerResponse, id: string, file: ViewerFile) {
    const range = req.headers.range;
    if (range !== undefined && !/^bytes=(?:\d{1,18}-\d{0,18}|-\d{1,18})$/.test(range)) return finish(res, 416);
    const abort = new AbortController();
    res.once("close", () => abort.abort());
    const { body, statusCode, headers } = await request(`${control}/api/v1/media/${id}/content`, {
      dispatcher, method: req.method === "HEAD" ? "HEAD" : "GET", signal: abort.signal,
      headers: range ? { ...auth, range } : auth, headersTimeout: 10_000, bodyTimeout: 30_000,
    });
    const type = headers["content-type"];
    const validType = typeof type === "string" && (file.mime === "audio" ? /^audio\/[\w.+-]+$/.test(type) : type === file.mime);
    if (![200, 206].includes(statusCode) || !validType || headers.etag !== `"${file.digest}"`) {
      await body.dump({ limit: 1024 });
      return finish(res, statusCode === 416 ? 416 : 502, "Off air");
    }
    for (const key of ["content-type", "content-length", "accept-ranges", "content-range", "etag"]) {
      const value = headers[key];
      if (value !== undefined) res.setHeader(key, value);
    }
    res.writeHead(statusCode);
    await pipeline(body, source => pace(source, abort.signal), res);
  }

  let streams = 0;
  const clients = new Map<string, { since: number; requests: number; streams: number }>();
  async function route(req: IncomingMessage, res: ServerResponse) {
    const target = req.url!;
    const path = /^\/\?ch=([0-9]{1,4}|[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})$/.test(target) ? "/" : target;
    const method = req.method;
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Permissions-Policy", "autoplay=(self), camera=(), microphone=(), geolocation=()");
    res.setHeader("Content-Security-Policy", path === "/" ? pageCsp : mediaCsp);
    if (method !== "GET" && method !== "HEAD") return finish(res, 405);
    const ip = req.headers["x-real-ip"] ?? req.socket.remoteAddress;
    if (typeof ip !== "string" || !isIP(ip)) return finish(res, 400);
    const now = Date.now();
    let client = clients.get(ip);
    if (!client) {
      if (clients.size >= 4096) return finish(res, 429);
      clients.set(ip, client = { since: now, requests: 0, streams: 0 });
    }
    if (now - client.since >= 60_000) { client.since = now; client.requests = 0; }
    if (++client.requests > 180) return finish(res, 429);
    const asset = assets.get(path);
    if (asset) {
      if (path.startsWith("/assets/")) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.writeHead(200, { "Content-Type": asset.type, "Content-Length": asset.data.length });
      return res.end(asset.data);
    }
    if (path === "/viewer/presentation") {
      const { gzip, json } = await current();
      const until = Date.now() + lifetime * 1000;
      res.setHeader("Set-Cookie", `${cookieName}=${until}.${sign(ip, until)}; ${cookieScope}; SameSite=Strict; Max-Age=${lifetime}`);
      const compress = /(?:^|,\s*)gzip(?:,|$)/.test(req.headers["accept-encoding"] ?? "");
      if (compress) res.setHeader("Content-Encoding", "gzip");
      res.writeHead(200, { "Content-Type": "application/json", Vary: "Accept-Encoding" });
      return res.end(compress ? gzip : json);
    }
    const id = mediaPath.exec(path)?.[1];
    if (!id) return finish(res, 404);
    if (!authorized(ip, req.headers.cookie)) return finish(res, 403);
    if (client.streams >= streamsPerIP || streams >= maxStreams) return finish(res, 429);
    client.streams++; streams++;
    try {
      const file = (await current()).files.get(id);
      if (!file) return finish(res, 404);
      if (!res.destroyed) await stream(req, res, id, file);
    } finally {
      client.streams--; streams--;
    }
  }
  const server = createServer((req, res) => {
    route(req, res).catch(() => {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else finish(res, 503, "Off air");
    });
  });
  const cleanup = setInterval(() => {
    for (const [ip, client] of clients) if (!client.streams && Date.now() - client.since >= 60_000) clients.delete(ip);
  }, 60_000).unref();
  return server.once("close", () => clearInterval(cleanup));
}
