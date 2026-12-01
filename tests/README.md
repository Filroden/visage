# Visage integration tests

These tests run Visage inside real Foundry worlds. There are two suites, and `npm test` runs both in each world:

- **Token behaviour** (`visage-suite.js`) applies Visages through the public API and then does what core Foundry, game systems and other modules do to a token while a Visage is active: move it, save Token Config without changes, and resize or re-texture it from outside Visage. After each step it checks what the token shows and the original state that Visage restores when its stack is cleared.
- **Data and migration** (`data-suite.js`) checks Visage's storage: repairing legacy local data, saving, deleting, restoring and destroying local and global Visages, single writes per change, ownership checks, and recovery from an interrupted migration.

The tests are not part of the module and are excluded from `npm run pack`.

| File | Purpose |
| :--- | :--- |
| `visage-suite.js` | The token behaviour scenarios. Runs in the browser, inside Foundry. |
| `data-suite.js` | The data and migration tests. Runs in the browser, inside Foundry. |
| `run.mjs` | The runner. Opens a browser with Playwright, joins each world as the GM, runs the suite and prints the results. |
| `lib/foundry.mjs` | Connecting to Foundry: server status, switching worlds and joining a world. |
| `macros/` | Script macros for hands-on testing in a world (see `macros/README.md`). |

## Setting up (once)

1. `npm ci`
2. `npx playwright install chromium`

## Running

Start Foundry first. The runner connects to a running server; it does not start one.

| Command | What it does |
| :--- | :--- |
| `npm test` | Runs every scenario in the world that is already launched. |
| `npm test -- --worlds world-a,world-b` | Runs every scenario in each listed world, switching worlds as it goes. Use the world ids (folder names), not their titles. |
| `npm test -- --only "move"` | Runs only the tests (in either suite) whose name contains the text. |
| `npm test -- --headed` | Shows the browser window. Use it if the canvas fails to start headless, or to watch a run. |

The runner exits with code 1 if any scenario fails or a world can't be tested.

### Settings

| Environment variable | Default | Meaning |
| :--- | :--- | :--- |
| `FOUNDRY_URL` | `http://localhost:30000` | The Foundry server. |
| `FOUNDRY_USER` | The first user whose name looks like a GM | The Game Master user to join as. |
| `FOUNDRY_PASSWORD` | None | That user's password. |
| `FOUNDRY_ADMIN_KEY` | None | The server's administrator password. Needed only to switch worlds, and only if one is set. |
| `VISAGE_TEST_WORLDS` | None | A comma-separated list of world ids, used when `--worlds` isn't given. |

The GM user must not be logged in anywhere else (including the Foundry app's own window), because Foundry allows each user only one session.

## What the tests change in a world

The token suite creates a temporary actor called "Visage Test Actor", places tokens for it at the top-left of the scene being viewed, and saves test Visages: most are local to that actor, plus one global Visage called "Visage Test Global Shrink". The data suite creates temporary actors called "Visage Test Data Actor" and one temporary global Visage. Everything is deleted when a run ends. If a run is interrupted, the leftovers are removed at the start of the next run.

The data suite's migration test runs Visage's whole-world migration, which visits every actor and every unlinked token in the world. Each migration step is meant to be safe to repeat, but this is one more reason to use test worlds rather than campaign worlds.

## Running without the runner

Paste the whole of `visage-suite.js` or `data-suite.js` into a Script macro in any world and execute it as a GM. Results go to the browser console, and a notification gives the totals.

## Adding a test

Token behaviour goes in `SCENARIOS` in `visage-suite.js`; storage and migration go in `TESTS` in `data-suite.js`, where each test receives a fresh actor with no Visage data.

For a token scenario, add an entry to `SCENARIOS`. Each scenario receives a fresh, unlinked 2x2x2 token with the base texture and full alpha (set `linked: true` for an actor-linked token). The harness deletes the token afterwards.

- Use `expectEventually` and the `expect…` helpers, never a single read straight after an awaited call. Visage queues its updates per token, and Foundry animates some changes, so state settles shortly after the call returns.
- Use the outside-interaction helpers (`moveToken`, `resaveUnchanged`, `resizeExternally`, `retextureExternally`) to reproduce what other code does to a token. Add a helper there for any new kind of interaction.
- If a scenario needs a new Visage, add it to `FIXTURE_VISAGES` with a fixed 16-character id starting `VisageTest`.
- Use only core Foundry assets (`icons/svg/...`), so the suite works in every installation.
