import { describe, expect, it } from "vitest";
import { presentationFixture } from "./presentation";
import { initialRuntimeState, runtimeReducer } from "./state";

describe("Cable runtime state", () => {
  it("loads a live revision then tunes through warming and ready", () => {
    const ready = runtimeReducer(initialRuntimeState, { type: "SYNC_REVISION", presentation: presentationFixture });
    expect(ready.kind).toBe("ready");
    const occurrence = presentationFixture.occurrences[0]!;
    const warming = runtimeReducer(ready, { type: "SELECT_PROGRAM", occurrence });
    expect(warming.kind).toBe("warming");
    const opening = runtimeReducer(warming, { type: "ARTIFACT_READY" });
    expect(opening.kind).toBe("player-opening");
    const playerReady = runtimeReducer(opening, { type: "PLAYER_READY" });
    expect(playerReady.kind).toBe("player-ready");
    const transitioned = runtimeReducer(playerReady, { type: "TUNE_LIVE", occurrence: presentationFixture.occurrences[1]! });
    expect(transitioned.kind).toBe("player-opening");
    expect(transitioned.kind === "player-opening" && transitioned.occurrence.id).toBe("program-2");
    const failed = runtimeReducer(opening, { type: "PLAYER_FAILED", message: "Artifact unavailable" });
    expect(failed.kind).toBe("player-failure");
    expect(runtimeReducer(failed, { type: "RETRY_PLAYER" }).kind).toBe("player-opening");
    const selected = runtimeReducer(ready, { type: "SELECT_CHANNEL", channelId: presentationFixture.channels[1]!.id });
    expect(selected.kind).toBe("ready");
    expect(selected.kind === "ready" && selected.selectedId).toBe("channel-2");
    const placard = runtimeReducer(selected, { type: "OPEN_PLACARD" });
    expect(placard.kind).toBe("ready");
    expect(placard.kind === "ready" && placard.mode).toBe("placard");
    expect(placard.kind === "ready" && placard.selectedId).toBe("channel-2");
  });

  it("keeps the next start time when a delayed retry lands after a channel goes off air", () => {
    const at = (seconds: number) => new Date(seconds * 1000).toISOString();
    const missed = { ...presentationFixture.occurrences[0]!, startsAt: at(60), endsAt: at(90) };
    const next = { ...missed, id: "next", startsAt: at(120), endsAt: at(150) };
    const presentation = { ...presentationFixture, occurrences: [missed, next] };
    const failed = runtimeReducer({ kind: "player-opening", presentation, occurrence: missed },
      { type: "PLAYER_FAILED", message: "Not cached" });
    // The screen wakes at 95 s. The 90 s boundary runs before the queued 75 s retry.
    const gap = runtimeReducer(failed, { type: "ADVANCE_LIVE", holdChannel: true, now: 95_000 });
    const retried = runtimeReducer(gap, { type: "RETRY_PLAYER" });
    expect(retried).toMatchObject({ kind: "player-failure", gap: true });
    expect(runtimeReducer(retried, { type: "ADVANCE_LIVE", holdChannel: true, now: 120_000 }))
      .toMatchObject({ kind: "player-opening", occurrence: next });
  });

  it("holds the picture beyond coverage, but honors a confirmed gap on refresh", () => {
    const occurrence = presentationFixture.occurrences[0]!;
    const now = Date.parse(occurrence.endsAt);
    const presentation = { ...presentationFixture, occurrences: [occurrence], coverageEnd: now };
    const playing = { kind: "player-ready" as const, presentation, occurrence };
    for (const holdChannel of [false, true]) {
      const held = runtimeReducer(playing, { type: "ADVANCE_LIVE", now, holdChannel });
      expect(held).toBe(playing);
      const gap = runtimeReducer(held, { type: "REFRESH_REVISION", now, holdChannel,
        presentation: { ...presentation, coverageEnd: now + 600_000 } });
      expect(gap.kind).toBe(holdChannel ? "player-failure" : "ready");
    }
  });

  it("preserves stale offline state and supports retry", () => {
    const stale = { ...presentationFixture, revision: { ...presentationFixture.revision, stale: true } };
    const state = runtimeReducer(initialRuntimeState, { type: "SYNC_REVISION", presentation: stale });
    expect(state.kind).toBe("stale-offline");
    expect(runtimeReducer(state, { type: "TUNE_LIVE", occurrence: stale.occurrences[0]! }).kind).toBe("player-opening");
    expect(runtimeReducer(state, { type: "OPEN_PLACARD" }).kind).toBe("stale-offline");
    expect(runtimeReducer(state, { type: "BACK_TO_GUIDE" }).kind).toBe("stale-offline");
  });

  it("represents an empty lineup explicitly", () => {
    const empty = { ...presentationFixture, occurrences: [] };
    expect(runtimeReducer(initialRuntimeState, { type: "SYNC_REVISION", presentation: empty }).kind).toBe("empty-lineup");
  });

  it("represents load failures and retries without a reload", () => {
    const failed = runtimeReducer(initialRuntimeState, { type: "REVISION_FAILED", message: "The Cable guide could not be reached." });
    expect(failed).toEqual({ kind: "error", message: "The Cable guide could not be reached." });
    expect(runtimeReducer(failed, { type: "RETRY_REVISION" })).toEqual({ kind: "revision-loading" });
  });

  it("adopts live refreshes without leaving the current view", () => {
    const edited = { ...presentationFixture, channels: presentationFixture.channels.map((channel) => ({ ...channel, name: `${channel.name}!` })) };
    const ready = runtimeReducer(initialRuntimeState, { type: "SYNC_REVISION", presentation: presentationFixture });
    const selected = runtimeReducer(ready, { type: "SELECT_CHANNEL", channelId: "channel-2" });
    const now = Date.parse("2026-08-27T18:15:00Z");
    const refreshed = runtimeReducer(selected, { type: "REFRESH_REVISION", presentation: edited, now });
    expect(refreshed).toMatchObject({ kind: "ready", selectedId: "channel-2", presentation: edited });
    const playing = runtimeReducer(ready, { type: "TUNE_LIVE", occurrence: presentationFixture.occurrences[0]! });
    expect(runtimeReducer(playing, { type: "REFRESH_REVISION", presentation: edited, now })).toMatchObject({ kind: "player-opening", occurrence: { id: "program-1" }, presentation: edited });
    expect(runtimeReducer(ready, { type: "REFRESH_REVISION", presentation: { ...edited, occurrences: [] }, now }).kind).toBe("empty-lineup");
    expect(runtimeReducer({ kind: "error", message: "x" }, { type: "REFRESH_REVISION", presentation: edited, now }).kind).toBe("error");
  });

  it("keeps playback through refresh edits but changes the timer and remounts for changed bytes", () => {
    const item = { ...presentationFixture.occurrences[0]!, artifactRevision: "aaa" };
    const presentation = { ...presentationFixture, occurrences: [item] };
    const tuned = runtimeReducer(runtimeReducer(initialRuntimeState, { type: "SYNC_REVISION", presentation }), { type: "TUNE_LIVE", occurrence: item });
    const playing = runtimeReducer(tuned, { type: "PLAYER_READY" });
    const now = Date.parse("2026-08-27T18:15:00Z");
    const metadata = { ...item, title: "New title", endsAt: "2026-08-27T18:20:00.000Z" };
    const refreshed = runtimeReducer(playing, { type: "REFRESH_REVISION", now, presentation: { ...presentation, occurrences: [metadata] } });
    expect(refreshed).toMatchObject({ kind: "player-ready", occurrence: metadata });
    const bytes = { ...metadata, artifactRevision: "bbb" };
    expect(runtimeReducer(refreshed, { type: "REFRESH_REVISION", now, presentation: { ...presentation, occurrences: [bytes] } })).toMatchObject({ kind: "player-opening", occurrence: bytes });
    const next = { ...item, id: "ident", kind: "bumper" as const, startsAt: metadata.endsAt };
    const atCut = Date.parse(next.startsAt);
    expect(runtimeReducer(refreshed, { type: "REFRESH_REVISION", now: atCut, presentation: { ...presentation, occurrences: [metadata, next] } })).toMatchObject({ kind: "player-opening", occurrence: next });
    expect(runtimeReducer(refreshed, { type: "ADVANCE_LIVE", now: atCut })).toMatchObject({ kind: "ready", selectedId: item.channelId });
  });
});
