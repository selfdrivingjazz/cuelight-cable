import * as React from "react";
import type { Channel, Occurrence, Presentation } from "../../presentation";
import type { LegacyGuide } from "../../components/LegacyGuide";
import { GuideStyle } from "../SkinRoot";
import type { Skin } from "../manifest";
import { clockFor, indexListings, isProgram, onAir } from "../../components/listings";
import { RemoteQRCode } from "../../components/RemoteInput";

type GuideProps = React.ComponentProps<typeof LegacyGuide>;

const pad = (number: number | undefined) => String(number ?? "").padStart(2, "0");

/** The package logo when it has one, otherwise the skin name set as CG type. */
function Mark({ skin }: { skin: Skin }) {
  return skin.assets?.logo
    ? <img className="vhs-mark" src={skin.assets.logo} alt={skin.name} />
    : <strong className="vhs-mark vhs-cg">{skin.name}</strong>;
}

function Poster({ current, channel, mediaSources, renderPreview }: Pick<GuideProps, "mediaSources" | "renderPreview"> & { current?: Occurrence; channel?: Channel }) {
  const sources = current && !renderPreview ? mediaSources(current.media) : undefined;
  return <div className="vhs-poster">
    <span className="vhs-poster-label">{channel?.callsign}</span>
    <div className="poster-preview">{current && (renderPreview ? renderPreview(current) : sources && (
      current.media.kind === "video" && sources.src
        ? <video key={current.id} src={sources.src} poster={sources.poster} autoPlay muted loop playsInline />
        : <img key={current.id} src={current.media.kind === "image" ? sources.src ?? sources.poster : sources.poster} alt="" onError={(event) => { event.currentTarget.style.visibility = "hidden"; }} />
    ))}</div>
  </div>;
}

/** Each channel's next programme, crawled along the bottom like a character
 * generator's text page. The track is doubled so the loop has no seam. */
function Crawl({ items }: { items: { key: string; at: string; number: string; name: string; title: string }[] }) {
  if (!items.length) return null;
  const list = (copy: number) => items.map((item) => <span key={`${copy}-${item.key}`} className="vhs-crawl-item">
    <time>{item.at}</time><b>{item.number}</b><span>{item.name}</span><em>{item.title}</em>
  </span>);
  return <footer className="vhs-crawl">
    <b className="vhs-crawl-tab">Next</b>
    <div className="vhs-crawl-window">
      <div className="vhs-crawl-track" style={{ "--crawl-items": items.length } as React.CSSProperties}>
        <div>{list(0)}</div><div aria-hidden="true">{list(1)}</div>
      </div>
    </div>
  </footer>;
}

export function VhsGuide({ presentation, selectedChannelId, offline, preview, mediaSources, renderPreview, remoteURL, showQR, onSelectChannel, onTune }: GuideProps) {
  const { skin, scale, view, setView } = React.useContext(GuideStyle)!;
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
  const slots = grid ? (scale.narrow ? 2 : 3) : 2;
  const start = slotStart(now, minutes);
  const span = slots * minutes * 60_000;
  const end = start + span;
  const crawl = rows.flatMap(({ channel, shows }) => {
    const upcoming = onAir(shows, now).next;
    return upcoming ? [{ key: channel.id, at: time(upcoming.startsAt), number: pad(channel.number), name: channel.name, title: upcoming.title }] : [];
  });

  return <main className="vhs" data-view={view} style={{ "--slots": slots } as React.CSSProperties}>
    <div className="vhs-tape" aria-hidden="true">
      {skin.assets?.art && <img className="vhs-photo" src={skin.assets.art} alt="" />}
      <i className="vhs-tracking" />
    </div>

    <header className="vhs-top">
      <Mark skin={skin} />
      <div className="vhs-osd">
        <span className="vhs-osd-time">{time(now)}</span>
        <span>{date(now)}</span>
        {offline && <span className="vhs-flag">Schedule may be out of date</span>}
        {preview && <span className="vhs-flag">Preview</span>}
      </div>
    </header>

    <section className="vhs-now vhs-box" aria-label="Selected channel">
      <Poster channel={selected?.channel} current={current} mediaSources={mediaSources} renderPreview={renderPreview} />
      <div className="vhs-now-text">
        <div className="vhs-now-channel"><b>{pad(selected?.channel.number)}</b><span>{selected?.channel.name}</span>
          {current && <time>{time(current.startsAt)} – {time(current.endsAt)}</time>}</div>
        <h1 className="vhs-cg">{current?.title ?? selected?.channel.standbyMessage ?? "Off air"}</h1>
        {next ? <div className="vhs-now-next"><b>Next</b><time>{time(next.startsAt)}</time><span>{next.title}</span></div>
          : <div className="vhs-now-next"><span>{current?.subtitle}</span></div>}
        <div className="vhs-meter"><i style={{ width: `${progress}%` }} /></div>
      </div>
      {showQR && remoteURL && <RemoteQRCode url={remoteURL} />}
    </section>

    <section className="vhs-board vhs-box" aria-label="Cable programme guide">
      <div className="vhs-ruler">
        <nav className="vhs-views" aria-label="Guide view">
          <button type="button" aria-pressed={grid} onClick={() => setView("grid")}>Grid</button>
          <button type="button" aria-pressed={!grid} onClick={() => setView("now-next")}>Now &amp; next</button>
        </nav>
        <div className="vhs-slots">
          {grid ? Array.from({ length: slots }, (_, i) => {
            const at = start + i * minutes * 60_000;
            return <span key={at}>{time(at)}</span>;
          }) : <><span>Now</span><span>Next</span></>}
          {grid && <i className="vhs-needle" style={{ left: `${100 * (now - start) / span}%` }} />}
        </div>
      </div>
      <div className="vhs-viewport" data-guide-scroll>
        <div className="vhs-track">{rows.map((row) => {
          const { channel, blocks } = row;
          const active = selected === row;
          const air = onAir(row.shows, now);
          const live = air.current;
          const program = live && isProgram(live) ? live : undefined;
          const scheduled = blocks.filter((block) => block.end > start && block.start < end);
          const select = () => onSelectChannel(channel);
          const tune = () => { if (live) onTune(live); };
          return <div key={channel.id} className="vhs-row" data-guide-selected={active || undefined}>
            <button className="vhs-channel" type="button" aria-pressed={active} onClick={select} onDoubleClick={tune}>
              <span className="vhs-number">{pad(channel.number)}</span><span className="vhs-name">{channel.name}</span>
            </button>
            <div className="vhs-programs">
              {grid ? scheduled.map(({ item: block, start: from, end: to }) => {
                const playing = live?.blockId === block.id;
                const focused = active && playing;
                const subtitle = playing && program && program.title !== block.title ? program.title : undefined;
                return <button key={block.id} type="button" className="vhs-program" aria-current={focused || undefined}
                  style={{ left: `${100 * (Math.max(from, start) - start) / span}%`, right: `${100 * (end - Math.min(to, end)) / span}%` }}
                  title={`${block.title} · ${time(from)}–${time(to)}`} onClick={select} onDoubleClick={playing ? tune : undefined}>
                  <span className="vhs-title">{block.title}</span>
                  {subtitle && <span className="vhs-subtitle">{subtitle}</span>}
                </button>;
              }) : <>
                <button type="button" className="vhs-program" aria-current={(active && Boolean(live)) || undefined} onClick={select} onDoubleClick={tune}>
                  <span className="vhs-title">{program?.title ?? scheduled.find((b) => b.item.id === live?.blockId)?.item.title ?? "Off air"}</span>
                  {live && <span className="vhs-subtitle">Until {time(live.endsAt)}</span>}
                </button>
                <button type="button" className="vhs-program" onClick={select}>
                  <span className="vhs-title">{air.next?.title ?? "—"}</span>
                  {air.next && <span className="vhs-subtitle">{time(air.next.startsAt)}</span>}
                </button>
              </>}
              {grid && !scheduled.length && <div className="vhs-program vhs-standby"><span className="vhs-title">{channel.standbyMessage ?? "Off air"}</span></div>}
            </div>
          </div>;
        })}</div>
      </div>
    </section>

    <Crawl items={crawl} />
    <i className="vhs-headswitch" aria-hidden="true" />
    <i className="vhs-glass" aria-hidden="true" />
  </main>;
}

/** Tuning: the deck's own channel readout in the corner and a CG lower third. */
export function VhsBanner({ occurrence, presentation, skin }: { occurrence: Occurrence; presentation: Presentation; skin: Skin }) {
  const channel = presentation.channels.find((c) => c.id === occurrence.channelId);
  const next = presentation.occurrences.find((item) => item.channelId === occurrence.channelId && item.startsAt >= occurrence.endsAt && isProgram(item));
  const { time } = clockFor(presentation.revision.timezone);
  const start = Date.parse(occurrence.startsAt), end = Date.parse(occurrence.endsAt);
  const progress = Math.max(0, Math.min(100, 100 * (Date.now() - start) / (end - start)));
  return <aside className="vhs-banner" aria-live="polite">
    <div className="vhs-banner-osd">{pad(channel?.number)}</div>
    <div className="vhs-banner-third vhs-box">
      <div className="vhs-banner-head"><span>{channel?.name}</span><time>{time(start)} – {time(end)}</time><Mark skin={skin} /></div>
      <h1 className="vhs-cg">{occurrence.title}</h1>
      {next && <div className="vhs-now-next"><b>Next</b><time>{time(next.startsAt)}</time><span>{next.title}</span></div>}
      <div className="vhs-meter"><i style={{ width: `${progress}%` }} /></div>
    </div>
  </aside>;
}
