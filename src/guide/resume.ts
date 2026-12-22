import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CuelightApp } from "./cuelightApp";
import { liveOccurrence } from "./playout";
import type { GlobalRemoteAction } from "./remoteActions";
import type { RuntimeState } from "./state";

interface Startup { boot: number; channelId: string | null }

export function useScreenResume(app: CuelightApp | undefined, state: RuntimeState, apply: (action: GlobalRemoteAction) => void) {
  const [path] = useState(() => `/api/deployments/${encodeURIComponent(new URLSearchParams(location.search).get("deployment") ?? "")}/screen/resume`);
  const [startup, setStartup] = useState<Startup>();
  const [waiting, setWaiting] = useState(Boolean(app));
  const [active, setActive] = useState(false);
  const interrupted = useRef(false);
  const sequence = useRef(0);
  const previous = useRef<string | null>(null);
  useEffect(() => {
    if (!app) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    const start = async () => {
      try {
        const response = await fetch(path, { method: "POST", headers: app.headers(), credentials: "omit", redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) });
        // Older Cable servers do not have this endpoint.
        if (response.status >= 400 && response.status < 500) return setWaiting(false);
        if (!response.ok) throw new Error(`Screen startup returned HTTP ${response.status}`);
        const saved: Startup = await response.json();
        if (!signal.aborted) setStartup(saved);
      } catch {
        // Keep tuning available while the controller recovers.
        if (!signal.aborted) {
          setWaiting(false);
          timer = window.setTimeout(start, 5000);
        }
      }
    };
    void start();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [app, path]);

  const presentation = "presentation" in state ? state.presentation : undefined;
  useLayoutEffect(() => {
    if (!startup || !presentation || active) return;
    previous.current = startup.channelId;
    if (startup.channelId && !interrupted.current) {
      const occurrence = liveOccurrence(presentation, startup.channelId, Date.now());
      if (occurrence) apply({ type: "tune", occurrence });
    }
    // Never persist or report the temporary guide before the tune commits.
    setActive(true);
    setWaiting(false);
  }, [startup, presentation, active, apply]);

  const [channelId, setChannelId] = useState<string | null>();
  useEffect(() => {
    if (!active) return;
    if (state.kind === "player-ready") setChannelId(state.occurrence.channelId);
    else if (presentation && !("occurrence" in state)) setChannelId(null);
  }, [active, presentation, state]);
  useEffect(() => {
    if (!app || !startup || !active || channelId === undefined || previous.current === channelId) return;
    previous.current = channelId;
    const body = JSON.stringify({ boot: startup.boot, seq: ++sequence.current, channelId });
    let cancelled = false;
    let timer: number;
    const save = async () => {
      try {
        const response = await fetch(path, { method: "PUT", headers: { ...app.headers(), "Content-Type": "application/json" },
          body, credentials: "omit", redirect: "error", keepalive: true, signal: AbortSignal.timeout(5000) });
        if (response.ok || response.status < 500) return;
      } catch { /* Retry the latest choice after a disconnect. */ }
      if (!cancelled) timer = window.setTimeout(save, 5000);
    };
    void save();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [active, app, channelId, path, startup]);
  return { interrupted, waiting };
}
