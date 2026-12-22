import type { components } from "../cuelight-api.d.ts";
import { tuneType, type LegacyCommand, type LegacyReport, type SignalExchange, type SignalPage } from "../server/shared/tuning";
import { ListingSnapshot, PresentationError, type OccurrenceMedia, type PresentationSource } from "./presentation";

/** A server refusal can be reported immediately, unlike a broken transfer. */
export class ListingHttpError extends PresentationError {}

export class GuideLinkError extends PresentationError {
  constructor(message: string) {
    super(message);
    this.name = "GuideLinkError";
  }
}

/** The Cuelight app API rejected the app token (expired, or the screen was reassigned). */
export class AppAuthError extends Error {
  constructor() {
    super("This screen's Cuelight access has expired.");
    this.name = "AppAuthError";
  }
}

export interface GuideSession {
  deploymentId: string;
  /** Present when a Cuelight node opened the page with an app token; absent in preview mode. */
  app?: CuelightApp;
}

interface LocationLike { origin: string; pathname: string; search: string; hash: string }
interface HistoryLike { state: unknown; replaceState(data: unknown, unused: string, url?: string | URL | null): void }
type Fetcher = typeof fetch;

/**
 * Reads `?deployment=<id>#cuelight-token=<t>&cuelight-api=<url>` and strips
 * the fragment so the token does not linger in the address bar or history.
 * Without both fragment values the guide runs in preview mode.
 */
export function readGuideSession(location: LocationLike, history: HistoryLike, fetcher?: Fetcher): GuideSession {
  const fragment = new URLSearchParams(location.hash.replace(/^#/, ""));
  const token = fragment.get("cuelight-token")?.trim() ?? "";
  const api = fragment.get("cuelight-api")?.trim() ?? "";
  if (location.hash) history.replaceState(history.state, "", `${location.pathname}${location.search}`);
  const deploymentId = new URLSearchParams(location.search).get("deployment")?.trim() ?? "";
  if (!deploymentId) throw new GuideLinkError("This guide link is missing its deployment.");
  // The controller's advertised origin may be unreachable from a tunnelled
  // screen. Cable relays the app API to its own configured controller.
  return { deploymentId, app: token && api ? new CuelightApp(token, `${location.origin}/api/v1`, fetcher) : undefined };
}

const renewMargin = 10 * 60_000;
const renewFallback = 60 * 60_000;

/** Cuelight app API (`{api}/app/*`) authenticated with the screen's app token, renewed before it expires. */
export class CuelightApp {
  readonly api: string;
  private current: string;
  private expiresAt: number | undefined;
  private readonly fetcher: Fetcher;
  private failed: AppAuthError | undefined;
  // undefined until discovery, null on controllers without choice fencing.
  private revision: number | null | undefined;

  constructor(token: string, api: string, fetcher: Fetcher = (input, init) => fetch(input, init)) {
    this.current = token;
    this.api = api.replace(/\/+$/, "");
    this.fetcher = fetcher;
  }

  get token(): string {
    return this.current;
  }

  /** Set once the app API has rejected the token. */
  get error(): AppAuthError | undefined {
    return this.failed;
  }

  reject(): AppAuthError {
    this.failed ??= new AppAuthError();
    return this.failed;
  }

  headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.current}`, Accept: "application/json" };
  }

  /** Delay until the next renewal: 10 minutes before expiry, or hourly while expiry is unknown. */
  renewDelay(now = Date.now()): number {
    if (this.expiresAt === undefined) return renewFallback;
    return Math.max(0, this.expiresAt - renewMargin - now);
  }

  /** Swaps the token for its successor (`POST {api}/app/token:renew`). */
  async renew(): Promise<void> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.api}/app/token:renew`, { method: "POST", cache: "no-store", credentials: "omit", headers: this.headers() });
    } catch {
      this.expireIfPast();
      throw new Error("The app token could not be renewed.");
    }
    if (response.status === 401 || response.status === 403) throw this.reject();
    if (!response.ok) {
      this.expireIfPast();
      throw new Error(`App token renewal returned HTTP ${response.status}.`);
    }
    const body = await response.json() as Partial<components["schemas"]["AppToken"]>;
    if (!body.token) throw new Error("App token renewal returned no token.");
    this.current = body.token;
    const expiresAt = body.expiresAt ? Date.parse(body.expiresAt) : NaN;
    this.expiresAt = Number.isNaN(expiresAt) ? undefined : expiresAt;
  }

  private expireIfPast() {
    if (this.expiresAt !== undefined && this.expiresAt <= Date.now()) this.reject();
  }

  /** Renews on schedule until stopped; retries failed renewals after a minute. */
  start(onError: (error: AppAuthError) => void): () => void {
    let timer: number | undefined;
    let stopped = false;
    const schedule = (delay: number) => {
      timer = window.setTimeout(() => {
        void this.renew().then(() => { if (!stopped) schedule(this.renewDelay()); }, (error: unknown) => {
          if (stopped) return;
          if (error instanceof AppAuthError) onError(error);
          else schedule(60_000);
        });
      }, delay);
    };
    schedule(this.renewDelay());
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }

  /** URL for <video>/<img>, which cannot send headers; the token rides as access_token. */
  mediaUrl(mediaId: string, part: "content" | "thumbnail", revision?: string): string {
    const query = new URLSearchParams({ access_token: this.token });
    if (revision) query.set("v", revision);
    return `${this.api}/app/media/${encodeURIComponent(mediaId)}/${part}?${query}`;
  }

  get choiceRevision() {
    return this.revision ?? undefined;
  }

  private observeChoice(revision?: number) {
    if (revision !== undefined && revision > (this.revision ?? -1)) this.revision = revision;
  }

  staleChoice(revision?: number) {
    return revision !== undefined && revision < (this.revision ?? -1);
  }

  async sequence(signal: AbortSignal) {
    const response = await this.fetcher(`${this.api}/app/signals:sequence`, {
      cache: "no-store", credentials: "omit", redirect: "error", headers: this.headers(), signal,
    });
    if (!response.ok) {
      if (response.status === 404 || response.status === 405) this.revision ??= null;
      return { ok: false, response } as const;
    }
    const { seq, choiceRevision } = await response.json() as { seq: number; choiceRevision?: number };
    this.observeChoice(choiceRevision);
    this.revision ??= null;
    return { ok: true, seq } as const;
  }

  // Only explicit local selections need a new revision. A stale gesture
  // never retries against a newer choice; refresh only for the next input.
  async claimChoice(expected = this.choiceRevision) {
    const signal = AbortSignal.timeout(5000);
    // Discover legacy support, but never adopt a revision learned after
    // the gesture as permission to replace somebody else's choice.
    if (this.revision === undefined && expected === undefined) await this.sequence(signal);
    if (expected === undefined) return this.revision === null;
    if (this.staleChoice(expected)) return false;
    const token = this.current;
    const response = await this.fetcher(`${this.api}/app/choice`, {
      method: "POST", credentials: "omit", redirect: "error", signal,
      headers: { ...this.headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ expectedChoiceRevision: expected }),
    });
    if ((response.status === 401 || response.status === 403) && token === this.current) throw this.reject();
    if (response.status === 412) {
      await this.sequence(signal);
      return false;
    }
    if (!response.ok) return false;
    const { choiceRevision } = await response.json() as { choiceRevision: number };
    this.observeChoice(choiceRevision);
    return choiceRevision === expected + 1 && choiceRevision === this.revision;
  }

  async exchange(report: SignalExchange, legacy: LegacyReport, signal: AbortSignal) {
    const token = this.current;
    const post = (path: string, body: unknown) => this.fetcher(`${this.api}/app/${path}`, {
      method: "POST", cache: "no-store", credentials: "omit", redirect: "error", signal,
      headers: { ...this.headers(), "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    let response: Response | undefined;
    // Reserve once per changed report; heartbeats reuse that sequence. A
    // replacement page can have a clock far behind the legacy proxy.
    if (report.state && report.seq === undefined) {
      const sequence = await this.sequence(signal);
      if (sequence.ok) report.seq = sequence.seq;
      else response = sequence.response;
    }
    response ??= await post("signals:exchange", report);
    // A rolled-back Cable lacks sequence allocation; old control lacks
    // exchange. Only a missing endpoint permits falling back to a legacy poll.
    if (response.status === 404 || response.status === 405) {
      await response.body?.cancel();
      response = await post("remote/tuning", legacy);
      // A controller upgrade between requests can bridge this last legacy
      // report with a later sequence. Reserve afresh for the next exchange.
      delete report.seq;
    }
    if ((response.status === 401 || response.status === 403) && token === this.current) throw this.reject();
    if (!response.ok) throw new Error(`Screen exchange returned HTTP ${response.status}.`);
    const page = await response.json() as (SignalPage | { command: LegacyCommand | null }) & { choiceRevision?: number };
    this.observeChoice(page.choiceRevision);
    if ("command" in page) {
      if (!page.command) return null;
      const { id, expiresAt, ...payload } = page.command;
      // Control may have upgraded between the probe and the legacy poll.
      // A bridged command belongs to the new mailbox, not to 0.5.2.
      const bridged = id.startsWith("sig:");
      return { id: bridged ? id.slice(4) : id, expiresAt, payload, type: tuneType, legacy: !bridged, stale: false };
    }
    return page.signal && { ...page.signal, choiceRevision: page.choiceRevision, legacy: false, stale: page.signal.generation !== page.generation };
  }

  /** One long-poll of the screen's remote events. */
  async remoteEvents(after: number, waitSeconds: number, signal: AbortSignal): Promise<RemoteEventPage> {
    const response = await this.fetcher(`${this.api}/app/remote/events?after=${after}&waitSeconds=${waitSeconds}&tuning=1`, { cache: "no-store", credentials: "omit", headers: this.headers(), signal });
    if (response.status === 401 || response.status === 403) throw this.reject();
    if (!response.ok) throw new Error(`Remote events returned HTTP ${response.status}.`);
    const page = await response.json() as Partial<components["schemas"]["AppRemoteEventPage"]> & { choiceRevision?: number };
    this.observeChoice(page.choiceRevision);
    const events: RemoteEvent[] = page.events ?? [];
    for (const event of events) this.observeChoice(event.choiceRevision);
    return { events, next: page.nextSequence ?? after, remote: page.remote, choiceRevision: page.choiceRevision };
  }
}

type ApiRemoteEvent = components["schemas"]["RemoteEvent"];
export type RemoteEvent = Omit<ApiRemoteEvent, "key"> & {
  choiceRevision?: number;
  key?: ApiRemoteEvent["key"] | `ChannelNumber:${number}`;
};

export interface RemoteEventPage {
  events: RemoteEvent[];
  choiceRevision?: number;
  next: number;
  remote?: RemoteDescriptor;
}

/** The node's active phone-remote session; the guide renders the QR for `url` when `showQr` is set. */
export type RemoteDescriptor = components["schemas"]["AppRemote"];

export const listingsDeadline = 180_000;
export const minimumCoverage = 60_000;

// Allow slow transfers but bound both silence and an endless trickle.
async function readListings<T>(owner: AbortSignal | undefined, run: (signal: AbortSignal, progress: () => void) => Promise<T>) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const deadline = setTimeout(abort, listingsDeadline);
  let timer = setTimeout(abort, 20_000);
  const progress = () => {
    clearTimeout(timer);
    timer = setTimeout(abort, 20_000);
  };
  try {
    owner?.throwIfAborted();
    owner?.addEventListener("abort", abort);
    return await run(controller.signal, progress);
  } finally {
    clearTimeout(deadline);
    clearTimeout(timer);
    owner?.removeEventListener("abort", abort);
  }
}

async function listingJSON(response: Response, progress: () => void): Promise<unknown> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    progress();
    const { done, value } = await reader.read();
    if (done) return JSON.parse(text + decoder.decode());
    text += decoder.decode(value, { stream: true });
  }
}

/** No screen API, credentials or deployment selection on the dedicated viewer origin. */
export class ViewerSource implements PresentationSource {
  async read(signal?: AbortSignal): Promise<unknown> {
    return readListings(signal, async (signal, progress) => {
      const response = await fetch("/viewer/presentation", { cache: "no-store", redirect: "error", signal });
      if (!response.ok) throw new ListingHttpError("Off air");
      return listingJSON(response, progress);
    });
  }

  mediaUrl(id: string) {
    return `${location.origin}/viewer/media/${encodeURIComponent(id)}/content`;
  }
}

export type MediaAccess = CuelightApp | ViewerSource;

export interface MediaSources {
  /** What the player loads: file bytes (absent in preview mode, without an app token) or a web page URL. */
  src?: string;
  poster?: string;
}

/**
 * Where the guide loads a programme's media from: files from Cuelight with an
 * app token, web pages from their own URL; thumbnails from Cuelight, or the
 * Cable thumbnail proxy in preview mode.
 */
export function mediaSources(app: MediaAccess | undefined, media: OccurrenceMedia, revision?: string, posterRevision?: string): MediaSources {
  if (media.kind === "slate") return {};
  if (app instanceof ViewerSource) return { src: media.kind === "web" ? media.url : app.mediaUrl(media.mediaId) };
  const live = app && !app.error ? app : undefined;
  const poster = live ? live.mediaUrl(media.mediaId, "thumbnail", posterRevision)
    : `/api/media/${encodeURIComponent(media.mediaId)}/thumbnail${posterRevision ? `?v=${encodeURIComponent(posterRevision)}` : ""}`;
  if (media.kind === "web") return { src: media.url, poster };
  return live ? { src: live.mediaUrl(media.mediaId, "content", revision), poster } : { poster };
}

/** Reads the live presentation the Cable server computes for a deployment. */
export class CableServerSource implements PresentationSource {
  private readonly deploymentId: string;
  private readonly fetcher: Fetcher;

  private snapshot?: ListingSnapshot;
  constructor(deploymentId: string, fetcher: Fetcher = (input, init) => fetch(input, init), readonly profile?: "720p" | "1080p") {
    this.deploymentId = deploymentId;
    this.fetcher = fetcher;
  }

  liveOnly = false;
  generatedAt = -Infinity;
  until = Infinity;
  private background = false;

  // Hydration can outlast several live polls. Pin the exact snapshot whose
  // validator we send so concurrent live deltas cannot evict its slices.
  fork(background = false) {
    const source = new CableServerSource(this.deploymentId, this.fetcher, this.profile);
    source.snapshot = this.snapshot;
    source.liveOnly = !background && this.liveOnly;
    source.generatedAt = this.generatedAt;
    source.until = this.until;
    source.background = background;
    return source;
  }

  read(signal?: AbortSignal): Promise<unknown> {
    return readListings(signal, (request, progress) => this.fetchListings(request, progress));
  }

  private async fetchListings(signal: AbortSignal, progress: () => void): Promise<unknown> {
    let response: Response;
    try {
      const headers = new Headers({ Accept: "application/json", "X-Cable-Slices": "1" });
      if (this.profile) headers.set("X-Cable-Profile", this.profile);
      // If a full guide has failed to revalidate for most of its horizon,
      // replenish playout first, just as at startup.
      if (!this.snapshot || this.liveOnly || (!this.background && this.until - Date.now() <= 2 * listingsDeadline)) {
        headers.set("X-Cable-Live", "1");
      }
      if (this.snapshot?.tag && this.until > Date.now() + minimumCoverage) headers.set("If-None-Match", this.snapshot.tag);
      response = await this.fetcher(`/api/deployments/${encodeURIComponent(this.deploymentId)}/presentation`, {
        cache: "no-store", headers, signal, priority: this.background ? "low" : "auto",
      });
    } catch {
      throw new PresentationError("The Cable guide could not be reached.");
    }
    if (response.status === 404) throw new GuideLinkError("This guide's deployment no longer exists.");
    let snapshot = this.snapshot;
    if (response.status !== 304 || !snapshot) {
      if (!response.ok) throw new ListingHttpError(`The Cable guide returned HTTP ${response.status}.`);
      let payload: unknown;
      try {
        payload = await listingJSON(response, progress);
      } catch {
        throw new PresentationError("The Cable guide returned invalid JSON.");
      }
      snapshot = ListingSnapshot.parse(payload, response.headers.get("ETag"), snapshot);
    }
    signal.throwIfAborted();
    const end = response.headers.get("X-Cable-Until");
    const unchanged = response.status === 304;
    const live = unchanged && end === null ? this.liveOnly : response.headers.get("X-Cable-Live") === "1";
    const stamp = response.headers.get("X-Cable-Generated-At");
    const generation = unchanged
      ? stamp === null ? this.generatedAt : Date.parse(stamp)
      : Date.parse(snapshot.value.revision.generatedAt);
    // Older servers only serve complete guides. Never invent coverage for a
    // partial response or treat a late response as proof a station is off air.
    const until = unchanged && end === null ? this.until : end === null && !live ? Infinity : Date.parse(end ?? "");
    if (!(generation >= this.generatedAt && until > Date.now() + minimumCoverage)) {
      throw new PresentationError("The Cable guide returned an invalid presentation.");
    }
    this.snapshot = snapshot;
    this.generatedAt = generation;
    this.until = until;
    this.liveOnly = live;
    this.background = false;
    return snapshot;
  }
}
