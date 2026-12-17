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
  const open = async (options = "", schedule = lineup) => {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    page.setDefaultTimeout(3000);
    await page.clock.install({ time: new Date(start - 1000) });
    await page.clock.pauseAt(new Date(start));
    await page.route("**/presentation", route => route.fulfill({ json: schedule }));
    await page.route("**/api/skins", route => route.fulfill({ json: { items: [] } }));
    await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=preview&skin=mars-cable${options}`);
    await page.locator('[data-runtime-state="ready"]').waitFor();
    await page.keyboard.press("Enter");
    await page.locator('[data-runtime-state="player-ready"]').waitFor();
    return page;
  };

  await t.test("a cold guide receives one channel command, reports actual playback and returns to the grid", async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    await page.clock.setFixedTime(new Date(start));
    await page.route("**/presentation", route => route.fulfill({ json: lineup }));
    await page.route("**/api/skins", route => route.fulfill({ json: { items: [] } }));
    await page.route("**/deployments/screen/screen", route => route.fulfill({ json: {} }));
    await page.route("**/media/site/thumbnail?*", route => route.fulfill({ status: 404 }));
    await page.route("**/remote/events?*", route => route.request().url().includes("waitSeconds=0")
      ? route.fulfill({ json: { events: [], nextSequence: 0 } }) : undefined);
    await page.route("**/remote/controls", route => route.fulfill({ status: 204 }));
    await page.route("https://forecast.test/", route => route.fulfill({ contentType: "text/html", body: "Forecast" }));
    const reports = [];
    const returned = page.waitForRequest(r => r.url().endsWith("/remote/tuning") && r.postDataJSON().ack === "2");
    await page.route("**/remote/tuning", async route => {
      const report = route.request().postDataJSON();
      reports.push(report);
      if (!report.ack) return route.fulfill({ json: { command: { id: "1", expiresAt: at(45), key: "ChannelNumber:2", channelId: "Forecast" } } });
      if (report.ack === "1" && report.state === "playing") return route.fulfill({ json: { command: { id: "2", expiresAt: at(45), key: "Guide" } } });
    });
    await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=screen#cuelight-token=test&cuelight-api=https://cue.test`);
    const guide = (await returned).postDataJSON();
    assert.equal(reports[0].state, "guide");
    const playing = reports.find(r => r.state === "playing");
    assert.equal(playing.ack, "1");
    assert.equal(playing.channel.number, 2);
    assert.equal(playing.program, "Local weather");
    assert.equal(guide.state, "guide");
    await page.close();
  });

  await t.test("an expired command and a phone change during ChannelUp cannot claim playback", async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    await page.clock.setFixedTime(new Date(start));
    const schedule = structuredClone(lineup);
    schedule.occurrences[0].title = "界".repeat(1000);
    await page.route("**/presentation", route => route.fulfill({ json: schedule }));
    await page.route("**/api/skins", route => route.fulfill({ json: { items: [] } }));
    await page.route("**/deployments/screen/screen", route => route.fulfill({ json: {} }));
    await page.route("**/media/site/thumbnail?*", route => route.fulfill({ status: 404 }));
    await page.route("**/remote/controls", route => route.fulfill({ status: 204 }));
    await page.route("https://forecast.test/", () => {}); // Keep the first target opening.
    const phone = Promise.withResolvers();
    await page.route("**/remote/events?*", async route => {
      if (route.request().url().includes("waitSeconds=0")) return route.fulfill({ json: { events: [], nextSequence: 0 } });
      if (route.request().url().includes("after=0")) {
        await phone.promise;
        await route.fulfill({ json: { events: [{ type: "key", key: "ChannelNumber:1", sequence: 1 }], nextSequence: 1 } });
      }
    });
    const reports = [];
    await page.route("**/remote/tuning", route => {
      const report = route.request().postDataJSON();
      reports.push(report);
      if (!report.ack) return route.fulfill({ json: { command: { id: "late", expiresAt: at(-1), key: "ChannelUp" } } });
      if (report.ack === "late") return route.fulfill({ json: { command: { id: "step", expiresAt: at(45), key: "ChannelUp" } } });
      if (report.ack === "step" && report.state === "opening") phone.resolve();
    });
    const played = page.waitForRequest(r => r.url().endsWith("/remote/tuning") && r.postDataJSON().state === "playing");
    await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=screen#cuelight-token=test&cuelight-api=https://cue.test`);
    const actual = (await played).postDataJSON();
    assert.equal(reports[1].state, "guide");
    assert.equal(reports[1].rejected, true);
    assert.equal(reports[2].ackChannelId, "Forecast");
    assert.equal(actual.channel.id, "Ad Break");
    assert.equal(actual.rejected, true);
    assert.equal(actual.program, "界".repeat(682));
    await page.close();
  });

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

  // Sample the composed picture, not just the overlay's styles. A browser can
  // accept a blur rule but still render a black strip over a cross-origin page.
  const pixels = async (page, ...points) => {
    const png = await page.screenshot();
    return page.evaluate(async ({ data, points }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const context = document.createElement("canvas").getContext("2d");
      return points.map(([x, y]) => {
        context.drawImage(image, -x, -y);
        return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
      });
    }, { data: png.toString("base64"), points });
  };

  for (const black of [false, true]) {
    await t.test(`contains a single 4:3 web stage with ${black ? "screen-selected black" : "channel-selected live"} bars`, async () => {
      const schedule = structuredClone(lineup);
      schedule.fit = "black";
      schedule.channels[1].fit = "blur-fill";
      const site = schedule.occurrences.at(-1).media;
      site.url = "https://weather.com/retro/";
      const page = await open(black ? "&fit=black" : "", schedule);
      await page.route(site.url, route => route.fulfill({ contentType: "text/html", body: '<body style="background:#00c0ff"></body>' }));
      await page.keyboard.press("PageUp");
      await page.locator('[data-runtime-state="player-ready"] .player-web').waitFor();
      await page.clock.runFor(600);
      assert.equal(await page.locator(".player-viewport iframe").count(), 1);
      assert.deepEqual(await page.locator(".player-web").boundingBox(), { x: 240, y: 0, width: 1440, height: 1080 });
      const [center, ...sides] = await pixels(page, [960, 540], [100, 540], [1820, 540]);
      assert.deepEqual(center, [0, 192, 255]);
      for (const color of sides) {
        if (black) assert.deepEqual(color, [0, 0, 0]);
        else assert.ok(color[2] > 80 && color[2] < 200 && color[0] < 5, `Expected dimmed blue, got ${color}`);
      }
      await page.close();
    });
  }

  await t.test("keeps wide forecasts full screen and fills portrait margins taller than the source", async () => {
    const schedule = structuredClone(lineup);
    const site = schedule.occurrences.at(-1).media;
    site.url = "https://weatherstar.netbymatt.com/?kiosk=true&viewMode=wide-enhanced";
    const page = await open("", schedule);
    await page.route(site.url, route => route.fulfill({ contentType: "text/html", body: '<body style="background:blue"></body>' }));
    await page.keyboard.press("PageUp");
    await page.locator('[data-runtime-state="player-ready"] .player-web').waitFor();
    await page.clock.runFor(600);
    assert.deepEqual(await page.locator(".player-web").boundingBox(), { x: 0, y: 0, width: 1920, height: 1080 });
    await page.setViewportSize({ width: 540, height: 960 });
    await page.clock.runFor(50);
    const [above, center, below] = await pixels(page, [270, 295], [270, 480], [270, 665]);
    assert.deepEqual(center, [0, 0, 255]);
    for (const color of [above, below]) assert.ok(color[2] > 80 && color[2] < 200);
    await page.close();
  });

  await t.test("shows the entire image over dim bars, even when the media catalog requests cropping", async () => {
    const schedule = structuredClone(lineup);
    Object.assign(schedule.occurrences.at(-1), { fit: "fill", media: { kind: "image", mediaId: "still", mime: "image/png" } });
    const page = await open("", schedule);
    const png = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 400;
      canvas.height = 300;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "blue";
      ctx.fillRect(0, 0, 400, 300);
      ctx.fillStyle = "red";
      ctx.fillRect(0, 0, 400, 25);
      return canvas.toDataURL().split(",")[1];
    });
    await page.route("**/still/thumbnail", route => route.fulfill({ contentType: "image/png", body: Buffer.from(png, "base64") }));
    await page.keyboard.press("PageUp");
    await page.locator('[data-runtime-state="player-ready"] .player-viewport img').waitFor();
    await page.clock.runFor(600);
    const [top, [, , blue]] = await pixels(page, [960, 18], [100, 540]);
    assert.deepEqual(top, [255, 0, 0]);
    assert.ok(blue > 80 && blue < 200);
    await page.setViewportSize({ width: 1440, height: 1080 });
    assert.deepEqual(await pixels(page, [20, 540]), [[0, 0, 255]]);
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
