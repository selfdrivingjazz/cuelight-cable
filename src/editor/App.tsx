import * as React from "react";
import { defaultScroll, type ScrollSettings } from "../server/shared/scroll";
import { bannerChoices, defaultBanner, type BannerSettings } from "../server/shared/banner";
import { defaultFit, fitChoices, type Fit } from "../server/shared/fit";
import type { SkinOption } from "../server/shared/manifest";
import { api, ApiError, thumbnailUrl, type Block, type Channel, type CuelightMedia, type CuelightPlaylist, type CuelightStatus, type DeploymentView, type ProgramEntry } from "./api";
import type { AudioBed, BlockSegment, BumperPool, DeploymentInput, SeekPolicy, TimedMedia, UiScale } from "../server/domain.ts";

// Deployments → channels → blocks/programs. Blocks point at Cuelight
// playlists or media; the pickers list the Cuelight library through the Cable
// server, which holds the operator token.

type Route = { page: "deployments" } | { page: "deployment"; id: string } | { page: "channel"; id: string };

function parseRoute(hash: string): Route {
  const [, kind, id] = hash.replace(/^#/, "").split("/");
  if (kind === "deployments" && id) return { page: "deployment", id };
  if (kind === "channels" && id) return { page: "channel", id };
  return { page: "deployments" };
}

function useRoute(): Route {
  const [route, setRoute] = React.useState(() => parseRoute(window.location.hash));
  React.useEffect(() => {
    const onChange = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}

function useLoad<T>(load: () => Promise<T>, deps: React.DependencyList): { data?: T; error?: Error; reload: () => void } {
  const [state, setState] = React.useState<{ data?: T; error?: Error }>({});
  const [attempt, setAttempt] = React.useState(0);
  React.useEffect(() => {
    let active = true;
    load().then((data) => { if (active) setState({ data }); }, (error: unknown) => { if (active) setState({ error: error instanceof Error ? error : new Error(String(error)) }); });
    return () => { active = false; };
  }, [...deps, attempt]);
  return { ...state, reload: () => setAttempt((value) => value + 1) };
}

/** Runs a mutation, tracking pending state and the last error for the form. */
function useAction() {
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState<string>();
  const run = async (action: () => Promise<unknown>) => {
    setPending(true);
    setError(undefined);
    try {
      await action();
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return false;
    } finally {
      setPending(false);
    }
  };
  return { pending, error, run };
}

const toLocalInput = (iso: string) => {
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const fromLocalInput = (value: string) => new Date(value).toISOString();
const formatWhen = (iso: string, timezone: string) => new Intl.DateTimeFormat(undefined, { timeZone: timezone, dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));

function ErrorText({ message }: { message?: string }) {
  return message ? <p className="error" role="alert">{message}</p> : null;
}

function Loading({ error }: { error?: Error }) {
  return error ? <ErrorText message={error.message} /> : <p className="muted">Loading…</p>;
}

export function App() {
  const route = useRoute();
  const status = useLoad(() => api<CuelightStatus>("GET", "/api/cuelight/status"), []);
  return <div className="app">
    <header className="topbar"><a href="#/" className="brand">Cuelight Cable</a><CuelightBadge status={status.data} /></header>
    <main>
      {route.page === "deployments" && <DeploymentsPage />}
      {route.page === "deployment" && <DeploymentPage id={route.id} status={status.data} />}
      {route.page === "channel" && <ChannelPage id={route.id} />}
    </main>
  </div>;
}

function CuelightBadge({ status }: { status?: CuelightStatus }) {
  if (!status) return <span className="badge">Cuelight…</span>;
  if (!status.reachable) return <span className="badge bad" title={status.error}>Cuelight unreachable</span>;
  return <span className="badge ok" title={status.scopes.join(", ")}>Cuelight connected{status.canWriteMedia ? "" : " (read-only)"}</span>;
}

// Deployments

const localTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const emptyDeployment: DeploymentFields = { ...defaultScroll, ...defaultBanner, fit: defaultFit, name: "", timezone: localTimezone, theme: "nebula", guideDensity: "half-hour", guideHorizonSeconds: 86400, seekPolicy: "restart", skin: "classic", uiScale: "auto", gallery: false, bumperPools: [] };

function DeploymentsPage() {
  const list = useLoad(() => api<{ items: DeploymentView[] }>("GET", "/api/deployments"), []);
  const action = useAction();
  return <section>
    <h1>Deployments</h1>
    <p className="muted">A deployment is one cable lineup: its channels, schedule and guide.</p>
    {!list.data ? <Loading error={list.error} /> : list.data.items.length === 0 ? <p className="muted">No deployments yet.</p> : <table>
      <thead><tr><th>Name</th><th>Timezone</th><th>Skin</th><th>Guide</th></tr></thead>
      <tbody>{list.data.items.map((item) => <tr key={item.id}><td><a href={`#/deployments/${item.id}`}>{item.name}</a></td><td>{item.timezone}</td><td>{item.skin}</td><td><a href={item.guideUrl} target="_blank" rel="noreferrer">Open guide</a></td></tr>)}</tbody>
    </table>}
    <h2>New deployment</h2>
    <DeploymentForm initial={emptyDeployment} submitLabel="Create deployment" pending={action.pending} error={action.error} onSubmit={(input) => void action.run(async () => {
      const created = await api<DeploymentView>("POST", "/api/deployments", input);
      window.location.hash = `#/deployments/${created.id}`;
    })} />
  </section>;
}

type DeploymentFields = ScrollSettings & BannerSettings & Required<Pick<DeploymentInput, "name" | "timezone" | "theme" | "guideDensity" | "guideHorizonSeconds" | "seekPolicy" | "skin" | "uiScale" | "gallery" | "bumperPools" | "fit">>;

function SkinPicker({ value, onChange }: { value: string; onChange: (skin: string) => void }) {
  const skins = useLoad(() => api<{ items: SkinOption[] }>("GET", "/api/skins"), []);
  return <fieldset className="wide skin-picker"><legend>Skin</legend>
    {!skins.data ? <Loading error={skins.error} /> : skins.data.items.map(({ id, name }) => <label key={id}>
      <span><iframe title={name} loading="lazy" tabIndex={-1} aria-hidden="true" src={`/guide/?thumbnail=1&skin=${id}`} /></span>
      <input type="radio" name="skin" checked={value === id} onChange={() => onChange(id)} />{name}
    </label>)}
    {skins.data && !skins.data.items.some(item => item.id === value) && <div>{value}</div>}
  </fieldset>;
}

function DeploymentForm({ initial, submitLabel, pending, error, onSubmit }: { initial: DeploymentFields; submitLabel: string; pending: boolean; error?: string; onSubmit: (input: DeploymentFields) => void }) {
  const [fields, setFields] = React.useState(initial);
  const set = (patch: Partial<DeploymentFields>) => setFields((current) => ({ ...current, ...patch }));
  return <form className="form grid" onSubmit={(event) => { event.preventDefault(); onSubmit(fields); }}>
    <label>Name<input required value={fields.name} onChange={(event) => set({ name: event.currentTarget.value })} /></label>
    <label>Timezone<input required value={fields.timezone} onChange={(event) => set({ timezone: event.currentTarget.value })} /></label>
    <label>Display scale<select value={fields.uiScale} onChange={(event) => set({ uiScale: event.currentTarget.value as UiScale })}><option value="auto">Auto</option><option value="compact">Compact</option><option value="normal">Normal</option><option value="large">Large</option><option value="extra-large">Extra large</option></select></label>
    <SeekField value={fields.seekPolicy} onChange={(seekPolicy) => { if (seekPolicy) set({ seekPolicy }); }} />
    <label className="check"><input type="checkbox" checked={fields.gallery} onChange={(event) => set({ gallery: event.currentTarget.checked })} />Gallery mode by default</label>
    <label>Guide time slots<select value={fields.guideDensity} onChange={(event) => set({ guideDensity: event.currentTarget.value as DeploymentFields["guideDensity"] })}><option value="quarter-hour">15 minutes</option><option value="half-hour">30 minutes</option><option value="hour">60 minutes</option></select></label>
    <label>Guide horizon (hours)<input type="number" min={1} max={744} value={fields.guideHorizonSeconds / 3600} onChange={(event) => set({ guideHorizonSeconds: Math.round(Number(event.currentTarget.value) * 3600) })} /></label>
    <SkinPicker value={fields.skin} onChange={skin => set({ skin })} />
    <label>Picture background<select value={fields.fit} onChange={event => set({ fit: event.currentTarget.value as Fit })}>
      {fitChoices.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
    </select></label>
    <label>Info bar<select value={fields.banner} onChange={event => set({ banner: event.currentTarget.value as BannerSettings["banner"] })}>
      {bannerChoices.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
    </select></label>
    <label>Info bar duration (seconds)<input type="number" required disabled={fields.banner === "off"} min={1} max={30} step="any" value={fields.bannerSeconds} onChange={event => set({ bannerSeconds: Number(event.currentTarget.value) })} /></label>
    <label className="check"><input type="checkbox" checked={fields.autoScroll} onChange={event => set({ autoScroll: event.currentTarget.checked })} />Auto-scroll</label>
    <label>Rows per minute<input type="number" required min={1} max={120} step="any" value={fields.rowsPerMinute} onChange={event => set({ rowsPerMinute: Number(event.currentTarget.value) })} /></label>
    <label>Top hold (seconds)<input type="number" required min={0} max={120} step="any" value={fields.topHoldSeconds} onChange={event => set({ topHoldSeconds: Number(event.currentTarget.value) })} /></label>
    <label>Bottom hold (seconds)<input type="number" required min={0} max={120} step="any" value={fields.bottomHoldSeconds} onChange={event => set({ bottomHoldSeconds: Number(event.currentTarget.value) })} /></label>
    <details className="wide"><summary>Bumper pools</summary><PoolsEditor pools={fields.bumperPools} onChange={(bumperPools) => set({ bumperPools })} /></details>
    <div className="actions"><button type="submit" disabled={pending}>{pending ? "Saving…" : submitLabel}</button><ErrorText message={error} /></div>
  </form>;
}

function DeploymentPage({ id, status }: { id: string; status?: CuelightStatus }) {
  const deployment = useLoad(() => api<DeploymentView>("GET", `/api/deployments/${id}`), [id]);
  const save = useAction();
  const remove = useAction();
  if (!deployment.data) return <Loading error={deployment.error} />;
  const value = deployment.data;
  return <section>
    <p className="crumbs"><a href="#/">Deployments</a> /</p>
    <h1>{value.name}</h1>
    <GuidePanel deployment={value} status={status} onChange={deployment.reload} />
    <ChannelsPanel deployment={value} />
    <h2>Settings</h2>
    <DeploymentForm key={`${value.id}:${value.version}`} initial={value} submitLabel="Save deployment" pending={save.pending} error={save.error} onSubmit={(input) => void save.run(async () => {
      await api("PATCH", `/api/deployments/${id}`, input, value.version);
      deployment.reload();
    })} />
    <div className="danger"><button className="secondary" disabled={remove.pending} onClick={() => {
      if (!window.confirm(`Delete ${value.name} with all its channels and blocks?`)) return;
      void remove.run(async () => {
        await api("DELETE", `/api/deployments/${id}`, undefined, value.version);
        window.location.hash = "#/";
      });
    }}>Delete deployment</button><ErrorText message={remove.error} /></div>
  </section>;
}

function GuidePanel({ deployment, status, onChange }: { deployment: DeploymentView; status?: CuelightStatus; onChange: () => void }) {
  const add = useAction();
  const [manual, setManual] = React.useState(false);
  const canWrite = status?.canWriteMedia ?? false;
  return <div className="card">
    <h2>Guide</h2>
    <p>Guide URL <code className="url">{deployment.guideUrl}</code> <button className="link" onClick={() => void navigator.clipboard?.writeText(deployment.guideUrl)}>Copy</button> · <a href={deployment.guideUrl} target="_blank" rel="noreferrer">Preview</a></p>
    {deployment.cuelightMediaId
      ? <p className="ok-text">In Cuelight as web media <code>{deployment.cuelightMediaId}</code> with Cuelight app access. Assign it to a screen in Cuelight to show the guide.</p>
      : <p className="muted">Put the guide on a screen by adding it to Cuelight as a web media item with app access, then assigning that item to a screen.</p>}
    <div className="actions">
      <button disabled={add.pending || !canWrite} title={canWrite ? undefined : "The Cuelight token lacks media_write"} onClick={() => void add.run(async () => {
        try {
          await api("POST", `/api/deployments/${deployment.id}/cuelight-media`);
          onChange();
        } catch (error) {
          if (error instanceof ApiError && error.status === 403) setManual(true);
          throw error;
        }
      })}>{add.pending ? "Adding…" : deployment.cuelightMediaId ? "Re-add to Cuelight" : "Add to Cuelight"}</button>
      <ErrorText message={add.error} />
    </div>
    {(manual || (status && !canWrite)) && <p className="hint">This server's Cuelight token cannot create media. In Cuelight, add a web item with URL <code>{deployment.guideUrl}</code> and turn on “Cuelight app — give this page access to the screen's remote and the media library”.</p>}
  </div>;
}

// Channels

const emptyChannel = { number: "", name: "", callsign: "", accent: "#5eead4", description: "", enabled: true, standby: false };
type ChannelFields = typeof emptyChannel & { audioBed?: AudioBed; fit?: Fit };

function ChannelForm({ initial, submitLabel, pending, error, onSubmit }: { initial: ChannelFields; submitLabel: string; pending: boolean; error?: string; onSubmit: (input: ChannelFields) => void }) {
  const [fields, setFields] = React.useState(initial);
  const set = (patch: Partial<ChannelFields>) => setFields((current) => ({ ...current, ...patch }));
  return <form className="form grid" onSubmit={(event) => { event.preventDefault(); onSubmit(fields); }}>
    <label>Number<input required type="number" min={1} value={fields.number} onChange={(event) => set({ number: event.currentTarget.value })} /></label>
    <label>Name<input required value={fields.name} onChange={(event) => set({ name: event.currentTarget.value })} /></label>
    <label>Callsign<input value={fields.callsign} onChange={(event) => set({ callsign: event.currentTarget.value })} /></label>
    <label>Accent<input type="color" value={fields.accent || "#5eead4"} onChange={(event) => set({ accent: event.currentTarget.value })} /></label>
    <label className="wide">Description<input value={fields.description} onChange={(event) => set({ description: event.currentTarget.value })} /></label>
    <label className="check"><input type="checkbox" checked={fields.enabled} onChange={(event) => set({ enabled: event.currentTarget.checked })} />Enabled</label>
    <label>Picture background<select value={fields.fit ?? ""} onChange={event => set({ fit: (event.currentTarget.value || undefined) as Fit | undefined })}>
      <option value="">Use deployment setting</option>
      {fitChoices.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
    </select></label>
    <label className="check"><input type="checkbox" checked={fields.standby} onChange={(event) => set({ standby: event.currentTarget.checked })} />Standby</label>
    <BedField value={fields.audioBed} onChange={(audioBed) => set({ audioBed: audioBed ?? undefined })} />
    <div className="actions"><button type="submit" disabled={pending}>{pending ? "Saving…" : submitLabel}</button><ErrorText message={error} /></div>
  </form>;
}

const channelBody = (fields: ChannelFields) => ({ ...fields, number: Number(fields.number) });

function ChannelsPanel({ deployment }: { deployment: DeploymentView }) {
  const list = useLoad(() => api<{ items: Channel[] }>("GET", `/api/deployments/${deployment.id}/channels`), [deployment.id]);
  const create = useAction();
  const [formKey, setFormKey] = React.useState(0);
  return <>
    <h2>Channels</h2>
    {!list.data ? <Loading error={list.error} /> : list.data.items.length === 0 ? <p className="muted">No channels yet.</p> : <table>
      <thead><tr><th>#</th><th>Name</th><th>Callsign</th><th>Status</th></tr></thead>
      <tbody>{list.data.items.map((channel) => <tr key={channel.id}><td><span className="swatch" style={{ background: channel.accent || "transparent" }} />{channel.number}</td><td><a href={`#/channels/${channel.id}`}>{channel.name}</a></td><td>{channel.callsign}</td><td>{!channel.enabled ? "Disabled" : channel.standby ? "Standby" : "On air"}</td></tr>)}</tbody>
    </table>}
    <details><summary>Add channel</summary>
      <ChannelForm key={formKey} initial={emptyChannel} submitLabel="Create channel" pending={create.pending} error={create.error} onSubmit={(fields) => void create.run(async () => {
        await api("POST", `/api/deployments/${deployment.id}/channels`, channelBody(fields));
        setFormKey((value) => value + 1);
        list.reload();
      })} />
    </details>
  </>;
}

function ChannelPage({ id }: { id: string }) {
  const channel = useLoad(() => api<Channel>("GET", `/api/channels/${id}`), [id]);
  const deployment = useLoad(async () => channel.data ? api<DeploymentView>("GET", `/api/deployments/${channel.data.deploymentId}`) : undefined, [channel.data?.deploymentId]);
  const save = useAction();
  const remove = useAction();
  if (!channel.data) return <Loading error={channel.error} />;
  const value = channel.data;
  const timezone = deployment.data?.timezone ?? "UTC";
  return <section>
    <p className="crumbs"><a href="#/">Deployments</a> / {deployment.data ? <a href={`#/deployments/${deployment.data.id}`}>{deployment.data.name}</a> : "…"} /</p>
    <h1>{value.number} · {value.name}</h1>
    <BlocksPanel key={value.id} channel={value} timezone={timezone} pools={deployment.data?.bumperPools} />
    <ProgramsPanel key={value.id} channel={value} timezone={timezone} />
    <h2>Channel settings</h2>
    <ChannelForm key={`${value.id}:${value.version}`} initial={{ ...value, number: String(value.number) }} submitLabel="Save channel" pending={save.pending} error={save.error} onSubmit={(fields) => void save.run(async () => {
      await api("PATCH", `/api/channels/${id}`, { ...channelBody(fields), artworkMediaId: value.artworkMediaId }, value.version);
      channel.reload();
    })} />
    <div className="danger"><button className="secondary" disabled={remove.pending} onClick={() => {
      if (!window.confirm(`Delete channel ${value.number} and its schedule?`)) return;
      void remove.run(async () => {
        await api("DELETE", `/api/channels/${id}`, undefined, value.version);
        window.location.hash = `#/deployments/${value.deploymentId}`;
      });
    }}>Delete channel</button><ErrorText message={remove.error} /></div>
  </section>;
}

// Cuelight pickers

function MediaPicker({ value, onChange, filter }: { value: string; onChange: (mediaId: string, media?: CuelightMedia) => void; filter?: "visual" | "audio" | "file-visual" }) {
  const [search, setSearch] = React.useState("");
  const results = useLoad(() => api<{ items: CuelightMedia[] }>("GET", `/api/cuelight/media?search=${encodeURIComponent(search)}${filter && filter !== "visual" ? "&kind=file" : ""}`), [filter, search]);
  const matches = results.data?.items.filter((media) => {
    const mime = media.artifact?.mediaType.toLowerCase();
    if (!filter) return true;
    if (filter === "audio") return mime?.startsWith("audio/");
    return (filter === "visual" && media.kind === "web") || mime === "video/mp4" || mime === "image/png" || mime === "image/jpeg" || mime === "image/webp";
  });
  return <div className="picker">
    <input type="search" placeholder="Search Cuelight media" value={search} onChange={(event) => setSearch(event.currentTarget.value)} />
    {!matches ? <Loading error={results.error} /> : matches.length === 0 ? <p className="muted">No matching media.</p> : <ul className="media-grid">{matches.map((media) => <li key={media.id}>
      <button type="button" className={media.id === value ? "tile selected" : "tile"} onClick={() => onChange(media.id, media)}>
        <img src={thumbnailUrl(media.id)} alt="" loading="lazy" onError={(event) => { event.currentTarget.style.visibility = "hidden"; }} />
        <span>{media.title}</span>
        <small>{media.kind === "web" ? "web page" : media.artifact?.mediaType ?? media.kind}</small>
      </button>
    </li>)}</ul>}
  </div>;
}

function PlaylistName({ playlists, id }: { playlists?: CuelightPlaylist[]; id: string }) {
  const playlist = playlists?.find((item) => item.id === id);
  return playlist ? <>{playlist.name}</> : <span className="muted" title={id}>Playlist {id.slice(0, 8)} (not in Cuelight)</span>;
}

/** A Cuelight media reference with its thumbnail and title (or a not-found note). */
function MediaRef({ id }: { id: string }) {
  const media = useLoad(() => api<CuelightMedia>("GET", `/api/cuelight/media/${encodeURIComponent(id)}`), [id]);
  return <MediaLabel id={id} media={media.data} error={media.error} />;
}

function MediaLabel({ id, media, error }: { id: string; media?: CuelightMedia; error?: Error }) {
  return <span className="media-ref" title={id}>{media?.thumbnail && <img src={thumbnailUrl(id)} alt="" onError={(event) => { event.currentTarget.hidden = true; }} />}{media ? media.title : error ? <span className="muted">Media {id.slice(0, 8)} ({error instanceof ApiError && error.status === 404 ? "not in Cuelight" : "unavailable"})</span> : id.slice(0, 8)}</span>;
}

function TimedMediaFields({ value, filter, required, onChange }: { value: TimedMedia; filter: "visual" | "file-visual" | "audio"; required: boolean; onChange(value: TimedMedia): void }) {
  const { mediaId, durationSeconds } = value;
  const result = useLoad(() => mediaId ? api<CuelightMedia>("GET", `/api/cuelight/media/${encodeURIComponent(mediaId)}`) : Promise.resolve(undefined), [mediaId]);
  const media = result.data?.id === mediaId ? result.data : undefined;
  const catalogDuration = media?.durationSeconds ?? undefined;
  const seconds = durationSeconds ?? catalogDuration;
  return <>
    <details className="wide" open={!mediaId}><summary>{mediaId ? <MediaLabel id={mediaId} media={media} error={result.error} /> : "Choose media"}</summary>
      <MediaPicker filter={filter} value={mediaId} onChange={(id, selected) => {
        if (id !== mediaId) onChange({ mediaId: id, durationSeconds: selected?.durationSeconds == null ? durationSeconds : undefined });
      }} />
    </details>
    <label>Duration (seconds)<input type="number" required={required && catalogDuration === undefined}
      min={durationSeconds === undefined ? Math.min(0.1, seconds ?? 0.1) : 0.1}
      max={durationSeconds === undefined ? Math.max(86400, seconds ?? 86400) : 86400}
      step="any" value={seconds === undefined || Number.isNaN(seconds) ? "" : seconds}
      onChange={(event) => onChange({ mediaId, durationSeconds: event.currentTarget.valueAsNumber })}
      onBlur={() => { if (Number.isNaN(durationSeconds)) onChange({ mediaId }); }} /></label>
  </>;
}

function SeekField({ inherit, value, onChange }: { inherit?: boolean; value?: SeekPolicy; onChange(value?: SeekPolicy): void }) {
  return <label>On tune<select value={value ?? ""} onChange={(event) => onChange(event.currentTarget.value as SeekPolicy || undefined)}>
    {inherit && <option value="">Use deployment setting</option>}<option value="restart">Start from beginning</option><option value="live">Join in progress</option>
  </select></label>;
}

function replaceAt<T>(list: T[], at: number, value: T): T[] {
  const next = list.slice();
  next[at] = value;
  return next;
}

function moveAt<T>(list: T[], from: number, to: number): T[] {
  const next = list.slice();
  [next[from], next[to]] = [next[to]!, next[from]!];
  return next;
}

function RowActions({ index, count, move, remove, canMoveDown = true, canMoveUp = true }: { index: number; count: number; move(to: number): void; remove?(): void; canMoveDown?: boolean; canMoveUp?: boolean }) {
  return <div className="actions">
    <button type="button" className="secondary" disabled={!canMoveUp || index === 0} onClick={() => move(index - 1)}>Move up</button>
    <button type="button" className="secondary" disabled={!canMoveDown || index === count - 1} onClick={() => move(index + 1)}>Move down</button>
    {remove && <button type="button" className="secondary" onClick={remove}>Remove</button>}
  </div>;
}

function TimedMediaRows({ rows, filter, onChange, addLabel }: { rows: TimedMedia[]; filter: "file-visual" | "audio"; onChange(rows: TimedMedia[]): void; addLabel: string }) {
  return <div>
    {rows.map((row, index) => <fieldset className="entry" key={index}>
      <legend>{filter === "audio" ? "Track" : "Bumper"} {index + 1}</legend>
      <TimedMediaFields value={row} filter={filter} required onChange={(media) => onChange(replaceAt(rows, index, media))} />
      <RowActions index={index} count={rows.length} move={(to) => onChange(moveAt(rows, index, to))} remove={() => onChange(rows.filter((_, i) => i !== index))} />
    </fieldset>)}
    <button type="button" className="secondary" onClick={() => onChange([...rows, { mediaId: "" }])}>{addLabel}</button>
  </div>;
}

function BedField({ value, onChange, inherit }: { value?: AudioBed | null; onChange(bed?: AudioBed | null): void; inherit?: boolean }) {
  return <fieldset className="wide entry"><legend>Audio bed</legend>
    <label>Source<select value={value ? "custom" : value === null || !inherit ? "off" : "inherit"} onChange={(event) => {
      if (event.currentTarget.value === "custom") onChange({ tracks: [{ mediaId: "" }], level: 0.5, policy: "mix" });
      else onChange(event.currentTarget.value === "off" && inherit ? null : undefined);
    }}>
      {inherit && <option value="inherit">Use channel audio bed</option>}<option value="off">No audio bed</option><option value="custom">Custom tracks</option>
    </select></label>
    {value && <>
      <div className="form grid">
        <label>Programme audio<select value={value.policy} onChange={(event) => onChange({ ...value, policy: event.currentTarget.value as AudioBed["policy"] })}><option value="mix">Mix with bed</option><option value="replace">Replace with bed</option></select></label>
        <label>Bed volume (%)<input required type="number" min={0} max={100} value={Math.round(value.level * 100)} onChange={(event) => onChange({ ...value, level: event.currentTarget.valueAsNumber / 100 })} /></label>
      </div>
      <TimedMediaRows rows={value.tracks} filter="audio" addLabel="Add track" onChange={(tracks) => onChange({ ...value, tracks })} />
    </>}
  </fieldset>;
}

function PoolsEditor({ pools, onChange }: { pools: BumperPool[]; onChange(pools: BumperPool[]): void }) {
  return <div>
    {pools.map((pool, index) => {
      const update = (patch: Partial<BumperPool>) => onChange(replaceAt(pools, index, { ...pool, ...patch }));
      return <fieldset className="entry" key={pool.id}><legend>Pool {index + 1}</legend>
        <div className="form grid">
          <label>Pool name<input required value={pool.name} onChange={(event) => update({ name: event.currentTarget.value })} /></label>
          <label>Order<select value={pool.order} onChange={(event) => update({ order: event.currentTarget.value as BumperPool["order"] })}><option value="ordered">In order</option><option value="shuffle">Shuffle</option></select></label>
        </div>
        <TimedMediaRows rows={pool.items} filter="file-visual" addLabel="Add bumper" onChange={(items) => update({ items })} />
        <details><summary>Slate: {pool.slateMediaId ? <MediaRef id={pool.slateMediaId} /> : "Station slate"}</summary><MediaPicker filter="file-visual" value={pool.slateMediaId ?? ""} onChange={(slateMediaId) => update({ slateMediaId })} />
          {pool.slateMediaId && <button type="button" className="secondary" onClick={() => update({ slateMediaId: undefined })}>Use station slate</button>}
        </details>
        <button type="button" className="secondary" onClick={() => onChange(pools.filter((item) => item.id !== pool.id))}>Remove pool</button>
      </fieldset>;
    })}
    <button type="button" className="secondary" onClick={() => onChange([...pools, { id: Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, "0")).join(""), name: "", order: "ordered", items: [] }])}>Add pool</button>
  </div>;
}

// Blocks

type BlockFields = Pick<Block, "segments" | "title" | "startsAt" | "endsAt" | "padding" | "seekPolicy" | "audioBed">;

function blockFields(block?: Block): BlockFields {
  if (block) return block;
  const start = Math.ceil(Date.now() / 1_800_000) * 1_800_000;
  return { segments: [{ playlistId: "", repeat: 1 }], title: "", startsAt: new Date(start).toISOString(), endsAt: new Date(start + 3_600_000).toISOString() };
}

function BlockForm({ initial, playlists, pools, submitLabel, pending, error, onSubmit, onCancel }: { initial: BlockFields; playlists?: CuelightPlaylist[]; pools?: BumperPool[]; submitLabel: string; pending: boolean; error?: string; onSubmit: (body: BlockFields) => void; onCancel?: () => void }) {
  const [fields, setFields] = React.useState(initial);
  const [start, setStart] = React.useState(() => toLocalInput(initial.startsAt));
  const [end, setEnd] = React.useState(() => toLocalInput(initial.endsAt));
  const set = (patch: Partial<BlockFields>) => setFields((current) => ({ ...current, ...patch }));
  const { segments, padding } = fields;
  return <form className="form grid" onSubmit={(event) => {
    event.preventDefault();
    // Keep the original offset on an unchanged time in the repeated DST hour.
    onSubmit({ ...fields, startsAt: start === toLocalInput(initial.startsAt) ? initial.startsAt : fromLocalInput(start), endsAt: end === toLocalInput(initial.endsAt) ? initial.endsAt : fromLocalInput(end) });
  }}>
    <label>Title<input value={fields.title} onChange={(event) => set({ title: event.currentTarget.value })} /></label>
    <SeekField inherit value={fields.seekPolicy} onChange={(seekPolicy) => set({ seekPolicy })} />
    <label>Starts ({localTimezone})<input required type="datetime-local" value={start} onChange={(event) => setStart(event.currentTarget.value)} /></label>
    <label>Ends ({localTimezone})<input required type="datetime-local" value={end} onChange={(event) => setEnd(event.currentTarget.value)} /></label>
    <fieldset className="wide entry"><legend>Segments</legend>
      {segments.map((segment, index) => {
        const last = index === segments.length - 1;
        const fill = segment.repeat === "fill";
        const update = (value: BlockSegment) => set({ segments: replaceAt(segments, index, value) });
        const media = segment.mediaId !== undefined ? segment : undefined;
        return <fieldset className="entry" key={index}>
          <legend>Segment {index + 1}</legend>
          <div className="form grid">
            <label>Source<select value={media ? "media" : "playlist"} onChange={(event) => update(event.currentTarget.value === "media" ? { mediaId: "", repeat: segment.repeat } : { playlistId: "", repeat: segment.repeat })}><option value="playlist">Cuelight playlist</option><option value="media">Cuelight media</option></select></label>
            {!fill && <label>Repeat (times)<input type="number" min={1} max={100} required value={segment.repeat ?? 1} onChange={(event) => update({ ...segment, repeat: event.currentTarget.valueAsNumber })} /></label>}
            {last && <label className="check"><input type="checkbox" checked={fill} onChange={(event) => update({ ...segment, repeat: event.currentTarget.checked ? "fill" : 1 })} />Repeat until block ends</label>}
            {media
              ? <TimedMediaFields value={media} filter="visual" required={segments.length > 1} onChange={(next) => update({ ...next, repeat: media.repeat })} />
              : <label className="wide">Playlist<select required value={segment.playlistId} onChange={(event) => update({ playlistId: event.currentTarget.value, repeat: segment.repeat })}><option value="">Choose a playlist…</option>{segment.playlistId && !playlists?.some((item) => item.id === segment.playlistId) && <option value={segment.playlistId}>{segment.playlistId}</option>}{playlists?.map((playlist) => <option key={playlist.id} value={playlist.id}>{playlist.name} · {playlist.items.length} items</option>)}</select></label>}
          </div>
          <RowActions index={index} count={segments.length} canMoveUp={!fill} canMoveDown={segments[index + 1]?.repeat !== "fill"} move={(to) => set({ segments: moveAt(segments, index, to) })} remove={segments.length > 1 ? () => set({ segments: segments.filter((_, i) => i !== index) }) : undefined} />
        </fieldset>;
      })}
      <button type="button" className="secondary" onClick={() => {
        const tail = segments.at(-1)!;
        const added: BlockSegment = { playlistId: "", repeat: 1 };
        set({ segments: tail.repeat === "fill" ? [...segments.slice(0, -1), added, tail] : [...segments, added] });
      }}>Add segment</button>
    </fieldset>
    <fieldset className="wide entry"><legend>Bumpers and padding</legend>
      <label className="check"><input type="checkbox" checked={Boolean(padding)} onChange={(event) => set({ padding: event.currentTarget.checked ? { intervalMinutes: 30 } : undefined })} />Pad to next slot</label>
      {padding && <div className="form grid">
        <label>Slot interval (minutes)<input type="number" min={1} max={1440} required value={padding.intervalMinutes} onChange={(event) => set({ padding: { ...padding, intervalMinutes: event.currentTarget.valueAsNumber } })} /></label>
        <label>Bumper pool<select value={padding.poolId ?? ""} onChange={(event) => set({ padding: { ...padding, poolId: event.currentTarget.value || undefined } })}>
          <option value="">{pools?.[0] ? `Default · ${pools[0].name}` : "Station slate"}</option>{padding.poolId && !pools?.some((pool) => pool.id === padding.poolId) && <option value={padding.poolId}>Unavailable pool</option>}{pools?.map((pool) => <option key={pool.id} value={pool.id}>{pool.name}</option>)}
        </select></label>
        <label>Break between programmes (seconds)<input type="number" min={0} max={3600} step="any" required value={padding.breakSeconds ?? 0} onChange={(event) => set({ padding: { ...padding, breakSeconds: event.currentTarget.valueAsNumber } })} /></label>
      </div>}
    </fieldset>
    <BedField value={fields.audioBed} inherit onChange={(audioBed) => set({ audioBed })} />
    <div className="actions"><button type="submit" disabled={pending || segments.some((item) => !item.mediaId && !item.playlistId)}>{pending ? "Saving…" : submitLabel}</button>{onCancel && <button type="button" className="secondary" onClick={onCancel}>Cancel</button>}<ErrorText message={error} /></div>
  </form>;
}

function BlocksPanel({ channel, timezone, pools }: { channel: Channel; timezone: string; pools?: BumperPool[] }) {
  const list = useLoad(() => api<{ items: Block[] }>("GET", `/api/channels/${channel.id}/blocks`), [channel.id]);
  const playlists = useLoad(() => api<{ items: CuelightPlaylist[] }>("GET", "/api/cuelight/playlists"), []);
  const create = useAction();
  const edit = useAction();
  const remove = useAction();
  const [editing, setEditing] = React.useState<string>();
  const [formKey, setFormKey] = React.useState(0);
  const now = Date.now();
  return <>
    <h2>Blocks</h2>
    <p className="muted">Schedule in {timezone}</p>
    <ErrorText message={playlists.error && `Cuelight playlists unavailable: ${playlists.error.message}`} />
    {!list.data ? <Loading error={list.error} /> : list.data.items.length === 0 ? <p className="muted">Nothing scheduled.</p> : <table>
      <thead><tr><th>When</th><th>Title</th><th>Source</th><th /></tr></thead>
      <tbody>{list.data.items.map((block) => editing === block.id
        ? <tr key={block.id}><td colSpan={4}><BlockForm initial={blockFields(block)} playlists={playlists.data?.items} pools={pools} submitLabel="Save block" pending={edit.pending} error={edit.error} onCancel={() => setEditing(undefined)} onSubmit={(body) => void edit.run(async () => {
          await api("PATCH", `/api/blocks/${block.id}`, body, block.version);
          setEditing(undefined);
          list.reload();
        })} /></td></tr>
        : <tr key={block.id} className={Date.parse(block.endsAt) < now ? "past" : Date.parse(block.startsAt) <= now ? "live" : undefined}>
          <td>{formatWhen(block.startsAt, timezone)} – {formatWhen(block.endsAt, timezone)}</td>
          <td>{block.title || <span className="muted">Untitled</span>}</td>
          <td>{block.segments.length > 1 ? `${block.segments.length} segments` : block.segments[0]?.playlistId ? <PlaylistName playlists={playlists.data?.items} id={block.segments[0].playlistId} /> : block.segments[0]?.mediaId && <MediaRef id={block.segments[0].mediaId} />}</td>
          {block.recurring ? <td>Repeating</td> : <td className="row-actions"><button className="link" onClick={() => setEditing(block.id)}>Edit</button><button className="link" disabled={remove.pending} onClick={() => void remove.run(async () => {
            await api("DELETE", `/api/blocks/${block.id}`, undefined, block.version);
            list.reload();
          })}>Delete</button></td>}
        </tr>)}</tbody>
    </table>}
    <ErrorText message={remove.error} />
    <details><summary>Add block</summary>
      <BlockForm key={formKey} initial={blockFields()} playlists={playlists.data?.items} pools={pools} submitLabel="Create block" pending={create.pending} error={create.error} onSubmit={(body) => void create.run(async () => {
        await api("POST", `/api/channels/${channel.id}/blocks`, body);
        setFormKey((value) => value + 1);
        list.reload();
      })} />
    </details>
  </>;
}

// Program entries

function ProgramsPanel({ channel, timezone }: { channel: Channel; timezone: string }) {
  const list = useLoad(() => api<{ items: ProgramEntry[] }>("GET", `/api/channels/${channel.id}/programs`), [channel.id]);
  const create = useAction();
  const remove = useAction();
  const [mediaId, setMediaId] = React.useState("");
  const [title, setTitle] = React.useState("");
  const [startsAt, setStartsAt] = React.useState("");
  const [endsAt, setEndsAt] = React.useState("");
  return <>
    <h2>Programs</h2>
    <p className="muted">Individual programme entries with their own metadata. The guide plays blocks; programs are kept for authoring.</p>
    {!list.data ? <Loading error={list.error} /> : list.data.items.length === 0 ? <p className="muted">No programs.</p> : <table>
      <thead><tr><th>When</th><th>Title</th><th>Media</th><th /></tr></thead>
      <tbody>{list.data.items.map((program) => <tr key={program.id}>
        <td>{formatWhen(program.startsAt, timezone)} – {formatWhen(program.endsAt, timezone)}</td>
        <td>{program.title || <span className="muted">Untitled</span>}</td>
        <td><MediaRef id={program.mediaId} /></td>
        <td className="row-actions"><button className="link" disabled={remove.pending} onClick={() => void remove.run(async () => {
          await api("DELETE", `/api/programs/${program.id}`, undefined, program.version);
          list.reload();
        })}>Delete</button></td>
      </tr>)}</tbody>
    </table>}
    <ErrorText message={remove.error} />
    <details><summary>Add program</summary>
      <form className="form grid" onSubmit={(event) => {
        event.preventDefault();
        void create.run(async () => {
          await api("POST", `/api/channels/${channel.id}/programs`, { mediaId, title, startsAt: fromLocalInput(startsAt), endsAt: fromLocalInput(endsAt) });
          setMediaId("");
          setTitle("");
          list.reload();
        });
      }}>
        <label>Title<input value={title} onChange={(event) => setTitle(event.currentTarget.value)} /></label>
        <label>Starts<input required type="datetime-local" value={startsAt} onChange={(event) => setStartsAt(event.currentTarget.value)} /></label>
        <label>Ends<input required type="datetime-local" value={endsAt} onChange={(event) => setEndsAt(event.currentTarget.value)} /></label>
        <div className="wide"><span className="label">Media{mediaId && <code> {mediaId}</code>}</span><MediaPicker value={mediaId} onChange={(id, media) => { setMediaId(id); setTitle((current) => current || (media?.title ?? "")); }} /></div>
        <div className="actions"><button type="submit" disabled={create.pending || !mediaId}>{create.pending ? "Saving…" : "Create program"}</button><ErrorText message={create.error} /></div>
      </form>
    </details>
  </>;
}
