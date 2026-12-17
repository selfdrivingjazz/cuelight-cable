import { useEffect, useRef, useState } from "react";
import type { components } from "../cuelight-api.d.ts";
import { AppAuthError, type CuelightApp } from "./cuelightApp";
import { globalRemoteAction, type GlobalRemoteAction } from "./remoteActions";
import type { RuntimeState } from "./state";

type Report = components["schemas"]["TuningReport"];

// Limits on the app wire are UTF-8 bytes, not JS string lengths. Avoid
// encoding ordinary short titles, and never split a Unicode code point.
function bounded(value: string, bytes: number) {
  if (value.length * 3 <= bytes) return value;
  const { read } = new TextEncoder().encodeInto(value, new Uint8Array(bytes));
  return value.slice(0, read);
}

function view(state: RuntimeState): Report | undefined {
  if (state.kind === "boot" || state.kind === "revision-loading") return;
  if (state.kind === "error") return { state: "error" };
  if (!("occurrence" in state)) return { state: "guide" };
  const { channelId, title } = state.occurrence;
  const channel = state.presentation.channels.find(c => c.id === channelId);
  if (!channel) return { state: "error" };
  const { id, name, number } = channel;
  return { state: state.kind === "player-ready" ? "playing" : state.kind === "player-failure" ? "error" : "opening",
    channel: { id, name: bounded(name, 512), number }, program: bounded(title, 2048) };
}

// A command is not a buffered phone key. Collect it only after the lineup
// loads, and acknowledge it from the next render, even on a same-channel tune.
export function useTuning(app: CuelightApp | undefined, state: RuntimeState, apply: (action: GlobalRemoteAction) => void, onAuthError: () => void) {
  const [receipt, acknowledge] = useState<{ ack: string; ackChannelId?: string; rejected: boolean }>();
  const latest = useRef({ state, apply });
  latest.current = { state, apply };
  const report = view(state);
  // A phone or local command can supersede an opening channel before its
  // first frame. Once superseded, returning later cannot confirm the old tune.
  if (receipt && !receipt.rejected && report && (receipt.ackChannelId !== report.channel?.id ||
      (receipt.ackChannelId === undefined && report.state !== "guide"))) {
    acknowledge({ ...receipt, rejected: true });
  }
  const payload = report && JSON.stringify({ ...report, ...receipt });
  useEffect(() => {
    if (!app || !payload) return;
    const controller = new AbortController();
    const { signal } = controller;
    const current: Report = JSON.parse(payload);
    let timer: number;
    const poll = async () => {
      try {
        const cmd = await app.tuning(current, AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
        if (signal.aborted) return;
        if (!cmd && current.ack && current.state !== "opening") return acknowledge(undefined);
        if (!cmd || cmd.id === current.ack) return void poll();
        const { state, apply } = latest.current;
        const action = Date.parse(cmd.expiresAt) > Date.now() && "presentation" in state && globalRemoteAction(state.presentation, state, cmd.key);
        const accepted = action && (action.type === "guide" || action.type === "tune" && (!cmd.channelId || action.occurrence.channelId === cmd.channelId));
        if (accepted) apply(action);
        acknowledge({ ack: cmd.id, ackChannelId: action && action.type === "tune" ? action.occurrence.channelId : undefined, rejected: !accepted });
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof AppAuthError) return onAuthError();
        timer = window.setTimeout(poll, 2_000);
      }
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [app, payload, onAuthError]);
}
