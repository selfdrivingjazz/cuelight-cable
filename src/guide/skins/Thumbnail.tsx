import { useState } from "react";
import { LegacyGuide } from "../components/LegacyGuide";
import { presentationFixture, type Presentation } from "../presentation";
import { SkinRoot } from "./SkinRoot";

// Even an empty deployment needs listings to compare layouts. Use the real
// renderer and local clock, without starting a player or a remote session.
function sampleListings(): Presentation {
  const { revision, theme, bridge } = presentationFixture;
  const sample: Presentation = {
    revision: { ...revision, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    theme, bridge, channels: [], blocks: [], occurrences: [],
  };
  const hour = 3_600_000;
  const start = Math.floor(Date.now() / hour) * hour;
  const titles = ["Local Forecast", "Night Archive", "Sound & Vision", "Open Studio", "Signal / Sea", "Matinee"];
  ["Weather", "Cinema", "Music", "Public Access", "Gallery", "Classics"].forEach((name, index) => {
    const channelId = String(index + 1);
    sample.channels.push({ name, id: channelId, number: index + 1, callsign: name.slice(0, 4).toUpperCase(), accent: "#77e4cf", enabled: true });
    for (let n = 0; n < 4; n++) {
      const id = `${channelId}-${n}`;
      const block = { id, channelId, title: titles[(index + n) % titles.length]!, startsAt: new Date(start + n * hour).toISOString(), endsAt: new Date(start + (n + 1) * hour).toISOString() };
      sample.blocks.push({ ...block, source: "media" });
      sample.occurrences.push({ ...block, blockId: id, media: { kind: "slate" }, placard: "never" });
    }
  });
  return sample;
}

export function Thumbnail() {
  const [presentation] = useState(sampleListings);
  const [selectedId, select] = useState<string | null>(null);
  return <SkinRoot state={{ kind: "ready", mode: "guide", presentation, selectedId }}>
    <div className="legacy-root theme-nebula" data-runtime-state="ready">
      <LegacyGuide presentation={presentation} selectedChannelId={selectedId} offline={false} preview
        mediaSources={() => ({})} renderPreview={() => <div className="test-bars" />}
        onSelectChannel={channel => select(channel.id)} onTune={occurrence => select(occurrence.channelId)} />
    </div>
  </SkinRoot>;
}
