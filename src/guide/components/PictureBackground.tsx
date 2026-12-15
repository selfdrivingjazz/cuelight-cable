import * as React from "react";

/** Blur a tiny cover crop from the existing decoder. Never read pixels back or
 * run a blur pass on the upscaled 4K surface. Matching aspects need no work. */
export function PictureBackground({ source }: { source: React.RefObject<HTMLVideoElement | HTMLImageElement | null> }) {
  const canvas = React.useRef<HTMLCanvasElement>(null);
  React.useLayoutEffect(() => {
    const target = canvas.current!;
    const picture = source.current!;
    const video = picture instanceof HTMLVideoElement ? picture : undefined;
    let timer: number | undefined;
    function paint() {
      window.clearTimeout(timer);
      if (video && video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
      const w = picture instanceof HTMLVideoElement ? picture.videoWidth : picture.naturalWidth;
      const h = picture instanceof HTMLVideoElement ? picture.videoHeight : picture.naturalHeight;
      const width = picture.clientWidth, height = picture.clientHeight;
      if (!w || !h || !width || !height) return;
      const aspect = width / height;
      target.hidden = Math.abs(w * height - h * width) <= Math.max(w, h);
      if (target.hidden) return;
      const x = Math.round(Math.min(160, 160 * aspect)), y = Math.round(Math.min(160, 160 / aspect));
      if (target.width !== x || target.height !== y) {
        target.width = x;
        target.height = y;
      }
      const ctx = target.getContext("2d", { alpha: false })!;
      // Overscan by three blur radii so the corners don't fade to black.
      const blur = Math.min(x, y) * .045;
      const scale = Math.max((x + 6 * blur) / w, (y + 6 * blur) / h);
      ctx.filter = `blur(${blur}px) brightness(58%)`;
      ctx.drawImage(picture, (x - w * scale) / 2, (y - h * scale) / 2, w * scale, h * scale);
      if (video && !video.paused && !video.ended) timer = window.setTimeout(paint, 160);
    }
    const observer = new ResizeObserver(paint);
    observer.observe(picture);
    picture.addEventListener("load", paint);
    video?.addEventListener("playing", paint);
    video?.addEventListener("seeked", paint);
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
      picture.removeEventListener("load", paint);
      video?.removeEventListener("playing", paint);
      video?.removeEventListener("seeked", paint);
    };
  }, [source]);
  return <canvas ref={canvas} className="picture-background" aria-hidden="true" hidden />;
}
