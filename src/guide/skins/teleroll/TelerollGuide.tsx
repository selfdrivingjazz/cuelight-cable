import * as React from "react";
import type { LegacyGuide } from "../../components/LegacyGuide";
import type { Channel, Occurrence, Presentation } from "../../presentation";
import { clockFor, indexListings, isProgram, onAir } from "../../components/listings";
import { RemoteQRCode } from "../../components/RemoteInput";
import { GuideStyle } from "../SkinRoot";
import type { Skin } from "../../../server/shared/manifest";

type GuideProps = React.ComponentProps<typeof LegacyGuide>;

// Promo and ad cards cut on the same beat, half a beat apart.
const beat = 8_000;

// Short cuts reshuffle the upcoming list between beats. Hold the displayed
// card until its next cut so a clock tick or refresh cannot retrigger a wipe.
function useCard<T>(turn: number, choices: () => T[]) {
  function pick() {
    const items = choices();
    return { turn, item: items.length ? items[turn % items.length] : undefined };
  }
  const [card, setCard] = React.useState(pick);
  if (card.turn !== turn) setCard(pick());
  return card.item;
}

function Tab({ channel }: { channel?: Channel }) {
  return <span className="tr-tab"><b>{channel?.number}</b><span>{channel?.callsign}</span></span>;
}

/* Early-90s cable listings channel: live window flanked by promo and ad
   cards, a striped time bar holding the clock, and a listings grid that the
   shared crawl rolls from bottom to top. */
export function TelerollGuide({ presentation, selectedChannelId, offline, mediaSources, renderPreview, remoteURL, showQR, onSelectChannel, onTune }: GuideProps) {
  const { scale, view } = React.useContext(GuideStyle)!;
  const grid = view === "grid";
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const { timezone, guideDensity } = presentation.revision;
  const { time, slotStart } = React.useMemo(() => clockFor(timezone), [timezone]);
  const rows = React.useMemo(() => indexListings(presentation), [presentation]);
  const ads = React.useMemo(() => {
    const seen = new Map<string, Occurrence>();
    for (const item of presentation.occurrences) if (item.kind === "bumper" && !seen.has(item.title)) seen.set(item.title, item);
    return [...seen.values()];
  }, [presentation]);
  const selected = rows.find((row) => row.channel.id === selectedChannelId) ?? rows[0];
  const { current, next } = onAir(selected?.shows ?? [], now);

  const minutes = guideDensity === "quarter-hour" ? 15 : guideDensity === "hour" ? 60 : 30;
  const slots = grid ? scale.narrow ? 2 : 3 : 2;
  const start = slotStart(now, minutes);
  const span = slots * minutes * 60_000;
  const end = start + span;

  const promo = useCard(Math.floor(now / beat), () => rows.flatMap((row) => {
    const air = onAir(row.shows, now);
    return air.next ? [{ channel: row.channel, show: air.next }] : [];
  }).sort((a, b) => a.show.startsAt.localeCompare(b.show.startsAt) || a.channel.number - b.channel.number));
  const ad = useCard(Math.floor((now + beat / 2) / beat), () => ads);
  const adSources = ad && mediaSources(ad.media);
  const clock = time(now);

  return <main className="teleroll" data-view={view} style={{ "--slots": slots } as React.CSSProperties}>
    <section className="tr-top">
      <aside className="tr-side tr-left">
        <div className="tr-wordmark" aria-label="Teleroll" role="img"><span aria-hidden="true">Tele</span><span aria-hidden="true">roll</span></div>
        {promo && <div key={`${promo.channel.id}:${promo.show.id}`} className="tr-promo tr-wipe">
          <div className="tr-promo-when"><b>Next</b><time>{time(promo.show.startsAt)}</time></div>
          <Tab channel={promo.channel} />
          <h2>{promo.show.title}</h2>
        </div>}
      </aside>
      <div className="tr-window">
        <div className="tr-screen">{current && renderPreview?.(current)}</div>
        <div className="tr-caption">
          <Tab channel={selected?.channel} />
          <div className="tr-caption-text">
            <h1>{current?.title ?? selected?.channel.standbyMessage ?? "Off air"}</h1>
            <p>
              {current && <time>{time(current.startsAt)}–{time(current.endsAt)}</time>}
              {next && <span><b>Next</b> {time(next.startsAt)} {next.title}</span>}
            </p>
          </div>
        </div>
        {offline && <div className="tr-flags"><span>Offline</span></div>}
      </div>
      <aside className="tr-side tr-right">
        {ad && <figure key={ad.title} className="tr-ad tr-wipe">
          <div className="tr-ad-art">{ad.hasThumbnail === false && ad.media.kind === "video"
            ? adSources?.src && <video src={adSources.src} preload="metadata" muted playsInline />
            : <img src={ad.hasThumbnail === false ? adSources?.src : adSources?.poster} alt="" />}</div>
          <figcaption>{ad.title}</figcaption>
        </figure>}
        {showQR && remoteURL && <RemoteQRCode url={remoteURL} />}
      </aside>
    </section>

    <section className="tr-listings" aria-label="Cable programme guide">
      <div className="tr-timebar">
        <div className="tr-clock"><time>{clock}</time></div>
        <div className="tr-slots">
          {grid ? Array.from({ length: slots }, (_, i) => {
            const at = start + i * minutes * 60_000;
            return <div key={at} className="tr-slot">{time(at)}</div>;
          }) : <><div className="tr-slot">Now</div><div className="tr-slot">Next</div></>}
        </div>
      </div>
      <div className="tr-viewport" data-guide-scroll>
        <div className="tr-track">{rows.map((row, index) => {
          const { channel, blocks } = row;
          const active = selected === row;
          const air = onAir(row.shows, now);
          const live = air.current;
          const program = live && isProgram(live) ? live : undefined;
          const select = () => onSelectChannel(channel);
          const tune = () => { if (live) onTune(live); };
          const scheduled = blocks.filter((block) => block.end > start && block.start < end);
          return <div key={channel.id} className="tr-row" data-active={active || undefined} data-odd={index % 2 || undefined} data-guide-selected={active || undefined}>
            <button type="button" className="tr-channel" aria-pressed={active} onClick={select} onDoubleClick={tune}>
              <b>{channel.number}</b><span>{channel.callsign}</span>
            </button>
            <div className="tr-cells">
              {grid ? scheduled.length ? scheduled.map(({ item: block, start: from, end: to }) => {
                const playing = live?.blockId === block.id;
                const subtitle = playing && program && program.title !== block.title ? program.title : undefined;
                return <button key={block.id} type="button" className="tr-cell" data-live={(active && playing) || undefined}
                  data-earlier={from < start || undefined} data-later={to > end || undefined}
                  style={{ left: `${100 * (Math.max(from, start) - start) / span}%`, right: `${100 * (end - Math.min(to, end)) / span}%` }}
                  title={`${block.title} · ${time(from)}–${time(to)}`} onClick={select} onDoubleClick={playing ? tune : undefined}>
                  <span className="tr-title">{block.title}</span>
                  {subtitle && <span className="tr-sub">{subtitle}</span>}
                </button>;
              }) : <div className="tr-cell tr-standby"><span className="tr-title">{channel.standbyMessage ?? "Off air"}</span></div>
              : <>
                <button type="button" className="tr-cell" data-live={(active && live) || undefined} onClick={select} onDoubleClick={tune}>
                  <span className="tr-title">{program?.title ?? scheduled.find((b) => b.item.id === live?.blockId)?.item.title ?? channel.standbyMessage ?? "Off air"}</span>
                </button>
                <button type="button" className="tr-cell" onClick={select}>
                  {air.next && <time>{time(air.next.startsAt)}</time>}
                  <span className="tr-title">{air.next?.title ?? "—"}</span>
                </button>
              </>}
            </div>
          </div>;
        })}</div>
      </div>
    </section>
    <div className="tr-grain" aria-hidden="true" />
  </main>;
}

export function TelerollBanner({ occurrence, presentation }: { occurrence: Occurrence; presentation: Presentation; skin: Skin }) {
  const channel = presentation.channels.find((c) => c.id === occurrence.channelId);
  const next = presentation.occurrences.find((item) => item.channelId === occurrence.channelId && item.startsAt >= occurrence.endsAt && isProgram(item));
  const { time } = clockFor(presentation.revision.timezone);
  return <aside className="tr-banner" aria-live="polite">
    <Tab channel={channel} />
    <div className="tr-banner-body">
      <p><time>{time(occurrence.startsAt)}–{time(occurrence.endsAt)}</time><span>{channel?.name}</span></p>
      <h1>{occurrence.title}</h1>
      {next && <p className="tr-banner-next"><b>Next</b><time>{time(next.startsAt)}</time><span>{next.title}</span></p>}
    </div>
  </aside>;
}
