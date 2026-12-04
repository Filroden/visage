// Runs the Visage integration test suites in one or more Foundry worlds: token behaviour
// (tests/visage-suite.js), appearance (tests/appearance-suite.js), automation
// (tests/automation-suite.js), players and permissions (tests/players-suite.js), two GMs
// (tests/gms-suite.js), effects (tests/effects-suite.js), then data and migration
// (tests/data-suite.js). The players suite works through a second browser session joined as a
// player, and the two-GM suite through another joined as a second GM; the runner opens each the
// first time a suite asks for it.
//
//   npm test                                   the world that is already launched
//   npm run test:all                           each of the three test worlds in turn
//   npm test -- --worlds dnd5e-test,rmu-test   each listed world in turn (by world id)
//   npm test -- --only "moves"                 only tests whose name contains the text
//   npm test -- --suite automation,effects     only the listed suites (in their usual order)
//   npm test -- --headed                       show the browser window
//   npm test -- --describe                     print system facts for writing a system profile
//
// Worlds can also be listed in VISAGE_TEST_WORLDS (comma-separated). Each run writes a JSON report
// to design/test-results/. The process exits with code 1 if any test fails or a world cannot be
// tested, so it can gate a release script. See tests/README.md for setup and connection settings.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { FOUNDRY_URL, PLAYER_USER, SECOND_GM_USER, ensureWorld, joinAsPlayer, joinAsSecondGM, joinWorld, restoreServer, serverStatus } from "./lib/foundry.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(HERE, "..", "design", "test-results");

const read = (...parts) => readFileSync(join(HERE, ...parts), "utf8");

/** Loaded before any suite; every suite builds on it. */
const HELPERS_SOURCE = read("lib", "browser-helpers.js");

/**
 * The suites, in the order they run in each world. The data suite runs last because its migration
 * test runs Visage's whole-world migration, which should not run between token scenarios.
 */
const SUITES = [
    { name: "token", file: "visage-suite.js", global: "VisageTestSuite" },
    { name: "appearance", file: "appearance-suite.js", global: "VisageAppearanceSuite" },
    { name: "automation", file: "automation-suite.js", global: "VisageAutomationSuite" },
    { name: "players", file: "players-suite.js", global: "VisagePlayersSuite" },
    { name: "gms", file: "gms-suite.js", global: "VisageGmsSuite" },
    { name: "effects", file: "effects-suite.js", global: "VisageEffectsSuite" },
    { name: "data", file: "data-suite.js", global: "VisageDataSuite" },
].map((suite) => ({ ...suite, source: read(suite.file) }));

/** The whole suite in one world may take a while: fixtures, animations and several moves per scenario. */
const SUITE_TIMEOUT_MS = 300_000;

/** A typical desktop window, so the canvas and sidebar lay out as they would for a GM. */
const VIEWPORT = { width: 1600, height: 900 };

/**
 * Headless Chromium has no GPU, and Foundry's canvas needs WebGL, so it falls back to the
 * SwiftShader software renderer. A headed run uses the real GPU and needs no flags.
 */
const HEADLESS_GL_ARGS = ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"];

/** Browsers block sound until the user interacts with the page; the effects tests need sound. */
const AUDIO_ARGS = ["--autoplay-policy=no-user-gesture-required"];

/**
 * Foundry also holds back sound until it sees the user interact with the page. A key press that
 * no Foundry shortcut uses stands in for that interaction.
 */
const unlockAudio = (page) => page.keyboard.press("Shift");

function parseArguments(argv) {
    const options = { worlds: [], suites: [], only: "", headed: false, describe: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--headed") options.headed = true;
        else if (arg === "--describe") options.describe = true;
        else if (arg === "--worlds") options.worlds = splitList(argv[++i]);
        else if (arg === "--only") options.only = argv[++i] ?? "";
        else if (arg === "--suite") options.suites = splitList(argv[++i]);
        else throw new Error(`Unknown option: ${arg}`);
    }
    if (!options.worlds.length) options.worlds = splitList(process.env.VISAGE_TEST_WORLDS);
    checkSuiteNames(options.suites);
    return options;
}

/** Stops the run before it starts if --suite names a suite that doesn't exist. */
function checkSuiteNames(names) {
    const known = SUITES.map((suite) => suite.name);
    const unknown = names.filter((name) => !known.includes(name.toLowerCase()));
    if (unknown.length) throw new Error(`Unknown suite: ${unknown.join(", ")}. The suites are: ${known.join(", ")}.`);
}

/**
 * The suites to run: those named with --suite, or all of them. They always run in the order of
 * SUITES, whatever order they were named in, so a suite sees the same state it does in a full run.
 */
function selectedSuites(names) {
    if (!names.length) return SUITES;
    const wanted = new Set(names.map((name) => name.toLowerCase()));
    return SUITES.filter((suite) => wanted.has(suite.name));
}

function splitList(value) {
    return (value ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
}

/** The profile for a system, or the default profile when the system has none. */
function profileSource(systemId) {
    const file = existsSync(join(HERE, "systems", `${systemId}.js`)) ? `${systemId}.js` : "default.js";
    return read("systems", file);
}

const MENTIONS_VISAGE = /visage/i;

/**
 * Collects console errors and uncaught page errors that mention Visage, which often explain a
 * failed expectation. An uncaught error counts if its message or its stack does (a stack through
 * modules/visage/ means Visage's code was involved). Errors from Foundry or other packages that
 * never touch Visage are left out, so they don't bury the ones that matter.
 */
function watchConsole(page, messages = [], prefix = "") {
    page.on("console", (message) => {
        if (message.type() === "error" && MENTIONS_VISAGE.test(message.text())) messages.push(`${prefix}${message.text()}`);
    });
    page.on("pageerror", (error) => {
        if (MENTIONS_VISAGE.test(`${error.message}\n${error.stack ?? ""}`)) messages.push(`${prefix}${error.message}`);
    });
    return messages;
}

/**
 * Another browser session joined as a second user: the player, for tests of what a player can and
 * can't do, or a second GM, for tests with two GMs connected. It is opened the first time a suite
 * asks for it, so runs without those tests don't need the user. The shared helpers are loaded into
 * it too, so code run there can use VisageTestKit. Its console errors are recorded with the main
 * GM's, marked with the user's name.
 *
 * It can be closed and opened again. The two-GM suite closes the second GM's session when it ends,
 * so the suites after it run with one GM connected (which GM writes stacks, and runs automation,
 * depends on who is connected).
 * @param {import("playwright").Browser} browser
 * @param {string[]} consoleErrors
 * @param {string} userName - For marking console errors.
 * @param {(page: import("playwright").Page) => Promise<string>} join - Joins the world as the user.
 */
function userSession(browser, consoleErrors, userName, join) {
    let opening = null;
    let context = null;

    async function open() {
        context = await browser.newContext({ viewport: VIEWPORT });
        const page = await context.newPage();
        watchConsole(page, consoleErrors, `[${userName}] `);
        await join(page);
        await unlockAudio(page);
        page.setDefaultTimeout(SUITE_TIMEOUT_MS);
        await page.addScriptTag({ content: HELPERS_SOURCE });
        return page;
    }

    async function close() {
        const closing = context;
        context = null;
        opening = null;
        await closing?.close();
    }

    return { page: () => (opening ??= open()), close };
}

/**
 * Lets suites in the main GM's page run code in another session: the page calls
 * globalThis[name](source, args), where source is a function's source text. The function runs in
 * the other session's page with args, and its (serialisable) result is returned to the main page.
 */
async function exposeSession(page, name, session) {
    await page.exposeFunction(name, async (source, args) => {
        const otherPage = await session.page();
        return otherPage.evaluate(
            ({ code, input }) => {
                const fn = new Function(`return (${code});`)();
                return fn(input);
            },
            { code: source, input: args },
        );
    });
}

/** Joins the world and loads the shared helpers and the system profile into the page. */
async function prepareWorld(page, worldId) {
    if (worldId) await ensureWorld(page, worldId);
    await joinWorld(page);
    await unlockAudio(page);
    await page.evaluate(() => {
        globalThis.VISAGE_TEST_RUNNER = true;
    });
    page.setDefaultTimeout(SUITE_TIMEOUT_MS);
    const systemId = await page.evaluate(() => game.system.id);
    await page.addScriptTag({ content: HELPERS_SOURCE });
    await page.addScriptTag({ content: profileSource(systemId) });
}

/** Injects one suite into the page and runs it, returning its report. */
async function runSuite(page, suite, only) {
    await page.addScriptTag({ content: suite.source });
    return page.evaluate(
        async ({ name, filter }) => {
            const entry = globalThis[name];
            return { title: entry.title, ...(await entry.run({ only: filter })) };
        },
        { name: suite.global, filter: only },
    );
}

/**
 * Opens a fresh browser session for one world and runs `work` in it. Errors become part of the
 * returned report, so one broken world doesn't stop the others.
 */
async function inWorld(browser, worldId, work) {
    const context = await browser.newContext({ viewport: VIEWPORT });
    const page = await context.newPage();
    const consoleErrors = watchConsole(page);
    const player = userSession(browser, consoleErrors, PLAYER_USER, joinAsPlayer);
    const secondGM = userSession(browser, consoleErrors, SECOND_GM_USER, joinAsSecondGM);
    try {
        await exposeSession(page, "visageRunAsPlayer", player);
        await exposeSession(page, "visageRunAsSecondGM", secondGM);
        await page.exposeFunction("visageCloseSecondGM", () => secondGM.close());
        await prepareWorld(page, worldId);
        return { world: worldId, ...(await work(page)), consoleErrors };
    } catch (error) {
        return { world: worldId, error: error.message, consoleErrors };
    } finally {
        // The other users leave first, so the next world can be launched without anyone in this one
        await player.close();
        await secondGM.close();
        await context.close();
    }
}

async function testWorld(page, { only, suites: names }) {
    const suites = [];
    for (const suite of selectedSuites(names)) suites.push(await runSuite(page, suite, only));
    return { environment: suites[0]?.environment, suites };
}

async function describeWorld(page) {
    return { description: await page.evaluate(() => globalThis.VisageTestKit.describeSystem()) };
}

const countStatus = (results, status) => results.filter((result) => result.status === status).length;

/** Known failures are only mentioned when there are some, to keep the usual line short. */
const formatCounts = ({ passed, failed, skipped, known }) => {
    const knownText = known ? `, ${known} known ${known === 1 ? "failure" : "failures"}` : "";
    return `${passed} passed, ${failed} failed, ${skipped} skipped${knownText}`;
};

/** Prints one suite's results and returns its counts. */
function printSuite({ title, error, results }) {
    console.log(`  ${title}`);
    for (const result of results) {
        if (result.status === "passed") console.log(`    PASS  ${result.name}`);
        else if (result.status === "skipped") console.log(`    SKIP  ${result.name}\n          ${result.reason}`);
        else if (result.status === "known") console.log(`    KNOWN ${result.name}\n          ${result.issue}\n          ${result.error}`);
        else console.log(`    FAIL  ${result.name}\n          ${result.error}`);
    }
    if (error) console.log(`    ERROR ${error}`);
    const counts = {
        passed: countStatus(results, "passed"),
        failed: countStatus(results, "failed") + (error ? 1 : 0),
        skipped: countStatus(results, "skipped"),
        known: countStatus(results, "known"),
    };
    console.log(`    ${formatCounts(counts)}`);
    return counts;
}

function printHeading(report) {
    const env = report.environment ?? {};
    const parts = [report.world ?? env.world ?? "(launched world)", env.system, env.foundry && `Foundry ${env.foundry}`, env.visage && `Visage ${env.visage}`, env.profile && `profile ${env.profile}`];
    console.log(`\n${parts.filter(Boolean).join(" | ")}`);
}

/** Prints one world's report and returns its counts. */
function printWorld(report) {
    printHeading(report);
    const totals = { passed: 0, failed: 0, skipped: 0, known: 0 };
    for (const suite of report.suites ?? []) {
        const counts = printSuite(suite);
        for (const key of Object.keys(totals)) totals[key] += counts[key];
    }
    if (report.error) {
        console.log(`  ERROR ${report.error}`);
        totals.failed++;
    }
    if (report.consoleErrors.length) {
        console.log("  Console errors mentioning Visage:");
        for (const message of report.consoleErrors) console.log(`        ${message}`);
    }
    return totals;
}

/** Writes the run's full report to design/test-results/, named by the time the run started. */
function writeResults(startedAt, worlds) {
    mkdirSync(RESULTS_DIR, { recursive: true });
    const file = join(RESULTS_DIR, `${startedAt.toISOString().replaceAll(":", "-")}.json`);
    writeFileSync(file, JSON.stringify({ startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), foundryUrl: FOUNDRY_URL, worlds }, null, 2));
    return file;
}

async function runTests(browser, options, targets) {
    const startedAt = new Date();
    const worlds = [];
    const totals = { passed: 0, failed: 0, skipped: 0, known: 0 };
    for (const worldId of targets) {
        const report = await inWorld(browser, worldId, (page) => testWorld(page, options));
        worlds.push(report);
        const counts = printWorld(report);
        for (const key of Object.keys(totals)) totals[key] += counts[key];
    }
    const file = writeResults(startedAt, worlds);
    console.log(`\n${formatCounts(totals)}. Report: ${file}`);
    return totals.failed;
}

async function runDescribe(browser, targets) {
    let problems = 0;
    for (const worldId of targets) {
        const report = await inWorld(browser, worldId, describeWorld);
        console.log(`\n${report.world ?? "(launched world)"}`);
        if (report.error) {
            console.log(`  ERROR ${report.error}`);
            problems++;
        } else console.log(JSON.stringify(report.description, null, 2));
    }
    return problems;
}

/**
 * After a run that switched worlds, puts the server back as it was before the run (see
 * restoreServer). Any Foundry window that was open during the run lost its connection when the
 * worlds changed, so it needs a refresh either way; this makes the refresh land where it was.
 */
async function returnServer(browser, before) {
    const context = await browser.newContext({ viewport: VIEWPORT });
    try {
        const where = await restoreServer(await context.newPage(), before);
        console.log(`Returned the server to ${where}.`);
    } catch (error) {
        console.log(`Could not return the server to how it was before the run: ${error.message}`);
    } finally {
        await context.close();
    }
}

async function main() {
    const options = parseArguments(process.argv.slice(2));
    const before = await serverStatus();
    if (!before) throw new Error(`Foundry is not responding at ${FOUNDRY_URL}. Start it first.`);

    const browser = await chromium.launch({ headless: !options.headed, args: options.headed ? AUDIO_ARGS : [...HEADLESS_GL_ARGS, ...AUDIO_ARGS] });
    const targets = options.worlds.length ? options.worlds : [null];
    try {
        const problems = options.describe ? await runDescribe(browser, targets) : await runTests(browser, options, targets);
        process.exitCode = problems ? 1 : 0;
    } finally {
        if (options.worlds.length) await returnServer(browser, before);
        await browser.close();
    }
}

main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
});
