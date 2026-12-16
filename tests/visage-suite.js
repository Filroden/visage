/**
 * Visage token behaviour suite.
 *
 * Runs inside a Foundry world as a Game Master, after tests/lib/browser-helpers.js (and the system
 * profile). It drives Visage through its public API and then makes the ordinary document updates
 * that core Foundry, game systems and other modules make to a token while a Visage is active:
 * moving it, re-saving Token Config without changes, and resizing or re-texturing it from outside
 * Visage. After each step it checks both what the token shows and the background snapshot
 * (`flags.visage.originalState`) that Visage restores when the stack clears.
 *
 * The suite builds its own fixtures (kit.tokenSuiteFixtures): a test scene, a temporary actor,
 * Visages with fixed test ids, and a fresh token for every scenario. Everything is removed
 * afterwards, and leftovers from an interrupted run are cleared before the next run starts.
 */
(() => {
    const kit = globalThis.VisageTestKit;
    if (!kit) throw new Error("Load tests/lib/browser-helpers.js before this suite.");
    const { SIZE } = kit;

    /** Token sizes in grid units. The base is deliberately larger than 1 so a shrink is visible. */
    const BASE_SIZE = 2;
    const SHRUNK_SIZE = 1;
    const GROWN_SIZE = 4;
    const EXTERNAL_SIZE = 3;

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

    /** The appearance every scenario's token starts with. */
    const BASE_TOKEN = { name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), alpha: BASE_ALPHA, "texture.src": BASE_TEXTURE };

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

    const expectName = (token, name) => kit.expectEventually(`the name ${name}`, () => token.document.name === name, () => token.document.name);

    const expectAlpha = (token, alpha) => kit.expectEventually(`alpha ${alpha}`, () => token.document.alpha === alpha, () => token.document.alpha);

    const fixtures = kit.tokenSuiteFixtures({
        actorName: FIXTURE_ACTOR_NAME,
        prototypeToken: { name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), texture: { src: BASE_TEXTURE }, actorLink: false },
        baseToken: BASE_TOKEN,
        visages: FIXTURE_VISAGES,
    });

    // ======================================================================
    // The Selector HUD, opened through the API
    // ======================================================================

    /** How long to wait before checking that the Selector is still open. */
    const SELECTOR_QUIET_MS = 500;

    /** Viewport edges (in pixels) the Selector is opened at. */
    const ANCHORED_RIGHT_BOTTOM = { right: 120, bottom: 90 };
    const ANCHORED_LEFT_TOP = { left: 60, top: 70 };

    /** A button standing in for another module's Visage button, matched by its toggle selector. */
    const TOGGLE_ATTRIBUTE = "data-visage-test-toggle";
    const TOGGLE_SELECTOR = `[${TOGGLE_ATTRIBUTE}]`;

    const selectorId = (token) => `visage-selector-${token.actor.id}-${token.id}`;

    const selectorApp = (token) => foundry.applications.instances.get(selectorId(token)) ?? null;

    async function expectSelectorOpen(token) {
        await kit.expectEventually("the Selector HUD to open", () => Boolean(document.getElementById(selectorId(token))), () => null);
        return document.getElementById(selectorId(token));
    }

    const expectSelectorClosed = (token, when) => kit.expectEventually(`the Selector HUD to close ${when}`, () => !document.getElementById(selectorId(token)) && !selectorApp(token), () => Boolean(selectorApp(token)));

    /** Closes the Selector if a scenario left it open, so the next scenario starts without one. */
    async function closeSelector(token) {
        await selectorApp(token)?.close({ animate: false });
    }

    function expectEdges(element, expected, opened) {
        const actual = Object.fromEntries(Object.keys(expected).map((edge) => [edge, element.style[edge]]));
        const wanted = Object.fromEntries(Object.entries(expected).map(([edge, value]) => [edge, `${value}px`]));
        kit.check(kit.describe(actual) === kit.describe(wanted), `Expected the Selector opened ${opened} at ${kit.describe(wanted)}; it is at ${kit.describe(actual)}.`);
    }

    function pointerDownOn(element) {
        element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    }

    /** Adds the stand-in button for a scenario. The scenario removes it when it ends. */
    function addToggleButton() {
        const button = document.createElement("button");
        button.setAttribute(TOGGLE_ATTRIBUTE, "");
        button.textContent = "Visage test toggle";
        document.body.append(button);
        return button;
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
                await kit.applyVisage(token, IDS.shrink);
                await kit.expectSize(token, SHRUNK_SIZE);
                await kit.removeVisage(token, IDS.shrink);
                await kit.expectSize(token, BASE_SIZE);
                await kit.expectCleanStack(token);
            },
        },
        {
            name: "An identity disguise keeps the original size when the token moves",
            async run(token) {
                await kit.applyVisage(token, IDS.disguise);
                await kit.expectSize(token, SHRUNK_SIZE);
                await kit.moveToken(token);
                await kit.expectSize(token, SHRUNK_SIZE);
                await kit.expectSnapshotSize(token, BASE_SIZE);
                await kit.removeVisage(token, IDS.disguise);
                await kit.expectSize(token, BASE_SIZE);
                await kit.expectTexture(token, BASE_TEXTURE);
            },
        },
        {
            name: "An identity disguise on a linked token keeps the original size when the token moves",
            linked: true,
            async run(token) {
                await kit.applyVisage(token, IDS.disguise);
                await kit.moveToken(token);
                await kit.expectSnapshotSize(token, BASE_SIZE);
                await kit.removeVisage(token, IDS.disguise);
                await kit.expectSize(token, BASE_SIZE);
            },
        },
        {
            name: "An overlay keeps the original size through a move and a full revert",
            async run(token) {
                await kit.applyVisage(token, IDS.shrink);
                await kit.moveToken(token);
                await kit.moveToken(token);
                await kit.expectSnapshotSize(token, BASE_SIZE);
                await kit.api().revert(token.id);
                await kit.expectSize(token, BASE_SIZE);
                await kit.expectCleanStack(token);
            },
        },
        {
            name: "A global overlay keeps the original size when the token moves",
            async run(token) {
                await kit.applyVisage(token, IDS.globalShrink);
                await kit.expectSize(token, SHRUNK_SIZE);
                await kit.moveToken(token);
                await kit.removeVisage(token, IDS.globalShrink);
                await kit.expectSize(token, BASE_SIZE);
            },
        },
        {
            name: "Saving Token Config without changes keeps the original state",
            async run(token) {
                await kit.applyVisage(token, IDS.disguise);
                await kit.expectSize(token, SHRUNK_SIZE);
                await kit.resaveUnchanged(token);
                await kit.expectSnapshotSize(token, BASE_SIZE);
                await kit.expectEventually(
                    "the original state to keep the base texture",
                    () => kit.showsTexture(kit.snapshot(token.document)?.texture?.src, BASE_TEXTURE),
                    () => kit.snapshot(token.document)?.texture?.src,
                );
                await kit.removeVisage(token, IDS.disguise);
                await kit.expectSize(token, BASE_SIZE);
                await kit.expectTexture(token, BASE_TEXTURE);
            },
        },
        {
            name: "An outside resize while a Visage is active becomes the new base size",
            async run(token) {
                await kit.applyVisage(token, IDS.shrink);
                await kit.expectSize(token, SHRUNK_SIZE);
                const position = kit.positionOf(token.document);
                await kit.resizeExternally(token, EXTERNAL_SIZE);
                await kit.expectSnapshotSize(token, EXTERNAL_SIZE);
                await kit.expectSize(token, SHRUNK_SIZE, "the token (still showing the Visage)");
                await kit.expectPosition(token, position);
                await kit.removeVisage(token, IDS.shrink);
                await kit.expectSize(token, EXTERNAL_SIZE);
            },
        },
        {
            name: "An outside rename and resize in one update both reach the base",
            async run(token) {
                await kit.applyVisage(token, IDS.shrink);
                await kit.expectSize(token, SHRUNK_SIZE);
                await token.document.update({ name: RENAMED_NAME, ...SIZE(EXTERNAL_SIZE) });
                await expectName(token, RENAMED_NAME);
                await kit.expectSnapshotSize(token, EXTERNAL_SIZE);
                await kit.removeVisage(token, IDS.shrink);
                await kit.expectSize(token, EXTERNAL_SIZE);
                await expectName(token, RENAMED_NAME);
            },
        },
        {
            name: "An outside resize while a Visage that leaves the size alone is active resizes the token",
            async run(token) {
                await kit.applyVisage(token, IDS.fade);
                await kit.resizeExternally(token, EXTERNAL_SIZE);
                await kit.expectSize(token, EXTERNAL_SIZE);
                await kit.expectSnapshotSize(token, EXTERNAL_SIZE);
                await kit.removeVisage(token, IDS.fade);
                await kit.expectSize(token, EXTERNAL_SIZE);
            },
        },
        {
            name: "An outside texture change while a Visage changes the texture becomes the new base texture",
            async run(token) {
                await kit.applyVisage(token, IDS.skin);
                await kit.expectTexture(token, VISAGE_TEXTURE);
                await kit.retextureExternally(token, EXTERNAL_TEXTURE);
                await kit.expectTexture(token, VISAGE_TEXTURE);
                await kit.removeVisage(token, IDS.skin);
                await kit.expectTexture(token, EXTERNAL_TEXTURE);
            },
        },
        {
            name: "Stacked size overlays resolve by stack order",
            async run(token) {
                await kit.applyVisage(token, IDS.grow);
                await kit.expectSize(token, GROWN_SIZE);
                await kit.applyVisage(token, IDS.shrink);
                await kit.expectSize(token, SHRUNK_SIZE);
                await kit.removeVisage(token, IDS.shrink);
                await kit.expectSize(token, GROWN_SIZE);
                await kit.api().revert(token.id);
                await kit.expectSize(token, BASE_SIZE);
            },
        },
        {
            name: "A disabled layer reveals the layers beneath it",
            async run(token) {
                await kit.applyVisage(token, IDS.fade);
                await expectAlpha(token, FADED_ALPHA);
                await kit.api().toggleLayer(token.id, IDS.fade);
                await expectAlpha(token, BASE_ALPHA);
                await kit.api().revert(token.id);
                await kit.expectCleanStack(token);
            },
        },
        {
            name: "A name override survives a move and is reverted",
            async run(token) {
                await kit.applyVisage(token, IDS.alias);
                await expectName(token, ALIAS_NAME);
                await kit.moveToken(token);
                await kit.api().revert(token.id);
                await expectName(token, FIXTURE_TOKEN_NAME);
            },
        },
        {
            name: "The API opens the Selector HUD at the edges it's given, and a second call closes it",
            async run(token) {
                const api = kit.api();
                try {
                    kit.check(api.canOpen(token) && api.canOpen(token.document) && api.canOpen(token.id), "Expected canOpen to be true for the GM, given a token, its document or its id.");

                    kit.check(api.openSelector(token, { position: ANCHORED_RIGHT_BOTTOM }) !== null, "Expected openSelector to return the Selector it opened.");
                    expectEdges(await expectSelectorOpen(token), ANCHORED_RIGHT_BOTTOM, "with right and bottom");
                    kit.check(api.openSelector(token) === null, "Expected a second openSelector to close the Selector and return null.");
                    await expectSelectorClosed(token, "after the second call");

                    api.openSelector(token.document, { position: ANCHORED_LEFT_TOP });
                    expectEdges(await expectSelectorOpen(token), ANCHORED_LEFT_TOP, "with left and top");
                    api.openSelector(token.id);
                    await expectSelectorClosed(token, "after a call with the token id");

                    const anchor = { left: window.innerWidth - 100, right: window.innerWidth - 60, top: 100, bottom: 140 };
                    api.openSelector(token, { anchor });
                    const beside = await expectSelectorOpen(token);
                    kit.check(beside.style.right !== "" && beside.style.top === `${anchor.top}px`, `Expected the Selector opened beside an anchor near the right edge to open to its left, growing down from its top; it has right ${beside.style.right || "unset"} and top ${beside.style.top || "unset"}.`);
                } finally {
                    await closeSelector(token);
                }
            },
        },
        {
            name: "A click on the caller's toggle button doesn't close the Selector HUD, and a click elsewhere does",
            async run(token) {
                const button = addToggleButton();
                try {
                    kit.api().openSelector(token, { position: ANCHORED_LEFT_TOP, toggleSelector: TOGGLE_SELECTOR });
                    await expectSelectorOpen(token);

                    pointerDownOn(button);
                    await kit.sleep(SELECTOR_QUIET_MS);
                    kit.check(Boolean(selectorApp(token)), "Expected the Selector to stay open after a pointerdown on the toggle button.");

                    pointerDownOn(document.body);
                    await expectSelectorClosed(token, "after a click outside it");
                } finally {
                    button.remove();
                    await closeSelector(token);
                }
            },
        },
        {
            name: "A pinned Selector HUD stays open when opened again, and keeps the toggle button after unpinning",
            async run(token) {
                const api = kit.api();
                const button = addToggleButton();
                try {
                    api.openSelector(token, { position: ANCHORED_LEFT_TOP, toggleSelector: TOGGLE_SELECTOR });
                    await expectSelectorOpen(token);

                    await selectorApp(token)._onTogglePin();
                    await kit.expectEventually("the Selector to be pinned", () => selectorApp(token)?.isWindowMode === true, () => selectorApp(token)?.isWindowMode);
                    kit.check(api.openSelector(token) === selectorApp(token), "Expected openSelector on a pinned Selector to return it.");
                    await kit.sleep(SELECTOR_QUIET_MS);
                    kit.check(selectorApp(token)?.isWindowMode === true, "Expected the pinned Selector to stay open when opened again.");

                    await selectorApp(token)._onTogglePin();
                    await kit.expectEventually("the Selector to be unpinned", () => selectorApp(token)?.isWindowMode === false, () => selectorApp(token)?.isWindowMode);
                    await expectSelectorOpen(token);
                    pointerDownOn(button);
                    await kit.sleep(SELECTOR_QUIET_MS);
                    kit.check(Boolean(selectorApp(token)), "Expected the unpinned Selector to stay open after a pointerdown on the toggle button.");
                } finally {
                    button.remove();
                    await closeSelector(token);
                }
            },
        },
        {
            name: "Selecting a Visage in a Selector HUD opened through the API applies it and closes the Selector",
            async run(token) {
                try {
                    kit.api().openSelector(token, { position: ANCHORED_LEFT_TOP });
                    const element = await expectSelectorOpen(token);
                    const tileSelector = `.visage-tile[data-form-key="${IDS.shrink}"]`;
                    await kit.expectEventually("the Selector to show the shrink Visage", () => Boolean(element.querySelector(tileSelector)), () => null);
                    element.querySelector(tileSelector).click();
                    await kit.expectSize(token, SHRUNK_SIZE);
                    await expectSelectorClosed(token, "after selecting a Visage");
                    await kit.removeVisage(token, IDS.shrink);
                    await kit.expectSize(token, BASE_SIZE);
                } finally {
                    await closeSelector(token);
                }
            },
        },
    ];

    const suite = { title: "Token behaviour", needsCanvas: true, tests: SCENARIOS, ...fixtures };

    globalThis.VisageTestSuite = {
        title: suite.title,
        tests: SCENARIOS.map((scenario) => scenario.name),
        run: (options) => kit.runSuite(suite, options),
    };

    // The automated runner sets this flag before injecting the file and calls run() itself.
    if (!globalThis.VISAGE_TEST_RUNNER) globalThis.VisageTestSuite.run().then((report) => kit.printReport(suite.title, report));
})();
