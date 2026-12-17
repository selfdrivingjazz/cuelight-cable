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
  let scheduleFailure;
  let probes = 0;
  await page.clock.install({ time: new Date(start - 1000) });
  await page.clock.pauseAt(new Date(start));
  await page.addInitScript(({ video, digest }) => {
    if (parent !== window) return;
    window.resolved = [];
    const listeners = new Set();
    window.failNavigation = failure => listeners.forEach(callback => callback(failure));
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
    if (path.endsWith("/presentation")) return route.fulfill(scheduleFailure ?? { json: lineup });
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
  const weather = player.locator("iframe");
  const frameName = await weather.getAttribute("name");
  assert.match(frameName, /^[0-9a-f]{32}$/);
  // A failing schedule is independent of an already healthy programme.
  for (const failure of [{ status: 500 }, { json: { invalid: true } }]) {
    scheduleFailure = failure;
    const refreshed = page.waitForResponse(r => r.url().endsWith("/presentation"));
    await page.clock.fastForward(60_000);
    assert.equal((await refreshed).status(), failure.status ?? 200);
    assert.equal(await weather.getAttribute("name"), frameName);
  }
  // A same-origin failure belonging to another frame cannot cancel this one.
  await page.evaluate(() => window.failNavigation({ origin: "https://forecast.test", frameName: "f".repeat(32) }));
  assert.equal(await weather.getAttribute("name"), frameName);
  // A failure after a redirect still belongs to this navigation.
  const reported = page.waitForRequest(request => {
    if (!request.url().endsWith("/signals:exchange")) return false;
    const { state } = request.postDataJSON();
    return state.state === "error" && state.channel?.name === "Weather";
  });
  await page.evaluate(frameName => window.failNavigation({ origin: "https://redirect.test", frameName }), frameName);
  await Promise.all([slate.waitFor(), reported]);
  assert.equal(await page.locator("iframe").count(), 0);
  reachable = false;
  await page.clock.fastForward(15_000);
  await slate.waitFor();
  reachable = true;
  await page.clock.fastForward(15_000);
  await weather.waitFor();
  const retried = await weather.getAttribute("name");
  assert.notEqual(retried, frameName);
  await page.evaluate(frameName => window.failNavigation({ origin: "https://forecast.test", frameName }), frameName);
  assert.equal(await weather.getAttribute("name"), retried);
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

for (const seekPolicy of ["restart", "live"]) test(`expired offline handles recover after an eight-second stall (${seekPolicy})`, async t => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  t.after(() => server.close());
  const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.clock.install({ time: new Date(start - 1000) });
  await page.clock.pauseAt(new Date(start));
  // A seekable ten-minute PCM track for both HTML media elements. Revoking
  // a handle forces a real failed byte request, not a synthetic error event.
  await page.addInitScript(() => {
    const size = 600 * 8000;
    const bytes = new Uint8Array(size + 44).fill(128);
    const view = new DataView(bytes.buffer);
    const tag = (offset, text) => bytes.set(new TextEncoder().encode(text), offset);
    tag(0, "RIFF");
    view.setUint32(4, size + 36, true);
    tag(8, "WAVEfmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 8000, true);
    view.setUint32(28, 8000, true);
    view.setUint16(32, 1, true);
    view.setUint16(34, 8, true);
    tag(36, "data");
    view.setUint32(40, size, true);
    const file = new Blob([bytes], { type: "audio/wav" });
    window.resolved = [];
    window.cuelightAssets = {
      async resolveAsset(id, revision) {
        const url = URL.createObjectURL(file);
        window.resolved.push({ id, revision, url });
        return url;
      },
    };
  });
  const song = "b".repeat(64);
  const lineup = {
    assetRevision: "first", revision: { id: "a", digest: "a", generatedAt: at(0), timezone: "UTC", stale: false },
    bridge: { protocolVersion: "2", state: "online" }, theme: "nebula", channels: channels.slice(0, 1), blocks: [],
    occurrences: [{ ...cut("film", 0, 600), seekPolicy,
      audioBed: { startsAt: at(0), level: 0.7, policy: "mix", tracks: [{ mediaId: "bed", durationSeconds: 600, artifactRevision: song }] } }],
  };
  const network = [];
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/content")) network.push(path);
    if (path.endsWith("/presentation")) return route.fulfill({ json: lineup });
    if (path.endsWith("/signals:exchange") || path.endsWith("/events")) return;
    return route.fulfill({ json: { seq: 1, items: [] } });
  });
  await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=guide#cuelight-token=app-token&cuelight-api=https://control.test/api/v1`);
  await page.locator('[data-runtime-state="ready"]').waitFor();
  await page.context().setOffline(true);
  await page.keyboard.press("Enter");
  await page.locator('[data-runtime-state="player-ready"]').waitFor();
  await page.waitForFunction(() => document.querySelector("audio")?.readyState >= 2);
  await page.clock.fastForward(301_000);
  await page.evaluate(async policy => {
    const elements = [document.querySelector("video"), document.querySelector("audio")];
    await Promise.all(elements.map((element, index) => {
      element.pause();
      const seek = Promise.withResolvers();
      element.addEventListener("seeked", seek.resolve, { once: true });
      element.currentTime = index === 0 && policy === "restart" ? 257 : 301;
      return seek.promise;
    }));
  }, seekPolicy);
  // The transports are stalled, but the station and independent bed clock advance.
  await page.clock.fastForward(8000);
  const expired = await page.evaluate(() => {
    const elements = [document.querySelector("video"), document.querySelector("audio")];
    const urls = elements.map(element => element.src);
    window.resolved.length = 0;
    for (const element of elements) {
      URL.revokeObjectURL(element.src);
      element.load();
    }
    return urls;
  });
  await page.waitForFunction(old => ["video", "audio"].every((tag, i) => {
    const item = document.querySelector(tag);
    return item && item.src !== old[i] && item.readyState >= 2 && !item.paused && !item.seeking;
  }), expired, { polling: 20 });
  const result = await page.evaluate(() => ({
    video: document.querySelector("video").currentTime, bed: document.querySelector("audio").currentTime,
    resolved: window.resolved.map(({ id, revision }) => [id, revision]).sort(),
  }));
  assert.deepEqual(result.resolved, [["bed", song], ["film", digest]]);
  const expected = seekPolicy === "restart" ? 257 : 309;
  assert.ok(result.video >= expected - 0.1 && result.video < expected + 4, JSON.stringify(result));
  assert.ok(result.bed >= 308.9 && result.bed < 313, JSON.stringify(result));
  if (seekPolicy === "live") assert.ok(Math.abs(result.video - result.bed) < 1, JSON.stringify(result));
  assert.deepEqual(network, []);
});
