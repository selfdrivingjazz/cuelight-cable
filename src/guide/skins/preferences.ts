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
  const latestSaved = React.useRef(overrides);
  const localRevision = React.useRef(0);
  const etag = React.useRef<string | null>(null);
  const [urlSettings] = React.useState(() => scrollQuery(query));
  const [urlBanner] = React.useState(() => bannerQuery(query));
  const [urlFit] = React.useState(() => fitSchema.safeParse(query.get("fit")).data);
  const path = `/api/deployments/${encodeURIComponent(query.get("deployment") ?? "")}/screen`;
  const writes = React.useRef(Promise.resolve());
  React.useEffect(() => {
    if (query.has("thumbnail") || !query.has("deployment")) return;
    const controller = new AbortController();
    const { signal } = controller;
    void fetch("/api/skins", { signal }).then(async response => {
      if (response.ok) setInstalled((await response.json()).items);
    }).catch(() => { if (!signal.aborted) console.warn("Cannot list Cable skins"); });
    if (app) {
      const load = async (revision: number) => {
        const response = await fetch(path, { signal, headers: app.headers(), credentials: "omit", redirect: "error" });
        if (!response.ok) throw new Error(`Screen settings returned HTTP ${response.status}`);
        const saved = overridesSchema.parse(await response.json());
        if (signal.aborted) return;
        etag.current = response.headers.get("ETag");
        latestSaved.current = saved;
        if (revision !== localRevision.current) return;
        latest.current = saved;
        setOverrides(saved);
      };
      const refresh = () => {
        const revision = localRevision.current;
        writes.current = writes.current.then(() => load(revision)).catch(() => {
          if (!signal.aborted) console.warn("Cannot load screen settings");
        });
      };
      refresh();
      const timer = setInterval(refresh, 60_000);
      return () => { clearInterval(timer); controller.abort(); };
    }
    return () => controller.abort();
  }, [app, path, query]);

  const update = React.useCallback((patch: ScreenOverrides | null) => {
    const revision = ++localRevision.current;
    const next = patch ? { ...latest.current, ...patch } : {};
    latest.current = next;
    setOverrides(next);
    if (!app) return;
    writes.current = writes.current.then(async () => {
      // Merge into saved choices if a keypress preceded the initial read,
      // or another editor changed the same screen while it was playing.
      if (!etag.current) {
        const response = await fetch(path, { headers: app.headers(), credentials: "omit", redirect: "error" });
        if (!response.ok) throw new Error(`Screen settings returned HTTP ${response.status}`);
        latestSaved.current = overridesSchema.parse(await response.json());
        etag.current = response.headers.get("ETag");
      }
      const settings = patch ? { ...latestSaved.current, ...patch } : {};
      const response = await fetch(path, {
        method: "PUT", headers: { ...app.headers(), "Content-Type": "application/json", ...(etag.current && { "If-Match": etag.current }) },
        credentials: "omit", redirect: "error", body: JSON.stringify(settings),
      });
      if (!response.ok) throw new Error(`Screen settings returned HTTP ${response.status}`);
      latestSaved.current = settings;
      etag.current = response.headers.get("ETag");
      if (localRevision.current === revision) {
        latest.current = settings;
        setOverrides(settings);
      }
    }).catch(() => { etag.current = null; console.warn("Cannot save screen settings"); });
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
