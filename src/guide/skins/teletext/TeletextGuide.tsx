import * as React from "react";
import type { LegacyGuide } from "../../components/LegacyGuide";
import { clockFor, indexListings, isProgram, onAir } from "../../components/listings";
import type { Occurrence, Presentation } from "../../presentation";
import type { Skin } from "../manifest";
import { GuideStyle } from "../SkinRoot";
import { useViewport } from "../screen";
import { broadcastColour, COLUMNS, fit, headerClock, LINES, listingTime, meter, mosaic, placeBlocks, sextant, wrap, type Colour } from "./cells";

type GuideProps = React.ComponentProps<typeof LegacyGuide>;

// Column plan, in character cells.
const NAME = 11, CHANNEL = 14, PROGRAMMES = COLUMNS - 1 - CHANNEL;
const PREVIEW = 10, DETAIL = COLUMNS - PREVIEW;
const LIST_LINES = 16, ROW_LINES = 2, PAGE_ROWS = LIST_LINES / ROW_LINES;

// Mosaic wordmark: letters six mosaic pixels wide and nine tall (three cells
// by three lines), one cell apart.
const LETTERS = {
  C: [".####.", "##..##", "##....", "##....", "##....", "##....", "##....", "##..##", ".####."],
  A: [".####.", "##..##", "##..##", "##..##", "######", "##..##", "##..##", "##..##", "##..##"],
  B: ["#####.", "##..##", "##..##", "##..##", "#####.", "##..##", "##..##", "##..##", "#####."],
  L: ["##....", "##....", "##....", "##....", "##....", "##....", "##....", "##....", "######"],
  E: ["######", "##....", "##....", "##....", "#####.", "##....", "##....", "##....", "######"],
};
const BRAND = mosaic(LETTERS.C.map((_, y) => Object.values(LETTERS).map((letter) => letter[y]).join("..")));
const CURSOR = sextant(1 | 4 | 8 | 16);

/** The page is a 40 x 25 cell grid filling the screen like a widescreen set
 * stretching a 4:3 page. Cells are whole pixels tall so mosaics and scanlines
 * stay on the glyph grid. The stretch uses the page's laid-out width, since
 * the browser rounds glyph advances to whole pixels. */
function useCells(page: React.RefObject<HTMLDivElement | null>) {
  const { width, height } = useViewport();
  const ch = Math.max(8, Math.floor(height / LINES));
  const cw = Math.min(width / COLUMNS, ch * 1.4);
  const [laidOut, setLaidOut] = React.useState(0.6 * ch * COLUMNS);
  React.useLayoutEffect(() => {
    const element = page.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setLaidOut(element.offsetWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [page]);
  return { "--ch": `${ch}px`, "--cw": `${cw}px`, "--stretch": cw * COLUMNS / laidOut } as React.CSSProperties;
}

function useNow() {
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** A run of cells: fixed width so a glyph outside the face cannot shift the grid. */
function Cells({ text, fg = "white", bg, width, flash, className }: { text: string; fg?: Colour; bg?: Colour; width?: number; flash?: boolean; className?: string }) {
  const size = width ?? Array.from(text).length;
  return <span className={`tt-cells${flash ? " tt-flash" : ""}${className ? ` ${className}` : ""}`} data-fg={fg} data-bg={bg} style={{ width: `${size}ch` }}>{fit(text, size)}</span>;
}

/** Which sub-page the shared guide scroll is showing: native scroll for
 * manual moves plus the track's animated offset while it pages by itself.
 * Each new sub-page or view restarts the line-by-line arrival, as a page does
 * when it comes round in the broadcast cycle. The attribute is set in the
 * same frame the cut lands, so the new rows never flash up all at once. */
function useSubpage(list: React.RefObject<HTMLDivElement | null>, view: string) {
  const [subpage, setSubpage] = React.useState(0);
  React.useEffect(() => {
    const viewport = list.current, track = viewport?.firstElementChild;
    if (!viewport || !(track instanceof HTMLElement)) return;
    let shown = -1, frame = 0;
    const tick = () => {
      const offset = viewport.scrollTop - new DOMMatrixReadOnly(getComputedStyle(track).transform).m42;
      const index = Math.round(offset / viewport.clientHeight);
      if (index !== shown) {
        shown = index;
        viewport.dataset.arrival = viewport.dataset.arrival === "a" ? "b" : "a";
        setSubpage(index);
      }
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [list, view]);
  return subpage;
}

function Preview({ current, channel, mediaSources, renderPreview }: Pick<GuideProps, "mediaSources" | "renderPreview"> & { current?: Occurrence; channel?: string }) {
  const sources = current && !renderPreview ? mediaSources(current.media) : undefined;
  return <div className="tt-preview">
    <Cells text={channel ?? ""} fg="cyan" />
    <div className="poster-preview">{current && (renderPreview ? renderPreview(current) : sources && (
      current.media.kind === "video" && sources.src
        ? <video key={current.id} src={sources.src} poster={sources.poster} autoPlay muted loop playsInline />
        : <img key={current.id} src={current.media.kind === "image" ? sources.src ?? sources.poster : sources.poster} alt="" onError={(event) => { event.currentTarget.style.visibility = "hidden"; }} />
    ))}</div>
  </div>;
}

export function TeletextGuide({ presentation, selectedChannelId, offline, preview, mediaSources, renderPreview, onSelectChannel, onTune }: GuideProps) {
  const { skin, view } = React.useContext(GuideStyle)!;
  const grid = view === "grid";
  const page = React.useRef<HTMLDivElement>(null);
  const cells = useCells(page);
  const now = useNow();
  const { timezone, guideDensity } = presentation.revision;
  const { slotStart } = React.useMemo(() => clockFor(timezone), [timezone]);
  const header = React.useMemo(() => headerClock(timezone), [timezone]);
  const time = React.useMemo(() => listingTime(timezone), [timezone]);
  const rows = React.useMemo(() => indexListings(presentation), [presentation]);
  const selected = rows.find((row) => row.channel.id === selectedChannelId) ?? rows[0];
  const { current, next } = onAir(selected?.shows ?? [], now);

  const minutes = guideDensity === "quarter-hour" ? 15 : guideDensity === "hour" ? 60 : 30;
  const start = slotStart(now, minutes), end = start + 3 * minutes * 60_000;

  const list = React.useRef<HTMLDivElement>(null);
  const subpage = useSubpage(list, view);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_ROWS));
  const pageNumber = grid ? 601 : 602;
  const status = offline ? <Cells text=" OFFLINE" fg="red" width={12} flash /> : preview ? <Cells text=" PREVIEW" fg="magenta" width={12} /> : <Cells text={` ${header.date(now)}`} width={12} />;
  // Short cuts inside a long block show the block's hours, as a listing would.
  const span = selected?.blocks.find((block) => block.item.id === current?.blockId) ?? (current && { start: Date.parse(current.startsAt), end: Date.parse(current.endsAt) });
  const range = span ? `${time(span.start)}-${time(span.end)} ` : "";

  const channelColour = selected ? broadcastColour(selected.channel.accent) : "white";
  const bar = meter(span ? 100 * (now - span.start) / (span.end - span.start) : 0, PREVIEW);
  const title = current?.title ?? selected?.channel.standbyMessage ?? "Off air";

  return <main className="teletext" data-view={view} style={cells}>
    <div className="tt-screen">
      <div className="tt-page" ref={page}>
        <div className="tt-line">
          <Cells text={` P${pageNumber}`} />
          <Cells text={` ${fit(skin.name.toUpperCase(), 9)}`} fg="yellow" />
          <Cells text={` ${pageNumber} `} />
          {status}
          <Cells text={header.time(now)} fg="yellow" width={8} />
        </div>

        {BRAND.map((line, i) => <div key={i} className="tt-line" data-bg="blue" style={{ width: `${DETAIL}ch` }}>
          <Cells text={` ${line} `} fg="yellow" />
          {i === 1 && <><Cells text="text" className="tt-double" /><Cells text={` ${sextant(16, true)}${sextant(48, true)}${sextant(60, true)}${sextant(63, true)}`} fg="green" /></>}
        </div>)}

        <div className="tt-line">
          <Cells text={` ${String(selected?.channel.number ?? "").padStart(2, "0")} ${selected?.channel.name ?? ""}`} fg={channelColour} width={DETAIL - range.length} />
          <Cells text={range} fg="cyan" />
        </div>
        <div className="tt-line tt-tall">
          <Cells text={` ${title}`} fg={current ? "white" : "magenta"} width={DETAIL} className="tt-double" />
        </div>
        <div className="tt-line">
          {next ? <><Cells text={` ${time(next.startsAt)} `} fg="yellow" /><Cells text={next.title} fg="cyan" width={DETAIL - 2 - Array.from(time(next.startsAt)).length} /></>
            : <Cells text="" width={DETAIL} />}
          <Cells text={bar.on} fg="green" />
          <Cells text={sextant(63, true).repeat(bar.cells)} fg="blue" />
        </div>

        <div className="tt-line" data-bg="blue">
          <Cells text={pages > 1 ? ` ${subpage + 1}/${pages}` : ""} width={CHANNEL + 1} />
          {grid ? <span className="tt-ruler" style={{ width: `${PROGRAMMES}ch` }}>
            {[0, 1, 2].map((i) => {
              const at = start + i * minutes * 60_000;
              return <span key={at} className="tt-mark" style={{ left: `${Math.round(i * PROGRAMMES / 3)}ch` }}><Cells text={time(at, i === 0)} fg="yellow" /></span>;
            })}
          </span> : <><Cells text="NOW " /><Cells text="NEXT" fg="cyan" width={PROGRAMMES - 4} /></>}
        </div>

        <div ref={list} className="tt-list" data-guide-scroll="paged">
          <div className="tt-track" style={{ paddingBottom: `${(pages * PAGE_ROWS - rows.length) * ROW_LINES}em` }}>
            {rows.map((row, index) => {
              const { channel, blocks } = row;
              const active = row === selected;
              const air = onAir(row.shows, now);
              const live = air.current;
              const program = live && isProgram(live) ? live : undefined;
              const tune = () => { if (live) onTune(live); };
              const select = () => onSelectChannel(channel);
              const [first = "", second = ""] = wrap(channel.name, NAME, 2);
              const scheduled = placeBlocks(blocks.filter((block) => block.end > start && block.start < end), start, end, PROGRAMMES);
              return <div key={channel.id} className="tt-row" data-guide-selected={active || undefined} data-active={active || undefined}
                style={{ "--arrive": index % PAGE_ROWS } as React.CSSProperties}>
                <Cells text={active ? CURSOR : " "} fg="yellow" flash={active} className="tt-cursor" />
                <button type="button" className="tt-channel" style={{ width: `${CHANNEL}ch` }} aria-pressed={active} onClick={select} onDoubleClick={tune}>
                  <span className="tt-line">
                    <Cells text={String(channel.number).padStart(2, "0")} fg={broadcastColour(channel.accent)} />
                    <Cells text={` ${first}`} width={CHANNEL - 2} />
                  </span>
                  <span className="tt-line"><Cells text={`   ${second}`} width={CHANNEL} /></span>
                </button>
                <div className="tt-programmes" style={{ width: `${PROGRAMMES}ch` }}>
                  {grid ? scheduled.length ? scheduled.map(({ item: block, left, width }, i) => {
                    const playing = live?.blockId === block.id;
                    const [a = "", b = ""] = wrap(block.title, width - 1, 2);
                    return <button key={block.id} type="button" className="tt-block" data-active={active && playing || undefined}
                      style={{ left: `${left}ch`, width: `${width}ch` }} onClick={select} onDoubleClick={playing ? tune : undefined}>
                      <span className="tt-line"><Cells text={` ${a}`} fg={i % 2 ? "cyan" : "white"} /></span>
                      <span className="tt-line"><Cells text={` ${b}`} fg={i % 2 ? "cyan" : "white"} /></span>
                    </button>;
                  }) : <span className="tt-block tt-standby"><span className="tt-line"><Cells text={` ${channel.standbyMessage ?? "Off air"}`} fg="magenta" width={PROGRAMMES} /></span></span>
                    : <button type="button" className="tt-block tt-wide" data-active={active && live ? true : undefined} onClick={select} onDoubleClick={tune}>
                      <span className="tt-line"><Cells text={` ${program?.title ?? live?.title ?? "Off air"}`} fg={live ? "white" : "magenta"} width={PROGRAMMES} /></span>
                      <span className="tt-line">{air.next
                        ? <><Cells text={` ${time(air.next.startsAt)} `} fg="yellow" /><Cells text={air.next.title} fg="cyan" width={PROGRAMMES - 2 - Array.from(time(air.next.startsAt)).length} /></>
                        : <Cells text="" width={PROGRAMMES} />}</span>
                    </button>}
                </div>
              </div>;
            })}
          </div>
        </div>
      </div>
      <Preview current={current} channel={selected?.channel.callsign} mediaSources={mediaSources} renderPreview={renderPreview} />
    </div>
  </main>;
}

/** Tune banner: boxed lines over the picture, like a newsflash page. */
export function TeletextBanner({ occurrence, presentation }: { occurrence: Occurrence; presentation: Presentation; skin: Skin }) {
  const page = React.useRef<HTMLDivElement>(null);
  const cells = useCells(page);
  const now = useNow();
  const { timezone } = presentation.revision;
  const time = React.useMemo(() => listingTime(timezone), [timezone]);
  const channel = presentation.channels.find((c) => c.id === occurrence.channelId);
  const next = presentation.occurrences.find((item) => item.channelId === occurrence.channelId && item.startsAt >= occurrence.endsAt && isProgram(item));
  const block = presentation.blocks.find((item) => item.id === occurrence.blockId) ?? occurrence;
  const startsAt = Date.parse(block.startsAt), endsAt = Date.parse(block.endsAt);
  const bar = meter(100 * (now - startsAt) / (endsAt - startsAt), 12);
  return <aside className="tt-banner" style={cells} aria-live="polite">
    <div className="tt-screen">
      <div className="tt-page" ref={page}>
        <div className="tt-line">
          <Cells text={` ${String(channel?.number ?? "").padStart(2, "0")} `} fg={broadcastColour(channel?.accent ?? "")} bg="blue" />
          <Cells text={`${channel?.name ?? ""} `} bg="blue" />
          <Cells text={` ${time(startsAt)}-${time(endsAt)} `} fg="cyan" className="tt-box" />
        </div>
        <div className="tt-line tt-tall"><Cells text={` ${fit(occurrence.title, COLUMNS - 3).trimEnd()} `} className="tt-double tt-box" /></div>
        {next && <div className="tt-line">
          <Cells text={` ${time(next.startsAt)} `} fg="yellow" className="tt-box" />
          <Cells text={`${fit(next.title, COLUMNS - 9).trimEnd()} `} fg="cyan" className="tt-box" />
        </div>}
        <div className="tt-line">
          <Cells text={` ${bar.on}`} fg="green" className="tt-box" />
          <Cells text={`${sextant(63, true).repeat(bar.cells)} `} fg="blue" className="tt-box" />
        </div>
      </div>
    </div>
  </aside>;
}
