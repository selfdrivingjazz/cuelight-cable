import * as React from "react";
import type { Presentation } from "../presentation";
import { clockFor, indexListings, onAir } from "./listings";
import "./viewer.css";

export function PhoneGuide({ presentation, selected, tune }: {
  presentation: Presentation; selected: string | null; tune(id: string): void;
}) {
  const [now, setNow] = React.useState(Date.now);
  const rows = React.useMemo(() => indexListings(presentation), [presentation]);
  const clock = React.useMemo(() => clockFor(presentation.revision.timezone), [presentation.revision.timezone]);
  const active = React.useRef<HTMLButtonElement>(null);
  React.useLayoutEffect(() => active.current?.scrollIntoView({ block: "nearest" }), [selected]);
  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <main className="phone-guide">
    <header><strong>Mars Cable</strong><time>{clock.time(now)}</time></header>
    <section aria-label="On air">
      {rows.map(({ channel, shows }) => {
        const { current, progress } = onAir(shows, now);
        return <button key={channel.id} ref={selected === channel.id ? active : undefined} aria-current={selected === channel.id}
          disabled={!current} onClick={() => tune(channel.id)}>
          <b>{String(channel.number).padStart(2, "0")}</b>
          <span><strong>{channel.name}</strong><small>{current?.title ?? "Off air"}</small></span>
          <i style={{ width: `${progress}%` }} />
        </button>;
      })}
    </section>
  </main>;
}

export function ViewerControls({ back, change, toggle, silent }: {
  back(): void; change(direction: 1 | -1): void; toggle(): void; silent: boolean;
}) {
  return <nav aria-label="Playback" className="viewer-controls">
    <button onClick={back}>Guide</button>
    <button onClick={() => change(-1)} aria-label="Previous channel">CH −</button>
    <button onClick={() => change(1)} aria-label="Next channel">CH +</button>
    <button onClick={toggle}>{silent ? "Sound on" : "Mute"}</button>
  </nav>;
}
