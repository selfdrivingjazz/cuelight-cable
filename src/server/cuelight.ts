import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import createClient from "openapi-fetch";
import { Agent, type Dispatcher } from "undici";
import type { components, paths } from "../cuelight-api.d.ts";
import { bridgeLegacyGuide } from "./legacy-tuning.ts";
import { retryDelay } from "./shared/retry.ts";

export type CuelightMedia = components["schemas"]["Media"];
export type CuelightMediaPage = components["schemas"]["MediaPage"];
export type CuelightPlaylist = components["schemas"]["Playlist"];
export type PlaylistInput = components["schemas"]["PlaylistInput"];
export type CuelightPlaylistPage = components["schemas"]["PlaylistPage"];

export interface CuelightConfig {
  /** Cuelight origin, e.g. https://cuelight.example:8454 */
  url: string;
  /** Operator token with media_read (and media_write to create the guide's web media item). */
  token: string;
  /** Extra CA certificates (PEM) trusted for the Cuelight origin. */
  caFile?: string;
}

/** Cuelight answered with an error; `status` is its HTTP status (502 when unreachable). */
export class CuelightError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "CuelightError";
    this.status = status;
  }
}

/** The Cuelight reads the presentation builder needs; `undefined` means the id does not exist. */
export interface CuelightCatalog {
  media(id: string): Promise<CuelightMedia | undefined>;
  playlist(id: string): Promise<CuelightPlaylist | undefined>;
}

function problemMessage(error: unknown, status: number): string {
  if (error && typeof error === "object") {
    const problem = error as { detail?: unknown; title?: unknown };
    if (typeof problem.detail === "string" && problem.detail) return problem.detail;
    if (typeof problem.title === "string" && problem.title) return problem.title;
  }
  return `Cuelight returned HTTP ${status}`;
}

/** Unwraps an openapi-fetch result; 404 becomes undefined when `allowMissing`. */
function unwrap<T>(result: { data?: T; error?: unknown; response: Response }, allowMissing: true): T | undefined;
function unwrap<T>(result: { data?: T; error?: unknown; response: Response }): T;
function unwrap<T>(result: { data?: T; error?: unknown; response: Response }, allowMissing = false): T | undefined {
  if (result.response.ok && result.data !== undefined) return result.data;
  if (allowMissing && result.response.status === 404) return undefined;
  throw new CuelightError(result.response.status, problemMessage(result.error, result.response.status));
}

// Losing an in-flight stream makes Chromium request the remaining range.
// Give control time to listen again before returning a terminal media error.
const contentBackoff = [250, 500, 1000, 1250, 1500];
const transient = ["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"];

async function fetchContent(request: Request, dispatcher?: Dispatcher) {
  const budget = new AbortController();
  const signal = AbortSignal.any([request.signal, budget.signal]);
  const timer = setTimeout(() => budget.abort(), 6000);
  const init = { dispatcher, signal };
  try {
    for (let attempt = 0; ; attempt++) {
      const wait = contentBackoff[attempt];
      try {
        const response = await fetch(request, init);
        if (!wait || ![502, 503, 504].includes(response.status)) return response;
        await response.body?.cancel();
      } catch (error) {
        const cause = error instanceof TypeError ? error.cause : undefined;
        if (!wait || !(cause instanceof Error) || !("code" in cause) || !transient.includes(String(cause.code))) throw error;
      }
      await delay(retryDelay(wait), undefined, { signal });
    }
  } finally {
    // Only bound the wait for headers. A healthy body can stream for hours.
    clearTimeout(timer);
  }
}

export class CuelightClient implements CuelightCatalog {
  readonly apiBase: string;
  private readonly token: string;
  private readonly dispatcher: Dispatcher | undefined;
  private readonly api;

  constructor(config: CuelightConfig) {
    this.apiBase = `${config.url.replace(/\/+$/, "")}/api/v1`;
    this.token = config.token;
    this.dispatcher = config.caFile ? new Agent({ connect: { ca: readFileSync(config.caFile, "utf8") } }) : undefined;
    this.api = createClient<paths>({
      baseUrl: this.apiBase,
      headers: { Authorization: `Bearer ${config.token}` },
      requestInitExt: this.dispatcher ? { dispatcher: this.dispatcher } : undefined,
      fetch: (request) => this.send(request),
    });
  }

  private async send(request: Request, retryContent = false): Promise<Response> {
    try {
      if (retryContent) return await fetchContent(request, this.dispatcher);
      return await fetch(request, this.dispatcher ? { dispatcher: this.dispatcher } : undefined);
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
      throw new CuelightError(502, `Cuelight at ${this.apiBase} is unreachable${cause}`);
    }
  }

  private reportSequence = 0;

  // Both already-open guides and their replacements use Cable's clock.
  // Allocate before any async work so a delayed opening report can't
  // overwrite a subsequent playing report.
  private nextReportSequence() {
    this.reportSequence = Math.max(Date.now(), this.reportSequence + 1);
    return this.reportSequence;
  }

  async screenContext(authorization: string, signal?: AbortSignal) {
    const response = await this.send(new Request(`${this.apiBase}/app/context`, {
      headers: { Authorization: authorization }, redirect: "error", signal,
    }));
    if (response.status === 401 || response.status === 403) return undefined;
    if (!response.ok) throw new CuelightError(response.status, "Screen context unavailable");
    return await response.json() as components["schemas"]["AppContext"] & { choiceRevision?: number };
  }

  async nominateAssets(grant: string, appToken: string, deploymentId: string, assets: { id: string; priority: number }[], signal: AbortSignal) {
    const response = await this.send(new Request(`${this.apiBase}/app-assets/nominations`, {
      method: "POST", redirect: "error", signal,
      headers: { Authorization: `Bearer ${grant}`, "X-Cuelight-App-Token": appToken, "Content-Type": "application/json" },
      body: JSON.stringify({ deploymentId, assets }),
    }));
    if (response.status !== 204) {
      await response.body?.cancel();
      throw new CuelightError(response.status, "Asset nominations unavailable");
    }
  }

  /** Relay only the guide's app calls. Never use the editor client or its operator token. */
  async guideRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { method } = request;
    const media = (method === "GET" || method === "HEAD") && /^\/api\/v1\/app\/media\/[\w-]+\/(content|thumbnail)$/.test(url.pathname);
    const events = method === "GET" && url.pathname === "/api/v1/app/remote/events";
    const sequence = method === "GET" && url.pathname === "/api/v1/app/signals:sequence";
    const tuning = method === "POST" && url.pathname === "/api/v1/app/remote/tuning";
    const controls = tuning || method === "POST" && (url.pathname === "/api/v1/app/remote/controls" ||
      url.pathname === "/api/v1/app/signals:exchange" || url.pathname === "/api/v1/app/choice");
    const renew = method === "POST" && url.pathname === "/api/v1/app/token:renew";
    if (!media && !events && !controls && !renew && !sequence) return new Response(null, { status: 404 });

    const target = new URL(this.apiBase);
    target.pathname = url.pathname;
    for (const key of media ? ["v"] : events ? ["after", "waitSeconds", "tuning"] : []) {
      const value = url.searchParams.get(key);
      if (value !== null) target.searchParams.set(key, value);
    }
    const token = media && url.searchParams.get("access_token");
    const auth = request.headers.get("Authorization") ?? (token ? `Bearer ${token}` : "");
    if (!/^Bearer [a-z0-9._~+/-]+=*$/i.test(auth)) return new Response(null, { status: 401 });
    const headers = new Headers({ Authorization: auth, "Accept-Encoding": "identity" });
    for (const key of ["Range", "If-Range", "If-None-Match", "Content-Type"]) {
      const value = request.headers.get(key);
      if (value) headers.set(key, value);
    }
    const seq = tuning || sequence ? this.nextReportSequence() : 0;
    const context = seq ? await this.screenContext(auth, request.signal) : undefined;
    if (seq && !context) return new Response(null, { status: 401 });
    if (sequence) return Response.json({ seq, choiceRevision: context?.choiceRevision }, { headers: { "Cache-Control": "no-store" } });
    const upstream = context && context.signals ? await bridgeLegacyGuide(request, seq, body =>
      this.send(new Request(`${this.apiBase}/app/signals:exchange`, {
        method, headers, signal: request.signal, redirect: "error", body: JSON.stringify(body),
      }))) : await this.send(new Request(target, {
      method, headers, signal: request.signal, redirect: "error",
      ...(controls ? { body: request.body, duplex: "half" as const } : {}),
    }), media && method === "GET" && url.pathname.endsWith("/content"));
    // Don't expose control's permissive CORS headers or let a media file
    // execute as a document in the guide's origin.
    const response = new Headers({
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    for (const key of ["Content-Type", "Content-Length", "Accept-Ranges", "Content-Range", "Cache-Control", "ETag", "Last-Modified"]) {
      const value = upstream.headers.get(key);
      if (value) response.set(key, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers: response });
  }

  async scopes(): Promise<string[]> {
    return unwrap(await this.api.GET("/operator/me")).scopes;
  }

  async media(id: string, signal?: AbortSignal): Promise<CuelightMedia | undefined> {
    return unwrap(await this.api.GET("/media/{mediaId}", { params: { path: { mediaId: id } }, signal, redirect: "error" }), true);
  }

  async listMedia(query: { cursor?: string; search?: string; kind?: "file" | "web"; limit?: number }): Promise<CuelightMediaPage> {
    return unwrap(await this.api.GET("/media", { params: { query: { cursor: query.cursor || undefined, search: query.search || undefined, kind: query.kind, limit: query.limit ?? 50 } } }));
  }

  async createPlaylist(input: PlaylistInput, conversionId: string, signal: AbortSignal): Promise<CuelightPlaylist> {
    return unwrap(await this.api.POST("/playlists", {
      params: { header: { "Idempotency-Key": `cable:editor:${conversionId}` } }, body: input, redirect: "error", signal,
    }));
  }

  async playlist(id: string): Promise<CuelightPlaylist | undefined> {
    return unwrap(await this.api.GET("/playlists/{playlistId}", { params: { path: { playlistId: id } } }), true);
  }

  async listPlaylists(query: { cursor?: string; limit?: number }): Promise<CuelightPlaylistPage> {
    return unwrap(await this.api.GET("/playlists", { params: { query: { cursor: query.cursor || undefined, limit: query.limit ?? 100 } } }));
  }

  /** Creates or finds the guide's Cuelight app media. */
  async ensureAppWebMedia(url: string, title: string): Promise<CuelightMedia> {
    const created = await this.api.POST("/media", { body: { kind: "web", url, title, appAccess: true } });
    const media = unwrap(created);
    if (media.appAccess) return media;
    const etag = created.response.headers.get("ETag") ?? `"v${media.version}"`;
    return unwrap(await this.api.PATCH("/media/{mediaId}", {
      params: { path: { mediaId: media.id }, header: { "If-Match": etag, "Idempotency-Key": crypto.randomUUID() } },
      body: { appAccess: true },
    }));
  }

  /** Streams a media thumbnail; the response is passed through as-is. */
  async thumbnail(id: string, version?: string, signal?: AbortSignal): Promise<Response> {
    const url = new URL(`${this.apiBase}/media/${encodeURIComponent(id)}/thumbnail`);
    if (version) url.searchParams.set("v", version);
    return this.send(new Request(url, { headers: { Authorization: `Bearer ${this.token}` }, redirect: "error", signal }));
  }
}

interface Entry<T> {
  expiresAt: number;
  value: Promise<T>;
}

/**
 * Briefly caches media and playlist reads so every guide refresh does not
 * fan out to Cuelight. Failures are not cached.
 */
export class CachedCatalog implements CuelightCatalog {
  private readonly entries = new Map<string, Entry<unknown>>();
  private readonly source: CuelightCatalog;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(source: CuelightCatalog, ttlMs = 30_000, now: () => number = Date.now) {
    this.source = source;
    this.ttlMs = ttlMs;
    this.now = now;
  }

  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const now = this.now();
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > now) return hit.value as Promise<T>;
    const value = load();
    this.entries.set(key, { expiresAt: now + this.ttlMs, value });
    value.catch(() => {
      if (this.entries.get(key)?.value === value) this.entries.delete(key);
    });
    if (this.entries.size > 2_000) {
      for (const [entryKey, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(entryKey);
    }
    return value;
  }

  media(id: string) {
    return this.cached(`media:${id}`, () => this.source.media(id));
  }

  playlist(id: string) {
    return this.cached(`playlist:${id}`, () => this.source.playlist(id));
  }
}
