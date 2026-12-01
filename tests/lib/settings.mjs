// Loads local test settings from tests/.env into process.env before the runner reads them.
//
// tests/.env is ignored by git, so passwords never reach the repository. Each line is KEY=VALUE;
// blank lines and lines starting with # are ignored, and a value may be wrapped in single or double
// quotes. An empty value is skipped, so the setting keeps its default. A variable already set in the
// environment wins over the file, so a one-off value can still be given on the command line. tests/.env.example lists the settings the runner reads.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const SETTINGS_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", ".env");

const LINE = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;
const QUOTED = /^(["'])(.*)\1$/;

function parseLine(line) {
    if (/^\s*(#|$)/.test(line)) return null;
    const match = LINE.exec(line);
    if (!match) return null;
    const [, key, raw] = match;
    return [key, QUOTED.exec(raw)?.[2] ?? raw];
}

function loadSettings() {
    if (!existsSync(SETTINGS_FILE)) return;
    for (const line of readFileSync(SETTINGS_FILE, "utf8").split(/\r?\n/)) {
        const entry = parseLine(line);
        if (!entry || entry[1] === "") continue;
        if (process.env[entry[0]] === undefined) process.env[entry[0]] = entry[1];
    }
}

loadSettings();
