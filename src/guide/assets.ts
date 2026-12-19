import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CuelightApp } from "./cuelightApp";

interface AssetBridge {
  resolveAsset(id: string, sha256: string): Promise<string | null>;
  joinAsset?(id: string, sha256: string): Promise<string | null>;
  onFrameFailure(callback: (failure: { frameName: string; origin: string }) => void): () => void;
}

declare global {
  interface Window { cuelightAssets?: AssetBridge }
}

export interface AssetAccess {
  bridge: AssetBridge;
  offline: boolean;
  nominated: { current: Promise<boolean> | undefined };
}

/** Only the local bridge gets the digest. The server accepts no file list. */
export async function localAsset({ bridge }: AssetAccess, id: string, digest?: string) {
  if (!digest || !/^[0-9a-f]{64}$/.test(digest)) return null;
  const { promise, resolve } = Promise.withResolvers<null>();
  const timer = window.setTimeout(() => resolve(null), 1500);
  try {
    return await Promise.race([bridge.resolveAsset(id, digest), promise]);
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

/** A warm hit never waits on Cable. On a miss both transports join the
 * signed download, not a second HTTP stream racing the native cache. */
export async function playbackAsset(assets: AssetAccess, id: string, digest: string | undefined, active: () => boolean) {
  const local = await localAsset(assets, id, digest);
  if (local || assets.offline || !digest || !assets.bridge.joinAsset || !active()) return local;
  if (!await assets.nominated.current || !active()) return null;
  // The bridge bounds the foreground request, including a manifest poll.
  return assets.bridge.joinAsset(id, digest).catch(() => null);
}

function spareBandwidth() {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (connection?.saveData || (connection?.effectiveType && connection.effectiveType !== "4g")) return false;
  const video = document.querySelector<HTMLVideoElement>(".player-viewport video");
  if (!video || !video.currentSrc.startsWith("cuelight-asset:")) return false;
  for (const element of document.querySelectorAll<HTMLMediaElement>(".player-surface :is(video,audio)[src]")) {
    if (element.paused || element.seeking || element.readyState < 4) return false;
    const { buffered, currentTime, duration } = element;
    let ahead = 0;
    for (let i = 0; i < buffered.length; i++) {
      if (buffered.start(i) <= currentTime) ahead = buffered.end(i) - currentTime;
    }
    if (ahead < Math.min(12, duration - currentTime - 0.05)) return false;
  }
  return true;
}

export function useNominations(app: CuelightApp | undefined, deploymentId: string | undefined, revision: string | undefined,
  channelId: string | undefined, profile: "720p" | "1080p", settling: boolean) {
  const nominated = useRef<Promise<boolean> | undefined>(undefined);
  useLayoutEffect(() => {
    if (!app || !deploymentId || !revision || settling) return;
    const controller = new AbortController();
    const lookaheadOnly = !window.cuelightAssets?.joinAsset;
    let adjacent = false;
    const refresh = async () => {
      try {
        const response = await fetch(`/api/deployments/${encodeURIComponent(deploymentId)}/assets`, {
          method: "POST", credentials: "omit", redirect: "error", cache: "no-store",
          headers: { ...app.headers(), "Content-Type": "application/json" },
          body: JSON.stringify(channelId ? { channelId, profile, revision, adjacent, lookaheadOnly } : {}),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]),
        });
        await response.body?.cancel();
        return response.status === 204;
      } catch {
        return false;
      }
    };
    const publish = () => { nominated.current = refresh(); };
    publish();
    let dwell: number | undefined;
    const reset = () => {
      window.clearTimeout(dwell);
      if (adjacent) { adjacent = false; publish(); }
      dwell = window.setTimeout(() => {
        if (!spareBandwidth()) return;
        adjacent = true;
        publish();
      }, 20_000);
    };
    if (channelId && !lookaheadOnly) {
      document.addEventListener("playing", reset, true);
      document.addEventListener("waiting", reset, true);
      reset();
    }
    const timer = channelId ? window.setInterval(() => {
      if (adjacent && !spareBandwidth()) adjacent = false;
      publish();
    }, 300_000) : undefined;
    return () => {
      controller.abort();
      nominated.current = undefined;
      window.clearInterval(timer);
      window.clearTimeout(dwell);
      document.removeEventListener("playing", reset, true);
      document.removeEventListener("waiting", reset, true);
    };
  }, [app, deploymentId, revision, channelId, profile, settling]);
  return nominated;
}

/** A Chromium error document also fires load. Require an independent,
 * cache-free request to this site and listen for native navigation errors
 * (notably cross-origin HTTP failures, opaque to fetch). */
export function useFrameHealth(url: string | undefined, assets: AssetAccess | undefined, ready: () => void, failed: () => void) {
  const callbacks = useRef({ ready, failed });
  const [visible, setVisible] = useState(!assets);
  // Match the direct child through redirects, not a site shared by several
  // frames. A retry mounts a new frame, so late failures cannot take it down.
  const bridge = assets?.bridge;
  const frameName = useMemo(() => url && bridge
    ? Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("")
    : undefined, [url, bridge]);
  const loaded = useRef<() => void>(() => {});
  useLayoutEffect(() => { callbacks.current = { ready, failed }; });
  useLayoutEffect(() => {
    if (!url || !assets) return;
    let active = true;
    let navigated = false;
    let healthy = false;
    const controller = new AbortController();
    const fail = () => {
      if (!active) return;
      active = false;
      setVisible(false);
      callbacks.current.failed();
    };
    const deadline = window.setTimeout(fail, 10_000);
    const reveal = () => {
      if (!active || !navigated || !healthy) return;
      window.clearTimeout(deadline);
      setVisible(true);
      callbacks.current.ready();
    };
    loaded.current = () => { navigated = true; reveal(); };
    const unsubscribe = assets.bridge.onFrameFailure(failure => { if (failure.frameName === frameName) fail(); });
    const probe = async () => {
      if (!active) return;
      if (assets.offline || !navigator.onLine) return fail();
      try {
        const response = await fetch(url, {
          method: "HEAD", mode: "no-cors", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        });
        if (!response.ok && response.type !== "opaque" && response.status !== 405) return fail();
        if (!healthy) { healthy = true; reveal(); }
      } catch { fail(); }
    };
    void probe();
    const timer = window.setInterval(probe, 15_000);
    return () => {
      active = false;
      unsubscribe();
      controller.abort();
      window.clearTimeout(deadline);
      window.clearInterval(timer);
    };
  }, [assets, url, frameName]);
  return { frameName, visible, onLoad: assets ? () => loaded.current() : ready };
}
