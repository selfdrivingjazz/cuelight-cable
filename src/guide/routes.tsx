import * as React from "react";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, useNavigate } from "@tanstack/react-router";
import { loadPresentation, type Occurrence, type Presentation, type PresentationSource } from "./presentation";
import { initialRuntimeState, runtimeReducer, type RuntimeAction, type RuntimeState } from "./state";
import { CableServerSource, GuideLinkError, ListingHttpError, ViewerSource, listingsDeadline, minimumCoverage, type CuelightApp, type GuideSession, type RemoteDescriptor, type RemoteEvent } from "./cuelightApp";
import { PhoneGuide, ViewerControls } from "./components/Viewer";
import { globalRemoteAction, type GlobalRemoteAction } from "./remoteActions";
import { useTuning, type Tuning } from "./tuning";
import { withCancellation } from "./cancel";
import { useFrameHealth, useNominations, type AssetAccess } from "./assets";
import { FileSurface, StationStill, useAudioBed, useBoundary } from "./playback";
import { TuneBanner } from "./components/TuneBanner";
import { WebStage } from "./components/WebStage";
import { sandboxSource } from "./sandbox";
import { defaultFit } from "../server/shared/fit";
import { initialScreen, useScreenContext, videoProfile } from "./skins/screen";
import { bedSlot } from "../server/shared/bed";
import { retryDelay } from "../server/shared/retry";
import { joinOffset, liveOccurrence, playbackKey, viewerTune } from "./playout";
import { useControlBridge, useGuideControls } from "./controlBridge";
import { GuideInput, useGuideScroll } from "./guideScroll";
import { LegacyGuide } from "./components/LegacyGuide";
import { GuideStyle, SkinRoot } from "./skins/SkinRoot";
import { SplashScreen } from "./components/SplashScreen";
import { useKeyboardRemote, useRemoteInput } from "./components/RemoteInput";

interface RuntimeContextValue {
  state: RuntimeState;
  dispatch: React.Dispatch<RuntimeAction>;
  revalidate(signal: AbortSignal): Promise<Presentation | undefined>;
  /** Cuelight app access; absent in preview mode or once the app token was rejected. */
  app?: CuelightApp;
  assets?: AssetAccess;
  viewer?: ViewerSource;
  suspended: boolean;
  settling: boolean;
  /** Set when the guide link itself is unusable (no or unknown deployment); retrying cannot help. */
  linkBroken: boolean;
  /** Called when the Cuelight app API rejects the token; the guide falls back to preview mode. */
  appRejected(): void;
  /** The node's phone-remote session, from Cuelight's remote event polls. */
  remote?: RemoteDescriptor;
  setRemote(remote: RemoteDescriptor): void;
}

const RuntimeContext = React.createContext<RuntimeContextValue | null>(null);
interface RemoteEventBus {
  input: GuideInput;
  handler?: (event: RemoteEvent) => void;
  pending: RemoteEvent[];
  delivering: boolean;
  timer?: number;
  drain(): void;
}
const RemoteEventContext = React.createContext<React.MutableRefObject<RemoteEventBus> | null>(null);
const ChoiceContext = React.createContext<Tuning | null>(null);

function useRemoteEvents(handler: (event: RemoteEvent) => void) {
  const bus = React.useContext(RemoteEventContext);
  React.useLayoutEffect(() => {
    if (!bus) return;
    bus.current.handler = handler;
    bus.current.drain();
    return () => {
      if (bus.current.handler === handler) bus.current.handler = undefined;
    };
  }, [bus, handler]);
}


export function useRuntime(): RuntimeContextValue {
  const context = React.useContext(RuntimeContext);
  if (!context) throw new Error("Runtime context is unavailable");
  return context;
}

export interface RuntimeProviderProps {
  children: React.ReactNode;
  /** Read from the guide URL; absent with `linkError` when the link is unusable. */
  session?: GuideSession;
  linkError?: string;
  source?: PresentationSource;
}

const refreshInterval = 60_000;

export function RuntimeProvider({ children, session, linkError, source }: RuntimeProviderProps) {
  const [profile] = React.useState(() => videoProfile(initialScreen(new URLSearchParams(location.search)).display));
  const activeSource = React.useMemo(() => source ?? (session ? new CableServerSource(session.deploymentId, undefined, session.app ? profile : undefined) : undefined), [session, source, profile]);
  const [state, reducerDispatch] = React.useReducer(runtimeReducer, initialRuntimeState);
  const [attempt, setAttempt] = React.useState(0);
  const [linkBroken, setLinkBroken] = React.useState(Boolean(linkError));
  const [appLost, setAppLost] = React.useState(false);
  const app = appLost ? undefined : session?.app;
  const [offline, setOffline] = React.useState(!navigator.onLine);
  const bridge = app && window.cuelightAssets;
  const revision = bridge && presentationOf(state)?.assetRevision;
  const enabled = Boolean(revision);
  const channelId = "occurrence" in state ? state.occurrence.channelId : undefined;
  // Show the requested station immediately, but don't open transports or
  // publish a manifest for every key repeat. Enter from the grid is instant.
  const [committed, commit] = React.useState<string>();
  const settling = Boolean(committed && channelId && committed !== channelId);
  React.useLayoutEffect(() => {
    if (!settling) { commit(channelId); return; }
    const timer = window.setTimeout(() => commit(channelId), 90);
    return () => window.clearTimeout(timer);
  }, [channelId, settling]);
  const nominated = useNominations(app, session?.deploymentId, offline ? undefined : revision, channelId, profile, settling);
  const assets = React.useMemo(() => bridge && enabled ? { bridge, offline, nominated } : undefined, [bridge, enabled, offline, nominated]);
  const viewer = source instanceof ViewerSource ? source : undefined;
  const [suspended, setSuspended] = React.useState(false);
  const [remote, setRemote] = React.useState<RemoteDescriptor>();
  const dispatch = React.useCallback<React.Dispatch<RuntimeAction>>((action) => {
    if (action.type === "RETRY_REVISION") setAttempt((value) => value + 1);
    reducerDispatch(action);
  }, []);
  const fail = React.useCallback((error: unknown) => {
    if (error instanceof GuideLinkError) setLinkBroken(true);
    reducerDispatch({ type: "REVISION_FAILED", message: error instanceof Error ? error.message : "The Cable guide could not be reached." });
  }, []);
  const appRejected = React.useCallback(() => setAppLost(true), []);
  const reload = React.useRef<RuntimeContextValue["revalidate"] | null>(null);
  const revalidate = React.useCallback<RuntimeContextValue["revalidate"]>(async signal => reload.current?.(signal), []);

  React.useEffect(() => session?.app?.start(appRejected), [session, appRejected]);

  React.useEffect(() => {
    if (linkError) reducerDispatch({ type: "REVISION_FAILED", message: linkError });
  }, [linkError]);

  React.useEffect(() => {
    if (!activeSource) return;
    let source = activeSource;
    let loaded: Presentation | undefined;
    let reading: AbortController | undefined;
    let timer: number | undefined;
    let backoff = 1000;
    let hydration: AbortController | undefined;
    let hydrationRetry: number | undefined;
    let hydrationBackoff = 1000;
    let sequence = 0;
    let adopted = 0;
    reducerDispatch({ type: "START_REVISION_LOAD" });
    const adopt = (candidate: PresentationSource, value: Presentation, order: number, started: number, tune = false) => {
      // A request owns its validator until this commit. Check the station
      // generation as well as request order: a late full read can race
      // any number of live edits.
      if (order < adopted || (candidate instanceof CableServerSource && source instanceof CableServerSource &&
          candidate.generatedAt < source.generatedAt)) return false;
      adopted = order;
      source = candidate;
      if (viewer) setSuspended(document.hidden);
      const presentation = source instanceof CableServerSource && Number.isFinite(source.until)
        ? { ...value, coverageEnd: source.until } : value;
      reducerDispatch(loaded
        ? { type: "REFRESH_REVISION", presentation, now: Date.now(), holdChannel: Boolean(window.cuelightAssets && session?.app && presentation.assetRevision) }
        : { type: "SYNC_REVISION", presentation });
      loaded = presentation;
      backoff = 1000;
      if (source instanceof CableServerSource && source.liveOnly) {
        // Even if a trickle consumes the whole deadline, leave two slow
        // attempts plus backoff before the last playable minute.
        const now = Date.now();
        const margin = minimumCoverage + listingsDeadline + 2 * Math.max(35_000, now - started) + 20_000;
        schedule(Math.max(1000, source.until - now - margin));
      } else if (!tune || timer === undefined) schedule(refreshInterval);
      return true;
    };
    const schedule = (delay: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = undefined;
        void refresh();
      }, delay);
    };
    // A full transfer can take longer than the live window itself. Give it
    // an independent validator and retry clock while live polls keep playing.
    const hydrate = async () => {
      if (!(source instanceof CableServerSource && source.liveOnly) || hydration || hydrationRetry !== undefined) return;
      const full = source.fork(true);
      const order = ++sequence;
      const started = Date.now();
      const request = new AbortController();
      hydration = request;
      try {
        const value = await loadPresentation(full, request.signal);
        if (request.signal.aborted) return;
        if (!reading && adopt(full, value, order, started)) return;
      } catch {
        if (request.signal.aborted) return;
      } finally {
        if (hydration === request) hydration = undefined;
      }
      hydrationRetry = window.setTimeout(() => {
        hydrationRetry = undefined;
        void hydrate();
      }, retryDelay(hydrationBackoff));
      hydrationBackoff = Math.min(hydrationBackoff * 2, 15_000);
    };
    const refresh = async (tune?: AbortSignal) => {
      // A periodic read may predate the edit that triggered a tune. Replace
      // it, rather than waiting for it or racing two snapshot writers.
      if (loaded && viewer && document.hidden) return;
      if (!tune && reading) {
        // A tune may fail under its much shorter command deadline.
        schedule(retryDelay(1000));
        return;
      }
      if (tune) {
        // A pre-edit full response must not roll back the requested channel.
        hydration?.abort();
        hydration = undefined;
        window.clearTimeout(hydrationRetry);
        hydrationRetry = undefined;
      }
      reading?.abort();
      const request = new AbortController();
      reading = request;
      const candidate = source instanceof CableServerSource ? source.fork() : source;
      const order = ++sequence;
      const started = Date.now();
      try {
        const value = tune
          ? await withCancellation(request.signal, tune, signal => loadPresentation(candidate, signal))
          : await loadPresentation(candidate, request.signal);
        if (request.signal.aborted || tune?.aborted) return;
        if (adopt(candidate, value, order, started, Boolean(tune))) return value;
        schedule(retryDelay(1000));
      } catch (error) {
        // A failed on-demand read must not interrupt a healthy programme.
        if (request.signal.aborted || tune) return;
        if (error instanceof GuideLinkError) {
          loaded = undefined;
          hydration?.abort();
          window.clearTimeout(hydrationRetry);
          window.clearTimeout(timer);
          fail(error);
          return;
        }
        if ((!loaded || viewer) && error instanceof ListingHttpError) {
          loaded = undefined;
          fail(error);
        }
        schedule(retryDelay(backoff));
        backoff = Math.min(backoff * 2, 15_000);
      } finally {
        if (reading === request) {
          reading = undefined;
          if (tune && timer === undefined && !request.signal.aborted) schedule(retryDelay(1000));
          if (loaded && !request.signal.aborted) void hydrate();
        }
      }
    };
    reload.current = refresh;
    const disconnected = () => setOffline(true);
    const connected = () => {
      setOffline(false);
      refresh();
    };
    refresh();
    // Unmount the transports in the background. On return, renew access and
    // rejoin both clocks even when the previous cut is still on air.
    const visibility = () => {
      if (document.hidden) setSuspended(true);
      else refresh();
    };
    if (viewer) document.addEventListener("visibilitychange", visibility);
    if (session?.app && window.cuelightAssets) {
      window.addEventListener("offline", disconnected);
      window.addEventListener("online", connected);
    }
    return () => {
      reload.current = null;
      reading?.abort();
      hydration?.abort();
      window.clearTimeout(hydrationRetry);
      window.clearTimeout(timer);
      window.removeEventListener("offline", disconnected);
      window.removeEventListener("online", connected);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [activeSource, attempt, fail, session, viewer]);

  return <RuntimeContext.Provider value={{ state, dispatch, revalidate, app, assets, viewer, suspended, settling, linkBroken, appRejected, remote, setRemote }}>{children}</RuntimeContext.Provider>;
}

function presentationOf(state: RuntimeState): Presentation | undefined {
  return "presentation" in state ? state.presentation : undefined;
}

function formatInstant(value: string, timezone: string, options: Intl.DateTimeFormatOptions = {}) {
  return new Intl.DateTimeFormat(undefined, { timeZone: timezone, dateStyle: "medium", timeStyle: "short", ...options }).format(new Date(value));
}


function occurrenceForState(state: RuntimeState): Occurrence | undefined {
  if (state.kind === "warming" || state.kind === "player-opening" || state.kind === "player-ready" || state.kind === "player-failure") return state.occurrence;
  if (state.kind === "ready" || state.kind === "stale-offline") {
    return state.presentation.occurrences.find((occurrence) => occurrence.channelId === state.selectedId) ?? state.presentation.occurrences[0];
  }
  return undefined;
}

function Shell() {
  const { state, dispatch, revalidate, app, viewer, appRejected, setRemote } = useRuntime();
  const navigate = useNavigate();
  const presentation = presentationOf(state);
  const [showSplash, setShowSplash] = React.useState(!viewer);
  const [input] = React.useState(() => new GuideInput());
  const remoteBus = React.useRef<RemoteEventBus>({ input, pending: [], delivering: false, drain: () => undefined });
  const drainRemoteEvents = React.useCallback(() => {
    const bus = remoteBus.current;
    if (bus.delivering || !bus.handler) return;
    const event = bus.pending.shift();
    if (!event) return;
    bus.delivering = true;
    bus.handler(event);
    bus.timer = window.setTimeout(() => {
      bus.delivering = false;
      bus.drain();
    }, 75);
  }, []);
  remoteBus.current.drain = drainRemoteEvents;
  const cancelDigits = useKeyboardRemote(app, event => relayRemoteEvent(event, true));
  const apply = React.useCallback((action: GlobalRemoteAction) => {
    cancelDigits();
    input.pause();
    setShowSplash(false);
    if (action.type === "guide") {
      dispatch({ type: "BACK_TO_GUIDE" });
      void navigate({ to: "/" });
      return;
    }
    if (action.type === "tune") {
      dispatch({ type: "TUNE_LIVE", occurrence: action.occurrence });
      void navigate({ to: "/player" });
    }
  }, [cancelDigits, dispatch, input, navigate]);
  const opened = React.useRef(false);
  React.useLayoutEffect(() => {
    if (!viewer || !presentation || opened.current) return;
    opened.current = true;
    const occurrence = viewerTune(presentation, new URLSearchParams(location.search).get("ch"), Date.now());
    if (occurrence) apply({ type: "tune", occurrence });
  }, [viewer, presentation, apply]);
  const tuning = useTuning(app, state, apply, appRejected, revalidate);
  const { localInput, choose } = tuning;
  const relayRemoteEvent = React.useCallback((event: RemoteEvent, keyboard = false) => {
    if (event.type === "key" && presentation) {
      if (keyboard && (event.key === "ChannelUp" || event.key === "ChannelDown")) return void choose(event.key);
      const action = globalRemoteAction(presentation, state, event.key);
      if (action) {
        if (keyboard) return void choose(action, event.choiceRevision, event.key?.startsWith("ChannelNumber:") ? "dial" : undefined);
        // Control already advanced the revision for these phone keys.
        localInput();
        return apply(action);
      }
      if (event.key === "Escape" || event.key === "Backspace") {
        return void choose("Back", event.choiceRevision);
      }
      if (event.key?.startsWith("Arrow")) localInput();
      // A queued Enter must not claim a newer revision on delivery.
      if (event.key === "Enter") event.choiceRevision ??= app?.choiceRevision;
    }
    input.pause();
    setShowSplash(false);
    remoteBus.current.pending.push(event);
    remoteBus.current.drain();
  }, [app, apply, choose, input, localInput, presentation, state]);
  // A positive-wait poll advertises that the screen can consume phone keys.
  useRemoteInput(presentation ? app : undefined, relayRemoteEvent, setRemote, appRejected);
  React.useEffect(() => {
    const timer = window.setTimeout(() => setShowSplash(false), 4_700);
    return () => window.clearTimeout(timer);
  }, []);
  React.useEffect(() => () => {
    if (remoteBus.current.timer) window.clearTimeout(remoteBus.current.timer);
  }, []);
  return <RemoteEventContext.Provider value={remoteBus}><ChoiceContext.Provider value={tuning}>
    <SkinRoot state={state} app={app}><div className={`legacy-root theme-${presentation?.theme ?? "nebula"}`} data-runtime-state={state.kind} data-mode={viewer ? "viewer" : app ? "screen" : "preview"}><Outlet /><SplashScreen active={showSplash} /></div></SkinRoot>
  </ChoiceContext.Provider></RemoteEventContext.Provider>;
}

function SyncState() {
  return (
    <section className="state-panel state-panel-sync" aria-live="polite">
      <div className="meter" role="progressbar" aria-label="Loading lineup"><span /></div>
    </section>
  );
}

function ErrorState({ onRetry }: { onRetry: () => void }) {
  const { state, linkBroken, viewer } = useRuntime();
  if (viewer) return <PlayerState title="Off air"><button className="button" onClick={onRetry}>Try again</button></PlayerState>;
  const message = state.kind === "error" ? state.message : undefined;
  if (linkBroken) {
    return (
      <section className="state-panel state-panel-error" aria-live="assertive">
        <h1>Guide link unavailable</h1>
        <p>{message}</p>
      </section>
    );
  }
  return (
    <section className="state-panel state-panel-error" aria-live="assertive">
      <h1>Unable to load lineup</h1>
      {message && <p>{message}</p>}
      <div className="state-actions"><button className="button" type="button" onClick={onRetry}>Try again</button></div>
    </section>
  );
}

function EmptyState() {
  return (
    <section className="state-panel state-panel-empty" aria-live="polite">
      <h1>Off air</h1>
    </section>
  );
}

function GuidePage() {
  const { state, dispatch, app, assets, viewer, remote, suspended } = useRuntime();
  const { remoteQr } = useScreenContext();
  const { skin, scale, preferences, setView, view } = React.useContext(GuideStyle)!;
  const input = React.useContext(RemoteEventContext)!.current.input;
  const { choose, localInput } = React.useContext(ChoiceContext)!;
  const presentation = "presentation" in state ? state.presentation : undefined;
  const selectedId = state.kind === "ready" || state.kind === "stale-offline" ? state.selectedId : null;
  const visible = state.kind === "ready" || state.kind === "stale-offline";
  const guideControl = useGuideControls(visible ? app : undefined, skin.id, preferences);
  useGuideScroll(input, preferences.scroll, skin.id, view, visible ? state.presentation.channels.length : 0, selectedId);
  const selectChannel = React.useCallback((channelId: string) => dispatch({ type: "SELECT_CHANNEL", channelId }), [dispatch]);
  const tuneChannel = React.useCallback((channelId: string, revision?: number) => {
    if (!presentation) return;
    const occurrence = liveOccurrence(presentation, channelId, Date.now());
    if (occurrence) void choose({ type: "tune", occurrence }, revision);
    else selectChannel(channelId);
  }, [choose, presentation, selectChannel]);
  const remoteEvent = React.useCallback((event: RemoteEvent) => {
    guideControl(event);
    if (!presentation || event.type !== "key") return;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      setView(event.key === "ArrowRight" ? "now-next" : "grid");
      return;
    }
    const channels = presentation.channels.filter((channel) => channel.enabled);
    if (channels.length === 0) return;
    const index = Math.max(0, channels.findIndex((channel) => channel.id === selectedId));
    if (event.key === "ArrowUp") {
      const channel = channels[(index - 1 + channels.length) % channels.length];
      if (channel) selectChannel(channel.id);
    } else if (event.key === "ArrowDown") {
      const channel = channels[(index + 1) % channels.length];
      if (channel) selectChannel(channel.id);
    } else if (event.key === "Enter") {
      const channel = channels[index];
      if (channel) tuneChannel(channel.id, event.choiceRevision);
    }
  }, [presentation, selectChannel, selectedId, tuneChannel, setView, guideControl]);
  useRemoteEvents(remoteEvent);
  if (state.kind === "boot" || state.kind === "revision-loading") return <SyncState />;
  if (state.kind === "error") return <ErrorState onRetry={() => dispatch({ type: "RETRY_REVISION" })} />;
  if (state.kind === "empty-lineup") return <EmptyState />;
  if (state.kind === "diagnostics") return <DiagnosticsPage />;
  if (!presentation) return <SyncState />;
  if (viewer && scale.narrow) return <PhoneGuide presentation={presentation} selected={selectedId} tune={tuneChannel} />;
  return <LegacyGuide
    presentation={presentation}
    selectedChannelId={selectedId}
    offline={state.kind === "stale-offline" || presentation.revision.stale || Boolean(assets?.offline)}
    renderPreview={(occurrence) => !suspended && <StationStill app={app ?? viewer} occurrence={occurrence} presentation={presentation} />}
    remoteURL={remote?.url}
    showQR={!remoteQr && remote?.showQr}
    onSelectChannel={(channel) => {
      if (viewer) return tuneChannel(channel.id);
      localInput();
      selectChannel(channel.id);
    }}
    onTune={(occurrence) => tuneChannel(occurrence.channelId)}
  />;
}

interface PlaybackSession {
  volume: number;
  setVolume: React.Dispatch<React.SetStateAction<number>>;
  muted: boolean;
  setMuted: React.Dispatch<React.SetStateAction<boolean>>;
  position: React.RefObject<number>;
}

// Failure replaces the surface, not the screen's audio settings or the
// restart-on-tune playback cursor. Only a fresh opening starts from zero.
function usePlaybackSession(state: RuntimeState, initiallyMuted: boolean): PlaybackSession {
  const [volume, setVolume] = React.useState(100);
  const [muted, setMuted] = React.useState(initiallyMuted);
  const position = React.useRef(0);
  const opening = state.kind === "player-opening" && !state.retrying ? playbackKey(state.occurrence) : undefined;
  React.useLayoutEffect(() => {
    if (opening) position.current = 0;
  }, [opening]);
  return { volume, setVolume, muted, setMuted, position };
}

function PlayerPage() {
  const { state, dispatch, suspended, assets, app, viewer } = useRuntime();
  const session = usePlaybackSession(state, Boolean(viewer));
  const navigate = useNavigate();
  const holdChannel = Boolean(assets);
  const advance = React.useCallback(() => dispatch({ type: "ADVANCE_LIVE", now: Date.now(), holdChannel }), [dispatch, holdChannel]);
  const { choose } = React.useContext(ChoiceContext)!;
  const back = React.useCallback(() => void choose({ type: "guide" }), [choose]);
  const ready = React.useCallback(() => dispatch({ type: "PLAYER_READY" }), [dispatch]);
  const fail = React.useCallback(() => dispatch({ type: "PLAYER_FAILED", message: "The programme could not be played." }), [dispatch]);
  const failure = state.kind === "player-failure" ? state : undefined;
  const now = Date.now();
  const boundary = failure?.gap ? failure.presentation.occurrences.find(cut =>
    cut.channelId === failure.occurrence.channelId && Date.parse(cut.endsAt) > now)?.startsAt
    : "occurrence" in state ? state.occurrence.endsAt : undefined;
  useBoundary(suspended ? undefined : boundary, advance);
  // A streaming screen has no asset bridge to signal reconnection. Run the
  // normal opening path so live cuts rejoin the clock, not the failed offset.
  const streamDelay = React.useRef(1000);
  const retrying = state.kind === "player-opening" && state.retrying;
  const retryStream = app && !assets && failure && !failure.gap &&
    (failure.occurrence.media.kind === "video" || failure.occurrence.media.kind === "image");
  React.useEffect(() => {
    if (!retryStream) {
      if (!retrying) streamDelay.current = 1000;
      return;
    }
    const timer = window.setTimeout(() => {
      streamDelay.current = Math.min(streamDelay.current * 2, 15_000);
      dispatch({ type: "RETRY_PLAYER" });
    }, retryDelay(streamDelay.current));
    return () => window.clearTimeout(timer);
  }, [retryStream, retrying, dispatch]);
  const wasOffline = React.useRef(assets?.offline);
  React.useEffect(() => {
    const reconnect = wasOffline.current && !assets?.offline;
    wasOffline.current = assets?.offline;
    if (!assets || !failure || failure.gap || (assets.offline && failure.occurrence.media.kind === "web")) return;
    const retry = () => dispatch({ type: "RETRY_PLAYER" });
    if (reconnect) return retry();
    const timer = window.setTimeout(retry, 15_000);
    return () => window.clearTimeout(timer);
  }, [assets, dispatch, failure]);
  React.useEffect(() => {
    if (state.kind === "ready") void navigate({ to: "/" });
    if (state.kind === "warming") dispatch({ type: "ARTIFACT_READY" });
  }, [dispatch, navigate, state.kind]);
  if (state.kind === "boot" || state.kind === "revision-loading" || state.kind === "warming") return <SyncState />;
  if (state.kind === "error") return <ErrorState onRetry={() => dispatch({ type: "RETRY_REVISION" })} />;
  if (suspended) return <SyncState />;
  const slate = assets && <section className="player-surface cable-station-slate" role="status">Off air</section>;
  if (slate && state.kind === "player-failure") return slate;
  if (state.kind === "player-failure") return <PlayerState title="Playback unavailable" detail={state.message}><button className="button" type="button" onClick={() => dispatch({ type: "RETRY_PLAYER" })}>Try again</button><button className="button secondary" type="button" onClick={back}>Guide</button></PlayerState>;
  if (state.kind !== "player-opening" && state.kind !== "player-ready") return <PlayerState title="No programme selected"><button className="button" type="button" onClick={back}>Guide</button></PlayerState>;
  return <>
    <PlayerSurface session={session} occurrence={state.occurrence} presentation={state.presentation} ready={state.kind === "player-ready"} onReady={ready} onExpired={advance} onFailure={fail} onBack={back} />
    {state.kind === "player-opening" && state.retrying && slate}
  </>;
}

function PlayerState({ title, detail, children }: { title: string; detail?: string; children?: React.ReactNode }) {
  return <section className="player-surface player-state" aria-live="polite"><div className="player-state-content"><h1>{title}</h1>{detail && <p>{detail}</p>}<div className="state-actions">{children}</div></div></section>;
}

function PlayerSurface({ session, occurrence, presentation, ready, onReady, onExpired, onFailure, onBack }: {
  session: PlaybackSession; occurrence: Occurrence; presentation: Presentation; ready: boolean;
  onReady(): void; onExpired(): void; onFailure(): void; onBack(): void;
}) {
  const { skin, preferences } = React.useContext(GuideStyle)!;
  const gallery = useScreenContext().galleryMode ?? presentation.gallery ?? false;
  const { volume, setVolume, muted, setMuted, position } = session;
  const { app, assets, viewer, dispatch, state, settling } = useRuntime();
  const access = app ?? viewer;
  const [blockedVideoKey, setBlockedVideoKey] = React.useState<string>();
  const [blockedBed, setBlockedBed] = React.useState(false);
  const video = React.useRef<HTMLVideoElement>(null);
  const audio = React.useRef<HTMLAudioElement>(null);
  const { frame, connect, forward } = useControlBridge(app, occurrence);
  const key = (state.kind === "player-ready" && state.transportKey) || playbackKey(occurrence);
  const blockedVideo = blockedVideoKey === key;
  const bed = access && !settling ? occurrence.audioBed : undefined;
  const bedBlocked = Boolean(bed && blockedBed);
  const programMuted = muted || occurrence.muted || bed?.policy === "replace";
  useAudioBed(audio, bed, access, muted ? 0 : volume / 100, setBlockedBed, assets);
  const enableAudio = React.useCallback(() => {
    // iOS requires play/unmute in the actual gesture, not a subsequent effect.
    if (viewer) setMuted(false);
    if ((blockedVideo || viewer) && video.current && !occurrence.muted && bed?.policy !== "replace") {
      const element = video.current;
      element.muted = !viewer && muted;
      void element.play().then(() => setBlockedVideoKey(undefined), () => {
        element.muted = true;
        setBlockedVideoKey(key);
      });
    }
    if ((bedBlocked || viewer) && bed && audio.current) {
      // On explicit activation, catch up with the bed clock rather than playing
      // the position at which autoplay was denied.
      const element = audio.current;
      const now = Date.now();
      const slot = bed && bedSlot(bed, now);
      if (slot && element.readyState > 0) {
        const elapsed = Math.max(0, (now - slot.startsAt) / 1000);
        element.currentTime = Number.isFinite(element.duration) ? Math.min(elapsed, Math.max(0, element.duration - 0.05)) : elapsed;
      }
      if (viewer) element.muted = bed.level === 0;
      void element.play().then(() => setBlockedBed(false), () => setBlockedBed(true));
    }
  }, [bed, bedBlocked, blockedVideo, key, muted, occurrence.muted, viewer]);
  const handleRemote = React.useCallback((event: RemoteEvent) => {
    if (forward(event)) return;
    if (event.type !== "key") return;
    if (event.key === "VolumeUp") { setMuted(false); setVolume((value) => Math.min(100, value + 5)); }
    else if (event.key === "VolumeDown") { setMuted(false); setVolume((value) => Math.max(0, value - 5)); }
    else if (event.key === "Mute") setMuted((value) => !value);
    else if (event.key === "Enter" && (bedBlocked || blockedVideo)) enableAudio();
  }, [bedBlocked, blockedVideo, enableAudio, forward]);
  useRemoteEvents(handleRemote);
  const fit = preferences.fit ?? presentation.channels.find(c => c.id === occurrence.channelId)?.fit ?? presentation.fit ?? defaultFit;
  const blur = fit === "blur-fill";
  const media = settling ? null : occurrence.media.kind === "web"
    ? <WebStage key={`${key}:${Boolean(assets)}`} url={occurrence.media.url} blur={blur}>
        <WebProgram frame={frame} url={occurrence.media.url} title={occurrence.title} assets={assets} onFailure={onFailure} onReady={() => {
          if (joinOffset(occurrence, Date.now(), Infinity) === undefined) onExpired();
          else { connect(); onReady(); }
        }} />
      </WebStage>
    : <FileSurface key={`${key}:${Boolean(access)}:${Boolean(assets)}`} app={access} assets={assets} occurrence={occurrence} blur={blur}
        video={video} position={position} muted={programMuted || blockedVideo} volume={volume / 100 * ((occurrence.volume ?? 100) / 100)}
        onReady={onReady} onExpired={onExpired} onFailure={onFailure} onBlocked={() => setBlockedVideoKey(key)} />;
  const change = (direction: 1 | -1) => {
    const rows = presentation.channels;
    const index = rows.findIndex(c => c.id === occurrence.channelId);
    const now = Date.now();
    for (let step = 1; step < rows.length; step++) {
      const row = rows[(index + direction * step + rows.length) % rows.length]!;
      const next = liveOccurrence(presentation, row.id, now);
      if (next) {
        dispatch({ type: "TUNE_LIVE", occurrence: next });
        return;
      }
    }
  };
  const silent = muted || blockedVideo || bedBlocked;
  const band = gallery && occurrence.media.kind === "web";
  return <section className="player-surface" data-band={band || undefined} aria-label="Cable player">
    <div className="player-viewport">{media}</div>
    <audio ref={audio} preload="auto" />
    <TuneBanner key={occurrence.channelId} occurrence={occurrence} presentation={presentation} skin={skin} settings={preferences} ready={ready} gallery={gallery} app={access} />
    {viewer ? <ViewerControls back={onBack} change={change} toggle={silent ? enableAudio : () => setMuted(true)} silent={silent} />
      : (blockedVideo || bedBlocked) && <button type="button" className="button cable-enable-audio" onClick={enableAudio}>Enable audio</button>}
  </section>;
}

/**
 * The only interactive frame, sized by WebStage.
 *
 * The sandbox keeps what typical pages need (scripts, their own origin's
 * storage and cookies, forms, pointer lock) and withholds top-level
 * navigation, popups and modal dialogs: a page must not be able to navigate
 * the guide away or block a screen with a dialog nobody can dismiss.
 *
 * A focused cross-origin frame swallows keystrokes (the keyboard remote), so
 * whenever the page takes focus the guide takes it back. Cuelight remote
 * events arrive by long poll and do not depend on focus.
 */
function WebProgram({ frame, url, title, assets, onReady, onFailure }: {
  frame: React.RefObject<HTMLIFrameElement | null>; url: string; title: string; assets?: AssetAccess; onReady(): void; onFailure(): void;
}) {
  const isolated = Boolean(window.cuelightAssets) && new URL(url).origin === location.origin;
  const source = sandboxSource(url, location.origin, isolated);
  const { frameName, visible, onLoad } = useFrameHealth(source, assets, onReady, onFailure);
  const sandbox = isolated
    ? "allow-scripts allow-forms allow-pointer-lock" : "allow-scripts allow-same-origin allow-forms allow-pointer-lock";
  React.useEffect(() => {
    let timer: number | undefined;
    const reclaim = () => {
      window.clearTimeout(timer);
      // The frame is the parent's activeElement only once focus has moved into it.
      timer = window.setTimeout(() => {
        if (!frame.current || document.activeElement !== frame.current) return;
        frame.current.blur();
        window.focus();
      }, 0);
    };
    window.addEventListener("blur", reclaim);
    return () => {
      window.removeEventListener("blur", reclaim);
      window.clearTimeout(timer);
    };
  }, [frame]);
  return <iframe ref={frame} name={frameName} className="player-content-media player-web" style={{ visibility: visible ? "visible" : "hidden" }}
    src={source} title={title} tabIndex={-1} allow="autoplay; fullscreen" sandbox={sandbox} onLoad={onLoad} />;
}

function PlacardPage() {
  const { state, dispatch } = useRuntime();
  const { choose } = React.useContext(ChoiceContext)!;
  if (state.kind === "error") return <ErrorState onRetry={() => dispatch({ type: "RETRY_REVISION" })} />;
  if (!("presentation" in state)) return <SyncState />;
  const occurrence = occurrenceForState(state);
  const isOffline = state.kind === "stale-offline" || state.presentation.revision.stale;
  const tune = () => {
    if (occurrence) void choose({ type: "tune", occurrence });
  };
  return <section className="placard-page"><div className="placard-orbit" aria-hidden="true" />{isOffline && <div className="state-banner state-banner-warning" role="status">Offline</div>}{occurrence ? <><p className="placard-channel">{state.presentation.channels.find((channel) => channel.id === occurrence.channelId)?.callsign ?? "CABLE"}</p><h1>{occurrence.title}</h1><div className="placard-meta"><span>{formatInstant(occurrence.startsAt, state.presentation.revision.timezone)}</span><span>– {formatInstant(occurrence.endsAt, state.presentation.revision.timezone, { dateStyle: undefined, timeStyle: "short" })}</span></div></> : <h1>Off air</h1>}<div className="state-actions"><button className="button" type="button" disabled={!occurrence} onClick={tune}>Tune programme</button><button className="button secondary" type="button" onClick={() => void choose({ type: "guide" })}>Guide</button></div></section>;
}
function DiagnosticsPage() {
  const { state, dispatch } = useRuntime();
  const { choose } = React.useContext(ChoiceContext)!;
  if (state.kind === "error") return <ErrorState onRetry={() => dispatch({ type: "RETRY_REVISION" })} />;
  if (!("presentation" in state)) return <SyncState />;
  const { presentation } = state;
  const returnToGuide = () => void choose({ type: "guide" });
  return <section className="diagnostics"><p className="eyebrow">DIAGNOSTICS / READ-ONLY</p><h1>Signal details</h1><dl><div><dt>Runtime</dt><dd>{state.kind}</dd></div><div><dt>Revision</dt><dd>{presentation.revision.id}</dd></div><div><dt>Digest</dt><dd>{presentation.revision.digest}</dd></div><div><dt>Generated</dt><dd>{formatInstant(presentation.revision.generatedAt, presentation.revision.timezone)}</dd></div><div><dt>Bridge</dt><dd>{presentation.bridge.state}</dd></div><div><dt>Protocol</dt><dd>{presentation.bridge.protocolVersion}</dd></div><div><dt>Occurrences</dt><dd>{presentation.occurrences.length}</dd></div></dl><button className="button" type="button" onClick={returnToGuide}>Return to guide</button></section>;
}

const rootRoute = createRootRoute({ component: Shell });
const guideRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: GuidePage });
const playerRoute = createRoute({ getParentRoute: () => rootRoute, path: "/player", component: PlayerPage });
const placardRoute = createRoute({ getParentRoute: () => rootRoute, path: "/placard", component: PlacardPage });
const diagnosticsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/diagnostics", component: DiagnosticsPage });
const routeTree = rootRoute.addChildren([guideRoute, playerRoute, placardRoute, diagnosticsRoute]);
// Memory history keeps the address bar on the hosted `/guide/?deployment=…` URL.
export const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: ["/"] }) });
declare module "@tanstack/react-router" { interface Register { router: typeof router } }
