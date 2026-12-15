import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

const start = Date.parse("2026-01-01T12:00:00Z");
const at = seconds => new Date(start + seconds * 1000).toISOString();
const channels = ["Ad Break", "Forecast"].map((name, n) => ({
  name, number: n + 1, id: name, callsign: name, enabled: true, accent: "#ffffff",
}));
const lineup = {
  revision: { id: "a", digest: "a", generatedAt: at(0), timezone: "UTC", stale: false },
  bridge: { protocolVersion: "2", state: "online" }, theme: "nebula", channels, blocks: [],
  occurrences: [
    { channelId: "Ad Break", id: "a", title: "First", startsAt: at(0), endsAt: at(6) },
    { channelId: "Ad Break", id: "b", title: "Second", startsAt: at(6), endsAt: at(30), kind: "bumper" },
    { channelId: "Forecast", id: "site", title: "Local weather", startsAt: at(0), endsAt: at(30),
      media: { kind: "web", mediaId: "site", url: "https://forecast.test/" } },
  ].map(item => ({ placard: "never", media: { kind: "slate" }, artist: "Station", ...item })),
};

test("a channel flip, not a new media element, starts the tuning sequence", async t => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const open = async (options = "") => {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    page.setDefaultTimeout(3000);
    await page.clock.install({ time: new Date(start - 1000) });
    await page.clock.pauseAt(new Date(start));
    await page.route("**/presentation", route => route.fulfill({ json: lineup }));
    await page.route("**/api/skins", route => route.fulfill({ json: { items: [] } }));
    await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=preview&skin=mars-cable${options}`);
    await page.locator('[data-runtime-state="ready"]').waitFor();
    await page.keyboard.press("Enter");
    await page.locator('[data-runtime-state="player-ready"]').waitFor();
    return page;
  };

  await t.test("the default bar expires after four seconds and stays gone across the next ad", async () => {
    const page = await open();
    const transition = page.locator(".tune-transition"), bar = page.locator(".tune-banner");
    await page.clock.runFor(300);
    assert.equal(await transition.isVisible(), true);
    await page.clock.runFor(300);
    assert.match(await bar.innerText(), /First/);
    await page.clock.fastForward(4100);
    assert.equal(await bar.isVisible(), false);
    await page.clock.fastForward(1500);
    await page.locator(".cable-station-slate", { hasText: "Second" }).waitFor();
    await page.locator('[data-runtime-state="player-ready"]').waitFor();
    assert.equal(await transition.isVisible(), false);
    assert.equal(await bar.isVisible(), false);
    await page.close();
  });

  await t.test("waits past the minimum for iframe load; a second flip abandons the old timer", async () => {
    const page = await open("&banner=off");
    const load = Promise.withResolvers();
    await page.route("https://forecast.test/", async route => {
      await load.promise;
      await route.fulfill({ contentType: "text/html", body: "<h1>Weather</h1>" });
    });
    await page.keyboard.press("PageUp");
    await page.locator(".player-web").waitFor();
    await page.clock.fastForward(1800);
    const transition = page.locator(".tune-transition");
    assert.equal(await transition.isVisible(), true);
    assert.match(await transition.innerText(), /Forecast/i);
    load.resolve();
    await page.locator('[data-runtime-state="player-ready"]').waitFor();
    await page.clock.runFor(100);
    assert.equal(await page.locator(".tune-transition").isVisible(), false);
    assert.equal(await page.locator(".tune-banner").isVisible(), false);
    await page.close();
  });

  await t.test("a stalled site cannot trap the viewer behind the transition", async () => {
    const page = await open();
    const load = Promise.withResolvers();
    await page.route("https://forecast.test/", async route => { await load.promise; await route.abort(); });
    await page.keyboard.press("PageUp");
    await page.locator(".player-web").waitFor();
    await page.clock.fastForward(10100);
    await page.clock.runFor(100);
    await page.locator(".tune-transition").waitFor({ state: "detached" });
    load.resolve();
    await page.close();
  });

  for (const galleryMode of [false, true]) {
    await t.test(`every item reopens the bar for its configured dwell (gallery: ${galleryMode})`, async () => {
      const context = encodeURIComponent(JSON.stringify({ version: 1, galleryMode }));
      const page = await open(`&banner=on-every-item&bannerSeconds=1&cuelightScreenContext=${context}`);
      const bar = page.locator(galleryMode ? ".cable-gallery-channel" : ".tune-banner");
      await page.clock.runFor(600);
      await bar.waitFor();
      await page.clock.fastForward(1200);
      assert.equal(await bar.isVisible(), false);
      await page.clock.fastForward(4400);
      await bar.waitFor();
      assert.equal(await page.locator(".tune-transition").isVisible(), false);
      await page.clock.fastForward(1200);
      assert.equal(await bar.isVisible(), false);
      if (galleryMode) assert.match(await page.locator(".cable-gallery").innerText(), /Second\s+Station/);
      await page.close();
    });
  }
});
