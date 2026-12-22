import type { Occurrence, Presentation } from "./presentation";
import { liveOccurrence, playbackKey } from "./playout";

export type RuntimeState =
  | { kind: "boot" }
  | { kind: "revision-loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; presentation: Presentation; selectedId: string | null; mode: "guide" | "player" | "placard" }
  | { kind: "stale-offline"; presentation: Presentation; selectedId: string | null }
  | { kind: "empty-lineup"; presentation: Presentation }
  | { kind: "warming"; presentation: Presentation; occurrence: Occurrence }
  | { kind: "player-opening"; presentation: Presentation; occurrence: Occurrence; retrying?: boolean }
  | { kind: "player-ready"; presentation: Presentation; occurrence: Occurrence; transportKey?: string }
  | { kind: "player-failure"; presentation: Presentation; occurrence: Occurrence; message: string; gap?: boolean }
  | { kind: "diagnostics"; presentation: Presentation };
 
export type RuntimeAction =
  | { type: "START_REVISION_LOAD" }
  | { type: "REVISION_FAILED"; message: string }
  | { type: "RETRY_REVISION" }
  | { type: "SYNC_REVISION"; presentation: Presentation }
  | { type: "REFRESH_REVISION"; presentation: Presentation; now: number; holdChannel?: boolean }
  | { type: "ADVANCE_LIVE"; now: number; holdChannel?: boolean }
  | { type: "SELECT_CHANNEL"; channelId: string }
  | { type: "SELECT_PROGRAM"; occurrence: Occurrence }
  | { type: "TUNE_LIVE"; occurrence: Occurrence }
  | { type: "ARTIFACT_READY" }
  | { type: "PLAYER_READY" }
  | { type: "PLAYER_FAILED"; message: string }
  | { type: "RETRY_PLAYER" }
  | { type: "BACK_TO_GUIDE" }
  | { type: "OPEN_PLACARD" }
  | { type: "OPEN_DIAGNOSTICS" };

export const initialRuntimeState: RuntimeState = { kind: "boot" };

export function runtimeReducer(state: RuntimeState, action: RuntimeAction): RuntimeState {
  switch (action.type) {
    case "START_REVISION_LOAD":
    case "RETRY_REVISION":
      return { kind: "revision-loading" };
    case "REVISION_FAILED":
      return { kind: "error", message: action.message };
    case "SYNC_REVISION":
      return action.presentation.occurrences.length === 0
        ? { kind: "empty-lineup", presentation: action.presentation }
        : action.presentation.bridge.state !== "online" || action.presentation.revision.stale
          ? { kind: "stale-offline", presentation: action.presentation, selectedId: null }
          : { kind: "ready", presentation: action.presentation, selectedId: null, mode: "guide" };
    case "REFRESH_REVISION": {
      // Periodic live refresh: adopt programming edits without leaving the current view.
      if (!("presentation" in state)) return state;
      if (state.kind === "ready" || state.kind === "stale-offline" || state.kind === "empty-lineup") {
        const synced = runtimeReducer(state, { type: "SYNC_REVISION", presentation: action.presentation });
        const selectedId = "selectedId" in state ? state.selectedId : null;
        if (synced.kind === "ready") return { ...synced, selectedId, mode: state.kind === "ready" ? state.mode : "guide" };
        if (synced.kind === "stale-offline") return { ...synced, selectedId };
        return synced;
      }
      return "occurrence" in state
        ? reconcilePlayer(state, action.presentation, action.now, action.holdChannel)
        : { ...state, presentation: action.presentation };
    }
    case "ADVANCE_LIVE":
      return "occurrence" in state ? reconcilePlayer(state, state.presentation, action.now, action.holdChannel) : state;
    case "SELECT_CHANNEL":
      if (state.kind !== "ready" && state.kind !== "stale-offline") return state;
      return { ...state, selectedId: action.channelId };
    case "SELECT_PROGRAM":
      if (state.kind !== "ready" && state.kind !== "stale-offline") return state;
      return { kind: "warming", presentation: state.presentation, occurrence: action.occurrence };
    case "TUNE_LIVE":
      if (!("presentation" in state)) return state;
      if ((state.kind === "player-opening" || state.kind === "player-ready") && playbackKey(state.occurrence) === playbackKey(action.occurrence)) return state;
      return { kind: "player-opening", presentation: state.presentation, occurrence: action.occurrence };
    case "ARTIFACT_READY":
      if (state.kind !== "warming") return state;
      return { kind: "player-opening", presentation: state.presentation, occurrence: state.occurrence };
    case "PLAYER_READY":
      if (state.kind !== "player-opening") return state;
      return { kind: "player-ready", presentation: state.presentation, occurrence: state.occurrence };
    case "PLAYER_FAILED":
      if (state.kind !== "player-opening" && state.kind !== "player-ready") return state;
      return { kind: "player-failure", presentation: state.presentation, occurrence: state.occurrence, message: action.message };
    case "RETRY_PLAYER":
      // A delayed retry can arrive after the boundary put this channel off air.
      if (state.kind !== "player-failure" || state.gap) return state;
      return { kind: "player-opening", presentation: state.presentation, occurrence: state.occurrence, retrying: true };
    case "BACK_TO_GUIDE":
      if (!("presentation" in state)) return state;
      if (state.kind === "stale-offline") return state;
      return { kind: "ready", presentation: state.presentation, selectedId: "occurrence" in state ? state.occurrence.channelId : null, mode: "guide" };
    case "OPEN_PLACARD":
      if (!("presentation" in state)) return state;
      if (state.kind === "stale-offline") return state;
      return {
        kind: "ready",
        presentation: state.presentation,
        selectedId: state.kind === "ready" ? state.selectedId : null,
        mode: "placard",
      };
    case "OPEN_DIAGNOSTICS":
      if (!("presentation" in state)) return state;
      return { kind: "diagnostics", presentation: state.presentation };
  }
}

function reconcilePlayer(state: Extract<RuntimeState, { occurrence: Occurrence }>, presentation: Presentation, now: number, holdChannel?: boolean): RuntimeState {
  const occurrence = liveOccurrence(presentation, state.occurrence.channelId, now);
  // No next cut beyond the fetched window says nothing about the station.
  // Keep the mounted transport (including its last frame) and the tune until
  // a refresh can actually resolve this boundary.
  if (!occurrence && presentation.coverageEnd !== undefined && now >= presentation.coverageEnd) return state;
  if (!occurrence && holdChannel && presentation.channels.some(channel => channel.id === state.occurrence.channelId && channel.enabled)) {
    return { kind: "player-failure", presentation, occurrence: state.occurrence, message: "Off air", gap: true };
  }
  if (!occurrence) return { kind: "ready", presentation, mode: "guide", selectedId: state.occurrence.channelId };
  const prior = state.occurrence;
  if (state.kind === "player-ready" && prior.endsAt === occurrence.startsAt &&
      prior.media.kind === "video" && occurrence.media.kind === "video" &&
      prior.media.mediaId === occurrence.media.mediaId && prior.artifactRevision === occurrence.artifactRevision &&
      prior.kind === occurrence.kind && prior.seekPolicy === occurrence.seekPolicy && prior.loop === occurrence.loop) {
    // Advance the station clock, credits and banner, not the decoder.
    return { ...state, presentation, occurrence, transportKey: state.transportKey ?? playbackKey(prior) };
  }
  if (!(state.kind === "player-failure" && state.gap) && playbackKey(occurrence) === playbackKey(state.occurrence)) {
    return occurrence === state.occurrence && presentation === state.presentation ? state : { ...state, presentation, occurrence };
  }
  return { kind: "player-opening", presentation, occurrence };
}
