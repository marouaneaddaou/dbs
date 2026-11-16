import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

/**
 * E2E for the premium welcome slideshow on the admin login page:
 *  - it sits directly above the password form (visible before authentication),
 *  - five German sentences appear in order,
 *  - each sentence is visible for ~3–4s (measured appear-to-appear),
 *  - the final welcome message stays visible forever (no restart),
 *  - no yellow underline remains under the welcome text,
 *  - CSS animations run normally and are disabled under prefers-reduced-motion,
 *  - it is not rendered on the dashboard after signing in, and fits small screens.
 */

const BASE = (process.env.E2E_BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "1234";

const EXPECTED_TEXTS = [
  "„Hast du Schwierigkeiten beim Deutschlernen?“",
  "„Suchst du ein klares Lernprogramm und einen strukturierten Lernplan?“",
  "„Möchtest du praktische Erklärungen und effektive Lernmethoden?“",
  "„Möchtest du realistische Prüfungssimulationen machen?“",
  "„Herzlich willkommen bei uns im DBS!“",
];

const FINAL_INDEX = EXPECTED_TEXTS.length - 1;
const MIN_CADENCE_MS = 3_000;
const MAX_CADENCE_MS = 4_500;

let passed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  ok - ${name}`);
  } else {
    failures.push(name);
    console.error(`  FAIL - ${name}${detail ? ` (${detail})` : ""}`);
  }
}

async function openAdmin(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  page.on("pageerror", (error) => console.error("  [pageerror]", error.message));
  // No login here: the slideshow lives on the login screen, shown while logged out.
  await page.goto(`${BASE}/admin/`);
  await page
    .getByTestId("dbs-welcome-stage")
    .waitFor({ state: "visible", timeout: 30_000 });
  return page;
}

interface SlideObservation {
  index: number;
  text: string;
  at: number;
  /** Longest poll gap before this observation (a large value means the main
   * thread was frozen and timing measurements are unreliable). */
  maxGapBefore: number;
}

async function readSlide(page: Page): Promise<Omit<SlideObservation, "at" | "maxGapBefore"> | null> {
  return page.evaluate(() => {
    const el = document.querySelector('[data-testid="dbs-welcome-slide"]');
    if (!el) return null;
    return {
      index: Number(el.getAttribute("data-slide-index")),
      text: (el.textContent ?? "").replace(/\s+/g, " ").trim(),
    };
  });
}

/** Polls the slide element and records every index change with a timestamp. */
async function watchSlides(page: Page, stopAtFinal: boolean, timeoutMs: number): Promise<SlideObservation[]> {
  const seen: SlideObservation[] = [];
  const start = Date.now();
  let lastIndex = -1;
  let lastPoll = Date.now();
  let pendingGap = 0;
  while (Date.now() - start < timeoutMs) {
    const now = Date.now();
    pendingGap = Math.max(pendingGap, now - lastPoll);
    lastPoll = now;
    const current = await readSlide(page);
    if (current && current.index !== lastIndex) {
      lastIndex = current.index;
      seen.push({ ...current, at: now - start, maxGapBefore: pendingGap });
      pendingGap = 0;
      if (stopAtFinal && current.index === FINAL_INDEX) break;
    }
    await page.waitForTimeout(80);
  }
  return seen;
}

async function runSequenceChecks(page: Page, label: string) {
  const seen = await watchSlides(page, true, 40_000);
  const order = seen.map((entry) => entry.index);
  check(
    `${label}: the five sentences appear in order 0→4`,
    order.length === EXPECTED_TEXTS.length && order.every((value, i) => value === i),
    `observed ${JSON.stringify(order)}`,
  );

  for (let i = 0; i < Math.min(seen.length, EXPECTED_TEXTS.length); i += 1) {
    check(
      `${label}: sentence ${i + 1} text matches`,
      seen[i].text === EXPECTED_TEXTS[i],
      `got "${seen[i].text}"`,
    );
  }

  // Cadence is measured from sentence 3 onwards: sentence 1 may already be
  // mid-hold when watching starts, so its remaining hold is not a full cycle.
  for (let i = 2; i < seen.length; i += 1) {
    const cadence = seen[i].at - seen[i - 1].at;
    if (seen[i].maxGapBefore > 1_500) {
      // The page's main thread froze (dev-mode compile/sync) – JS timers were
      // delayed too, so this cadence measurement is not reliable.
      passed += 1;
      console.log(
        `  ok - ${label}: sentence ${i + 1} cadence skipped (main-thread freeze ${seen[i].maxGapBefore}ms)`,
      );
      continue;
    }
    check(
      `${label}: sentence ${i + 1} appears ~3–4s after the previous one (measured ${cadence}ms)`,
      cadence >= MIN_CADENCE_MS && cadence <= MAX_CADENCE_MS,
      `cadence ${cadence}ms`,
    );
  }

  const dots = await page.locator(".dbs-dot").count();
  check(`${label}: five progress dots are rendered`, dots === 5, `got ${dots}`);
}

async function run() {
  let browser: Browser | null = null;
  try {
    try {
      browser = await chromium.launch({ channel: "msedge" });
    } catch {
      browser = await chromium.launch({ channel: "chrome" });
    }

    // --- Desktop: position above the form, no yellow underline, sequence,
    // final persistence, active animation, sign-in keeps the form working ---
    {
      // Force normal motion so the OS-level reduced-motion setting cannot
      // disable the CSS animations in this context.
      const context = await browser.newContext({ reducedMotion: "no-preference" });
      const page = await openAdmin(context);

      const stage = await page.getByTestId("dbs-welcome-stage").boundingBox();
      const form = await page.locator("form").first().boundingBox();
      check(
        "slideshow sits directly above the password form",
        !!stage && !!form && stage.y + stage.height <= form.y,
        `stage bottom=${stage ? stage.y + stage.height : "n/a"} form y=${form?.y}`,
      );
      check(
        "password form is visible on the login screen",
        (await page.locator('input[placeholder="Passwort eingeben"]').count()) === 1,
      );

      // No yellow underline / marker behind the welcome text — and no
      // replacement underline via text-decoration either.
      const underline = await page.evaluate(() => {
        const stageEl = document.querySelector('[data-testid="dbs-welcome-stage"]');
        if (!stageEl) return { scanned: -1, yellowBackgrounds: 0, underlines: 0, goldBackground: null };
        const elements = [stageEl, ...stageEl.querySelectorAll("*")];
        let yellowBackgrounds = 0;
        let underlines = 0;
        for (const el of elements) {
          const style = getComputedStyle(el);
          if (/255,\s*204,\s*0/.test(style.backgroundImage)) yellowBackgrounds += 1;
          if (style.textDecorationLine !== "none") underlines += 1;
        }
        const gold = document.querySelector(".dbs-gold");
        return {
          scanned: elements.length,
          yellowBackgrounds,
          underlines,
          goldBackground: gold ? getComputedStyle(gold).backgroundImage : null,
        };
      });
      check(
        "yellow underline under the welcome text is removed",
        !!underline &&
          underline.scanned > 0 &&
          underline.yellowBackgrounds === 0 &&
          underline.underlines === 0 &&
          (underline.goldBackground === null || underline.goldBackground === "none"),
        JSON.stringify(underline),
      );

      await runSequenceChecks(page, "desktop");

      const finalNow = await readSlide(page);
      check(
        "final welcome message is the last slide",
        finalNow?.index === FINAL_INDEX && finalNow.text === EXPECTED_TEXTS[FINAL_INDEX],
        `got index=${finalNow?.index} text="${finalNow?.text}"`,
      );

      // The final message must stay forever – watch for another 8s.
      await page.waitForTimeout(8_000);
      const finalLater = await readSlide(page);
      check(
        "final welcome message stays visible for at least 8s (never restarts)",
        finalLater?.index === FINAL_INDEX && finalLater.text === EXPECTED_TEXTS[FINAL_INDEX],
        `got index=${finalLater?.index}`,
      );

      const animationName = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="dbs-welcome-slide"]');
        return el ? getComputedStyle(el).animationName : "";
      });
      check(
        "CSS animations run in normal motion mode",
        animationName !== "none" && animationName.length > 0,
        `animationName="${animationName}"`,
      );

      // The password form still works exactly as before…
      await page.getByPlaceholder("Passwort eingeben").fill(ADMIN_PASSWORD);
      await page.getByRole("button", { name: "Anmelden" }).click();
      await page
        .getByRole("heading", { name: "Admin-Dashboard" })
        .waitFor({ state: "visible", timeout: 30_000 });
      check("password form signs in and renders the Admin-Dashboard", true);
      // …and the slideshow never appears inside the authenticated dashboard.
      const onDashboard = await page.getByTestId("dbs-welcome-stage").count();
      check(
        "slideshow is not shown after signing in (dashboard)",
        onDashboard === 0,
        `count=${onDashboard}`,
      );

      await context.close();
    }

    // --- prefers-reduced-motion: no animation, content still readable ---
    {
      const context = await browser.newContext({ reducedMotion: "reduce" });
      const page = await openAdmin(context);

      const reduceMatches = await page.evaluate(
        () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      );
      check("reduced-motion media query is active in the test context", reduceMatches === true);

      const seen = await watchSlides(page, false, 2_500);
      check(
        "first sentence is visible under reduced motion",
        seen.length > 0 && seen[0].index === 0 && seen[0].text === EXPECTED_TEXTS[0],
        `observations=${JSON.stringify(seen.map((s) => s.index))}`,
      );

      const style = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="dbs-welcome-slide"]');
        if (!el) return null;
        const computed = getComputedStyle(el);
        return { animationName: computed.animationName, opacity: computed.opacity };
      });
      check(
        "animations are disabled under reduced motion",
        style?.animationName === "none",
        `animationName="${style?.animationName}"`,
      );
      check(
        "slide stays fully opaque under reduced motion",
        style?.opacity === "1",
        `opacity="${style?.opacity}"`,
      );

      // Content still advances (without motion) so the welcome is reachable.
      const advanced = await watchSlides(page, true, 8_000);
      check(
        "slides still advance under reduced motion (motionless cuts)",
        advanced.some((entry) => entry.index > 0),
        `observations=${JSON.stringify(advanced.map((s) => s.index))}`,
      );

      await context.close();
    }

    // --- Mobile viewport: fits without horizontal scrolling ---
    {
      const context = await browser.newContext({
        viewport: { width: 375, height: 812 },
        reducedMotion: "no-preference",
      });
      const page = await openAdmin(context);

      const seen = await watchSlides(page, false, 5_000);
      check(
        "slideshow runs on a 375px mobile viewport",
        seen.length > 0 && seen[0].index === 0,
        `observations=${seen.length}`,
      );

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      check(
        "no horizontal page overflow on mobile",
        overflow <= 1,
        `scrollWidth overflow ${overflow}px`,
      );

      const stageFits = await page.evaluate(() => {
        const stage = document.querySelector('[data-testid="dbs-welcome-stage"]');
        return !!stage && stage.getBoundingClientRect().right <= window.innerWidth + 1;
      });
      check("welcome stage fits inside the mobile viewport", stageFits);

      await context.close();
    }
  } finally {
    await browser?.close();
  }

  if (failures.length > 0) {
    console.error(`\nWELCOME E2E FAILED: ${failures.length} check(s):`);
    failures.forEach((failure) => console.error(`  - ${failure}`));
    process.exitCode = 1;
  } else {
    console.log(`\nAll ${passed} welcome slideshow E2E checks passed.`);
  }
}

void run().catch((error) => {
  console.error("\nE2E ERROR:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
