import js from "@eslint/js";
import globals from "globals";

export default [
    // Generated output, dependencies and working-copy folders that are not part of the module source.
    {
        // tests/macros holds Script macro bodies, which use top-level await, return and the
        // macro's scope object, so they do not parse as modules.
        ignores: ["dist/", "packs/", "unpacked/", "design/", "wiki/", ".venv/", "tests/macros/"],
    },
    js.configs.recommended,
    {
        files: ["**/*.js", "**/*.mjs"],
        languageOptions: {
            ecmaVersion: "latest",
            sourceType: "module",
            globals: {
                ...globals.browser,
                // Foundry VTT Globals
                foundry: "readonly",
                game: "readonly",
                canvas: "readonly",
                ui: "readonly",
                Hooks: "readonly",
                FilePicker: "readonly",
                AudioHelper: "readonly",
                VideoHelper: "readonly",
                PIXI: "readonly",
                Actor: "readonly",
                Item: "readonly",
                Scene: "readonly",
                Token: "readonly",
                User: "readonly",
                ChatMessage: "readonly",
                Macro: "readonly",
                Roll: "readonly",
                Config: "readonly",
                Handlebars: "readonly",
                jQuery: "readonly",
                renderTemplate: "readonly",
                CONFIG: "readonly",
                fromUuid: "readonly",
                fromUuidSync: "readonly",
                // Hosting & Module Globals
                ForgeVTT: "readonly",
                Sequencer: "readonly",
                Sequence: "readonly",
                Trowel: "readonly",
                TokenMagic: "readonly",
            },
        },
        rules: {
            "no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
            "no-debugger": "warn",
            "no-console": "off", // Set to "warn" if you want to find left-over logs
        },
    },
    // --- Override for Node.js build and test-runner scripts ---
    {
        files: ["scripts/**/*.mjs", "tests/**/*.mjs"],
        languageOptions: {
            globals: {
                ...globals.node, // This explicitly allows 'process', '__dirname', etc.
            },
        },
    },
];
