// Connecting the test runner to a running Foundry server: reading its status, switching the
// active world, and joining that world as a Game Master (and, for player tests, as a player) in
// a Playwright-controlled browser.
//
// Settings come from the environment, or from tests/.env (see settings.mjs):
//   FOUNDRY_URL              the server (default http://localhost:30000)
//   FOUNDRY_USER             the GM user to join as (default: the first user whose name looks like a GM)
//   FOUNDRY_PASSWORD         that user's password (default: none)
//   FOUNDRY_PLAYER           the player user that player tests join as (default: Player 2)
//   FOUNDRY_PLAYER_PASSWORD  that user's password (default: none)
//   FOUNDRY_SECOND_GM        the second GM user that two-GM tests join as (default: Assistant GM)
//   FOUNDRY_SECOND_GM_PASSWORD  that user's password (default: none)
//   FOUNDRY_ADMIN_KEY        the server's administrator password, needed only to switch worlds when one is set
// The settings import must stay first, so tests/.env is loaded before any setting is read.
import { SETTINGS_FILE } from "./settings.mjs";

export const FOUNDRY_URL = (process.env.FOUNDRY_URL ?? "http://localhost:30000").replace(/\/$/, "");

/** The player user that player tests join as, in a second browser session. */
export const PLAYER_USER = process.env.FOUNDRY_PLAYER || "Player 2";

/** The second GM user that two-GM tests join as, in another browser session. */
export const SECOND_GM_USER = process.env.FOUNDRY_SECOND_GM || "Assistant GM";

const JOIN_TIMEOUT_MS = 30_000;
const WORLD_READY_TIMEOUT_MS = 120_000;
const STATUS_POLL_MS = 1_000;
const WORLD_SWITCH_TIMEOUT_MS = 180_000;

const NAVIGATION_ATTEMPTS = 3;
const NAVIGATION_RETRY_DELAY_MS = 1_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Loads a page, trying again when the browser aborts the navigation. Straight after a world shuts
 * down, the page can still be following Foundry's own redirect to the setup screen, and Chrome
 * cancels one of the two navigations (net::ERR_ABORTED). Any other error is not retried.
 */
async function gotoPage(page, url) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await page.goto(url);
        } catch (error) {
            if (attempt >= NAVIGATION_ATTEMPTS || !String(error?.message).includes("ERR_ABORTED")) throw error;
            await sleep(NAVIGATION_RETRY_DELAY_MS);
        }
    }
}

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

/** User names are matched ignoring case and spaces, so "Player 2" finds a user called "Player2". */
const normaliseUserName = (name) => name.replaceAll(/\s+/g, "").toLowerCase();

const sameUserName = (label, wanted) => normaliseUserName(label) === normaliseUserName(wanted);

/**
 * Picks a user from the join page's list (v14 names it userId, v13 userid): the named user, or
 * without a name the first user whose name looks like a GM.
 */
async function chooseUser(page, wanted) {
    const select = page.locator('select[name="userId"], select[name="userid"]').first();
    await select.waitFor({ timeout: JOIN_TIMEOUT_MS }).catch(() => {
        throw new Error(`No join page at ${FOUNDRY_URL}/join: is a world launched?`);
    });
    const users = await select.locator("option").evaluateAll((options) =>
        options.filter((option) => option.value).map((option) => ({ value: option.value, label: option.textContent.trim(), loggedIn: option.disabled })),
    );
    const user = wanted ? users.find((u) => sameUserName(u.label, wanted)) : (users.find((u) => /game ?master|^gm$/i.test(u.label)) ?? users[0]);
    if (!user) throw new Error(`No user called ${wanted} on the join page (${users.map((u) => u.label).join(", ")}).`);
    // Foundry allows one session per user, and greys out a user who is logged in elsewhere
    if (user.loggedIn) throw new Error(`${user.label} is already logged in elsewhere. Log out there, leaving the world running, and try again.`);
    return { select, user };
}

/**
 * Joins the launched world and waits until the game is ready.
 * @param {import("playwright").Page} page
 * @param {Object} [options]
 * @param {string} [options.userName] - The user to join as (default FOUNDRY_USER, else the GM).
 * @param {string} [options.password] - That user's password (default FOUNDRY_PASSWORD).
 * @param {boolean} [options.needsCanvas=true] - Also wait for the canvas. A player only has a
 *   canvas once a scene is active, so player sessions don't wait for it.
 * @returns {Promise<string>} The name of the user joined as.
 */
export async function joinWorld(page, { userName = process.env.FOUNDRY_USER, password = process.env.FOUNDRY_PASSWORD, needsCanvas = true } = {}) {
    await gotoPage(page, `${FOUNDRY_URL}/join`);
    const { select, user } = await chooseUser(page, userName);
    await select.selectOption(user.value);
    if (password) await page.locator('input[name="password"]').first().fill(password);
    await page.locator('button[name="join"]').first().click();
    await page.waitForFunction((canvasNeeded) => globalThis.game?.ready && (!canvasNeeded || globalThis.canvas?.ready), needsCanvas, { timeout: WORLD_READY_TIMEOUT_MS });
    return user.label;
}

/** Joins the launched world as the player user that player tests use. */
export const joinAsPlayer = (page) => joinWorld(page, { userName: PLAYER_USER, password: process.env.FOUNDRY_PLAYER_PASSWORD, needsCanvas: false });

/**
 * Joins the launched world as the second GM user that two-GM tests use. Like a player session, it
 * doesn't wait for the canvas: the tests show it the test scene themselves.
 */
export const joinAsSecondGM = (page) => joinWorld(page, { userName: SECOND_GM_USER, password: process.env.FOUNDRY_SECOND_GM_PASSWORD, needsCanvas: false });

/**
 * Signs in to the setup screen with the administrator password when the server has one. Without
 * FOUNDRY_ADMIN_KEY this assumes the server has no administrator password.
 */
async function authoriseSetup(page) {
    await gotoPage(page, `${FOUNDRY_URL}/setup`);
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
 * Puts the server back as it was before a run that switched worlds: the world that was running
 * then is launched again, or, if the server was on its setup screen, the running world is shut
 * down.
 * @param {import("playwright").Page} page
 * @param {Object|null} before - serverStatus() from before the run.
 * @returns {Promise<string>} What the server was returned to, in words.
 */
export async function restoreServer(page, before) {
    if (before?.active && before.world) {
        await ensureWorld(page, before.world);
        return before.world;
    }
    const status = await serverStatus();
    if (status?.active) await shutDownActiveWorld(page);
    return "its setup screen";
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
