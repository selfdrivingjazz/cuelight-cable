import * as React from "react";
import type { Occurrence, Presentation } from "../presentation";
import type { Skin } from "../../server/shared/manifest";
import { StationMark } from "./StationMark";
import { layoutFor } from "../skins/layouts";
import { clockFor, isProgram } from "./listings";

export function TuneBanner({ occurrence, presentation, skin }: { occurrence: Occurrence; presentation: Presentation; skin: Skin }) {
  const [visible, setVisible] = React.useState(true);
  React.useEffect(() => {
    const timer = window.setTimeout(() => setVisible(false), 6000);
    return () => window.clearTimeout(timer);
  }, []);
  if (!visible) return null;
  const Banner = layoutFor(skin)?.Banner;
  if (Banner) return <Banner occurrence={occurrence} presentation={presentation} skin={skin} />;
  const channel = presentation.channels.find((c) => c.id === occurrence.channelId);
  const next = presentation.occurrences.find((item) => item.channelId === occurrence.channelId && item.startsAt >= occurrence.endsAt && isProgram(item));
  const { time, date } = clockFor(presentation.revision.timezone);
  const number = String(channel?.number ?? "").padStart(2, "0");
  if (skin.layout === "digibox") {
    const now = Date.now();
    return <aside className="tune-banner digibox-banner" aria-live="polite">
      <div className="digibox-banner-strip"><b>{number} {channel?.name}</b><span>{time(now)} {date(now)}</span></div>
      <div className="digibox-banner-body">
        <div><b>Now</b><span>{occurrence.title}</span></div>
        {next && <div className="is-next"><b>{time(next.startsAt)}</b><span>{next.title}</span></div>}
      </div>
    </aside>;
  }
  const start = Date.parse(occurrence.startsAt), end = Date.parse(occurrence.endsAt);
  const progress = Math.max(0, Math.min(100, 100 * (Date.now() - start) / (end - start)));
  return <aside className="tune-banner" aria-live="polite">
    <div className="tune-channel"><b>{number}</b><span>{channel?.name}</span></div>
    <div className="tune-details">
      <div className="tune-meta"><span>Now&nbsp; · &nbsp;{time(start)} – {time(end)}</span><StationMark skin={skin} /></div>
      <h1>{occurrence.title}</h1>
      {next && <div className="tune-next"><b>Next&nbsp; {time(next.startsAt)}</b><span>{next.title}</span></div>}
      <div className="tune-progress"><div style={{ width: `${progress}%` }} /></div>
    </div>
  </aside>;
}
