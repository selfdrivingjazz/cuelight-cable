import { useCallback, useEffect, useRef, useState } from "react";
import { accepted, boundedTitle, tunePayload, tuneType, type CableState, type LegacyReport, type SignalAck, type SignalExchange } from "../server/shared/tuning";
import { AppAuthError, type CuelightApp } from "./cuelightApp";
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

// Collect only once the lineup has loaded. Send the acknowledgement with
// the next render, including when the requested channel was already playing.
export function useTuning(app: CuelightApp | undefined, state: RuntimeState, apply: (action: GlobalRemoteAction) => void,
  onAuthError: () => void, revalidate: (signal: AbortSignal) => Promise<Presentation | undefined>) {
  const [receipt, acknowledge] = useState<Receipt>();
  const pending = useRef<{ id: string; controller: AbortController } | null>(null);
  const localInput = useCallback(() => {
    pending.current?.controller.abort();
    acknowledge(r => r && !r.superseded ? { ...r, superseded: true } : r);
  }, []);
  const latest = useRef({ state, apply });
  latest.current = { state, apply };
  const report = app && view(state);
  const target = receipt?.ack.status?.channelId;
  if (report && receipt?.ack.result === "accepted" && !receipt.superseded &&
      (target !== report.channel?.id || (!target && report.state !== "guide"))) localInput();
  const payload = report && JSON.stringify(report);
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
        const cmd = await app.exchange(exchange, legacy, AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
        if (signal.aborted) return;
        if (!cmd || ack?.id === cmd.id) return void poll();
        const { id } = cmd;
        const reply = (ack: SignalAck) => acknowledge({ ack, legacy: cmd.legacy });
        if (cmd.stale) return reply({ id, result: "ignored" });
        if (cmd.type !== tuneType) return reply({ id, result: "unsupported" });
        const { state, apply } = latest.current;
        const payload = tunePayload.safeParse(cmd.payload).data;
        if (!payload || !("presentation" in state)) return reply({ id, result: "failed" });
        const remaining = Date.parse(cmd.expiresAt) - Date.now();
        if (!(remaining > 0) || (pending.current?.id === id && pending.current.controller.signal.aborted)) {
          return reply({ id, result: "ignored" });
        }
        let action = globalRemoteAction(state.presentation, state, payload.key);
        if ("channelId" in payload && (action?.type !== "tune" || action.occurrence.channelId !== payload.channelId)) {
          // A create → add → tune can outrun the minute poll. Revalidate
          // once, preserving the exact ID even if the number was reused.
          const controller = new AbortController();
          pending.current = { id, controller };
          const refresh = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(Math.min(remaining, 2000))]);
          const listings = await revalidate(refresh);
          if (signal.aborted) return;
          pending.current = null;
          if (controller.signal.aborted || Date.parse(cmd.expiresAt) <= Date.now()) return reply({ id, result: "ignored" });
          action = listings && globalRemoteAction(listings, latest.current.state, payload.key);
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
