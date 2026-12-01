// Connecting the test runner to a running Foundry server: reading its status, switching the
// active world, and joining that world as a Game Master in a Playwright-controlled browser.
//
// Settings come from the environment, or from tests/.env (see settings.mjs):
//   FOUNDRY_URL        the server (default http://localhost:30000)
//   FOUNDRY_USER       the GM user to join as (default: the first user whose name looks like a GM)
//   FOUNDRY_PASSWORD   that user's password (default: none)
//   FOUNDRY_ADMIN_KEY  the server's administrator password, needed only to switch worlds when one is set
// The settings import must stay first, so tests/.env is loaded before any setting is read.
import { SETTINGS_FILE } from "./settings.mjs";

export const FOUNDRY_URL = (process.env.FOUNDRY_URL ?? "http://localhost:30000").replace(/\/$/, "");

const JOIN_TIMEOUT_MS = 30_000;
const WORLD_READY_TIMEOUT_MS = 120_000;
const STATUS_POLL_MS = 1_000;
const WORLD_SWITCH_TIMEOUT_MS = 180_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The server's public status: `{ active, world, system, version, ... }`. `active` is false and
 * `world` is absent while the server is on its setup screen.
 */
export async function serverStatus() {
    try {
        const response = await fetch(`${FOUNDRY_URL}/api/status`);
        return response.ok ? await response.json() : null;
    } catch {
        return null;
    }
}

async function waitForStatus(predicate, description) {
    const deadline = Date.now() + WORLD_SWITCH_TIMEOUT_MS;
    while (Date.now() < deadline) {
        const status = await serverStatus();
        if (status && predicate(status)) return status;
        await sleep(STATUS_POLL_MS);
    }
    throw new Error(`Timed out waiting for Foundry to ${description}.`);
}

/** Picks the GM user from the join page's list (v14 names it userId, v13 userid). */
async function chooseUser(page) {
    const select = page.locator('select[name="userId"], select[name="userid"]').first();
    await select.waitFor({ timeout: JOIN_TIMEOUT_MS }).catch(() => {
        throw new Error(`No join page at ${FOUNDRY_URL}/join: is a world launched?`);
    });
    const users = await select.locator("option").evaluateAll((options) =>
        options.filter((option) => option.value).map((option) => ({ value: option.value, label: option.textContent.trim(), loggedIn: option.disabled })),
    );
    const wanted = process.env.FOUNDRY_USER;
    const user = wanted ? users.find((u) => u.label === wanted) : (users.find((u) => /game ?master|^gm$/i.test(u.label)) ?? users[0]);
    if (!user) throw new Error(`No user called ${wanted} on the join page (${users.map((u) => u.label).join(", ")}).`);
    // Foundry allows one session per user, and greys out a user who is logged in elsewhere
    if (user.loggedIn) throw new Error(`${user.label} is already logged in elsewhere. Log out there, leaving the world running, and try again.`);
    return { select, user };
}

/** Joins the launched world as the GM and waits until the game and canvas are ready. */
export async function joinWorld(page) {
    await page.goto(`${FOUNDRY_URL}/join`);
    const { select, user } = await chooseUser(page);
    await select.selectOption(user.value);
    if (process.env.FOUNDRY_PASSWORD) await page.locator('input[name="password"]').first().fill(process.env.FOUNDRY_PASSWORD);
    await page.locator('button[name="join"]').first().click();
    await page.waitForFunction(() => globalThis.game?.ready && globalThis.canvas?.ready, null, { timeout: WORLD_READY_TIMEOUT_MS });
    return user.label;
}

/**
 * Signs in to the setup screen with the administrator password when the server has one. Without
 * FOUNDRY_ADMIN_KEY this assumes the server has no administrator password.
 */
async function authoriseSetup(page) {
    await page.goto(`${FOUNDRY_URL}/setup`);
    if (!page.url().includes("/auth")) return;
    const key = process.env.FOUNDRY_ADMIN_KEY;
    if (!key) throw new Error(`Foundry asks for its administrator password to switch worlds. Set FOUNDRY_ADMIN_KEY in ${SETTINGS_FILE} (start from tests/.env.example) or in the environment.`);
    await page.locator('input[name="adminPassword"], input[name="adminKey"]').first().fill(key);
    await page.locator('button[type="submit"], button[name="action"]').first().click();
    await page.waitForURL(/\/setup/, { timeout: JOIN_TIMEOUT_MS });
}

/** Returns the server to its setup screen from a running world, as "Return to Setup" does. */
async function shutDownActiveWorld(page) {
    await joinWorld(page);
    await page.evaluate(() => game.shutDown());
    await waitForStatus((status) => !status.active, "return to its setup screen");
}

/** Asks the setup screen to launch a world, using the same request the setup page itself sends. */
async function launchWorld(page, worldId) {
    await authoriseSetup(page);
    const ok = await page.evaluate(async (world) => {
        const response = await fetch("/setup", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "launchWorld", world }),
        });
        return response.ok;
    }, worldId);
    if (!ok) throw new Error(`Foundry refused to launch the world ${worldId}.`);
    await waitForStatus((status) => status.active && status.world === worldId, `launch ${worldId}`);
}

/**
 * Makes `worldId` the active world, shutting down whichever world is running first.
 * Does nothing when that world is already active.
 */
export async function ensureWorld(page, worldId) {
    const status = await serverStatus();
    if (!status) throw new Error(`Foundry is not responding at ${FOUNDRY_URL}.`);
    if (status.active && status.world === worldId) return;
    if (status.active) await shutDownActiveWorld(page);
    await launchWorld(page, worldId);
}
