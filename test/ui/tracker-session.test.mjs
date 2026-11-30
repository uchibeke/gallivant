import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";
import { bindPlanOperator } from "../../lib/operator_intent.mjs";
import { fixture } from "./fixture.mjs";

let browser;
before(async () => { browser = await chromium.launch({ timeout: 15000 }); }, { timeout: 20000 });
after(async () => { await browser?.close(); });

for (const base of ["", "/gallivant"]) test(`persistent login sign-out is keyboard operable and recoverable ${base ? "mounted/mobile" : "standalone/desktop"}`, { timeout: 30000 }, async t => {
  const world = await fixture({ empty: true }); t.after(() => world.close());
  let active = true;
  const session = { kind: "browser", expiresAt: Date.now() + 30 * 86400000 };
  const operator = bindPlanOperator(world.state.file, () => ({ principal: "fixture", tenant: "local", grant: () => "fixture-grant",
    isolation: { registry: world.state.file, qualified: true, workerExcluded: true, launchDigest: "e".repeat(64), expiresAt: Date.now() + 60000 } }));
  world.ctx.planOperatorForRequest = () => active ? operator : undefined;
  world.ctx.localPlans = { enabled: true, refresh: async () => {}, sessionForRequest: () => active ? session : null,
    revokeRequestSession: () => { active = false; return true; } };
  const context = await browser.newContext({ viewport: { width: base ? 360 : 1280, height: 900 }, reducedMotion: "reduce" });
  t.after(() => context.close());
  const page = await context.newPage(), errors = [], posts = [];
  page.on("pageerror", error => errors.push(error.message)); page.setDefaultTimeout(5000);
  await page.clock.install();
  await page.goto(world.origin + base + "/tasks?theme=" + (base ? "light" : "dark"));
  await page.locator("#tracker-session-menu summary").click();
  const signout = page.getByRole("button", { name: "Sign out of Gallivant", exact: true });
  await signout.waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await page.locator(".brand span").evaluate(node => { const range = document.createRange(); range.selectNodeContents(node); return range.getClientRects().length; }), 1);
  const check = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  assert.deepEqual(check.violations.map(item => item.id), []);
  let fail = true;
  await page.route("**/api/session/logout", route => {
    posts.push(route.request().postDataJSON());
    assert.ok(route.request().headers()["x-gallivant-token"]);
    if (fail) { fail = false; return route.fulfill({ status: 503, body: "fixture outage" }); }
    return route.continue();
  });
  await signout.focus(); await page.keyboard.press("Enter");
  await page.getByRole("status").filter({ hasText: "Sign-out failed. Reload and try again." }).waitFor();
  assert.equal(await signout.isEnabled(), true); assert.equal(active, true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.ok((await page.screenshot({ ...(process.env.GALLIVANT_UI_CAPTURE && base ? { path: process.env.GALLIVANT_UI_CAPTURE } : {}), animations: "disabled" })).length);
  await signout.click();
  await page.waitForURL(world.origin + base + "/session-signed-out");
  assert.equal(active, false);
  await page.getByRole("heading", { name: "Signed out of Gallivant" }).waitFor();
  assert.deepEqual(posts, [{}, {}]);
  const denied = await page.goto(world.origin + base + "/tasks");
  assert.equal(denied.status(), 401);
  await page.getByRole("heading", { name: "Sign in required" }).waitFor();
  active = true;
  await page.goto(world.origin + base + "/tasks");
  await page.locator("#tasks-results").waitFor();
  active = false;
  await page.clock.runFor(10_000);
  await page.getByRole("link", { name: "Sign in to Gallivant" }).waitFor();
  assert.equal(await page.locator("#tasks-results").count(), 0);
  assert.equal(await page.locator("#main").evaluate(main => main === document.activeElement), true);
  assert.deepEqual(errors, []);
});
