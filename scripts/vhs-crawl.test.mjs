import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

test("VHS keeps its place across a programme boundary and picks up new titles at the seam", async (t) => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, timezoneId: "UTC" });
  // The editor preview has six channels with hourly changes. Move its clock
  // independently of the compositor so both sides of the seam are measurable.
  await page.clock.install({ time: new Date("2026-01-01T11:59:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T11:59:58Z"));
  await page.goto(`${server.resolvedUrls.local[0]}guide/?thumbnail&skin=vhs`);
  const track = page.locator(".vhs-crawl-track");
  await track.waitFor();
  await page.evaluate(() => document.fonts.ready);
  const sample = fraction => track.evaluate((element, fraction) => {
    const animation = element.getAnimations()[0];
    animation.pause();
    animation.currentTime = animation.effect.getTiming().duration * fraction;
    const [first, second] = element.children;
    return {
      x: first.getBoundingClientRect().left,
      copyX: second.getBoundingClientRect().left,
      titleX: first.children[1].getBoundingClientRect().left,
      title: first.querySelector("em").textContent,
      copy: second.querySelector("em").textContent,
    };
  }, fraction);
  const start = await sample(0);
  const halfway = await sample(0.5);
  assert.ok(halfway.x < start.x);
  await page.clock.runFor(3000);
  await page.locator(".vhs-now-text h1").getByText(start.title, { exact: true }).waitFor({ timeout: 3000 });
  assert.deepEqual(await sample(0.5), halfway);
  const end = await sample(0.999999);
  assert.ok(Math.abs(end.copyX - start.x) < 0.05);
  assert.equal(end.copy, start.title);
  // A seek on a paused animation need not dispatch animationiteration.
  await page.clock.resume();
  await track.evaluate(async element => {
    const animation = element.getAnimations()[0];
    await animation.ready;
    const seam = new Promise(resolve => element.addEventListener("animationiteration", () => resolve(), { once: true }));
    animation.play();
    await seam;
  }, undefined, { timeout: 3000 });
  await track.locator("div:first-child > span:first-child > em", { hasText: start.title })
    .waitFor({ state: "hidden", timeout: 3000 });
  const wrapped = await sample(1);
  assert.equal(wrapped.x, start.x);
  assert.notEqual(wrapped.title, start.title);
  assert.equal(wrapped.copy, wrapped.title);
});
