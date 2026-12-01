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
