# Visage test macros

Script macros for running checks by hand inside a Foundry world. Each file is the body of one Script macro: create a Script macro with the name below, paste the file's contents in, and execute it as a GM. The files use top-level `await`, `return` and the `scope` object that Foundry provides to macros, so they only run as macros. They are excluded from linting and from `npm run pack`.

| File | Macro name | Purpose |
| :--- | :--- | :--- |
| `e2e-visual-suite.js` | Visage: E2E Visual Suite | Applies a sequence of Visages to the selected token so that the changes can be watched on the canvas (lights, images, size, scale, anchor offsets, mirroring, rings, disposition, portrait, name), and reports pass or fail on the token data after each step. Used for hands-on user testing. |
| `regression-suite.js` | Visage: Regression Suite | Storage and migration checks for local and global Visage data. Superseded by `tests/data-suite.js`, which `npm test` runs automatically. |
| `combined-test-suite.js` | Visage: Combined Test Suite | Runs the two macros above (by macro name) and whispers one combined report to chat. Superseded by `npm test`. |

## Requirements of the E2E visual suite

The visual suite needs:

- a token selected on the canvas;
- a global Visage library containing the specific Visages its Phase 2 refers to by id (the bear identity, torch, ape, alligator, scale, anchor, size, ghost, disposition, portrait, mirror, ring and name Visages).

Phase 2 steps whose Visage is missing from the library fail rather than being skipped, so run it in a world whose library has those ids.
