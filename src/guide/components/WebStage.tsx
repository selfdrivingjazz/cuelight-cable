import * as React from "react";

// Only constrain sites with a known fixed stage. Responsive sites and games
// must still see the complete viewport, including after a gallery resize.
function stageAspect(url: string) {
  const { hostname, pathname, searchParams } = new URL(url);
  if (hostname === "weather.com" && /^\/retro\/?$/.test(pathname)) return 4 / 3;
  if (hostname === "weatherstar.netbymatt.com" && searchParams.get("kiosk") === "true") {
    switch (searchParams.get("viewMode")) {
      case "standard": return 4 / 3;
      case "wide-enhanced": return 16 / 9;
    }
  }
}

export function WebStage({ url, blur, children }: { url: string; blur: boolean; children: React.ReactNode }) {
  const aspect = React.useMemo(() => stageAspect(url), [url]);
  if (!aspect) return children;
  return <>
    <div className="web-stage" style={{ width: `min(100%, ${aspect * 100}cqh)`, aspectRatio: aspect }}>{children}</div>
    {blur && <WebEdges aspect={aspect} />}
  </>;
}

/** Chromium can composite a filtered strip from behind an overlay without
 * exposing iframe pixels to script. Mask it back to the empty margin. No
 * second page, audio, remote bridge, timer or thumbnail request. */
function WebEdges({ aspect }: { aspect: number }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [size, setSize] = React.useState({ width: 0, height: 0 });
  React.useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setSize(entry!.contentRect));
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  const { width, height } = size;
  const sides = width > height * aspect;
  const gap = (sides ? width - height * aspect : height - width / aspect) / 2;
  const radius = Math.min(width, height) * .035;
  // Sample far enough inside the picture to keep black out of the blur.
  const shift = gap + 2 * radius;
  const strip = shift * 2;
  // On portrait displays a bar can be wider than the entire source. Repeat
  // the available inner strip before blurring rather than sampling black.
  const span = (sides ? width : height) - 2 * shift;
  return <div ref={ref} className="web-edges" aria-hidden="true">
    {gap >= 1 && [-1, 1].map(sign => {
      const edge = sides ? sign < 0 ? "left" : "right" : sign < 0 ? "top" : "bottom";
      const id = `cable-edge-${edge}`;
      const offset = sign * shift;
      const start = sign < 0 ? 0 : strip - span;
      const region = span < gap + 2 * radius
        ? sides ? { x: start, width: span } : { y: start, height: span }
        : undefined;
      return <React.Fragment key={id}>
        <svg width="0" height="0"><filter id={id} x="0" y="0" width="100%" height="100%" colorInterpolationFilters="sRGB">
          <feOffset dx={sides ? offset : 0} dy={sides ? 0 : offset} {...region} />
          {region && <feTile />}
          <feGaussianBlur stdDeviation={radius} edgeMode="duplicate" />
        </filter></svg>
        <div style={{
          position: "absolute", [edge]: 0, ...(sides ? { top: 0, width: strip, height: "100%" } : { left: 0, height: strip, width: "100%" }),
          backdropFilter: `url(#${id}) brightness(.58)`,
          maskImage: `linear-gradient(to ${edge}, transparent calc(100% - ${gap}px), black 0)`,
        }} />
      </React.Fragment>;
    })}
  </div>;
}
