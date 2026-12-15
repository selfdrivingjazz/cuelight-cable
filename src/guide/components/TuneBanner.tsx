import * as React from "react";
import type { Occurrence, Presentation } from "../presentation";
import type { Skin } from "../../server/shared/manifest";
import type { BannerSettings } from "../../server/shared/banner";
import { GalleryOverlay } from "../playback";
import { layoutFor } from "../skins/layouts";
import { clockFor } from "./listings";
import { ChibaMandala } from "./SplashScreen";

interface Props {
  occurrence: Occurrence;
  presentation: Presentation;
  skin: Skin;
  settings: BannerSettings;
  ready: boolean;
  gallery: boolean;
}

// The player keys this by channel, not item. Opening the next spot on the
// same channel must neither re-arm the transition nor restart the tune timer.
export function TuneBanner({ occurrence, presentation, skin, settings, ready, gallery }: Props) {
  const [firstItem] = React.useState(occurrence.id);
  const [tuning, setTuning] = React.useState(true);
  const [started] = React.useState(() => performance.now());
  React.useLayoutEffect(() => {
    if (!tuning) return;
    // A page may already be usable while a subresource holds up iframe load.
    const minimum = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 420;
    const remaining = started + (ready ? minimum : 10_000) - performance.now();
    let frame: number;
    const timer = window.setTimeout(() => {
      // play() resolves at playing, not loadedmetadata. Allow the compositor a
      // paint after that signal (or image/iframe load) before revealing it.
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => setTuning(false)); });
    }, Math.max(0, remaining));
    return () => { window.clearTimeout(timer); cancelAnimationFrame(frame); };
  }, [tuning, started, ready]);

  const channel = presentation.channels.find(c => c.id === occurrence.channelId);
  const number = String(channel?.number ?? "").padStart(2, "0");
  const show = !tuning && ready && (settings.banner === "on-every-item" || (settings.banner === "on-tune" && occurrence.id === firstItem));
  const info = show && <TimedInfo key={occurrence.id} seconds={settings.bannerSeconds}>
    {gallery ? <b className="cable-gallery-channel">{number} {channel?.name}</b>
      : <InfoStrip occurrence={occurrence} presentation={presentation} skin={skin} />}
  </TimedInfo>;
  return <>
    {gallery ? <GalleryOverlay occurrence={occurrence}>{info}</GalleryOverlay> : info}
    {tuning && <div className="tune-transition" role="status">
      <div className="tune-ident">
        <ChibaMandala />
        <b>{number}</b>
        <span>{channel?.name}</span>
      </div>
    </div>}
  </>;
}

function TimedInfo({ seconds, children }: { seconds: number; children: React.ReactNode }) {
  const [visible, setVisible] = React.useState(true);
  React.useLayoutEffect(() => {
    const timer = window.setTimeout(() => setVisible(false), seconds * 1000);
    return () => window.clearTimeout(timer);
  }, [seconds]);
  return visible ? children : null;
}

function InfoStrip({ occurrence, presentation, skin }: Pick<Props, "occurrence" | "presentation" | "skin">) {
  const { Banner } = layoutFor(skin);
  if (Banner) return <Banner occurrence={occurrence} presentation={presentation} skin={skin} />;
  const channel = presentation.channels.find(c => c.id === occurrence.channelId);
  const { time } = clockFor(presentation.revision.timezone);
  const number = String(channel?.number ?? "").padStart(2, "0");
  const start = Date.parse(occurrence.startsAt), end = Date.parse(occurrence.endsAt);
  const progress = Math.max(0, Math.min(100, 100 * (Date.now() - start) / (end - start)));
  return <aside className="tune-banner" aria-live="polite">
    <b className="tune-channel">{number}</b>
    <div className="tune-details">
      <div className="tune-meta"><span>{channel?.name}</span><time>{time(Date.now())}</time></div>
      <h1>{occurrence.title}</h1>
      <div className="tune-progress"><div style={{ width: `${progress}%` }} /></div>
    </div>
  </aside>;
}
