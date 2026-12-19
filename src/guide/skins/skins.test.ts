import { describe, expect, it } from "vitest";
import example from "../../../public/skins/desert-radio.json";
import digibox from "../../../public/skins/digibox.json?raw";
import { parsePackage } from "../../server/shared/manifest";
import { guideScale, initialScreen, videoProfile } from "./screen";

const viewport = { width: 1920, height: 1080, userAgent: "Chromium", dpr: 1 };

it("uses the physical display ceiling in either orientation, defaulting low", () => {
  const display = { deviceClass: "electron" as const, viewportWidth: 540, viewportHeight: 960, devicePixelRatio: 2 };
  expect(videoProfile(display)).toBe("1080p");
  expect(videoProfile({ ...display, outputWidth: 1280, outputHeight: 720 })).toBe("720p");
  expect(videoProfile(undefined)).toBe("720p");
});

describe("operator packages", () => {
  it("keeps assets local and rejects raw CSS, arbitrary paths and built-in replacement", () => {
    const logo = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    expect(parsePackage(JSON.stringify({ ...example, assets: { logo } }), example.id).assets?.logo).toBe(logo);
    for (const extra of [
      { assets: { logo: "https://example.org/pixel.png" } }, { assets: { font: "url(https://example.org)" } },
      { assets: { logo: "data:image/svg+xml;base64,PHN2Zz4=" } }, { css: "*{display:none}" },
      { tokens: { ...example.tokens, ink: "#eeeeee;display:none" } },
      { id: "../outside" }, { id: "classic" }, { version: 2 },
    ]) expect(() => parsePackage(JSON.stringify({ ...example, ...extra }))).toThrow();
    expect(() => parsePackage(JSON.stringify(example), "another-skin")).toThrow();
  });

  it("ships Digibox as a package the guide accepts, with its font and artwork", () => {
    const skin = parsePackage(digibox, "digibox");
    expect(skin.layout).toBe("digibox");
    expect(Object.keys(skin.assets ?? {}).sort()).toEqual(["art", "font", "logo"]);
  });

  it("rejects illegible focus text even when unselected text passes", () => {
    const tokens = { ...example.tokens, onFocus: "#ffffff" };
    expect(() => parsePackage(JSON.stringify({ ...example, tokens }))).toThrow(/4.5:1/);
  });
});

describe("display-aware guide", () => {
  it("keeps a 4K screen at DPR 2 proportional to a 4K CSS viewport without double scaling", () => {
    const highDpi = guideScale({ ...viewport, dpr: 2 }, undefined, "auto", 5, 2.5);
    const native = guideScale({ ...viewport, width: 3840, height: 2160 }, undefined, "auto", 5, 2.5);
    expect(highDpi.text * 2).toBeCloseTo(native.text);
    expect(native.text).toBeGreaterThanOrEqual(2160 * 0.025);
  });

  it("favors larger type on a TV, honors reported output and allows manual overrides", () => {
    const tv = guideScale({ ...viewport, userAgent: "Mozilla/5.0 (Linux; Android 9; AFTSSS)" }, undefined, "auto", 5, 2.5);
    const hd = { viewportWidth: 1920, viewportHeight: 1080, outputHeight: 720, deviceClass: "browser" as const, devicePixelRatio: 2 };
    const compact = guideScale(viewport, hd, "compact", 5, 2.5);
    const automatic = guideScale(viewport, hd, "auto", 5, 2.5);
    expect(automatic.text).toBe(tv.text);
    expect(automatic.text).toBeGreaterThan(compact.text);
    expect(automatic.rows).toBeLessThan(compact.rows);
  });

  it("yields the remote corner only to a valid player QR", () => {
    const remoteQr = { drawnByPlayer: true, corner: "bottom-right", sizePx: 151, marginPx: 24 };
    const screen = (qr: unknown) => initialScreen(new URLSearchParams({ cuelightScreenContext: JSON.stringify({ version: 1, uiScale: "compact", remoteQr: qr }) }));
    expect(screen(remoteQr).remoteQr).toEqual(remoteQr);
    const invalid = screen({ ...remoteQr, sizePx: -1 });
    expect(invalid.remoteQr).toBeUndefined();
    expect(invalid.uiScale).toBe("compact");
  });

  it("distinguishes gallery off from a missing preference and isolates bad metrics", () => {
    const query = new URLSearchParams({ cuelightScreenContext: JSON.stringify({ version: 1, galleryMode: false, uiScale: "large", display: { devicePixelRatio: -1 } }) });
    expect(initialScreen(query)).toEqual({ version: 1, galleryMode: false, uiScale: "large" });
    query.set("cuelightScreenContext", "{");
    expect(initialScreen(query).galleryMode).toBeUndefined();
  });
});
