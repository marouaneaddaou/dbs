import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { SharedStateDocument } from "../lib/shared/schema";

/**
 * E2E for the participant deletion choice dialog:
 *  - A. Permanent delete on a group game: the name leaves config + membership
 *     on the server, the registry record is kept, and it never returns after
 *     a refresh (persistent data source is updated).
 *  - B. Temporary delete on a manual game: data stays untouched, the hide
 *     survives a reload (session scope), is isolated per config, excludes the
 *     name from draws, and is restored by "Neue Runde".
 *  - C. Permanent delete on a manual game: gone from localStorage and the
 *     server after a reload.
 */

const BASE = (process.env.E2E_BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "1234";
const CONFIGS_KEY = "dbs_random_boxes_configs_v1";

const TS = Date.now();
const GROUP_NAME = `E2E Löschgruppe ${TS}`;
const GROUP_TIME = "18:30";
const PERM_NAME = `E2E Dauerhaft ${TS}`;
const KEEP_NAME = `E2E Bleibt ${TS}`;
const SHARED_NAME = `E2E Geteilt ${TS}`;
const X_ONLY = `E2E NurX ${TS}`;
const Y_ONLY = `E2E NurY ${TS}`;
const MANUAL_X_ID = `e2e-del-x-${TS}`;
const MANUAL_Y_ID = `e2e-del-y-${TS}`;

const MANUAL_X = {
  id: MANUAL_X_ID,
  name: `E2E Spiel X ${TS}`,
  boxCount: 0,
  participants: [SHARED_NAME, X_ONLY],
  contents: [],
  saveState: "saved",
  createdAt: TS,
  updatedAt: TS,
};
const MANUAL_Y = {
  id: MANUAL_Y_ID,
  name: `E2E Spiel Y ${TS}`,
  boxCount: 0,
  participants: [SHARED_NAME, Y_ONLY],
  contents: [],
  saveState: "saved",
  createdAt: TS,
  updatedAt: TS,
};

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

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function login(context: BrowserContext) {
  const res = await context.request.post(`${BASE}/api/admin/login/`, {
    data: { password: ADMIN_PASSWORD },
  });
  if (!res.ok()) throw new Error(`admin login failed: ${res.status()}`);
}

async function openBoxes(page: Page) {
  await page.goto(`${BASE}/boxes/`);
  await page
    .getByRole("heading", { name: "Zufallsboxen" })
    .first()
    .waitFor({ state: "visible", timeout: 30_000 });
}

async function readParticipants(page: Page) {
  const inputs = page.locator("li input:not([aria-label])");
  const values: string[] = [];
  for (let index = 0; index < (await inputs.count()); index += 1) {
    values.push(await inputs.nth(index).inputValue());
  }
  return values;
}

async function waitForParticipant(page: Page, name: string, present: boolean, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const values = await readParticipants(page).catch(() => [] as string[]);
    if (values.includes(name) === present) return true;
    await page.waitForTimeout(200);
  }
  return false;
}

async function readSharedState(context: BrowserContext): Promise<SharedStateDocument> {
  const res = await context.request.get(`${BASE}/api/shared/`);
  if (!res.ok()) throw new Error(`shared state request failed: ${res.status()}`);
  const body = (await res.json()) as { state: SharedStateDocument };
  return body.state;
}

async function waitForSharedState(
  context: BrowserContext,
  predicate: (state: SharedStateDocument) => boolean,
  timeout = 30_000,
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = await readSharedState(context).catch(() => null);
    if (state && predicate(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("shared state did not reach the expected condition in time");
}

function configById(state: SharedStateDocument, id: string) {
  return state.data.boxConfigs.find((entry) => entry.id === id);
}

function membershipNames(state: SharedStateDocument, groupId: string) {
  const ids = state.data.boxGroupMemberships[groupId] ?? [];
  return ids
    .map((id) => state.data.boxParticipants.find((p) => p.id === id)?.name ?? "")
    .filter(Boolean);
}

function participantRecord(state: SharedStateDocument, name: string) {
  const normalized = name.trim().toLowerCase();
  return state.data.boxParticipants.find((p) => p.normalizedName === normalized);
}

function recordById(state: SharedStateDocument, id: string) {
  return state.data.boxGroups.find((group) => group.id === id);
}

async function openGroupCard(page: Page, groupName: string) {
  await page
    .getByRole("button", { name: new RegExp(escapeRegExp(groupName)) })
    .first()
    .click();
  await page
    .getByText("Spieleinrichtung", { exact: true })
    .waitFor({ state: "visible", timeout: 20_000 });
}

async function openManualConfig(page: Page, configId: string) {
  await page.goto(`${BASE}/boxes?config=${configId}`);
  await page
    .getByText("Spieleinrichtung", { exact: true })
    .waitFor({ state: "visible", timeout: 20_000 });
}

async function removeViaDialog(page: Page, name: string, option: "permanent" | "temporary") {
  await page.getByLabel(`${name} entfernen`).click();
  await page.getByText(`„${name}“ löschen?`).waitFor({ state: "visible", timeout: 10_000 });
  if (option === "permanent") {
    await page.getByRole("button", { name: "Endgültig löschen" }).click();
    await page
      .getByText(`${name} endgültig löschen?`)
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.getByRole("button", { name: "Löschen", exact: true }).click();
  } else {
    await page.getByRole("button", { name: "Vorübergehend löschen" }).click();
  }
}

async function storedConfigs(page: Page): Promise<{ id: string; participants: string[] }[]> {
  return page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    try {
      return JSON.parse(raw) as { id: string; participants: string[] }[];
    } catch {
      return [];
    }
  }, CONFIGS_KEY);
}

async function run() {
  let browser: Browser | null = null;
  let groupId: string | null = null;
  try {
    try {
      browser = await chromium.launch({ channel: "msedge" });
    } catch {
      browser = await chromium.launch({ channel: "chrome" });
    }

    const context = await browser.newContext();
    await login(context);
    const page = await context.newPage();
    page.on("pageerror", (error) => console.error("  [pageerror]", error.message));

    // -----------------------------------------------------------------
    // A. Permanent delete on a group game (persistent data source).
    // -----------------------------------------------------------------
    console.log("  · permanent delete (group)");
    const createRes = await context.request.post(`${BASE}/api/groups/`, {
      data: {
        name: GROUP_NAME,
        time: GROUP_TIME,
        participants: [PERM_NAME, KEEP_NAME],
      },
    });
    check("test group can be created via the API", createRes.status() === 201, `status ${createRes.status()}`);
    const created = (await createRes.json().catch(() => ({}))) as { group?: { id?: string } };
    groupId = created.group?.id ?? null;
    check("create response contains the new group id", !!groupId);

    if (groupId) {
      await openBoxes(page);
      await openGroupCard(page, GROUP_NAME);

      const initial = await readParticipants(page);
      check(
        "group setup shows both participants",
        initial.includes(PERM_NAME) && initial.includes(KEEP_NAME) && initial.length === 2,
        JSON.stringify(initial),
      );

      // The choice dialog offers both options.
      await page.getByLabel(`${PERM_NAME} entfernen`).click();
      await page
        .getByText(`„${PERM_NAME}“ löschen?`)
        .waitFor({ state: "visible", timeout: 10_000 });
      check(
        "choice dialog offers permanent and temporary deletion",
        (await page.getByRole("button", { name: "Endgültig löschen" }).isVisible()) &&
          (await page.getByRole("button", { name: "Vorübergehend löschen" }).isVisible()),
      );
      await page.getByRole("button", { name: "Endgültig löschen" }).click();
      await page
        .getByText(`${PERM_NAME} endgültig löschen?`)
        .waitFor({ state: "visible", timeout: 10_000 });
      check(
        "permanent deletion asks for an extra confirmation",
        await page.getByRole("button", { name: "Löschen", exact: true }).isVisible(),
      );
      await page.getByRole("button", { name: "Löschen", exact: true }).click();

      check(
        "the name disappears from the setup list immediately",
        await waitForParticipant(page, PERM_NAME, false),
      );
      check(
        "the remaining participant count updates",
        await page.getByText("1 Name(n) in der Ziehung.").isVisible().catch(() => false),
      );

      const afterDelete = await waitForSharedState(
        context,
        (state) =>
          !(configById(state, groupId!)?.participants ?? []).includes(PERM_NAME) &&
          !membershipNames(state, groupId!).includes(PERM_NAME) &&
          !!participantRecord(state, PERM_NAME) &&
          (configById(state, groupId!)?.participants ?? []).includes(KEEP_NAME) &&
          // The group record must lose the name too — it is re-applied to the
          // config whenever the group is opened (e.g. after the refresh).
          !(recordById(state, groupId!)?.participants ?? []).includes(PERM_NAME),
      );
      check(
        "server config and membership lost the name, registry record and other names kept",
        !!afterDelete,
      );

      await page.reload();
      await page
        .getByRole("heading", { name: "Zufallsboxen" })
        .first()
        .waitFor({ state: "visible", timeout: 30_000 });
      await openGroupCard(page, GROUP_NAME);
      const afterReload = await readParticipants(page);
      check(
        "the permanently deleted name never returns after a refresh",
        !afterReload.includes(PERM_NAME) && afterReload.includes(KEEP_NAME),
        JSON.stringify(afterReload),
      );
    }

    // -----------------------------------------------------------------
    // B. Temporary delete on a manual game (session-scoped).
    // -----------------------------------------------------------------
    console.log("  · temporary delete (manual game)");
    await page.goto(`${BASE}/boxes/`);
    await page
      .getByRole("heading", { name: "Zufallsboxen" })
      .first()
      .waitFor({ state: "visible", timeout: 30_000 });
    await page.evaluate(
      ([key, xJson, yJson]) => {
        const x = JSON.parse(xJson) as { id: string };
        const y = JSON.parse(yJson) as { id: string };
        const raw = localStorage.getItem(key);
        let list: { id: string }[] = [];
        try {
          list = raw ? (JSON.parse(raw) as { id: string }[]) : [];
        } catch {
          list = [];
        }
        // Append (never replace): a dirty merge treats locally missing entries
        // as deletions and would wipe the existing configs from the server.
        list = list.filter((entry) => entry.id !== x.id && entry.id !== y.id);
        list.push(x, y);
        localStorage.setItem(key, JSON.stringify(list));
        // Mark the state dirty: a clean pull would replace local configs
        // wholesale and drop the injected ones before they are opened.
        localStorage.setItem("dbs_shared_pending_v1", "1");
      },
      [CONFIGS_KEY, JSON.stringify(MANUAL_X), JSON.stringify(MANUAL_Y)] as [
        string,
        string,
        string,
      ],
    );

    await openManualConfig(page, MANUAL_X_ID);
    const xInitial = await readParticipants(page);
    check(
      "manual game X opens with both participants",
      xInitial.includes(SHARED_NAME) && xInitial.includes(X_ONLY) && xInitial.length === 2,
      JSON.stringify(xInitial),
    );

    await removeViaDialog(page, SHARED_NAME, "temporary");
    check(
      "temporarily deleted name disappears from the list",
      await waitForParticipant(page, SHARED_NAME, false),
    );
    check(
      "subtitle reports visible and temporarily hidden counts",
      await page.getByText("1 sichtbar, 1 temporär ausgeblendet.").isVisible().catch(() => false),
    );

    const storedAfterHide = await storedConfigs(page);
    const storedX = storedAfterHide.find((entry) => entry.id === MANUAL_X_ID);
    check(
      "the stored config still contains the temporarily hidden name",
      !!storedX && storedX.participants.includes(SHARED_NAME),
      JSON.stringify(storedX?.participants),
    );

    const serverX = await waitForSharedState(context, (state) => {
      const config = configById(state, MANUAL_X_ID);
      return !!config && config.participants.includes(SHARED_NAME);
    });
    check(
      "the server copy of the config still contains the temporarily hidden name",
      !!serverX,
    );

    // The hide survives a reload (session storage).
    await openManualConfig(page, MANUAL_X_ID);
    check(
      "the hide survives a page refresh (session scope)",
      await page.getByText("1 sichtbar, 1 temporär ausgeblendet.").isVisible().catch(() => false),
    );

    // Scope isolation: the same name stays visible in another game.
    await openManualConfig(page, MANUAL_Y_ID);
    const yVisible = await waitForParticipant(page, SHARED_NAME, true);
    check(
      "the same name stays visible in a different game (scope isolation)",
      yVisible,
    );

    // Draw exclusion: game X must never draw the hidden name.
    await openManualConfig(page, MANUAL_X_ID);
    await page.getByRole("button", { name: "Spielen", exact: true }).click();
    await page.getByRole("button", { name: "Random" }).waitFor({ state: "visible", timeout: 15_000 });
    await page.getByRole("button", { name: "Random" }).click();
    await page
      .getByText(X_ONLY, { exact: true })
      .first()
      .waitFor({ state: "visible", timeout: 15_000 });
    check(
      "the draw excludes the temporarily hidden name",
      (await page.getByText(X_ONLY, { exact: true }).count()) > 0 &&
        (await page.getByText(SHARED_NAME, { exact: true }).count()) === 0,
    );

    // Resetting the round restores temporarily hidden names.
    await page.getByRole("button", { name: "Neue Runde" }).click();
    await page
      .getByRole("button", { name: "Neue Runde starten" })
      .click();
    await page.waitForTimeout(500);
    await page
      .getByRole("button", { name: "Einrichtung" })
      .first()
      .click();
    await page
      .getByText("Spieleinrichtung", { exact: true })
      .waitFor({ state: "visible", timeout: 15_000 });
    check(
      "„Neue Runde“ restores the temporarily hidden name",
      await waitForParticipant(page, SHARED_NAME, true),
    );
    check(
      "subtitle shows no hidden count after the restore",
      await page.getByText("2 Name(n) in der Ziehung.").isVisible().catch(() => false),
    );

    // -----------------------------------------------------------------
    // C. Permanent delete on a manual game.
    // -----------------------------------------------------------------
    console.log("  · permanent delete (manual game)");
    await removeViaDialog(page, X_ONLY, "permanent");
    check(
      "permanently deleted name leaves the manual game list",
      await waitForParticipant(page, X_ONLY, false),
    );

    const storedAfterPermanent = await storedConfigs(page);
    const storedXAfter = storedAfterPermanent.find((entry) => entry.id === MANUAL_X_ID);
    check(
      "the stored config no longer contains the permanently deleted name",
      !!storedXAfter &&
        !storedXAfter.participants.includes(X_ONLY) &&
        storedXAfter.participants.includes(SHARED_NAME),
      JSON.stringify(storedXAfter?.participants),
    );

    await openManualConfig(page, MANUAL_X_ID);
    check(
      "the permanently deleted name stays gone after a refresh",
      !(await readParticipants(page)).includes(X_ONLY),
    );

    const serverAfterPermanent = await waitForSharedState(context, (state) => {
      const config = configById(state, MANUAL_X_ID);
      return !!config && !config.participants.includes(X_ONLY);
    });
    check(
      "the server copy no longer contains the permanently deleted name",
      !!serverAfterPermanent,
    );

    // -----------------------------------------------------------------
    // Cleanup.
    // -----------------------------------------------------------------
    console.log("  · cleanup");
    await openBoxes(page);
    await page.evaluate(
      ([key, xId, yId]) => {
        const raw = localStorage.getItem(key);
        let list: { id: string }[] = [];
        try {
          list = raw ? (JSON.parse(raw) as { id: string }[]) : [];
        } catch {
          list = [];
        }
        // Remove only the injected configs so nothing else is deleted on push.
        localStorage.setItem(
          key,
          JSON.stringify(list.filter((entry) => entry.id !== xId && entry.id !== yId)),
        );
        localStorage.setItem("dbs_shared_pending_v1", "1");
      },
      [CONFIGS_KEY, MANUAL_X_ID, MANUAL_Y_ID] as [string, string, string],
    );
    await page.reload();
    await page
      .getByRole("heading", { name: "Zufallsboxen" })
      .first()
      .waitFor({ state: "visible", timeout: 30_000 });

    // Best effort: wait until the injected configs vanish from the server.
    try {
      await waitForSharedState(
        context,
        (state) =>
          !state.data.boxConfigs.some(
            (entry) => entry.id === MANUAL_X_ID || entry.id === MANUAL_Y_ID,
          ),
        30_000,
      );
      console.log("    · injected configs removed from the server");
    } catch {
      console.log("    · injected configs still present on the server (left as is)");
    }

    if (groupId) {
      const deleteRes = await context.request.delete(`${BASE}/api/groups/${groupId}`);
      check(
        "test group deleted again",
        deleteRes.ok() || deleteRes.status() === 404,
        `status ${deleteRes.status()}`,
      );
    }

    await context.close();
  } finally {
    await browser?.close();
  }

  if (failures.length > 0) {
    console.error(`\nPARTICIPANT DELETE E2E FAILED: ${failures.length} check(s):`);
    failures.forEach((failure) => console.error(`  - ${failure}`));
    process.exitCode = 1;
  } else {
    console.log(`\nAll ${passed} participant deletion E2E checks passed.`);
  }
}

void run().catch((error) => {
  console.error("\nE2E ERROR:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
