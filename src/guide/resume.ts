import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ledgerLimit, type ScreenChoice, type SignalAck } from "../server/shared/tuning";
import { withCancellation } from "./cancel";
import type { CuelightApp } from "./cuelightApp";
import { liveOccurrence } from "./playout";
import type { GlobalRemoteAction } from "./remoteActions";
import type { RuntimeState } from "./state";

type Ledger = ScreenChoice["ledger"];

function supersede(ledger: Ledger) {
  const index = ledger.findIndex(entry => entry.causal);
  if (index < 0) return ledger;
  const next = ledger.slice();
  next[index] = { ...ledger[index]!, causal: false };
  return next;
}

export function useScreenResume(app: CuelightApp | undefined, state: RuntimeState, apply: (action: GlobalRemoteAction) => void) {
  const [path] = useState(() => `/api/deployments/${encodeURIComponent(new URLSearchParams(location.search).get("deployment") ?? "")}/screen/resume`);
  const [startup, setStartup] = useState<ScreenChoice>();
  const [acknowledgedSeq, setAcknowledgedSeq] = useState(0);
  const [ledger, setLedger] = useState<Ledger>([]);
  const [applied, setApplied] = useState(false);
  const [waiting, setWaiting] = useState(Boolean(app));
  const [registration, setRegistration] = useState<"pending" | "active" | "unsupported" | "rejected">("pending");
  const active = registration === "active";
  const [interrupted, setInterrupted] = useState(false);
  const interrupt = useCallback(() => {
    setInterrupted(true);
    setLedger(supersede);
  }, []);
  const record = useCallback((ack: SignalAck) => {
    const { id, result } = ack;
    const causal = result === "accepted";
    if (causal) setApplied(true);
    const entry = { id, result, causal, at: Date.now(), channelId: (ack.status?.channelId as string | undefined) ?? null };
    setLedger(current => {
      if (current.some(item => item.id === id)) return current;
      const prior = causal ? supersede(current) : current;
      return [...(prior.length === ledgerLimit ? prior.slice(1) : prior), entry];
    });
  }, []);
  const boot = useRef<number | undefined>(undefined);
  const sequence = useRef(0);
  const previous = useRef<ScreenChoice | undefined>(undefined);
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
            if (!ticket.ok) return ticket.response.status;
            boot.current = ticket.seq;
          }
          const response = await fetch(path, { method: "POST", headers: { ...app.headers(), "Content-Type": "application/json" },
            body: JSON.stringify({ boot: boot.current }), credentials: "omit", redirect: "error", signal: request });
          return response.ok ? await response.json() as ScreenChoice : response.status;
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
    const resume = !interrupted && !applied;
    const now = Date.now();
    const occurrence = resume && startup.channelId ? liveOccurrence(presentation, startup.channelId, now) : undefined;
    // Registration can arrive after the guide ran out of data. Wait for the
    // next window before deciding that a saved channel has gone off air.
    if (resume && startup.channelId && !occurrence && presentation.coverageEnd !== undefined && now >= presentation.coverageEnd) return;
    previous.current = startup;
    if (occurrence) apply({ type: "tune", occurrence });
    // Resolutions collected during a failed registration must survive the
    // read. In particular a local cancellation wins over a lost prior ack.
    setLedger(current => {
      const saved = resume && (occurrence || !startup.channelId) ? startup.ledger : supersede(startup.ledger);
      if (!current.length) return saved;
      const ids = new Set(current.map(entry => entry.id));
      return [...saved.filter(entry => !ids.has(entry.id)), ...current].slice(-ledgerLimit);
    });
    setRegistration("active");
    setWaiting(false);
  }, [startup, presentation, active, apply, interrupted, applied]);

  // Only a settled picture or the guide replaces the last choice. Keep the
  // signal ID even when local input supersedes the same channel's cause.
  const [write, setWrite] = useState<{ seq: number; channelId: string | null; body: string }>();
  const channelId = state.kind === "player-ready" ? state.occurrence.channelId
    : presentation && !("occurrence" in state) ? null
    : write ? write.channelId : startup?.channelId;
  useEffect(() => {
    const prior = previous.current;
    if (!active || !prior || channelId === undefined) return;
    if (prior.channelId === channelId && prior.ledger === ledger) return;
    if (prior.channelId !== channelId && ledger.some(entry => entry.causal && entry.channelId !== channelId)) {
      setLedger(supersede);
      return;
    }
    previous.current = { channelId, ledger };
    const seq = ++sequence.current;
    setWrite({ seq, channelId, body: JSON.stringify({ boot: boot.current, seq, channelId, ledger }) });
  }, [active, channelId, ledger]);
  useEffect(() => {
    if (!app || !write) return;
    let cancelled = false;
    let timer: number;
    const save = async () => {
      try {
        const response = await fetch(path, { method: "PUT", headers: { ...app.headers(), "Content-Type": "application/json" },
          body: write.body, credentials: "omit", redirect: "error", keepalive: true, signal: AbortSignal.timeout(5000) });
        if (cancelled) return;
        if (response.ok) return setAcknowledgedSeq(write.seq);
        if (response.status < 500) return console.warn("Screen choice rejected", response.status);
      } catch {
        if (cancelled) return;
      }
      timer = window.setTimeout(save, 5000);
    };
    void save();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [app, path, write]);
  // A → B → A can leave B in SQLite even if its response never arrived.
  // The channel check also covers the render before the write effect runs.
  const requested = write ? write.channelId : startup?.channelId;
  const savedChannelId = active && (write?.seq ?? 0) === acknowledgedSeq && requested === channelId ? channelId : undefined;
  return { ledger, record, waiting, registration, interrupted, interrupt, savedChannelId };
}
