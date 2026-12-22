import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import { chromium } from "playwright";
import { serve } from "@hono/node-server";
import { preview } from "vite";
import { parseAccess } from "../src/server/access.ts";
import { createApp } from "../src/server/app.ts";
import { CuelightClient } from "../src/server/cuelight.ts";
import { parseBlockInput, parseChannelInput, parseDeploymentInput } from "../src/server/domain.ts";
import { listingSlices } from "../src/server/presentation.ts";
import { controlGuide } from "../src/server/screen-control.ts";
import { Store } from "../src/server/store.ts";

const start = Date.parse("2026-01-01T12:00:00Z");
const at = seconds => new Date(start + seconds * 1000).toISOString();
// The replacement screen's clock trails the server and the previous legacy poll.
const lastLegacySeq = start + 60_000;
async function sequenceServer(page) {
  let seq = lastLegacySeq;
  await page.route("**/signals:sequence", route => route.fulfill({ json: { seq: ++seq } }));
  let choice = { channelId: null, ledger: [] };
  await page.route("**/screen/resume", route => {
    const request = route.request();
    if (request.method() === "POST") return route.fulfill({ json: choice });
    const { channelId, ledger } = request.postDataJSON();
    choice = { channelId, ledger };
    return route.fulfill({ status: 204 });
  });
}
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

test("a 1 Mbit/s guide retries truncated listings and plays before the full grid arrives", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { id } = store.createDeployment(parseDeploymentInput({ name: "Slow", timezone: "UTC", guideHorizonSeconds: 21600 }));
  const now = Date.now();
  for (let number = 1; number <= 42; number++) {
    const channel = store.createChannel(id, parseChannelInput({ number, name: `Station ${number}` }));
    store.createBlock(channel.id, parseBlockInput({ mediaId: crypto.randomUUID(), durationSeconds: number === 1 ? 600 : 45,
      startsAt: new Date(now - 3600000).toISOString(), endsAt: new Date(now + 25200000).toISOString() }));
  }
  const publicUrl = "http://127.0.0.1";
  const catalog = { media: async id => ({ id, kind: "web", title: "Forecast", url: "https://forecast.test/" }) };
  const app = createApp({ store, catalog, publicUrl, distDir: "dist", cuelight: new CuelightClient({ url: publicUrl, token: "test" }) });
  const reads = [];
  const server = serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    if (request.url.endsWith("/presentation")) {
      reads.push({ live: request.headers.get("X-Cable-Live"), prior: request.headers.get("If-None-Match"), time: performance.now() });
      if (reads.length === 1) return new Response('{"slices":[', { headers: { ETag: '"truncated"' } });
      if (reads.length === 2) return Response.json({ slices: [] }, { headers: { ETag: '"invalid"' } });
    }
    return app.fetch(request);
  } });
  t.after(() => server.close());
  await once(server, "listening");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 300, downloadThroughput: 125000, uploadThroughput: 125000 });
  await page.route("https://forecast.test/", route => route.fulfill({ contentType: "text/html", body: "Local forecast" }));
  await sequenceServer(page);
  await page.route("**/remote/events?*", () => {});
  await page.route("**/remote/controls", route => route.fulfill({ status: 204 }));
  await page.route("**/signals:exchange", () => {});
  await page.route("**/deployments/*/screen", route => route.fulfill({ json: {} }));
  const failures = [];
  await page.exposeFunction("recordFailure", state => failures.push(state));
  await page.addInitScript(() => new MutationObserver(() => {
    const failed = document.querySelector('[data-runtime-state="error"], [data-runtime-state="player-failure"]');
    if (failed) window.recordFailure(failed.dataset.runtimeState);
  }).observe(document, { subtree: true, childList: true, attributes: true }));
  const began = performance.now();
  await page.goto(`http://127.0.0.1:${server.address().port}/guide/?deployment=${id}&skin=mars-cable#cuelight-token=test&cuelight-api=https://cue.test`);
  await page.locator('[data-mode="screen"][data-runtime-state="ready"]').waitFor({ timeout: 15000 });
  const ready = performance.now() - began;
  await page.keyboard.press("Enter");
  await page.locator('[data-runtime-state="player-ready"]').waitFor({ timeout: 5000 });
  await page.frameLocator("iframe").getByText("Local forecast").waitFor();
  const playing = performance.now() - began;
  const sizes = () => performance.getEntriesByType("resource").filter(r => r.name.endsWith("/presentation")).map(r => r.encodedBodySize);
  assert.equal((await page.evaluate(sizes)).length, 3);
  await page.waitForFunction(() => performance.getEntriesByType("resource").filter(r => r.name.endsWith("/presentation")).length === 4);
  const bytes = await page.evaluate(sizes);
  t.diagnostic(`ready ${Math.round(ready)}ms, playing ${Math.round(playing)}ms, wire bytes ${bytes}`);
  assert.ok(bytes[2] > 0 && bytes[2] < bytes[3] / 5);
  assert.deepEqual(reads.map(r => r.live), ["1", "1", "1", null]);
  assert.ok(reads[1].time - reads[0].time >= 800);
  assert.ok(reads[2].time - reads[1].time >= 1600);
  assert.equal(reads[1].prior, null);
  assert.equal(reads[2].prior, null);
  assert.ok(reads[3].prior);
  assert.deepEqual(failures, []);
  await page.locator('[data-runtime-state="player-ready"]').waitFor();
});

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
    await sequenceServer(page);
    await page.route("**/presentation", route => route.fulfill({ json: lineup }));
    await page.route("**/api/skins", route => route.fulfill({ json: { items: [] } }));
    await page.route("**/deployments/screen/screen", route => route.fulfill({ json: {} }));
    await page.route("**/media/site/thumbnail?*", route => route.fulfill({ status: 404 }));
    await page.route("**/remote/events?*", route => route.request().url().includes("waitSeconds=0")
      ? route.fulfill({ json: { events: [], nextSequence: 0 } }) : undefined);
    await page.route("**/remote/controls", route => route.fulfill({ status: 204 }));
    await page.route("https://forecast.test/", route => route.fulfill({ contentType: "text/html", body: "Forecast" }));
    const reports = [];
    await page.route("**/signals:exchange", route => route.fulfill({ status: 405 }));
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
    assert.equal("mediaId" in playing || "programId" in playing || "resumeLabel" in playing, false);
    assert.equal(guide.state, "guide");
    await page.close();
  });

  await t.test("an expired command and a phone change during ChannelUp cannot claim playback", async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    await page.clock.setFixedTime(new Date(start));
    await sequenceServer(page);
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
    await page.route("**/signals:exchange", route => route.fulfill({ status: 404 }));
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

  // A save acknowledgement can replace the playing poll with a newer label.
  // Wait for that poll before delivering another one-shot mailbox response.
  const playingSaved = r => r.state.state === "playing" && r.state.resumeLabel !== undefined;

  async function screen(schedule = lineup, now = start, manual = false) {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    if (manual) {
      await page.clock.install({ time: new Date(now - 1000) });
      await page.clock.pauseAt(new Date(now));
    } else await page.clock.setFixedTime(new Date(now));
    await sequenceServer(page);
    await page.route("**/presentation", route => route.fulfill({ json: schedule }));
    await page.route("**/api/skins", route => route.fulfill({ json: { items: [] } }));
    await page.route("**/deployments/screen/screen", route => route.fulfill({ json: {} }));
    await page.route("**/media/site/thumbnail?*", route => route.fulfill({ status: 404 }));
    await page.route("**/remote/controls", route => route.fulfill({ status: 204 }));
    const phone = Promise.withResolvers();
    await page.route("**/remote/events?*", async route => {
      if (route.request().url().includes("waitSeconds=0")) return route.fulfill({ json: { events: [], nextSequence: 0 } });
      if (route.request().url().includes("after=0")) {
        const key = await phone.promise;
        await route.fulfill({ json: { events: [{ type: "key", key, sequence: 1 }], nextSequence: 1 } });
      }
    });
    const reports = [];
    const polls = new EventEmitter();
    let pending, queued, generation = 8;
    await page.route("**/signals:exchange", route => {
      const request = route.request();
      assert.equal(request.headers().authorization, "Bearer test");
      const body = request.postDataJSON();
      assert.ok(body.seq > lastLegacySeq, "a slow screen clock must not put reports behind the legacy guide");
      assert.ok(Buffer.byteLength(JSON.stringify(body.state)) <= 8192);
      reports.push(body);
      // The mailbox retains an unacknowledged command if an opening report
      // or resume write cancels a poll before the guide receives its reply.
      if (queued && body.ack?.id !== queued.id) return route.fulfill({ json: { generation, signal: queued } });
      queued = undefined;
      pending = route;
      polls.emit("exchange", body);
    });
    const next = async predicate => {
      const signal = AbortSignal.timeout(4000);
      for (;;) {
        const [body] = await once(polls, "exchange", { signal });
        if (predicate(body)) return body;
      }
    };
    const startScreen = async () => {
      const ready = next(r => r.state.state === "guide");
      await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=screen#cuelight-token=test&cuelight-api=https://cue.test`);
      await ready;
    };
    const send = async (payload, predicate, overrides = {}) => {
      const signal = { id: crypto.randomUUID(), generation, expiresAt: new Date(now + 45_000).toISOString(), type: "cable.tune.v1", payload, ...overrides };
      const result = next(r => r.ack?.id === signal.id && predicate(r));
      queued = signal;
      await pending.fulfill({ json: { generation, signal } });
      return result;
    };
    const restore = async (signal, when = now) => {
      await page.goto("about:blank");
      generation += 2; // Override, then restored base.
      await page.clock.setFixedTime(new Date(when));
      if (signal) queued = { ...signal, generation, expiresAt: new Date(when + 45_000).toISOString() };
      const playing = next(r => playingSaved(r) && r.ack?.id === signal?.id);
      await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=screen#cuelight-token=test&cuelight-api=https://cue.test`);
      return playing;
    };
    return { page, reports, phone, startScreen, send, next, restore, reply: signal => pending.fulfill({ json: { generation, signal } }) };
  }

  async function watchListings(page) {
    await page.addInitScript(() => {
      const fetch = window.fetch;
      window.listingPriorities = [];
      window.fetch = (url, init) => {
        if (String(url).endsWith("/presentation")) window.listingPriorities.push(init.priority);
        return fetch(url, init);
      };
    });
  }

  function cutsWindow(generated, until, label, live = true) {
    const { revision, blocks, ...settings } = lineup;
    const occurrences = Array.from({ length: Math.ceil(until / 30) }, (_, index) => ({
      ...lineup.occurrences[0], startsAt: at(index * 30), endsAt: at(index * 30 + 30),
      title: `${label} ${index}`, id: `cut-${index}`,
    })).filter(cut => cut.endsAt > at(generated - 15));
    return {
      headers: { ...(live && { "X-Cable-Live": "1" }), "X-Cable-Until": at(until), ETag: `"${label}"` },
      json: { ...settings, revision: { ...revision, generatedAt: at(generated), id: label },
        slices: [{ id: label, data: { blocks, occurrences, beds: [] } }] },
    };
  }

  async function resumedScreen(t) {
    const session = await screen(lineup, start, true);
    const { page } = session;
    t.after(() => page.close());
    const saved = [];
    await page.route("**/screen/resume", route => {
      if (route.request().method() === "POST") return route.fulfill({ json: { channelId: "Ad Break", ledger: [] } });
      saved.push(route.request().postDataJSON().channelId);
      return route.fulfill({ status: 204 });
    });
    const open = () => page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=screen#cuelight-token=test&cuelight-api=https://cue.test`);
    return { ...session, saved, open };
  }

  await t.test("an expiring bootstrap cannot clear resume; two 35-second live transfers cover the next cut", { timeout: 10000 }, async t => {
    const { page, next, open, saved, reports } = await resumedScreen(t);
    // Headers arrive immediately. The body advances in three chunks, taking
    // 35 seconds on the browser's clock without ever stalling for 20.
    await page.addInitScript(() => {
      const fetch = window.fetch;
      window.streams = 0;
      window.fetch = async (url, init) => {
        const response = await fetch(url, init);
        if (!response.headers.has("X-Cable-Live") || !response.headers.has("X-Slow")) return response;
        const bytes = new Uint8Array(await response.arrayBuffer());
        return new Response(new ReadableStream({
          start(controller) {
            window.streams++;
            setTimeout(() => controller.enqueue(bytes.subarray(0, 10)), 12000);
            setTimeout(() => controller.enqueue(bytes.subarray(10, 20)), 24000);
            setTimeout(() => { controller.enqueue(bytes.subarray(20)); controller.close(); }, 35000);
          },
        }), { headers: response.headers });
      };
    });
    let live = 0;
    await page.route("**/presentation", route => {
      if (!route.request().headers()["x-cable-live"]) return route.fulfill({ status: 503 });
      if (++live === 1) {
        const stale = cutsWindow(-570, 30, "expired");
        stale.json.slices = [];
        return route.fulfill(stale);
      }
      const reply = live === 2 ? cutsWindow(1, 390, "first") : cutsWindow(60, 660, "second");
      reply.headers["X-Slow"] = "1";
      return route.fulfill(reply);
    });
    const rejected = page.waitForEvent("requestfinished", r => r.url().endsWith("/presentation"));
    await open();
    await rejected;
    await page.clock.fastForward(1000);
    for (const [index, title] of ["first 1", "second 3"].entries()) {
      if (index) await page.clock.fastForward(24_000);
      await page.waitForFunction(n => window.streams === n, index + 1, { polling: 20 });
      const playing = next(r => r.state.state === "playing" && r.state.program === title);
      for (const delay of [12000, 12000, 11000]) await page.clock.fastForward(delay);
      await playing;
    }
    assert.equal(live, 3);
    assert.ok(!saved.includes(null));
    assert.ok(reports.every(r => r.state.channel?.id === "Ad Break"));
  });

  await t.test("a failed tune interrupting the minute renewal promptly restores live coverage", { timeout: 10000 }, async t => {
    const { page, next, send, open, saved } = await resumedScreen(t);
    let reads = 0;
    const renewing = Promise.withResolvers();
    const tuning = Promise.withResolvers();
    await page.route("**/presentation", route => {
      if (!route.request().headers()["x-cable-live"]) return route.fulfill({ status: 503 });
      if (++reads === 1) return route.fulfill(cutsWindow(0, 390, "start"));
      if (reads === 2) return renewing.resolve();
      if (reads === 3) return tuning.resolve();
      return route.fulfill(cutsWindow(63, 663, "renewed"));
    });
    const playing = next(r => r.state.state === "playing");
    await open();
    await playing;
    const third = next(r => r.state.state === "playing" && r.state.program === "start 2");
    await page.clock.fastForward(60_000);
    await Promise.all([third, renewing.promise]);
    const failed = send({ key: "ChannelNumber:9", channelId: "missing" }, () => true, { expiresAt: at(90) });
    await tuning.promise;
    await page.clock.fastForward(2000);
    assert.equal((await failed).ack.result, "failed");
    const renewed = next(r => r.state.program === "renewed 2");
    await page.clock.fastForward(1000);
    await renewed;
    assert.ok(!saved.includes(null));
  });

  await t.test("a delayed full grid cannot undo a newer live edit", { timeout: 10000 }, async t => {
    const { page, next, open, reports, saved } = await resumedScreen(t);
    const held = Promise.withResolvers();
    let live = 0, full = 0;
    await page.route("**/presentation", route => {
      if (route.request().headers()["x-cable-live"]) {
        return route.fulfill(++live === 1 ? cutsWindow(0, 336, "before") : cutsWindow(6, 606, "edited"));
      }
      if (++full === 1) return held.resolve(route);
      return route.fulfill(cutsWindow(1, 900, "stale", false));
    });
    const playing = next(r => r.state.state === "playing");
    await open();
    await playing;
    const delayed = await held.promise;
    const edited = next(r => r.state.program === "edited 0");
    await page.clock.fastForward(6000);
    await edited;
    const finished = page.waitForEvent("requestfinished", request => request === delayed.request());
    await delayed.fulfill(cutsWindow(0, 900, "stale", false));
    await finished;
    const retried = page.waitForEvent("requestfinished", request => request.url().endsWith("/presentation"));
    await page.clock.fastForward(1000);
    await retried;
    const advanced = next(r => r.state.program === "edited 1" && r.state.state === "playing");
    await page.clock.fastForward(23_000);
    await advanced;
    assert.ok(!reports.some(r => r.state.program?.startsWith("stale")));
    assert.ok(!saved.includes(null));
  });

  // Simulate actual response-body progress, including cancellation, on the
  // browser clock. The first renewal trickles until its absolute deadline.
  async function slowRenewals(page, seed) {
    await page.addInitScript(seed => {
      const fetch = window.fetch;
      window.liveReads = 0;
      window.trickleAborted = false;
      window.fetch = async (url, init) => {
        const response = await fetch(url, init);
        if (!String(url).endsWith("/presentation") || !init.headers.get("X-Cable-Live")) return response;
        const read = ++window.liveReads;
        if (read === 1) return response;
        const random = seed !== null;
        if (random) seed = (1664525 * seed + 1013904223) >>> 0;
        if (read > 3) {
          if (!random) return response;
          await new Promise(resolve => setTimeout(resolve, 1 + seed % 12000));
          if (read === 4) return Response.json({});
          if (read === 5 || (seed % 5 === 0 && read < 8)) return new Response(null, { status: 503 });
          return response;
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        return new Response(new ReadableStream({
          start(controller) {
            const progress = setInterval(() => controller.enqueue(new Uint8Array([32])), 15000);
            const finish = read === 3 && setTimeout(() => {
              clearInterval(progress);
              controller.enqueue(bytes);
              controller.close();
            }, random ? 35000 + seed % 10000 : 155000);
            init.signal.addEventListener("abort", () => {
              if (read === 2) window.trickleAborted = true;
              clearInterval(progress);
              clearTimeout(finish);
              controller.error(init.signal.reason);
            }, { once: true });
            window.streamingRead = read;
          },
        }), { headers: response.headers });
      };
    }, seed);
  }

  await t.test("a 180-second trickle and slow retry hold the final picture through 600s and rejoin at 606s", async t => {
    const { page, next, open, saved, reports } = await resumedScreen(t);
    await slowRenewals(page, null);
    let live = 0;
    await page.route("**/presentation", route => {
      if (!route.request().headers()["x-cable-live"]) return route.fulfill({ status: 503 });
      const generated = [0, 270, 451][live++];
      return route.fulfill(cutsWindow(generated, generated + 600, live === 1 ? "boot" : "fresh"));
    });
    const resumed = next(r => r.state.state === "playing");
    await open();
    await resumed;
    await page.clock.fastForward(270_000);
    await page.waitForFunction(() => window.streamingRead === 2);
    for (let i = 0; i < 12; i++) await page.clock.fastForward(15_000);
    assert.equal(await page.evaluate(() => window.trickleAborted), true);
    await page.clock.fastForward(1000);
    await page.waitForFunction(() => window.streamingRead === 3);
    for (let i = 0; i < 9; i++) await page.clock.fastForward(15_000);
    const picture = page.locator('[data-runtime-state="player-ready"] .player-viewport .cable-station-slate');
    await picture.filter({ hasText: "boot 19" }).waitFor();
    const last = await picture.elementHandle();
    await page.clock.fastForward(15_000);
    await page.clock.fastForward(4999);
    assert.ok(await last.evaluate(el => el.isConnected));
    assert.equal(await picture.textContent(), "boot 19");
    const joined = next(r => r.state.state === "playing" && r.state.program === "fresh 20");
    await page.clock.fastForward(1);
    await joined;
    assert.equal(await page.evaluate(() => Date.now()), start + 606_000);
    assert.ok(reports.every(r => r.state.channel?.id === "Ad Break" && r.state.state !== "error"));
    assert.ok(!saved.includes(null));
  });

  for (const cached of [false, true]) {
    await t.test(`15 minutes of resumed ${cached ? "cached" : "streamed"} cuts keep coverage under jitter and failures`, async t => {
      const store = new Store(":memory:");
      t.after(() => store.close());
      const { id } = store.createDeployment(parseDeploymentInput({ name: "Short cuts", timezone: "UTC" }));
      store.setDeploymentCuelightMedia(id, crypto.randomUUID());
      const channelId = store.createChannel(id, parseChannelInput({ name: "Still", number: 1 })).id;
      const catalog = { media: async id => ({ id, kind: "file", title: "Still", tags: [],
        artifact: { digest: "1".repeat(64), size: 1000, mediaType: "image/png", state: "ready" } }) };
      store.createBlock(channelId, parseBlockInput({ mediaId: crypto.randomUUID(), durationSeconds: 30,
        startsAt: at(-30), endsAt: at(1800) }));
      // The saved programme is still playing two seconds before the boundary
      // on this screen, while the station has already entered the next cut.
      const { page, next, reports } = await screen(lineup, start - 2000, true);
      t.after(() => page.close());
      const image = await page.evaluate(() => document.createElement("canvas").toDataURL());
      if (cached) {
        await page.addInitScript(image => {
          window.cuelightAssets = { resolveAsset: async () => image };
        }, image);
        await page.route("**/deployments/screen/assets", route => route.fulfill({ status: 204 }));
      }
      let streamed = 0;
      await page.route("**/media/*/content?*", route => {
        streamed++;
        return route.fulfill({ contentType: "image/png", body: Buffer.from(image.split(",")[1], "base64") });
      });
      const saved = [];
      await page.route("**/screen/resume", route => {
        if (route.request().method() === "POST") return route.fulfill({ json: { channelId, ledger: [] } });
        saved.push(route.request().postDataJSON().channelId);
        return route.fulfill({ status: 204 });
      });
      await slowRenewals(page, cached ? 712 : 421);
      let live = 0, full = 0;
      await page.route("**/presentation", async route => {
        if (!route.request().headers()["x-cable-live"]) {
          full++;
          return route.fulfill({ status: 503 });
        }
        live++;
        const station = await page.evaluate(() => Date.now() + 3000);
        const snapshot = await listingSlices(store, catalog, id, cached, new Date(station), true);
        const json = JSON.parse([...snapshot.encode()].join(""));
        for (const slice of json.slices) for (const cut of slice.data.occurrences) {
          // The screen's real playback reports identify the adopted window.
          cut.title = `${Date.parse(snapshot.until)}:${Date.parse(cut.startsAt)}`;
        }
        return route.fulfill({ headers: { ETag: snapshot.tag, "X-Cable-Live": "1", "X-Cable-Until": snapshot.until }, json });
      });
      const playing = cut => next(r => r.state.state === "playing" && r.state.channel.id === channelId && r.state.program.endsWith(`:${cut}`));
      const resumed = playing(start - 30_000);
      await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=screen#cuelight-token=test&cuelight-api=https://cue.test`);
      await resumed;
      for (let i = 0; i < 30; i++) {
        const advanced = playing(start + i * 30_000);
        for (let step = 0; step < 30; step++) await page.clock.fastForward(1000);
        await advanced;
        const report = reports.findLast(r => r.state.state === "playing");
        const until = Number(report.state.program.split(":")[0]);
        assert.ok(until >= start + (i + 1) * 30_000 + 60_000, `lost coverage at cut ${i} after ${live} reads: ${report.state.program}`);
      }
      assert.equal(await page.evaluate(() => window.trickleAborted), true);
      assert.ok(live >= 6 && full >= 3, `${live} live and ${full} full reads`);
      assert.equal(streamed > 0, !cached);
      assert.ok(!saved.includes(null));
      assert.ok(reports.every(r => r.state.channel?.id === channelId && r.state.state !== "error"));
    });
  }

  await t.test("the minute tick cannot bypass a pending startup backoff", { timeout: 8000 }, async t => {
    const { page, next } = await screen(lineup, start, true);
    t.after(() => page.close());
    await watchListings(page);
    const pending = Array.from({ length: 5 }, () => Promise.withResolvers());
    let count = 0;
    await page.route("**/presentation", route => pending[count++]?.resolve(route));
    await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=screen#cuelight-token=test&cuelight-api=https://cue.test`);
    const { blocks, ...head } = lineup;
    const occurrences = [lineup.occurrences[2], lineup.occurrences[0]].map(cut => ({
      ...cut, endsAt: at(180), media: { kind: "slate" },
    }));
    for (const [i, seconds] of [15, 30, 45, 59].entries()) {
      const route = await pending[i].promise;
      await page.clock.fastForward(start + seconds * 1000 - await page.evaluate(() => Date.now()));
      const finished = page.waitForEvent("requestfinished", request => request === route.request());
      await route.fulfill({ body: '{"slices":' });
      await finished;
      if (i === 3) {
        await page.clock.fastForward(1000);
        assert.equal(await page.evaluate(() => window.listingPriorities.length), 4);
      }
      await page.clock.fastForward(1000 * 2 ** i);
    }
    const retry = await pending[4].promise;
    const guide = next(r => r.state.state === "guide");
    await retry.fulfill({ headers: { "X-Cable-Live": "1", "X-Cable-Until": at(180) }, json: { ...head, slices: [
      { id: "live", data: { occurrences, blocks, beds: [] } },
    ] } });
    await guide;
    // The first slice belongs to channel 2, but the grid starts at channel 1.
    const stepped = next(r => r.state.state === "playing");
    await page.keyboard.press("PageUp");
    assert.equal((await stepped).state.channel.id, "Forecast");
  });

  for (const viewport of [{ width: 390, height: 844 }, { width: 1366, height: 768 }]) {
    await t.test(`viewer channel links at ${viewport.width}px`, async t => {
      const page = await browser.newPage({ viewport });
      t.after(() => page.close());
      page.setDefaultTimeout(4000);
      await page.clock.install({ time: new Date(start - 1000) });
      await page.clock.pauseAt(new Date(start));
      const origin = server.resolvedUrls.local[0];
      await page.route(`${origin}?ch=*`, async route => route.fulfill({ response: await route.fetch({ url: `${origin}guide/` }) }));
      await page.route("https://forecast.test/", route => route.fulfill({ contentType: "text/html", body: "Forecast" }));
      const id = "d0fe4f53-b401-49aa-9d96-46b5625470fe";
      const schedule = {
        ...lineup, channels: [channels[0], { ...channels[1], number: 66, id }],
        occurrences: lineup.occurrences.map(item => item.channelId === "Forecast" ? { ...item, channelId: id } : item),
      };
      await page.route("**/viewer/presentation", route => route.fulfill({ json: schedule }));
      const viewer = state => page.locator(`[data-mode="viewer"][data-runtime-state="${state}"]`);
      for (const ch of ["66", id]) {
        await page.goto(`${origin}?ch=${ch}`);
        await viewer("player-ready").locator(".player-viewport iframe").waitFor();
        await page.keyboard.press("PageUp");
        await page.clock.runFor(200);
        await viewer("player-ready").waitFor();
        assert.equal(await page.locator(".player-viewport iframe").count(), 0);
        await page.keyboard.press("g");
        await viewer("ready").waitFor();
      }
      await page.goto(`${origin}?ch=9999`);
      await viewer("ready").waitFor();
      schedule.occurrences = schedule.occurrences.filter(item => item.channelId !== id);
      await page.goto(`${origin}?ch=66`);
      await viewer("ready").waitFor();
      schedule.occurrences = [];
      await page.reload();
      await viewer("empty-lineup").waitFor();
    });
  }

  await t.test("the standalone viewer boots and refreshes without AbortSignal.any", async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    page.setDefaultTimeout(4000);
    await page.clock.install({ time: new Date(start - 1000) });
    await page.clock.pauseAt(new Date(start));
    await page.addInitScript(() => { delete AbortSignal.any; });
    const origin = server.resolvedUrls.local[0];
    // The dedicated viewer serves the guide document at the origin root.
    await page.route(origin, async route => route.fulfill({ response: await route.fetch({ url: `${origin}guide/` }) }));
    await page.route("**/api/skins", route => route.fulfill({ json: { items: [] } }));
    let reads = 0;
    await page.route("**/viewer/presentation", route => {
      reads++;
      if (reads === 2) return route.fulfill({ status: 503 });
      return route.fulfill({ json: reads === 1 ? lineup : { ...lineup, occurrences: [] } });
    });
    await page.goto(origin);
    await page.locator('[data-mode="viewer"][data-runtime-state="ready"]').waitFor();
    await page.clock.fastForward(60_000);
    await page.locator('[data-mode="viewer"][data-runtime-state="error"]').getByText("Off air", { exact: true }).waitFor();
    await page.clock.fastForward(1000);
    await page.locator('[data-mode="viewer"][data-runtime-state="empty-lineup"]').waitFor();
    assert.equal(reads, 3);
  });

  for (const expires of [false, true]) {
    await t.test(`short cuts keep one tune refresh and its original ${expires ? "deadline" : "result"}`, async t => {
      const schedule = structuredClone(lineup);
      schedule.occurrences = Array.from({ length: 4 }, (_, i) => ({
        ...lineup.occurrences[0], id: `cut-${i}`, title: `Cut ${i}`, startsAt: at(i * 0.4), endsAt: at(i === 3 ? 30 : (i + 1) * 0.4),
      }));
      const { page, startScreen, send, next, reply } = await screen(schedule, start, true);
      t.after(() => page.close());
      await startScreen();
      await send({ key: "ChannelNumber:1", channelId: "Ad Break" }, playingSaved);
      const pending = [];
      await page.route("**/presentation", route => { pending.push(route); });
      const cmd = { id: crypto.randomUUID(), generation: 8, expiresAt: at(45), type: "cable.tune.v1",
        payload: { key: "ChannelNumber:15", channelId: "new" } };
      const started = page.waitForRequest("**/presentation");
      await reply(cmd);
      const request = await started;
      for (let i = 1; i <= 3; i++) {
        const playing = next(r => r.state.program === `Cut ${i}` && r.state.state === "playing");
        await page.clock.runFor(400);
        await playing;
        if (i < 3) await reply(cmd);
      }
      // Settle the original read between exchanges. Re-delivery must not
      // restart a failed read or forget a successful one.
      assert.equal(pending.length, 1);
      if (expires) {
        const failed = page.waitForEvent("requestfailed", r => r === request);
        await page.clock.runFor(800);
        await failed;
      } else {
        schedule.channels.push({ ...channels[0], name: "New", number: 15, id: "new" });
        schedule.occurrences.push({ ...lineup.occurrences[0], id: "new-1", title: "New show", channelId: "new" });
        await pending[0].fulfill({ json: schedule });
      }
      const result = next(r => r.ack?.id === cmd.id);
      await reply(cmd);
      let report = await result;
      if (report.state.state === "opening") {
        const playing = next(r => r.ack?.id === cmd.id && r.state.state === "playing");
        await page.clock.runFor(100);
        report = await playing;
      }
      assert.equal(report.state.state, "playing");
      assert.equal(report.ack.result, expires ? "failed" : "accepted");
      assert.equal(report.state.channel.id, expires ? "Ad Break" : "new");
      assert.equal(report.causedBy, expires ? undefined : cmd.id);
      assert.equal(pending.length, 1);
    });
  }

  await t.test("a redelivered tune opens the edit accepted after its single refresh", async t => {
    const schedule = structuredClone(lineup);
    schedule.occurrences = [0, 57, 58].map((second, i) => ({
      ...lineup.occurrences[0], id: `cut-${i}`, title: `Cut ${i}`, startsAt: at(second), endsAt: at([57, 58, 120][i]),
    }));
    const { page, startScreen, send, next, reply } = await screen(schedule, start, true);
    t.after(() => page.close());
    await startScreen();
    await send({ key: "ChannelNumber:1", channelId: "Ad Break" }, playingSaved);
    const advance = async (ms, title) => {
      const playing = next(r => r.state.state === "playing" && r.state.program === title);
      await page.clock.fastForward(ms);
      await playing;
    };
    await advance(57_000, "Cut 1");
    const reads = [];
    await page.route("**/presentation", route => {
      reads.push(route);
      if (reads.length > 1) return route.fulfill({ json: schedule });
    });
    const cmd = { id: crypto.randomUUID(), generation: 8, expiresAt: at(102), type: "cable.tune.v1",
      payload: { key: "ChannelNumber:15", channelId: "new" } };
    const started = page.waitForRequest("**/presentation");
    await reply(cmd);
    await started;
    await advance(1000, "Cut 2");
    schedule.channels.push({ ...channels[0], name: "New", number: 15, id: "new" });
    const playing = schedule.occurrences[2];
    playing.title = "Requested refresh";
    const target = { ...playing, channelId: "new", id: "before", title: "Obsolete show" };
    schedule.occurrences.push(target);
    const adopted = next(r => r.state.program === playing.title);
    await reads[0].fulfill({ json: schedule });
    await adopted;
    // Withhold the same signal until the minute poll has replaced the cut.
    playing.title = "Periodic refresh";
    Object.assign(target, { id: "after", title: "Replacement show" });
    await advance(2000, playing.title);
    const opening = next(r => r.ack?.id === cmd.id);
    await reply(cmd);
    assert.equal((await opening).state.program, "Replacement show");
    const confirmed = next(r => r.ack?.id === cmd.id && r.state.state === "playing");
    await page.clock.runFor(100);
    const report = await confirmed;
    assert.equal(report.state.program, "Replacement show");
    assert.equal(report.state.channel.id, "new");
    assert.equal(report.causedBy, cmd.id);
    assert.equal(reads.length, 2, "one on-demand read and one periodic read");
  });

  await t.test("MCP create → add → tune beats the minute poll; reboots resume MCP, phone and keyboard choices", { timeout: 15000 }, async t => {
    const store = new Store(":memory:");
    t.after(() => store.close());
    const { id } = store.createDeployment(parseDeploymentInput({ name: "Live", timezone: "UTC", guideHorizonSeconds: 3600 }));
    store.setDeploymentCuelightMedia(id, crypto.randomUUID());
    const { page, startScreen, send, next, phone, reports } = await screen(lineup, Date.now() + 5000);
    t.after(() => page.close());
    const hash = key => createHash("sha256").update(key).digest("hex");
    const access = parseAccess(JSON.stringify({ editor: hash("editor"), grants: [{
      sha256: hash("host"), deployment: id, scopes: ["channels", "lineup", "tune"],
      principal: { sub: "host", name: "Host", role: "member" },
    }] }));
    const nodeId = crypto.randomUUID();
    // Only replace Cuelight's mailbox. Exercise Cable's MCP operations,
    // actual slice encoding, browser playback and confirmation checks.
    access.controlScreen = (_actor, input) => controlGuide(async (_op, { requestId, payload }) => {
      const report = await send(payload, r => playingSaved(r) || r.ack.result !== "accepted", { id: requestId });
      return { ...report, signalId: requestId, generation: 8, delivery: report.ack.result, nodeId, node: input.node, mediaId: input.mediaId };
    }, input, crypto.randomUUID());
    const bytes = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]);
    const catalog = { media: async mediaId => ({ id: mediaId, title: "Marbles", kind: "file", tags: [],
      artifact: { digest: hash(bytes), size: bytes.length, mediaType: "image/png", state: "ready" } }) };
    const cuelight = new CuelightClient({ url: "http://localhost", token: "unused" });
    cuelight.screenContext = async auth => auth === "Bearer test" ? { nodeId, mediaId: store.deployment(id).cuelightMediaId } : undefined;
    const app = createApp({ store, catalog, access, publicUrl: "https://cable.test", cuelight });
    await page.route("**/screen/resume", async route => {
      const request = route.request();
      const response = await app.request(`/api/deployments/${id}/screen/resume`, {
        method: request.method(), headers: request.headers(), body: request.postData(),
      });
      assert.ok(response.ok, `resume returned ${response.status}`);
      await route.fulfill({ status: response.status, body: await response.text(), contentType: "application/json" });
    });
    const call = async (name, args) => {
      const response = await app.request("/mcp", { method: "POST", headers: { Authorization: "Bearer host",
        "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
      const { result } = await response.json();
      assert.ok(result.structuredContent, JSON.stringify(result));
      return result.structuredContent;
    };
    const pulls = [];
    const firstFull = Promise.withResolvers();
    const hydrated = Promise.withResolvers();
    let fullReads = 0;
    await watchListings(page);
    await page.route("**/presentation", async route => {
      const headers = route.request().headers();
      assert.equal(headers["x-cable-slices"], "1");
      const live = headers["x-cable-live"] === "1";
      if (!live && ++fullReads === 1) {
        firstFull.resolve();
        return; // Must not hold the fresh-channel tune behind this transfer.
      }
      const response = await app.request(`/api/deployments/${id}/presentation`, { headers: {
        "X-Cable-Slices": "1", "X-Cable-Profile": headers["x-cable-profile"], "If-None-Match": headers["if-none-match"] ?? "",
        ...(live && { "X-Cable-Live": "1" }),
      } });
      const tag = response.headers.get("etag");
      const json = response.status === 304 ? undefined : await response.json();
      pulls.push({ live, prior: headers["if-none-match"], tag, slices: json?.slices });
      await route.fulfill({ status: response.status, json, headers: { ETag: tag,
        "X-Cable-Until": response.headers.get("X-Cable-Until"),
        "X-Cable-Generated-At": response.headers.get("X-Cable-Generated-At"),
        ...(response.headers.has("X-Cable-Live") && { "X-Cable-Live": "1" }) } });
      if (!live) hydrated.resolve();
    });
    await page.route("**/media/*/content?*", route => route.fulfill({ contentType: "image/png", body: Buffer.from(bytes, "base64") }));
    const empty = await call("channel_create", { name: "Initially empty", number: 14 });
    // Retain an unchanged historical slice while neither target has a live cut.
    const boundary = Math.floor(Date.now() / 1_800_000) * 1_800_000;
    store.createBlock(empty.channelId, parseBlockInput({ mediaId: crypto.randomUUID(),
      startsAt: new Date(boundary - 1_800_000).toISOString(), endsAt: new Date(boundary).toISOString() }));
    await startScreen();
    await firstFull.promise;
    assert.deepEqual(pulls.map(p => p.live), [true]);
    const began = performance.now();
    const created = await call("channel_create", { name: "Marble Run", number: 15 });
    for (const { channelId } of [created, empty]) {
      const mediaId = crypto.randomUUID();
      await call("lineup_add", { channelId, version: 1, mediaId });
      const result = await call("tune", { node: "Screen", channel: channelId === created.channelId ? "Marble Run" : 14 });
      assert.equal(result.confirmed, true, JSON.stringify(result));
      assert.equal(result.channel.id, channelId);
      assert.equal(result.mediaId, mediaId);
      assert.equal(result.programId, reports.at(-1).state.programId);
      if (channelId === created.channelId) {
        const elapsed = performance.now() - began;
        t.diagnostic(`MCP create + add + confirmed playback: ${Math.round(elapsed)} ms`);
        assert.ok(elapsed < 2000);
        await hydrated.promise;
        assert.deepEqual(pulls.map(p => p.live), [true, true, false]);
        assert.deepEqual(await page.evaluate(() => window.listingPriorities), ["auto", "low", "auto", "low"]);
        assert.equal(pulls[1].prior, pulls[0].tag);
        assert.equal(pulls[2].prior, pulls[1].tag);
        continue;
      }
      const { prior, slices } = pulls.at(-1);
      assert.equal(prior, pulls.at(-2).tag);
      assert.ok(slices.some(s => s.data) && slices.some(s => !s.data), "sent changed slices and reused unchanged ones");
    }
    const saved = channelId => page.waitForResponse(response => response.url().endsWith("/screen/resume") &&
      response.request().method() === "PUT" && response.request().postDataJSON().channelId === channelId && response.ok());
    const mcpSaved = saved(created.channelId);
    assert.equal((await call("tune", { node: "Screen", channel: 15 })).confirmed, true);
    assert.equal(pulls.length, 4, "known live cuts never wait for another poll");

    // The player launches a new document with a fresh fragment on reboot.
    // A bare reload after the guide strips its token would be a preview.
    const reboot = async channelId => {
      await page.goto("about:blank");
      const before = reports.length;
      const ready = next(r => channelId ? playingSaved(r) : r.state.state === "guide" && r.state.resumeLabel === "Guide");
      await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=screen#cuelight-token=test&cuelight-api=https://cue.test`);
      assert.equal((await ready).state.channel?.id, channelId);
      assert.equal(reports[before].state.channel?.id, channelId, "no temporary guide report");
    };
    await mcpSaved;
    await reboot(created.channelId);
    // Simulate losing the acknowledgement at control after the choice was
    // saved. Delivering the same Down must not step back to 15.
    const stepped = saved(empty.channelId);
    const step = await send({ key: "ChannelDown" }, r => r.state.state === "playing");
    await stepped;
    await reboot(empty.channelId);
    const repeated = await send({ key: "ChannelDown" }, () => true, { id: step.ack.id });
    assert.equal(repeated.ack.status.channelId, empty.channelId);
    assert.equal(repeated.causedBy, step.ack.id);
    const phoneSaved = saved(empty.channelId);
    phone.resolve("ChannelNumber:14");
    await phoneSaved;
    await page.unroute("**/remote/events?*");
    await page.route("**/remote/events?*", () => {});
    await reboot(empty.channelId);
    const superseded = await send({ key: "ChannelDown" }, () => true, { id: step.ack.id });
    assert.equal(superseded.ack.result, "ignored");
    assert.equal(superseded.causedBy, undefined);
    assert.equal(superseded.state.channel.id, empty.channelId);
    const keySaved = saved(created.channelId);
    await page.keyboard.press("PageUp");
    await keySaved;
    await reboot(created.channelId);
    const guideSaved = saved(null);
    await page.keyboard.press("g");
    await guideSaved;
    await reboot(undefined);
    const tuned = saved(created.channelId);
    await send({ key: "ChannelNumber:15", channelId: created.channelId }, r => r.state.state === "playing");
    await tuned;
    store.deleteChannel(created.channelId, store.channel(created.channelId).version);
    await reboot(undefined);
    const retired = saved(empty.channelId);
    await send({ key: "ChannelNumber:14", channelId: empty.channelId }, r => r.state.state === "playing");
    await retired;
    const channel = store.channel(empty.channelId);
    store.updateChannel(channel.id, channel.version, { ...channel, enabled: false });
    await reboot(undefined);
  });

  await t.test("the returning screen waits for the lineup before advertising readiness or polling phone keys", async t => {
    const { page, next, reports, startScreen, phone } = await screen();
    t.after(() => page.close());
    const release = Promise.withResolvers();
    await page.route("**/presentation", async route => {
      await release.promise;
      await route.fallback();
    });
    const polls = [];
    page.on("request", request => {
      if (request.url().includes("/remote/events?")) polls.push(request.url());
    });
    const registered = page.waitForResponse("**/screen/resume");
    const listing = page.waitForRequest("**/presentation");
    const ready = startScreen();
    await Promise.all([registered, listing]);
    assert.deepEqual(polls, []);
    assert.ok(!reports.some(r => r.state.lineupReady));
    const listening = page.waitForRequest("**/remote/events?*waitSeconds=25*");
    release.resolve();
    await Promise.all([ready, listening]);
    assert.equal(reports.at(-1).state.lineupReady, true);
    const playing = next(playingSaved);
    phone.resolve("ChannelNumber:1");
    assert.equal((await playing).state.channel.id, "Ad Break");
  });

  async function choiceServer(page, holdFirst = false) {
    let seq = lastLegacySeq;
    const control = { revision: 6, attempts: [], accepted: Promise.withResolvers(), release: Promise.withResolvers() };
    await page.route("**/signals:sequence", route => route.fulfill({ json: { seq: ++seq, choiceRevision: control.revision } }));
    await page.route("**/app/choice", async route => {
      const request = route.request();
      assert.equal(request.headers().authorization, "Bearer test");
      const { expectedChoiceRevision } = request.postDataJSON();
      control.attempts.push(expectedChoiceRevision);
      if (expectedChoiceRevision !== control.revision) return route.fulfill({ status: 412 });
      const choiceRevision = ++control.revision;
      if (holdFirst && control.attempts.length === 1) {
        control.accepted.resolve();
        await control.release.promise;
      }
      return route.fulfill({ json: { choiceRevision } });
    });
    return control;
  }

  function fourChannels() {
    const schedule = structuredClone(lineup);
    schedule.occurrences.at(-1).media = { kind: "slate" };
    for (const number of [3, 4]) {
      const id = `station-${number}`;
      schedule.channels.push({ ...channels[0], number, name: id, id });
      schedule.occurrences.push({ ...lineup.occurrences[0], id, channelId: id });
    }
    return schedule;
  }

  for (const empty of [true, false]) {
    await t.test(`relative keys do not promote a temporary guide with ${empty ? "an empty lineup" : "off-air neighbors"}`, async t => {
      const schedule = fourChannels();
      schedule.occurrences = empty ? [] : schedule.occurrences.filter(item => item.channelId === "Ad Break");
      const { page, startScreen, next, reply } = await screen(schedule);
      t.after(() => page.close());
      const control = await choiceServer(page);
      await startScreen();
      await page.keyboard.press("PageUp");
      await page.keyboard.press("PageDown");
      const heartbeat = next(() => true);
      await reply(null);
      assert.equal((await heartbeat).state.state, "guide");
      assert.deepEqual(control.attempts, []);
    });
  }

  await t.test("a step queued behind an accepted tune checks its new neighbor before claiming", async t => {
    const schedule = fourChannels();
    schedule.occurrences = schedule.occurrences.filter(item => item.channelId !== "station-3");
    const { page, startScreen, next } = await screen(schedule);
    t.after(() => page.close());
    const control = await choiceServer(page, true);
    await startScreen();
    await page.keyboard.press("PageUp");
    await control.accepted.promise;
    await page.keyboard.press("PageUp"); // 2 → 3 is off air.
    await page.keyboard.press("PageDown");
    const final = next(r => r.state.resumeLabel === "1 Ad Break");
    control.release.resolve();
    await final;
    assert.deepEqual(control.attempts, [6, 7]);
  });

  for (const key of ["g", "Escape", "Backspace", "PageUp", "Enter"]) {
    await t.test(`a delayed local PageUp serializes the next ${key} through its own claim`, async t => {
      const { page, startScreen, next } = await screen(fourChannels());
      t.after(() => page.close());
      const control = await choiceServer(page, true);
      await startScreen();
      await page.keyboard.press("PageUp");
      await control.accepted.promise;
      await page.keyboard.press(key);
      const label = key === "PageUp" ? "3 station-3" : key === "Enter" ? "1 Ad Break" : "Guide";
      const final = next(r => control.revision === 8 && r.state.resumeLabel === label);
      control.release.resolve();
      await final;
      assert.deepEqual(control.attempts, [6, 7]);
    });
  }

  await t.test("a typed number cannot inherit a revision claimed while the number was being entered", async t => {
    const { page, startScreen, next } = await screen(fourChannels());
    t.after(() => page.close());
    const control = await choiceServer(page, true);
    await startScreen();
    await page.keyboard.press("PageUp");
    await control.accepted.promise;
    await page.keyboard.press("4");
    await page.keyboard.press("Enter");
    const first = next(r => r.state.resumeLabel === "2 Forecast");
    control.release.resolve();
    await first;
    await page.keyboard.press("PageUp");
    await next(r => r.state.resumeLabel === "3 station-3");
    assert.deepEqual(control.attempts, [6, 7]);
  });

  await t.test("an intervening signed tune fences both the delayed local response and its queued Guide", async t => {
    const { page, startScreen, send, reports, next } = await screen(fourChannels());
    t.after(() => page.close());
    const control = await choiceServer(page, true);
    await startScreen();
    await page.keyboard.press("PageUp");
    await control.accepted.promise;
    await page.keyboard.press("g");
    control.revision++;
    const signed = await send({ key: "ChannelNumber:1", channelId: "Ad Break" }, playingSaved);
    const delayed = page.waitForResponse("**/app/choice");
    control.release.resolve();
    await delayed;
    // A fresh gesture still works, but neither old gesture can adopt r8.
    const step = next(r => r.state.resumeLabel === "4 station-4");
    await page.keyboard.press("PageDown");
    await step;
    assert.deepEqual(control.attempts, [6, 8]);
    assert.ok(!reports.some(r => r.seq > signed.seq && (r.state.state === "guide" || r.state.channel?.number === 2)));
  });

  await t.test("a phone batch keeps arrows and contiguous steps, not earlier choices across a revision gap", async t => {
    const { page, startScreen, reports, next } = await screen(fourChannels());
    t.after(() => page.close());
    const control = await choiceServer(page);
    const deliver = Promise.withResolvers();
    const inputs = [
      ["Enter", 6], ["Enter"], ["ArrowDown", 6], ["ChannelDown", 7],
      // r8 was an intervening choice outside the remote event queue.
      ["ChannelUp", 9], ["VolumeDown", 9], ["ChannelUp", 10],
      ["Escape", 9], ["Backspace"], ["Backspace", 9],
    ];
    await page.route("**/remote/events?*", async route => {
      const query = new URL(route.request().url()).searchParams;
      if (query.get("waitSeconds") === "0") return route.fulfill({ json: { events: [], nextSequence: 0, choiceRevision: control.revision } });
      if (query.get("after") !== "0") return;
      await deliver.promise;
      control.revision = 10;
      const events = inputs.map(([key, choiceRevision], index) => ({ sequence: index + 1, type: "key", key, choiceRevision }));
      await route.fulfill({ json: { events, nextSequence: events.length, choiceRevision: control.revision } });
    });
    await startScreen();
    const last = next(r => r.state.resumeLabel === "4 station-4");
    const consumed = page.waitForRequest(`**/remote/events?after=${inputs.length}&*`);
    deliver.resolve();
    await Promise.all([last, consumed]);
    assert.deepEqual([...new Set(reports.filter(playingSaved).map(r => r.state.channel.number))], [3, 4]);
    assert.equal(reports.at(-1).state.channel.number, 4);
    assert.deepEqual(control.attempts, []);
  });

  for (const gap of [false, true]) {
    await t.test(`a sequence read between split phone polls ${gap ? "rejects the superseded step" : "preserves all three relative presses"}`, async t => {
      const { page, startScreen, reports, next } = await screen(fourChannels(), start, true);
      t.after(() => page.close());
      const control = await choiceServer(page);
      const deliver = Promise.withResolvers();
      const presses = [7, 8].map((choiceRevision, i) => ({ type: "key", key: "ChannelUp", sequence: i + 1, choiceRevision }));
      await page.route("**/remote/events?*", async route => {
        const query = new URL(route.request().url()).searchParams;
        if (query.get("waitSeconds") === "0") return route.fulfill({ json: { events: [], nextSequence: 0, choiceRevision: 6 } });
        await deliver.promise;
        const events = presses.filter(event => event.sequence > Number(query.get("after")));
        if (events.length) await route.fulfill({ json: { events, nextSequence: presses.length, choiceRevision: control.revision } });
      });
      await startScreen();
      let seq = lastLegacySeq + 100;
      await page.route("**/signals:sequence", route => {
        if (presses.length === 2) {
          // A third key is accepted while the first step reports. With a
          // gap, another origin claimed r9 before this third key.
          control.revision = gap ? 10 : 9;
          presses.push({ type: "key", key: "ChannelUp", sequence: 3, choiceRevision: control.revision });
        }
        return route.fulfill({ json: { seq: ++seq, choiceRevision: control.revision } });
      });
      const first = next(r => r.state.resumeLabel === "2 Forecast");
      control.revision = 8;
      deliver.resolve();
      await first;
      // Keep the 75 ms delay paused until the first save observes the
      // newer revision, then allow the player and remote to run together.
      assert.equal(presses.length, 3);
      const last = next(r => r.state.resumeLabel === (gap ? "3 station-3" : "4 station-4"));
      const consumed = page.waitForRequest("**/remote/events?after=3&*");
      await page.clock.resume();
      await Promise.all([last, consumed]);
      assert.deepEqual([...new Set(reports.filter(r => r.state.channel).map(r => r.state.channel.number))], gap ? [2, 3] : [2, 3, 4]);
      assert.equal(reports.at(-1).state.channel.number, gap ? 3 : 4);
      assert.deepEqual(control.attempts, []);
    });
  }

  await t.test("a stale keyboard choice cannot tune; the next click and keyboard Back claim fresh revisions", async t => {
    const { page, startScreen, reports, next } = await screen();
    t.after(() => page.close());
    const control = await choiceServer(page);
    await startScreen();
    control.revision++;
    const refresh = page.waitForResponse("**/signals:sequence");
    await page.keyboard.press("Enter");
    await refresh;
    assert.deepEqual(control.attempts, [6]);
    assert.ok(!reports.some(r => r.state.channel));
    await page.keyboard.press("ArrowUp");
    const playing = next(playingSaved);
    await page.locator(".channel-cell").filter({ hasText: "Ad Break" }).first().dblclick();
    assert.equal((await playing).state.channel.id, "Ad Break");
    const guide = next(r => r.state.resumeLabel === "Guide");
    await page.keyboard.press("Escape");
    await guide;
    assert.deepEqual(control.attempts, [6, 7, 8]);
  });

  await t.test("the first digit fences the whole number and a stale same-channel phone key cannot remove the cause", async t => {
    const { page, startScreen, send, next, reply } = await screen(lineup, start, true);
    t.after(() => page.close());
    const control = await choiceServer(page);
    const deliver = Promise.withResolvers();
    await page.route("**/remote/events?*", async route => {
      const query = new URL(route.request().url()).searchParams;
      if (query.get("waitSeconds") === "0") return route.fulfill({ json: { events: [], nextSequence: 0, choiceRevision: control.revision } });
      if (query.get("after") !== "0") return;
      await deliver.promise;
      const event = { sequence: 1, type: "key", key: "ChannelNumber:1", choiceRevision: control.revision };
      await route.fulfill({ json: { events: [event], nextSequence: 1, choiceRevision: ++control.revision } });
    });
    await startScreen();
    const result = await send({ key: "ChannelNumber:1", channelId: "Ad Break" }, playingSaved);
    await page.keyboard.press("0");
    const consumed = page.waitForRequest("**/remote/events?after=1&*");
    deliver.resolve();
    await consumed;
    await page.keyboard.press("1");
    await page.clock.runFor(901);
    const heartbeat = next(() => true);
    await reply(null);
    assert.equal((await heartbeat).causedBy, result.ack.id);
    assert.deepEqual(control.attempts, []);
  });

  await t.test("keyboard Guide, Escape and immediate channel changes cancel an unfinished number", async t => {
    const schedule = structuredClone(lineup);
    schedule.occurrences.at(-1).media = { kind: "slate" };
    const { page, startScreen, next, reply } = await screen(schedule, start, true);
    t.after(() => page.close());
    await startScreen();
    await page.keyboard.press("1");
    await page.keyboard.press("g");
    await page.clock.runFor(901);
    const guide = next(() => true);
    await reply(null);
    assert.equal((await guide).state.state, "guide");
    const playing = next(playingSaved);
    await page.keyboard.press("1");
    await page.keyboard.press("PageUp");
    assert.equal((await playing).state.channel.id, "Forecast");
    await page.clock.runFor(901);
    const forecast = next(() => true);
    await reply(null);
    assert.equal((await forecast).state.channel.id, "Forecast");
    const back = next(r => r.state.resumeLabel === "Guide");
    await page.keyboard.press("1");
    await page.keyboard.press("Escape");
    await back;
    await page.clock.runFor(901);
    const after = next(() => true);
    await reply(null);
    assert.equal((await after).state.state, "guide");
    const typed = next(playingSaved);
    await page.keyboard.press("1");
    await page.clock.runFor(901);
    assert.equal((await typed).state.channel.id, "Ad Break");
  });

  await t.test("phone Enter, Escape and Backspace claim choices, unlike already fenced channel keys and signals", async t => {
    const { page, startScreen, next, send } = await screen();
    t.after(() => page.close());
    const control = await choiceServer(page);
    const keys = ["Enter", "Escape", "Enter", "Backspace", "ChannelNumber:1", "Guide"];
    const presses = keys.map(() => Promise.withResolvers());
    await page.route("**/remote/events?*", async route => {
      const query = new URL(route.request().url()).searchParams;
      const after = Number(query.get("after"));
      if (query.get("waitSeconds") === "0") return route.fulfill({ json: { events: [], nextSequence: 0, choiceRevision: control.revision } });
      if (!presses[after]) return;
      const key = await presses[after].promise;
      if (key === "Guide" || key === "ChannelNumber:1") control.revision++;
      await route.fulfill({ json: { choiceRevision: control.revision, nextSequence: after + 1,
        events: [{ sequence: after + 1, type: "key", key, choiceRevision: control.revision }] } });
    });
    await startScreen();
    for (const [index, key] of keys.entries()) {
      const settled = next(index % 2 ? r => r.state.resumeLabel === "Guide" : playingSaved);
      presses[index].resolve(key);
      await settled;
    }
    const mcp = await send({ key: "ChannelNumber:1", channelId: "Ad Break" }, playingSaved);
    assert.equal(mcp.causedBy, mcp.ack.id);
    assert.deepEqual(control.attempts, [6, 7, 8, 9]);
  });

  await t.test("a lineup error reports through exchange; Try again resumes without AbortSignal.any", async t => {
    const { page, next, reports } = await screen();
    t.after(() => page.close());
    await page.addInitScript(() => { delete AbortSignal.any; });
    await page.route("**/screen/resume", route => route.fulfill({ json: { channelId: "Ad Break", ledger: [] } }));
    await page.route("**/presentation", route => route.fulfill({ status: 503 }), { times: 1 });
    const error = next(r => r.state.state === "error");
    await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=screen#cuelight-token=test&cuelight-api=https://cue.test`);
    assert.equal((await error).state.lineupReady, false);
    const ready = next(r => r.state.state === "playing");
    await page.getByRole("button", { name: "Try again" }).click();
    const resumed = await ready;
    assert.equal(resumed.state.lineupReady, true);
    assert.equal(resumed.state.channel.id, "Ad Break");
    assert.ok(!reports.some(r => r.state.state === "guide"));
  });

  const savedChoice = (page, channel) => page.waitForResponse(r => r.url().endsWith("/screen/resume") &&
    r.request().method() === "PUT" && r.request().postDataJSON().channelId === channel && r.ok());
  async function interruptedScreen(t) {
    const session = await screen();
    const { page, startScreen, send } = session;
    t.after(() => page.close());
    await page.route("https://forecast.test/", route => route.fulfill({ contentType: "text/html", body: "Forecast" }));
    await startScreen();
    const saved = savedChoice(page, "Ad Break");
    const first = await send({ key: "ChannelNumber:1", channelId: "Ad Break" }, playingSaved);
    await saved;
    assert.equal(first.state.resumeLabel, "1 Ad Break");
    assert.equal(first.state.programId, "a");
    assert.equal(first.causedBy, first.ack.id);
    return session;
  }

  await t.test("Back to TV opens the saved channel's live cut, not the interrupted cut or its cause", async t => {
    const { restore } = await interruptedScreen(t);
    const resumed = await restore(undefined, start + 9000);
    assert.equal(resumed.state.channel.id, "Ad Break");
    assert.equal(resumed.state.programId, "b");
    assert.equal(resumed.state.program, "Second");
    assert.equal(resumed.state.mediaId, undefined);
    assert.equal(resumed.state.resumeLabel, "1 Ad Break");
    assert.equal(resumed.causedBy, undefined);
    assert.equal(resumed.ack, undefined);
  });

  await t.test("the signed channel 67 mailbox payload decodes, acknowledges the pinned UUID and confirms the cut", async t => {
    const channelId = "00000000-0000-4000-8000-000000000067";
    const schedule = structuredClone(lineup);
    schedule.channels.push({ ...channels[0], number: 67, id: channelId, name: "Signal 67" });
    schedule.occurrences.push({ ...lineup.occurrences[0], id: "show-67", channelId });
    const { page, startScreen, send } = await screen(schedule);
    t.after(() => page.close());
    await startScreen();
    const malformed = await send({ channel: 67 }, () => true);
    assert.equal(malformed.ack.result, "failed");
    assert.equal(malformed.causedBy, undefined);
    assert.equal(malformed.state.state, "guide");
    const requestId = crypto.randomUUID(), nodeId = crypto.randomUUID(), mediaId = crypto.randomUUID();
    const node = "Screen";
    const result = await controlGuide(async (op, args) => {
      assert.equal(op, "node_signal");
      assert.equal(args.type, "cable.tune.v1");
      assert.deepEqual(args.payload, { key: "ChannelNumber:67", channelId });
      const report = await send(args.payload, playingSaved, { type: args.type, id: args.requestId });
      assert.deepEqual(report.ack, { id: requestId, result: "accepted", status: { channelId } });
      assert.equal(report.causedBy, requestId);
      return { ...report, signalId: requestId, generation: 8, delivery: report.ack.result, nodeId, node, mediaId };
    }, { node, mediaId, key: "ChannelNumber:67", channelId }, requestId);
    assert.equal(result.confirmed, true);
    assert.equal(result.channel.id, channelId);
    assert.equal(result.programId, "show-67");
  });

  await t.test("a pinned tune ending an override confirms only playback caused by its own signal", async t => {
    const { restore } = await interruptedScreen(t);
    const node = "Room", nodeId = crypto.randomUUID(), mediaId = crypto.randomUUID(), requestId = crypto.randomUUID();
    const result = await controlGuide(async (op, args) => {
      assert.equal(op, "node_signal");
      assert.equal(args.ensureMediaId, mediaId);
      const actual = await restore({ id: args.requestId, type: args.type, payload: args.payload });
      return { ...actual, node, nodeId, mediaId, generation: 10, signalId: args.requestId, delivery: actual.ack.result };
    }, { node, mediaId, key: "ChannelNumber:2", channelId: "Forecast" }, requestId);
    assert.equal(result.confirmed, true);
    assert.equal(result.channel.id, "Forecast");
    assert.equal(result.mediaId, "site");
  });

  await t.test("a phone tune ending an override reaches the restored guide's mailbox once", async t => {
    const { page, restore, send } = await interruptedScreen(t);
    const type = "remote.tune.v1";
    const command = { type, payload: { key: "ChannelUp" }, id: crypto.randomUUID() };
    const saved = savedChoice(page, "Forecast");
    const up = await restore(command);
    await saved;
    assert.equal(up.state.resumeLabel, "2 Forecast");
    assert.equal(up.state.programId, "site");
    assert.equal(up.state.mediaId, "site");
    assert.equal(up.state.channel.id, "Forecast");
    assert.equal(up.causedBy, up.ack.id);
    assert.deepEqual(up.ack.status, { channelId: "Forecast" });
    const replay = await restore(command);
    assert.equal(replay.state.channel.id, "Forecast");
    assert.equal(replay.causedBy, up.ack.id);
    const dial = await send({ key: "ChannelNumber:001" }, r => r.state.state === "playing" && r.state.resumeLabel === "1 Ad Break", { type });
    assert.equal(dial.state.channel.id, "Ad Break");
    assert.equal(dial.causedBy, dial.ack.id);
    const guide = await send({ key: "Guide" }, r => r.state.state === "guide" && r.state.resumeLabel === "Guide", { type });
    assert.deepEqual(guide.ack.status, { guide: true });
  });

  await t.test("a schedule gap at boot clears the saved channel and stays on the guide", async t => {
    const schedule = structuredClone(lineup);
    schedule.occurrences[1].startsAt = at(12);
    const { page, startScreen, reports } = await screen(schedule, start + 9000);
    t.after(() => page.close());
    await page.route("**/screen/resume", route => route.fulfill({ json: { channelId: "Ad Break", ledger: [] } }), { times: 1 });
    const cleared = page.waitForRequest(r => r.url().endsWith("/screen/resume") && r.method() === "PUT");
    await startScreen();
    assert.equal((await cleared).postDataJSON().channelId, null);
    assert.equal(reports[0].state.state, "guide");
  });

  await t.test("a lost startup response reuses its ticket and cannot override a phone tune", async t => {
    const { page, startScreen, phone, next } = await screen(lineup, start, true);
    t.after(() => page.close());
    const boots = [];
    await page.route("**/screen/resume", route => {
      const request = route.request();
      if (request.method() === "PUT") return route.fulfill({ status: 204 });
      boots.push(request.postDataJSON().boot);
      if (boots.length === 1) return route.fulfill({ status: 503 });
      return route.fulfill({ json: { channelId: "Forecast", ledger: [] } });
    });
    await startScreen();
    const playing = next(r => r.state.state === "playing");
    phone.resolve("ChannelNumber:1");
    assert.equal((await playing).state.channel.id, "Ad Break");
    const save = page.waitForRequest(r => r.url().endsWith("/screen/resume") && r.method() === "PUT");
    await page.clock.fastForward(5100);
    const choice = (await save).postDataJSON();
    assert.ok(choice.boot > lastLegacySeq);
    assert.deepEqual(boots, [choice.boot, choice.boot]);
    assert.equal(choice.channelId, "Ad Break");
  });

  for (const [earlyPhone, payload] of [
    [false, { key: "ChannelDown" }],
    [true, { key: "ChannelDown" }],
    [true, { key: "ChannelNumber:1", channelId: "Ad Break" }],
    [true, { key: "Guide" }],
  ]) {
    await t.test(`a redelivered ${payload.key} waits for ${earlyPhone ? "delayed registration after a phone tune" : "a failed startup retry"}`, async t => {
      const schedule = structuredClone(lineup);
      schedule.occurrences.at(-1).media = { kind: "slate" };
      const { page, startScreen, phone, next, reply, reports } = await screen(schedule, start, true);
      t.after(() => page.close());
      const registration = Promise.withResolvers();
      const id = crypto.randomUUID();
      let attempts = 0;
      await page.route("**/screen/resume", async route => {
        if (route.request().method() === "PUT") return route.fulfill({ status: 204 });
        attempts++;
        if (earlyPhone) await registration.promise;
        else if (attempts === 1) return route.fulfill({ status: 503 });
        const channelId = payload.key === "Guide" ? null : "Ad Break";
        return route.fulfill({ json: { channelId, ledger: [{ id, result: "accepted", channelId, causal: true, at: start }] } });
      });
      if (earlyPhone) {
        const playing = next(r => r.state.state === "playing");
        await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=screen#cuelight-token=test&cuelight-api=https://cue.test`);
        await page.locator('[data-runtime-state="ready"]').waitFor();
        phone.resolve("ChannelNumber:2");
        assert.equal((await playing).state.channel.id, "Forecast");
      } else await startScreen();
      const pending = next(() => true);
      await reply({ id, generation: 8, type: "cable.tune.v1", payload, expiresAt: at(45) });
      await page.clock.runFor(700);
      assert.equal((await pending).ack, undefined, "no provisional tune or acknowledgement");
      const result = next(r => r.ack?.id === id && r.state.state === "playing");
      if (earlyPhone) registration.resolve();
      else await page.clock.fastForward(4400);
      const actual = await result;
      assert.equal(actual.ack.result, earlyPhone ? "ignored" : "accepted");
      assert.equal(actual.causedBy, earlyPhone ? undefined : id);
      assert.equal(actual.state.channel.id, earlyPhone ? "Forecast" : "Ad Break");
      assert.ok(!reports.some(r => r.state.channel && r.state.channel.id !== actual.state.channel.id));
    });
  }

  await t.test("a failed and expired receipt cannot undo a successful absolute tune during startup recovery", async t => {
    const { page, startScreen, send, reports, next, reply } = await screen(lineup, start, true);
    t.after(() => page.close());
    await page.route("**/screen/resume", route => route.fulfill({ json: { channelId: "Forecast", ledger: [] } }), { times: 1 });
    await page.route("**/screen/resume", route => route.fulfill({ status: 503 }), { times: 1 });
    await startScreen();
    const pending = next(() => true);
    await reply({ id: crypto.randomUUID(), generation: 8, type: "cable.tune.v1", payload: { key: "ChannelUp" }, expiresAt: at(45) });
    await page.clock.runFor(700);
    assert.equal((await pending).ack, undefined);
    const accepted = await send({ key: "ChannelNumber:1", channelId: "Ad Break" }, r => r.state.state === "playing");
    assert.equal(accepted.ack.result, "accepted");
    assert.equal((await send({ key: "ChannelNumber:2" }, () => true)).ack.result, "failed");
    assert.equal((await send({ key: "Guide" }, () => true, { expiresAt: at(0) })).ack.result, "ignored");
    const saved = page.waitForRequest(r => r.url().endsWith("/screen/resume") && r.method() === "PUT");
    await page.clock.fastForward(5100);
    const choice = (await saved).postDataJSON();
    assert.equal(choice.channelId, "Ad Break");
    assert.equal(choice.ledger.find(entry => entry.causal)?.id, accepted.ack.id);
    assert.ok(!reports.some(r => r.state.channel?.id === "Forecast"));
  });

  await t.test("a phone cancellation during registration survives a lost ack and another reboot", async t => {
    const schedule = structuredClone(lineup);
    schedule.occurrences.at(-1).media = { kind: "slate" };
    const { page, startScreen, phone, next, reply, send } = await screen(schedule, start, true);
    t.after(() => page.close());
    await page.route("**/screen/resume", route => route.fulfill({ status: 503 }), { times: 1 });
    await startScreen();
    const id = crypto.randomUUID();
    const payload = { key: "ChannelNumber:2", channelId: "Forecast" };
    const pending = next(() => true);
    await reply({ id, generation: 8, type: "cable.tune.v1", payload, expiresAt: at(45) });
    await page.clock.runFor(700);
    assert.equal((await pending).ack, undefined);
    const cancelled = next(r => r.ack?.id === id && r.state.state === "playing");
    phone.resolve("ChannelNumber:1");
    assert.equal((await cancelled).ack.result, "ignored");
    const saved = page.waitForResponse(r => r.url().endsWith("/screen/resume") && r.request().method() === "PUT");
    await page.clock.fastForward(4400);
    const choice = (await saved).request().postDataJSON();
    assert.equal(choice.channelId, "Ad Break");
    assert.deepEqual(choice.ledger.map(({ id, result, causal }) => ({ id, result, causal })), [{ id, result: "ignored", causal: false }]);
    // Leave the acknowledgement unanswered and launch another app document.
    await page.goto("about:blank");
    await page.unroute("**/remote/events?*");
    await page.route("**/remote/events?*", () => {});
    const resumed = next(r => r.state.state === "playing");
    await page.goto(`${server.resolvedUrls.local[0]}guide/?deployment=screen#cuelight-token=test&cuelight-api=https://cue.test`);
    assert.equal((await resumed).state.channel.id, "Ad Break");
    const replay = await send(payload, () => true, { id });
    assert.equal(replay.ack.result, "ignored");
    assert.equal(replay.causedBy, undefined);
    assert.equal(replay.state.channel.id, "Ad Break");
  });

  await t.test("the ledger preserves every outcome across later receipts and a cancelled listings read", async t => {
    const { page, startScreen, send, phone } = await screen();
    t.after(() => page.close());
    await startScreen();
    const accepted = await send({ key: "ChannelNumber:1", channelId: "Ad Break" }, playingSaved);
    const stale = await send({ key: "Guide" }, () => true, { generation: 7 });
    const expired = await send({ key: "ChannelDown" }, () => true, { expiresAt: at(0) });
    const failed = await send({ key: "ChannelNumber:2" }, () => true);
    const unsupported = await send({ key: "ChannelUp" }, () => true, { type: "other.v1" });
    await page.route("**/presentation", () => {});
    const blocked = page.waitForRequest("**/presentation");
    const id = crypto.randomUUID();
    const cancelled = send({ key: "ChannelNumber:15", channelId: "new" }, r => r.state.resumeLabel === "Guide", { id });
    await blocked;
    const saved = page.waitForRequest(r => r.url().endsWith("/screen/resume") && r.method() === "PUT" &&
      r.postDataJSON().channelId === null && r.postDataJSON().ledger.some(entry => entry.id === id));
    phone.resolve("Guide");
    assert.equal((await cancelled).ack.result, "ignored");
    const { ledger } = (await saved).postDataJSON();
    assert.deepEqual(ledger.map(entry => [entry.id, entry.result, entry.causal]), [
      [accepted.ack.id, "accepted", false], [stale.ack.id, "ignored", false], [expired.ack.id, "ignored", false],
      [failed.ack.id, "failed", false], [unsupported.ack.id, "unsupported", false], [id, "ignored", false],
    ]);
    assert.ok(ledger.every(entry => entry.at === start));
    const replay = await send({ key: "ChannelNumber:1", channelId: "Ad Break" }, () => true, { id: accepted.ack.id });
    assert.equal(replay.ack.result, "ignored");
    assert.equal(replay.state.state, "guide");
    const again = await send({ key: "ChannelNumber:15", channelId: "new" }, () => true, { id });
    assert.equal(again.ack.result, "ignored");
  });

  await t.test("a pending choice cannot become an override's return label before SQLite acknowledges it", async t => {
    const { page, send, next, reports } = await interruptedScreen(t);
    const pending = Promise.withResolvers();
    await page.route("**/screen/resume", async route => {
      if (route.request().postDataJSON().channelId === "Forecast") await pending.promise;
      await route.fallback();
    });
    const saving = page.waitForRequest(r => r.url().endsWith("/screen/resume") && r.postDataJSON().channelId === "Forecast");
    const playing = await send({ key: "ChannelNumber:2", channelId: "Forecast" }, r => r.state.state === "playing");
    await saving;
    assert.equal(playing.state.channel.id, "Forecast");
    assert.equal(playing.causedBy, playing.ack.id);
    assert.ok(!reports.some(r => r.state.resumeLabel === "2 Forecast"));
    const saved = next(r => r.state.resumeLabel === "2 Forecast");
    pending.resolve();
    const current = await saved;
    assert.equal(current.causedBy, playing.causedBy);
    assert.ok(current.seq > playing.seq);
  });

  await t.test("A → B → A does not reuse the first A's acknowledgement while the last save is pending", async t => {
    const { page, next, reports } = await interruptedScreen(t);
    const b = Promise.withResolvers(), a = Promise.withResolvers();
    let committed;
    await page.route("**/screen/resume", async route => {
      const { channelId } = route.request().postDataJSON();
      if (channelId === "Forecast") {
        committed = channelId;
        await b.promise; // SQLite changed; only the HTTP response is delayed.
      } else if (committed) {
        await a.promise;
        committed = channelId;
      }
      await route.fulfill({ status: 204 });
    });
    const savingB = page.waitForRequest(r => r.url().endsWith("/screen/resume") && r.postDataJSON().channelId === "Forecast");
    await page.keyboard.press("PageUp");
    await savingB;
    const startAt = reports.length;
    const playingA = next(r => r.state.state === "playing" && r.state.channel.id === "Ad Break");
    const savingA = page.waitForRequest(r => r.url().endsWith("/screen/resume") && r.postDataJSON().channelId === "Ad Break");
    await page.keyboard.press("PageDown");
    await Promise.all([savingA, playingA]);
    b.resolve();
    assert.equal(committed, "Forecast");
    assert.ok(!reports.slice(startAt).some(r => r.state.resumeLabel === "1 Ad Break"));
    const saved = next(r => r.state.resumeLabel === "1 Ad Break");
    a.resolve();
    await saved;
    assert.equal(committed, "Ad Break");
  });

  await t.test("a rejected save is surfaced without blocking tuning", async t => {
    const { page, startScreen, send } = await screen();
    t.after(() => page.close());
    await startScreen();
    await page.route("**/screen/resume", route => route.fulfill({ status: 409 }));
    const warning = page.waitForEvent("console", message => message.type() === "warning" && message.text().includes("409"));
    const unsaved = await send({ key: "ChannelNumber:1", channelId: "Ad Break" },
      r => r.state.state === "playing" && r.state.resumeLabel === undefined);
    assert.equal(unsaved.causedBy, unsaved.ack.id);
    await warning;
    assert.equal((await send({ key: "Guide" }, () => true)).state.state, "guide");
  });

  await t.test("a phone command supersedes a named tune waiting for listings", async () => {
    const { page, startScreen, send, phone } = await screen();
    await startScreen();
    await page.route("**/presentation", () => {});
    const blocked = page.waitForRequest("**/presentation");
    const stale = send({ key: "ChannelNumber:15", channelId: "new" }, () => true);
    const request = await blocked;
    const cancelled = page.waitForEvent("requestfailed", event => event === request);
    phone.resolve("Guide");
    await cancelled;
    const result = await stale;
    assert.equal(result.ack.result, "ignored");
    assert.equal(result.state.state, "guide");
    assert.equal(result.causedBy, undefined);
    await page.close();
  });

  await t.test("a stalled listings refresh fails only the new tune, not the playing channel", async () => {
    const { page, startScreen, send } = await screen();
    await startScreen();
    await send({ key: "ChannelNumber:1", channelId: "Ad Break" }, playingSaved);
    let reads = 0;
    await page.route("**/presentation", () => { reads++; });
    const result = await send({ key: "ChannelNumber:15", channelId: "new" }, () => true);
    assert.equal(reads, 1);
    assert.equal(result.ack.result, "failed");
    assert.equal(result.causedBy, undefined);
    assert.equal(result.state.state, "playing");
    assert.equal(result.state.channel.id, "Ad Break");
    await page.close();
  });

  await t.test("an open guide keeps tuning after the Cable server rolls back", async () => {
    const { page, startScreen, reports } = await screen();
    await startScreen();
    const legacy = [];
    await page.route("**/signals:sequence", route => route.fulfill({ status: 404 }));
    await page.route("**/remote/tuning", route => {
      const report = route.request().postDataJSON();
      legacy.push(report);
      if (!report.ack && report.state === "playing") {
        return route.fulfill({ json: { command: { id: "rollback", key: "Guide", expiresAt: at(45) } } });
      }
    });
    const back = page.waitForRequest(r => r.url().endsWith("/remote/tuning") && r.postDataJSON().ack === "rollback");
    await page.keyboard.press("Enter");
    assert.equal((await back).postDataJSON().state, "guide");
    assert.equal(legacy.find(r => r.state === "playing").channel.id, "Ad Break");
    assert.equal(reports.length, 1, "no modern exchange after sequence discovery returns 404");
    await page.close();
  });

  await t.test("stream retries back off under the same tune and stop when Guide supersedes it", async () => {
    const schedule = structuredClone(lineup);
    Object.assign(schedule.occurrences[0], {
      endsAt: at(30), hasThumbnail: false, media: { kind: "image", mediaId: "still", mime: "image/png" },
    });
    schedule.occurrences.splice(1, 1);
    const { page, startScreen, send, next, reports } = await screen(schedule, start, true);
    // Use the early end of the jitter window. A fixed one-second retry
    // would miss the first check; a constant short delay would fire twice.
    await page.addInitScript(() => { Math.random = () => 0.1; });
    let requests = 0;
    await page.route("**/still/content?*", route => {
      requests++;
      return route.fulfill({ status: 502 });
    });
    await startScreen();
    const first = await send({ key: "ChannelNumber:1", channelId: "Ad Break" }, r => r.state.state === "error");
    const retry = next(r => r.state.state === "error");
    await page.clock.fastForward(900);
    assert.equal((await retry).causedBy, first.ack.id);
    await page.clock.fastForward(1200);
    assert.equal(requests, 2);
    const guide = await send({ key: "Guide" }, r => r.state.state === "guide");
    await page.clock.fastForward(10_000);
    assert.equal(requests, 2);
    assert.equal(reports.at(-1).causedBy, guide.ack.id);
    await page.close();
  });

  await t.test("steps wrap both ways, re-delivery cannot step twice and local input clears the cause", async () => {
    const { page, startScreen, send, next, reports, reply } = await screen();
    await page.route("https://forecast.test/", route => route.fulfill({ contentType: "text/html", body: "Forecast" }));
    await startScreen();
    const first = await send({ key: "ChannelNumber:2", channelId: "Forecast" }, playingSaved);
    assert.equal(first.state.program, "Local weather");
    const up = await send({ key: "ChannelUp" }, playingSaved);
    assert.equal(up.state.channel.number, 1);
    assert.equal(up.ack.status.channelId, "Ad Break");
    assert.equal(up.causedBy, up.ack.id);
    const heartbeat = next(r => r.ack?.id === up.ack.id);
    await reply({ id: up.ack.id, generation: 8, expiresAt: at(45), type: "cable.tune.v1", payload: { key: "ChannelUp" } });
    await heartbeat;
    assert.deepEqual(reports.at(-1), up);
    const down = await send({ key: "ChannelDown" }, playingSaved);
    assert.equal(down.state.channel.number, 2);
    assert.equal(down.ack.status.channelId, "Forecast");
    assert.ok(down.seq > up.seq);
    const guide = await send({ key: "Guide" }, r => r.state.state === "guide" && r.state.resumeLabel === "Guide");
    assert.equal(guide.causedBy, guide.ack.id);
    assert.deepEqual(guide.ack.status, { guide: true });
    const local = next(r => !r.causedBy && r.seq > guide.seq);
    await page.keyboard.press("g");
    await local;
    assert.equal(reports.at(-1).state.state, "guide");
    await page.close();
  });

  await t.test("rejects stale, expired, mismatched and unsupported signals without executing keys", async () => {
    const { page, startScreen, send } = await screen();
    await startScreen();
    for (const [payload, overrides, result] of [
      [{ key: "ChannelUp" }, { expiresAt: at(0) }, "ignored"],
      [{ key: "ChannelUp" }, { generation: 7 }, "ignored"],
      [{ key: "ChannelUp" }, { type: "slides.next" }, "unsupported"],
      [{ key: "ChannelNumber:1", channelId: "Forecast" }, {}, "failed"],
      [{ key: "ChannelNumber:1" }, {}, "failed"],
      [{ key: "ChannelNumber:1", channelId: "Ad Break" }, { type: "remote.tune.v1" }, "failed"],
      [{ key: "Enter" }, { type: "remote.tune.v1" }, "failed"],
      [{ key: "ChannelUp" }, { type: "remote.tune.v1", generation: 7 }, "ignored"],
      [{ key: "ChannelUp", extra: true }, {}, "failed"],
    ]) {
      const body = await send(payload, () => true, overrides);
      assert.equal(body.ack.result, result);
      assert.equal(body.state.state, "guide");
      assert.equal(body.causedBy, undefined);
    }
    await page.close();
  });

  await t.test("a phone tune to the same opening channel permanently removes causality; bounds UTF-8 titles", async () => {
    const schedule = structuredClone(lineup);
    schedule.channels[1].name = "界".repeat(500);
    schedule.occurrences.at(-1).title = "界".repeat(682) + "𠮷".repeat(500);
    const { page, startScreen, send, next, phone, reports } = await screen(schedule);
    const load = Promise.withResolvers();
    await page.route("https://forecast.test/", async route => {
      await load.promise;
      await route.fulfill({ contentType: "text/html", body: "Forecast" });
    });
    await startScreen();
    const opening = await send({ key: "ChannelUp" }, r => r.state.state === "opening");
    assert.equal(opening.causedBy, opening.ack.id);
    assert.equal(opening.ack.status.channelId, "Forecast");
    const local = next(r => !r.causedBy && r.state.state === "opening");
    phone.resolve("ChannelNumber:2");
    await local;
    const played = next(r => r.state.state === "playing");
    load.resolve();
    await played;
    const actual = reports.at(-1);
    assert.equal(actual.causedBy, undefined);
    assert.equal(actual.state.channel.id, "Forecast");
    assert.equal(actual.state.channel.name, "界".repeat(170));
    assert.equal(actual.state.program, "界".repeat(682));
    await page.close();
  });

  await t.test("the default bar expires after four seconds and stays gone across the next ad", async () => {
    const page = await open();
    const transition = page.locator(".tune-transition"), bar = page.locator(".tune-banner");
    assert.equal(await transition.isVisible(), false);
    assert.match(await bar.innerText(), /First/);
    await page.clock.fastForward(4100);
    assert.equal(await bar.isVisible(), false);
    await page.clock.fastForward(2000);
    await page.locator(".cable-station-slate", { hasText: "Second" }).waitFor();
    await page.locator('[data-runtime-state="player-ready"]').waitFor();
    assert.equal(await transition.isVisible(), false);
    assert.equal(await bar.isVisible(), false);
    await page.close();
  });

  await t.test("holds station art until iframe load", async () => {
    const page = await open("&banner=off");
    const load = Promise.withResolvers();
    await page.route("https://forecast.test/", async route => {
      await load.promise;
      await route.fulfill({ contentType: "text/html", body: "<h1>Weather</h1>" });
    });
    await page.keyboard.press("PageUp");
    await page.clock.runFor(100);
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
      await page.clock.runFor(100);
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
    await page.clock.runFor(100);
    await page.locator('[data-runtime-state="player-ready"] .player-web').waitFor();
    await page.clock.runFor(600);
    assert.deepEqual(await page.locator(".player-web").boundingBox(), { x: 0, y: 0, width: 1920, height: 1080 });
    await page.setViewportSize({ width: 540, height: 960 });
    // Advancing the JS clock doesn't deliver ResizeObserver or composite
    // the resized cross-origin frame. Wait for both portrait filters and
    // a stable picture before sampling the margins.
    await page.locator("#cable-edge-top").waitFor({ state: "attached" });
    await page.locator("#cable-edge-bottom").waitFor({ state: "attached" });
    const forecast = page.frame({ url: site.url });
    await forecast.waitForFunction(() => innerWidth === 540 && Math.abs(innerHeight - 304) <= 1);
    await (await forecast.locator("html").elementHandle()).waitForElementState("stable");
    const [above, center, below] = await pixels(page, [270, 295], [270, 480], [270, 665]);
    assert.deepEqual(center, [0, 0, 255]);
    for (const color of [above, below]) assert.ok(color[2] > 80 && color[2] < 200, `Expected dimmed blue, got ${color}`);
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
    await page.clock.runFor(100);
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
    await page.clock.runFor(100);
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
