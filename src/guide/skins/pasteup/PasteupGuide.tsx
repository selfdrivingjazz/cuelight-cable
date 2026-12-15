import * as React from "react";
import type { LegacyGuideProps } from "../../components/LegacyGuide";
import { clockFor, indexListings, isProgram, onAir } from "../../components/listings";
import { RemoteQRCode } from "../../components/RemoteInput";
import type { Occurrence, Presentation } from "../../presentation";
import type { Skin } from "../manifest";
import { GuideStyle } from "../SkinRoot";
import * as marks from "./marks";

// Paste-up: listings typed on paper strips and glued to a photocopied board a
// little out of true. Every hand-made mark sits around the type, never on it.
const tilts = [-0.32, 0.18, -0.08, 0.36, -0.22, 0.06, 0.27, -0.15, 0.12];
const nudges = [0, 0.35, -0.2, 0.15, -0.3, 0.25, -0.05];
const stampTilts = [-4, 2.5, -1.5, 3.5, -3, 1, -2.2, 4];

const views = { loop: "0 0 200 100", arrow: "0 0 100 60", down: "0 0 40 45" } as const;
function Mark({ kind, className }: { kind: keyof typeof views; className: string }) {
  return <svg className={`pa-mark ${className}`} viewBox={views[kind]} preserveAspectRatio={kind === "loop" ? "none" : "xMidYMid meet"} aria-hidden="true">
    {marks[kind].map((d, take) => <path key={take} d={d} vectorEffect="non-scaling-stroke" />)}
  </svg>;
}

function Stamp({ number, tilt = 0, className = "" }: { number: number | undefined; tilt?: number; className?: string }) {
  return <span className={`pa-stamp ${className}`} style={{ "--stamp-tilt": `${tilt}deg` } as React.CSSProperties}>{String(number ?? "").padStart(2, "0")}</span>;
}

// Rub-down letters never land quite on the baseline.
const lift = [0, -0.035, 0.02, -0.015, 0.04, -0.03, 0.01, 0.03, -0.02];
const lean = [-1.5, 1, 0, 2, -1, 0.5, -2, 1.5, 0];
function Wordmark({ skin }: { skin: Skin }) {
  if (skin.assets?.logo) return <img className="pa-wordmark" src={skin.assets.logo} alt={skin.name} />;
  return <strong className="pa-wordmark" aria-label={skin.name}>{[...skin.name].map((letter, i) =>
    <span key={i} aria-hidden="true" data-worn={i % 7 === 4 || undefined}
      style={{ transform: `translateY(${lift[i % lift.length]}em) rotate(${lean[i % lean.length]}deg)` }}>{letter}</span>)}</strong>;
}

export function PasteupGuide({ presentation, selectedChannelId, offline, preview, mediaSources, renderPreview, remoteURL, showQR, onSelectChannel, onTune }: LegacyGuideProps) {
  const { skin, view, setView, scale } = React.useContext(GuideStyle)!;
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
  const { current, next, progress } = onAir(selected?.shows ?? [], now);
  const minutes = guideDensity === "quarter-hour" ? 15 : guideDensity === "hour" ? 60 : 30;
  const slots = grid ? scale.narrow ? 2 : 3 : 2;
  const start = slotStart(now, minutes);
  const span = slots * minutes * 60_000;
  const end = start + span;
  const sources = current && !renderPreview ? mediaSources(current.media) : undefined;

  return <main className="pasteup" data-view={view} style={{ "--slots": slots } as React.CSSProperties}>
    <header className="pa-header">
      <figure className="pa-photo">
        <div className="poster-preview">{current && (renderPreview ? renderPreview(current) : sources && (
          current.media.kind === "video" && sources.src
            ? <video key={current.id} src={sources.src} poster={sources.poster} autoPlay muted loop playsInline />
            : <img key={current.id} src={current.media.kind === "image" ? sources.src ?? sources.poster : sources.poster} alt="" onError={(event) => { event.currentTarget.style.visibility = "hidden"; }} />
        ))}</div>
      </figure>
      <section className="pa-now pa-paper" aria-label="Selected channel">
        <div className="pa-now-channel">
          <Stamp number={selected?.channel.number} tilt={-3} />
          <span>{selected?.channel.name}</span>
          {offline && <em className="pa-flag">Schedule may be out of date</em>}
          {preview && <em className="pa-flag">Preview</em>}
          {current && <time className="pa-now-span">{time(current.startsAt)}–{time(current.endsAt)}</time>}
        </div>
        <h1 className="pa-now-title">{current?.title ?? selected?.channel.standbyMessage ?? "Off air"}</h1>
        {next && <div className="pa-now-lines"><p><b>Next</b><time>{time(next.startsAt)}</time><span>{next.title}</span></p></div>}
        {current && <div className="pa-progress"><i style={{ width: `${progress}%` }} /></div>}
      </section>
      {showQR && remoteURL && <div className="pa-qr"><RemoteQRCode url={remoteURL} /></div>}
      <div className="pa-mast">
        <Wordmark skin={skin} />
        <div className="pa-clock pa-tape"><span className="pa-clock-time">{time(now)}</span><span className="pa-clock-date">{date(now)}</span></div>
      </div>
    </header>

    <section className="pa-guide" aria-label="Cable programme guide">
      <div className="pa-ruler">
        <nav className="pa-views" aria-label="Guide view">
          <button type="button" aria-pressed={grid} onClick={() => setView("grid")}>Grid{grid && <Mark kind="loop" className="pa-ring" />}</button>
          <button type="button" aria-pressed={!grid} onClick={() => setView("now-next")}>Now &amp; next{!grid && <Mark kind="loop" className="pa-ring" />}</button>
        </nav>
        <div className="pa-times pa-tape">
          {grid ? Array.from({ length: slots }, (_, i) => {
            const at = start + i * minutes * 60_000;
            return <span key={at}>{time(at)}</span>;
          }) : <><span>Now</span><span>Next</span></>}
          {grid && <i className="pa-now-at" style={{ left: `${100 * (now - start) / span}%` }}><Mark kind="down" className="pa-drop" /></i>}
        </div>
      </div>
      <div className="pa-viewport" data-guide-scroll>
        <div className="pa-track">{rows.map((row, index) => {
          const { channel, blocks } = row;
          const active = selected === row;
          const air = onAir(row.shows, now);
          const live = air.current;
          const program = live && isProgram(live) ? live : undefined;
          const scheduled = blocks.filter((block) => block.end > start && block.start < end);
          const select = () => onSelectChannel(channel);
          const tune = () => { if (live) onTune(live); };
          const ring = <Mark kind="loop" className="pa-ring" />;
          return <div key={channel.id} className="pa-row" data-guide-selected={active || undefined} data-active={active || undefined}
            data-paper={index % 5 === 2 ? "gold" : index % 7 === 4 ? "blue" : undefined}
            style={{ "--tilt": `${tilts[index % tilts.length]}deg`, "--nudge": `${nudges[index % nudges.length]}vw`, "--torn": `var(--torn-${index % 4})` } as React.CSSProperties}>
            {active && <Mark kind="arrow" className="pa-pointer" />}
            <button className="pa-channel pa-paper" type="button" aria-pressed={active} onClick={select} onDoubleClick={tune}>
              <Stamp number={channel.number} tilt={stampTilts[index % stampTilts.length]} />
              <span className="pa-channel-name">{channel.name}</span>
            </button>
            <div className="pa-strip pa-paper">
              {grid ? scheduled.map(({ item: block, start: from, end: to }) => {
                const left = 100 * (Math.max(from, start) - start) / span;
                const right = 100 * (end - Math.min(to, end)) / span;
                const playing = live?.blockId === block.id;
                const focused = active && playing;
                const subtitle = playing && program && program.title !== block.title ? program.title : undefined;
                return <button key={block.id} type="button" className="pa-show" data-active={focused || undefined} aria-current={focused || undefined}
                  data-cut={left > 0 || undefined} style={{ left: `${left}%`, right: `${right}%` }}
                  onClick={select} onDoubleClick={playing ? tune : undefined}>
                  <span className="pa-copy">
                    <span className="pa-title">{block.title}</span>
                    {subtitle && <span className="pa-subtitle">{subtitle}</span>}
                    {focused && ring}
                  </span>
                </button>;
              }) : <>
                <button type="button" className="pa-show" data-active={active && live ? true : undefined} onClick={select} onDoubleClick={tune}>
                  <span className="pa-copy">
                    <span className="pa-title">{program?.title ?? scheduled.find((b) => b.item.id === live?.blockId)?.item.title ?? "Off air"}</span>
                    {live && <span className="pa-subtitle">Until {time(live.endsAt)}</span>}
                    {active && live && ring}
                  </span>
                </button>
                <button type="button" className="pa-show" data-cut onClick={select}>
                  <span className="pa-copy">
                    <span className="pa-title">{air.next?.title ?? "—"}</span>
                    {air.next && <span className="pa-subtitle">{time(air.next.startsAt)}</span>}
                  </span>
                </button>
              </>}
              {grid && !scheduled.length && <div className="pa-show pa-standby"><span className="pa-copy"><span className="pa-title">{channel.standbyMessage ?? "Off air"}</span></span></div>}
            </div>
          </div>;
        })}</div>
      </div>
    </section>
  </main>;
}

export function PasteupBanner({ occurrence, presentation }: { occurrence: Occurrence; presentation: Presentation; skin: Skin }) {
  const channel = presentation.channels.find((c) => c.id === occurrence.channelId);
  const next = presentation.occurrences.find((item) => item.channelId === occurrence.channelId && item.startsAt >= occurrence.endsAt && isProgram(item));
  const { time } = clockFor(presentation.revision.timezone);
  const start = Date.parse(occurrence.startsAt), end = Date.parse(occurrence.endsAt);
  const progress = Math.max(0, Math.min(100, 100 * (Date.now() - start) / (end - start)));
  return <aside className="tune-banner pa-banner" aria-live="polite">
    <div className="pa-banner-channel">
      <Stamp number={channel?.number} tilt={-5} className="pa-banner-stamp" />
      <span>{channel?.name}</span>
    </div>
    <div className="pa-banner-body pa-paper">
      <h1 className="pa-now-title">{occurrence.title}</h1>
      <div className="pa-now-lines">
        <p><b>Now</b><time>{time(start)}–{time(end)}</time></p>
        {next && <p><b>Next</b><time>{time(next.startsAt)}</time><span>{next.title}</span></p>}
      </div>
      <div className="pa-progress"><i style={{ width: `${progress}%` }} /></div>
    </div>
  </aside>;
}
