import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { withCancellation } from "./cancel";
import type { CuelightApp } from "./cuelightApp";
import { liveOccurrence } from "./playout";
import type { GlobalRemoteAction } from "./remoteActions";
import type { RuntimeState } from "./state";

interface Choice { channelId: string | null; signalId: string | null; causal: boolean }

export function useScreenResume(app: CuelightApp | undefined, state: RuntimeState, apply: (action: GlobalRemoteAction) => void,
  signalId: string | undefined, superseded: boolean) {
  const [path] = useState(() => `/api/deployments/${encodeURIComponent(new URLSearchParams(location.search).get("deployment") ?? "")}/screen/resume`);
  const [startup, setStartup] = useState<Choice>();
  const [waiting, setWaiting] = useState(Boolean(app));
  const [registration, setRegistration] = useState<"pending" | "active" | "unsupported" | "rejected">("pending");
  const active = registration === "active";
  const [interrupted, interrupt] = useState(false);
  const boot = useRef<number | undefined>(undefined);
  const sequence = useRef(0);
  const previous = useRef<Choice | undefined>(undefined);
  useEffect(() => {
    if (!app) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    const start = async () => {
      try {
        const saved = await withCancellation(signal, 2000, async request => {
          // Reserve once, before the registration's asynchronous authentication.
          // Retries reuse this ticket even when a response was lost.
          if (!boot.current) {
            const ticket = await app.sequence(request);
            if (!ticket.ok) return ticket.status;
            boot.current = (await ticket.json()).seq;
          }
          const response = await fetch(path, { method: "POST", headers: { ...app.headers(), "Content-Type": "application/json" },
            body: JSON.stringify({ boot: boot.current }), credentials: "omit", redirect: "error", signal: request });
          return response.ok ? await response.json() as Choice : response.status;
        });
        if (signal.aborted) return;
        if (typeof saved === "number") {
          if (saved >= 500 || saved === 408 || saved === 429) throw new Error(`Screen startup returned HTTP ${saved}`);
          const unsupported = saved === 404 || saved === 405;
          if (!unsupported) console.warn("Screen startup rejected", saved);
          setRegistration(unsupported ? "unsupported" : "rejected");
          return setWaiting(false);
        }
        setStartup(saved);
      } catch {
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
    previous.current = startup;
    if (startup.channelId && !interrupted && !signalId) {
      const occurrence = liveOccurrence(presentation, startup.channelId, Date.now());
      if (occurrence) apply({ type: "tune", occurrence });
    }
    setRegistration("active");
    setWaiting(false);
  }, [startup, presentation, active, apply, interrupted, signalId]);

  // Only a settled picture or the guide replaces the last choice. Keep the
  // signal ID even when local input supersedes the same channel's cause.
  const [write, setWrite] = useState<string>();
  useEffect(() => {
    const prior = previous.current;
    if (!active || !prior || !presentation) return;
    // A phone can supersede the saved signal before the new transport
    // opens. Invalidate its cause immediately without claiming playback.
    const opening = "occurrence" in state && state.kind !== "player-ready";
    if (opening && !(signalId ? superseded : interrupted)) return;
    const channelId = opening ? prior.channelId : state.kind === "player-ready" ? state.occurrence.channelId : null;
    const causal = signalId ? !superseded : prior.causal && !interrupted && prior.channelId === channelId;
    const choice = { channelId, signalId: signalId ?? prior.signalId, causal };
    if (prior.channelId === channelId && prior.signalId === choice.signalId && prior.causal === causal) return;
    previous.current = choice;
    setWrite(JSON.stringify({ boot: boot.current, seq: ++sequence.current, ...choice }));
  }, [active, presentation, state, signalId, superseded, interrupted]);
  useEffect(() => {
    if (!app || !write) return;
    let cancelled = false;
    let timer: number;
    const save = async () => {
      try {
        const response = await fetch(path, { method: "PUT", headers: { ...app.headers(), "Content-Type": "application/json" },
          body: write, credentials: "omit", redirect: "error", keepalive: true, signal: AbortSignal.timeout(5000) });
        if (response.ok) return;
        if (response.status < 500) return console.warn("Screen choice rejected", response.status);
      } catch { /* Retry the latest choice after a disconnect. */ }
      if (!cancelled) timer = window.setTimeout(save, 5000);
    };
    void save();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [app, path, write]);
  return { startup, waiting, registration, interrupted, interrupt };
}
