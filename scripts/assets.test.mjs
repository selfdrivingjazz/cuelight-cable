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
async function record(page, frames = 8) {
  return page.evaluate(async frames => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 32;
    const ctx = canvas.getContext("2d");
    const stream = canvas.captureStream(30);
    const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
    const { promise, resolve } = Promise.withResolvers();
    recorder.ondataavailable = async event => resolve(Array.from(new Uint8Array(await event.data.arrayBuffer())));
    recorder.start();
    for (let i = 0; i < frames; i++) {
      ctx.fillStyle = i % 2 ? "red" : "blue";
      ctx.fillRect(0, 0, 32, 32);
      const tick = Promise.withResolvers();
      requestAnimationFrame(tick.resolve);
      await tick.promise;
    }
    recorder.stop();
    return promise;
  }, frames);
}

test("a reboot rejoins the live video at its scheduled position from a warm cache", async t => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const bytes = await record(page, 100);
  const listing = {
    assetRevision: "first", revision: { id: "a", digest: "a", generatedAt: at(0), timezone: "UTC", stale: false },
    bridge: { protocolVersion: "2", state: "online" }, theme: "nebula", channels, blocks: [],
    occurrences: [cut("film", 0, 30)],
  };
  await page.addInitScript(({ bytes, digest }) => {
    document.addEventListener("seeking", event => {
      if (event.target instanceof HTMLVideoElement) window.firstSeek ??= event.target.currentTime;
    }, true);
    window.cuelightAssets = {
      async resolveAsset(id, revision) {
        if (id !== "film" || revision !== digest) return null;
        return URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "video/webm" }));
      },
    };
  }, { bytes, digest });
  const nominations = [], downloads = [];
  let seq = 0;
  let choice = { channelId: null, ledger: [] };
  await page.route("**/api/**", route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/presentation")) return route.fulfill({ json: listing });
    if (path.endsWith("/signals:sequence")) return route.fulfill({ json: { seq: ++seq } });
    if (path.endsWith("/resume")) {
      if (request.method() === "POST") return route.fulfill({ json: choice });
      choice = request.postDataJSON();
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith("/assets")) {
      nominations.push(request.postDataJSON());
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith("/content")) { downloads.push(path); return route.abort(); }
    if (path.endsWith("/events") || path.endsWith("/signals:exchange")) return;
    return route.fulfill({ json: { items: [] } });
  });
  const url = `${server.resolvedUrls.local[0]}guide/?deployment=guide#cuelight-token=app-token&cuelight-api=https://control.test/api/v1`;
  await page.clock.setFixedTime(new Date(start));
  await page.goto(url);
  await page.locator('[data-runtime-state="ready"]').waitFor();
  const saved = page.waitForResponse(r => r.url().endsWith("/resume") && r.request().method() === "PUT");
  await page.keyboard.press("Enter");
  await saved;
  assert.equal(choice.channelId, "Film");
  await page.goto("about:blank");
  nominations.length = 0;
  await page.clock.setFixedTime(new Date(start + 750));
  await page.goto(url);
  const video = page.locator('[data-runtime-state="player-ready"] video[src^="blob:"]');
  await video.waitFor();
  const position = await page.evaluate(() => window.firstSeek);
  assert.ok(Math.abs(position - 0.75) < 0.05, `joined at ${position}s instead of 0.75s`);
  t.diagnostic(`First cached video seek after restart: ${position}s (scheduled 0.75s)`);
  assert.ok(nominations.some(n => n.channelId === "Film" && n.revision === "first"));
  assert.deepEqual(downloads, []);
});

test("posters hold through a cold join, rapid flips skip sites and a repeat keeps its decoder", async t => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const video = await record(page);
  const poster = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 32;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "gold";
    ctx.fillRect(0, 0, 32, 32);
    return canvas.toDataURL().split(",")[1];
  });
  const film = { ...cut("film", 0, 225), hasThumbnail: true, posterRevision: "b".repeat(64), seekPolicy: "restart" };
  const lineup = {
    assetRevision: "first", revision: { id: "a", digest: "a", generatedAt: at(0), timezone: "UTC", stale: false },
    bridge: { protocolVersion: "2", state: "online" }, theme: "nebula", channels, blocks: [],
    occurrences: [
      film, { ...film, id: "repeat", title: "Second pass", startsAt: at(225), endsAt: at(450) },
      cut("site", 0, 450, "Weather", { kind: "web", mediaId: "site", url: "https://forecast.test/" }),
      { ...cut("warm", 0, 450, "Game"), seekPolicy: "restart" },
    ],
  };
  const nominated = [], downloads = [], requested = [];
  const grant = Promise.withResolvers();
  await page.clock.install({ time: new Date(start - 1000) });
  await page.clock.pauseAt(new Date(start));
  await page.addInitScript(bytes => {
    const clip = new Blob([new Uint8Array(bytes)], { type: "video/webm" });
    window.joins = [];
    window.cuelightAssets = {
      async resolveAsset(id) {
        return id === "warm" ? URL.createObjectURL(clip) : null;
      },
      async joinAsset(id, sha) {
        window.joins.push([id, sha]);
        return URL.createObjectURL(clip);
      },
    };
  }, video);
  await page.route("https://forecast.test/", route => { downloads.push("site"); return route.abort(); });
  await page.route("**/api/**", async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    if (path.endsWith("/presentation")) return route.fulfill({ json: lineup });
    if (path.endsWith("/resume")) return route.fulfill({ json: { channelId: null, ledger: [] } });
    if (path.endsWith("/thumbnail")) {
      requested.push([path, url.searchParams.get("v")]);
      return route.fulfill({ contentType: "image/png", body: Buffer.from(poster, "base64") });
    }
    if (path.endsWith("/assets")) {
      const { channelId } = req.postDataJSON();
      if (channelId) nominated.push(channelId);
      if (channelId === "Film") await grant.promise;
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith("/content")) { downloads.push(path); return route.abort(); }
    if (path.endsWith("/events") || path.endsWith("/signals:exchange")) return;
    return route.fulfill({ json: { seq: 1, items: [] } });
  });
  await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=guide&gallery=1#cuelight-token=app-token&cuelight-api=https://control.test/api/v1`);
  await page.locator(".station-preview .station-poster").waitFor();
  assert.equal(await page.locator("video,iframe").count(), 0);
  assert.deepEqual(requested[0], ["/api/v1/app/media/film/thumbnail", film.posterRevision]);
  await page.keyboard.press("Enter");
  await page.locator(".player-surface .station-poster").waitFor();
  assert.deepEqual(await page.evaluate(() => window.joins), []);
  grant.resolve();
  const player = page.locator('[data-runtime-state="player-ready"]');
  await player.locator("video").waitFor();
  assert.deepEqual(await page.evaluate(() => window.joins), [["film", digest]]);
  assert.equal(await page.locator(".tune-transition").count(), 0);
  await page.evaluate(() => {
    window.first = document.querySelector("video");
    window.openings = [];
    const root = document.querySelector("[data-runtime-state]");
    new MutationObserver(events => window.openings.push(...events.map(e => e.oldValue)))
      .observe(root, { attributes: true, attributeOldValue: true, attributeFilter: ["data-runtime-state"] });
  });
  const repeat = page.waitForRequest(req => req.url().endsWith("/signals:exchange") && req.postDataJSON().state.program === "Second pass");
  await page.clock.fastForward(225_000);
  await repeat;
  assert.ok(await player.locator("video").evaluate(video => video === window.first && video.isConnected && !video.paused));
  assert.deepEqual(await page.evaluate(() => window.openings), []);
  assert.deepEqual(await page.evaluate(() => window.joins), [["film", digest]]);
  await page.keyboard.press("PageUp");
  await page.locator(".tune-ident", { hasText: "Weather" }).waitFor();
  await page.keyboard.press("PageUp");
  await page.clock.runFor(100);
  await player.locator("video").waitFor();
  assert.deepEqual(nominated, ["Film", "Game"]);
  assert.deepEqual(downloads, []);
  assert.deepEqual(await page.evaluate(() => window.joins), [["film", digest]]);
});

test("a stalled native join withdraws its digest and plays the stream on older WebViews", async t => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  t.after(() => server.close());
  const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const video = Buffer.from(await record(page));
  const errors = [], nominations = [], streams = [];
  page.on("pageerror", error => errors.push(error.message));
  const lineup = {
    assetRevision: "first", revision: { id: "a", digest: "a", generatedAt: at(0), timezone: "UTC", stale: false },
    bridge: { protocolVersion: "2", state: "online" }, theme: "nebula", channels: channels.slice(0, 1), blocks: [],
    occurrences: [{ ...cut("film", 0, 310), seekPolicy: "restart" },
      { ...cut("next", 310, 600), artifactRevision: "b".repeat(64), seekPolicy: "restart" }],
  };
  await page.clock.install({ time: new Date(start - 1000) });
  await page.clock.pauseAt(new Date(start));
  await page.addInitScript(bytes => {
    delete Promise.withResolvers;
    window.joins = [];
    window.cuelightAssets = {
      async resolveAsset() { return null; },
      async joinAsset(id) {
        window.joins.push(id);
        // An open media pipe with no bytes triggers the real startup watchdog.
        if (id === "film") return URL.createObjectURL(new MediaSource());
        return URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "video/webm" }));
      },
    };
  }, Array.from(video));
  await page.route("**/api/**", route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/presentation")) return route.fulfill({ json: lineup });
    if (path.endsWith("/resume")) return route.fulfill({ json: { channelId: null, ledger: [] } });
    if (path.endsWith("/assets")) {
      const body = request.postDataJSON();
      if (body.channelId) nominations.push(body);
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith("/content")) {
      streams.push(path);
      return route.fulfill({ contentType: "video/webm", body: video });
    }
    if (path.endsWith("/signals:exchange") || path.endsWith("/events")) return;
    return route.fulfill({ json: { seq: 1, items: [] } });
  });
  await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=guide#cuelight-token=app-token&cuelight-api=https://control.test/api/v1`);
  await page.locator('[data-runtime-state="ready"]').waitFor();
  assert.ok(await page.evaluate(() => !Promise.withResolvers && !!HTMLVideoElement.prototype.requestVideoFrameCallback));
  await page.keyboard.press("Enter");
  await page.locator('video[src^="blob:"]').waitFor();
  await page.clock.runFor(7999);
  assert.deepEqual(streams, []);
  assert.equal(nominations.length, 1);
  await page.clock.runFor(1);
  const player = page.locator('[data-runtime-state="player-ready"]');
  await player.locator('video[src*="/film/content"]').waitFor();
  assert.equal(await page.locator(".tune-transition").count(), 0);
  assert.deepEqual(nominations.at(-1).streaming, [digest]);
  const periodic = page.waitForResponse(r => r.url().endsWith("/assets"));
  await page.clock.fastForward(292_000);
  await periodic;
  assert.deepEqual(nominations.at(-1).streaming, [digest]);
  await page.clock.fastForward(10_000);
  await player.locator('video[src^="blob:"]').waitFor();
  assert.equal(nominations.at(-1).streaming, undefined);
  assert.deepEqual(await page.evaluate(() => window.joins), ["film", "next"]);
  assert.deepEqual(streams, ["/api/v1/app/media/film/content"]);
  assert.deepEqual(errors, []);
});

test("picture and bed fallback serialize grants and release their exclusions independently", async t => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  t.after(() => server.close());
  const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const video = Buffer.from(await record(page));
  const song = "b".repeat(64);
  const bed = { startsAt: at(0), level: 0.7, policy: "mix", tracks: [{ mediaId: "song", durationSeconds: 900, artifactRevision: song }] };
  const site = { kind: "web", mediaId: "site", url: "https://forecast.test/" };
  const lineup = {
    assetRevision: "first", revision: { id: "a", digest: "a", generatedAt: at(0), timezone: "UTC", stale: false },
    bridge: { protocolVersion: "2", state: "online" }, theme: "nebula", channels: channels.slice(0, 1), blocks: [],
    occurrences: [
      { ...cut("film", 0, 310), seekPolicy: "restart", audioBed: bed },
      { ...cut("weather", 310, 320, "Film", site), audioBed: bed },
      cut("forecast", 320, 330, "Film", site),
    ],
  };
  const release = Promise.withResolvers();
  const started = [], applied = [];
  await page.clock.install({ time: new Date(start - 1000) });
  await page.clock.pauseAt(new Date(start));
  await page.addInitScript(() => {
    const picture = Promise.withResolvers(), bed = Promise.withResolvers();
    window.denyPicture = () => picture.resolve(null);
    window.denyBed = () => bed.resolve(null);
    window.joining = [];
    window.cuelightAssets = {
      async resolveAsset() { return null; },
      async joinAsset(id) {
        window.joining.push(id);
        return id === "song" ? bed.promise : picture.promise;
      },
      onFrameFailure() { return () => {}; },
    };
  });
  await page.route("https://forecast.test/", route => route.fulfill({ contentType: "text/html", body: "Forecast" }));
  await page.route("**/api/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/presentation")) return route.fulfill({ json: lineup });
    if (path.endsWith("/resume")) return route.fulfill({ json: { channelId: null, ledger: [] } });
    if (path.endsWith("/assets")) {
      const { channelId, streaming = [] } = request.postDataJSON();
      if (channelId) {
        started.push(streaming);
        // A concurrent writer could finish the combined withdrawal before
        // this slow one, putting the song back in the signed manifest.
        if (streaming.length === 1 && streaming[0] === digest) await release.promise;
        applied.push(streaming);
      }
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith("/content")) return route.fulfill({ contentType: "video/webm", body: video });
    if (path.endsWith("/signals:exchange") || path.endsWith("/events")) return;
    return route.fulfill({ json: { seq: 1, items: [] } });
  });
  await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=guide#cuelight-token=app-token&cuelight-api=https://control.test/api/v1`);
  await page.locator('[data-runtime-state="ready"]').waitFor();
  await page.keyboard.press("Enter");
  // Fail just before the timer renewal; don't advance beyond the real
  // five-second request deadline while the POST is held.
  await page.waitForFunction(() => window.joining.length === 2);
  await page.clock.fastForward(299_000);
  const reached = page.waitForRequest(r => r.url().endsWith("/assets") && r.postDataJSON().streaming?.[0] === digest);
  await page.evaluate(() => window.denyPicture());
  await reached;
  await page.locator('[data-runtime-state="player-ready"] video').waitFor();
  const fallback = page.waitForRequest(r => r.url().includes("/song/content"));
  await page.evaluate(() => window.denyBed());
  await fallback;
  await page.clock.fastForward(1000);
  assert.deepEqual(started, [[], [digest]], "the bed fallback and timer must queue behind the picture POST");
  const next = () => page.waitForResponse(r => r.url().endsWith("/assets"));
  const both = page.waitForResponse(r => r.url().endsWith("/assets") && r.request().postDataJSON().streaming?.length === 2);
  release.resolve();
  await both;
  const siteWithBed = next();
  await page.clock.fastForward(10_000);
  await siteWithBed;
  await page.locator('[data-runtime-state="player-ready"] iframe').waitFor();
  const noBed = next();
  await page.clock.fastForward(10_000);
  await noBed;
  assert.deepEqual(applied, [[], [digest], [digest, song], [song], []]);
});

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
    if (path.endsWith("/resume")) return route.fulfill({ json: { channelId: null, ledger: [] } });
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
  const legacy = { channelId: "Film", profile: "720p", adjacent: false, lookaheadOnly: true };
  assert.deepEqual(nominations, [{}, { ...legacy, revision: "first" }]);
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
  assert.deepEqual(nominations.at(-1), { ...legacy, revision: "new-edit" });
  const previous = nominations.length;
  const periodic = page.waitForResponse(r => r.url().endsWith("/assets"));
  await page.clock.fastForward(299_000);
  assert.equal(nominations.length, previous);
  await page.clock.fastForward(1000);
  await periodic;
  assert.equal(nominations.length, previous + 1);
  await page.keyboard.press("PageUp");
  await page.clock.runFor(100);
  await player.locator("iframe").waitFor();
  assert.ok(probes > 0);
  assert.deepEqual(nominations.at(-1), { ...legacy, revision: "new-edit", channelId: "Weather" });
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
  await page.clock.runFor(100);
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

// Seekable ten-minute PCM track for both HTML media elements.
function recording() {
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
  return bytes;
}

for (const seekPolicy of ["restart", "live"]) test(`stream recovery preserves audio and the ${seekPolicy} clock`, async t => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  t.after(() => server.close());
  const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.clock.install({ time: new Date(start - 1000) });
  await page.clock.pauseAt(new Date(start));
  const film = { ...cut("film", 0, 90), seekPolicy, muted: false };
  const lineup = {
    revision: { id: "a", digest: "a", generatedAt: at(0), timezone: "UTC", stale: false },
    bridge: { protocolVersion: "2", state: "online" }, theme: "nebula", channels: channels.slice(0, 1), blocks: [],
    occurrences: [film, { ...film, id: "repeat", startsAt: at(90), endsAt: at(180) }],
  };
  const bytes = Buffer.from(recording().buffer);
  let offline = false;
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/content")) {
      if (offline) return route.fulfill({ status: 502 });
      const range = /^bytes=(\d+)-/.exec(route.request().headers().range);
      const offset = Number(range?.[1] ?? 0);
      return route.fulfill({
        status: range ? 206 : 200, contentType: "audio/wav", body: bytes.subarray(offset),
        headers: { "Accept-Ranges": "bytes", ...(range ? { "Content-Range": `bytes ${offset}-${bytes.length - 1}/${bytes.length}` } : {}) },
      });
    }
    if (path.endsWith("/presentation")) return route.fulfill({ json: lineup });
    if (path.endsWith("/resume")) return route.fulfill({ json: { channelId: null, ledger: [] } });
    if (path.endsWith("/signals:exchange") || path.endsWith("/events")) return;
    return route.fulfill({ json: { seq: 1, items: [] } });
  });
  await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=guide#cuelight-token=app-token&cuelight-api=https://control.test/api/v1`);
  await page.locator('[data-runtime-state="ready"]').waitFor();
  await page.keyboard.press("Enter");
  const video = page.locator('[data-runtime-state="player-ready"] video');
  const failed = page.locator('[data-runtime-state="player-failure"]');
  await video.waitFor();
  await page.keyboard.press("-");
  await page.clock.runFor(100);
  await page.keyboard.press("m");
  await page.clock.fastForward(50_000);
  await video.evaluate(async v => {
    v.pause();
    const seek = Promise.withResolvers();
    v.addEventListener("seeked", seek.resolve, { once: true });
    v.currentTime = 37;
    await seek.promise;
  });
  assert.equal(await video.evaluate(v => v.currentTime), 37);
  offline = true;
  await video.evaluate(v => v.load());
  await failed.waitFor();
  // The first automatic reopen also fails before metadata is available.
  const again = page.waitForResponse(r => r.status() === 502 && new URL(r.url()).pathname.endsWith("/content"));
  await page.clock.fastForward(1100);
  await again;
  await failed.waitFor();
  offline = false;
  await page.clock.fastForward(2100);
  await video.waitFor();
  const recovered = await video.evaluate(v => ({ volume: v.volume, muted: v.muted, position: v.currentTime }));
  assert.equal(recovered.volume, 0.95);
  assert.equal(recovered.muted, true);
  const target = seekPolicy === "restart" ? 37 : 53.3;
  assert.ok(Math.abs(recovered.position - target) < 2, JSON.stringify(recovered));
  if (seekPolicy !== "restart") return;

  // A real tune to the same channel, unlike recovery, must start at zero.
  offline = true;
  await video.evaluate(v => v.load());
  await failed.waitFor();
  offline = false;
  await page.keyboard.press("PageUp");
  await video.waitFor();
  assert.ok(await video.evaluate(v => v.currentTime < 2));

  // A stall straddling a contiguous repeat keeps its original eight-second
  // deadline. The decoder remains mounted, but the first cut has expired.
  await page.clock.fastForward(32_700);
  const original = await video.elementHandle();
  await video.evaluate(async v => {
    v.pause();
    const seek = Promise.withResolvers();
    v.addEventListener("seeked", seek.resolve, { once: true });
    v.currentTime = 0;
    await seek.promise;
    v.dispatchEvent(new Event("waiting"));
  });
  await page.clock.fastForward(4100);
  assert.ok(await original.evaluate(v => v.isConnected));
  await page.clock.fastForward(3900);
  await failed.waitFor();
  await page.clock.fastForward(1100);
  await video.waitFor();
  assert.ok(await video.evaluate(v => v.currentTime < 2));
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
  // Revoking a handle forces a real failed byte request, not a synthetic error event.
  await page.addInitScript(`{
    const file = new Blob([(${recording})()], { type: "audio/wav" });
    window.resolved = [];
    window.cuelightAssets = {
      async resolveAsset(id, revision) {
        const url = URL.createObjectURL(file);
        window.resolved.push({ id, revision, url });
        return url;
      },
    };
  }`);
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
    if (path.endsWith("/resume")) return route.fulfill({ json: { channelId: null, ledger: [] } });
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
