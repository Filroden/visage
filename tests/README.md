# Visage integration tests

These tests run Visage inside real Foundry worlds. There are eight suites, and `npm test` runs them all in each world:

- **Token behaviour** (`visage-suite.js`) applies Visages through the public API and then does what core Foundry, game systems and other modules do to a token while a Visage is active: move it, save Token Config without changes, and resize or re-texture it from outside Visage. After each step it checks what the token shows and the original state that Visage restores when its stack is cleared.
- **Appearance** (`appearance-suite.js`) applies, stacks, removes and reverts each appearance property: light, scale, mirroring, anchors, dynamic rings, disposition, opacity, rotation lock, depth, portraits, wildcard textures and switching identity. Every scenario checks that the token ends up exactly as it started. It also covers a game system resizing a token while a Visage is active, and PF2e's link between token size and creature size.
- **Automation** (`automation-suite.js`) saves Visages with automation rules and checks that Visage applies and removes them as the conditions change: statuses, attributes (every operator, percentages, text and true/false values, and the system's hit points), and every event (combat, targeting, facing, elevation, global light, darkness, regions, time of day, weather and visibility). It also covers AND and OR, disabled conditions, priority, rapid changes, editing or switching off an active rule, linked tokens and global Visages. Anything a scenario changes outside the test scene (world time, Visage's calendar settings, combats, targets) is put back afterwards.
- **Players and permissions** (`players-suite.js`) acts as a player, through a second browser session, on tokens the player owns. It checks what a player can apply, remove, switch off and revert, and what their list shows, for visible and hidden local Visages and public and private global Visages; that Visages the GM applied and hid from players stay in place; that GM-only mode stops players using Visage through the API; that a player can't create global Visages; that a player's own moves and resizes keep the base size right while a Visage is active; and that a status the player adds triggers the GM's automation. It also sends changes straight to Visage's stack writer from the player's session (written by the GM's client to the token's current stack, also while the GM views another scene, and refused for hidden Visages and tokens the player doesn't own), and has the player and the GM change the same token at the same moment.
- **Audiences** (`audiences-suite.js`) gives overlays an audience (shown to only some tokens, or to everyone except some) through the API. It checks that the token's document shows only what everyone sees; that a layer with an audience leaves its size and portrait out, for everyone, until it's shown to everyone again; that identities, and Visages that only change what every token shares, can't have an audience; the forms the API takes an audience in, including the user's targets; that applying a Visage again keeps its audience; through the player's session, that a player can set audiences on tokens they own, not on others, and not when the GM has turned that off; that each client shows its own view (the player's follows the tokens they control, or with none the tokens with sight they observe; the GM sees the public appearance until controlling a token), on the token, its nameplate and the combat tracker, and that changing control writes nothing; and that nothing the player's client writes (an echo of what it shows, `toObject()`, a flag, a move, Visage's own changes) saves what only the player sees, while a real change is still saved.
- **Two GMs** (`gms-suite.js`) acts as a second GM, through another browser session. It checks that both GMs agree which of them is the active GM, that the other GM's stack changes are written by the active GM, that both GMs changing the same token at the same moment keep their change, and that a request waiting for an active GM who leaves is sent again to the GM who takes over (or written at once by the GM left) rather than waiting out the 5-second fallback. Foundry decides which GM is active, so the scenarios ask rather than assume; the two that make the active GM leave are skipped when it's the runner's own GM. The second GM's session is closed when the suite ends.
- **Effects** (`effects-suite.js`) checks Visage's effects with Sequencer (visual effects and sounds), Token Magic FX and Dylan's Animated Tokens: effects, sounds and filters start and stop with their layer, follow delays, disabled effects, switching a layer off and on, switching identity and revert, and leave effects and filters added outside Visage alone; Dylan's Animated Tokens settings are recorded, replaced, switched off and restored as they should be, and Visage sets the sprite sheet's anchors. A few scenarios check the player's client too. Each group is skipped when its module isn't active.
- **Data and migration** (`data-suite.js`) checks Visage's storage: repairing legacy local data, saving, deleting, restoring and destroying local and global Visages, single writes per change, ownership checks, and recovery from an interrupted migration.
- **Layout** (`layout-suite.js`, only with `--suite layout`) checks that Visage's interface text fits: it opens each window in the states a user sees and reports any text cut off by its box, spilling out of its container, or too wide for a select or input. See "Layout checks" below.

The tests are not part of the module and are excluded from `npm run pack`.

| File | Purpose |
| :--- | :--- |
| `lib/browser-helpers.js` | Shared helpers for every suite (`globalThis.VisageTestKit`): checks, token interactions, fixtures, the test scene, and the test engine. Runs in the browser, inside Foundry. |
| `systems/` | One profile per game system (`rmu.js`, `pf2e.js`, `dnd5e.js`), plus `default.js` for any other system. Holds the values that differ between systems. |
| `visage-suite.js` | The token behaviour scenarios. Runs in the browser. |
| `appearance-suite.js` | The appearance scenarios. Runs in the browser. |
| `automation-suite.js` | The automation scenarios. Runs in the browser. |
| `players-suite.js` | The players and permissions scenarios. Runs in the browser, with a second session joined as the player. |
| `audiences-suite.js` | The audience scenarios. Runs in the browser, with a second session joined as the player. |
| `gms-suite.js` | The two-GM scenarios. Runs in the browser, with another session joined as a second GM. |
| `effects-suite.js` | The effects scenarios. Runs in the browser. |
| `data-suite.js` | The data and migration tests. Runs in the browser. |
| `layout-suite.js` | The layout checks. Runs in the browser, once per language and font scale (see "Layout checks"). |
| `run.mjs` | The runner. Opens a browser with Playwright, joins each world as the GM, loads the helpers, the system's profile and the suites, and prints the results. When a suite first asks to act as a player, it opens a second session joined as the player, and when one first asks to act as a second GM, another joined as that GM (closed again when the two-GM suite ends). |
| `lib/foundry.mjs` | Connecting to Foundry: server status, switching worlds, and joining a world as the GM, the player or the second GM. |
| `lib/settings.mjs` | Loads your local settings from `tests/.env` (see Settings). |
| `.env.example` | The settings the runner reads, to copy to `tests/.env`. |
| `macros/` | Script macros for hands-on testing in a world (see `macros/README.md`). |

## Setting up (once)

1. `npm ci`
2. `npx playwright install chromium`

## Running

Start Foundry first. The runner connects to a running server; it does not start one.

| Command | What it does |
| :--- | :--- |
| `npm test` | Runs every test in the world that is already launched. |
| `npm run test:all` | Runs every test in each of the three test worlds (`character-tracker-test-world`, `pf2e-test`, `dnd5e-test-world`), switching worlds as it goes. |
| `npm test -- --worlds world-a,world-b` | Runs every test in each listed world. Use the world ids (folder names), not their titles. |
| `npm test -- --only "move"` | Runs only the tests (in any suite) whose name contains the text. |
| `npm test -- --suite automation,effects` | Runs only the listed suites, in their usual order: `token`, `appearance`, `automation`, `players`, `gms`, `effects`, `data`. Useful for a bug that only shows after the tests that run before it in the same suite. Can be combined with `--only`. |
| `npm test -- --suite layout` | Runs only the layout checks (see "Layout checks"). They aren't part of a full run or the release check. |
| `npm test -- --headed` | Shows the browser window. Use it if the canvas fails to start headless, or to watch a run. |
| `npm test -- --describe` | Runs no tests. Prints each world's actor types, status effect ids, and the hit point and size data paths on a new actor, for writing a system profile. |
| `npm run release-check` | Runs lint, pack, a check of `dist`, and `test:all`, stopping at the first failure (see below). |

Each result is `PASS`, `FAIL`, `SKIP` or `KNOWN`:

- A **skipped** test couldn't apply in that world (for example, a module that isn't active, or a value the system's profile doesn't provide) and gives its reason. Skips don't count as failures, but the totals show them so a world that skips everything stands out.
- A **known** failure is a test that fails because of a bug that has been found but not yet fixed. It shows the issue and the failure, and doesn't fail the run. If a test marked this way passes, it is reported as a failure, so the mark is removed once the bug is fixed.

The runner exits with code 1 if any test fails, a suite stops before it finishes, or a world can't be tested. The end of the log lists each of these (`Failures and errors:`), with the world, the suite and the first line of the message, and the totals line counts stopped suites and worlds as errors, apart from failed tests.

`npm test` and `npm run test:all` run `npm run pack` first, so the tests always run the code on the current branch (Foundry loads Visage from `dist`).

When a run switches worlds (`test:all`, `--worlds`), the runner puts the server back as it found it at the end: the world that was running before is launched again, or the server returns to its setup screen if no world was running. Any Foundry window you had open lost its connection when the worlds changed, so refresh it after the run.

Every run also writes a full report to `design/test-results/<time>.json`: each world's system, Foundry and Visage versions, active modules, every result, and any console errors that mention Visage. Its `problems` list holds the same failures and errors as the end of the log.

### Release check

`npm run release-check` runs:

1. `npm run lint`
2. `npm run pack`
3. a check that `dist` contains nothing that belongs only to the working copy (`tests`, `design`, `wiki`, `.venv`, `node_modules`, `eslint.config.js`, `E2E-test-macro.js`), and that `VERSION.md` has a row for the version in `dist/module.json`
4. `npm run test:all`

Use `npm run release-check -- --skip-tests` to run steps 1 to 3 without Foundry.

### Layout checks

`npm test -- --suite layout` checks that Visage's interface text fits its space, in several languages, at several interface font sizes and right to left. For each pass it sets Foundry's language (`core.language`) and font scale (`fontScale` in `core.uiConfig`), reloads, and opens every Visage window: each layer and view of the Editor (including the Audience view, and its button greyed out for an identity), the timeline and attribute pickers, the library (global, local, token manager, recycle bin, and at its minimum widths with the icon rail), the Selector HUD and its Show to popover, the module settings and the sample importer. Each check waits for the fonts to load before measuring.

The passes are English at font scale 2, 5 (Foundry's default) and 8, French at 5 and 8, and English at 5 with the page set to right to left. Foundry's scale runs from 1 to 10, but at 1 and 10 Foundry's own interface doesn't fit. The right-to-left pass sets the page's direction rather than a right-to-left language, as it checks that Visage's styles flip, which doesn't depend on the words.

A check fails when any text doesn't fit, listing each piece: the text, its localisation key (when it can be matched), where it is, and by how many pixels it overflows. Text below the visible part of a scrolling panel isn't reported (the user scrolls to it), nor is text wholly outside the box that clips it (such as a closed sliding panel; it's checked in the view that shows it). A single clipped line counts as cut off only when more than half of it is hidden, so a font's descenders aren't reported.

Each pass saves its windows' screenshots to `design/test-results/layout-<time>/<world>/<pass>/`, with a `timings.txt` listing how long each check took and what it left on the page. Screenshots show the part of each window inside the browser's 1600 by 900 viewport; the text checks cover the whole window. The suite unpauses the game in its own browser, so the pause banner doesn't cover the screenshots. A language Foundry doesn't offer in the world is skipped. The client settings belong to the runner's own browser session, and are put back after the passes in any case, so your own browser isn't affected.

`--only` picks checks by name as for the other suites (for example `--only Selector`), in every pass. It takes one piece of text, so run two checks as two runs.

The checks look for no particular element, so a redesign changes what they check without breaking them; only the steps that open each panel know the Editor's layout. Text that is meant to be cut short (for example, a long name with an ellipsis) can be excluded with `ALLOWED_TRUNCATION` in `layout-suite.js`.

### Settings

Put your settings in `tests/.env`, which git ignores, so passwords never reach the repository. Start from `tests/.env.example`, which lists them all. Each line is `NAME=value`; leave a value empty to keep its default. A setting given in the environment takes priority over the file, for a one-off change.

`npm run test:all` and `--worlds` switch worlds through Foundry's setup screen, so they need `FOUNDRY_ADMIN_KEY` when the server has an administrator password.

| Setting | Default | Meaning |
| :--- | :--- | :--- |
| `FOUNDRY_URL` | `http://localhost:30000` | The Foundry server. |
| `FOUNDRY_USER` | The first user whose name looks like a GM | The Game Master user to join as. |
| `FOUNDRY_PASSWORD` | None | That user's password. |
| `FOUNDRY_PLAYER` | `Player 2` | The player user the players suite joins as, in a second session. It must not be a GM. User names are matched ignoring case and spaces, so `Player 2` also finds `Player2`. |
| `FOUNDRY_PLAYER_PASSWORD` | None | That user's password. |
| `FOUNDRY_SECOND_GM` | `Assistant GM` | The second GM user the two-GM suite joins as, in another session. It must be a GM, and its name must not look like a GM to the default pick for `FOUNDRY_USER` ("Game master", "Gamemaster" or "GM"), or the runner may join the main session as this user. |
| `FOUNDRY_SECOND_GM_PASSWORD` | None | That user's password. |
| `FOUNDRY_ADMIN_KEY` | None | The server's administrator password. Needed only to switch worlds, and only if one is set. |
| `VISAGE_TEST_WORLDS` | None | A comma-separated list of world ids, used when `--worlds` isn't given. Can also go in `tests/.env`. |

The GM user, the player user and the second GM user must not be logged in anywhere else (including the Foundry app's own window), because Foundry allows each user only one session.

## What the tests change in a world

The token suite creates a scene called "Visage Test Scene" (a square grid with no walls, lights or regions, darkness 0 and global light on) and views it, so the tests never touch the world's own scenes. On it, the suite places tokens for a temporary actor called "Visage Test Actor", and it saves test Visages: most are local to that actor, plus one global Visage called "Visage Test Global Shrink". At the end, the GM returns to the scene they were viewing before.

The players suite activates its test scene, so the player's canvas shows it, and activates the previously active scene again at the end. It gives the player user ownership of its temporary actor ("Visage Test Player Actor"), and while it checks GM-only mode it switches that setting on and then back. It also creates, briefly, an actor called "Visage Test Unowned Actor" and a scene called "Visage Test Other Scene".

The audiences suite activates its test scene in the same way and gives the player user ownership of its temporary actor ("Visage Test Audience Actor"). While it checks that the GM can stop players setting audiences, it switches that setting off and then back. It also creates, briefly, an actor called "Visage Test Audience Unowned".

The two-GM suite also activates its test scene and uses a temporary actor called "Visage Test GMs Actor".

The effects suite plays short sounds from Foundry's own `sounds/` folder, so a headed run is audible. It also adds a Sequencer effect and a Token Magic FX filter of its own to a test token, to check that Visage leaves them alone; both go with the token. The runner launches the browser with sound allowed and presses Shift once after joining, because Foundry only plays sound after the user has interacted with the page.

The data suite creates temporary actors called "Visage Test Data Actor" and one temporary global Visage.

Everything is deleted when a run ends. If a run is interrupted, the leftovers (including the test scene) are removed at the start of the next run.

The data suite's migration test runs Visage's whole-world migration, which visits every actor and every unlinked token in the world. Each migration step is meant to be safe to repeat, but this is one more reason to use test worlds rather than campaign worlds.

## Running without the runner

Paste these files, in this order, into one Script macro and execute it as a GM:

1. `lib/browser-helpers.js`
2. the profile for the world's system from `systems/` (optional; without it, system-specific tests are skipped)
3. `visage-suite.js`, `appearance-suite.js`, `automation-suite.js`, `players-suite.js`, `gms-suite.js`, `effects-suite.js` or `data-suite.js`

Results go to the browser console, and a notification gives the totals. The players and two-GM suites need the runner's other sessions, so as a macro all their tests are skipped, as are the effects scenarios that check the player's client.

## System profiles

A profile sets `globalThis.VisageTestSystem` with the values that differ between game systems, such as which actor type to create fixtures from. The runner loads the profile named after the world's system id (`systems/<id>.js`), or `default.js` if there isn't one.

To add a system, copy `default.js` to `systems/<system id>.js`, run `npm test -- --describe` in a world for that system, and fill in the values the tests need. A test that needs a value the profile doesn't provide calls `kit.skip(reason)` instead of failing.

## Adding a test

Token behaviour (moves, outside updates, stacking) goes in `SCENARIOS` in `visage-suite.js`. Appearance properties go in `SCENARIOS` in `appearance-suite.js`. Automation rules go in `SCENARIOS` in `automation-suite.js`, where each scenario saves its own Visages with `automate(token, ...)` and registers anything it changes outside the test scene with `onCleanUp(...)`. Storage and migration go in `TESTS` in `data-suite.js`, where each test receives a fresh actor with no Visage data.

For a token scenario, add an entry to `SCENARIOS`. Each scenario receives a fresh, unlinked 2x2x2 token on the test scene, with the base texture and full alpha. Set `linked: true` for an actor-linked token, or `noToken: true` for a scenario that builds its own actor and token. The harness deletes the token afterwards. The token, appearance and automation suites build their fixtures with `kit.tokenSuiteFixtures`. (The automation suite's token is 1x1x1.)

- Use the helpers from `VisageTestKit` (the `kit` constant at the top of each suite). Add anything that more than one suite needs to `lib/browser-helpers.js`, not to a suite.
- Use `kit.expectEventually` and the `kit.expect…` helpers, never a single read straight after an awaited call. Visage queues its updates per token, and Foundry animates some changes, so state settles shortly after the call returns.
- Use the outside-interaction helpers (`moveToken`, `resaveUnchanged`, `resizeExternally`, `retextureExternally`) to reproduce what other code does to a token. Add a helper there for any new kind of interaction.
- Call `kit.skip(reason)` when a test can't apply in the current world. Calling it in a suite's `beforeAll` skips every test in the suite.
- To act as the player, call `kit.runAsPlayer(fn, args)`. The function runs in the player's session, so it can only use its argument and the player's globals (including `globalThis.VisageTestKit`); its argument and result must be plain data. Use `kit.drawnToken(tokenId)` there to get the player's copy of a token.
- To act as a second GM, call `kit.runAsSecondGM(fn, args)` in the same way, and `kit.closeSecondGM()` when the suite ends. With two GMs connected, the main session may not be the active GM: ask `game.users.activeGM` rather than assume, and remember that automation then runs in the other session.
- To import one of Visage's source files, use `kit.importModuleFile(path)` (for example `"src/core/visage-socket.js"`). It works even when the browser's list of fetched files is full, as it is in a world with many modules.
- Each fixture scenario starts once the canvas has settled: drawn and, when Sequencer is active, set up by Sequencer (which clears every effect on a newly drawn canvas). A scenario that redraws the canvas itself can call `kit.waitForCanvasSettled()` before carrying on.
- For a bug that has been found but not yet fixed, mark the test with `knownFailure: { systems: ["pf2e"], issue: "what is wrong" }`, listing the systems where it fails (leave out `systems` if it fails in every system). Add `intermittent: true` for a bug that only shows some of the time, so a pass isn't reported as a failure. Remove the mark when the bug is fixed; the runner reports a failure if a marked test passes.
- If a scenario needs a new Visage, add it to `FIXTURE_VISAGES` with a fixed 16-character id starting `VisageTest`.
- To check that a scenario leaves nothing behind, record `kit.appearanceOf(token.document)` at the start and finish with `kit.expectAppearance(token, original)`.
- Use only core Foundry assets (`icons/svg/...`), so the suites work in every installation.
