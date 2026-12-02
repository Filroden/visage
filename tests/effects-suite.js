/**
 * Visage effects suite: Sequencer (visual effects and sounds), Token Magic FX and Dylan's Animated
 * Tokens.
 *
 * Runs inside a Foundry world as a Game Master, after tests/lib/browser-helpers.js and the system
 * profile. Each group is skipped when its module isn't active. A few scenarios also check what the
 * player's client shows or plays, through the runner's player session (kit.runAsPlayer); run as a
 * macro, those are skipped.
 *
 * It covers:
 * - Sequencer visuals: effects start on apply (named `<tag>|<effect id>` with the layer as their
 *   origin), end on remove, on revert and on switching identity, honour delays and disabled
 *   effects, follow a layer being switched off and on, leave other Sequencer effects alone, and
 *   aren't duplicated on another client, including after that client's canvas reloads;
 * - Visage sounds: looping sounds start and stop with their layer, fade in and out, stop on revert,
 *   and one-shot sounds end by themselves;
 * - Token Magic FX: filters named `visage-<layer>-<effect>-<n>` are added and removed with their
 *   layer (every sub-filter of a preset), follow delays, disabled effects, switching a layer off
 *   and on, and switching identity, and revert removes only Visage's own filters;
 * - Dylan's Animated Tokens: the token's own settings are recorded in the original state, an
 *   identity with its own settings replaces them and one without switches them off, an overlay
 *   without settings leaves them alone, removal restores them, and Visage sets the sprite sheet
 *   anchors itself.
 *
 * Only core Foundry files are used (icons/svg/... images and sounds/... sounds), so the suite works
 * in every installation.
 */
(() => {
    const kit = globalThis.VisageTestKit;
    if (!kit) throw new Error("Load tests/lib/browser-helpers.js before this suite.");
    const { MODULE_ID, SIZE } = kit;

    const BASE_SIZE = 1;
    const BASE_TEXTURE = "icons/svg/mystery-man.svg";
    const IDENTITY_TEXTURE = "icons/svg/sun.svg";

    /** Core images and sounds that Sequencer and Foundry's audio can play. */
    const EFFECT_IMAGE = "icons/svg/aura.svg";
    const SECOND_EFFECT_IMAGE = "icons/svg/light.svg";
    const LOOP_SOUND = "sounds/notify.wav";
    const ONE_SHOT_SOUND = "sounds/dice.wav";

    /** The volume the test sounds are given (Visage's own default is 0.8). */
    const SOUND_VOLUME = 0.6;

    const FADE_MS = 1500;
    const DELAY_SECONDS = 1.5;

    const FIXTURE_ACTOR_NAME = "Visage Test Effects Actor";
    const FIXTURE_TOKEN_NAME = "Visage Test Effects Token";

    /** Sequencer, sounds and filters start asynchronously (textures and files have to load). */
    const EFFECT_TIMEOUT_MS = 8000;

    /** How long to wait before checking that something has not happened. */
    const QUIET_PERIOD_MS = 1000;

    /** Names that Visage never uses, for effects and filters added outside Visage. */
    const OUTSIDE_EFFECT_NAME = "outside-test-effect";
    const OUTSIDE_FILTER_ID = "outside-test-filter";

    const MODULES = { sequencer: "sequencer", tokenMagic: "tokenmagic", dat: "dylans-animated-tokens" };

    /** Fixed ids (Foundry ids are 16 letters or digits), so a rerun replaces rather than duplicates. */
    const visageId = (n) => `VisageTestEffx${String(n).padStart(2, "0")}`;

    const fixtures = kit.tokenSuiteFixtures({
        actorName: FIXTURE_ACTOR_NAME,
        prototypeToken: { name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), texture: { src: BASE_TEXTURE }, actorLink: false },
        baseToken: { name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), "texture.src": BASE_TEXTURE },
        visages: [],
        // The player's client has to show the scene for the scenarios that check other clients
        activateScene: true,
    });

    // ======================================================================
    // Per-scenario bookkeeping
    // ======================================================================

    /** Visages a scenario saves, and things it changes, undone when it ends. */
    const created = [];
    const restorers = [];

    const onCleanUp = (restore) => restorers.push(restore);

    async function runRestorers() {
        while (restorers.length) {
            await Promise.resolve(restorers.pop()()).catch((error) => console.error(`${MODULE_ID} | effects clean-up failed`, error));
        }
    }

    async function destroyCreated() {
        while (created.length) {
            const { id, actor } = created.pop();
            await kit.api().Data.destroy(id, actor);
        }
    }

    /** Effects and filters are torn down while the token still exists, then the token goes. */
    async function afterEach(token, context) {
        await runRestorers();
        await fixtures.afterEach(token, context);
        await destroyCreated();
    }

    async function afterAll(context) {
        await runRestorers();
        await destroyCreated();
        await fixtures.afterAll(context);
    }

    // ======================================================================
    // Building Visages with effects
    // ======================================================================

    let effectCounter = 0;

    /** One entry for a Visage's effects list, with an id that is unique in the run. */
    function effect(type, fields) {
        effectCounter += 1;
        return { id: `effect${effectCounter}`, type, label: `Test ${type} ${effectCounter}`, disabled: false, delay: 0, ...fields };
    }

    const visual = (fields = {}) => effect("visual", { path: EFFECT_IMAGE, loop: true, ...fields });

    const sound = (fields = {}) => effect("audio", { path: LOOP_SOUND, loop: true, opacity: SOUND_VOLUME, ...fields });

    const filter = (params, fields = {}) => effect("tmfx", { tmfxPayload: JSON.stringify(params), ...fields });

    const glow = (color) => ({ filterType: "glow", distance: 10, outerStrength: 4, innerStrength: 0, color, quality: 0.5, padding: 10, animated: null });

    /** Saves a Visage on the token's world actor (an unlinked token sees it) and records it for clean-up. */
    async function saveVisage(token, n, { mode = "overlay", effects = [], changes = {} }) {
        const id = visageId(n);
        const actor = game.actors.get(token.document.actorId);
        created.push({ id, actor });
        await kit.api().Data.save({ id, label: `Test Effects ${n}`, category: "Visage Tests", tags: [], mode, changes: { ...changes, effects } }, actor);
        return id;
    }

    const requireModule = (moduleId) => {
        if (!game.modules.get(moduleId)?.active) kit.skip(`${moduleId} is not active.`);
    };

    // ======================================================================
    // Sequencer effects
    // ======================================================================

    /** Visage names a layer's effects after the layer: the identity uses "visage-base". */
    const maskTag = (id) => `visage-mask-${id}`;
    const BASE_TAG = "visage-base";

    function sequencerEffectsOn(token) {
        return Sequencer.EffectManager.getEffects({ object: token }).map((canvasEffect) => ({ name: canvasEffect.data?.name ?? "", origin: canvasEffect.data?.origin ?? null }));
    }

    const effectsTagged = (token, tag) => sequencerEffectsOn(token).filter((e) => e.name.startsWith(`${tag}|`) || e.name === tag);

    const expectEffects = (token, tag, count, when) =>
        kit.expectEventually(`${count} ${tag} effect(s) ${when}`, () => effectsTagged(token, tag).length === count, () => sequencerEffectsOn(token), { timeout: EFFECT_TIMEOUT_MS });

    async function expectNoEffectsFor(token, tag, when) {
        await kit.sleep(QUIET_PERIOD_MS);
        const found = effectsTagged(token, tag);
        kit.check(found.length === 0, `Expected no ${tag} effects ${when}; observed ${kit.describe(found)}`);
    }

    const outsideEffects = (token) => sequencerEffectsOn(token).filter((e) => e.name === OUTSIDE_EFFECT_NAME);

    /** Plays a Sequencer effect that Visage didn't make, and waits until it's showing. */
    async function playOutsideEffect(token) {
        onCleanUp(() => Sequencer.EffectManager.endEffects({ name: OUTSIDE_EFFECT_NAME }));
        await new Sequence().effect().file(EFFECT_IMAGE).attachTo(token).name(OUTSIDE_EFFECT_NAME).duration(600000).play();
        await kit.expectEventually("the outside effect to be playing", () => outsideEffects(token).length === 1, () => sequencerEffectsOn(token), { timeout: EFFECT_TIMEOUT_MS });
    }

    /** Counts the player's copies of the token's effects with this tag. */
    const playerEffectCount = (token, tag) =>
        kit.runAsPlayer(
            async ({ tokenId, prefix }) => {
                const playerToken = await globalThis.VisageTestKit.drawnToken(tokenId);
                return Sequencer.EffectManager.getEffects({ object: playerToken }).filter((e) => (e.data?.name ?? "").startsWith(prefix)).length;
            },
            { tokenId: token.id, prefix: `${tag}|` },
        );

    async function expectPlayerEffects(token, tag, count, when) {
        const deadline = performance.now() + EFFECT_TIMEOUT_MS;
        let observed = await playerEffectCount(token, tag);
        while (observed !== count && performance.now() < deadline) {
            await kit.sleep(250);
            observed = await playerEffectCount(token, tag);
        }
        kit.check(observed === count, `Expected the player's client to show ${count} ${tag} effect(s) ${when}; it shows ${observed}.`);
    }

    /** Connects the player before a scenario applies anything, so their client's start-up restore is out of the way. */
    const connectPlayer = (scene) => kit.runAsPlayer(({ sceneId }) => globalThis.VisageTestKit.showScene(sceneId), { sceneId: scene.id });

    // ======================================================================
    // Sounds
    // ======================================================================

    const playingSounds = (path) => [...(game.audio.playing?.values?.() ?? [])].filter((s) => typeof s.src === "string" && s.src.includes(path) && s.playing);

    function requireAudio() {
        requireModule(MODULES.sequencer);
        if (game.audio.locked) kit.skip("The browser hasn't allowed audio to play.");
    }

    const expectSoundPlaying = (path, when) =>
        kit.expectEventually(`${path} to be playing ${when}`, () => playingSounds(path).length > 0, () => playingSounds(path).length, { timeout: EFFECT_TIMEOUT_MS });

    const expectSoundStopped = (path, when, timeout = EFFECT_TIMEOUT_MS) =>
        kit.expectEventually(`${path} to stop ${when}`, () => playingSounds(path).length === 0, () => playingSounds(path).map((s) => s.volume), { timeout });

    // ======================================================================
    // Token Magic FX
    // ======================================================================

    /** Every filter id on the token, wherever Token Magic FX keeps it in its flags. */
    function tmfxFilterIds(token) {
        const ids = new Set();
        const visit = (value) => {
            if (!value || typeof value !== "object") return;
            for (const [key, inner] of Object.entries(value)) {
                if ((key === "filterId" || key === "tmFilterId") && typeof inner === "string") ids.add(inner);
                else visit(inner);
            }
        };
        visit(token.document.flags?.tokenmagic);
        return [...ids];
    }

    const visageFilterId = (layerId, effectId, index = 0) => `visage-${layerId}-${effectId}-${index}`;

    const expectFilters = (token, ids, present, when) =>
        kit.expectEventually(
            `filters ${kit.describe(ids)} to be ${present ? "on" : "off"} the token ${when}`,
            () => ids.every((id) => tmfxFilterIds(token).includes(id) === present),
            () => tmfxFilterIds(token),
            { timeout: EFFECT_TIMEOUT_MS },
        );

    /**
     * The running Visage's Token Magic FX bridge, imported from the exact URL the browser loaded it
     * from (an import from any other URL would be a second copy, not the code Visage is running).
     * Null if the browser hasn't loaded it.
     */
    async function runningTokenMagicBridge() {
        const url = performance.getEntriesByType("resource").find((entry) => entry.name.includes(`${MODULE_ID}/src/integrations/visage-tmfx.js`))?.name;
        if (!url) return null;
        return (await import(url)).VisageTokenMagic;
    }

    /**
     * For a failed revert: what the running Visage would remove, and how Token Magic FX keeps the
     * token's filters (the keys of each entry, without the filter settings).
     */
    async function revertDiagnostics(token) {
        const bridge = await runningTokenMagicBridge();
        const entries = token.document.getFlag("tokenmagic", "filters") ?? [];
        const shapeOf = (value, depth = 0) => {
            if (!value || typeof value !== "object" || depth > 2) return typeof value;
            return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, shapeOf(inner, depth + 1)]));
        };
        return {
            visageVersion: game.modules.get(MODULE_ID)?.version,
            runningCodeHasFix: typeof bridge?._visageFilterIds === "function",
            idsVisageWouldRemove: typeof bridge?._visageFilterIds === "function" ? [...bridge._visageFilterIds(token)] : null,
            entryShapes: (Array.isArray(entries) ? entries : Object.values(entries)).map((entry) => shapeOf(entry)),
        };
    }

    async function addOutsideFilter(token) {
        await TokenMagic.addUpdateFilters(token, [{ ...glow(0x00ff00), filterId: OUTSIDE_FILTER_ID }]);
        await expectFilters(token, [OUTSIDE_FILTER_ID], true, "after adding a filter outside Visage");
    }

    // ======================================================================
    // Dylan's Animated Tokens
    // ======================================================================

    const DAT_FLAG = "dylans-animated-tokens";

    /** A square sheet of four frames, which DAT's anchor formula puts at 0.52 (see VisageDAT.getCalculatedAnchors). */
    const datSettings = (sheetsrc) => ({ spritesheet: true, sheetsrc, sheetstyle: "dlru", animationframes: 4, separateidle: false, noidle: false, unlockedanchor: false, unlockedfit: false });
    const DAT_SQUARE_ANCHOR_Y = 0.52;

    const datOf = (doc) => doc.flags?.[DAT_FLAG] ?? null;

    const expectDat = (token, label, matches) => kit.expectEventually(label, () => matches(datOf(token.document)), () => datOf(token.document));

    async function giveTokenDat(token, sheetsrc) {
        await token.document.update({ [`flags.${DAT_FLAG}`]: datSettings(sheetsrc) });
        await expectDat(token, `the token's own DAT sheet ${sheetsrc}`, (dat) => dat?.sheetsrc === sheetsrc);
    }

    const usesSheet = (sheetsrc) => (dat) => dat?.spritesheet === true && dat?.sheetsrc === sheetsrc;

    const datIsOff = (dat) => !dat || dat.spritesheet !== true;

    // ======================================================================
    // Scenarios
    // ======================================================================

    const SCENARIOS = [
        // ----- Sequencer visuals -----
        {
            name: "Sequencer: an overlay's looping effect starts on apply, named after its layer, and ends on remove",
            async run(token) {
                requireModule(MODULES.sequencer);
                const fx = visual();
                const id = await saveVisage(token, 1, { effects: [fx] });
                await kit.applyVisage(token, id);
                await expectEffects(token, maskTag(id), 1, "after applying");
                const [found] = effectsTagged(token, maskTag(id));
                kit.check(found.name === `${maskTag(id)}|${fx.id}` && found.origin === id, `Expected the effect named ${maskTag(id)}|${fx.id} with origin ${id}; observed ${kit.describe(found)}`);
                await kit.removeVisage(token, id);
                await expectEffects(token, maskTag(id), 0, "after removing");
            },
        },
        {
            name: "Sequencer: an identity's effect ends when the identity is switched for another",
            // Seen only in RMU, and not every run: the first identity's effect (on an identity that
            // also changes the token's image) never shows. The revert scenario's identity effect,
            // which leaves the image alone, always does.
            knownFailure: { intermittent: true, issue: "An identity's Sequencer effect sometimes doesn't show when the identity also changes the token's image (seen in RMU)." },
            async run(token) {
                requireModule(MODULES.sequencer);
                const first = await saveVisage(token, 2, { mode: "identity", effects: [visual()], changes: { texture: { src: IDENTITY_TEXTURE } } });
                const second = await saveVisage(token, 3, { mode: "identity", effects: [visual({ path: SECOND_EFFECT_IMAGE })] });
                await kit.applyVisage(token, first);
                await expectEffects(token, BASE_TAG, 1, "for the first identity");
                await kit.applyVisage(token, second);
                await kit.expectEventually("only the second identity's effect", () => {
                    const base = effectsTagged(token, BASE_TAG);
                    return base.length === 1 && base[0].origin === second;
                }, () => sequencerEffectsOn(token), { timeout: EFFECT_TIMEOUT_MS });
                await kit.removeVisage(token, second);
                await expectEffects(token, BASE_TAG, 0, "after removing the identity");
            },
        },
        {
            name: "Sequencer: revert ends Visage's effects and leaves other Sequencer effects playing",
            async run(token) {
                requireModule(MODULES.sequencer);
                const identity = await saveVisage(token, 4, { mode: "identity", effects: [visual()] });
                const overlay = await saveVisage(token, 5, { effects: [visual({ path: SECOND_EFFECT_IMAGE })] });
                await playOutsideEffect(token);
                await kit.applyVisage(token, identity);
                await kit.applyVisage(token, overlay);
                await expectEffects(token, BASE_TAG, 1, "for the identity");
                await expectEffects(token, maskTag(overlay), 1, "for the overlay");
                await kit.api().revert(token.id);
                await expectEffects(token, BASE_TAG, 0, "after revert");
                await expectEffects(token, maskTag(overlay), 0, "after revert");
                await kit.sleep(QUIET_PERIOD_MS);
                kit.check(outsideEffects(token).length === 1, `Expected the outside effect to keep playing; observed ${kit.describe(sequencerEffectsOn(token))}`);
            },
        },
        {
            name: "Sequencer: a delayed effect starts after its delay, and never starts if the layer is removed first",
            async run(token) {
                requireModule(MODULES.sequencer);
                const id = await saveVisage(token, 6, { effects: [visual({ delay: DELAY_SECONDS })] });
                await kit.applyVisage(token, id);
                await kit.sleep((DELAY_SECONDS * 1000) / 3);
                kit.check(effectsTagged(token, maskTag(id)).length === 0, "Expected the delayed effect not to have started yet.");
                await expectEffects(token, maskTag(id), 1, "after the delay");
                await kit.removeVisage(token, id);
                await expectEffects(token, maskTag(id), 0, "after removing");
                await kit.applyVisage(token, id);
                await kit.removeVisage(token, id);
                await kit.sleep(DELAY_SECONDS * 1000);
                await expectNoEffectsFor(token, maskTag(id), "after the layer was removed before its delay ended");
            },
        },
        {
            name: "Sequencer: a disabled effect never plays",
            async run(token) {
                requireModule(MODULES.sequencer);
                const playing = visual();
                const disabled = visual({ path: SECOND_EFFECT_IMAGE, disabled: true });
                const id = await saveVisage(token, 7, { effects: [playing, disabled] });
                await kit.applyVisage(token, id);
                await expectEffects(token, maskTag(id), 1, "(only the enabled one)");
                const names = effectsTagged(token, maskTag(id)).map((e) => e.name);
                kit.check(!names.includes(`${maskTag(id)}|${disabled.id}`), `Expected the disabled effect not to play; observed ${kit.describe(names)}`);
            },
        },
        {
            name: "Sequencer: switching a layer off ends its effects, and switching it on starts them again",
            async run(token) {
                requireModule(MODULES.sequencer);
                const id = await saveVisage(token, 8, { effects: [visual()] });
                await kit.applyVisage(token, id);
                await expectEffects(token, maskTag(id), 1, "after applying");
                await kit.api().toggleLayer(token.id, id);
                await expectEffects(token, maskTag(id), 0, "with the layer switched off");
                await kit.api().toggleLayer(token.id, id);
                await expectEffects(token, maskTag(id), 1, "with the layer switched on again");
            },
        },
        {
            name: "Sequencer: another client shows a looping effect once, also after its canvas reloads",
            // Each client restores Visage's effects when its canvas is drawn, by ending them and
            // playing them again. Both the ending and the playing reach every client, so the GM
            // ends up with a second copy each time a player's canvas reloads.
            knownFailure: { issue: "When another user's canvas reloads, every looping Visage effect is duplicated on the clients that were already showing it." },
            async run(token, { scene }) {
                requireModule(MODULES.sequencer);
                await connectPlayer(scene);
                const id = await saveVisage(token, 9, { effects: [visual()] });
                await kit.applyVisage(token, id);
                await expectEffects(token, maskTag(id), 1, "on the GM's client");
                await expectPlayerEffects(token, maskTag(id), 1, "after the GM applied it");
                // A player joining or changing scene redraws their canvas, which restores Visage's effects
                await kit.runAsPlayer(async ({ sceneId }) => {
                    await canvas.draw();
                    await globalThis.VisageTestKit.showScene(sceneId);
                }, { sceneId: scene.id });
                await expectPlayerEffects(token, maskTag(id), 1, "after the player's canvas reloaded");
                await kit.sleep(QUIET_PERIOD_MS);
                const onGm = effectsTagged(token, maskTag(id)).length;
                kit.check(onGm === 1, `Expected the GM's client to still show the effect once after the player's reload; it shows ${onGm}.`);
                await kit.removeVisage(token, id);
                await expectPlayerEffects(token, maskTag(id), 0, "after the GM removed it");
            },
        },

        // ----- Sounds -----
        {
            name: "Sound: a looping sound plays while its layer is applied and stops when it's removed",
            async run(token) {
                requireAudio();
                const id = await saveVisage(token, 10, { effects: [sound()] });
                await kit.applyVisage(token, id);
                await expectSoundPlaying(LOOP_SOUND, "after applying");
                const [playing] = playingSounds(LOOP_SOUND);
                kit.check(playing.loop === true, "Expected the sound to loop.");
                await kit.removeVisage(token, id);
                await expectSoundStopped(LOOP_SOUND, "after removing");
            },
        },
        {
            name: "Sound: fades in to its volume, and fades out before stopping",
            async run(token) {
                requireAudio();
                const id = await saveVisage(token, 11, { effects: [sound({ fadeIn: FADE_MS, fadeOut: FADE_MS })] });
                await kit.applyVisage(token, id);
                await expectSoundPlaying(LOOP_SOUND, "after applying");
                const early = playingSounds(LOOP_SOUND)[0].volume;
                kit.check(early < SOUND_VOLUME, `Expected the sound to start below its volume while fading in; it was at ${early}.`);
                await kit.expectEventually(`the sound to reach volume ${SOUND_VOLUME}`, () => kit.closeTo(playingSounds(LOOP_SOUND)[0]?.volume, SOUND_VOLUME), () => playingSounds(LOOP_SOUND)[0]?.volume, { timeout: FADE_MS + EFFECT_TIMEOUT_MS });
                await kit.removeVisage(token, id);
                await kit.sleep(FADE_MS / 3);
                kit.check(playingSounds(LOOP_SOUND).length > 0, "Expected the sound to still be fading out shortly after removal.");
                await expectSoundStopped(LOOP_SOUND, "once the fade-out ends", FADE_MS + EFFECT_TIMEOUT_MS);
            },
        },
        {
            name: "Sound: revert stops the layer's sounds",
            async run(token) {
                requireAudio();
                const id = await saveVisage(token, 12, { effects: [sound()] });
                await kit.applyVisage(token, id);
                await expectSoundPlaying(LOOP_SOUND, "after applying");
                await kit.api().revert(token.id);
                await expectSoundStopped(LOOP_SOUND, "after revert");
            },
        },
        {
            name: "Sound: a one-shot sound plays once and ends by itself",
            async run(token) {
                requireAudio();
                const id = await saveVisage(token, 13, { effects: [sound({ path: ONE_SHOT_SOUND, loop: false })] });
                await kit.applyVisage(token, id);
                await expectSoundPlaying(ONE_SHOT_SOUND, "after applying");
                await expectSoundStopped(ONE_SHOT_SOUND, "by itself, while the layer stays applied");
                kit.check(kit.api().isActive(token.id, id), "Expected the layer to stay applied after its one-shot sound ended.");
            },
        },
        {
            name: "Sound: the player hears a looping sound the GM applies",
            // Visage plays a layer's sounds only on the client that applied the layer. Other
            // clients only start them when their own canvas is next drawn.
            knownFailure: { issue: "Other users don't hear a Visage's sounds until their canvas reloads." },
            async run(token, { scene }) {
                requireAudio();
                await connectPlayer(scene);
                const id = await saveVisage(token, 14, { effects: [sound()] });
                await kit.applyVisage(token, id);
                await expectSoundPlaying(LOOP_SOUND, "on the GM's client");
                const heard = await kit.runAsPlayer(
                    async ({ path, timeout }) => {
                        const deadline = performance.now() + timeout;
                        const playing = () => [...(game.audio.playing?.values?.() ?? [])].some((s) => typeof s.src === "string" && s.src.includes(path) && s.playing);
                        while (!playing() && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 250));
                        return { playing: playing(), locked: game.audio.locked };
                    },
                    { path: LOOP_SOUND, timeout: EFFECT_TIMEOUT_MS },
                );
                if (heard.locked) kit.skip("The player's browser hasn't allowed audio to play.");
                kit.check(heard.playing, "Expected the player's client to play the sound too.");
            },
        },

        // ----- Token Magic FX -----
        {
            name: "Token Magic FX: a filter is added on apply, named after its layer and effect, and removed on remove",
            async run(token) {
                requireModule(MODULES.tokenMagic);
                const fx = filter([glow(0xff0000)]);
                const id = await saveVisage(token, 15, { effects: [fx] });
                const filterId = visageFilterId(id, fx.id);
                await kit.applyVisage(token, id);
                await expectFilters(token, [filterId], true, "after applying");
                await kit.removeVisage(token, id);
                await expectFilters(token, [filterId], false, "after removing");
            },
        },
        {
            name: "Token Magic FX: every filter in a preset is added and removed",
            async run(token) {
                requireModule(MODULES.tokenMagic);
                const fx = filter([glow(0xff0000), glow(0x0000ff)]);
                const id = await saveVisage(token, 16, { effects: [fx] });
                const ids = [visageFilterId(id, fx.id, 0), visageFilterId(id, fx.id, 1)];
                await kit.applyVisage(token, id);
                await expectFilters(token, ids, true, "after applying");
                await kit.removeVisage(token, id);
                await expectFilters(token, ids, false, "after removing");
            },
        },
        {
            name: "Token Magic FX: revert removes Visage's filters and leaves other filters",
            async run(token) {
                requireModule(MODULES.tokenMagic);
                const fx = filter([glow(0xff0000)]);
                const id = await saveVisage(token, 17, { effects: [fx] });
                await addOutsideFilter(token);
                await kit.applyVisage(token, id);
                await expectFilters(token, [visageFilterId(id, fx.id)], true, "after applying");
                const diagnostics = await revertDiagnostics(token);
                await kit.api().revert(token.id);
                await kit.expectEventually(
                    `filter ${visageFilterId(id, fx.id)} to be off the token after revert`,
                    () => !tmfxFilterIds(token).includes(visageFilterId(id, fx.id)),
                    () => ({ filters: tmfxFilterIds(token), beforeRevert: diagnostics }),
                    { timeout: EFFECT_TIMEOUT_MS },
                );
                kit.check(tmfxFilterIds(token).includes(OUTSIDE_FILTER_ID), `Expected the outside filter to stay; filters: ${kit.describe(tmfxFilterIds(token))}`);
            },
        },
        {
            name: "Token Magic FX: applying a Visage that clears the stack removes the previous layers' filters",
            async run(token) {
                requireModule(MODULES.tokenMagic);
                const fx = filter([glow(0xff0000)]);
                const overlay = await saveVisage(token, 27, { effects: [fx] });
                const identity = await saveVisage(token, 28, { mode: "identity", changes: { texture: { src: IDENTITY_TEXTURE } } });
                await addOutsideFilter(token);
                await kit.applyVisage(token, overlay);
                await expectFilters(token, [visageFilterId(overlay, fx.id)], true, "after applying the overlay");
                await kit.api().apply(token.id, identity, { clearStack: true });
                await expectFilters(token, [visageFilterId(overlay, fx.id)], false, "after applying a Visage that clears the stack");
                kit.check(tmfxFilterIds(token).includes(OUTSIDE_FILTER_ID), `Expected the outside filter to stay; filters: ${kit.describe(tmfxFilterIds(token))}`);
            },
        },
        {
            name: "Token Magic FX: a delayed filter is added after its delay, and a disabled one never is",
            async run(token) {
                requireModule(MODULES.tokenMagic);
                const delayed = filter([glow(0xff0000)], { delay: DELAY_SECONDS });
                const disabled = filter([glow(0x0000ff)], { disabled: true });
                const id = await saveVisage(token, 18, { effects: [delayed, disabled] });
                await kit.applyVisage(token, id);
                await kit.sleep((DELAY_SECONDS * 1000) / 3);
                kit.check(!tmfxFilterIds(token).includes(visageFilterId(id, delayed.id)), "Expected the delayed filter not to be added yet.");
                await expectFilters(token, [visageFilterId(id, delayed.id)], true, "after the delay");
                kit.check(!tmfxFilterIds(token).includes(visageFilterId(id, disabled.id)), `Expected the disabled filter not to be added; filters: ${kit.describe(tmfxFilterIds(token))}`);
            },
        },
        {
            name: "Token Magic FX: switching a layer off removes its filters, and switching it on adds them again",
            async run(token) {
                requireModule(MODULES.tokenMagic);
                const fx = filter([glow(0xff0000)]);
                const id = await saveVisage(token, 19, { effects: [fx] });
                const filterId = visageFilterId(id, fx.id);
                await kit.applyVisage(token, id);
                await expectFilters(token, [filterId], true, "after applying");
                await kit.api().toggleLayer(token.id, id);
                await expectFilters(token, [filterId], false, "with the layer switched off");
                await kit.api().toggleLayer(token.id, id);
                await expectFilters(token, [filterId], true, "with the layer switched on again");
            },
        },
        {
            name: "Token Magic FX: switching identity removes the old identity's filters",
            async run(token) {
                requireModule(MODULES.tokenMagic);
                const firstFx = filter([glow(0xff0000)]);
                const secondFx = filter([glow(0x0000ff)]);
                const first = await saveVisage(token, 20, { mode: "identity", effects: [firstFx] });
                const second = await saveVisage(token, 21, { mode: "identity", effects: [secondFx] });
                await kit.applyVisage(token, first);
                await expectFilters(token, [visageFilterId(first, firstFx.id)], true, "for the first identity");
                await kit.applyVisage(token, second);
                await expectFilters(token, [visageFilterId(second, secondFx.id)], true, "for the second identity");
                await expectFilters(token, [visageFilterId(first, firstFx.id)], false, "for the first identity, once it's replaced");
            },
        },

        // ----- Dylan's Animated Tokens -----
        {
            name: "DAT: the token's own settings are recorded in the original state and restored on removal",
            async run(token) {
                requireModule(MODULES.dat);
                await giveTokenDat(token, BASE_TEXTURE);
                const id = await saveVisage(token, 22, { mode: "identity", changes: { texture: { src: IDENTITY_TEXTURE } } });
                await kit.applyVisage(token, id);
                await kit.expectEventually(
                    "the original state to record the token's DAT sheet",
                    () => kit.snapshot(token.document)?.flags?.[DAT_FLAG]?.sheetsrc === BASE_TEXTURE,
                    () => kit.snapshot(token.document)?.flags ?? null,
                );
                await kit.removeVisage(token, id);
                await expectDat(token, "the token's own DAT settings back after removal", usesSheet(BASE_TEXTURE));
            },
        },
        {
            name: "DAT: an identity with its own settings replaces the token's while it's applied",
            async run(token) {
                requireModule(MODULES.dat);
                await giveTokenDat(token, BASE_TEXTURE);
                const id = await saveVisage(token, 23, { mode: "identity", changes: { texture: { src: IDENTITY_TEXTURE }, flags: { [DAT_FLAG]: datSettings(IDENTITY_TEXTURE) } } });
                await kit.applyVisage(token, id);
                await expectDat(token, "the identity's DAT sheet while it's applied", usesSheet(IDENTITY_TEXTURE));
                await kit.removeVisage(token, id);
                await expectDat(token, "the token's own DAT sheet after removal", usesSheet(BASE_TEXTURE));
            },
        },
        {
            name: "DAT: an identity without settings switches DAT off for the token while it's applied",
            async run(token) {
                requireModule(MODULES.dat);
                await giveTokenDat(token, BASE_TEXTURE);
                const id = await saveVisage(token, 24, { mode: "identity", changes: { texture: { src: IDENTITY_TEXTURE } } });
                await kit.applyVisage(token, id);
                await expectDat(token, "DAT to be off while the identity is applied", datIsOff);
                await kit.removeVisage(token, id);
                await expectDat(token, "the token's own DAT settings after removal", usesSheet(BASE_TEXTURE));
            },
        },
        {
            name: "DAT: an overlay without settings leaves the token's settings alone",
            async run(token) {
                requireModule(MODULES.dat);
                await giveTokenDat(token, BASE_TEXTURE);
                const id = await saveVisage(token, 25, { changes: { alpha: 0.5 } });
                await kit.applyVisage(token, id);
                await kit.expectEventually("the overlay's opacity", () => kit.closeTo(token.document.alpha, 0.5), () => token.document.alpha);
                await kit.sleep(QUIET_PERIOD_MS);
                kit.check(usesSheet(BASE_TEXTURE)(datOf(token.document)), `Expected the token's DAT settings to stay while the overlay is applied; observed ${kit.describe(datOf(token.document))}`);
            },
        },
        {
            name: "DAT: Visage sets the sprite sheet's anchors itself",
            async run(token) {
                requireModule(MODULES.dat);
                const id = await saveVisage(token, 26, { mode: "identity", changes: { texture: { src: IDENTITY_TEXTURE }, flags: { [DAT_FLAG]: datSettings(IDENTITY_TEXTURE) } } });
                await kit.applyVisage(token, id);
                await expectDat(token, "the identity's DAT sheet", usesSheet(IDENTITY_TEXTURE));
                await kit.expectEventually(
                    `the anchors 0.5 / ${DAT_SQUARE_ANCHOR_Y}`,
                    () => kit.closeTo(token.document.texture.anchorX, 0.5) && kit.closeTo(token.document.texture.anchorY, DAT_SQUARE_ANCHOR_Y),
                    () => ({ anchorX: token.document.texture.anchorX, anchorY: token.document.texture.anchorY }),
                );
            },
        },
    ];

    const suite = { title: "Effects", needsCanvas: true, tests: SCENARIOS, beforeAll: fixtures.beforeAll, beforeEach: fixtures.beforeEach, afterEach, afterAll };

    globalThis.VisageEffectsSuite = {
        title: suite.title,
        tests: SCENARIOS.map((scenario) => scenario.name),
        run: (options) => kit.runSuite(suite, options),
    };

    // The automated runner sets this flag before injecting the file and calls run() itself.
    if (!globalThis.VISAGE_TEST_RUNNER) globalThis.VisageEffectsSuite.run().then((report) => kit.printReport(suite.title, report));
})();
