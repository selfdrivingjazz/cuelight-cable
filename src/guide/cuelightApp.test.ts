import { describe, expect, it, vi } from "vitest";
import { AppAuthError, CableServerSource, CuelightApp, GuideLinkError, mediaSources, readGuideSession } from "./cuelightApp";
import { loadPresentation, presentationFixture } from "./presentation";
import { globalRemoteAction } from "./remoteActions";
import { runtimeReducer, initialRuntimeState } from "./state";

function fakeHistory() {
  const calls: string[] = [];
  return { calls, state: { key: "x" }, replaceState(_data: unknown, _unused: string, url?: string | URL | null) { calls.push(String(url)); } };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("guide session", () => {
  it("reads the deployment and Cuelight app access, then strips the fragment", () => {
    const history = fakeHistory();
    const session = readGuideSession({ origin: "https://cable.example:8471", pathname: "/guide/", search: "?deployment=dep-1", hash: "#cuelight-token=abc%2Bdef&cuelight-api=https%3A%2F%2Fcue.example%3A8454%2Fapi%2Fv1" }, history);
    expect(session.deploymentId).toBe("dep-1");
    expect([session.app?.token, session.app?.api]).toEqual(["abc+def", "https://cable.example:8471/api/v1"]);
    expect(session.app?.mediaUrl("clip", "content")).toBe("https://cable.example:8471/api/v1/app/media/clip/content?access_token=abc%2Bdef");
    expect(history.calls).toEqual(["/guide/?deployment=dep-1"]);
  });

  it("falls back to preview mode without both fragment values and still strips the fragment", () => {
    const history = fakeHistory();
    const location = { origin: "https://cable.example", pathname: "/guide/", search: "?deployment=dep-1" };
    expect(readGuideSession({ ...location, hash: "#cuelight-token=abc" }, history).app).toBeUndefined();
    expect(history.calls).toEqual(["/guide/?deployment=dep-1"]);
    expect(readGuideSession({ ...location, hash: "" }, fakeHistory()).app).toBeUndefined();
  });

  it("rejects links without a deployment", () => {
    expect(() => readGuideSession({ origin: "https://cable.example", pathname: "/guide/", search: "", hash: "#cuelight-token=abc&cuelight-api=x" }, fakeHistory())).toThrow(GuideLinkError);
  });
});

describe("app token renewal", () => {
  it("renews with the current token and adopts the successor", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const expiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    const app = new CuelightApp("old", "https://cue.example/api/v1", async (input, init) => {
      requests.push({ url: String(input), init });
      return json({ token: "new", expiresAt, apiUrl: "https://cue.example/api/v1" });
    });
    expect(app.renewDelay()).toBe(60 * 60_000);
    await app.renew();
    expect(requests[0]?.url).toBe("https://cue.example/api/v1/app/token:renew");
    expect(requests[0]?.init).toMatchObject({ method: "POST", headers: { Authorization: "Bearer old" } });
    expect(app.token).toBe("new");
    expect(app.mediaUrl("m", "content")).toContain("access_token=new");
    expect(app.renewDelay(Date.parse(expiresAt) - 60 * 60_000)).toBe(50 * 60_000);
    expect(app.renewDelay(Date.parse(expiresAt))).toBe(0);
  });

  it("treats a rejected renewal as lost access but keeps the token after a transient failure", async () => {
    const rejected = new CuelightApp("old", "https://cue.example/api/v1", async () => new Response(null, { status: 401 }));
    await expect(rejected.renew()).rejects.toBeInstanceOf(AppAuthError);
    expect(rejected.error).toBeInstanceOf(AppAuthError);
    const flaky = new CuelightApp("old", "https://cue.example/api/v1", async () => new Response(null, { status: 503 }));
    await expect(flaky.renew()).rejects.not.toBeInstanceOf(AppAuthError);
    expect([flaky.error, flaky.token]).toEqual([undefined, "old"]);
  });
});

describe("media sources", () => {
  const media = presentationFixture.occurrences[0]!.media;

  it("plays from the Cuelight app API with the token as access_token", () => {
    const app = new CuelightApp("tok en", "https://cue.example/api/v1/");
    const sources = mediaSources(app, media, "b".repeat(64));
    const content = new URL(sources.src!);
    expect(content.pathname).toBe("/api/v1/app/media/media-signal-sea/content");
    expect(Object.fromEntries(content.searchParams)).toEqual({ access_token: "tok en", v: "b".repeat(64) });
    const poster = new URL(sources.poster!);
    expect(poster.pathname).toBe("/api/v1/app/media/media-signal-sea/thumbnail");
    expect(Object.fromEntries(poster.searchParams)).toEqual({ access_token: "tok en" });
  });

  it("shows only the Cable server thumbnail in preview mode or after the token was rejected", () => {
    expect(mediaSources(undefined, media)).toEqual({ poster: "/api/media/media-signal-sea/thumbnail" });
    const app = new CuelightApp("expired", "https://cue.example/api/v1");
    app.reject();
    expect(mediaSources(app, media).src).toBeUndefined();
  });

  it("frames web pages at their own URL with or without an app token", () => {
    const web = { kind: "web" as const, mediaId: "turf", url: "https://turf.example:8465/?seed=3" };
    expect(mediaSources(undefined, web)).toEqual({ src: web.url, poster: "/api/media/turf/thumbnail" });
    expect(mediaSources(new CuelightApp("tok", "https://cue.example/api/v1"), web)).toEqual({ src: web.url, poster: "https://cue.example/api/v1/app/media/turf/thumbnail?access_token=tok" });
  });

  it("rejects web media that is not an http(s) page", async () => {
    const occurrence = presentationFixture.occurrences[0]!;
    const withMedia = (url: string) => ({ ...presentationFixture, occurrences: [{ ...occurrence, media: { kind: "web", mediaId: "page", url } }] });
    await expect(loadPresentation({ read: async () => withMedia("https://turf.example/") })).resolves.toBeDefined();
    await expect(loadPresentation({ read: async () => withMedia("javascript:alert(1)") })).rejects.toThrow("invalid presentation");
  });
});

describe("Cable server presentation source", () => {
  it("keeps receiving after 20 seconds but aborts a silent body", async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    let stream: ReadableStreamDefaultController<Uint8Array>;
    const source = new CableServerSource("dep", async (_, init) => new Response(new ReadableStream({
      start(controller) {
        stream = controller;
        init!.signal!.addEventListener("abort", () => controller.error(new Error("stalled")));
      },
    })));
    const read = loadPresentation(source);
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(12_000);
      stream!.enqueue(new TextEncoder().encode(" "));
    }
    stream!.enqueue(new TextEncoder().encode(JSON.stringify(presentationFixture)));
    stream!.close();
    expect((await read).revision).toEqual(presentationFixture.revision);
    const stalled = expect(loadPresentation(source)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(20_001);
    await stalled;
    const trickle = expect(loadPresentation(source)).rejects.toThrow();
    for (let i = 0; i < 9; i++) {
      await vi.advanceTimersByTimeAsync(19_000);
      stream!.enqueue(new Uint8Array([32]));
    }
    await vi.advanceTimersByTimeAsync(9000);
    await trickle;
  });
  it("keeps the live mode and validator on invalid, stale and nearly expired 200s", async ({ onTestFinished }) => {
    const { occurrences, blocks, ...settings } = presentationFixture;
    const now = Date.parse(settings.revision.generatedAt);
    vi.useFakeTimers({ now });
    onTestFinished(() => { vi.useRealTimers(); });
    const wire = { ...settings, slices: [{ id: "a", data: { blocks, beds: [], occurrences } }] };
    const headers = { "X-Cable-Live": "1", "X-Cable-Until": new Date(now + 600_000).toISOString(), ETag: '"live"' };
    const replies = [
      Response.json(wire, { headers }),
      Response.json({}, { headers: { ETag: '"bad"' } }),
      Response.json({ ...wire, revision: { ...wire.revision, generatedAt: new Date(now - 1).toISOString() } }),
      Response.json(wire, { headers: { ...headers, "X-Cable-Until": new Date(now + 30_000).toISOString() } }),
      new Response(null, { status: 304, headers: { ...headers, "X-Cable-Until": new Date(now + 900_000).toISOString(),
        "X-Cable-Generated-At": new Date(now + 300_000).toISOString() } }),
      new Response(null, { status: 304 }),
    ];
    const requests: Headers[] = [];
    const source = new CableServerSource("dep", async (_, init) => {
      requests.push(new Headers(init?.headers));
      return replies.shift()!;
    });
    const first = await loadPresentation(source);
    for (let i = 0; i < 3; i++) await expect(loadPresentation(source)).rejects.toThrow("invalid presentation");
    expect(await loadPresentation(source)).toBe(first);
    expect(source.until).toBe(now + 900_000);
    // A rollback can omit the headers after a prior 304 advanced the clock.
    expect(await loadPresentation(source)).toBe(first);
    expect(source.generatedAt).toBe(now + 300_000);
    expect(source.until).toBe(now + 900_000);
    expect(source.liveOnly).toBe(true);
    for (const request of requests.slice(1)) {
      expect(request.get("X-Cable-Live")).toBe("1");
      expect(request.get("If-None-Match")).toBe('"live"');
    }
  });
  it("retains only complete windows, with shared beds and no stale cuts after a failed delta", async () => {
    const { occurrences, blocks, ...head } = presentationFixture;
    const bed = { policy: "mix", startsAt: occurrences[0]!.startsAt, tracks: [{ mediaId: "audio", durationSeconds: 300 }], level: 0.5 };
    const part = { id: "a", data: { blocks, beds: [bed], occurrences: occurrences.map(cut => ({ ...cut, audioBed: 0 })) } };
    const obsolete = { id: "b", data: { blocks: [], beds: [], occurrences: [{ ...occurrences[0], id: "removed" }] } };
    const replies = [
      Response.json({ ...head, slices: [part, obsolete] }, { headers: { ETag: '"first"' } }),
      new Response(null, { status: 304 }),
      Response.json({ ...head, slices: [{ id: "missing" }] }, { headers: { ETag: '"broken"' } }),
      Response.json({ ...head, slices: [{ id: "a" }, { ...part, id: "bad", data: { ...part.data, beds: [] } }] }),
      Response.json({ ...head, slices: [{ id: "a" }] }, { headers: { ETag: '"last"' } }),
    ];
    const source = new CableServerSource("dep", async (_, init) => {
      if (replies.length < 5) expect(new Headers(init?.headers).get("If-None-Match")).toBe('"first"');
      return replies.shift()!;
    });
    const first = await loadPresentation(source);
    expect(first.occurrences[0]?.audioBed).toEqual(bed);
    expect(first.occurrences[1]?.audioBed).toBe(first.occurrences[0]?.audioBed);
    expect(await loadPresentation(source)).toBe(first);
    await expect(loadPresentation(source)).rejects.toThrow("invalid presentation");
    await expect(loadPresentation(source)).rejects.toThrow("invalid presentation");
    const final = await loadPresentation(source);
    expect(final.occurrences[0]).toBe(first.occurrences[0]);
    expect(final.occurrences.map(item => item.id)).toEqual(occurrences.map(item => item.id));
  });
  it("reads the deployment's live presentation", async () => {
    let url = "";
    const source = new CableServerSource("dep 1", async (input) => {
      url = String(input);
      return json(presentationFixture);
    });
    const presentation = await loadPresentation(source);
    expect(url).toBe("/api/deployments/dep%201/presentation");
    expect(presentation.occurrences[0]?.media).toMatchObject({ kind: "video", mediaId: "media-signal-sea" });
  });

  it("reports a deleted deployment as a broken link and other failures as retryable", async () => {
    await expect(loadPresentation(new CableServerSource("gone", async () => json({ error: "not found" }, 404)))).rejects.toBeInstanceOf(GuideLinkError);
    const transient = loadPresentation(new CableServerSource("dep", async () => json({ error: "bad gateway" }, 502)));
    await expect(transient).rejects.toThrow("HTTP 502");
    await expect(transient).rejects.not.toBeInstanceOf(GuideLinkError);
  });
});

describe("screen exchanges", () => {
  it("does not apply a delayed local choice after a newer signal or revive it on an older phone poll", async () => {
    const claim = Promise.withResolvers<Response>();
    const attempts: unknown[] = [];
    const app = new CuelightApp("tok", "https://cue.example/api/v1", async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/choice")) {
        attempts.push(JSON.parse(String(init?.body)));
        return claim.promise;
      }
      if (path.endsWith("/signals:exchange")) return json({ choiceRevision: 4, signal: null });
      return json({ choiceRevision: 2, events: [] });
    });
    const signal = new AbortController().signal;
    await app.remoteEvents(0, 0, signal);
    const pending = app.claimChoice();
    await app.exchange({ waitSeconds: 10 }, { state: "guide" }, signal);
    await app.remoteEvents(0, 25, signal);
    claim.resolve(json({ choiceRevision: 3 }));
    expect(await pending).toBe(false);
    expect(await app.claimChoice(3)).toBe(false);
    expect(attempts).toEqual([{ expectedChoiceRevision: 2 }]);
  });

  it("does not downgrade after a rejected or failed exchange", async () => {
    for (const status of [401, 403, 409, 429, 503]) {
      const paths: string[] = [];
      const app = new CuelightApp("tok", "https://cue.example/api/v1", async input => {
        paths.push(new URL(String(input)).pathname);
        return json({}, status);
      });
      await expect(app.exchange({ waitSeconds: 10 }, { state: "guide" }, new AbortController().signal)).rejects.toThrow();
      expect(paths).toEqual(["/api/v1/app/signals:exchange"]);
      expect(Boolean(app.error)).toBe(status === 401 || status === 403);
    }
  });

  it.each([404, 405])("polls only the old guide protocol when Cable lacks sequence discovery (%i)", async status => {
    const paths: string[] = [];
    const legacy = { state: "guide" } as const;
    const app = new CuelightApp("tok", "https://cue.example/api/v1", async (input, init) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      if (path.endsWith("/signals:sequence")) return json({}, status);
      expect(JSON.parse(String(init?.body))).toEqual(legacy);
      return json({ command: { id: "old", key: "ChannelDown", expiresAt: new Date(Date.now() + 45_000).toISOString() } });
    });
    const ack = { id: crypto.randomUUID(), result: "accepted" } as const;
    const command = await app.exchange({ waitSeconds: 10, state: legacy, ack, causedBy: ack.id }, legacy, new AbortController().signal);
    expect(command).toMatchObject({ id: "old", legacy: true, payload: { key: "ChannelDown" } });
    expect(paths).toEqual(["/api/v1/app/signals:sequence", "/api/v1/app/remote/tuning"]);
  });

  it("keeps a command received during the switch bound to the new mailbox", async () => {
    const id = crypto.randomUUID(), expiresAt = new Date(Date.now() + 45_000).toISOString();
    const app = new CuelightApp("tok", "https://cue.example/api/v1", async input =>
      String(input).endsWith("/signals:exchange") ? json({}, 405) :
        json({ command: { id: `sig:${id}`, key: "ChannelUp", expiresAt } }));
    const cmd = await app.exchange({ waitSeconds: 10 }, { state: "guide" }, new AbortController().signal);
    expect(cmd).toMatchObject({ id, legacy: false, type: "cable.tune.v1", payload: { key: "ChannelUp" } });
  });
});

describe("remote events", () => {
  it("long-polls the Cuelight app API and maps the page", async () => {
    let url = "";
    let init: RequestInit | undefined;
    const app = new CuelightApp("tok", "https://cue.example/api/v1", async (input, requestInit) => {
      url = String(input);
      init = requestInit;
      return json({ events: [
        { sequence: 5, type: "control", revision: "fixture-revision", controlId: "door", value: "east" },
        { sequence: 6, type: "key", key: "Guide" },
      ], nextSequence: 6, remote: { url: "https://cue.example/r/2", showQr: true, expiresAt: new Date().toISOString() } });
    });
    const page = await app.remoteEvents(4, 25, new AbortController().signal);
    expect(url).toBe("https://cue.example/api/v1/app/remote/events?after=4&waitSeconds=25&tuning=1");
    expect(init).toMatchObject({ credentials: "omit", cache: "no-store", headers: { Authorization: "Bearer tok" } });
    expect(page.next).toBe(6);
    expect(page.events[0]).toEqual({ sequence: 5, type: "control", revision: "fixture-revision", controlId: "door", value: "east" });
    expect(page.events[1]?.key).toBe("Guide");
    expect(page.remote?.url).toBe("https://cue.example/r/2");
  });

  it("treats a rejected app token as lost access", async () => {
    const app = new CuelightApp("expired", "https://cue.example/api/v1", async () => new Response(null, { status: 401 }));
    await expect(app.remoteEvents(0, 0, new AbortController().signal)).rejects.toBeInstanceOf(AppAuthError);
    expect(app.error).toBeInstanceOf(AppAuthError);
  });

  it("maps remote keys to guide actions", () => {
    const now = Date.parse(presentationFixture.occurrences[0]!.startsAt) + 1;
    const live = { ...presentationFixture, occurrences: presentationFixture.occurrences.map((occurrence) => ({ ...occurrence, startsAt: new Date(now - 1).toISOString(), endsAt: new Date(now + 60_000).toISOString() })) };
    const ready = runtimeReducer(initialRuntimeState, { type: "SYNC_REVISION", presentation: live });
    expect(globalRemoteAction(live, ready, "Guide", now)).toEqual({ type: "guide" });
    expect(globalRemoteAction(live, ready, "ChannelNumber:2", now)).toMatchObject({ type: "tune", occurrence: { channelId: "channel-2" } });
    expect(globalRemoteAction(live, ready, "ChannelDown", now)).toMatchObject({ type: "tune", occurrence: { channelId: "channel-2" } });
    const reversed = { ...live, occurrences: [...live.occurrences].reverse() };
    for (const key of ["ChannelUp", "ChannelDown"]) {
      expect(globalRemoteAction(reversed, ready, key, now)).toMatchObject({ type: "tune", occurrence: { channelId: "channel-2" } });
    }
    const playing = runtimeReducer(ready, { type: "TUNE_LIVE", occurrence: live.occurrences[1]! });
    expect(globalRemoteAction(live, playing, "ChannelDown", now)).toMatchObject({ type: "tune", occurrence: { channelId: "channel-1" } });
    expect(globalRemoteAction(live, ready, "ChannelNumber:2", now + 120_000)).toEqual({ type: "off-air" });
    expect(globalRemoteAction(live, ready, "ArrowDown", now)).toBeUndefined();
    expect(globalRemoteAction(live, ready, "ChannelNumber:9", now)).toBeUndefined();
  });
});
