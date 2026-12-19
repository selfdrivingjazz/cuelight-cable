import * as React from "react";
import { CuelightApp, mediaSources, type MediaAccess, type MediaSources } from "./cuelightApp";
import { localAsset, playbackAsset, streamingAsset, type AssetAccess } from "./assets";
import { bedSlot, type BedSlot } from "../server/shared/bed";
import { retryDelay } from "../server/shared/retry";
import { joinOffset } from "./playout";
import type { Occurrence, OccurrenceBed, Presentation } from "./presentation";
import { PictureBackground } from "./components/PictureBackground";
import { ChibaMandala } from "./components/SplashScreen";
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

// A long programme can outlive multiple local handles. Bound renewal during
// an error burst so an unreadable file still falls through to streaming.
const renewalCooldown = 10_000;

interface FileSurfaceProps {
  app?: MediaAccess;
  assets?: AssetAccess;
  occurrence: Occurrence;
  blur?: boolean;
  video?: React.RefObject<HTMLVideoElement | null>;
  position: React.RefObject<number>;
  muted?: boolean;
  volume?: number;
  onExpired(): void;
  onReady?(): void;
  onFailure?(): void;
  onBlocked?(): void;
}

/** Parent keys this by playbackKey and access mode, not by the current app token. */
export function FileSurface({ app, assets, occurrence, blur, video, position, muted = false, volume = 1, onExpired, onReady, onFailure, onBlocked }: FileSurfaceProps) {
  const image = React.useRef<HTMLImageElement>(null);
  const { media, artifactRevision } = occurrence;
  const file = assets && (media.kind === "video" || media.kind === "image") ? media.mediaId : undefined;
  const [sources, setSources] = React.useState<MediaSources & { local?: boolean }>(() =>
    file ? {} : mediaSources(app, media, artifactRevision));
  const fallbackVideo = React.useRef<HTMLVideoElement>(null);
  const videoRef = video ?? fallbackVideo;
  const started = React.useRef(false);
  const restart = occurrence.seekPolicy !== "live";
  const recovering = React.useRef<MediaSources | undefined>(undefined);
  const renewAfter = React.useRef(0);
  const deadline = React.useRef<number | undefined>(undefined);
  const prior = React.useRef(occurrence.id);
  React.useLayoutEffect(() => {
    if (prior.current === occurrence.id) return;
    prior.current = occurrence.id;
    position.current = 0;
    const element = videoRef.current;
    if (!element || !started.current) return;
    // A contiguous repeat normally wraps in the decoder. Only correct a
    // clipped cut, accumulated drift or a late restart-policy tune.
    const offset = joinOffset(occurrence, Date.now(), element.duration);
    if (offset === undefined) return;
    const distance = Math.abs(element.currentTime - offset);
    if (!occurrence.loop || (distance > 0.15 && Math.abs(element.duration - distance) > 0.15)) {
      element.currentTime = offset;
      if (element.paused) void element.play().catch(() => { if (element.isConnected) onFailure?.(); });
    }
  }, [occurrence, videoRef]);
  React.useEffect(() => {
    if (!assets || !file) return;
    if (sources.local) return () => streamingAsset(assets, "picture");
    let active = true;
    void playbackAsset(assets, "picture", file, artifactRevision, () => active).then(url => {
      if (!active) return;
      if (!url && assets.offline) return onFailure?.();
      started.current = false;
      setSources(url ? { src: url, local: true } : mediaSources(app, media, artifactRevision));
    });
    return () => {
      active = false;
      streamingAsset(assets, "picture");
    };
    // Identity is keyed by the parent. Never restart on a metadata refresh.
  }, [assets, app, file, artifactRevision]);
  const expired = () => {
    if (joinOffset(occurrence, Date.now(), Infinity) !== undefined) return false;
    onExpired();
    return true;
  };
  React.useLayoutEffect(() => {
    if (videoRef.current) videoRef.current.volume = volume;
  }, [volume, videoRef, sources.src]);
  React.useEffect(() => {
    if (occurrence.media.kind === "slate" || (!app && occurrence.hasThumbnail === false)) {
      if (joinOffset(occurrence, Date.now(), Infinity) === undefined) onExpired();
      else onReady?.();
    }
  }, [occurrence, app, onExpired, onReady]);
  const ready = () => {
    window.clearTimeout(deadline.current);
    if (!expired()) onReady?.();
  };
  const failed = async () => {
    window.clearTimeout(deadline.current);
    if (recovering.current === sources || expired()) return;
    recovering.current = sources;
    if (restart && videoRef.current?.currentTime) position.current = videoRef.current.currentTime;
    if (sources.local && assets && file && performance.now() >= renewAfter.current) {
      renewAfter.current = performance.now() + renewalCooldown;
      const fresh = await localAsset(assets, file, artifactRevision);
      if (recovering.current !== sources || expired()) return;
      if (fresh && fresh !== sources.src) {
        started.current = false;
        setSources({ src: fresh, local: true });
        return;
      }
    }
    if (assets?.offline) return onFailure?.();
    const next = mediaSources(app, occurrence.media, occurrence.artifactRevision);
    // The old grant may expire during a range request on a long programme.
    // Only retry on a new grant, never every time the same source errors.
    if (next.src && next.src !== sources.src) {
      if (sources.local && assets) streamingAsset(assets, "picture", artifactRevision);
      started.current = false;
      setSources(next);
    } else onFailure?.();
  };
  // A contiguous repeat can change the cut while keeping the same decoder.
  // Keep the original stall deadline, but recover against the current cut.
  const latestFailure = React.useRef(failed);
  React.useLayoutEffect(() => { latestFailure.current = failed; });
  const watch = () => {
    if ((!file && !(app instanceof CuelightApp)) || !sources.src) return;
    window.clearTimeout(deadline.current);
    deadline.current = window.setTimeout(() => void latestFailure.current(), 8000);
  };
  React.useLayoutEffect(() => {
    watch();
    return () => {
      recovering.current = undefined;
      window.clearTimeout(deadline.current);
    };
  }, [file, sources.src]);
  const start = (element: HTMLVideoElement) => {
    if (started.current) return;
    const offset = joinOffset(occurrence, Date.now(), element.duration);
    if (offset === undefined) { onExpired(); return; }
    started.current = true;
    const resume = restart ? position.current : offset;
    if (resume > 0) element.currentTime = resume;
    // Register before play: even a single-frame source can submit its
    // only frame before the playing promise settles.
    let presented = !element.videoWidth || typeof element.requestVideoFrameCallback !== "function";
    let startedPlaying = false;
    const reveal = () => {
      if (startedPlaying && presented && element.isConnected && !element.error) ready();
    };
    if (!presented) element.requestVideoFrameCallback(() => { presented = true; reveal(); });
    const playing = () => { startedPlaying = true; reveal(); };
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
  const className = "player-content-media";
  if (occurrence.media.kind === "slate" || (!app && occurrence.hasThumbnail === false)) {
    return <div className={`cable-station-slate ${className}`}>{occurrence.title}</div>;
  }
  if (occurrence.media.kind === "video" && sources.src) {
    return <>
      <video key={sources.src} ref={videoRef} className={className} src={sources.src} preload="auto" playsInline muted={muted} loop={occurrence.loop ?? false} onLoadedMetadata={(event) => start(event.currentTarget)} onError={failed}
        onTimeUpdate={restart ? event => {
          const element = event.currentTarget;
          if (element.readyState > 0 && !element.error && !element.seeking) position.current = element.currentTime;
        } : undefined}
        onWaiting={watch} onPlaying={() => window.clearTimeout(deadline.current)} />
      {blur && <PictureBackground key={`blur:${sources.src}`} source={videoRef} />}
    </>;
  }
  const poster = occurrence.hasThumbnail === false ? undefined : sources.poster;
  const src = occurrence.media.kind === "image" ? sources.src ?? poster : poster;
  if (!src) return null;
  return <>
    <img ref={image} className={className} src={src} alt={occurrence.title} onLoad={ready} onError={failed} />
    {blur && <PictureBackground source={image} />}
  </>;
}

/** No frame, decoder or full-size image in the grid. Keep the station art
 * underneath until the browser has actually decoded the new poster. */
export function StationStill({ app, occurrence, presentation, tuning }: { app?: MediaAccess; occurrence: Occurrence; presentation: Presentation; tuning?: boolean }) {
  const channel = presentation.channels.find(c => c.id === occurrence.channelId);
  const media = occurrence.media;
  const poster = occurrence.hasThumbnail !== false && (media.kind === "video" || media.kind === "image")
    ? mediaSources(app, media, undefined, occurrence.posterRevision).poster : undefined;
  return <div className={tuning ? "tune-transition" : "tune-transition station-preview"} role={tuning ? "status" : undefined}>
    <div className="tune-ident">
      <ChibaMandala />
      <b>{String(channel?.number ?? "").padStart(2, "0")}</b>
      <span>{tuning ? channel?.name : channel?.callsign}</span>
    </div>
    {poster && <img key={poster} className="station-poster" src={poster} alt="" onLoad={event => {
      const img = event.currentTarget;
      void img.decode().then(() => { img.style.visibility = "visible"; }, () => {});
    }} />}
  </div>;
}

export function GalleryOverlay({ occurrence, children }: { occurrence: Occurrence; children?: React.ReactNode }) {
  const attribution = [occurrence.artist, occurrence.credit !== occurrence.artist ? occurrence.credit : undefined].filter(Boolean).join(" · ");
  // Web programmes are interactive and have no safe corner: the credit is a
  // band that takes its own space (see .player-surface[data-band]) instead of
  // covering the app. Media keeps the corner overlay.
  return <aside className={occurrence.media.kind === "web" ? "cable-gallery cable-gallery-band" : "cable-gallery"} aria-label="Now playing">
    {children}<h1>{occurrence.title}</h1>{attribution && <p>{attribution}</p>}
  </aside>;
}

export function useAudioBed(ref: React.RefObject<HTMLAudioElement | null>, bed: OccurrenceBed | undefined, app: MediaAccess | undefined, volume: number, onBlocked: (blocked: boolean) => void, assets?: AssetAccess) {
  // Scalar schedule identity: metadata refreshes and visual cuts in the same
  // block do not affect the independent audio transport.
  const schedule = React.useMemo(() => bed && JSON.stringify([bed.startsAt, bed.tracks]), [bed]);
  const latest = React.useRef(bed);
  React.useLayoutEffect(() => { latest.current = bed; }, [bed]);
  React.useLayoutEffect(() => {
    if (ref.current) {
      const level = volume * (bed?.level ?? 0);
      ref.current.volume = level;
      ref.current.muted = level === 0;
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
    let local = false;
    let renewing = false;
    let renewAfter = 0;
    let retry: number | undefined;
    const clear = () => {
      if (assets) streamingAsset(assets, "bed");
      element.muted = true;
      if (element.hasAttribute("src")) {
        element.removeAttribute("src");
        element.load();
      }
      onBlocked(false);
    };
    const select = async (next: BedSlot) => {
      window.clearTimeout(retry);
      renewing = false;
      renewAfter = 0;
      const { mediaId, artifactRevision } = next.track;
      if (assets) clear();
      const cached = assets && await playbackAsset(assets, "bed", mediaId, artifactRevision, () => active && slot === next);
      if (!active || slot !== next || (!cached && assets?.offline)) return;
      element.muted = element.volume === 0;
      local = Boolean(cached);
      const url = cached || app.mediaUrl(mediaId, "content", artifactRevision);
      if (element.src !== url) element.src = url;
      else if (element.readyState > 0) loaded();
    };
    const sync = () => {
      window.clearTimeout(timer);
      if (!active || !latest.current) return;
      const now = Date.now();
      const next = bedSlot(latest.current, now);
      if (slot?.key !== next.key) {
        slot = next;
        void select(next);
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
    const recover = async () => {
      if (!slot || renewing) return;
      const current = slot;
      const { mediaId, artifactRevision } = current.track;
      if (assets && local && performance.now() >= renewAfter) {
        renewing = true;
        renewAfter = performance.now() + renewalCooldown;
        const fresh = await localAsset(assets, mediaId, artifactRevision);
        if (!active || current !== slot) return;
        renewing = false;
        if (fresh && fresh !== element.src) {
          // loaded() rejoins this independent bed at its wall-clock position.
          element.src = fresh;
          return;
        }
      }
      const url = app.mediaUrl(mediaId, "content", artifactRevision);
      if (!assets?.offline && (local || url !== element.src)) {
        if (local && assets) streamingAsset(assets, "bed", artifactRevision);
        local = false;
        element.src = url;
      } else if (assets || app instanceof CuelightApp) {
        clear();
        if (!assets?.offline) retry = window.setTimeout(() => void select(current), assets ? 15_000 : retryDelay(15_000));
      }
    };
    element.addEventListener("loadedmetadata", loaded);
    element.addEventListener("error", recover);
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.clearTimeout(retry);
      element.removeEventListener("loadedmetadata", loaded);
      element.removeEventListener("error", recover);
      document.removeEventListener("visibilitychange", sync);
      if (assets) streamingAsset(assets, "bed");
    };
  }, [app, assets, onBlocked, ref, schedule]);
}
