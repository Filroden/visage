import { copyFiles } from "./copy.mjs";
import fs from "fs";

if (fs.existsSync("./dist")) {
    fs.rmSync("./dist", { recursive: true });
}

copyFiles(
    ".",
    "./dist",
    ["js", "json", "css", "hbs", "svg", "md", "html", "woff2", "txt"],
    [],
    // Folders that are never part of the module: build and test tooling, internal notes, the wiki
    // checkout and a Python virtual environment used by the video tooling. Names match at any depth.
    // The release workflow packs a fresh checkout where some of these are absent, but a local pack
    // would otherwise copy any of their .js, .json or .md files into dist.
    ["dist", "node_modules", ".git", ".github", "scripts", "tests", ".venv", "design", "wiki"],
    [
        "package.json",
        "package-lock.json",
        "eslint.config.js",
        "E2E-test-macro.js",
        ".DS_Store",
        ".gitignore",
        ".gitattributes",
        "ar.json",
        "ca.json",
        "cs.json",
        "cy.json",
        "de.json",
        "es-419.json",
        "es.json",
        "fa.json",
        "fi.json",
        "he.json",
        "hu.json",
        "it.json",
        "ja.json",
        "ko.json",
        "nl.json",
        "pl.json",
        "pt-br.json",
        "pt-pt.json",
        "ru.json",
        "sv.json",
        "tr.json",
        "uk.json",
        "zh-cn.json",
        "zh-tw.json",
    ],
)
    .then(() => {
        console.log("File copy operation completed successfully!");
    })
    .catch((error) => {
        console.error("Error during file copy operation:", error);
        process.exit(1);
    });
