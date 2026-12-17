/**
 * Visage audiences suite.
 *
 * Runs inside a Foundry world as a Game Master, after tests/lib/browser-helpers.js and the system
 * profile, with a second browser session joined as a player (the automated runner opens it; see
 * kit.runAsPlayer). Run as a macro, without that session, the player's scenarios are skipped.
 *
 * An overlay can be shown to only some tokens, or to everyone except some (its audience). The
 * scenarios check, through the API:
 * - that the token's document shows only what everyone sees: an "only these tokens" layer isn't
 *   composed, and an "everyone except" layer is;
 * - that a layer with an audience leaves its size and portrait out, for everyone, and that they
 *   come back when the layer is shown to everyone again;
 * - that an identity, and a Visage that only changes what every token shares, can't have an
 *   audience;
 * - the forms the API takes an audience in (ids, documents, canvas tokens, the user's targets),
 *   and that applying a Visage again keeps its audience unless told otherwise;
 * - that a player can set audiences on tokens they own, not on others, and not when the GM has
 *   turned that off (on the player's client and on the GM's, which writes the change).
 *
 * The fixture actor is owned by the player, so they own every scenario's token. A second token of
 * the same actor (the "other" token) is the token audiences name. The test scene is activated for
 * the run, so the player's canvas shows it, and the scene that was active before is activated
 * again afterwards.
 */
(() => {
    const kit = globalThis.VisageTestKit;
    if (!kit) throw new Error("Load tests/lib/browser-helpers.js before this suite.");
    const { MODULE_ID, SIZE } = kit;

    const BASE_SIZE = 2;
    const SHRUNK_SIZE = 1;
    const MARK_ALPHA = 0.5;
    const MIXED_ALPHA = 0.4;
    const MARK_NAME = "Visage Test Seen Name";

    const BASE_TEXTURE = "icons/svg/mystery-man.svg";
    const SUN_TEXTURE = "icons/svg/sun.svg";
    const IDENTITY_TEXTURE = "icons/svg/cowled.svg";
    const PORTRAIT = "icons/svg/book.svg";

    const FIXTURE_ACTOR_NAME = "Visage Test Audience Actor";
    const FIXTURE_TOKEN_NAME = "Visage Test Audience Token";
    const UNOWNED_ACTOR_NAME = "Visage Test Audience Unowned";

    /** How long to wait before checking that something has not changed. */
    const QUIET_PERIOD_MS = 1000;

    /** Below the stack writer's 5-second wait, so a reply this fast came from the GM's client. */
    const GM_REPLY_LIMIT_MS = 4000;

    /** Fixed ids (Foundry ids are 16 letters or digits), so a rerun replaces rather than duplicates. */
    const IDS = {
        mark: "VisageTestAuMark",
        sun: "VisageTestAuSun1",
        mixed: "VisageTestAuMixd",
        lightOnly: "VisageTestAuLght",
        identity: "VisageTestAuIdnt",
    };

    /**
     * Mirroring left to the token, as the Editor saves it. Without it, the data model fills in
     * "not mirrored" (false), which is a change to the image.
     */
    const INHERIT_MIRRORING = { mirrorX: null, mirrorY: null };

    const FIXTURE_VISAGES = [
        { id: IDS.mark, scope: "local", label: "Test Audience Mark", mode: "overlay", changes: { alpha: MARK_ALPHA, name: MARK_NAME } },
        { id: IDS.sun, scope: "local", label: "Test Audience Sun", mode: "overlay", changes: { texture: { src: SUN_TEXTURE } } },
        { id: IDS.mixed, scope: "local", label: "Test Audience Mixed", mode: "overlay", changes: { alpha: MIXED_ALPHA, ...SIZE(SHRUNK_SIZE), portrait: PORTRAIT } },
        { id: IDS.lightOnly, scope: "local", label: "Test Audience Light", mode: "overlay", changes: { light: { state: "on", dim: 10, bright: 5 }, ...INHERIT_MIRRORING } },
        { id: IDS.identity, scope: "local", label: "Test Audience Identity", mode: "identity", changes: { texture: { src: IDENTITY_TEXTURE } } },
    ];

    const fixtures = kit.tokenSuiteFixtures({
        actorName: FIXTURE_ACTOR_NAME,
        prototypeToken: { name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), texture: { src: BASE_TEXTURE }, actorLink: false },
        baseToken: { name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), "texture.src": BASE_TEXTURE, alpha: 1 },
        visages: FIXTURE_VISAGES,
        extraActorNames: [UNOWNED_ACTOR_NAME],
        activateScene: true,
    });

    // ======================================================================
    // Fixtures
    // ======================================================================

    async function beforeAll() {
        const player = await kit.runAsPlayer(() => ({ id: game.user.id, name: game.user.name, isGM: game.user.isGM })).catch(() => null);
        if (player?.isGM) kit.check(false, `The player session joined as ${player.name}, who is a GM. Set FOUNDRY_PLAYER to a player user.`);
        const context = await fixtures.beforeAll();
        if (player) {
            await context.actor.update({ [`ownership.${player.id}`]: foundry.CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER });
            await kit.runAsPlayer(({ sceneId }) => globalThis.VisageTestKit.showScene(sceneId), { sceneId: context.scene.id });
        }
        return { ...context, player };
    }

    /** Every scenario gets the fixture token and a second token of the same actor for audiences to name. */
    async function beforeEach(scenario, context) {
        const token = await fixtures.beforeEach(scenario, context);
        const other = await kit.createToken(context.scene, context.actor, { base: { name: `${FIXTURE_TOKEN_NAME} Other` } });
        return { token, other };
    }

    /** Things a scenario changes outside its tokens, put back when it ends. */
    const restorers = [];

    async function afterEach(tokens, context) {
        while (restorers.length) {
            await Promise.resolve(restorers.pop()()).catch((error) => console.error(`${MODULE_ID} | audience test clean-up failed`, error));
        }
        await kit.deleteToken(context.scene, tokens?.other);
        await fixtures.afterEach(tokens?.token, context);
    }

    const afterAll = (context) => fixtures.afterAll(context);

    // ======================================================================
    // Checks
    // ======================================================================

    const api = () => kit.api();

    const stackOf = (token) => token.document.getFlag(MODULE_ID, "activeStack") ?? [];

    const layerOf = (token, id) => stackOf(token).find((layer) => layer.id === id) ?? null;

    const audienceSummary = (token) => stackOf(token).map((layer) => ({ id: layer.id, audience: layer.audience ?? null }));

    const only = (...tokens) => ({ kind: "only", tokens: tokens.map((token) => token.id).sort() });
    const except = (...tokens) => ({ kind: "except", tokens: tokens.map((token) => token.id).sort() });

    const expectAudience = (token, id, expected, when) =>
        kit.expectEventually(`${id} to have the audience ${kit.describe(expected)} ${when}`, () => kit.describe(api().getAudience(token.id, id)) === kit.describe(expected), () => audienceSummary(token));

    const expectAlpha = (token, alpha, when) => kit.expectEventually(`the token's opacity to be ${alpha} ${when}`, () => kit.closeTo(token.document.alpha, alpha), () => token.document.alpha);

    const expectPortrait = (token, path, when) => kit.expectEventually(`the portrait to be ${path} ${when}`, () => kit.showsTexture(token.actor?.img, path), () => token.actor?.img);

    function expectRefused(result, action) {
        kit.check(result === false, `Expected Visage to refuse ${action} (return false); it returned ${kit.describe(result)}.`);
    }

    /** After a refused action, checks over a quiet period that the stack and its audiences didn't change. */
    async function expectUnchanged(token, before, after) {
        await kit.sleep(QUIET_PERIOD_MS);
        const now = audienceSummary(token);
        kit.check(kit.describe(now) === kit.describe(before), `Expected the stack to be unchanged ${after}; it was ${kit.describe(before)} and is now ${kit.describe(now)}.`);
    }

    /** The stack writer tests need this session to be the GM who writes (no other GM connected). */
    function requireActiveGM() {
        if (!game.users.activeGM?.isSelf) kit.skip(`${game.users.activeGM?.name} is the active GM, not this session's ${game.user.name}. Log the other GM out.`);
    }

    // ======================================================================
    // Acting as the player
    // ======================================================================

    /** Calls one of Visage's API methods as the player, on the player's copy of the token. */
    const playerCalls = (token, method, ...args) =>
        kit.runAsPlayer(
            async ({ tokenId, method: name, args: sent }) => {
                const playerKit = globalThis.VisageTestKit;
                const playerToken = await playerKit.drawnToken(tokenId);
                const result = await playerKit.api()[name](playerToken.id, ...sent);
                return result ?? null;
            },
            { tokenId: token.id, method, args },
        );

    /**
     * Sends a change straight to the stack writer the player's browser is running (see the
     * players suite), skipping the player's own checks, and returns the reply and how long it took.
     */
    const playerSendsChange = (token, change, payload) =>
        kit.runAsPlayer(
            async ({ sceneId, tokenId, change: name, payload: sent }) => {
                const running = (path) => globalThis.VisageTestKit.importModuleFile(path);
                const { VisageStackWriter } = await running("src/core/visage-stack-writer.js");
                const { VisageSocket } = await running("src/core/visage-socket.js");
                if (!VisageSocket._handlers.has("stack.request")) throw new Error("The test imported a second copy of Visage's stack writer, not the one the player's browser is running.");
                const tokenDoc = game.scenes.get(sceneId)?.tokens.get(tokenId);
                const started = performance.now();
                const result = await VisageStackWriter.change(tokenDoc, name, sent);
                return { result, ms: Math.round(performance.now() - started) };
            },
            { sceneId: token.document.parent.id, tokenId: token.id, change, payload },
        );

    function expectRefusedByGM(sent, what) {
        kit.check(sent.ms < GM_REPLY_LIMIT_MS, `The reply to ${what} took ${sent.ms}ms, so it may not have come from the GM's client.`);
        kit.check(sent.result?.ok === false, `Expected the GM to refuse ${what}; the reply was ${kit.describe(sent.result)}.`);
    }

    /** Waits until the player's client has the GM's change to a world setting. */
    const playerSeesSetting = (key, value) =>
        kit.runAsPlayer(
            ({ moduleId, settingKey, expected }) =>
                globalThis.VisageTestKit.expectEventually(`the player to see ${settingKey} = ${expected}`, () => game.settings.get(moduleId, settingKey) === expected, () => game.settings.get(moduleId, settingKey)),
            { moduleId: MODULE_ID, settingKey: key, expected: value },
        );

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

    const TESTS = [
        {
            name: "The token shows only what everyone sees: an \"only\" layer isn't composed, an \"everyone except\" layer is",
            async run({ token, other }) {
                kit.check((await api().apply(token.id, IDS.mark, { audience: { only: [other.id] } })) === true, "Expected the GM's apply with an audience to succeed.");
                await expectAudience(token, IDS.mark, only(other), "after applying it");
                await kit.sleep(QUIET_PERIOD_MS);
                kit.check(kit.closeTo(token.document.alpha, 1) && token.document.name === FIXTURE_TOKEN_NAME, `An "only" layer shouldn't reach the token's document; it shows opacity ${token.document.alpha} and the name ${token.document.name}.`);

                kit.check((await api().apply(token.id, IDS.sun, { audience: { except: [other.id] } })) === true, "Expected the second apply to succeed.");
                await kit.expectTexture(token, SUN_TEXTURE);
                kit.check(kit.closeTo(token.document.alpha, 1), `Composing the "everyone except" layer shouldn't bring in the "only" layer; the opacity is ${token.document.alpha}.`);

                kit.check((await api().setAudience(token.id, IDS.mark, null)) === true, "Expected showing the layer to everyone to succeed.");
                await expectAlpha(token, MARK_ALPHA, "once the layer is shown to everyone");
                await kit.expectEventually("the name to be the layer's", () => token.document.name === MARK_NAME, () => token.document.name);
                kit.check(!("audience" in layerOf(token, IDS.mark)), `A layer shown to everyone should be stored without an audience; it is ${kit.describe(layerOf(token, IDS.mark))}.`);
            },
        },
        {
            name: "A layer with an audience leaves its size and portrait out for everyone, and they come back when it's shown to everyone",
            async run({ token, other }) {
                const originalPortrait = token.actor?.img;
                kit.check((await api().apply(token.id, IDS.mixed, { audience: { except: [other.id] } })) === true, "Expected the apply with an audience to succeed.");
                await expectAlpha(token, MIXED_ALPHA, "from the \"everyone except\" layer");
                await kit.sleep(QUIET_PERIOD_MS);
                kit.check(kit.hasSize(kit.dimensions(token.document), BASE_SIZE), `The layer's size should be left out; the token is ${kit.describe(kit.dimensions(token.document))}.`);
                kit.check(token.actor?.img === originalPortrait, `The layer's portrait should be left out; the portrait is ${token.actor?.img}.`);

                kit.check((await api().setAudience(token.id, IDS.mixed, null)) === true, "Expected showing the layer to everyone to succeed.");
                await kit.expectSize(token, SHRUNK_SIZE);
                await expectPortrait(token, PORTRAIT, "once the layer is shown to everyone");

                kit.check((await api().setAudience(token.id, IDS.mixed, { only: [other.id] })) === true, "Expected giving the layer an \"only\" audience to succeed.");
                await kit.expectSize(token, BASE_SIZE);
                await expectAlpha(token, 1, "once the layer is shown only to the other token");
                await kit.expectEventually("the original portrait to be back", () => token.actor?.img === originalPortrait, () => token.actor?.img);
            },
        },
        {
            name: "An identity, and a Visage that only changes what every token shares, can't have an audience",
            async run({ token, other }) {
                const audience = { only: [other.id] };
                expectRefused(await api().apply(token.id, IDS.identity, { audience }), "an identity applied with an audience");
                expectRefused(await api().apply(token.id, IDS.lightOnly, { audience }), "a Visage that only changes the light, applied with an audience");
                await expectUnchanged(token, [], "after the refused applies");

                await kit.applyVisage(token, IDS.identity);
                await kit.applyVisage(token, IDS.lightOnly);
                const before = audienceSummary(token);
                expectRefused(await api().setAudience(token.id, IDS.identity, audience), "an audience on the token's identity");
                expectRefused(await api().setAudience(token.id, IDS.lightOnly, audience), "an audience on a Visage that only changes the light");
                await expectUnchanged(token, before, "after the refused audiences");

                kit.check((await api().setAudience(token.id, IDS.identity, null)) === true, "Showing an identity to everyone (which it already is) should be allowed.");
            },
        },
        {
            name: "An audience can name tokens by id, document, canvas token or the user's targets, and anything else is refused",
            async run({ token, other }) {
                other.setTarget(true, { releaseOthers: true, groupSelection: false });
                restorers.push(() => other.setTarget(false, { releaseOthers: true, groupSelection: false }));

                kit.check((await api().apply(token.id, IDS.mark, { audience: { only: "targets" } })) === true, "Expected an apply for the targeted tokens to succeed.");
                await expectAudience(token, IDS.mark, only(other), "for the targeted tokens");

                kit.check((await api().setAudience(token.id, IDS.mark, { except: [other.document] })) === true, "Expected an audience naming a TokenDocument to succeed.");
                await expectAudience(token, IDS.mark, except(other), "naming a TokenDocument");
                kit.check((await api().setAudience(token.id, IDS.mark, { only: [other, other.id] })) === true, "Expected an audience naming a canvas token (and its id again) to succeed.");
                await expectAudience(token, IDS.mark, only(other), "naming a canvas token");

                const before = audienceSummary(token);
                expectRefused(await api().setAudience(token.id, IDS.mark, { only: ["VisageTestNoTokn"] }), "an id that isn't a token on the scene");
                expectRefused(await api().setAudience(token.id, IDS.mark, { only: [other.id], except: [other.id] }), "an audience that is both only and except");
                expectRefused(await api().setAudience(token.id, IDS.mark, "some tokens"), "an audience that isn't one");
                await expectUnchanged(token, before, "after the refused audiences");

                kit.check((await api().setAudience(token.id, IDS.mark, { except: [] })) === true, "Expected \"everyone except nobody\" to be accepted.");
                await expectAudience(token, IDS.mark, null, "for everyone except nobody");
            },
        },
        {
            name: "Applying a Visage again keeps its audience, and applying it with audience null shows it to everyone",
            async run({ token, other }) {
                kit.check((await api().apply(token.id, IDS.mark, { audience: { only: [other.id] } })) === true, "Expected the first apply to succeed.");
                await expectAudience(token, IDS.mark, only(other), "after the first apply");

                await kit.applyVisage(token, IDS.mark);
                await kit.sleep(QUIET_PERIOD_MS);
                kit.check(kit.describe(api().getAudience(token.id, IDS.mark)) === kit.describe(only(other)), `Applying the Visage again should keep its audience; it is ${kit.describe(api().getAudience(token.id, IDS.mark))}.`);
                kit.check(kit.closeTo(token.document.alpha, 1), `The layer should still be hidden from the token's document; the opacity is ${token.document.alpha}.`);

                kit.check((await api().apply(token.id, IDS.mark, { audience: null })) === true, "Expected the apply with audience null to succeed.");
                await expectAudience(token, IDS.mark, null, "after applying it with audience null");
                await expectAlpha(token, MARK_ALPHA, "once the layer is shown to everyone");
            },
        },
        {
            name: "A player sets audiences on tokens they own, not on others, and not when the GM has turned it off",
            async run({ token, other }, context) {
                requireActiveGM();
                if (!context.player) kit.skip("Player tests need the test runner (npm test), which joins a second session as the player.");

                kit.check((await playerCalls(token, "apply", IDS.mark, { audience: { only: [other.id] } })) === true, "Expected the player's apply with an audience to succeed.");
                await expectAudience(token, IDS.mark, only(other), "after the player's apply");
                kit.check((await playerCalls(token, "setAudience", IDS.mark, { except: [other.id] })) === true, "Expected the player's setAudience to succeed.");
                await expectAudience(token, IDS.mark, except(other), "after the player's setAudience");

                const actor = await kit.createActor({ name: UNOWNED_ACTOR_NAME });
                const unowned = await kit.createToken(context.scene, actor);
                restorers.push(async () => {
                    await kit.deleteToken(context.scene, unowned);
                    await actor.delete();
                });
                // The writer refuses a token the sender doesn't own before it looks at the layer
                if (!unowned.document.testUserPermission(game.users.get(context.player.id), "OWNER")) {
                    expectRefusedByGM(await playerSendsChange(unowned, "setAudience", { layerId: IDS.mark, audience: only(other) }), "an audience on a token the player doesn't own");
                }

                await withSetting("playerAudiences", false, async () => {
                    const before = audienceSummary(token);
                    expectRefused(await playerCalls(token, "setAudience", IDS.mark, { only: [other.id] }), "the player's setAudience with audiences turned off");
                    expectRefused(await playerCalls(token, "apply", IDS.sun, { audience: { only: [other.id] } }), "the player's apply with an audience, with audiences turned off");
                    expectRefusedByGM(await playerSendsChange(token, "setAudience", { layerId: IDS.mark, audience: only(other) }), "the player's audience sent straight to the writer, with audiences turned off");
                    await expectUnchanged(token, before, "with audiences turned off for players");
                });
            },
        },
    ];

    const suite = { title: "Audiences", needsCanvas: true, tests: TESTS, beforeAll, beforeEach, afterEach, afterAll };

    globalThis.VisageAudiencesSuite = {
        title: suite.title,
        tests: TESTS.map((test) => test.name),
        run: (options) => kit.runSuite(suite, options),
    };

    // The automated runner sets this flag before injecting the file and calls run() itself.
    if (!globalThis.VISAGE_TEST_RUNNER) globalThis.VisageAudiencesSuite.run().then((report) => kit.printReport(suite.title, report));
})();
