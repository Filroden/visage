/**
 * Visage two-GM suite.
 *
 * Runs inside a Foundry world as a Game Master, after tests/lib/browser-helpers.js and the system
 * profile, with another browser session joined as a second GM (the automated runner opens it; see
 * kit.runAsSecondGM). Run as a macro, without that session, every test is skipped.
 *
 * With two GMs connected, Foundry makes one of them the active GM (game.users.activeGM), and only
 * that one writes tokens' stacks (VisageStackWriter): the other GM sends its changes there, as a
 * player does. Which of the two is active depends on Foundry, not on who joined first, so the
 * scenarios ask rather than assume, and run the "other GM" side in whichever session that is.
 *
 * The scenarios check:
 * - that both GMs agree which of them is the active GM;
 * - that the other GM's change is sent to the active GM and written there;
 * - that both GMs changing the same token at the same moment keep their change;
 * - with Sequencer, that when a layer stops, the GM who isn't active ends only the copies of its
 *   effects that it created (the active GM ends the rest), so each copy is ended once;
 * - that a request waiting for an active GM who leaves isn't left to time out: a player's is sent
 *   again to the GM who takes over, and the other GM's is written at once on its own client.
 *
 * The last two close the second GM's session while a request waits for it, so they need the
 * second GM to be the active one; when Foundry picks this session instead, they are skipped. A GM
 * reloading while a request waits for it (the request is sent to it again) is checked by hand.
 *
 * The second GM's session is closed when the suite ends, so the suites after it run with one GM.
 */
(() => {
    const kit = globalThis.VisageTestKit;
    if (!kit) throw new Error("Load tests/lib/browser-helpers.js before this suite.");
    const { MODULE_ID, SIZE } = kit;

    const BASE_SIZE = 2;
    const MARK_ALPHA = 0.5;
    const BASE_TEXTURE = "icons/svg/mystery-man.svg";

    const FIXTURE_ACTOR_NAME = "Visage Test GMs Actor";
    const FIXTURE_TOKEN_NAME = "Visage Test GMs Token";

    /**
     * The longest a reply from the active GM's stack writer may take. Below the writer's own wait
     * (5 seconds), after which the other GM's client writes the change itself, so a reply this fast
     * can only have come from the active GM's client.
     */
    const GM_REPLY_LIMIT_MS = 4000;

    /**
     * How many times the race scenario has the two GMs change the token at once. The window it
     * tests is the time a change takes to reach the other client (milliseconds), so a single round
     * would often miss it.
     */
    const RACE_ROUNDS = 10;

    /** How long a Sequencer effect may take to start or end on a client. */
    const EFFECT_TIMEOUT_MS = 10000;
    const EFFECT_POLL_MS = 200;

    const EFFECT_IMAGE = "icons/svg/aura.svg";

    /** Fixed ids (Foundry ids are 16 letters or digits), so a rerun replaces rather than duplicates. */
    const IDS = {
        first: "VisageTestGmFrst",
        second: "VisageTestGmScnd",
        effect: "VisageTestGmEfct",
    };

    const overlay = { mode: "overlay", changes: { alpha: MARK_ALPHA } };

    const FIXTURE_VISAGES = [
        { id: IDS.first, scope: "local", label: "Test GMs First", ...overlay },
        { id: IDS.second, scope: "local", label: "Test GMs Second", ...overlay },
        {
            id: IDS.effect,
            scope: "local",
            label: "Test GMs Effect",
            mode: "overlay",
            changes: { effects: [{ id: "gmsEffect1", type: "visual", label: "Test GMs effect", disabled: false, delay: 0, path: EFFECT_IMAGE, loop: true }] },
        },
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

    async function beforeAll() {
        const secondGM = await kit.runAsSecondGM(() => ({ id: game.user.id, name: game.user.name, isGM: game.user.isGM }));
        kit.check(secondGM.isGM, `The second GM session joined as ${secondGM.name}, who isn't a GM. Set FOUNDRY_SECOND_GM to a GM user.`);
        await kit.expectEventually(`this client to see ${secondGM.name} connected`, () => game.users.get(secondGM.id)?.active === true, () => game.users.get(secondGM.id)?.active);

        const context = await fixtures.beforeAll();
        await kit.runAsSecondGM(({ sceneId }) => globalThis.VisageTestKit.showScene(sceneId), { sceneId: context.scene.id });
        return { ...context, secondGM };
    }

    async function afterAll(context) {
        await kit.closeSecondGM();
        await fixtures.afterAll(context);
    }

    // ======================================================================
    // Acting as either GM
    // ======================================================================

    /** Whether this session (the main GM's) is the active GM. */
    const mainIsActive = () => game.users.activeGM?.isSelf === true;

    /**
     * Runs a function in the session of the GM who isn't active: the second GM's session when this
     * one is active, otherwise this one. The function gets only its one argument, as with
     * kit.runAsSecondGM, so it can run in either.
     */
    const asOtherGM = (fn, args) => (mainIsActive() ? kit.runAsSecondGM(fn, args) : fn(args));

    /** The same, for the GM who is active. */
    const asActiveGM = (fn, args) => (mainIsActive() ? fn(args) : kit.runAsSecondGM(fn, args));

    /**
     * Calls one of Visage's API methods on the token, in the session `runIn` picks, and returns
     * what it returned. `method` is "apply" or "remove".
     */
    const callsApi = (runIn, token, method, layerId) =>
        runIn(
            async ({ tokenId, method: name, id }) => {
                const sessionKit = globalThis.VisageTestKit;
                const sessionToken = await sessionKit.drawnToken(tokenId);
                return (await sessionKit.api()[name](sessionToken.id, id)) ?? null;
            },
            { tokenId: token.id, method, id: layerId },
        );

    const stackIds = (token) => (token.document.getFlag(MODULE_ID, "activeStack") ?? []).map((layer) => layer.id);

    const isApplied = (token, id) => stackIds(token).includes(id);

    /** How many copies of the effect layer's effect a session's client is showing on the token. */
    const copiesIn = (runIn, token) =>
        runIn(
            async ({ tokenId, prefix }) => {
                const sessionToken = await globalThis.VisageTestKit.drawnToken(tokenId);
                return Sequencer.EffectManager.getEffects({ object: sessionToken }).filter((effect) => (effect.data?.name ?? "").startsWith(prefix)).length;
            },
            { tokenId: token.id, prefix: `visage-mask-${IDS.effect}` },
        );

    /** Waits until a session's client shows `count` copies of the effect layer's effect on the token. */
    async function expectCopies(runIn, who, token, count, when) {
        const deadline = performance.now() + EFFECT_TIMEOUT_MS;
        let copies = await copiesIn(runIn, token);
        while (copies !== count && performance.now() < deadline) {
            await kit.sleep(EFFECT_POLL_MS);
            copies = await copiesIn(runIn, token);
        }
        kit.check(copies === count, `Expected the ${who}'s client to show ${count} copies of the effect ${when}; it shows ${copies}.`);
    }

    /**
     * Records, in the session it runs in, every call to Sequencer's endEffects with the creators of
     * the effects that call would end, so a test can check whose copies that client ended. Runs as
     * session code (its only input is its argument).
     */
    function recordEffectEndings() {
        const manager = Sequencer.EffectManager;
        const original = manager.endEffects;
        const calls = [];
        globalThis.visageTestEffectEndings = calls;
        globalThis.visageTestStopRecording = () => {
            manager.endEffects = original;
        };
        manager.endEffects = function (filter, ...rest) {
            calls.push({ self: game.user.id, creators: manager.getEffects(filter).map((effect) => effect.data?.creatorUserId ?? null) });
            return original.call(this, filter, ...rest);
        };
    }

    // ======================================================================
    // An active GM who leaves
    // ======================================================================

    /**
     * Opens the second GM's session (again, if a scenario closed it), and skips the scenario
     * unless that GM is the active one, as the scenarios that close it need.
     */
    async function secondGMIsActive() {
        const secondGM = await kit.runAsSecondGM(() => ({ id: game.user.id, name: game.user.name }));
        await kit.expectEventually(`this client to see ${secondGM.name} connected`, () => game.users.get(secondGM.id)?.active === true, () => game.users.get(secondGM.id)?.active);
        if (game.users.activeGM?.id !== secondGM.id) kit.skip(`${game.users.activeGM?.name} is the active GM, not ${secondGM.name}, so the active GM can't be made to leave.`);
        return secondGM;
    }

    /** Makes the second GM's stack writer ignore requests, as a GM who has stopped answering would. */
    const secondGMIgnoresRequests = () =>
        kit.runAsSecondGM(async () => {
            const { VisageStackWriter } = await globalThis.VisageTestKit.importModuleFile("src/core/visage-stack-writer.js");
            const { VisageSocket } = await globalThis.VisageTestKit.importModuleFile("src/core/visage-socket.js");
            if (!VisageSocket._handlers.has("stack.request")) throw new Error("The test imported a second copy of Visage's stack writer, not the one this browser is running.");
            VisageStackWriter._onRequest = async () => {};
            return true;
        });

    /**
     * Sends an apply straight to the stack writer of the client it runs on, and returns the
     * result, whether that client wrote it itself, how long it took and any "No reply from the
     * GM" warning (the timeout's). Written to run as session code too.
     */
    async function sendApplyHere({ sceneId, tokenId, visageId }) {
        const sessionKit = globalThis.VisageTestKit;
        const { VisageStackWriter } = await sessionKit.importModuleFile("src/core/visage-stack-writer.js");
        const { VisageData } = await sessionKit.importModuleFile("src/data/visage-data.js");
        const tokenDoc = game.scenes.get(sceneId).tokens.get(tokenId);
        const layer = await VisageData.toLayer(VisageData.getVisage(visageId, tokenDoc.actor), "local");

        const warnings = [];
        const warn = console.warn;
        console.warn = (...args) => {
            warnings.push(args.map(String).join(" "));
            return warn.apply(console, args);
        };
        try {
            const started = performance.now();
            const result = await VisageStackWriter.change(tokenDoc, "apply", { layer });
            return { result, wroteHere: VisageStackWriter._isWriter(), ms: Math.round(performance.now() - started), timedOut: warnings.some((w) => w.includes("No reply from the GM")) };
        } finally {
            console.warn = warn;
        }
    }

    /** How many of the stack writer's requests are waiting for a reply on the client it runs on. */
    async function waitingRequests() {
        const { VisageStackWriter } = await globalThis.VisageTestKit.importModuleFile("src/core/visage-stack-writer.js");
        return VisageStackWriter._pending.size;
    }

    /** Waits until a client (through `read`) has a request waiting for a reply. */
    async function expectWaiting(read, who) {
        const deadline = performance.now() + GM_REPLY_LIMIT_MS;
        let waiting = await read();
        while (waiting === 0 && performance.now() < deadline) {
            await kit.sleep(50);
            waiting = await read();
        }
        kit.check(waiting > 0, `Expected the ${who}'s request to be waiting for the GM's reply.`);
    }

    // ======================================================================
    // Scenarios
    // ======================================================================

    const SCENARIOS = [
        {
            name: "Both GMs agree which of them is the active GM",
            async run() {
                const here = game.users.activeGM?.name ?? null;
                const there = await kit.runAsSecondGM(() => game.users.activeGM?.name ?? null);
                kit.check(here !== null, "Expected an active GM with two GMs connected.");
                kit.check(here === there, `Expected both GMs to agree on the active GM; this session says ${here}, the second GM's says ${there}.`);
            },
        },
        {
            name: "The GM who isn't active has their stack change written by the active GM",
            async run(token) {
                const sent = await asOtherGM(
                    async ({ sceneId, tokenId, visageId }) => {
                        const sessionKit = globalThis.VisageTestKit;
                        const { VisageStackWriter } = await sessionKit.importModuleFile("src/core/visage-stack-writer.js");
                        const { VisageSocket } = await sessionKit.importModuleFile("src/core/visage-socket.js");
                        if (!VisageSocket._handlers.has("stack.request")) throw new Error("The test imported a second copy of Visage's stack writer, not the one this browser is running.");

                        const { VisageData } = await sessionKit.importModuleFile("src/data/visage-data.js");
                        const tokenDoc = game.scenes.get(sceneId).tokens.get(tokenId);
                        const layer = await VisageData.toLayer(VisageData.getVisage(visageId, tokenDoc.actor), "local");

                        const started = performance.now();
                        const result = await VisageStackWriter.change(tokenDoc, "apply", { layer });
                        return { writesHere: VisageStackWriter._isWriter(), result, ms: Math.round(performance.now() - started) };
                    },
                    { sceneId: token.document.parent.id, tokenId: token.id, visageId: IDS.first },
                );

                kit.check(!sent.writesHere, "Expected the GM who isn't active not to write stacks itself.");
                kit.check(sent.ms < GM_REPLY_LIMIT_MS, `The reply took ${sent.ms}ms, so it may not have come from the active GM's client (after 5 seconds the other GM's client writes a change itself).`);
                kit.check(sent.result?.ok === true && sent.result.changed === true, `Expected the active GM to write the change; the reply was ${kit.describe(sent.result)}.`);
                await kit.expectEventually(`${IDS.first} to be applied`, () => isApplied(token, IDS.first), () => stackIds(token));
            },
        },
        {
            name: "Both GMs changing the same token at once keep their change",
            async run(token) {
                const bothApplied = () => isApplied(token, IDS.first) && isApplied(token, IDS.second);
                const neitherApplied = () => !isApplied(token, IDS.first) && !isApplied(token, IDS.second);

                for (let round = 1; round <= RACE_ROUNDS; round++) {
                    const applied = await Promise.all([callsApi(asActiveGM, token, "apply", IDS.first), callsApi(asOtherGM, token, "apply", IDS.second)]);
                    kit.check(applied.every((result) => result === true), `Round ${round}: expected both applies to succeed; they returned ${kit.describe(applied)}.`);
                    await kit.expectEventually(`both layers to be applied in round ${round}`, bothApplied, () => stackIds(token));

                    const removed = await Promise.all([callsApi(asActiveGM, token, "remove", IDS.first), callsApi(asOtherGM, token, "remove", IDS.second)]);
                    kit.check(removed.every((result) => result === true), `Round ${round}: expected both removes to succeed; they returned ${kit.describe(removed)}.`);
                    await kit.expectEventually(`both layers to be removed in round ${round}`, neitherApplied, () => stackIds(token));
                }
            },
        },
        {
            name: "With Sequencer, the GM who isn't active ends only its own copies of an effect",
            async run(token) {
                if (!game.modules.get("sequencer")?.active) kit.skip("sequencer is not active.");
                await asOtherGM(recordEffectEndings, {});
                try {
                    // The active GM's copy: when the layer stops, the active GM ends it, and the other GM leaves it alone
                    kit.check((await callsApi(asActiveGM, token, "apply", IDS.effect)) === true, "Expected the active GM's apply to succeed.");
                    await expectCopies(asOtherGM, "other GM", token, 1, "after the active GM applies the layer");
                    kit.check((await callsApi(asActiveGM, token, "remove", IDS.effect)) === true, "Expected the active GM's remove to succeed.");
                    await expectCopies(asOtherGM, "other GM", token, 0, "after the active GM removes the layer");
                    await expectCopies(asActiveGM, "active GM", token, 0, "after it removes the layer");

                    // The other GM's copy: the other GM ends it itself
                    kit.check((await callsApi(asOtherGM, token, "apply", IDS.effect)) === true, "Expected the other GM's apply to succeed.");
                    await expectCopies(asActiveGM, "active GM", token, 1, "after the other GM applies the layer");
                    kit.check((await callsApi(asOtherGM, token, "remove", IDS.effect)) === true, "Expected the other GM's remove to succeed.");
                    await expectCopies(asActiveGM, "active GM", token, 0, "after the other GM removes the layer");
                    await expectCopies(asOtherGM, "other GM", token, 0, "after it removes the layer");

                    const calls = await asOtherGM(() => globalThis.visageTestEffectEndings, {});
                    const endedOthers = calls.filter((call) => call.creators.some((creator) => creator !== call.self));
                    kit.check(endedOthers.length === 0, `Expected the other GM to end only its own copies; it also ended copies created by ${kit.describe(endedOthers.flatMap((call) => call.creators))}.`);
                    kit.check(
                        calls.some((call) => call.creators.length > 0),
                        `Expected the other GM to end its own copy itself; its calls were ${kit.describe(calls)}.`,
                    );
                } finally {
                    await asOtherGM(() => globalThis.visageTestStopRecording?.(), {});
                }
            },
        },
        {
            name: "A player's request is sent again to the GM who takes over when the active GM leaves",
            async run(token, context) {
                const player = await kit.runAsPlayer(() => ({ id: game.user.id, isGM: game.user.isGM }));
                if (player.isGM) kit.skip("The player session joined as a GM.");
                await secondGMIsActive();

                // The fixture actor is deleted when the suite ends, so the player keeps owning it until then.
                // (Setting a world actor's level back to "inherit" would make every unlinked token's actor
                // ask its token for its level while being built, which never ends.)
                await context.actor.update({ [`ownership.${player.id}`]: foundry.CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER });
                await kit.runAsPlayer(({ actorId }) => globalThis.VisageTestKit.expectEventually("the player to own the actor", () => game.actors.get(actorId)?.isOwner === true, () => false), { actorId: context.actor.id });
                await secondGMIgnoresRequests();

                const sending = kit.runAsPlayer(sendApplyHere, { sceneId: token.document.parent.id, tokenId: token.id, visageId: IDS.first });
                await expectWaiting(() => kit.runAsPlayer(waitingRequests), "player");
                await kit.closeSecondGM();
                const sent = await sending;

                kit.check(!sent.timedOut, `Expected the player's request to be sent again to the GM who took over, not to wait out the timeout; it took ${sent.ms}ms.`);
                kit.check(!sent.wroteHere, "Expected the player's client not to write stacks itself.");
                kit.check(sent.result?.ok === true && sent.result.changed === true, `Expected the GM who took over to write the change; the reply was ${kit.describe(sent.result)}.`);
                await kit.expectEventually(`${IDS.first} to be applied`, () => isApplied(token, IDS.first), () => stackIds(token));
            },
        },
        {
            name: "The other GM's request is written at once on its own client when the active GM leaves",
            async run(token) {
                await secondGMIsActive();
                await secondGMIgnoresRequests();

                const sending = sendApplyHere({ sceneId: token.document.parent.id, tokenId: token.id, visageId: IDS.first });
                await expectWaiting(waitingRequests, "GM");
                await kit.closeSecondGM();
                const sent = await sending;

                kit.check(!sent.timedOut, `Expected the request to stop waiting once this GM became the active GM, not to wait out the timeout; it took ${sent.ms}ms.`);
                kit.check(sent.wroteHere, "Expected this GM to be the writer once the other GM left.");
                kit.check(sent.result?.ok === true && sent.result.changed === true, `Expected the change to be written here; the result was ${kit.describe(sent.result)}.`);
                await kit.expectEventually(`${IDS.first} to be applied`, () => isApplied(token, IDS.first), () => stackIds(token));
            },
        },
    ];

    const suite = { title: "Two GMs", needsCanvas: true, tests: SCENARIOS, beforeAll, beforeEach: fixtures.beforeEach, afterEach: fixtures.afterEach, afterAll };

    globalThis.VisageGmsSuite = {
        title: suite.title,
        tests: SCENARIOS.map((scenario) => scenario.name),
        run: (options) => kit.runSuite(suite, options),
    };

    // The automated runner sets this flag before injecting the file and calls run() itself.
    if (!globalThis.VISAGE_TEST_RUNNER) globalThis.VisageGmsSuite.run().then((report) => kit.printReport(suite.title, report));
})();
