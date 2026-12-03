/**
 * Visage players and permissions suite.
 *
 * Runs inside a Foundry world as a Game Master, after tests/lib/browser-helpers.js and the system
 * profile, with a second browser session joined as a player (the automated runner opens it; see
 * kit.runAsPlayer). Run as a macro, without that session, every test is skipped.
 *
 * The player is given ownership of the fixture actor, so they own every scenario's token. The
 * scenarios check, from both sides:
 * - what a player can apply, remove, toggle and revert, and what they see in their list, for
 *   visible and hidden local Visages and public and private global Visages;
 * - that Visages the GM applied and hid from players can't be removed or replaced by the player;
 * - that GM-only mode stops players using Visage through the API;
 * - that a player can't create global Visages;
 * - that a player's own moves and resizes keep the token's base size right while a Visage is
 *   active (Visage intercepts updates in the client of the user who makes them);
 * - that a status the player adds triggers the GM's automation, and that the player sees what the
 *   GM applies.
 *
 * The test scene is activated for the run, so the player's canvas shows it, and the scene that
 * was active before is activated again afterwards.
 */
(() => {
    const kit = globalThis.VisageTestKit;
    if (!kit) throw new Error("Load tests/lib/browser-helpers.js before this suite.");
    const { MODULE_ID, SIZE } = kit;

    const BASE_SIZE = 2;
    const SHRUNK_SIZE = 1;
    const EXTERNAL_SIZE = 3;
    const MARK_ALPHA = 0.5;

    const BASE_TEXTURE = "icons/svg/mystery-man.svg";
    const VISIBLE_IDENTITY_TEXTURE = "icons/svg/sun.svg";
    const HIDDEN_IDENTITY_TEXTURE = "icons/svg/cowled.svg";

    const FIXTURE_ACTOR_NAME = "Visage Test Player Actor";
    const FIXTURE_TOKEN_NAME = "Visage Test Player Token";

    /** How long to wait before checking that something has not changed. */
    const QUIET_PERIOD_MS = 1000;

    /** The engine's debounce plus the GM's apply, as in the automation suite. */
    const AUTOMATION_TIMEOUT_MS = 5000;

    /** How long the player's client may take to receive the GM's change to a token, and how often to look. */
    const PLAYER_SYNC_TIMEOUT_MS = 5000;
    const PLAYER_POLL_MS = 100;

    /** Fixed ids (Foundry ids are 16 letters or digits), so a rerun replaces rather than duplicates. */
    const IDS = {
        visible: "VisageTestPlVisb",
        hidden: "VisageTestPlHidn",
        visibleIdentity: "VisageTestPlIdnt",
        hiddenIdentity: "VisageTestPlHdId",
        shrink: "VisageTestPlShrk",
        publicGlobal: "VisageTestPlPubl",
        privateGlobal: "VisageTestPlPriv",
        automated: "VisageTestPlAuto",
        playerGlobal: "VisageTestPlGlob",
    };

    const overlay = { mode: "overlay", changes: { alpha: MARK_ALPHA } };

    const FIXTURE_VISAGES = [
        { id: IDS.visible, scope: "local", label: "Test Player Visible", playerVisibility: "visible", ...overlay },
        { id: IDS.hidden, scope: "local", label: "Test Player Hidden", playerVisibility: "hidden", ...overlay },
        { id: IDS.visibleIdentity, scope: "local", label: "Test Player Identity", playerVisibility: "visible", mode: "identity", changes: { texture: { src: VISIBLE_IDENTITY_TEXTURE } } },
        { id: IDS.hiddenIdentity, scope: "local", label: "Test Player Hidden Identity", playerVisibility: "hidden", mode: "identity", changes: { texture: { src: HIDDEN_IDENTITY_TEXTURE } } },
        { id: IDS.shrink, scope: "local", label: "Test Player Shrink", playerVisibility: "visible", mode: "overlay", changes: SIZE(SHRUNK_SIZE) },
        { id: IDS.publicGlobal, scope: "global", label: "Visage Test Player Public", public: true, ...overlay },
        { id: IDS.privateGlobal, scope: "global", label: "Visage Test Player Private", public: false, ...overlay },
    ];

    const fixtures = kit.tokenSuiteFixtures({
        actorName: FIXTURE_ACTOR_NAME,
        prototypeToken: { name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), texture: { src: BASE_TEXTURE }, actorLink: false },
        baseToken: { name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), "texture.src": BASE_TEXTURE },
        visages: FIXTURE_VISAGES,
        activateScene: true,
    });

    // ======================================================================
    // Fixtures
    // ======================================================================

    /** Removes anything a player test leaves outside the fixture actor (which goes with the actor). */
    async function removeLeftovers() {
        await kit.api().Data.destroy(IDS.playerGlobal);
    }

    async function beforeAll() {
        const player = await kit.runAsPlayer(() => ({ id: game.user.id, name: game.user.name, isGM: game.user.isGM }));
        kit.check(!player.isGM, `The player session joined as ${player.name}, who is a GM. Set FOUNDRY_PLAYER to a player user.`);
        await removeLeftovers();
        const context = await fixtures.beforeAll();
        await context.actor.update({ [`ownership.${player.id}`]: foundry.CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER });
        await kit.runAsPlayer(({ sceneId }) => globalThis.VisageTestKit.showScene(sceneId), { sceneId: context.scene.id });
        return { ...context, player };
    }

    async function afterAll(context) {
        await removeLeftovers();
        await fixtures.afterAll(context);
    }

    /** Things a scenario changes outside the test scene, put back when it ends. */
    const restorers = [];

    async function afterEach(token, context) {
        while (restorers.length) {
            await Promise.resolve(restorers.pop()()).catch((error) => console.error(`${MODULE_ID} | player test clean-up failed`, error));
        }
        await fixtures.afterEach(token, context);
    }

    // ======================================================================
    // Acting as the player
    // ======================================================================

    /**
     * Calls one of Visage's API methods as the player, on the player's copy of the token, and
     * returns what it returned. `method` is "apply", "remove", "toggleLayer" or "revert".
     */
    const playerCalls = (token, method, id) =>
        kit.runAsPlayer(
            async ({ tokenId, method: name, layerId }) => {
                const playerKit = globalThis.VisageTestKit;
                const playerToken = await playerKit.drawnToken(tokenId);
                const result = await playerKit.api()[name](playerToken.id, ...(layerId ? [layerId] : []));
                return result ?? null;
            },
            { tokenId: token.id, method, layerId: id ?? null },
        );

    /**
     * What the player's client sees of a token, for failure messages: its stack, and for each
     * layer whether the player's copy of the token's actor has that Visage and how it's shown to
     * players. A player's revert keeps the layers hidden from them, which it can only tell from
     * these, so a layer missing from either one is removed.
     */
    const playerViewOf = (token) =>
        kit.runAsPlayer(
            async ({ tokenId, moduleId }) => {
                const playerToken = await globalThis.VisageTestKit.drawnToken(tokenId);
                const stack = (playerToken.document.getFlag(moduleId, "activeStack") ?? []).map((layer) => layer.id);
                const stored = playerToken.actor?.flags?.[moduleId]?.alternateVisages ?? {};
                const layers = Object.fromEntries(stack.map((id) => [id, stored[id] ? { playerVisibility: stored[id].playerVisibility ?? null, deleted: Boolean(stored[id].deleted) } : "not on the player's actor"]));
                return { stack, layers, actorOwnership: playerToken.actor?.permission ?? null, actorIsToken: Boolean(playerToken.actor?.isToken) };
            },
            { tokenId: token.id, moduleId: MODULE_ID },
        );

    /**
     * Waits until the player's client shows the layer in the token's stack. Visage builds a new
     * stack from the client's own copy and writes it whole, so a player's change made before the
     * GM's has reached their client would write over the GM's layer. Scenarios that have the
     * player change a stack the GM has just changed wait for this first.
     */
    async function expectPlayerSeesLayer(token, id) {
        const deadline = performance.now() + PLAYER_SYNC_TIMEOUT_MS;
        let view = await playerViewOf(token);
        while (!view.stack.includes(id) && performance.now() < deadline) {
            await kit.sleep(PLAYER_POLL_MS);
            view = await playerViewOf(token);
        }
        kit.check(view.stack.includes(id), `Expected the player's client to show ${id} in the token's stack; it shows ${kit.describe(view.stack)}.`);
    }

    const playerAvailableIds = (token) =>
        kit.runAsPlayer(
            async ({ tokenId }) => {
                const playerToken = await globalThis.VisageTestKit.drawnToken(tokenId);
                return globalThis.VisageTestKit.api()
                    .getAvailable(playerToken.id)
                    .map((visage) => visage.id);
            },
            { tokenId: token.id },
        );

    /** Waits until the player's client has the GM's change to a world setting. */
    const playerSeesSetting = (key, value) =>
        kit.runAsPlayer(
            ({ moduleId, settingKey, expected }) =>
                globalThis.VisageTestKit.expectEventually(`the player to see ${settingKey} = ${expected}`, () => game.settings.get(moduleId, settingKey) === expected, () => game.settings.get(moduleId, settingKey)),
            { moduleId: MODULE_ID, settingKey: key, expected: value },
        );

    // ======================================================================
    // Checks (from the GM's side)
    // ======================================================================

    const stackOf = (token) => token.document.getFlag(MODULE_ID, "activeStack") ?? [];

    const stackIds = (token) => stackOf(token).map((layer) => layer.id);

    const isApplied = (token, id) => kit.api().isActive(token.id, id);

    const expectApplied = (token, id, when) => kit.expectEventually(`${id} to be applied ${when}`, () => isApplied(token, id), () => stackIds(token));

    const expectRemoved = (token, id, when) => kit.expectEventually(`${id} to be removed ${when}`, () => !isApplied(token, id), () => stackIds(token));

    function expectRefused(result, action) {
        kit.check(result === false, `Expected Visage to refuse ${action} (return false); it returned ${kit.describe(result)}.`);
    }

    /** After a refused action, checks over a quiet period that nothing changed. */
    async function expectStackUnchanged(token, before, after) {
        await kit.sleep(QUIET_PERIOD_MS);
        const now = stackOf(token).map((layer) => ({ id: layer.id, disabled: Boolean(layer.disabled) }));
        kit.check(kit.describe(now) === kit.describe(before), `Expected the stack to be unchanged ${after}; it was ${kit.describe(before)} and is now ${kit.describe(now)}.`);
    }

    const stackSummary = (token) => stackOf(token).map((layer) => ({ id: layer.id, disabled: Boolean(layer.disabled) }));

    async function withSetting(key, value, run) {
        const original = game.settings.get(MODULE_ID, key);
        restorers.push(async () => {
            await game.settings.set(MODULE_ID, key, original);
            await playerSeesSetting(key, original);
        });
        await game.settings.set(MODULE_ID, key, value);
        await playerSeesSetting(key, value);
        await run();
    }

    // ======================================================================
    // Scenarios
    // ======================================================================

    const SCENARIOS = [
        // ----- What players can use -----
        {
            name: "A player applies and removes a visible Visage on a token they own, and the GM sees both",
            async run(token) {
                kit.check((await playerCalls(token, "apply", IDS.visible)) === true, "Expected the player's apply to succeed.");
                await expectApplied(token, IDS.visible, "on the GM's side after the player applied it");
                kit.check((await playerCalls(token, "remove", IDS.visible)) === true, "Expected the player's remove to succeed.");
                await expectRemoved(token, IDS.visible, "on the GM's side after the player removed it");
            },
        },
        {
            name: "A player applies a public global Visage",
            async run(token) {
                kit.check((await playerCalls(token, "apply", IDS.publicGlobal)) === true, "Expected the player's apply to succeed.");
                await expectApplied(token, IDS.publicGlobal, "on the GM's side");
            },
        },
        {
            name: "A player's list shows visible local and public global Visages, and not hidden or private ones",
            async run(token) {
                const ids = await playerAvailableIds(token);
                const shown = (id) => ids.includes(id);
                const problems = [
                    !shown(IDS.visible) && "the visible local Visage is missing",
                    !shown(IDS.visibleIdentity) && "the visible local identity is missing",
                    !shown(IDS.publicGlobal) && "the public global Visage is missing",
                    shown(IDS.hidden) && "the hidden local Visage is listed",
                    shown(IDS.hiddenIdentity) && "the hidden local identity is listed",
                    shown(IDS.privateGlobal) && "the private global Visage is listed",
                ].filter(Boolean);
                kit.check(problems.length === 0, `In the player's list, ${problems.join("; ")}. Listed: ${kit.describe(ids)}`);
                const gmIds = kit.api().getAvailable(token.id).map((visage) => visage.id);
                kit.check(gmIds.includes(IDS.hidden) && gmIds.includes(IDS.privateGlobal), `Expected the GM's list to include hidden and private Visages; listed: ${kit.describe(gmIds)}`);
            },
        },
        {
            name: "A player can't apply a hidden local Visage or a private global one",
            async run(token) {
                expectRefused(await playerCalls(token, "apply", IDS.hidden), "the player applying a hidden local Visage");
                expectRefused(await playerCalls(token, "apply", IDS.privateGlobal), "the player applying a private global Visage");
                await expectStackUnchanged(token, [], "after the refused applies");
            },
        },

        // ----- Visages the GM enforces -----
        {
            name: "A player can't remove or switch off a hidden Visage the GM applied",
            async run(token) {
                await kit.applyVisage(token, IDS.hidden);
                const before = stackSummary(token);
                expectRefused(await playerCalls(token, "remove", IDS.hidden), "the player removing it");
                expectRefused(await playerCalls(token, "toggleLayer", IDS.hidden), "the player switching it off");
                await expectStackUnchanged(token, before, "after the player's attempts");
            },
        },
        {
            name: "A player can't replace a hidden identity the GM applied",
            async run(token) {
                await kit.applyVisage(token, IDS.hiddenIdentity);
                await kit.expectTexture(token, HIDDEN_IDENTITY_TEXTURE);
                expectRefused(await playerCalls(token, "apply", IDS.visibleIdentity), "the player switching to another identity");
                await kit.sleep(QUIET_PERIOD_MS);
                const identity = token.document.getFlag(MODULE_ID, "identity");
                kit.check(identity === IDS.hiddenIdentity, `Expected the GM's identity to stay; the identity is ${identity}.`);
                await kit.expectTexture(token, HIDDEN_IDENTITY_TEXTURE);
            },
        },
        {
            name: "A player's revert keeps a hidden Visage the GM applied and removes the rest",
            async run(token) {
                await kit.applyVisage(token, IDS.hidden);
                await expectApplied(token, IDS.hidden, "by the GM");
                await expectPlayerSeesLayer(token, IDS.hidden);
                kit.check((await playerCalls(token, "apply", IDS.visible)) === true, "Expected the player's apply to succeed.");
                await expectApplied(token, IDS.visible, "by the player");
                const playerView = await playerViewOf(token);
                await playerCalls(token, "revert");
                await expectRemoved(token, IDS.visible, "by the player's revert");
                kit.check(
                    isApplied(token, IDS.hidden),
                    `Expected the hidden Visage to survive the player's revert; the stack is ${kit.describe(stackIds(token))}. Just before the revert, the player's client saw ${kit.describe(playerView)}.`,
                );
            },
        },
        {
            name: "A player's revert clears everything when nothing is hidden from them",
            async run(token) {
                await kit.applyVisage(token, IDS.visibleIdentity);
                await expectPlayerSeesLayer(token, IDS.visibleIdentity);
                kit.check((await playerCalls(token, "apply", IDS.visible)) === true, "Expected the player's apply to succeed.");
                await expectApplied(token, IDS.visible, "by the player");
                await playerCalls(token, "revert");
                await kit.expectEventually("the stack to be empty after the player's revert", () => stackIds(token).length === 0, () => stackIds(token));
                await kit.expectTexture(token, BASE_TEXTURE);
            },
        },
        {
            name: "GM-only mode stops a player applying, removing, switching off or reverting through the API",
            async run(token) {
                await kit.applyVisage(token, IDS.visible);
                await withSetting("gmOnlyMode", true, async () => {
                    const before = stackSummary(token);
                    expectRefused(await playerCalls(token, "apply", IDS.publicGlobal), "the player's apply");
                    expectRefused(await playerCalls(token, "remove", IDS.visible), "the player's remove");
                    expectRefused(await playerCalls(token, "toggleLayer", IDS.visible), "the player's switch off");
                    expectRefused(await playerCalls(token, "revert"), "the player's revert");
                    await expectStackUnchanged(token, before, "in GM-only mode");
                });
            },
        },
        {
            name: "A player can't create a global Visage",
            async run() {
                await kit.runAsPlayer(
                    async ({ id }) => {
                        await globalThis.VisageTestKit.api().Data.save({ id, label: "Visage Test Player Global", category: "Visage Tests", tags: [], mode: "overlay", changes: { alpha: 0.5 } });
                    },
                    { id: IDS.playerGlobal },
                );
                await kit.sleep(QUIET_PERIOD_MS);
                const saved = kit.api().Data._getRawGlobal()[IDS.playerGlobal];
                kit.check(!saved, "Expected no global Visage to be created by the player.");
            },
        },

        // ----- The player's own token updates -----
        {
            name: "A player's move keeps the base size while a size Visage is active",
            async run(token) {
                kit.check((await playerCalls(token, "apply", IDS.shrink)) === true, "Expected the player's apply to succeed.");
                await kit.expectSize(token, SHRUNK_SIZE);
                await kit.runAsPlayer(
                    async ({ tokenId }) => {
                        const playerKit = globalThis.VisageTestKit;
                        await playerKit.moveToken(await playerKit.drawnToken(tokenId));
                    },
                    { tokenId: token.id },
                );
                await kit.expectSize(token, SHRUNK_SIZE, "the token (still showing the Visage)");
                await kit.expectSnapshotSize(token, BASE_SIZE);
                await kit.removeVisage(token, IDS.shrink);
                await kit.expectSize(token, BASE_SIZE);
            },
        },
        {
            name: "A player's resize while a size Visage is active becomes the new base size",
            async run(token) {
                await kit.applyVisage(token, IDS.shrink);
                await kit.expectSize(token, SHRUNK_SIZE);
                const position = kit.positionOf(token.document);
                await kit.runAsPlayer(
                    async ({ tokenId, size }) => {
                        const playerKit = globalThis.VisageTestKit;
                        await playerKit.resizeExternally(await playerKit.drawnToken(tokenId), size);
                    },
                    { tokenId: token.id, size: EXTERNAL_SIZE },
                );
                await kit.expectSnapshotSize(token, EXTERNAL_SIZE);
                await kit.expectSize(token, SHRUNK_SIZE, "the token (still showing the Visage)");
                await kit.expectPosition(token, position);
                await kit.removeVisage(token, IDS.shrink);
                await kit.expectSize(token, EXTERNAL_SIZE);
            },
        },

        // ----- Between the player and the GM -----
        {
            name: "A status the player adds triggers the GM's automation",
            async run(token) {
                const statusId = kit.profile().statusId;
                if (!statusId) kit.skip("The system profile has no status id.");
                const actor = game.actors.get(token.document.actorId);
                restorers.push(() => kit.api().Data.destroy(IDS.automated, actor));
                await kit.api().Data.save(
                    {
                        id: IDS.automated,
                        label: "Test Player Automation",
                        category: "Visage Tests",
                        tags: [],
                        ...overlay,
                        automation: {
                            enabled: true,
                            logic: "AND",
                            onEnter: { action: "apply", priority: 0 },
                            onExit: { action: "remove", priority: 0 },
                            conditions: [{ id: "condition0", type: "status", operator: "active", statusId, disabled: false }],
                        },
                    },
                    actor,
                );
                await kit.sleep(QUIET_PERIOD_MS);
                const toggleAsPlayer = (active) =>
                    kit.runAsPlayer(
                        async ({ tokenId, status, on }) => {
                            const playerToken = await globalThis.VisageTestKit.drawnToken(tokenId);
                            await playerToken.actor.toggleStatusEffect(status, { active: on });
                        },
                        { tokenId: token.id, status: statusId, on: active },
                    );
                await toggleAsPlayer(true);
                await kit.expectEventually(`${IDS.automated} to be applied when the player adds the status`, () => isApplied(token, IDS.automated), () => stackIds(token), { timeout: AUTOMATION_TIMEOUT_MS });
                await toggleAsPlayer(false);
                await kit.expectEventually(`${IDS.automated} to be removed when the player takes the status off`, () => !isApplied(token, IDS.automated), () => stackIds(token), { timeout: AUTOMATION_TIMEOUT_MS });
            },
        },
        {
            name: "The player sees a Visage the GM applies",
            async run(token) {
                await kit.applyVisage(token, IDS.visible);
                await kit.runAsPlayer(
                    async ({ tokenId, alpha }) => {
                        const playerKit = globalThis.VisageTestKit;
                        const playerToken = await playerKit.drawnToken(tokenId);
                        await playerKit.expectEventually(`the player's token to show opacity ${alpha}`, () => playerKit.closeTo(playerToken.document.alpha, alpha), () => playerToken.document.alpha);
                    },
                    { tokenId: token.id, alpha: MARK_ALPHA },
                );
            },
        },
    ];

    const suite = { title: "Players and permissions", needsCanvas: true, tests: SCENARIOS, beforeAll, beforeEach: fixtures.beforeEach, afterEach, afterAll };

    globalThis.VisagePlayersSuite = {
        title: suite.title,
        tests: SCENARIOS.map((scenario) => scenario.name),
        run: (options) => kit.runSuite(suite, options),
    };

    // The automated runner sets this flag before injecting the file and calls run() itself.
    if (!globalThis.VISAGE_TEST_RUNNER) globalThis.VisagePlayersSuite.run().then((report) => kit.printReport(suite.title, report));
})();
