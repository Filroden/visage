/**
 * Visage integration test suite.
 *
 * Runs inside a Foundry world as a Game Master. It drives Visage through its public API and then
 * makes the ordinary document updates that core Foundry, game systems and other modules make to a
 * token while a Visage is active: moving it, re-saving Token Config without changes, and resizing
 * or re-texturing it from outside Visage. After each step it checks both what the token shows and
 * the background snapshot (`flags.visage.originalState`) that Visage restores when the stack clears.
 *
 * Every scenario builds its own fixtures (a temporary actor, a fresh token and Visages with fixed
 * test ids) and removes them afterwards, so the suite does not depend on any world's library and can
 * run in any game system. Leftovers from an interrupted run are cleared before the next run starts.
 *
 * Two ways to run it:
 * - Automated: `npm test` injects this file into one or more worlds (see tests/README.md).
 * - Manually: paste the whole file into a Script macro and execute it. Results are written to the
 *   console and summarised in a notification.
 */
(() => {
    const MODULE_ID = "visage";

    /** How often a polled expectation is re-checked, and how long it may take before failing. */
    const POLL_INTERVAL_MS = 50;
    const EXPECT_TIMEOUT_MS = 4000;

    /** Token sizes in grid units. The base is deliberately larger than 1 so a shrink is visible. */
    const BASE_SIZE = 2;
    const SHRUNK_SIZE = 1;
    const GROWN_SIZE = 4;
    const EXTERNAL_SIZE = 3;

    /** How far (in grid squares) the move scenarios drag the token. */
    const MOVE_SQUARES = 2;

    /** Alpha values. */
    const BASE_ALPHA = 1;
    const FADED_ALPHA = 0.5;

    /** Core Foundry icons, present in every installation. */
    const BASE_TEXTURE = "icons/svg/mystery-man.svg";
    const VISAGE_TEXTURE = "icons/svg/cowled.svg";
    const EXTERNAL_TEXTURE = "icons/svg/skull.svg";

    const FIXTURE_ACTOR_NAME = "Visage Test Actor";
    const FIXTURE_TOKEN_NAME = "Visage Test Token";
    const ALIAS_NAME = "Visage Test Alias";
    const RENAMED_NAME = "Visage Test Renamed";

    /** Actor types tried first when creating the fixture actor. Any other type is tried afterwards. */
    const PREFERRED_ACTOR_TYPES = ["npc", "creature", "character"];

    /** Fixed ids (Foundry ids are 16 letters or digits), so a rerun replaces rather than duplicates. */
    const IDS = {
        disguise: "VisageTestDisgui",
        shrink: "VisageTestShrink",
        grow: "VisageTestGrowth",
        skin: "VisageTestSkinOv",
        fade: "VisageTestFadeOv",
        alias: "VisageTestNameOv",
        globalShrink: "VisageTestGlobal",
    };

    const SIZE = (n) => ({ width: n, height: n, depth: n });

    /** The Visages the scenarios use. `scope` decides whether each is stored on the actor or globally. */
    const FIXTURE_VISAGES = [
        { id: IDS.disguise, scope: "local", label: "Test Disguise", mode: "identity", changes: { ...SIZE(SHRUNK_SIZE), texture: { src: VISAGE_TEXTURE } } },
        { id: IDS.shrink, scope: "local", label: "Test Shrink", mode: "overlay", changes: SIZE(SHRUNK_SIZE) },
        { id: IDS.grow, scope: "local", label: "Test Grow", mode: "overlay", changes: SIZE(GROWN_SIZE) },
        { id: IDS.skin, scope: "local", label: "Test Skin", mode: "overlay", changes: { texture: { src: VISAGE_TEXTURE } } },
        { id: IDS.fade, scope: "local", label: "Test Fade", mode: "overlay", changes: { alpha: FADED_ALPHA } },
        { id: IDS.alias, scope: "local", label: "Test Alias", mode: "overlay", changes: { name: ALIAS_NAME } },
        { id: IDS.globalShrink, scope: "global", label: "Visage Test Global Shrink", mode: "overlay", changes: SIZE(SHRUNK_SIZE) },
    ];

    // ======================================================================
    // Small utilities
    // ======================================================================

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    const api = () => game.modules.get(MODULE_ID)?.api;

    const dimensions = (doc) => ({ width: doc.width, height: doc.height, depth: doc.depth });

    const snapshot = (doc) => doc.getFlag(MODULE_ID, "originalState") ?? null;

    const snapshotDimensions = (doc) => {
        const state = snapshot(doc);
        return state ? { width: state.width, height: state.height, depth: state.depth } : null;
    };

    const positionOf = (doc) => ({ x: doc.x, y: doc.y });

    const hasSize = (dims, n) => dims?.width === n && dims?.height === n && dims?.depth === n;

    /** Texture paths can be resolved or URL-encoded by Foundry, so compare by file name. */
    const showsTexture = (src, expected) => typeof src === "string" && decodeURIComponent(src).endsWith(expected.split("/").pop());

    const describe = (value) => JSON.stringify(value);

    /**
     * Waits until the predicate holds, or throws once the timeout passes. Visage applies changes
     * through a per-token queue and Foundry animates some updates, so state is polled rather than
     * read once straight after an awaited call.
     * @param {string} expectation - Plain description of what should be true.
     * @param {() => boolean} predicate - The check.
     * @param {() => *} actual - Produces the observed state for the failure message.
     */
    async function expectEventually(expectation, predicate, actual) {
        const deadline = performance.now() + EXPECT_TIMEOUT_MS;
        while (performance.now() <= deadline) {
            if (predicate()) return;
            await sleep(POLL_INTERVAL_MS);
        }
        throw new Error(`Expected ${expectation}; observed ${describe(actual())}`);
    }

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
        await expectEventually("the token to reach its destination", () => doc.x === target.x, () => ({ x: doc.x, y: doc.y }));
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
    // Fixtures
    // ======================================================================

    function orderedActorTypes() {
        const types = (game.documentTypes?.Actor ?? []).filter((type) => type !== "base");
        const preferred = PREFERRED_ACTOR_TYPES.filter((type) => types.includes(type));
        return [...preferred, ...types.filter((type) => !preferred.includes(type))];
    }

    /**
     * Creates the fixture actor. Systems define their own actor types and some reject a bare
     * creation for particular types, so each type is tried in turn.
     */
    async function createFixtureActor() {
        let lastError = null;
        for (const type of orderedActorTypes()) {
            try {
                const actor = await Actor.implementation.create({
                    name: FIXTURE_ACTOR_NAME,
                    type,
                    img: BASE_TEXTURE,
                    prototypeToken: { name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), texture: { src: BASE_TEXTURE }, actorLink: false },
                });
                if (actor) return actor;
            } catch (error) {
                lastError = error;
            }
        }
        throw new Error(`Could not create a test actor in this system: ${lastError?.message ?? "no actor types"}`);
    }

    async function saveFixtureVisages(actor) {
        for (const { scope, ...visage } of FIXTURE_VISAGES) {
            const target = scope === "local" ? actor : null;
            await api().Data.save({ category: "Visage Tests", tags: [], ...visage }, target);
        }
    }

    /** Removes anything a previous, interrupted run may have left behind. */
    async function removeLeftovers(scene) {
        const actors = game.actors.filter((actor) => actor.name === FIXTURE_ACTOR_NAME);
        const actorIds = new Set(actors.map((actor) => actor.id));
        const tokenIds = scene.tokens.filter((token) => actorIds.has(token.actorId)).map((token) => token.id);
        if (tokenIds.length) await scene.deleteEmbeddedDocuments("Token", tokenIds);
        if (actors.length) await Actor.implementation.deleteDocuments(actors.map((actor) => actor.id));
        for (const { id, scope } of FIXTURE_VISAGES) {
            if (scope === "global") await api().Data.destroy(id);
        }
    }

    /**
     * Places a fresh token for one scenario at the scene's top-left corner and forces the base
     * appearance, because some systems resize a new token from the actor's creature size.
     */
    async function createFixtureToken(scene, actor, { linked }) {
        const { sceneX, sceneY } = scene.dimensions;
        const data = (await actor.getTokenDocument({ x: sceneX, y: sceneY, actorLink: linked })).toObject();
        const [doc] = await scene.createEmbeddedDocuments("Token", [data]);
        await doc.update({ name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), alpha: BASE_ALPHA, "texture.src": BASE_TEXTURE });
        await expectEventually("the fixture token to be drawn", () => Boolean(canvas.tokens.get(doc.id)), () => doc.id);
        const token = canvas.tokens.get(doc.id);
        await expectSize(token, BASE_SIZE, "the fixture token");
        return token;
    }

    async function disposeFixtureToken(scene, token) {
        if (!token) return;
        await api().revert(token.id);
        if (scene.tokens.has(token.id)) await scene.deleteEmbeddedDocuments("Token", [token.id]);
    }

    // ======================================================================
    // Scenarios
    // ======================================================================

    /**
     * Each scenario receives a fresh base token (2x2x2, base texture, alpha 1) and must leave
     * nothing behind but that token, which the harness deletes. `linked` selects an actor-linked
     * token; the default is unlinked.
     */
    const SCENARIOS = [
        {
            name: "An overlay size change applies and is removed",
            async run(token) {
                await applyVisage(token, IDS.shrink);
                await expectSize(token, SHRUNK_SIZE);
                await removeVisage(token, IDS.shrink);
                await expectSize(token, BASE_SIZE);
                await expectCleanStack(token);
            },
        },
        {
            name: "An identity disguise keeps the original size when the token moves",
            async run(token) {
                await applyVisage(token, IDS.disguise);
                await expectSize(token, SHRUNK_SIZE);
                await moveToken(token);
                await expectSize(token, SHRUNK_SIZE);
                await expectSnapshotSize(token, BASE_SIZE);
                await removeVisage(token, IDS.disguise);
                await expectSize(token, BASE_SIZE);
                await expectTexture(token, BASE_TEXTURE);
            },
        },
        {
            name: "An identity disguise on a linked token keeps the original size when the token moves",
            linked: true,
            async run(token) {
                await applyVisage(token, IDS.disguise);
                await moveToken(token);
                await expectSnapshotSize(token, BASE_SIZE);
                await removeVisage(token, IDS.disguise);
                await expectSize(token, BASE_SIZE);
            },
        },
        {
            name: "An overlay keeps the original size through a move and a full revert",
            async run(token) {
                await applyVisage(token, IDS.shrink);
                await moveToken(token);
                await moveToken(token);
                await expectSnapshotSize(token, BASE_SIZE);
                await api().revert(token.id);
                await expectSize(token, BASE_SIZE);
                await expectCleanStack(token);
            },
        },
        {
            name: "A global overlay keeps the original size when the token moves",
            async run(token) {
                await applyVisage(token, IDS.globalShrink);
                await expectSize(token, SHRUNK_SIZE);
                await moveToken(token);
                await removeVisage(token, IDS.globalShrink);
                await expectSize(token, BASE_SIZE);
            },
        },
        {
            name: "Saving Token Config without changes keeps the original state",
            async run(token) {
                await applyVisage(token, IDS.disguise);
                await expectSize(token, SHRUNK_SIZE);
                await resaveUnchanged(token);
                await expectSnapshotSize(token, BASE_SIZE);
                await expectEventually(
                    "the original state to keep the base texture",
                    () => showsTexture(snapshot(token.document)?.texture?.src, BASE_TEXTURE),
                    () => snapshot(token.document)?.texture?.src,
                );
                await removeVisage(token, IDS.disguise);
                await expectSize(token, BASE_SIZE);
                await expectTexture(token, BASE_TEXTURE);
            },
        },
        {
            name: "An outside resize while a Visage is active becomes the new base size",
            async run(token) {
                await applyVisage(token, IDS.shrink);
                await expectSize(token, SHRUNK_SIZE);
                const position = positionOf(token.document);
                await resizeExternally(token, EXTERNAL_SIZE);
                await expectSnapshotSize(token, EXTERNAL_SIZE);
                await expectSize(token, SHRUNK_SIZE, "the token (still showing the Visage)");
                await expectPosition(token, position);
                await removeVisage(token, IDS.shrink);
                await expectSize(token, EXTERNAL_SIZE);
            },
        },
        {
            name: "An outside rename and resize in one update both reach the base",
            async run(token) {
                await applyVisage(token, IDS.shrink);
                await expectSize(token, SHRUNK_SIZE);
                await token.document.update({ name: RENAMED_NAME, ...SIZE(EXTERNAL_SIZE) });
                await expectEventually(`the name ${RENAMED_NAME}`, () => token.document.name === RENAMED_NAME, () => token.document.name);
                await expectSnapshotSize(token, EXTERNAL_SIZE);
                await removeVisage(token, IDS.shrink);
                await expectSize(token, EXTERNAL_SIZE);
                await expectEventually(`the name ${RENAMED_NAME}`, () => token.document.name === RENAMED_NAME, () => token.document.name);
            },
        },
        {
            name: "An outside resize while a Visage that leaves the size alone is active resizes the token",
            async run(token) {
                await applyVisage(token, IDS.fade);
                await resizeExternally(token, EXTERNAL_SIZE);
                await expectSize(token, EXTERNAL_SIZE);
                await expectSnapshotSize(token, EXTERNAL_SIZE);
                await removeVisage(token, IDS.fade);
                await expectSize(token, EXTERNAL_SIZE);
            },
        },
        {
            name: "An outside texture change while a Visage changes the texture becomes the new base texture",
            async run(token) {
                await applyVisage(token, IDS.skin);
                await expectTexture(token, VISAGE_TEXTURE);
                await retextureExternally(token, EXTERNAL_TEXTURE);
                await expectTexture(token, VISAGE_TEXTURE);
                await removeVisage(token, IDS.skin);
                await expectTexture(token, EXTERNAL_TEXTURE);
            },
        },
        {
            name: "Stacked size overlays resolve by stack order",
            async run(token) {
                await applyVisage(token, IDS.grow);
                await expectSize(token, GROWN_SIZE);
                await applyVisage(token, IDS.shrink);
                await expectSize(token, SHRUNK_SIZE);
                await removeVisage(token, IDS.shrink);
                await expectSize(token, GROWN_SIZE);
                await api().revert(token.id);
                await expectSize(token, BASE_SIZE);
            },
        },
        {
            name: "A disabled layer reveals the layers beneath it",
            async run(token) {
                await applyVisage(token, IDS.fade);
                await expectEventually(`alpha ${FADED_ALPHA}`, () => token.document.alpha === FADED_ALPHA, () => token.document.alpha);
                await api().toggleLayer(token.id, IDS.fade);
                await expectEventually(`alpha ${BASE_ALPHA}`, () => token.document.alpha === BASE_ALPHA, () => token.document.alpha);
                await api().revert(token.id);
                await expectCleanStack(token);
            },
        },
        {
            name: "A name override survives a move and is reverted",
            async run(token) {
                await applyVisage(token, IDS.alias);
                await expectEventually(`the name ${ALIAS_NAME}`, () => token.document.name === ALIAS_NAME, () => token.document.name);
                await moveToken(token);
                await api().revert(token.id);
                await expectEventually(`the name ${FIXTURE_TOKEN_NAME}`, () => token.document.name === FIXTURE_TOKEN_NAME, () => token.document.name);
            },
        },
    ];

    // ======================================================================
    // Runner
    // ======================================================================

    function environmentSummary() {
        return {
            world: game.world.id,
            system: `${game.system.id} ${game.system.version}`,
            foundry: game.version,
            visage: game.modules.get(MODULE_ID)?.version ?? null,
        };
    }

    function preflightProblem() {
        if (!api()?.Data) return "Visage is not active in this world.";
        if (!game.user.isGM) return "The test suite must be run by a Game Master.";
        if (!canvas.ready || !canvas.scene) return "No scene is being viewed.";
        return null;
    }

    async function runScenario(scenario, scene, actor) {
        const started = performance.now();
        let token = null;
        try {
            token = await createFixtureToken(scene, actor, { linked: Boolean(scenario.linked) });
            await scenario.run(token);
            return { name: scenario.name, passed: true };
        } catch (error) {
            return { name: scenario.name, passed: false, error: error?.message ?? String(error) };
        } finally {
            await disposeFixtureToken(scene, token).catch(() => {});
            const elapsed = Math.round(performance.now() - started);
            console.debug(`${MODULE_ID} | test "${scenario.name}" finished in ${elapsed}ms`);
        }
    }

    /**
     * Runs the scenarios and returns a plain, serialisable report.
     * @param {Object} [options]
     * @param {string} [options.only] - Case-insensitive text; only scenarios whose name contains it run.
     */
    async function run({ only = "" } = {}) {
        const environment = environmentSummary();
        const problem = preflightProblem();
        if (problem) return { environment, error: problem, results: [] };

        const scene = canvas.scene;
        const filter = only.toLowerCase();
        const selected = SCENARIOS.filter((scenario) => scenario.name.toLowerCase().includes(filter));
        const results = [];
        let actor = null;
        try {
            await removeLeftovers(scene);
            actor = await createFixtureActor();
            await saveFixtureVisages(actor);
            for (const scenario of selected) results.push(await runScenario(scenario, scene, actor));
        } catch (error) {
            return { environment, error: error?.message ?? String(error), results };
        } finally {
            await removeLeftovers(scene).catch((error) => console.error(`${MODULE_ID} | test cleanup failed`, error));
        }
        return { environment, error: null, results };
    }

    /** Console and notification output for a manual (macro) run. */
    function report({ environment, error, results }) {
        console.group(`${MODULE_ID} | Test suite in ${environment.world} (${environment.system})`);
        if (error) console.error(`${MODULE_ID} | ${error}`);
        for (const result of results) {
            if (result.passed) console.log(`${MODULE_ID} | PASS ${result.name}`);
            else console.error(`${MODULE_ID} | FAIL ${result.name}: ${result.error}`);
        }
        const failed = results.filter((result) => !result.passed).length + (error ? 1 : 0);
        console.log(`${MODULE_ID} | ${results.length - failed} passed, ${failed} failed`);
        console.groupEnd();
        const message = failed ? `Visage tests: ${failed} failed. See the console.` : `Visage tests: all ${results.length} passed.`;
        if (failed) ui.notifications.error(message);
        else ui.notifications.info(message);
    }

    globalThis.VisageTestSuite = { run, scenarios: SCENARIOS.map((scenario) => scenario.name) };

    // The automated runner sets this flag before injecting the file and calls run() itself.
    if (!globalThis.VISAGE_TEST_RUNNER) run().then(report);
})();
