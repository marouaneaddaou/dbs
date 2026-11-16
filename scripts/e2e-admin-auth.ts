import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { readFileSync } from "node:fs";

/**
 * Admin authentication end-to-end check (Playwright + HTTP).
 *
 * Requires the dev server on http://localhost:3000. Not part of `npm test`
 * (browser-dependent) — run manually:  npm run test:e2e:admin
 *
 * Covers the complete admin auth flow:
 *  1. wrong password is rejected with 401 and never issues a session cookie
 *  2. the configured password (ADMIN_KEY) is accepted with 200 + session cookie
 *  3. surrounding whitespace in the submitted password is tolerated
 *  4. the session endpoint reports authed with the cookie, unauthed without it
 *  5. an admin-guarded API accepts the cookie and rejects its absence
 *  6. logout clears the cookie so the session reports unauthed again
 *  7. the UI shows the exact German error for a wrong password
 *  8. the UI signs in with the configured password and renders the dashboard
 */

const BASE = (process.env.E2E_BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const COOKIE = "dbs_admin_session";

function resolvePassword(): string {
  const fromEnv = process.env.ADMIN_KEY?.trim();
  if (fromEnv) return fromEnv;
  try {
    const line = readFileSync(".env.local", "utf8")
      .split(/\r?\n/)
      .find((l) => l.trim().startsWith("ADMIN_KEY="));
    if (line) {
      const value = line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");
      if (value) return value;
    }
  } catch {
    /* no .env.local — fall through */
  }
  return "1234";
}

const PASSWORD = resolvePassword();
const WRONG = "definitely-the-wrong-password";

let passed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean) {
  if (condition) {
    passed += 1;
    console.log(`  ok - ${name}`);
  } else {
    failures.push(name);
    console.error(`  FAIL - ${name}`);
  }
}

function cookieValue(setCookie: string | null): string {
  const match = setCookie?.match(new RegExp(`${COOKIE}=([^;]+)`));
  return match ? match[1] : "";
}

async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch({ channel: "msedge" });
  } catch {
    return await chromium.launch({ channel: "chrome" });
  }
}

async function runApiFlow(browser: Browser) {
  const context = await browser.newContext();

  const wrong = await context.request.post(`${BASE}/api/admin/login/`, { data: { password: WRONG } });
  check("API: wrong password is rejected with 401", wrong.status() === 401);
  check("API: wrong password response body is {ok:false}", (await wrong.json()).ok === false);
  check("API: wrong password sets no session cookie", cookieValue(wrong.headers()["set-cookie"] ?? null) === "");

  const good = await context.request.post(`${BASE}/api/admin/login/`, { data: { password: PASSWORD } });
  check("API: configured password is accepted with 200", good.status() === 200);
  check("API: login response body is {ok:true}", (await good.json()).ok === true);
  check("API: login sets the dbs_admin_session cookie", cookieValue(good.headers()["set-cookie"] ?? null) !== "");

  const spaced = await context.request.post(`${BASE}/api/admin/login/`, { data: { password: `  ${PASSWORD}  ` } });
  check("API: password with surrounding whitespace is accepted (trimmed)", spaced.status() === 200);

  const sessionIn = await context.request.get(`${BASE}/api/admin/session/`);
  check("API: session reports authed:true with the cookie", (await sessionIn.json()).authed === true);

  const guarded = await context.request.get(`${BASE}/api/shared/`);
  check("API: admin-guarded route accepts the session cookie", guarded.status() === 200);

  const noCookieCtx = await browser.newContext();
  const anonSession = await noCookieCtx.request.get(`${BASE}/api/admin/session/`);
  check("API: session reports authed:false without a cookie", (await anonSession.json()).authed === false);
  const anonGuarded = await noCookieCtx.request.get(`${BASE}/api/shared/`);
  check("API: admin-guarded route rejects requests without a cookie", anonGuarded.status() === 401);
  await noCookieCtx.close();

  const logout = await context.request.post(`${BASE}/api/admin/logout/`);
  check("API: logout succeeds", logout.status() === 200);
  const sessionOut = await context.request.get(`${BASE}/api/admin/session/`);
  check("API: session reports authed:false after logout", (await sessionOut.json()).authed === false);

  await context.close();
}

async function runUiFlow(browser: Browser) {
  const context = await browser.newContext();
  const page: Page = await context.newPage();

  await page.goto(`${BASE}/admin/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('input[placeholder="Passwort eingeben"]', { timeout: 30_000 });
  check("UI: login form renders on /admin/", true);
  check("UI: heading is Admin-Anmeldung", (await page.locator("h1").first().textContent())?.includes("Admin-Anmeldung") === true);

  await page.fill('input[placeholder="Passwort eingeben"]', WRONG);
  await page.click('button:has-text("Anmelden")');
  const errorLocator = page.locator('[role="alert"]').filter({ hasText: "Das Passwort ist falsch" });
  await errorLocator.first().waitFor({ state: "visible", timeout: 15_000 });
  const errorText = (await errorLocator.first().textContent())?.trim() ?? "";
  check(
    "UI: wrong password shows the exact German error",
    errorText === "Das Passwort ist falsch. Bitte versuche es erneut.",
  );
  check("UI: stays on the login form after a wrong password", (await page.locator('input[placeholder="Passwort eingeben"]').count()) === 1);

  await page.fill('input[placeholder="Passwort eingeben"]', PASSWORD);
  await page.click('button:has-text("Anmelden")');
  await page.waitForSelector('h1:has-text("Admin-Dashboard")', { timeout: 20_000 });
  check("UI: configured password signs in and renders Admin-Dashboard", true);
  check("UI: login form is gone after a successful sign-in", (await page.locator('input[placeholder="Passwort eingeben"]').count()) === 0);
  const visibleAlerts = await page.evaluate(
    () =>
      Array.from(document.querySelectorAll('[role="alert"]')).filter((el) => (el.textContent ?? "").trim() !== "").length,
  );
  check("UI: no error message after a successful sign-in", visibleAlerts === 0);
  const cookies = await context.cookies(BASE);
  check("UI: session cookie exists after sign-in", cookies.some((c) => c.name === COOKIE && c.httpOnly));

  await context.close();
}

async function main() {
  const browser = await launchBrowser();
  try {
    console.log(`Admin auth e2e against ${BASE} (configured password length: ${PASSWORD.length})`);
    await runApiFlow(browser);
    await runUiFlow(browser);
  } finally {
    await browser.close();
  }
  console.log(
    failures.length === 0
      ? `\nAdmin auth: ${passed} checks passed.`
      : `\nAdmin auth: ${failures.length} FAILED (${passed} passed): ${failures.join(" | ")}`,
  );
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("Admin auth e2e crashed:", error);
  process.exit(2);
});
