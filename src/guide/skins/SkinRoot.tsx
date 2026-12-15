import * as React from "react";
import type { RuntimeState } from "../state";
import { TuneBanner } from "../components/TuneBanner";
import { builtins, classic, packageLimit, parsePackage, type Skin } from "../../server/shared/manifest";
import { usePreferences, type GuidePreferences } from "./preferences";
import type { CuelightApp } from "../cuelightApp";
import { guideScale, scaleSchema, Screen, useScreenUpdates, useViewport, type GuideScale } from "./screen";

type View = "grid" | "now-next";
interface GuideStyle {
  preferences: GuidePreferences;
  skin: Skin;
  scale: GuideScale;
  view: View;
  setView: (view: View) => void;
}
export const GuideStyle = React.createContext<GuideStyle | null>(null);

async function loadPackage(id: string, signal: AbortSignal) {
  const response = await fetch(`/skins/${id}.json`, {
    mode: "same-origin", redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", signal,
  });
  if (!response.ok || !response.body) throw new Error(`Skin unavailable (${response.status})`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "", bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > packageLimit) {
      await reader.cancel();
      throw new Error("Skin exceeds 2 MiB.");
    }
    text += decoder.decode(value, { stream: true });
  }
  return parsePackage(text + decoder.decode(), id);
}

function useSkin(id: string) {
  const builtin = builtins.get(id);
  const [loaded, setLoaded] = React.useState<Skin>(builtin ?? classic);
  React.useEffect(() => {
    if (builtin) {
      setLoaded(builtin);
      return;
    }
    const controller = new AbortController();
    void loadPackage(id, controller.signal).then((skin) => {
      if (!controller.signal.aborted) setLoaded(skin);
    }, () => {
      if (controller.signal.aborted) return;
      setLoaded(classic);
      console.warn(`Cannot load Cable skin ${id}; using classic.`);
    });
    return () => controller.abort();
  }, [id, builtin]);
  // Keep the previous layout on screen until the new package is ready.
  const skin = builtin ?? loaded;
  React.useEffect(() => {
    if (!skin.assets?.font) return;
    // Jersey 15 draws ™ at cap height. Let the system font supply that glyph.
    const face = new FontFace("CablePackage", `url(${skin.assets.font}) format('woff2')`,
      skin.layout === "teleroll" ? { unicodeRange: "U+0-2121, U+2123-10FFFF" } : undefined);
    document.fonts.add(face);
    return () => { document.fonts.delete(face); };
  }, [skin]);
  return skin;
}

// Older presentations carry only theme. URL overrides belong to this particular
// assignment and survive the routine minute-by-minute schedule refresh.
export function SkinRoot({ state, app, children }: { state: RuntimeState; app?: CuelightApp; children: React.ReactNode }) {
  const [query] = React.useState(() => new URLSearchParams(location.search));
  const screen = useScreenUpdates(query);
  const viewport = useViewport();
  const settings = "presentation" in state ? state.presentation : undefined;
  const preferences = usePreferences(query, settings, app);
  const { id } = preferences;
  const skin = useSkin(id);
  const preference = scaleSchema.safeParse(query.get("uiScale")).data ?? (screen.uiScale === "auto" ? settings?.uiScale ?? "auto" : screen.uiScale);
  const scale = guideScale(viewport, screen.display, preference, skin.readability.rows, skin.readability.minTextVh);
  const [view, setView] = React.useState<View>("grid");
  const { tokens } = skin;
  const style = {
    "--skin-unit": `${scale.unit}px`, "--skin-text": `${scale.text}px`, "--skin-rows": scale.rows,
    "--skin-bg": tokens.bg, "--skin-panel": tokens.panel, "--skin-ink": tokens.ink,
    "--skin-muted": tokens.muted, "--skin-focus": tokens.focus, "--skin-on-focus": tokens.onFocus,
    "--skin-accent": tokens.accent,
    "--skin-font": `${skin.assets?.font ? "CablePackage, " : ""}${skin.layout === "classic" ? '"Alegreya Sans", "Avenir Next", "Segoe UI", sans-serif' : 'Arial, Helvetica, sans-serif'}`,
  } as React.CSSProperties;
  return <Screen.Provider value={screen}>
    <GuideStyle.Provider value={{ skin, scale, view, setView, preferences }}>
      <div className="skin-root" data-skin={skin.id} data-layout={skin.layout} data-scale={scale.preset} data-narrow={scale.narrow} data-startup={id === classic.id} style={style}>
        {children}
        {state.kind === "player-ready" && !(screen.galleryMode ?? settings?.gallery) &&
          <TuneBanner key={state.occurrence.channelId} occurrence={state.occurrence} presentation={state.presentation} skin={skin} />}
      </div>
    </GuideStyle.Provider>
  </Screen.Provider>;
}
