import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { readFileSync } from "node:fs";
import type { SharedStateDocument } from "../lib/shared/schema";

/**
 * End-to-end test for the DBS Groups management features:
 *   TEST 1 – create a new group (persists after refresh)
 *   TEST 2 – permanent delete (stays deleted after refresh + on a second device)
 *   TEST 3 – temporary delete during a game (group disappears)
 *   TEST 4 – finishing the game restores the group
 *   TEST 5 – resetting / cancelling the game restores the group
 *   TEST 6 – all other groups and existing features keep working
 *
 * Requires a dev server on http://localhost:3000 (or E2E_BASE_URL).
 * Run with:  npm run test:e2e:groups-manage
 */

const BASE = (process.env.E2E_BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");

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
    /* no .env.local */
  }
  return process.env.ADMIN_PASSWORD ?? "1234";
}

const PASSWORD = resolvePassword();
const STAMP = Date.now();
const TEST_GROUP = `E2E Neue Gruppe ${STAMP}`;
const GAME_NAME = `E2E Temp Spiel ${STAMP}`;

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeout = 20_000,
  interval = 250,
): Promise<boolean> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(interval);
  }
  return predicate();
}

function escRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function login(context: BrowserContext) {
  const res = await context.request.post(`${BASE}/api/admin/login/`, {
    data: { password: PASSWORD },
  });
  if (!res.ok()) throw new Error(`admin login failed: ${res.status()}`);
}

async function readShared(context: BrowserContext): Promise<SharedStateDocument> {
  const res = await context.request.get(`${BASE}/api/shared/`);
  if (!res.ok()) throw new Error(`shared state request failed: ${res.status()}`);
  const body = (await res.json()) as { state: SharedStateDocument };
  return body.state;
}

async function waitForShared(
  context: BrowserContext,
  predicate: (state: SharedStateDocument) => boolean,
  timeout = 20_000,
): Promise<SharedStateDocument | null> {
  let last: SharedStateDocument | null = null;
  const ok = await waitFor(async () => {
    try {
      last = await readShared(context);
    } catch {
      return false;
    }
    return last ? predicate(last) : false;
  }, timeout, 300);
  return ok ? last : null;
}

interface ServerSnapshot {
  revision: number;
  configIds: string[];
  gameIds: string[];
}

async function snapshot(context: BrowserContext, label: string): Promise<ServerSnapshot> {
  const state = await readShared(context);
  const snap: ServerSnapshot = {
    revision: state.revision,
    configIds: state.data.boxConfigs.map((config) => config.id).sort(),
    gameIds: Object.keys(state.data.boxGames).sort(),
  };
  console.log(
    `  [snapshot] ${label}: rev=${snap.revision} configs=[${snap.configIds.join(", ")}] games=[${snap.gameIds.join(", ")}]`,
  );
  return snap;
}

async function openAdmin(page: Page) {
  await page.goto(`${BASE}/admin/`);
  await page.getByRole("heading", { name: "Gruppen", level: 2 }).waitFor({
    state: "visible",
    timeout: 45_000,
  });
}

function groupRow(page: Page, name: string) {
  // Scope to GroupManager rows only: the admin "Box-Spiele" table also lists
  // configs whose name contains the group label (e.g. "Gruppe A: 10:00 Uhr").
  return page
    .locator("tbody tr")
    .filter({ has: page.getByLabel("Gruppe löschen") })
    .filter({ hasText: name });
}

async function waitForGroupCards(page: Page, timeout = 25_000): Promise<number> {
  const cards = page.getByRole("button", { name: /Namen öffnen/ });
  await waitFor(async () => (await cards.count()) > 0, timeout, 300);
  return cards.count();
}

function dialog(page: Page) {
  return page.locator('[role="dialog"]');
}

async function openDeleteChoice(page: Page, name: string): Promise<boolean> {
  await groupRow(page, name).getByLabel("Gruppe löschen").click();
  await dialog(page)
    .getByText("Dauerhaft löschen", { exact: true })
    .waitFor({ state: "visible", timeout: 10_000 });
  return dialog(page).getByText("Temporär ausblenden", { exact: true }).isVisible();
}

function groupLabel(name: string, time: string): string {
  const cleanTime = time.trim();
  return cleanTime ? `${name.trim()}: ${cleanTime}` : name.trim();
}

async function openBoxes(page: Page) {
  await page.goto(`${BASE}/boxes/`);
  await page
    .getByRole("heading", { name: "Zufallsboxen" })
    .first()
    .waitFor({ state: "visible", timeout: 45_000 });
}

async function run() {
  let browser: Browser;
  try {
    browser = await chromium.launch({ channel: "msedge" });
  } catch {
    browser = await chromium.launch({ channel: "chrome" });
  }

  const context = await browser.newContext();
  await login(context);
  const page = await context.newPage();
  page.on("pageerror", (error) => console.error("  [pageerror]", error.message));

  try {
    const baseline = await readShared(context);
    const baselineGroups = baseline.data.boxGroups;
    check("baseline state contains at least two groups", baselineGroups.length >= 2);
    if (baselineGroups.length < 2) return;
    const target = baselineGroups[0];
    const other = baselineGroups[1];
    const targetLabel = groupLabel(target.name, target.time);
    const otherLabel = groupLabel(other.name, other.time);
    const baselineIds = new Set(baselineGroups.map((group) => group.id));
    const baselineConfigIds = new Set(baseline.data.boxConfigs.map((config) => config.id));
    const baselineGameIds = new Set(Object.keys(baseline.data.boxGames));
    await snapshot(context, "baseline");

    /* ------------------------------------------------------------------ */
    console.log("TEST 1 – create a new group");
    /* ------------------------------------------------------------------ */
    await openAdmin(page);
    await page.getByRole("button", { name: "Neue Gruppe", exact: true }).click();
    await page.getByPlaceholder("z. B. Gruppe F").fill(TEST_GROUP);
    await page.getByPlaceholder("z. B. 19:00 Uhr").fill("22:15 Uhr");
    await page
      .locator('textarea[placeholder^="Namen durch Zeilen"]')
      .fill("E2E Person Eins\nE2E Person Zwei");
    await page.getByRole("button", { name: "Eingefügte Namen hinzufügen" }).click();
    await page.getByRole("button", { name: "Erstellen", exact: true }).click();

    const createdRow = groupRow(page, TEST_GROUP);
    check(
      "new group appears in the groups list",
      await waitFor(() => createdRow.isVisible().catch(() => false)),
    );

    const withCreated = await waitForShared(context, (state) =>
      state.data.boxGroups.some((group) => group.name === TEST_GROUP),
    );
    const created = withCreated?.data.boxGroups.find((group) => group.name === TEST_GROUP) ?? null;
    check("new group is persisted on the server", created !== null);
    check(
      "new group stores name, time and participants",
      created !== null &&
        created.time === "22:15 Uhr" &&
        created.participants.includes("E2E Person Eins") &&
        created.participants.includes("E2E Person Zwei"),
    );
    if (!created) return;

    await page.reload();
    await page.getByRole("heading", { name: "Gruppen", level: 2 }).waitFor({
      state: "visible",
      timeout: 45_000,
    });
    check(
      "TEST 1 PASSED – the new group still exists after refreshing the page",
      await waitFor(() => createdRow.isVisible().catch(() => false)),
    );
    await snapshot(context, "after-test1");

    /* ------------------------------------------------------------------ */
    console.log("TEST 2 – permanent delete");
    /* ------------------------------------------------------------------ */
    const hadBothOptions = await openDeleteChoice(page, TEST_GROUP);
    check("delete button opens a dialog with both options", hadBothOptions);
    await dialog(page).getByRole("button", { name: "Abbrechen", exact: true }).click();
    check(
      "cancelling the dialog keeps the group",
      await waitFor(async () => !(await createdRow.isVisible().catch(() => false)).valueOf() === false),
    );

    await openDeleteChoice(page, TEST_GROUP);
    await dialog(page).getByRole("button", { name: /Dauerhaft löschen/ }).click();
    await dialog(page)
      .getByRole("button", { name: "Löschen", exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    await dialog(page).getByRole("button", { name: "Löschen", exact: true }).click();
    check(
      "permanently deleted group disappears from the list",
      await waitFor(async () => !(await createdRow.isVisible().catch(() => false))),
    );

    await page.reload();
    await page.getByRole("heading", { name: "Gruppen", level: 2 }).waitFor({
      state: "visible",
      timeout: 45_000,
    });
    check(
      "group stays deleted after refreshing the page",
      await waitFor(async () => !(await createdRow.isVisible().catch(() => false))),
    );

    const afterDelete = await waitForShared(
      context,
      (state) =>
        !state.data.boxGroups.some((group) => group.id === created.id) &&
        state.data.deletedGroupIds.includes(created.id),
    );
    check(
      "deletion is persisted server-side with a permanent tombstone",
      afterDelete !== null,
    );

    const device2 = await browser.newContext();
    try {
      await login(device2);
      const shared2 = await readShared(device2);
      check(
        "TEST 2 PASSED – a second device does not see the permanently deleted group",
        !shared2.data.boxGroups.some((group) => group.id === created.id),
      );
    } finally {
      await device2.close();
    }
    await snapshot(context, "after-test2");

    /* ------------------------------------------------------------------ */
    console.log("TEST 3 – temporary delete during a game");
    /* ------------------------------------------------------------------ */
    await openBoxes(page);
    await page.getByRole("button", { name: "Neues Spiel", exact: true }).click();
    await page.getByText("Spieleinrichtung", { exact: true }).waitFor({ state: "visible", timeout: 20_000 });
    await page.getByPlaceholder("z. B. Geburtstagsgewinne").fill(GAME_NAME);
    await page.locator('input[type="number"]').fill("2");
    await page
      .locator('textarea[placeholder^="Namen durch Zeilen"]')
      .fill("Temp Spieler Eins\nTemp Spieler Zwei");
    await page.getByRole("button", { name: "Eingefügte Namen hinzufügen" }).click();
    await page.locator('textarea[placeholder^="Box 1:"]').fill("Inhalt Eins\nInhalt Zwei");
    await page.getByRole("button", { name: "Boxen aus Liste füllen" }).click();
    await page.getByRole("button", { name: "Spiel starten", exact: true }).click();
    await page.getByRole("button", { name: "Person ziehen" }).waitFor({ timeout: 25_000 });
    check("a game is running while the group is temporarily deleted", true);
    await snapshot(context, "after-test3-game-created");

    await openAdmin(page);
    await openDeleteChoice(page, target.name);
    await dialog(page).getByRole("button", { name: /Temporär ausblenden/ }).click();
    check(
      "TEST 3 – temporarily deleted group disappears from the admin list",
      await waitFor(async () => (await groupRow(page, target.name).count()) === 0),
    );
    check(
      "hidden-groups notice is shown with a restore hint",
      await page.getByText(/temporär ausgeblendet/i).first().isVisible(),
    );

    await openBoxes(page);
    const loadedAfterHide = await waitForGroupCards(page);
    check("group cards are loaded on /boxes after hiding", loadedAfterHide > 0);
    const targetCards = await page.getByRole("button", { name: new RegExp(escRegExp(targetLabel)) }).count();
    check("hidden group card is gone on /boxes as well", targetCards === 0);
    const otherCards = await page.getByRole("button", { name: new RegExp(escRegExp(otherLabel)) }).count();
    check("other group cards stay visible", otherCards > 0);
    check(
      "the running game stays available while the group is hidden",
      (await page.getByRole("heading", { name: GAME_NAME }).count()) === 1,
    );

    /* ------------------------------------------------------------------ */
    console.log("TEST 4 – finishing the game restores the group");
    /* ------------------------------------------------------------------ */
    const gameCard = page
      .locator("div.group")
      .filter({ has: page.getByRole("heading", { name: GAME_NAME }) });
    await gameCard.getByRole("button", { name: "Spielen" }).click();
    await page.getByRole("button", { name: "Person ziehen" }).waitFor({ timeout: 25_000 });

    // Round 1: draw a person and open box 1.
    await page.getByRole("button", { name: "Person ziehen" }).click();
    await page.locator('button[aria-label="Box Nummer 1"]:not([disabled])').waitFor({
      state: "visible",
      timeout: 20_000,
    });
    await page.locator('button[aria-label="Box Nummer 1"]:not([disabled])').click();
    await page.getByRole("button", { name: "Schließen" }).waitFor({ state: "visible", timeout: 15_000 });
    await page.getByRole("button", { name: "Schließen" }).click();

    // Round 2: draw a person and open box 2 → all boxes opened → game finished.
    await page.getByRole("button", { name: "Person ziehen" }).click();
    await page.locator('button[aria-label="Box Nummer 2"]:not([disabled])').waitFor({
      state: "visible",
      timeout: 20_000,
    });
    await page.locator('button[aria-label="Box Nummer 2"]:not([disabled])').click();
    await page.getByRole("button", { name: "Schließen" }).waitFor({ state: "visible", timeout: 15_000 });
    await page.getByRole("button", { name: "Schließen" }).click();
    check(
      "all boxes are open (game finished)",
      await page.getByRole("button", { name: "Alle Boxen offen – Runde wiederholen" }).isVisible(),
    );

    await openAdmin(page);
    check(
      "TEST 4 PASSED – finishing the game restores the temporarily hidden group",
      await waitFor(() => groupRow(page, target.name).isVisible().catch(() => false)),
    );
    check(
      "hidden-groups notice is gone after the restore",
      (await page.getByText(/temporär ausgeblendet/i).count()) === 0,
    );
    await snapshot(context, "after-test4-finish");

    /* ------------------------------------------------------------------ */
    console.log("TEST 5 – reset / cancel restores the group");
    /* ------------------------------------------------------------------ */
    // First reset brings the finished game back to a fresh state.
    await openBoxes(page);
    await gameCard.getByRole("button", { name: "Spielen" }).click();
    await page.getByRole("button", { name: "Zurücksetzen", exact: true }).waitFor({ timeout: 25_000 });
    await page.getByRole("button", { name: "Zurücksetzen", exact: true }).click();
    await dialog(page).getByRole("button", { name: /Spiel zur/ }).click();
    check("reset confirmation applies", await waitFor(async () => (await dialog(page).count()) === 0));

    // Hide again, then reset again → group must come back.
    await openAdmin(page);
    await openDeleteChoice(page, target.name);
    await dialog(page).getByRole("button", { name: /Temporär ausblenden/ }).click();
    check(
      "group is temporarily hidden again",
      await waitFor(async () => (await groupRow(page, target.name).count()) === 0),
    );

    await openBoxes(page);
    await gameCard.getByRole("button", { name: "Spielen" }).click();
    await page.getByRole("button", { name: "Zurücksetzen", exact: true }).waitFor({ timeout: 25_000 });
    await page.getByRole("button", { name: "Zurücksetzen", exact: true }).click();
    await dialog(page).getByRole("button", { name: /Spiel zur/ }).click();
    check("game reset completes", await waitFor(async () => (await dialog(page).count()) === 0));

    await openAdmin(page);
    check(
      "TEST 5a PASSED – resetting the game restores the temporarily hidden group",
      await waitFor(() => groupRow(page, target.name).isVisible().catch(() => false)),
    );

    // Cancel the game: delete it → group must come back as well.
    await openDeleteChoice(page, target.name);
    await dialog(page).getByRole("button", { name: /Temporär ausblenden/ }).click();
    check(
      "group is temporarily hidden for the cancel test",
      await waitFor(async () => (await groupRow(page, target.name).count()) === 0),
    );

    await openBoxes(page);
    await gameCard.getByLabel("Löschen").click();
    await dialog(page)
      .getByRole("button", { name: "Löschen", exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    await dialog(page).getByRole("button", { name: "Löschen", exact: true }).click();
    check("cancelling the game completes", await waitFor(async () => (await dialog(page).count()) === 0));

    await openAdmin(page);
    check(
      "TEST 5b PASSED – cancelling the game restores the temporarily hidden group",
      await waitFor(() => groupRow(page, target.name).isVisible().catch(() => false)),
    );
    await snapshot(context, "after-test5");

    /* ------------------------------------------------------------------ */
    console.log("TEST 6 – other groups and existing features keep working");
    /* ------------------------------------------------------------------ */
    const final = await readShared(context);
    const finalIds = new Set(final.data.boxGroups.map((group) => group.id));
    check(
      "all pre-existing groups are still present",
      [...baselineIds].every((id) => finalIds.has(id)),
    );
    check("the created test group stays deleted", !finalIds.has(created.id));
    check(
      "voting rooms are untouched",
      JSON.stringify(final.data.votingRooms) === JSON.stringify(baseline.data.votingRooms),
    );
    check(
      "quiz rooms are untouched",
      JSON.stringify(final.data.quizRooms) === JSON.stringify(baseline.data.quizRooms),
    );
    check(
      "quiz sessions are untouched",
      JSON.stringify(final.data.quizSessions) === JSON.stringify(baseline.data.quizSessions),
    );
    const baselineGames = baseline.data.boxGames;
    const finalGameIds = new Set(Object.keys(final.data.boxGames));
    const missingGameIds = [...baselineGameIds].filter((id) => !finalGameIds.has(id));
    const changedGameIds = Object.entries(baselineGames)
      .filter(([id, game]) => final.data.boxGames[id] && JSON.stringify(final.data.boxGames[id]) !== JSON.stringify(game))
      .map(([id]) => id);
    const missingConfigIds = [...baselineConfigIds].filter(
      (id) => !final.data.boxConfigs.some((config) => config.id === id),
    );
    if (missingGameIds.length > 0) console.error(`  [diagnostic] missing games: ${missingGameIds.join(", ")}`);
    if (changedGameIds.length > 0) console.error(`  [diagnostic] changed games: ${changedGameIds.join(", ")}`);
    if (missingConfigIds.length > 0) console.error(`  [diagnostic] missing configs: ${missingConfigIds.join(", ")}`);
    const gamesIntact = missingGameIds.length === 0 && changedGameIds.length === 0;
    check("pre-existing box games (incl. 0-box lottery state) are untouched", gamesIntact);
    check("pre-existing box configs are still present", missingConfigIds.length === 0);
    check(
      "the temporary test game was cleaned up",
      !final.data.boxConfigs.some((config) => config.name === GAME_NAME),
    );

    await openBoxes(page);
    const cardCount = await waitForGroupCards(page);
    check(
      "boxes page shows exactly the remaining group cards",
      cardCount === baselineGroups.length,
    );
    await page
      .getByRole("button", { name: new RegExp(escRegExp(targetLabel)) })
      .first()
      .click();
    await page.getByText("Spieleinrichtung", { exact: true }).waitFor({ state: "visible", timeout: 20_000 });
    const participantInputs = await page.locator("li input:not([aria-label])").count();
    check(
      "TEST 6 PASSED – an existing group opens with its participants (group game flow intact)",
      participantInputs > 0,
    );
  } finally {
    await context.close();
    await browser.close();
  }

  if (failures.length > 0) {
    console.error(`\nGROUPS MANAGE E2E FAILED: ${failures.length} check(s):`);
    failures.forEach((failure) => console.error(`  - ${failure}`));
    process.exitCode = 1;
  } else {
    console.log(`\nAll ${passed} group management E2E checks passed.`);
  }
}

void run().catch((error) => {
  console.error("\nE2E ERROR:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
