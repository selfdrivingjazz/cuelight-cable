import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CuelightApp } from "./cuelightApp";

interface AssetBridge {
  resolveAsset(id: string, sha256: string): Promise<string | null>;
  onFrameFailure(callback: (origin: string) => void): () => void;
}

declare global {
  interface Window { cuelightAssets?: AssetBridge }
}

export interface AssetAccess {
  bridge: AssetBridge;
  offline: boolean;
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

export function useNominations(app: CuelightApp | undefined, deploymentId: string | undefined, revision: string | undefined, channelId: string | undefined) {
  useEffect(() => {
    if (!app || !deploymentId || !revision) return;
    const controller = new AbortController();
    const refresh = async () => {
      try {
        const response = await fetch(`/api/deployments/${encodeURIComponent(deploymentId)}/assets`, {
          method: "POST", credentials: "omit", redirect: "error", cache: "no-store",
          headers: { ...app.headers(), "Content-Type": "application/json" }, body: JSON.stringify({ channelId }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
        });
        await response.body?.cancel();
      } catch {
        // A speculative download must never interrupt the current programme.
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 300_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [app, deploymentId, revision, channelId]);
}

/** A Chromium error document also fires load. Require an independent,
 * cache-free request to this site and listen for native navigation errors
 * (notably cross-origin HTTP failures, opaque to fetch). */
export function useFrameHealth(url: string | undefined, assets: AssetAccess | undefined, ready: () => void, failed: () => void) {
  const callbacks = useRef({ ready, failed });
  const [visible, setVisible] = useState(!assets);
  const loaded = useRef<() => void>(() => {});
  useLayoutEffect(() => { callbacks.current = { ready, failed }; });
  useLayoutEffect(() => {
    if (!url || !assets) return;
    let active = true;
    let navigated = false;
    let healthy = false;
    const controller = new AbortController();
    const { origin } = new URL(url);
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
    const unsubscribe = assets.bridge.onFrameFailure(site => { if (site === origin) fail(); });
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
  }, [assets, url]);
  return { visible, onLoad: assets ? () => loaded.current() : ready };
}
