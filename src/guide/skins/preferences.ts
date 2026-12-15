import * as React from "react";
import { defaultScroll, scrollQuery, type ScrollSettings } from "../../server/shared/scroll";
import { bannerQuery, defaultBanner, type BannerSettings } from "../../server/shared/banner";
import { fitSchema, type Fit } from "../../server/shared/fit";
import type { CuelightApp } from "../cuelightApp";
import type { Presentation } from "../presentation";
import { builtins, classic, overridesSchema, skinId, type ScreenOverrides, type SkinOption } from "../../server/shared/manifest";

export interface GuidePreferences extends BannerSettings {
  fit?: Fit;
  installed: SkinOption[];
  scroll: ScrollSettings;
  overridden: boolean;
  update: (patch: ScreenOverrides | null) => void;
}

export function usePreferences(query: URLSearchParams, settings?: Presentation, app?: CuelightApp) {
  const [installed, setInstalled] = React.useState<SkinOption[]>(() => Array.from(builtins.values()));
  const [overrides, setOverrides] = React.useState<ScreenOverrides>({});
  // An Info press can beat the initial GET. Keep the newest local choices
  // while filling in unrelated saved fields, and never resurrect a reset.
  const latest = React.useRef(overrides);
  const reset = React.useRef(false);
  const [urlSettings] = React.useState(() => scrollQuery(query));
  const [urlBanner] = React.useState(() => bannerQuery(query));
  const [urlFit] = React.useState(() => fitSchema.safeParse(query.get("fit")).data);
  const path = `/api/deployments/${encodeURIComponent(query.get("deployment") ?? "")}/screen`;
  const writes = React.useRef(Promise.resolve());
  React.useEffect(() => {
    if (query.has("thumbnail")) return;
    const controller = new AbortController();
    const { signal } = controller;
    void fetch("/api/skins", { signal }).then(async response => {
      if (response.ok) setInstalled((await response.json()).items);
    }).catch(() => { if (!signal.aborted) console.warn("Cannot list Cable skins"); });
    if (app) {
      const load = async () => {
        const response = await fetch(path, { signal, headers: app.headers(), credentials: "omit", redirect: "error" });
        if (!response.ok) throw new Error(`Screen settings returned HTTP ${response.status}`);
        const saved = overridesSchema.parse(await response.json());
        if (!signal.aborted && !reset.current) {
          latest.current = { ...saved, ...latest.current };
          setOverrides(latest.current);
        }
      };
      writes.current = load().catch(() => { if (!signal.aborted) console.warn("Cannot load screen settings"); });
    }
    return () => controller.abort();
  }, [app, path, query]);

  const update = React.useCallback((patch: ScreenOverrides | null) => {
    if (!patch) reset.current = true;
    latest.current = patch ? { ...latest.current, ...patch } : {};
    setOverrides(latest.current);
    if (!app) return;
    writes.current = writes.current.then(async () => {
      const response = await fetch(path, {
        method: "PUT", headers: { ...app.headers(), "Content-Type": "application/json" },
        credentials: "omit", redirect: "error", body: JSON.stringify(latest.current),
      });
      if (!response.ok) throw new Error(`Screen settings returned HTTP ${response.status}`);
    }).catch(() => console.warn("Cannot save screen settings"));
  }, [app, path]);

  const id = overrides.skin ?? skinId.safeParse(query.get("skin") ?? settings?.skin).data ?? classic.id;
  const scroll = {
    autoScroll: settings?.autoScroll ?? defaultScroll.autoScroll,
    rowsPerMinute: settings?.rowsPerMinute ?? defaultScroll.rowsPerMinute,
    topHoldSeconds: settings?.topHoldSeconds ?? defaultScroll.topHoldSeconds,
    bottomHoldSeconds: settings?.bottomHoldSeconds ?? defaultScroll.bottomHoldSeconds,
    ...urlSettings, ...overrides,
  };
  const banner = overrides.banner ?? urlBanner.banner ?? settings?.banner ?? defaultBanner.banner;
  const bannerSeconds = overrides.bannerSeconds ?? urlBanner.bannerSeconds ?? settings?.bannerSeconds ?? defaultBanner.bannerSeconds;
  const fit = overrides.fit ?? urlFit;
  return { id, installed, scroll, banner, bannerSeconds, fit, overridden: Object.values(overrides).some(value => value !== undefined), update };
}
