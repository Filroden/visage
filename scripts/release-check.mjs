// Checks a build is ready to release. Runs, in order, stopping at the first failure:
//   1. npm run lint
//   2. npm run pack
//   3. a check of dist: nothing that belongs only to the working copy, and a VERSION.md row for
//      the version in dist/module.json (the release workflow publishes that row)
//   4. npm run test:all (Foundry must be running)
//
//   npm run release-check
//   npm run release-check -- --skip-tests     steps 1 to 3 only
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");

/** Names that must never appear anywhere in a release. */
const FORBIDDEN_NAMES = new Set(["tests", "design", "wiki", ".venv", "node_modules", "eslint.config.js", "E2E-test-macro.js"]);

/**
 * Runs an npm script with its output shown, and returns whether it succeeded.
 *
 * When this script is itself started by npm (`npm run release-check`), npm sets npm_execpath to its
 * own CLI script, which Node can run directly. That avoids a shell: on Windows npm is a .cmd file,
 * which can only be started through one, and Node warns (DEP0190) when arguments are passed to a
 * shell. Run directly with `node`, the script falls back to a single shell command with no
 * separate arguments, which does not trigger the warning.
 */
function npmRun(script) {
    console.log(`\n> npm run ${script}`);
    const npmCli = process.env.npm_execpath;
    const result = npmCli
        ? spawnSync(process.execPath, [npmCli, "run", script], { cwd: ROOT, stdio: "inherit" })
        : spawnSync(`npm run ${script}`, { cwd: ROOT, stdio: "inherit", shell: true });
    return result.status === 0;
}

/** Every path under a folder, relative to that folder. */
function listTree(folder) {
    const paths = [];
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const full = join(folder, entry.name);
        paths.push(full);
        if (entry.isDirectory()) paths.push(...listTree(full));
    }
    return paths;
}

function forbiddenPaths() {
    return listTree(DIST)
        .map((path) => relative(DIST, path))
        .filter((path) => path.split(/[\\/]/).some((part) => FORBIDDEN_NAMES.has(part)));
}

/** True if VERSION.md has the row the release workflow looks for. */
function hasVersionRow(version) {
    const changelog = readFileSync(join(ROOT, "VERSION.md"), "utf8");
    return changelog.split(/\r?\n/).some((line) => line.startsWith(`| **Version ${version}** |`));
}

function checkDist() {
    console.log("\n> checking dist");
    if (!existsSync(DIST)) return fail("dist does not exist.");
    const leaked = forbiddenPaths();
    if (leaked.length) return fail(`dist contains files that must not be released:\n  ${leaked.join("\n  ")}`);
    const { version } = JSON.parse(readFileSync(join(DIST, "module.json"), "utf8"));
    if (!hasVersionRow(version)) return fail(`VERSION.md has no row for version ${version}.`);
    console.log(`dist is clean, and VERSION.md has a row for ${version}.`);
    return true;
}

function fail(message) {
    console.error(message);
    return false;
}

function main() {
    const skipTests = process.argv.includes("--skip-tests");
    const steps = [() => npmRun("lint"), () => npmRun("pack"), checkDist];
    if (!skipTests) steps.push(() => npmRun("test:all"));
    for (const step of steps) {
        if (!step()) {
            console.error("\nRelease check failed.");
            process.exitCode = 1;
            return;
        }
    }
    console.log(skipTests ? "\nRelease check passed (tests skipped)." : "\nRelease check passed.");
}

main();
