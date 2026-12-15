import * as React from "react";
import { mediaSources, type CuelightApp } from "./cuelightApp";
import { bedSlot, joinOffset, liveOccurrence, playbackKey, type BedSlot } from "./playout";
import type { Occurrence, OccurrenceBed, Presentation } from "./presentation";
import "./playback.css";

/** Schedules against wall clock (long blocks can exceed the browser timer limit). */
export function useBoundary(endsAt: string | undefined, advance: () => void) {
  React.useEffect(() => {
    if (!endsAt) return;
    const end = Date.parse(endsAt);
    let timer: number | undefined;
    const check = () => {
      window.clearTimeout(timer);
      const delay = end - Date.now();
      if (delay <= 0) advance();
      else timer = window.setTimeout(check, Math.min(delay, 2_147_483_647));
    };
    check();
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [endsAt, advance]);
}

interface FileSurfaceProps {
  app?: CuelightApp;
  occurrence: Occurrence;
  preview?: boolean;
  video?: React.RefObject<HTMLVideoElement | null>;
  muted?: boolean;
  volume?: number;
  onExpired(): void;
  onReady?(): void;
  onFailure?(): void;
  onBlocked?(): void;
}

/** Parent keys this by playbackKey and access mode, not by the current app token. */
export function FileSurface({ app, occurrence, preview, video, muted = false, volume = 1, onExpired, onReady, onFailure, onBlocked }: FileSurfaceProps) {
  const [sources, setSources] = React.useState(() => mediaSources(app, occurrence.media, occurrence.artifactRevision));
  const fallbackVideo = React.useRef<HTMLVideoElement>(null);
  const videoRef = video ?? fallbackVideo;
  const started = React.useRef(false);
  const expired = () => {
    if (joinOffset(occurrence, Date.now(), Infinity) !== undefined) return false;
    onExpired();
    return true;
  };
  React.useLayoutEffect(() => {
    if (videoRef.current) videoRef.current.volume = volume;
  }, [volume, videoRef, sources.src]);
  React.useEffect(() => {
    if (occurrence.media.kind === "slate") {
      if (joinOffset(occurrence, Date.now(), Infinity) === undefined) onExpired();
      else onReady?.();
    }
  }, [occurrence, onExpired, onReady]);
  const ready = () => { if (!expired()) onReady?.(); };
  const failed = () => {
    if (expired()) return;
    const next = mediaSources(app, occurrence.media, occurrence.artifactRevision);
    // The old grant may expire during a range request on a long programme.
    // Only retry on a new grant, never every time the same source errors.
    if (next.src && next.src !== sources.src) {
      started.current = false;
      setSources(next);
    } else onFailure?.();
  };
  const start = (element: HTMLVideoElement) => {
    if (started.current) return;
    const offset = joinOffset(occurrence, Date.now(), element.duration);
    if (offset === undefined) { onExpired(); return; }
    started.current = true;
    if (offset > 0) element.currentTime = offset;
    const playing = () => { if (element.isConnected) ready(); };
    void element.play().then(playing, (error: unknown) => {
      if (!element.isConnected || expired()) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      if (error instanceof DOMException && error.name === "NotAllowedError" && !element.muted) {
        element.muted = true;
        onBlocked?.();
        void element.play().then(playing, () => { if (element.isConnected) failed(); });
      } else failed();
    });
  };
  const className = preview ? "poster-preview-media" : "player-content-media";
  if (occurrence.media.kind === "slate") return <div className={`cable-station-slate ${className}`}>{preview ? "Cable" : occurrence.title}</div>;
  if (occurrence.media.kind === "video" && sources.src) {
    return <video ref={videoRef} className={className} src={sources.src} poster={sources.poster} preload="auto" playsInline muted={muted || preview} loop={occurrence.loop ?? false} onLoadedMetadata={(event) => start(event.currentTarget)} onError={failed} />;
  }
  const src = occurrence.media.kind === "image" ? sources.src ?? sources.poster : sources.poster;
  return <img className={className} src={src} alt={preview ? "" : occurrence.title} onLoad={ready} onError={preview ? (event) => { event.currentTarget.style.visibility = "hidden"; } : failed} />;
}

export function LivePreview({ app, occurrence, presentation }: { app?: CuelightApp; occurrence: Occurrence; presentation: Presentation }) {
  const [, redraw] = React.useReducer((value: number) => value + 1, 0);
  const current = liveOccurrence(presentation, occurrence.channelId, Date.now());
  useBoundary(current?.endsAt, redraw);
  return current ? <FileSurface key={`${playbackKey(current)}:${Boolean(app)}`} app={app} occurrence={current} onExpired={redraw} preview /> : null;
}

function galleryPreference(value: unknown): boolean | undefined {
  if (value === null || typeof value !== "object" || !("version" in value) || value.version !== 1 || !("galleryMode" in value)) return undefined;
  return typeof value.galleryMode === "boolean" ? value.galleryMode : undefined;
}

export function GalleryOverlay({ occurrence, byDefault }: { occurrence: Occurrence; byDefault: boolean }) {
  const [gallery, setGallery] = React.useState(() => {
    const value = new URLSearchParams(window.location.search).get("cuelightScreenContext");
    if (value) {
      try { return galleryPreference(JSON.parse(value)); } catch { return undefined; }
    }
    return undefined;
  });
  React.useEffect(() => {
    if (window.parent === window) return;
    const parentOrigin = location.ancestorOrigins?.[0] || (document.referrer && new URL(document.referrer).origin);
    const receive = (event: MessageEvent) => {
      if (event.source !== window.parent || (parentOrigin && event.origin !== parentOrigin) || event.data?.type !== "cuelight:screen-context") return;
      const value = galleryPreference(event.data.context);
      if (value !== undefined) setGallery(value);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, []);
  if (!(gallery ?? byDefault)) return null;
  const attribution = [occurrence.artist, occurrence.credit !== occurrence.artist ? occurrence.credit : undefined].filter(Boolean).join(" · ");
  return <aside className="cable-gallery" aria-label="Now playing"><h1>{occurrence.title}</h1>{attribution && <p>{attribution}</p>}</aside>;
}

export function useAudioBed(ref: React.RefObject<HTMLAudioElement | null>, bed: OccurrenceBed | undefined, app: CuelightApp | undefined, volume: number, onBlocked: (blocked: boolean) => void) {
  // Scalar schedule identity: metadata refreshes and visual cuts in the same
  // block do not affect the independent audio transport.
  const schedule = React.useMemo(() => bed && JSON.stringify([bed.startsAt, bed.tracks]), [bed]);
  const latest = React.useRef(bed);
  React.useLayoutEffect(() => { latest.current = bed; }, [bed]);
  React.useLayoutEffect(() => {
    if (ref.current) {
      ref.current.volume = volume * (bed?.level ?? 0);
      ref.current.muted = ref.current.volume === 0;
    }
  }, [ref, volume, bed?.level]);
  React.useEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (!schedule || !app || !latest.current) {
      if (element.hasAttribute("src")) {
        element.removeAttribute("src");
        element.load();
      }
      return;
    }
    let active = true;
    let slot: BedSlot | undefined;
    let timer: number | undefined;
    const sync = () => {
      window.clearTimeout(timer);
      if (!active || !latest.current) return;
      const now = Date.now();
      const next = bedSlot(latest.current, now);
      if (slot?.key !== next.key) {
        slot = next;
        const url = app.mediaUrl(next.track.mediaId, "content", next.track.artifactRevision);
        if (element.src !== url) element.src = url;
        else if (element.readyState > 0) loaded();
      }
      timer = window.setTimeout(sync, Math.max(1, next.endsAt - now));
    };
    const loaded = () => {
      if (!slot || !active) return;
      const now = Date.now();
      if (now >= slot.endsAt) { sync(); return; }
      const elapsed = Math.max(0, (now - slot.startsAt) / 1000);
      element.currentTime = Number.isFinite(element.duration) ? Math.min(elapsed, Math.max(0, element.duration - 0.05)) : elapsed;
      void element.play().then(() => { if (active) onBlocked(false); }, (error: unknown) => {
        if (active && error instanceof DOMException && error.name === "NotAllowedError") onBlocked(true);
      });
    };
    const recover = () => {
      if (!slot) return;
      const url = app.mediaUrl(slot.track.mediaId, "content", slot.track.artifactRevision);
      if (url !== element.src) element.src = url;
    };
    element.addEventListener("loadedmetadata", loaded);
    element.addEventListener("error", recover);
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      active = false;
      window.clearTimeout(timer);
      element.removeEventListener("loadedmetadata", loaded);
      element.removeEventListener("error", recover);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [app, onBlocked, ref, schedule]);
}
