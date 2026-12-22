import { useCallback, useEffect, useRef, useState } from "react";
import { accepted, boundedTitle, tunePayload, tuneType, type CableState, type LegacyReport, type SignalAck, type SignalExchange } from "../server/shared/tuning";
import { AppAuthError, type CuelightApp } from "./cuelightApp";
import { withCancellation } from "./cancel";
import { useScreenResume } from "./resume";
import { globalRemoteAction, type GlobalRemoteAction } from "./remoteActions";
import type { Presentation } from "./presentation";
import type { RuntimeState } from "./state";

function view(state: RuntimeState): CableState | undefined {
  if (state.kind === "boot" || state.kind === "revision-loading") return;
  if (state.kind === "error") return { state: "error" };
  if (!("occurrence" in state)) return { state: "guide" };
  const { channelId, title } = state.occurrence;
  const channel = state.presentation.channels.find(c => c.id === channelId);
  if (!channel) return { state: "error" };
  const { id, name, number } = channel;
  return { state: state.kind === "player-ready" ? "playing" : state.kind === "player-failure" ? "error" : "opening",
    channel: { id, name: boundedTitle(name, 512), number }, program: boundedTitle(title, 2048) };
}

interface Receipt { ack: SignalAck; legacy: boolean; superseded?: boolean }
interface PendingTune {
  id: string;
  controller: AbortController;
  base: Presentation["revision"];
  listings: Promise<Presentation | undefined>;
}

// Collect only once the lineup has loaded. Send the acknowledgement with
// the next render, including when the requested channel was already playing.
export function useTuning(app: CuelightApp | undefined, state: RuntimeState, apply: (action: GlobalRemoteAction) => void,
  onAuthError: () => void, revalidate: (signal: AbortSignal) => Promise<Presentation | undefined>) {
  const [receipt, acknowledge] = useState<Receipt>();
  const { startup, waiting, interrupted, interrupt } = useScreenResume(app, state, apply,
    receipt?.ack.result === "accepted" ? receipt.ack.id : undefined, Boolean(receipt?.superseded));
  // A new playback report replaces the exchange, not the command. Retain
  // even a settled read until its signal is acknowledged or superseded.
  const pending = useRef<PendingTune | null>(null);
  useEffect(() => () => {
    pending.current?.controller.abort();
    pending.current = null;
  }, [app]);
  const supersedeReceipt = useCallback(() => {
    acknowledge(r => r && !r.superseded ? { ...r, superseded: true } : r);
  }, []);
  const localInput = useCallback(() => {
    interrupt(true);
    pending.current?.controller.abort();
    supersedeReceipt();
  }, [interrupt, supersedeReceipt]);
  const latest = useRef({ state, apply, startup, interrupted });
  latest.current = { state, apply, startup, interrupted };
  const report = app && view(state);
  const target = receipt?.ack.status?.channelId;
  if (report && receipt?.ack.result === "accepted" && !receipt.superseded &&
      (target !== report.channel?.id || (!target && report.state !== "guide"))) supersedeReceipt();
  const payload = report && !(waiting && report.state === "guide") && JSON.stringify(report);
  useEffect(() => {
    if (!app || !payload) return;
    const controller = new AbortController();
    const { signal } = controller;
    const state: CableState = JSON.parse(payload);
    const ack = receipt?.ack;
    const causal = ack?.result === "accepted" && !receipt?.superseded;
    const exchange: SignalExchange = { state, waitSeconds: 10, ack: receipt?.legacy ? undefined : ack,
      causedBy: causal && !receipt?.legacy ? ack.id : undefined };
    const legacy: LegacyReport = receipt?.legacy ? { ...state, ack: receipt.ack.id,
      ackChannelId: target as string | undefined, rejected: !causal } : state;
    let timer: number;
    const poll = async () => {
      try {
        const cmd = await withCancellation(signal, 20_000, request => app.exchange(exchange, legacy, request));
        if (signal.aborted) return;
        if (!cmd || ack?.id === cmd.id) return void poll();
        const { id } = cmd;
        if (pending.current && pending.current.id !== id) {
          pending.current.controller.abort();
          pending.current = null;
        }
        const reply = (ack: SignalAck) => {
          pending.current = null;
          acknowledge({ ack, legacy: cmd.legacy });
        };
        if (cmd.stale) return reply({ id, result: "ignored" });
        if (cmd.type !== tuneType) return reply({ id, result: "unsupported" });
        const { state, apply } = latest.current;
        const payload = tunePayload.safeParse(cmd.payload).data;
        if (!payload || !("presentation" in state)) return reply({ id, result: "failed" });
        const remaining = Date.parse(cmd.expiresAt) - Date.now();
        if (!(remaining > 0) || pending.current?.controller.signal.aborted) {
          return reply({ id, result: "ignored" });
        }
        // The previous page may have saved the step but lost its ack. Never
        // compute another step relative to the channel just restored.
        const { startup, interrupted } = latest.current;
        if (startup?.signalId === id) {
          const channel = "occurrence" in state ? state.occurrence.channelId : null;
          if (interrupted || !startup.causal || startup.channelId !== channel || (payload.key === "Guide") !== !channel) {
            return reply({ id, result: "ignored" });
          }
          return reply(accepted(id, channel ?? undefined));
        }
        let action = globalRemoteAction(state.presentation, state, payload.key);
        if ("channelId" in payload && (pending.current || action?.type !== "tune" || action.occurrence.channelId !== payload.channelId)) {
          // A create → add → tune can outrun the minute poll. The original
          // deadline belongs to the signal, never its individual deliveries.
          if (!pending.current) {
            const controller = new AbortController();
            const listings = withCancellation(controller.signal, Math.min(remaining, 2000), revalidate);
            pending.current = { id, controller, base: state.presentation.revision, listings };
          }
          const tune = pending.current;
          const listings = await tune.listings;
          if (signal.aborted || pending.current !== tune) return;
          if (tune.controller.signal.aborted || Date.parse(cmd.expiresAt) <= Date.now()) return reply({ id, result: "ignored" });
          // The first delivery can finish before React commits the read.
          // On redelivery the guide may already have adopted a later edit.
          const current = latest.current.state;
          if (!("presentation" in current)) return reply({ id, result: "failed" });
          const acceptedListings = current.presentation.revision === tune.base ? listings : current.presentation;
          action = acceptedListings && globalRemoteAction(acceptedListings, current, payload.key);
          if (action?.type !== "tune" || action.occurrence.channelId !== payload.channelId) return reply({ id, result: "failed" });
        }
        if (!action || action.type === "off-air") return reply({ id, result: "failed" });
        apply(action);
        reply(accepted(id, action.type === "tune" ? action.occurrence.channelId : undefined));
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof AppAuthError) return onAuthError();
        timer = window.setTimeout(poll, 2_000);
      }
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [app, payload, receipt, target, onAuthError, revalidate]);
  return localInput;
}
