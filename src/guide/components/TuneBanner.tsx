import * as React from "react";
import type { Occurrence, Presentation } from "../presentation";
import type { Skin } from "../../server/shared/manifest";
import type { BannerSettings } from "../../server/shared/banner";
import { GalleryOverlay, StationStill } from "../playback";
import type { MediaAccess } from "../cuelightApp";
import { layoutFor } from "../skins/layouts";
import { clockFor } from "./listings";

interface Props {
  app?: MediaAccess;
  occurrence: Occurrence;
  presentation: Presentation;
  skin: Skin;
  settings: BannerSettings;
  ready: boolean;
  gallery: boolean;
}

// The player keys this by channel, not item. Opening the next spot on the
// same channel must neither re-arm the transition nor restart the tune timer.
export function TuneBanner({ occurrence, presentation, skin, settings, ready, gallery, app }: Props) {
  const [firstItem] = React.useState(occurrence.id);
  const [tuning, setTuning] = React.useState(true);
  const web = occurrence.media.kind === "web";
  React.useLayoutEffect(() => {
    if (!tuning) return;
    if (ready) { setTuning(false); return; }
    // A web page can be usable while a subresource holds up iframe load.
    if (!web) return;
    const timer = window.setTimeout(() => setTuning(false), 10_000);
    return () => window.clearTimeout(timer);
  }, [tuning, web, ready]);

  const channel = presentation.channels.find(c => c.id === occurrence.channelId);
  const number = String(channel?.number ?? "").padStart(2, "0");
  const show = !tuning && ready && (settings.banner === "on-every-item" || (settings.banner === "on-tune" && occurrence.id === firstItem));
  const info = show && <TimedInfo key={occurrence.id} seconds={settings.bannerSeconds}>
    {gallery ? <b className="cable-gallery-channel">{number} {channel?.name}</b>
      : <InfoStrip occurrence={occurrence} presentation={presentation} skin={skin} />}
  </TimedInfo>;
  return <>
    {gallery ? <GalleryOverlay occurrence={occurrence}>{info}</GalleryOverlay> : info}
    {tuning && <StationStill app={app} occurrence={occurrence} presentation={presentation} tuning />}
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
