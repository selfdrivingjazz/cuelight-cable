import { useCallback, useEffect, useRef, useState } from "react";
import { accepted, boundedTitle, remoteTunePayload, tunePayload, tuneType, type CableState, type LegacyReport, type SignalAck, type SignalExchange } from "../server/shared/tuning";
import { AppAuthError, type CuelightApp } from "./cuelightApp";
import { withCancellation } from "./cancel";
import { useScreenResume } from "./resume";
import { liveOccurrence } from "./playout";
import { globalRemoteAction, type GlobalRemoteAction } from "./remoteActions";
import type { Presentation } from "./presentation";
import type { RuntimeState } from "./state";

function view(state: RuntimeState, savedChannelId: string | null | undefined): CableState | undefined {
  if (state.kind === "boot" || state.kind === "revision-loading") return;
  if (state.kind === "error") return { state: "error", lineupReady: false };
  // A channel that is opening or failed to save is not the return target.
  const saved = savedChannelId && state.presentation.channels.find(c => c.id === savedChannelId && c.enabled);
  const resumeLabel = savedChannelId === undefined ? undefined : saved ? boundedTitle(`${saved.number} ${saved.name}`, 512) : "Guide";
  if (!("occurrence" in state)) return { state: "guide", lineupReady: true, resumeLabel };
  const { channelId, title, id: programId, media } = state.occurrence;
  const channel = saved && saved.id === channelId ? saved : state.presentation.channels.find(c => c.id === channelId);
  if (!channel) return { state: "error", lineupReady: true, resumeLabel };
  const { id, name, number } = channel;
  return { state: state.kind === "player-ready" ? "playing" : state.kind === "player-failure" ? "error" : "opening",
    channel: { id, name: boundedTitle(name, 512), number }, program: boundedTitle(title, 2048),
    programId, mediaId: media.kind === "slate" ? undefined : media.mediaId, lineupReady: true, resumeLabel };
}

interface Receipt { ack: SignalAck; legacy: boolean; superseded?: boolean }
interface DeferredTune {
  command: { id: string; expiresAt: string; type: string; payload: unknown; legacy: boolean; stale: boolean; choiceRevision?: number };
  superseded: boolean;
}
interface PendingTune {
  id: string;
  controller: AbortController;
  base: Presentation["revision"];
  listings: Promise<Presentation | undefined>;
}

type LocalChoice = GlobalRemoteAction | "ChannelUp" | "ChannelDown" | "Back";

export interface Tuning {
  localInput(): void;
  choose(action: LocalChoice, revision?: number, source?: "dial"): Promise<void>;
}

// Collect only once the lineup has loaded. Send the acknowledgement with
// the next render, including when the requested channel was already playing.
export function useTuning(app: CuelightApp | undefined, state: RuntimeState, apply: (action: GlobalRemoteAction) => void,
  onAuthError: () => void, revalidate: (signal: AbortSignal) => Promise<Presentation | undefined>): Tuning {
  const [receipt, acknowledge] = useState<Receipt>();
  const { ledger, record, waiting, registration, interrupted, interrupt, savedChannelId } = useScreenResume(app, state, apply);
  const deferred = useRef<DeferredTune | null>(null);
  // A new playback report replaces the exchange, not the command. Retain
  // even a settled read until its signal is acknowledged or superseded.
  const pending = useRef<PendingTune | null>(null);
  useEffect(() => () => {
    pending.current?.controller.abort();
    pending.current = null;
    deferred.current = null;
  }, [app]);
  const supersedeReceipt = useCallback(() => {
    acknowledge(r => r && !r.superseded ? { ...r, superseded: true } : r);
  }, []);
  const localInput = useCallback(() => {
    interrupt();
    // Cancellation is a resolution, even when the exchange that would
    // acknowledge it gets aborted by this same change of picture.
    if (deferred.current) {
      deferred.current.superseded = true;
      record({ id: deferred.current.command.id, result: "ignored" });
    }
    if (pending.current) {
      record({ id: pending.current.id, result: "ignored" });
      pending.current.controller.abort();
    }
    supersedeReceipt();
  }, [interrupt, record, supersedeReceipt]);
  const latest = useRef({ state, apply, ledger, interrupted });
  latest.current = { state, apply, ledger, interrupted };
  const choices = useRef<{ action: LocalChoice; revision?: number; source?: "dial" }[]>([]);
  useEffect(() => () => { choices.current = []; }, [app]);
  const choose = useCallback(async (input: LocalChoice, captured = app?.choiceRevision, source?: "dial") => {
    const queue = choices.current;
    if (input === "Back" && !queue.length && !("occurrence" in latest.current.state)) return;
    if (typeof input !== "string" && input.type === "off-air") return;
    queue.push({ action: input, revision: captured, source });
    if (queue.length > 1) return;

    // The iterator includes gestures appended during a claim. Only our own
    // uninterrupted sequence of successes can authorize a queued gesture.
    // A dial remains pinned to the first digit even within that sequence.
    let first: number | undefined;
    let last: number | undefined;
    let channel: string | undefined;
    try {
      for (const { action, revision, source } of queue) {
        const before = latest.current.state;
        if (queue !== choices.current || !("presentation" in before)) return;
        if (last !== app?.choiceRevision) {
          first = last = undefined;
          channel = undefined;
        }
        const chained = !source && first !== undefined && last !== undefined &&
          revision !== undefined && revision >= first && revision <= last;
        const expected = chained ? last : revision;
        if (expected !== app?.choiceRevision) continue;

        // Claiming promotes a temporary guide. Resolve the actual queued
        // step first, even if the preceding tap has not rendered yet.
        let resolved: GlobalRemoteAction | undefined;
        if (action === "Back") resolved = { type: "guide" };
        else if (typeof action === "string") {
          resolved = globalRemoteAction(before.presentation, before, action, Date.now(), channel);
        } else resolved = action;
        if (!resolved || resolved.type === "off-air") continue;
        if (app) {
          if (typeof action !== "string" && action.type === "tune" &&
              !liveOccurrence(before.presentation, action.occurrence.channelId, Date.now())) continue;
          try {
            if (!await app.claimChoice(expected)) continue;
          } catch (error) {
            if (error instanceof AppAuthError) return onAuthError();
            console.warn("Could not register the channel choice");
            continue;
          }
          if (queue !== choices.current) return;
          if (expected !== undefined && app.choiceRevision !== expected + 1) continue;
          first ??= expected;
          last = app.choiceRevision;
        }
        const { state, apply } = latest.current;
        if (!("presentation" in state)) return;
        if (app && resolved.type === "tune") {
          // Keep the validated channel, but join its live cut after the RTT.
          const occurrence = liveOccurrence(state.presentation, resolved.occurrence.channelId, Date.now());
          if (!occurrence) continue;
          resolved = { type: "tune", occurrence };
        }
        if (resolved.type === "tune") channel = resolved.occurrence.channelId;
        localInput();
        apply(resolved);
      }
    } finally {
      queue.length = 0;
    }
  }, [app, localInput, onAuthError]);
  const report = app && view(state, savedChannelId);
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
    const legacy: LegacyReport = { state: state.state, channel: state.channel, program: state.program };
    if (receipt?.legacy) {
      legacy.ack = receipt.ack.id;
      legacy.ackChannelId = target as string | undefined;
      legacy.rejected = !causal;
    }
    let timer: number;
    const poll = async () => {
      try {
        // Registration can finish while the mailbox is long-polling. Pick
        // up the held command on that render, without requiring redelivery.
        const held = deferred.current;
        const cmd: DeferredTune["command"] | null = held && (registration !== "pending" || held.superseded || Date.parse(held.command.expiresAt) <= Date.now())
          ? held.command : await withCancellation(signal, 20_000, request => app.exchange(exchange, legacy, request));
        if (signal.aborted) return;
        if (!cmd || (ack?.id === cmd.id && !receipt?.superseded)) return void poll();
        const { id } = cmd;
        if (held && held.command.id !== id) {
          record({ id: held.command.id, result: "ignored" });
          deferred.current = null;
        }
        if (pending.current && pending.current.id !== id) {
          record({ id: pending.current.id, result: "ignored" });
          pending.current.controller.abort();
          pending.current = null;
        }
        const reply = (ack: SignalAck) => {
          pending.current = null;
          deferred.current = null;
          record(ack);
          acknowledge({ ack, legacy: cmd.legacy });
        };
        if (cmd.stale || app.staleChoice(cmd.choiceRevision)) return reply({ id, result: "ignored" });
        const schema = cmd.type === tuneType ? tunePayload : cmd.type === "remote.tune.v1" ? remoteTunePayload : undefined;
        if (!schema) return reply({ id, result: "unsupported" });
        const { state, apply } = latest.current;
        const payload = schema.safeParse(cmd.payload).data;
        if (!payload) return reply({ id, result: "failed" });
        const remaining = Date.parse(cmd.expiresAt) - Date.now();
        if (!(remaining > 0) || pending.current?.controller.signal.aborted || deferred.current?.superseded) {
          return reply({ id, result: "ignored" });
        }
        // A repeated delivery can only repeat an outcome, never an action.
        // Never re-attribute playback after a local or subsequent tune.
        const { ledger, interrupted } = latest.current;
        const resolved = ledger.find(entry => entry.id === id);
        if (resolved) {
          if (resolved.result !== "accepted") return reply({ id, result: resolved.result });
          const channel = "occurrence" in state ? state.occurrence.channelId : null;
          return reply(resolved.causal && resolved.channelId === channel && "presentation" in state
            ? accepted(id, channel ?? undefined) : { id, result: "ignored" });
        }
        const step = payload.key === "ChannelUp" || payload.key === "ChannelDown";
        // Even Guide or a named tune can be a replay superseded by phone
        // input on either page. Only a replacement in the single-command
        // mailbox is known to be newer than the command seen at launch.
        const replacement = held && held.command.id !== id;
        if (registration === "rejected") return reply({ id, result: "ignored" });
        if (registration === "pending" && (step || interrupted || !replacement)) {
          deferred.current ??= { command: cmd, superseded: false };
          timer = window.setTimeout(poll, Math.min(remaining, 500));
          return;
        }
        if (!("presentation" in state)) return reply({ id, result: "failed" });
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
          if (tune.controller.signal.aborted || app.staleChoice(cmd.choiceRevision) || Date.parse(cmd.expiresAt) <= Date.now()) return reply({ id, result: "ignored" });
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
  }, [app, payload, receipt, target, onAuthError, revalidate, registration, record]);
  return { localInput, choose };
}
