import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

const start = Date.parse("2026-01-01T12:00:00Z");
const at = s => new Date(start + s * 1000).toISOString();
const digest = "a".repeat(64);
const channels = ["Film", "Weather", "Game"].map((name, index) => ({
  name, number: index + 1, id: name, callsign: name, enabled: true, accent: "#ffffff",
}));
const cut = (id, from, to, channelId = "Film", media = { kind: "video", mime: "video/mp4", mediaId: id }) => ({
  id, title: id, startsAt: at(from), endsAt: at(to), channelId, media, artifactRevision: digest,
  hasThumbnail: false, placard: "never", seekPolicy: "live", loop: true, muted: true,
});

// Generate decodable bytes in Chromium rather than relying on system codecs,
// external video downloads, or synthetic media events.
async function record(page) {
  return page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 32;
    const ctx = canvas.getContext("2d");
    const stream = canvas.captureStream(30);
    const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
    const { promise, resolve } = Promise.withResolvers();
    recorder.ondataavailable = async event => resolve(Array.from(new Uint8Array(await event.data.arrayBuffer())));
    recorder.start();
    for (let i = 0; i < 8; i++) {
      ctx.fillStyle = i % 2 ? "red" : "blue";
      ctx.fillRect(0, 0, 32, 32);
      const tick = Promise.withResolvers();
      requestAnimationFrame(tick.resolve);
      await tick.promise;
    }
    recorder.stop();
    return promise;
  });
}

test("native guide plays cached cuts across an outage, slates misses and rejoins live", async t => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const video = await record(page);
  const origin = server.resolvedUrls.local[0];
  const bed = { startsAt: at(0), level: 0.7, policy: "mix", tracks: [{ mediaId: "song", durationSeconds: 1200, artifactRevision: digest }] };
  const lineup = {
    assetRevision: "first", revision: { id: "a", digest: "a", generatedAt: at(0), timezone: "UTC", stale: false },
    bridge: { protocolVersion: "2", state: "online" }, theme: "nebula", channels, blocks: [],
    occurrences: [
      { ...cut("local", 0, 30), audioBed: bed }, { ...cut("next", 30, 60), kind: "bumper", audioBed: bed },
      cut("missing", 60, 90), cut("return", 120, 1200),
      cut("site", 0, 1200, "Weather", { kind: "web", mediaId: "weather", url: "https://forecast.test/" }),
      cut("game", 0, 1200, "Game", { kind: "web", mediaId: "game", url: `${origin}game/` }),
    ],
  };
  const nominations = [], network = [];
  let reachable = true;
  let probes = 0;
  await page.clock.install({ time: new Date(start - 1000) });
  await page.clock.pauseAt(new Date(start));
  await page.addInitScript(({ video, digest }) => {
    if (parent !== window) return;
    window.resolved = [];
    const listeners = new Set();
    window.failNavigation = origin => listeners.forEach(callback => callback(origin));
    window.cuelightAssets = {
      async resolveAsset(id, revision) {
        window.resolved.push([id, revision]);
        if (revision !== digest || !["local", "next", "return"].includes(id)) return null;
        const bytes = id === "return" ? [] : video;
        return URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "video/webm" }));
      },
      onFrameFailure(callback) { listeners.add(callback); return () => listeners.delete(callback); },
    };
  }, { video, digest });
  await page.route("**/api/**", route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/content")) {
      network.push(path);
      assert.equal(new URL(request.url()).searchParams.get("access_token"), "app-token");
      if (path.includes("/song/")) return route.fulfill({ status: 404 });
      return route.fulfill({ contentType: "video/webm", body: Buffer.from(video) });
    }
    if (!reachable) return route.abort();
    if (path.endsWith("/assets")) {
      assert.equal(request.headers().authorization, "Bearer app-token");
      nominations.push(request.postDataJSON());
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith("/presentation")) return route.fulfill({ json: lineup });
    if (path.endsWith("/signals:sequence")) return route.fulfill({ json: { seq: 10 } });
    if (path.endsWith("/signals:exchange")) return;
    if (path.endsWith("/events")) return;
    if (path.endsWith("/controls")) return route.fulfill({ status: 204 });
    return route.fulfill({ json: { items: [] } });
  });
  await page.route("https://forecast.test/", route => {
    if (route.request().method() === "HEAD") {
      probes++;
      if (!reachable) return route.abort();
    }
    return route.fulfill({ contentType: "text/html", body: "Forecast" });
  });
  await page.route(`${origin}game/`, route => route.fulfill({ contentType: "text/html", body: "Interactive" }));
  const player = page.locator('[data-runtime-state="player-ready"]');
  const slate = page.locator('[data-runtime-state="player-failure"] .cable-station-slate');
  await page.goto(`${origin}guide/?deployment=guide#cuelight-token=app-token&cuelight-api=https://control.test/api/v1`);
  await page.locator('[data-runtime-state="ready"]').waitFor();
  await page.keyboard.press("Enter");
  await player.locator('video[src^="blob:"]').waitFor();
  await page.waitForFunction(() => window.resolved.some(([id]) => id === "song"));
  assert.deepEqual(nominations, [{}, { channelId: "Film" }]);
  assert.ok(network.every(path => path.endsWith("/song/content")));
  reachable = false;
  await page.context().setOffline(true);
  await page.waitForFunction(() => !navigator.onLine && !document.querySelector("audio[src]"));
  await page.clock.fastForward(30_000);
  await page.waitForFunction(() => window.resolved.some(([id]) => id === "next"));
  await player.locator('video[src^="blob:"]').waitFor();
  assert.ok(await page.evaluate(revision => window.resolved.every(([, sha]) => sha === revision), digest));
  assert.equal(await page.locator("audio[src]").count(), 0);
  assert.ok(await page.locator("audio").evaluate(element => element.muted));
  await page.clock.fastForward(30_000);
  await slate.waitFor();
  assert.ok(!network.some(path => path.includes("/missing/")));
  await page.clock.fastForward(35_000);
  await slate.waitFor();
  assert.equal(await page.locator("video").count(), 0);
  await page.clock.fastForward(25_000);
  await page.waitForFunction(() => window.resolved.some(([id]) => id === "return"));
  await slate.waitFor();
  lineup.assetRevision = "edit";
  reachable = true;
  await page.context().setOffline(false);
  await player.locator('video[src*="/return/content"]').waitFor();
  assert.ok(network.some(path => path.endsWith("/return/content")));
  lineup.assetRevision = "new-edit";
  const edited = page.waitForResponse(r => r.url().endsWith("/assets"));
  await page.clock.fastForward(60_000);
  await edited;
  assert.deepEqual(nominations.at(-1), { channelId: "Film" });
  const previous = nominations.length;
  const periodic = page.waitForResponse(r => r.url().endsWith("/assets"));
  await page.clock.fastForward(299_000);
  assert.equal(nominations.length, previous);
  await page.clock.fastForward(1000);
  await periodic;
  assert.equal(nominations.length, previous + 1);
  await page.keyboard.press("PageUp");
  await player.locator("iframe").waitFor();
  assert.ok(probes > 0);
  assert.deepEqual(nominations.at(-1), { channelId: "Weather" });
  // An HTTP failure reported by the native child-frame observer overrides load.
  const reported = page.waitForRequest(request => {
    if (!request.url().endsWith("/signals:exchange")) return false;
    const { state } = request.postDataJSON();
    return state.state === "error" && state.channel?.name === "Weather";
  });
  await page.evaluate(() => window.failNavigation("https://forecast.test"));
  await Promise.all([slate.waitFor(), reported]);
  assert.equal(await page.locator("iframe").count(), 0);
  reachable = false;
  await page.clock.fastForward(15_000);
  await slate.waitFor();
  reachable = true;
  await page.clock.fastForward(15_000);
  await player.locator("iframe").waitFor();
  await page.keyboard.press("PageUp");
  await player.locator('iframe[src$="/game/"]').waitFor();
  const game = page.frames().find(frame => frame.url().endsWith("/game/"));
  assert.equal(await game.evaluate(() => window.origin), "null");
  await page.context().setOffline(true);
  await slate.waitFor();
  assert.equal(await page.locator("iframe").count(), 0);
  await page.context().setOffline(false);
  await player.locator('iframe[src$="/game/"]').waitFor();
  assert.deepEqual(errors, []);
});
