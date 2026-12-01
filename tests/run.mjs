// Runs the Visage integration test suites in one or more Foundry worlds: the token behaviour suite
// (tests/visage-suite.js), then the data and migration suite (tests/data-suite.js).
//
//   npm test                                   the world that is already launched
//   npm test -- --worlds dnd5e-test,rmu-test   each listed world in turn (by world id)
//   npm test -- --only "moves"                 only tests whose name contains the text
//   npm test -- --headed                       show the browser window
//
// Worlds can also be listed in VISAGE_TEST_WORLDS (comma-separated). The process exits with code 1
// if any scenario fails or a world cannot be tested, so it can gate a release script.
// See tests/README.md for setup and the Foundry connection settings.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { FOUNDRY_URL, ensureWorld, joinWorld, serverStatus } from "./lib/foundry.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
/**
 * The suites, in the order they run in each world. The data suite runs last because its migration
 * test runs Visage's whole-world migration, which should not run between token scenarios.
 */
const SUITES = [
    { title: "Token behaviour", file: "visage-suite.js", global: "VisageTestSuite" },
    { title: "Data and migration", file: "data-suite.js", global: "VisageDataSuite" },
].map((suite) => ({ ...suite, source: readFileSync(join(HERE, suite.file), "utf8") }));

/** The whole suite in one world may take a while: fixtures, animations and several moves per scenario. */
const SUITE_TIMEOUT_MS = 300_000;

/** A typical desktop window, so the canvas and sidebar lay out as they would for a GM. */
const VIEWPORT = { width: 1600, height: 900 };

/**
 * Headless Chromium has no GPU, and Foundry's canvas needs WebGL, so it falls back to the
 * SwiftShader software renderer. A headed run uses the real GPU and needs no flags.
 */
const HEADLESS_GL_ARGS = ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"];

function parseArguments(argv) {
    const options = { worlds: [], only: "", headed: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--headed") options.headed = true;
        else if (arg === "--worlds") options.worlds = splitList(argv[++i]);
        else if (arg === "--only") options.only = argv[++i] ?? "";
        else throw new Error(`Unknown option: ${arg}`);
    }
    if (!options.worlds.length) options.worlds = splitList(process.env.VISAGE_TEST_WORLDS);
    return options;
}

function splitList(value) {
    return (value ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
}

/** Collects console errors that mention Visage, which often explain a failed expectation. */
function watchConsole(page) {
    const messages = [];
    page.on("console", (message) => {
        if (message.type() === "error" && /visage/i.test(message.text())) messages.push(message.text());
    });
    page.on("pageerror", (error) => messages.push(error.message));
    return messages;
}

/** Injects one suite into the page and runs it, returning its report. */
async function runSuite(page, suite, only) {
    await page.addScriptTag({ content: suite.source });
    const report = await page.evaluate(({ name, filter }) => globalThis[name].run({ only: filter }), { name: suite.global, filter: only });
    return { title: suite.title, ...report };
}

async function runInWorld(browser, worldId, only) {
    const context = await browser.newContext({ viewport: VIEWPORT });
    const page = await context.newPage();
    const consoleErrors = watchConsole(page);
    const suites = [];
    try {
        if (worldId) await ensureWorld(page, worldId);
        await joinWorld(page);
        await page.evaluate(() => {
            globalThis.VISAGE_TEST_RUNNER = true;
        });
        page.setDefaultTimeout(SUITE_TIMEOUT_MS);
        for (const suite of SUITES) suites.push(await runSuite(page, suite, only));
        return { environment: suites[0].environment, error: null, suites, consoleErrors };
    } catch (error) {
        return { environment: suites[0]?.environment ?? { world: worldId ?? "(launched world)" }, error: error.message, suites, consoleErrors };
    } finally {
        await context.close();
    }
}

/** Prints one suite's results and returns how many problems it had. */
function printSuite({ title, error, results }) {
    console.log(`  ${title}`);
    for (const result of results) {
        console.log(result.passed ? `    PASS  ${result.name}` : `    FAIL  ${result.name}\n          ${result.error}`);
    }
    if (error) console.log(`    ERROR ${error}`);
    const failed = results.filter((result) => !result.passed).length;
    console.log(`    ${results.length - failed} passed, ${failed} failed`);
    return failed + (error ? 1 : 0);
}

/** Prints one world's report and returns how many problems it had. */
function printReport({ environment, error, suites, consoleErrors }) {
    const heading = [environment.world, environment.system, environment.foundry && `Foundry ${environment.foundry}`, environment.visage && `Visage ${environment.visage}`];
    console.log(`\n${heading.filter(Boolean).join(" | ")}`);
    let problems = 0;
    for (const suite of suites) problems += printSuite(suite);
    if (error) {
        console.log(`  ERROR ${error}`);
        problems++;
    }
    if (consoleErrors.length) {
        console.log("  Console errors mentioning Visage:");
        for (const message of consoleErrors) console.log(`        ${message}`);
    }
    return problems;
}

async function main() {
    const options = parseArguments(process.argv.slice(2));
    if (!(await serverStatus())) throw new Error(`Foundry is not responding at ${FOUNDRY_URL}. Start it first.`);

    const browser = await chromium.launch({ headless: !options.headed, args: options.headed ? [] : HEADLESS_GL_ARGS });
    let problems = 0;
    try {
        const targets = options.worlds.length ? options.worlds : [null];
        for (const worldId of targets) {
            const report = await runInWorld(browser, worldId, options.only);
            problems += printReport(report);
        }
    } finally {
        await browser.close();
    }
    console.log(problems ? `\n${problems} problem(s) found.` : "\nAll tests passed.");
    process.exitCode = problems ? 1 : 0;
}

main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
});
