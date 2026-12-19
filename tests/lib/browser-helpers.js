/**
 * Shared helpers for the Visage test suites (published as `globalThis.VisageTestKit`).
 *
 * Runs in the browser, inside a Foundry world, before the system profile (tests/systems/) and the
 * suites. It provides:
 * - polled expectations and plain checks;
 * - token checks and the outside interactions that other code makes to a token (moving it,
 *   re-saving Token Config, resizing or re-texturing it);
 * - fixtures: temporary actors, tokens and a dedicated test scene, with clean-up of anything an
 *   interrupted run left behind;
 * - a small test engine that runs a suite's tests and returns a plain, serialisable report, with
 *   passed, failed and skipped results;
 * - running code as a player, through the second browser session the automated runner opens;
 * - a record of this client's recent console errors and warnings, and uncaught errors, which a
 *   scene that doesn't draw reports (whatever module they come from).
 *
 * To run a suite by hand, paste this file, then the system profile for the world's system
 * (optional), then the suite into one Script macro. The automated runner (`npm test`) injects them
 * in that order.
 */
(() => {
    const MODULE_ID = "visage";

    /** How often a polled expectation is re-checked, and how long it may take before failing. */
    const POLL_INTERVAL_MS = 50;
    const DEFAULT_TIMEOUT_MS = 4000;

    /** Drawing a new scene takes longer than a document update, particularly on a software renderer. */
    const SCENE_READY_TIMEOUT_MS = 30000;

    /**
     * The test scene: a fixed name so leftovers can be found, a square grid with a known size and
     * no padding (so the scene starts at 0,0), and neutral environment settings.
     */
    const TEST_SCENE_NAME = "Visage Test Scene";
    const TEST_SCENE_GRID_SIZE = 100;
    const TEST_SCENE_WIDTH = 3000;
    const TEST_SCENE_HEIGHT = 2000;
    const TEST_SCENE_FLAG = "testFixture";

    /** How many of this client's recent console errors and warnings are kept (see recentProblems). */
    const RECENT_PROBLEMS_KEPT = 20;

    /** How much of each one is kept. */
    const RECENT_PROBLEM_LENGTH = 1500;

    /**
     * This client's recent console errors and warnings and uncaught errors, newest last. The
     * runner only reports console errors that mention Visage, so this is how a failure caused
     * elsewhere (a canvas that never draws, say) can say what went wrong. Started once per page:
     * the kit may be injected again.
     */
    const recentProblems = (globalThis.visageTestRecentProblems ??= (() => {
        const kept = [];
        const text = (value) => {
            if (value instanceof Error) return value.stack ?? value.message;
            if (typeof value === "string") return value;
            try {
                return JSON.stringify(value);
            } catch {
                return String(value);
            }
        };
        const keep = (kind, values) => {
            kept.push(`${new Date().toISOString().slice(11, 23)} ${kind}: ${values.map(text).join(" ").slice(0, RECENT_PROBLEM_LENGTH)}`);
            if (kept.length > RECENT_PROBLEMS_KEPT) kept.shift();
        };
        for (const kind of ["error", "warn"]) {
            const original = console[kind];
            console[kind] = (...values) => {
                keep(kind, values);
                return original.apply(console, values);
            };
        }
        window.addEventListener("error", (event) => keep("uncaught", [event.error ?? event.message]));
        window.addEventListener("unhandledrejection", (event) => keep("unhandled rejection", [event.reason]));
        return kept;
    })());

    /** Grid squares between the scene's corner and where fixture tokens are placed. */
    const TOKEN_MARGIN_SQUARES = 2;

    /** How far (in grid squares) moveToken drags a token. */
    const MOVE_SQUARES = 2;

    /** Used when no profile has been loaded for the world's system. */
    const DEFAULT_PROFILE = {
        id: null,
        actorTypes: ["npc", "creature", "character"],
    };

    // ======================================================================
    // Basics
    // ======================================================================

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    const api = () => game.modules.get(MODULE_ID)?.api;

    /**
     * Imports one of Visage's source files (a path inside the module folder, such as
     * "src/core/visage-socket.js"): from the address the browser fetched it from when that is on
     * the browser's list of fetched files, and otherwise from the module's own path.
     *
     * The list holds only a limited number of entries (250 by default) and is full before Visage
     * loads in a world with many modules, so it can't be relied on alone. The module's own path is
     * where Visage's imports of its own files resolve to (a relative import drops any query string
     * the entry file was loaded with), so it normally gives the copy that is running too. A test
     * that needs the running copy's state (its socket listeners, say) should still check for it.
     * @param {string} path
     * @returns {Promise<Object>} The file's exports.
     */
    function importModuleFile(path) {
        const fetched = performance.getEntriesByType("resource").find((entry) => entry.name.includes(`${MODULE_ID}/${path}`))?.name;
        return import(fetched ?? foundry.utils.getRoute(`modules/${MODULE_ID}/${path}`));
    }

    const describe = (value) => JSON.stringify(value);

    /** The system profile for this world, or the defaults when none was loaded. */
    const profile = () => ({ ...DEFAULT_PROFILE, ...(globalThis.VisageTestSystem ?? {}) });

    /** Thrown by skip(); the engine records the test as skipped rather than failed. */
    class SkipSignal extends Error {}

    /** Ends the current test as skipped, with a reason that is shown in the report. */
    function skip(reason) {
        throw new SkipSignal(reason);
    }

    function check(condition, message) {
        if (!condition) throw new Error(message);
    }

    /**
     * Waits until the predicate holds, or throws once the timeout passes. Visage applies changes
     * through a per-token queue, writes some repairs in the background, and Foundry animates some
     * updates, so state is polled rather than read once straight after an awaited call.
     * @param {string} expectation - Plain description of what should be true.
     * @param {() => boolean} predicate - The check.
     * @param {() => *} [actual] - Produces the observed state for the failure message.
     * @param {Object} [options]
     * @param {number} [options.timeout] - Milliseconds to wait before failing.
     */
    async function expectEventually(expectation, predicate, actual = () => "(not recorded)", { timeout = DEFAULT_TIMEOUT_MS } = {}) {
        const deadline = performance.now() + timeout;
        while (performance.now() <= deadline) {
            if (predicate()) return;
            await sleep(POLL_INTERVAL_MS);
        }
        throw new Error(`Expected ${expectation}; observed ${describe(actual())}`);
    }

    // ======================================================================
    // Token state and checks
    // ======================================================================

    const SIZE = (n) => ({ width: n, height: n, depth: n });

    const dimensions = (doc) => ({ width: doc.width, height: doc.height, depth: doc.depth });

    const positionOf = (doc) => ({ x: doc.x, y: doc.y });

    const snapshot = (doc) => doc.getFlag(MODULE_ID, "originalState") ?? null;

    const snapshotDimensions = (doc) => {
        const state = snapshot(doc);
        return state ? { width: state.width, height: state.height, depth: state.depth } : null;
    };

    const hasSize = (dims, n) => dims?.width === n && dims?.height === n && dims?.depth === n;

    /** Texture paths can be resolved or URL-encoded by Foundry, so compare by file name. */
    const showsTexture = (src, expected) => typeof src === "string" && decodeURIComponent(src).endsWith(expected.split("/").pop());

    const expectSize = (token, n, label = "token") =>
        expectEventually(`${label} to be ${n}x${n}x${n}`, () => hasSize(dimensions(token.document), n), () => dimensions(token.document));

    const expectSnapshotSize = (token, n) =>
        expectEventually(`the original state to record ${n}x${n}x${n}`, () => hasSize(snapshotDimensions(token.document), n), () => snapshotDimensions(token.document));

    const expectTexture = (token, path) =>
        expectEventually(`the token texture to be ${path}`, () => showsTexture(token.document.texture.src, path), () => token.document.texture.src);

    const expectPosition = (token, position) =>
        expectEventually(`the token to stay at ${describe(position)}`, () => describe(positionOf(token.document)) === describe(position), () => positionOf(token.document));

    const expectCleanStack = (token) =>
        expectEventually(
            "no active Visages and no original state",
            () => (token.document.getFlag(MODULE_ID, "activeStack") ?? []).length === 0 && !snapshot(token.document),
            () => ({ stack: token.document.getFlag(MODULE_ID, "activeStack"), originalState: snapshotDimensions(token.document) }),
        );

    /** Tolerance for comparing values that Foundry or Visage calculate (anchors, scales). */
    const NUMBER_TOLERANCE = 1e-6;

    const closeTo = (a, b) => typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= NUMBER_TOLERANCE;

    /** Light and ring colours are Color objects in Foundry; compare them as their CSS strings. */
    const colourOf = (colour) => (colour === null || colour === undefined ? null : String(colour));

    /**
     * The appearance properties Visage controls, as plain values, so two moments can be compared
     * (for example before applying a Visage and after removing it).
     */
    function appearanceOf(doc) {
        const { texture, light, ring } = doc;
        return {
            name: doc.name,
            width: doc.width,
            height: doc.height,
            depth: doc.depth,
            alpha: doc.alpha,
            disposition: doc.disposition,
            lockRotation: doc.lockRotation,
            texture: { src: texture.src, scaleX: texture.scaleX, scaleY: texture.scaleY, anchorX: texture.anchorX, anchorY: texture.anchorY },
            light: { dim: light.dim, bright: light.bright, color: colourOf(light.color) },
            ring: { enabled: ring.enabled, ring: colourOf(ring.colors?.ring), effects: ring.effects },
        };
    }

    const expectAppearance = (token, expected, label = "the token's original appearance") =>
        expectEventually(label, () => describe(appearanceOf(token.document)) === describe(expected), () => appearanceOf(token.document));

    async function applyVisage(token, id) {
        const applied = await api().apply(token.id, id);
        if (applied === false) throw new Error(`Visage refused to apply ${id}`);
    }

    async function removeVisage(token, id) {
        const removed = await api().remove(token.id, id);
        if (removed === false) throw new Error(`Visage refused to remove ${id}`);
    }

    // ======================================================================
    // Outside interactions (what Foundry, systems and other modules do)
    // ======================================================================

    /**
     * Moves the token through core movement, which (from v13) sends the token's current width,
     * height and depth with every move. Falls back to a plain position update if `move` is missing.
     */
    async function moveToken(token) {
        const doc = token.document;
        const target = { x: doc.x + MOVE_SQUARES * canvas.grid.size, y: doc.y };
        if (typeof doc.move === "function") await doc.move(target, { animate: false });
        else await doc.update(target, { animate: false });
        await expectEventually("the token to reach its destination", () => doc.x === target.x, () => positionOf(doc));
    }

    /**
     * Re-submits the token's current appearance unchanged, as the Token Config sheet does when saved
     * without edits. `diff: false` keeps unchanged values in the payload, which is the worst case for
     * code that inspects update payloads.
     */
    async function resaveUnchanged(token) {
        const source = token.document._source;
        const echo = {
            name: source.name,
            width: source.width,
            height: source.height,
            depth: source.depth,
            alpha: source.alpha,
            disposition: source.disposition,
            lockRotation: source.lockRotation,
            texture: foundry.utils.deepClone(source.texture),
            ring: foundry.utils.deepClone(source.ring),
        };
        await token.document.update(echo, { diff: false });
    }

    /** A genuine size change from outside Visage, as a game system does when a creature's size changes. */
    const resizeExternally = (token, n) => token.document.update(SIZE(n));

    /** A genuine texture change from outside Visage, as a GM picking new art in Token Config does. */
    const retextureExternally = (token, path) => token.document.update({ "texture.src": path });

    // ======================================================================
    // Fixtures: actors and tokens
    // ======================================================================

    /** The system's actor types, the profile's preferred types first. */
    function orderedActorTypes() {
        const types = (game.documentTypes?.Actor ?? []).filter((type) => type !== "base");
        const preferred = profile().actorTypes.filter((type) => types.includes(type));
        return [...preferred, ...types.filter((type) => !preferred.includes(type))];
    }

    /**
     * Creates a temporary actor. Systems define their own actor types and some reject a bare
     * creation for particular types, so each type is tried in turn.
     * @param {Object} data - Actor data without a type (name, img, prototypeToken, ...).
     */
    async function createActor(data) {
        let lastError = null;
        for (const type of orderedActorTypes()) {
            try {
                const actor = await Actor.implementation.create({ ...data, type });
                if (actor) return actor;
            } catch (error) {
                lastError = error;
            }
        }
        throw new Error(`Could not create a test actor in this system: ${lastError?.message ?? "no actor types"}`);
    }

    async function removeActorsNamed(name) {
        const ids = game.actors.filter((actor) => actor.name === name).map((actor) => actor.id);
        if (ids.length) await Actor.implementation.deleteDocuments(ids);
    }

    /**
     * Places a token for the actor near the scene's top-left corner and forces the given base
     * appearance, because some systems resize a new token from the actor's creature size.
     * @param {Scene} scene - The scene to place it on (normally the test scene).
     * @param {Actor} actor - The actor the token represents.
     * @param {Object} options
     * @param {boolean} [options.linked=false] - Whether the token is linked to the actor.
     * @param {Object} [options.base={}] - Token data forced after creation (name, size, texture...).
     */
    async function createToken(scene, actor, { linked = false, base = {} } = {}) {
        const { sceneX, sceneY, size } = scene.dimensions;
        const origin = { x: sceneX + TOKEN_MARGIN_SQUARES * size, y: sceneY + TOKEN_MARGIN_SQUARES * size };
        const data = (await actor.getTokenDocument({ ...origin, actorLink: linked })).toObject();
        const [doc] = await scene.createEmbeddedDocuments("Token", [data]);
        if (!foundry.utils.isEmpty(base)) await doc.update(base);
        await expectEventually("the fixture token to be drawn", () => Boolean(canvas.tokens.get(doc.id)), () => doc.id);
        return canvas.tokens.get(doc.id);
    }

    async function deleteToken(scene, token) {
        if (!token) return;
        await api()?.revert(token.id);
        if (scene.tokens.has(token.id)) await scene.deleteEmbeddedDocuments("Token", [token.id]);
    }

    /**
     * Fixtures for a suite of token scenarios: the test scene, one actor, the suite's Visages, and
     * a fresh token for every scenario. Returns the four engine steps (beforeAll, beforeEach,
     * afterEach, afterAll) for kit.runSuite.
     * @param {Object} options
     * @param {string} options.actorName - The fixture actor's name (also used to find leftovers).
     * @param {Object} options.prototypeToken - The actor's prototype token data.
     * @param {Object} options.baseToken - Token data forced on every scenario's token after creation.
     * @param {Object[]} options.visages - `{ id, scope: "local" | "global", label, mode, changes }`.
     * @param {string[]} [options.extraActorNames] - Other actor names a suite creates itself, removed as leftovers.
     * @param {boolean} [options.activateScene=false] - Also activate the test scene, so players see it.
     */
    function tokenSuiteFixtures({ actorName, prototypeToken, baseToken, visages, extraActorNames = [], activateScene = false }) {
        async function removeLeftovers() {
            await removeTestScenes();
            for (const name of [actorName, ...extraActorNames]) await removeActorsNamed(name);
            for (const { id, scope } of visages) {
                if (scope === "global") await api().Data.destroy(id);
            }
        }

        async function beforeAll() {
            await removeLeftovers();
            const scene = await createTestScene({ activate: activateScene });
            const actor = await createActor({ name: actorName, img: prototypeToken.texture?.src, prototypeToken });
            for (const { scope, ...visage } of visages) {
                await api().Data.save({ category: "Visage Tests", tags: [], ...visage }, scope === "local" ? actor : null);
            }
            return { scene, actor };
        }

        async function beforeEach(scenario, { scene, actor }) {
            // Every scenario starts on a settled canvas, whatever the previous one left drawing
            await waitForCanvasSettled();
            // A scenario that builds its own actor and token (noToken: true) gets no fixture token
            if (scenario.noToken) return null;
            const token = await createToken(scene, actor, { linked: Boolean(scenario.linked), base: baseToken });
            if (baseToken.width !== undefined) await expectSize(token, baseToken.width, "the fixture token");
            return token;
        }

        const afterEach = (token, { scene }) => deleteToken(scene, token);

        return { beforeAll, beforeEach, afterEach, afterAll: removeLeftovers };
    }

    // ======================================================================
    // Fixtures: the test scene
    // ======================================================================

    /** A scene to return to: the one recorded on the test scene, else the active one, else any other. */
    function sceneToReturnTo(testScene) {
        const recorded = game.scenes.get(testScene.getFlag(MODULE_ID, TEST_SCENE_FLAG)?.returnTo);
        if (recorded) return recorded;
        const others = game.scenes.filter((scene) => scene.name !== TEST_SCENE_NAME);
        return others.find((scene) => scene.active) ?? others[0] ?? null;
    }

    /**
     * Leaves and deletes a test scene. The GM returns to the scene they were viewing before the run,
     * so deleting the test scene never leaves the canvas empty when another scene exists. If the
     * test scene was activated for players, the scene that was active before is activated again.
     */
    async function disposeTestScene(testScene) {
        const previouslyActive = game.scenes.get(testScene.getFlag(MODULE_ID, TEST_SCENE_FLAG)?.previousActive);
        if (testScene.active && previouslyActive) await previouslyActive.activate();
        if (canvas.scene?.id === testScene.id) {
            const returnTo = sceneToReturnTo(testScene);
            if (returnTo) {
                await returnTo.view();
                await expectEventually("the previous scene to be drawn", () => canvas.ready && canvas.scene?.id === returnTo.id, () => canvas.scene?.name, {
                    timeout: SCENE_READY_TIMEOUT_MS,
                });
            }
        }
        if (game.scenes.has(testScene.id)) await testScene.delete();
    }

    /** Removes every test scene, including any left behind by an interrupted run. */
    async function removeTestScenes() {
        for (const scene of game.scenes.filter((s) => s.name === TEST_SCENE_NAME)) await disposeTestScene(scene);
    }

    /**
     * Creates the test scene and views it. The scene that was being viewed (and, when the test
     * scene is activated, the scene that was active) is recorded on the test scene itself, so a
     * later run can still put things back if this one is interrupted.
     * @param {Object} [options]
     * @param {boolean} [options.activate=false] - Activate the scene, so players are moved to it too.
     * @returns {Promise<Scene>}
     */
    async function createTestScene({ activate = false } = {}) {
        await removeTestScenes();
        const previousActive = activate ? (game.scenes.active?.id ?? null) : null;
        const scene = await Scene.implementation.create({
            name: TEST_SCENE_NAME,
            width: TEST_SCENE_WIDTH,
            height: TEST_SCENE_HEIGHT,
            padding: 0,
            navigation: false,
            grid: { type: foundry.CONST.GRID_TYPES.SQUARE, size: TEST_SCENE_GRID_SIZE },
            environment: { darknessLevel: 0, globalLight: { enabled: true } },
            weather: "",
            flags: { [MODULE_ID]: { [TEST_SCENE_FLAG]: { returnTo: canvas.scene?.id ?? null, previousActive } } },
        });
        if (activate) await scene.activate();
        else await scene.view();
        await expectEventually("the test scene to be drawn", () => canvas.ready && canvas.scene?.id === scene.id, () => canvas.scene?.name, {
            timeout: SCENE_READY_TIMEOUT_MS,
        });
        return scene;
    }

    // ======================================================================
    // Players
    // ======================================================================

    /** A player's canvas draws the scene after it's activated, which takes as long as the GM's. */
    const DRAW_TIMEOUT_MS = SCENE_READY_TIMEOUT_MS;

    /**
     * Runs a function as the player, in the second browser session the automated runner opens,
     * and returns its result. The function is sent as source text, so it can only use its one
     * argument (which must be serialisable, as must its result) and the player's globals,
     * including this kit. Skips the test when there is no player session (a suite run as a macro).
     * @param {(args: Object) => *} fn
     * @param {Object} [args]
     */
    async function runAsPlayer(fn, args = {}) {
        if (typeof globalThis.visageRunAsPlayer !== "function") skip("Player tests need the test runner (npm test), which joins a second session as the player.");
        return globalThis.visageRunAsPlayer(fn.toString(), args);
    }

    // ======================================================================
    // A second GM
    // ======================================================================

    /**
     * Runs a function as the second GM, in another browser session the automated runner opens (as
     * runAsPlayer does for the player), and returns its result. Skips the test when there is no
     * such session (a suite run as a macro).
     * @param {(args: Object) => *} fn
     * @param {Object} [args]
     */
    async function runAsSecondGM(fn, args = {}) {
        if (typeof globalThis.visageRunAsSecondGM !== "function") skip("Tests with two GMs need the test runner (npm test), which joins another session as the second GM.");
        return globalThis.visageRunAsSecondGM(fn.toString(), args);
    }

    /**
     * Closes the second GM's session, if one is open, and waits until this client sees only one GM
     * connected. Which GM writes stacks (and runs automation) depends on who is connected, so a
     * suite that opened the session closes it before the next suite runs.
     */
    async function closeSecondGM() {
        if (typeof globalThis.visageCloseSecondGM !== "function") return;
        await globalThis.visageCloseSecondGM();
        const connectedGMs = () => game.users.filter((user) => user.isGM && user.active).map((user) => user.name);
        await expectEventually("the second GM to leave", () => connectedGMs().length === 1, connectedGMs, { timeout: SCENE_READY_TIMEOUT_MS });
    }

    // ======================================================================
    // Canvas settling
    // ======================================================================

    /**
     * How long the canvas must stay settled before a scenario starts. A scene update made in the
     * previous scenario's clean-up (its weather, say) can start a redraw a moment after the update
     * returns, so one settled reading isn't enough.
     */
    const CANVAS_QUIET_MS = 250;

    /**
     * Tracks whether this client's canvas is being drawn, or (with Sequencer active) has been drawn
     * but not yet set up by Sequencer. Sequencer sets up a drawn canvas 100 to 450ms after
     * canvasReady, destroys every effect on it while doing so (without its endedSequencerEffect
     * hook), then fires sequencerEffectManagerReady. An effect played in that gap is lost, and the
     * automation engine watches no tokens while the canvas is being drawn, so a scenario that
     * starts during either gap fails for reasons that have nothing to do with it.
     *
     * The hooks are registered once per page and the state is kept on globalThis, because the
     * runner loads this kit again before every suite.
     */
    function canvasWatch() {
        if (!globalThis.__visageCanvasWatch) {
            const watch = { drawing: false, awaitingSequencer: false };
            Hooks.on("canvasTearDown", () => {
                watch.drawing = true;
            });
            Hooks.on("canvasReady", () => {
                watch.drawing = false;
                watch.awaitingSequencer = Boolean(game.modules.get("sequencer")?.active);
            });
            Hooks.on("sequencerEffectManagerReady", () => {
                watch.awaitingSequencer = false;
            });
            globalThis.__visageCanvasWatch = watch;
        }
        return globalThis.__visageCanvasWatch;
    }
    canvasWatch();

    const canvasSettled = () => {
        const watch = canvasWatch();
        return canvas.ready && !watch.drawing && !watch.awaitingSequencer;
    };

    /**
     * Waits until this client's canvas is drawn and (with Sequencer active) set up by Sequencer,
     * and has stayed that way for CANVAS_QUIET_MS.
     */
    async function waitForCanvasSettled() {
        const reading = () => ({ ready: canvas.ready, ...canvasWatch() });
        do {
            await expectEventually("the canvas to finish drawing", canvasSettled, reading, { timeout: DRAW_TIMEOUT_MS });
            await sleep(CANVAS_QUIET_MS);
        } while (!canvasSettled());
    }

    /** Waits until this client's canvas shows the scene. */
    const waitForScene = (sceneId) =>
        expectEventually("the scene to be drawn", () => canvas.ready && canvas.scene?.id === sceneId, () => canvas.scene?.id ?? null, { timeout: DRAW_TIMEOUT_MS });

    /**
     * Shows the scene on this client and waits until it's drawn. A client that is already
     * connected isn't always moved to a newly activated scene (for example, when it was moved
     * back to the previously active scene a moment before), so it is asked to view it. The scene
     * may not have reached this client yet, so that is waited for first.
     */
    async function showScene(sceneId) {
        await expectEventually(`scene ${sceneId} to reach this client`, () => game.scenes.has(sceneId), () => game.scenes.map((scene) => scene.id), { timeout: DRAW_TIMEOUT_MS });
        if (canvas.scene?.id !== sceneId) await game.scenes.get(sceneId).view();
        const reading = () => ({ drawn: canvas.scene?.id ?? null, ready: canvas.ready, active: game.scenes.active?.id ?? null });
        try {
            await expectEventually("the scene to be drawn", () => canvas.ready && canvas.scene?.id === sceneId, reading, { timeout: DRAW_TIMEOUT_MS });
        } catch (err) {
            const recent = recentProblems.length ? recentProblems.join("\n") : "(none)";
            throw new Error(`${err.message}\nThis client's recent console errors and warnings:\n${recent}`);
        }
    }

    /** Waits until this client has drawn the token, and returns it. */
    async function drawnToken(tokenId) {
        await expectEventually(`token ${tokenId} to be drawn`, () => Boolean(canvas.tokens?.get(tokenId)), () => null, { timeout: DRAW_TIMEOUT_MS });
        return canvas.tokens.get(tokenId);
    }

    // ======================================================================
    // Test engine and reports
    // ======================================================================

    function environment() {
        return {
            world: game.world.id,
            system: `${game.system.id} ${game.system.version}`,
            foundry: game.version,
            visage: game.modules.get(MODULE_ID)?.version ?? null,
            profile: globalThis.VisageTestSystem?.id ?? "default",
            modules: game.modules.filter((module) => module.active).map((module) => `${module.id} ${module.version}`),
        };
    }

    function preflightProblem({ needsCanvas }) {
        if (!api()) return "Visage is not active in this world.";
        if (!game.user.isGM) return "The test suites must be run by a Game Master.";
        if (needsCanvas && !canvas.ready) return "The canvas is not ready.";
        return null;
    }

    const errorMessage = (error) => error?.message ?? String(error);

    /**
     * A test can be marked as a known failure with `knownFailure: { systems: ["pf2e"], issue: "what
     * is wrong" }`, for a bug that has been found but not yet fixed. Without `systems`, the mark
     * applies in every system. Where it applies, a failure is reported as "known" and does not fail the
     * run, so the rest of the results stay usable. If the test passes there, it is reported as a
     * failure instead, so the mark is removed once the bug is fixed rather than hiding a regression
     * later.
     *
     * A bug that only shows some of the time is marked `intermittent: true`. Its test is still
     * reported as known when it fails, but a pass is just a pass, since passing says nothing about
     * whether the bug is fixed.
     */
    function applyKnownFailure(test, result) {
        const known = test.knownFailure;
        if (!known) return result;
        if (known.systems && !known.systems.includes(game.system.id)) return result;
        if (result.status === "failed") return { ...result, status: "known", issue: known.issue };
        if (result.status === "passed" && !known.intermittent) {
            return { name: test.name, status: "failed", error: `Marked as a known failure in ${game.system.id} (${known.issue}), but it passed. If the bug is fixed, remove the mark.` };
        }
        return result;
    }

    async function runOne(test, hooks, context) {
        const started = performance.now();
        let fixture = null;
        try {
            fixture = await hooks.beforeEach?.(test, context);
            await test.run(fixture, context);
            return applyKnownFailure(test, { name: test.name, status: "passed" });
        } catch (error) {
            if (error instanceof SkipSignal) return { name: test.name, status: "skipped", reason: error.message };
            return applyKnownFailure(test, { name: test.name, status: "failed", error: errorMessage(error) });
        } finally {
            await Promise.resolve(hooks.afterEach?.(fixture, context)).catch((error) => console.error(`${MODULE_ID} | clean-up after "${test.name}" failed`, error));
            console.debug(`${MODULE_ID} | test "${test.name}" finished in ${Math.round(performance.now() - started)}ms`);
        }
    }

    /**
     * Runs a suite's tests and returns a plain, serialisable report.
     * @param {Object} suite
     * @param {Object[]} suite.tests - `{ name, run(fixture, context) }` entries.
     * @param {boolean} [suite.needsCanvas=false] - Whether the suite draws on the canvas.
     * @param {() => Promise<Object>} [suite.beforeAll] - Builds shared fixtures; returns the context.
     * @param {(test, context) => Promise<*>} [suite.beforeEach] - Builds a test's fixture.
     * @param {(fixture, context) => Promise<void>} [suite.afterEach] - Removes a test's fixture.
     * @param {(context) => Promise<void>} [suite.afterAll] - Removes shared fixtures; also runs after a failure.
     * @param {Object} [options]
     * @param {string} [options.only] - Case-insensitive text; only tests whose name contains it run.
     */
    async function runSuite(suite, { only = "" } = {}) {
        const report = { environment: environment(), error: null, results: [] };
        report.error = preflightProblem({ needsCanvas: Boolean(suite.needsCanvas) });
        if (report.error) return report;

        const filter = only.toLowerCase();
        const selected = suite.tests.filter((test) => test.name.toLowerCase().includes(filter));
        if (!selected.length) return report;

        let context = {};
        try {
            context = (await suite.beforeAll?.()) ?? {};
            for (const test of selected) report.results.push(await runOne(test, suite, context));
        } catch (error) {
            // A suite whose fixtures can't be built here (kit.skip in beforeAll) skips every test
            if (error instanceof SkipSignal) report.results = selected.map((test) => ({ name: test.name, status: "skipped", reason: error.message }));
            else report.error = errorMessage(error);
        } finally {
            await Promise.resolve(suite.afterAll?.(context)).catch((error) => console.error(`${MODULE_ID} | test clean-up failed`, error));
        }
        return report;
    }

    function countResults(results) {
        const count = (status) => results.filter((result) => result.status === status).length;
        return { passed: count("passed"), failed: count("failed"), skipped: count("skipped"), known: count("known") };
    }

    /** Console and notification output for a run started by hand (a macro). */
    function printReport(title, { environment: env, error, results }) {
        console.group(`${MODULE_ID} | ${title} in ${env.world} (${env.system})`);
        if (error) console.error(`${MODULE_ID} | ${error}`);
        for (const result of results) {
            if (result.status === "passed") console.log(`${MODULE_ID} | PASS ${result.name}`);
            else if (result.status === "skipped") console.warn(`${MODULE_ID} | SKIP ${result.name}: ${result.reason}`);
            else if (result.status === "known") console.warn(`${MODULE_ID} | KNOWN ${result.name}: ${result.issue} (${result.error})`);
            else console.error(`${MODULE_ID} | FAIL ${result.name}: ${result.error}`);
        }
        const counts = countResults(results);
        const failed = counts.failed + (error ? 1 : 0);
        console.log(`${MODULE_ID} | ${counts.passed} passed, ${failed} failed, ${counts.skipped} skipped, ${counts.known} known`);
        console.groupEnd();
        const message = failed ? `Visage ${title}: ${failed} failed. See the console.` : `Visage ${title}: ${counts.passed} passed, ${counts.skipped} skipped.`;
        if (failed) ui.notifications.error(message);
        else ui.notifications.info(message);
    }

    /**
     * The ids of the status effects the system defines. Core Foundry and most systems keep
     * CONFIG.statusEffects as an array of `{ id, ... }`, but some (PF2e among them) keep an object
     * keyed by id, so both shapes are read.
     */
    function statusEffectIds() {
        const effects = CONFIG.statusEffects ?? [];
        if (Array.isArray(effects)) return effects.map((effect) => effect?.id).filter(Boolean);
        return Object.entries(effects).map(([key, effect]) => effect?.id ?? key);
    }

    /**
     * Facts about the world's system that system profiles need: actor types, status effect ids,
     * and the numeric and size-like data paths on a new actor of the first usable type.
     */
    async function describeSystem() {
        const name = "Visage Test Describe Actor";
        await removeActorsNamed(name);
        const actor = await createActor({ name });
        try {
            const flat = foundry.utils.flattenObject(actor.toObject().system ?? {});
            const interesting = Object.fromEntries(Object.entries(flat).filter(([key]) => /hp|health|hit|wound|size|scale/i.test(key)));
            return {
                system: `${game.system.id} ${game.system.version}`,
                profile: globalThis.VisageTestSystem?.id ?? "default",
                actorTypes: orderedActorTypes(),
                createdActorType: actor.type,
                statusEffects: statusEffectIds(),
                systemPaths: Object.fromEntries(Object.entries(interesting).map(([key, value]) => [`system.${key}`, value])),
                prototypeToken: dimensions(actor.prototypeToken),
            };
        } finally {
            await actor.delete();
        }
    }

    globalThis.VisageTestKit = {
        MODULE_ID,
        api,
        profile,
        sleep,
        describe,
        skip,
        check,
        expectEventually,
        SIZE,
        dimensions,
        positionOf,
        snapshot,
        snapshotDimensions,
        hasSize,
        showsTexture,
        expectSize,
        expectSnapshotSize,
        expectTexture,
        expectPosition,
        expectCleanStack,
        closeTo,
        colourOf,
        appearanceOf,
        expectAppearance,
        applyVisage,
        removeVisage,
        moveToken,
        resaveUnchanged,
        resizeExternally,
        retextureExternally,
        createActor,
        removeActorsNamed,
        createToken,
        deleteToken,
        tokenSuiteFixtures,
        createTestScene,
        disposeTestScene,
        removeTestScenes,
        runAsPlayer,
        runAsSecondGM,
        closeSecondGM,
        importModuleFile,
        waitForScene,
        waitForCanvasSettled,
        showScene,
        drawnToken,
        runSuite,
        countResults,
        printReport,
        describeSystem,
        recentProblems: () => [...recentProblems],
    };
})();
