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
 *   GM applies;
 * - that the GM's client writes the stack changes a player sends it (Visage's stack writer), to
 *   the token's current stack and whatever scene the GM is viewing, and refuses changes the
 *   player may not make (including an apply that would clear Visages hidden from them);
 * - that the GM's client writes the audience a player sets on an overlay, and refuses one on an
 *   identity or one that isn't an audience;
 * - that the player and the GM changing the same token at the same moment both keep their change.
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
    const UNOWNED_ACTOR_NAME = "Visage Test Unowned Actor";
    const OTHER_SCENE_NAME = "Visage Test Other Scene";

    /**
     * The longest a reply from the GM's stack writer may take. Below the writer's own wait
     * (5 seconds), after which the player's client writes the change itself, so a reply this fast
     * can only have come from the GM's client.
     */
    const GM_REPLY_LIMIT_MS = 4000;

    /** How long to wait before checking that something has not changed. */
    const QUIET_PERIOD_MS = 1000;

    /** The engine's debounce plus the GM's apply, as in the automation suite. */
    const AUTOMATION_TIMEOUT_MS = 5000;

    /**
     * How many times the race scenario has the player and the GM change the token at once. The
     * window it tests is the time a change takes to reach the other client (milliseconds), so a
     * single round would often miss it.
     */
    const RACE_ROUNDS = 10;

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
        await kit.removeActorsNamed(UNOWNED_ACTOR_NAME);
        const scenes = game.scenes.filter((scene) => scene.name === OTHER_SCENE_NAME).map((scene) => scene.id);
        if (scenes.length) await Scene.implementation.deleteDocuments(scenes);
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
     * Sends a change to Visage's stack writer from the player's session, for the player's copy of
     * the token's document, and returns the writer's result and how long it took. With a
     * `visageId`, the layer to apply is built on the player's client from that Visage, as apply
     * builds it, and `payload.layerExtra` (if given) is added to it.
     *
     * The writer must be the copy the player's browser is running: a second copy has none of the
     * running copy's socket listeners, so its requests would never get a reply. kit.importModuleFile
     * normally gives the running copy, and the copy is checked: the running copy's socket channel
     * has the writer's request handler registered.
     *
     * The token is found through its scene rather than the canvas, so it works for a token the
     * player can't see.
     */
    const playerSendsChange = (token, change, payload = {}, visageId = null) =>
        kit.runAsPlayer(
            async ({ sceneId, tokenId, change: name, payload: sent, visageId: id }) => {
                const running = (path) => globalThis.VisageTestKit.importModuleFile(path);
                const { VisageStackWriter } = await running("src/core/visage-stack-writer.js");
                const { VisageSocket } = await running("src/core/visage-socket.js");
                if (!VisageSocket._handlers.has("stack.request")) throw new Error("The test imported a second copy of Visage's stack writer, not the one the player's browser is running.");
                const findToken = () => game.scenes.get(sceneId)?.tokens.get(tokenId);
                await globalThis.VisageTestKit.expectEventually(`token ${tokenId} to reach the player's client`, () => Boolean(findToken()), () => null);
                const tokenDoc = findToken();

                let full = sent;
                if (id) {
                    const { VisageData } = await running("src/data/visage-data.js");
                    const source = VisageData.getLocalDictionary(tokenDoc.actor)[id] ? "local" : "global";
                    const { layerExtra = {}, ...rest } = sent;
                    full = { ...rest, layer: { ...(await VisageData.toLayer(VisageData.getVisage(id, tokenDoc.actor), source)), ...layerExtra } };
                }

                const started = performance.now();
                const result = await VisageStackWriter.change(tokenDoc, name, full);
                return { result, ms: Math.round(performance.now() - started) };
            },
            { sceneId: token.document.parent.id, tokenId: token.id, change, payload, visageId },
        );

    /** The stack writer tests need this session to be the GM who writes (no other GM connected). */
    function requireActiveGM() {
        if (!game.users.activeGM?.isSelf) kit.skip(`${game.users.activeGM?.name} is the active GM, not this session's ${game.user.name}. Log the other GM out.`);
    }

    /** Checks a change sent with playerSendsChange was answered by the GM's client. */
    function expectAnsweredByGM(sent, what) {
        kit.check(sent.ms < GM_REPLY_LIMIT_MS, `The reply to ${what} took ${sent.ms}ms, so it may not have come from the GM's client (after 5 seconds the player's client writes a change itself).`);
    }

    /** Checks the GM wrote a change sent with playerSendsChange. */
    function expectWritten(sent, what) {
        expectAnsweredByGM(sent, what);
        kit.check(sent.result?.ok === true && sent.result.changed === true, `Expected the GM to write ${what}; the reply was ${kit.describe(sent.result)}.`);
    }

    /** Checks the GM refused a change sent with playerSendsChange. */
    function expectRefusedByGM(sent, what) {
        expectAnsweredByGM(sent, what);
        kit.check(sent.result?.ok === false, `Expected the GM to refuse ${what}; the reply was ${kit.describe(sent.result)}.`);
    }

    /**
     * What the player's client sees of a token, for failure messages: its stack, and for each
     * layer whether the player's copy of the token's actor has that Visage and how it's shown to
     * players.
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

    /**
     * Asks the player's client whether it may open the Selector HUD for a token, then opens it
     * through the API. Returns both answers, and closes whatever opened.
     */
    const playerOpensSelector = (token) =>
        kit.runAsPlayer(
            async ({ tokenId }) => {
                const api = globalThis.VisageTestKit.api();
                const drawn = await globalThis.VisageTestKit.drawnToken(tokenId).catch(() => null);
                if (!drawn) return { drawn: false };
                const canOpen = api.canOpen(tokenId);
                const opened = api.openSelector(tokenId, { position: { left: 60, top: 70 } });
                await opened?.close({ animate: false });
                return { drawn: true, canOpen, opened: Boolean(opened) };
            },
            { tokenId: token.id },
        );

    /** Checks the player's canOpen and openSelector agree, and give what's expected. */
    function expectSelectorAccess(result, expected, when) {
        if (!result.drawn) kit.skip(`The player's canvas doesn't have the token ${when}.`);
        kit.check(result.canOpen === expected && result.opened === expected, `Expected the player ${expected ? "to be able" : "not to be able"} to open the Selector HUD ${when}; canOpen was ${result.canOpen} and openSelector ${result.opened ? "opened it" : "returned null"}.`);
    }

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
                // The player acts at once: their change is written to the token's current stack,
                // so it doesn't matter whether the GM's layer has reached their client yet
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
            name: "A player opens the Selector HUD through the API only where they may use Visage, and canOpen agrees",
            async run(token, context) {
                expectSelectorAccess(await playerOpensSelector(token), true, "on a token they own");
                await withSetting("gmOnlyMode", true, async () => {
                    expectSelectorAccess(await playerOpensSelector(token), false, "in GM-only mode");
                });

                const actor = await kit.createActor({ name: UNOWNED_ACTOR_NAME });
                const unowned = await kit.createToken(context.scene, actor);
                restorers.push(async () => {
                    await kit.deleteToken(context.scene, unowned);
                    await actor.delete();
                });
                if (unowned.document.testUserPermission(game.users.get(context.player.id), "OWNER")) kit.skip("The world's default ownership makes the player an owner of every new actor.");
                expectSelectorAccess(await playerOpensSelector(unowned), false, "on a token they don't own");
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

        // ----- Stack changes the GM writes for players -----
        {
            name: "The GM writes a player's stack changes to the token's current stack",
            async run(token) {
                requireActiveGM();
                // The player sends at once, without waiting for the GM's layer to reach their client
                await kit.applyVisage(token, IDS.visible);
                expectWritten(await playerSendsChange(token, "apply", {}, IDS.publicGlobal), "the player's apply");
                await expectApplied(token, IDS.publicGlobal, "by the GM for the player");
                kit.check(isApplied(token, IDS.visible), `Expected the GM's layer to stay after the player's apply; the stack is ${kit.describe(stackIds(token))}.`);

                // Applying the same Visage again replaces its layer rather than adding another
                const again = await playerSendsChange(token, "apply", {}, IDS.publicGlobal);
                expectAnsweredByGM(again, "the player's second apply");
                const copies = stackIds(token).filter((id) => id === IDS.publicGlobal).length;
                kit.check(copies === 1, `Expected one ${IDS.publicGlobal} layer after applying it twice; found ${copies}.`);

                const layerDisabled = () => stackOf(token).find((layer) => layer.id === IDS.publicGlobal)?.disabled === true;
                expectWritten(await playerSendsChange(token, "setDisabled", { layerId: IDS.publicGlobal, disabled: true }), "the player switching the layer off");
                await kit.expectEventually("the layer to be switched off", layerDisabled, () => stackSummary(token));
                const offAgain = await playerSendsChange(token, "setDisabled", { layerId: IDS.publicGlobal, disabled: true });
                kit.check(offAgain.result?.ok === true && offAgain.result.changed === false, `Expected switching off an already switched off layer to change nothing; the reply was ${kit.describe(offAgain.result)}.`);

                expectWritten(await playerSendsChange(token, "remove", { layerId: IDS.publicGlobal }), "the player's remove");
                await expectRemoved(token, IDS.publicGlobal, "by the GM for the player");
                kit.check(isApplied(token, IDS.visible), `Expected the GM's layer to stay after the player's remove; the stack is ${kit.describe(stackIds(token))}.`);
            },
        },
        {
            name: "The GM writes a player's stack change while viewing another scene",
            async run(token, context) {
                requireActiveGM();
                const other = await Scene.implementation.create({ name: OTHER_SCENE_NAME });
                restorers.push(async () => {
                    await kit.showScene(context.scene.id);
                    await kit.waitForCanvasSettled();
                    await other.delete();
                });
                await kit.showScene(other.id);

                const tokenDoc = token.document;
                expectWritten(await playerSendsChange(token, "apply", {}, IDS.visible), "the player's apply");
                await kit.expectEventually(`${IDS.visible} to be applied while the GM views another scene`, () => (tokenDoc.getFlag(MODULE_ID, "activeStack") ?? []).some((layer) => layer.id === IDS.visible), () => tokenDoc.getFlag(MODULE_ID, "activeStack"));
                await kit.expectEventually(`the token to show opacity ${MARK_ALPHA}`, () => kit.closeTo(tokenDoc.alpha, MARK_ALPHA), () => tokenDoc.alpha);
            },
        },
        {
            name: "The GM refuses a player's stack changes to Visages hidden from them",
            async run(token) {
                requireActiveGM();
                await kit.applyVisage(token, IDS.hidden);
                const before = stackSummary(token);
                expectRefusedByGM(await playerSendsChange(token, "apply", {}, IDS.privateGlobal), "the player applying a private global Visage");
                expectRefusedByGM(await playerSendsChange(token, "apply", {}, IDS.hiddenIdentity), "the player applying a hidden local identity");
                expectRefusedByGM(await playerSendsChange(token, "remove", { layerId: IDS.hidden }), "the player removing a hidden Visage");
                expectRefusedByGM(await playerSendsChange(token, "setDisabled", { layerId: IDS.hidden, disabled: true }), "the player switching off a hidden Visage");
                expectRefusedByGM(await playerSendsChange(token, "apply", { clearStack: true }, IDS.visible), "the player clearing a stack that holds a hidden Visage");
                await expectStackUnchanged(token, before, "after the refused changes");
            },
        },
        {
            name: "The GM writes a player's apply that clears the stack when nothing on it is hidden from them",
            async run(token) {
                requireActiveGM();
                await kit.applyVisage(token, IDS.publicGlobal);
                expectWritten(await playerSendsChange(token, "apply", { clearStack: true }, IDS.visible), "the player's apply that clears the stack");
                await kit.expectEventually("the stack to hold only the player's layer", () => kit.describe(stackIds(token)) === kit.describe([IDS.visible]), () => stackIds(token));
            },
        },
        {
            name: "The GM refuses a player's stack change to a token they don't own",
            async run(token, context) {
                requireActiveGM();
                const actor = await kit.createActor({ name: UNOWNED_ACTOR_NAME });
                const unowned = await kit.createToken(context.scene, actor);
                restorers.push(async () => {
                    await kit.deleteToken(context.scene, unowned);
                    await actor.delete();
                });
                if (unowned.document.testUserPermission(game.users.get(context.player.id), "OWNER")) kit.skip("The world's default ownership makes the player an owner of every new actor.");

                expectRefusedByGM(await playerSendsChange(unowned, "apply", {}, IDS.publicGlobal), "the player applying a Visage to a token they don't own");
                await expectStackUnchanged(unowned, [], "on the token the player doesn't own");
            },
        },

        {
            name: "The GM writes the audience a player sets on an overlay, and refuses one on an identity",
            async run(token) {
                requireActiveGM();
                const audienceOf = (id) => stackOf(token).find((layer) => layer.id === id)?.audience ?? null;
                const onlyThisToken = { kind: "only", tokens: [token.id] };

                await kit.applyVisage(token, IDS.visible);
                expectWritten(await playerSendsChange(token, "setAudience", { layerId: IDS.visible, audience: onlyThisToken }), "the player setting an audience on an overlay");
                await kit.expectEventually("the overlay to have the player's audience", () => kit.describe(audienceOf(IDS.visible)) === kit.describe(onlyThisToken), () => stackOf(token));
                const again = await playerSendsChange(token, "setAudience", { layerId: IDS.visible, audience: onlyThisToken });
                kit.check(again.result?.ok === true && again.result.changed === false, `Expected setting the same audience again to change nothing; the reply was ${kit.describe(again.result)}.`);

                // Applying the Visage again without saying who sees it keeps the audience
                expectAnsweredByGM(await playerSendsChange(token, "apply", {}, IDS.visible), "the player applying the overlay again");
                await kit.expectEventually("the overlay to keep its audience when applied again", () => kit.describe(audienceOf(IDS.visible)) === kit.describe(onlyThisToken), () => stackOf(token));

                expectRefusedByGM(await playerSendsChange(token, "setAudience", { layerId: IDS.visible, audience: { kind: "anyone", tokens: [] } }), "an audience Visage doesn't understand");
                expectWritten(await playerSendsChange(token, "setAudience", { layerId: IDS.visible, audience: null }), "the player showing the overlay to everyone");
                await kit.expectEventually("the overlay to have no audience", () => audienceOf(IDS.visible) === null, () => stackOf(token));

                await kit.applyVisage(token, IDS.visibleIdentity);
                const before = stackSummary(token);
                expectRefusedByGM(await playerSendsChange(token, "setAudience", { layerId: IDS.visibleIdentity, audience: onlyThisToken }), "an audience on the token's identity");
                expectRefusedByGM(await playerSendsChange(token, "apply", { switchIdentity: true, layerExtra: { audience: onlyThisToken } }, IDS.visibleIdentity), "an identity applied with an audience");
                await expectStackUnchanged(token, before, "after the refused audiences");
            },
        },
        {
            name: "The player and the GM changing the same token at once both keep their change",
            async run(token) {
                requireActiveGM();
                const bothApplied = () => isApplied(token, IDS.visible) && isApplied(token, IDS.publicGlobal);
                const neitherApplied = () => !isApplied(token, IDS.visible) && !isApplied(token, IDS.publicGlobal);

                for (let round = 1; round <= RACE_ROUNDS; round++) {
                    const [, playerApplied] = await Promise.all([kit.applyVisage(token, IDS.visible), playerCalls(token, "apply", IDS.publicGlobal)]);
                    kit.check(playerApplied === true, `Round ${round}: expected the player's apply to succeed; it returned ${kit.describe(playerApplied)}.`);
                    await kit.expectEventually(`both layers to be applied in round ${round}`, bothApplied, () => stackIds(token));

                    const [, playerRemoved] = await Promise.all([kit.removeVisage(token, IDS.visible), playerCalls(token, "remove", IDS.publicGlobal)]);
                    kit.check(playerRemoved === true, `Round ${round}: expected the player's remove to succeed; it returned ${kit.describe(playerRemoved)}.`);
                    await kit.expectEventually(`both layers to be removed in round ${round}`, neitherApplied, () => stackIds(token));
                }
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
