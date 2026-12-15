import * as React from "react";
import type { Channel, Occurrence, OccurrenceMedia, Presentation } from "../presentation";
import type { MediaSources } from "../cuelightApp";
import { GuideStyle } from "../skins/SkinRoot";
import { clockFor, indexListings, isProgram, onAir } from "./listings";
import { RemoteQRCode } from "./RemoteInput";
import { StationMark } from "./StationMark";

interface LegacyGuideProps {
  presentation: Presentation;
  selectedChannelId: string | null;
  offline: boolean;
  preview: boolean;
  mediaSources(media: OccurrenceMedia): MediaSources;
  renderPreview?: (occurrence: Occurrence) => React.ReactNode;
  remoteURL?: string;
  showQR?: boolean;
  onSelectChannel(channel: Channel): void;
  onTune(occurrence: Occurrence): void;
}

function Poster({ current, mediaSources, renderPreview, channel }: Pick<LegacyGuideProps, "mediaSources" | "renderPreview"> & { current?: Occurrence; channel?: Channel }) {
  const sources = current && !renderPreview ? mediaSources(current.media) : undefined;
  return <div className="poster">
    <div className="poster-label">{channel?.callsign}</div>
    <div className="poster-preview">{current && (renderPreview ? renderPreview(current) : sources && (
      current.media.kind === "video" && sources.src
        ? <video key={current.id} className="poster-preview-media" src={sources.src} poster={sources.poster} autoPlay muted loop playsInline />
        : <img key={current.id} className="poster-preview-media" src={current.media.kind === "image" ? sources.src ?? sources.poster : sources.poster} alt="" onError={(event) => { event.currentTarget.style.visibility = "hidden"; }} />
    ))}</div>
  </div>;
}

export function LegacyGuide({ presentation, selectedChannelId, offline, preview, mediaSources, renderPreview, remoteURL, showQR, onSelectChannel, onTune }: LegacyGuideProps) {
  const { skin, scale, view, setView } = React.useContext(GuideStyle)!;
  const horizon = skin.layout === "horizon", digibox = skin.layout === "digibox", classic = skin.layout === "classic";
  const grid = view === "grid";
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const { timezone, guideDensity } = presentation.revision;
  const { time, date, slotStart } = React.useMemo(() => clockFor(timezone), [timezone]);
  const rows = React.useMemo(() => indexListings(presentation), [presentation]);
  const selected = rows.find((row) => row.channel.id === selectedChannelId) ?? rows[0];
  const focus = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    focus.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selected?.channel.id, scale.rows]);
  const { current, next, progress } = onAir(selected?.shows ?? [], now);
  const minutes = guideDensity === "quarter-hour" ? 15 : guideDensity === "hour" ? 60 : 30;
  const classicSlots = scale.narrow ? 3 : scale.preset === "large" ? 5 : 6;
  const slots = grid ? (classic ? Math.min(classicSlots, 180 / minutes) : scale.narrow && !digibox ? 2 : 3) : 2;
  const start = slotStart(now, minutes);
  const span = slots * minutes * 60_000;
  const end = start + span;
  const qr = showQR && remoteURL && <RemoteQRCode url={remoteURL} />;
  const clock = <div className="header-clock"><span className="clock-time">{time(now)}</span><span className="clock-date">{date(now)}</span></div>;
  const status = <>{offline && <span className="offline-label">Schedule may be out of date</span>}{preview && <span className="offline-label">Preview</span>}</>;
  const poster = <Poster channel={selected?.channel} current={current} mediaSources={mediaSources} renderPreview={renderPreview} />;
  const title = <h1 className="header-title">{current?.title ?? selected?.channel.standbyMessage ?? "Off air"}</h1>;
  const meter = <div className="header-progress"><div className="header-progress-bar" style={{ width: `${progress}%` }} /></div>;
  const selector = <nav className="guide-views" aria-label="Guide view">
    <button type="button" aria-pressed={grid} onClick={() => setView("grid")}>Grid</button>
    <button type="button" aria-pressed={!grid} onClick={() => setView("now-next")}>Now &amp; next</button>
  </nav>;
  return <main className={classic ? "guide-shell" : skin.layout} data-view={view} style={{ "--slots": slots } as React.CSSProperties}>
    {digibox ? <>
      <header className="digibox-header">
        <div className="digibox-logo"><StationMark skin={skin} /></div>
        <div className="digibox-heading">
          <div className="digibox-clock"><span>{time(now)}</span> <span>{date(now)}</span>{status}</div>
          <h1>{grid ? "All channels" : "Now & next"}</h1>
        </div>
        {poster}
      </header>
      {skin.assets?.art && <img className="station-art" src={skin.assets.art} alt="" />}
    </> : horizon ? <>
      <header className="masthead">
        {skin.assets?.art && <img className="station-art" src={skin.assets.art} alt="" />}
        <StationMark skin={skin} />{clock}
      </header>
      <section className="spotlight" aria-label="Selected channel">
        {poster}
        <div className="header-content">
          <div className="header-meta"><b>{current ? "Now" : selected?.channel.callsign}</b>
            {current && <span>{time(current.startsAt)} – {time(current.endsAt)}</span>}
            {status}
          </div>
          {title}
          {next ? <div className="header-next"><b>Next</b><time>{time(next.startsAt)}</time><span>{next.title}</span></div>
            : <div className="header-next"><span>{current?.subtitle ?? selected?.channel.name}</span></div>}
          {meter}
        </div>
        {qr}
      </section>
    </> : <>
      <div className="guide-noise" aria-hidden="true" />
      <header className="guide-header">
        <div className="header-card">
          {poster}
          <div className="header-content">
            {title}
            <p className="header-subtitle">{current?.subtitle ?? selected?.channel.callsign}</p>
            <div className="header-meta"><span>{selected?.channel.name}</span>{current && <span>{time(current.startsAt)}–{time(current.endsAt)}</span>}{status}</div>
            {meter}
          </div>
        </div>
        <div className="header-right">{skin.assets?.logo && <StationMark skin={skin} />}{clock}</div>
        {qr}
      </header>
      {skin.assets?.art && <img className="station-art" src={skin.assets.art} alt="" />}
    </>}
    <section className="guide-grid" aria-label="Cable programme guide" data-paged={digibox && rows.length > scale.rows ? true : undefined}>
      <div className="time-row">
        <div className="time-label">{digibox ? grid && "Today" : selector}</div>
        <div className="time-slots">
          {grid ? Array.from({ length: slots }, (_, i) => {
            const at = start + i * minutes * 60_000;
            return <div key={at} className={`time-slot ${i === 0 ? "is-active" : ""}`}>{time(at)}</div>;
          }) : <><div className="time-slot is-active">Now</div><div className="time-slot">Next</div></>}
          {grid && horizon && <i className="time-marker" style={{ left: `${100 * (now - start) / span}%` }} />}
        </div>
      </div>
      <div className="channel-viewport"><div className="channel-rows">{rows.map((row) => {
        const { channel, blocks } = row;
        const active = selected === row;
        const air = onAir(row.shows, now);
        const live = air.current;
        const program = live && isProgram(live) ? live : undefined;
        const scheduled = blocks.filter((block) => block.end > start && block.start < end);
        const select = () => onSelectChannel(channel);
        const tune = () => { if (live) onTune(live); };
        return <div key={channel.id} ref={active ? focus : null} className={`channel-row ${active ? "is-active" : ""}`}>
          <button className="channel-cell" type="button" aria-pressed={active} style={classic ? { borderColor: channel.accent } : undefined} onClick={select} onDoubleClick={tune}>
            <span className="channel-number">{String(channel.number).padStart(2, "0")}</span><span className="channel-name">{channel.name}</span>{classic && <span className="channel-call">{channel.callsign}</span>}
          </button>
          <div className="program-grid" data-earlier={digibox && grid && scheduled.some((block) => block.start < start) || undefined}
            data-later={digibox && grid && blocks.some((block) => block.end > end) || undefined}>
            {grid ? scheduled.map(({ item: block, start: from, end: to }) => {
              const left = 100 * (Math.max(from, start) - start) / span;
              const right = 100 * (end - Math.min(to, end)) / span;
              const playing = live?.blockId === block.id;
              const focused = active && playing;
              const subtitle = playing && program && program.title !== block.title ? program.title : undefined;
              return <button key={block.id} type="button" className={`program-card ${focused ? "is-active" : ""}`} aria-current={focused || undefined}
                style={{ left: `${left}%`, right: `${right}%`, borderColor: focused && classic ? channel.accent : undefined }}
                title={`${block.title} · ${time(from)}–${time(to)}`} onClick={select} onDoubleClick={playing ? tune : undefined}>
                {classic && <span className="program-tag">{time(from)}{right + left < 75 && `–${time(to)}`}</span>}
                <span className="program-title">{block.title}</span>
                {subtitle && <span className="program-subtitle">{subtitle}</span>}
              </button>;
            }) : <>
              <button type="button" className={`program-card ${active && live ? "is-active" : ""}`} onClick={select} onDoubleClick={tune}>
                <span className="program-title">{program?.title ?? scheduled.find((b) => b.item.id === live?.blockId)?.item.title ?? "Off air"}</span>
                {live && <span className="program-subtitle">Until {time(live.endsAt)}</span>}
              </button>
              <button type="button" className="program-card" onClick={select}>
                <span className="program-title">{air.next?.title ?? "—"}</span>
                {air.next && <span className="program-subtitle">{time(air.next.startsAt)}</span>}
              </button>
            </>}
            {grid && !scheduled.length && <div className="program-card standby"><span className="program-title">{channel.standbyMessage ?? "Off air"}</span></div>}
          </div>
        </div>;
      })}</div></div>
    </section>
    {horizon && <footer className="guide-footer">
      <span><kbd>↑ ↓</kbd> Channel</span><span><kbd>← →</kbd> View</span><span><kbd>OK</kbd> Watch</span>
      {skin.id === "mars-cable" && <strong>Mars College <i /> Salton Sea, CA</strong>}
    </footer>}
    {digibox && <footer className="digibox-footer">
      <div className="digibox-keys">
        <button type="button" onClick={() => setView(grid ? "now-next" : "grid")}><kbd data-key="red"><i data-arrow="left" /><i data-arrow="right" /></kbd>View</button>
        <span><kbd data-key="green"><i data-arrow="up" /><i data-arrow="down" /></kbd>Channel</span>
        <span><kbd data-key="yellow">0–9</kbd>Number</span><span><kbd data-key="blue">CH ±</kbd>Surf</span>
      </div>
      <p>Press <kbd>OK</kbd> to watch</p>
    </footer>}
  </main>;
}
