import * as React from "react";
import { z } from "zod";
import type { components } from "../../cuelight-api.d.ts";

type ScreenPreferences = components["schemas"]["ScreenPreferences"];
export const scaleSchema = z.enum(["auto", "compact", "normal", "large", "extra-large"] satisfies ScreenPreferences["uiScale"][]);
export type Scale = z.infer<typeof scaleSchema>;
const pixels = z.number().positive().max(65536);
const remoteQr = z.object({
  drawnByPlayer: z.literal(true), corner: z.literal("bottom-right"),
  sizePx: pixels, marginPx: z.number().nonnegative().max(65536),
});
const screenSchema = z.object({
  version: z.literal(1),
  galleryMode: z.boolean().optional().catch(undefined),
  remoteQr: remoteQr.optional().catch(undefined),
  uiScale: scaleSchema.catch("auto"),
  display: z.object({
    viewportWidth: pixels, viewportHeight: pixels,
    devicePixelRatio: z.number().positive().max(16),
    outputWidth: pixels.optional(), outputHeight: pixels.optional(),
    deviceClass: z.enum(["browser", "electron", "android", "native"]),
  }).optional().catch(undefined),
}) satisfies z.ZodType<ScreenContext>;
export type ScreenContext = Omit<ScreenPreferences, "galleryMode"> & {
  version: 1;
  galleryMode?: ScreenPreferences["galleryMode"];
  remoteQr?: z.infer<typeof remoteQr>;
  display?: components["schemas"]["DisplayMetrics"];
};
const defaults: ScreenContext = { version: 1, uiScale: "auto" };
export const Screen = React.createContext(defaults);
export const useScreenContext = () => React.useContext(Screen);

export function initialScreen(query: URLSearchParams): ScreenContext {
  const raw = query.get("cuelightScreenContext");
  if (!raw) return defaults;
  try { return screenSchema.safeParse(JSON.parse(raw)).data ?? defaults; }
  catch { return defaults; }
}

export function videoProfile(display: ScreenContext["display"]): "720p" | "1080p" {
  if (!display) return "720p";
  const w = display.outputWidth ?? display.viewportWidth * display.devicePixelRatio;
  const h = display.outputHeight ?? display.viewportHeight * display.devicePixelRatio;
  return Math.max(w, h) >= 1920 && Math.min(w, h) >= 1080 ? "1080p" : "720p";
}

export function useScreenUpdates(query: URLSearchParams) {
  const [screen, setScreen] = React.useState(() => initialScreen(query));
  React.useEffect(() => {
    if (window.parent === window) return;
    const origin = location.ancestorOrigins?.[0] || (document.referrer && new URL(document.referrer).origin);
    function receive(event: MessageEvent) {
      if (event.source !== window.parent || (origin && origin !== event.origin) || event.data?.type !== "cuelight:screen-context") return;
      const result = screenSchema.safeParse(event.data.context);
      if (result.success) setScreen(result.data);
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, []);
  return screen;
}

export interface Viewport { width: number; height: number; dpr: number; userAgent: string }
function viewport(): Viewport {
  return { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio, userAgent: navigator.userAgent };
}
export function useViewport() {
  const [size, setSize] = React.useState(viewport);
  React.useEffect(() => {
    const resolution = matchMedia(`(resolution: ${size.dpr}dppx)`);
    const resize = () => setSize(viewport());
    window.addEventListener("resize", resize);
    resolution.addEventListener("change", resize);
    return () => {
      window.removeEventListener("resize", resize);
      resolution.removeEventListener("change", resize);
    };
  }, [size.dpr]);
  return size;
}

const factors = { compact: 0.9, normal: 1, large: 1.15, "extra-large": 1.3 };
export interface GuideScale {
  preset: keyof typeof factors;
  unit: number;
  text: number;
  rows: number;
  narrow: boolean;
}

/** Height sets nominal letter size. Physical output is a hint for density,
 * never the CSS canvas: a 1080p WebView on a 4K output must not be doubled. */
export function guideScale(view: Viewport, display: ScreenContext["display"], preference: Scale, rows: number, minTextVh: number): GuideScale {
  const height = Math.max(1, Math.min(view.height, view.width));
  const width = Math.max(1, view.width);
  const dpr = display?.devicePixelRatio ?? view.dpr;
  const output = display?.outputHeight ?? (display?.viewportHeight ?? height) * dpr;
  const tv = display?.deviceClass === "android" || display?.deviceClass === "native" || /\b(AFT\w*|Fire TV|Android TV|GoogleTV|SmartTV|HbbTV|Tizen|Web0S|TV)\b/i.test(view.userAgent);
  const auto = height < 600 || output < 640 ? "extra-large" : tv || output <= 720 ? "large" : "normal";
  const preset = preference === "auto" ? auto : preference;
  const factor = factors[preset];
  const unit = height / 720 * factor;
  const text = unit * minTextVh * 7.2;
  // Budget ~53% of the canvas for rows; leave room for two lines and the gutters.
  const rowHeight = Math.max(63, 3.75 * minTextVh * 7.2) * factor;
  const count = Math.max(3, Math.min(rows, Math.floor(380 / rowHeight)));
  return { unit, text, preset, rows: count, narrow: width / unit < 990 };
}
