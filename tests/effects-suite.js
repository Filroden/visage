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
 *   effects, follow a layer being switched off and on, leave other Sequencer effects (stored ones
 *   too) and other modules' Sequencer data alone, and aren't duplicated on another client,
 *   including after that client's canvas reloads; effects sized by radius are drawn at twice the
 *   radius in grid squares, follow the scene's distance per square, ignore the token's size, and
 *   aren't played without a radius; with the art fitted, the frame is enlarged by how far out the
 *   art reaches; art is measured correctly; a file from a database path is picked when the layer
 *   is applied and kept by switching the layer off and on, a canvas reload and a player's reload,
 *   while applying again picks again (for effects sized by scale and by radius); and a changed
 *   radius resizes the running effect in place (the same effect, on the player's client too, also
 *   for an effect still waiting for its delay, and a canvas reload keeps the new size);
 * - Visage sounds: looping sounds start and stop with their layer, fade in and out, stop on revert,
 *   and one-shot sounds end by themselves; a sound picked from a database path plays the same file
 *   for the player and after a canvas reload;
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

    /**
     * Data another module keeps under a token's flags.sequencer.effects (Sequencer 4 itself keeps
     * stored effects in its own journal). Marked with Sequencer's current flag version, so
     * Sequencer's start-up migration would leave it alone too; it goes with the test token.
     */
    const OUTSIDE_SEQUENCER_FLAG = [["outsideTestEntry", { name: "outside-test-stored", flagVersion: "4.0.0" }]];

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
    async function saveVisage(token, n, settings) {
        created.push({ id: visageId(n), actor: game.actors.get(token.document.actorId) });
        return storeVisage(token, n, settings);
    }

    /** Saves a Visage on the token's world actor, new or again, without recording it for clean-up. */
    async function storeVisage(token, n, { mode = "overlay", effects = [], changes = {} }) {
        const id = visageId(n);
        const actor = game.actors.get(token.document.actorId);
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

    /**
     * The size of each of a layer's Sequencer effects on the token: the size Sequencer was given
     * (for a radius effect, a diameter in grid squares) and the drawn sprite's width in pixels.
     */
    const effectSizes = (token, tag) =>
        Sequencer.EffectManager.getEffects({ object: token })
            .filter((canvasEffect) => (canvasEffect.data?.name ?? "").startsWith(`${tag}|`))
            .map((canvasEffect) => ({ size: canvasEffect.data?.size ?? null, spriteWidth: Math.round(canvasEffect.sprite?.width ?? 0) }));

    /** Whether an effect is drawn at a diameter of `squares` grid squares (Sequencer's size, or the sprite, to within 2 pixels). */
    const hasDiameter = ({ size, spriteWidth }, squares) => (size?.gridUnits === true && Math.abs((size.width ?? 0) - squares) < 0.01) || Math.abs(spriteWidth - squares * canvas.grid.size) <= 2;

    const expectDiameter = (token, tag, squares, when) =>
        kit.expectEventually(`the effect to be ${squares} squares across ${when}`, () => effectSizes(token, tag).some((info) => hasDiameter(info, squares)), () => ({ effects: effectSizes(token, tag), gridSize: canvas.grid.size, gridDistance: canvas.scene.grid.distance }), {
            timeout: EFFECT_TIMEOUT_MS,
        });

    /**
     * An effect sized by a typed radius, with its frame's edge on the radius (fitting the art is
     * switched off, so the expected size doesn't depend on how far out the test image reaches).
     */
    const radiusVisual = (radius, fields = {}) => visual({ sizeMode: "radius", radius, fitArt: false, ...fields });

    /** The applied layer's copy of an effect, from the token's stack. */
    const layerEffect = (token, layerId, effectId) =>
        (token.document.getFlag(MODULE_ID, "activeStack") ?? []).find((layer) => layer.id === layerId)?.changes?.effects?.find((copy) => copy.id === effectId) ?? null;

    /** The running module that resizes a layer's radius effects in place (Visage.resizeLayer). */
    async function visageCore() {
        return (await kit.importModuleFile("src/core/visage.js")).Visage;
    }

    /** The Sequencer ids of a layer's running effects on the token. */
    const effectIdsTagged = (token, tag) =>
        Sequencer.EffectManager.getEffects({ object: token })
            .filter((canvasEffect) => (canvasEffect.data?.name ?? "").startsWith(`${tag}|`))
            .map((canvasEffect) => canvasEffect.id);

    /**
     * Saves a radius effect's Visage again with a new typed radius and resizes the applied layer
     * in place, as the automation does when a radius read from game data changes. The Visage has
     * no automation, so saving it doesn't refresh the layer.
     */
    async function resizeTo(token, n, effect, radius) {
        await storeVisage(token, n, { effects: [{ ...effect, radius }] });
        const resized = await (await visageCore()).resizeLayer(token, visageId(n));
        kit.check(resized === true, `Expected the layer to be resized in place; resizeLayer returned ${kit.describe(resized)}.`);
    }

    /** The diameters Sequencer was given for the player's copies of a layer's effects, in grid squares. */
    const playerDiameters = (token, tag) =>
        kit.runAsPlayer(
            async ({ tokenId, prefix }) => {
                const playerToken = await globalThis.VisageTestKit.drawnToken(tokenId);
                return Sequencer.EffectManager.getEffects({ object: playerToken })
                    .filter((e) => (e.data?.name ?? "").startsWith(prefix))
                    .map((e) => e.data?.size?.width ?? null);
            },
            { tokenId: token.id, prefix: `${tag}|` },
        );

    /** Waits until the player's client shows exactly one copy of a layer's effect, `squares` grid squares across. */
    async function expectPlayerDiameter(token, tag, squares, when) {
        const deadline = performance.now() + EFFECT_TIMEOUT_MS;
        const matches = (widths) => widths.length === 1 && Math.abs((widths[0] ?? 0) - squares) < 0.01;
        let widths = await playerDiameters(token, tag);
        while (!matches(widths) && performance.now() < deadline) {
            await kit.sleep(250);
            widths = await playerDiameters(token, tag);
        }
        kit.check(matches(widths), `Expected the player's client to show one copy ${squares} squares across ${when}; it shows ${kit.describe(widths)}.`);
    }

    /** A Sequencer database name for the tests' own entries (see registerTestFiles). */
    const TEST_DATABASE = "visagetests";

    /**
     * How many times a test applies a Visage again, waiting for a random pick from two files to
     * change. The chance of the same file every time is 1 in 2^16 per effect.
     */
    const REPICK_ATTEMPTS = 16;

    /**
     * Registers the tests' own Sequencer database entries, so the picking tests don't depend on any
     * art module: `aura` names two images, `sounds` two sounds. Returns the images, as Visage lists
     * them for picking.
     */
    async function registerTestFiles() {
        Sequencer.Database.registerEntries(TEST_DATABASE, { aura: { first: EFFECT_IMAGE, second: SECOND_EFFECT_IMAGE }, sounds: { first: LOOP_SOUND, second: ONE_SHOT_SOUND } }, true, true);
        const candidates = (await artFit()).candidates(`${TEST_DATABASE}.aura`);
        kit.check(candidates.length === 2, `Expected the test path to name both images; it named ${kit.describe(candidates)}.`);
        return candidates;
    }

    /** The files a layer's running Sequencer effects play on the token. */
    const playingFiles = (token, tag) =>
        Sequencer.EffectManager.getEffects({ object: token })
            .filter((canvasEffect) => (canvasEffect.data?.name ?? "").startsWith(`${tag}|`))
            .map((canvasEffect) => canvasEffect.data?.file ?? null);

    /** Waits until the layer has exactly one running effect, playing `file`. */
    const expectPlaying = (token, tag, file, when) =>
        kit.expectEventually(`one effect playing ${file} ${when}`, () => kit.describe(playingFiles(token, tag)) === kit.describe([file]), () => playingFiles(token, tag), { timeout: EFFECT_TIMEOUT_MS });

    /** The files the player's copies of a layer's effects play. */
    const playerFiles = (token, tag) =>
        kit.runAsPlayer(
            async ({ tokenId, prefix }) => {
                const playerToken = await globalThis.VisageTestKit.drawnToken(tokenId);
                return Sequencer.EffectManager.getEffects({ object: playerToken })
                    .filter((e) => (e.data?.name ?? "").startsWith(prefix))
                    .map((e) => e.data?.file ?? null);
            },
            { tokenId: token.id, prefix: `${tag}|` },
        );

    /**
     * The art fitting module (picking and measuring an effect's art). It holds only a cache of
     * measurements, so any copy gives the same answers as the running one.
     */
    async function artFit() {
        return (await kit.importModuleFile("src/integrations/visage-art-fit.js")).VisageArtFit;
    }

    /** A PNG data URL of a square frame `size` pixels across, with a solid circle of `radius` pixels at its centre. */
    function circleImage(size, radius) {
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const context = canvas.getContext("2d");
        if (radius > 0) {
            context.fillStyle = "#ffffff";
            context.beginPath();
            context.arc(size / 2, size / 2, radius, 0, 2 * Math.PI);
            context.fill();
        }
        return canvas.toDataURL("image/png");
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
        await kit.expectEventually("the outside effect to be playing", () => outsideEffects(token).length === 1, () => ({ effects: sequencerEffectsOn(token), log: readEffectLog() }), {
            timeout: EFFECT_TIMEOUT_MS,
        });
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

    /**
     * Waits until the player's client shows this many copies of the token's effects with the tag,
     * then checks the count holds over a quiet period, so a copy that only shows for a moment (one
     * attached to a sprite that a canvas redraw is discarding, say) doesn't count.
     */
    async function expectPlayerEffects(token, tag, count, when) {
        const deadline = performance.now() + EFFECT_TIMEOUT_MS;
        let observed = await playerEffectCount(token, tag);
        while (observed !== count && performance.now() < deadline) {
            await kit.sleep(250);
            observed = await playerEffectCount(token, tag);
        }
        kit.check(observed === count, `Expected the player's client to show ${count} ${tag} effect(s) ${when}; it shows ${observed}.`);
        await kit.sleep(QUIET_PERIOD_MS);
        const settled = await playerEffectCount(token, tag);
        kit.check(settled === count, `Expected the player's client to keep showing ${count} ${tag} effect(s) ${when}; it showed ${count}, then ${settled}.`);
    }

    /**
     * Starts recording, on whichever client runs it, every Sequencer effect created and ended whose
     * name starts with the prefix, with the call path that ended it, so a test can show what removed
     * an effect. Sequencer announces both through the createSequencerEffect and endedSequencerEffect
     * hooks. Read the record with readEffectLog; it is replaced each time recording starts.
     *
     * It also records the canvas being drawn, Sequencer finishing its set-up of the drawn canvas
     * and changes to a token's Sequencer flags. Sequencer's set-up destroys every effect on the
     * canvas without the endedSequencerEffect hook, so an effect that was created, never ended and
     * is gone after a "sequencer ready" entry was cleared by that set-up.
     * Written to run as player code too, so it uses only its arguments and globals.
     */
    const startEffectLog = ({ prefix }) => {
        const log = [];
        const started = performance.now();
        const nameOf = (effect) => effect?.data?.name ?? "";
        const entry = (event, effect) => ({ event, name: nameOf(effect), ms: Math.round(performance.now() - started) });
        const stackLines = () =>
            (new Error().stack ?? "")
                .split("\n")
                .slice(2, 12)
                .map((line) => line.trim());
        for (const id of globalThis.__visageEffectLogHooks ?? []) Hooks.off(id.hook, id.id);
        globalThis.__visageEffectLogHooks = [
            { hook: "createSequencerEffect", id: Hooks.on("createSequencerEffect", (effect) => nameOf(effect).startsWith(prefix) && log.push(entry("created", effect))) },
            {
                hook: "endedSequencerEffect",
                id: Hooks.on("endedSequencerEffect", (effect) => nameOf(effect).startsWith(prefix) && log.push({ ...entry("ended", effect), stack: stackLines() })),
            },
            { hook: "canvasReady", id: Hooks.on("canvasReady", () => log.push(entry("canvas drawn"))) },
            { hook: "sequencerEffectManagerReady", id: Hooks.on("sequencerEffectManagerReady", () => log.push(entry("sequencer ready"))) },
            {
                hook: "updateToken",
                id: Hooks.on("updateToken", (doc, changes) => {
                    const flags = changes?.flags ?? {};
                    if ("sequencer" in flags || "-=sequencer" in flags) log.push({ ...entry("sequencer flags changed"), token: doc.id, stack: stackLines() });
                }),
            },
        ];
        globalThis.__visageEffectLog = log;
        return true;
    };

    const readEffectLog = () => globalThis.__visageEffectLog ?? null;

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

    /**
     * Waits until the player's client is (or isn't) playing a sound, for up to `timeout` ms, and
     * returns whether it is. Skips the test if the player's browser hasn't allowed audio.
     */
    async function playerHears(path, wanted, timeout = EFFECT_TIMEOUT_MS) {
        const state = await kit.runAsPlayer(
            async ({ soundPath, want, wait }) => {
                const deadline = performance.now() + wait;
                const playing = () => [...(game.audio.playing?.values?.() ?? [])].some((s) => typeof s.src === "string" && s.src.includes(soundPath) && s.playing);
                while (playing() !== want && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
                return { playing: playing(), locked: game.audio.locked };
            },
            { soundPath: path, want: wanted, wait: timeout },
        );
        if (state.locked) kit.skip("The player's browser hasn't allowed audio to play.");
        return state;
    }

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
     * Visage's Token Magic FX bridge, for a failed revert's report (kit.importModuleFile says which
     * copy this is). Null if it can't be imported, so the report still shows everything else.
     */
    async function tokenMagicBridge() {
        try {
            return (await kit.importModuleFile("src/integrations/visage-tmfx.js")).VisageTokenMagic;
        } catch {
            return null;
        }
    }

    /**
     * For a failed revert: what the running Visage would remove, and how Token Magic FX keeps the
     * token's filters (the keys of each entry, without the filter settings).
     */
    async function revertDiagnostics(token) {
        const bridge = await tokenMagicBridge();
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
                startEffectLog({ prefix: "" });
                await playOutsideEffect(token);
                await kit.applyVisage(token, identity);
                await kit.applyVisage(token, overlay);
                await expectEffects(token, BASE_TAG, 1, "for the identity");
                await expectEffects(token, maskTag(overlay), 1, "for the overlay");
                await kit.api().revert(token.id);
                await expectEffects(token, BASE_TAG, 0, "after revert");
                await expectEffects(token, maskTag(overlay), 0, "after revert");
                await kit.sleep(QUIET_PERIOD_MS);
                kit.check(
                    outsideEffects(token).length === 1,
                    `Expected the outside effect to keep playing; observed ${kit.describe(sequencerEffectsOn(token))}. The GM's client recorded: ${kit.describe(readEffectLog())}`,
                );
            },
        },
        {
            name: "Sequencer: an effect sized by radius is drawn at twice the radius, and resizing the token doesn't change it",
            async run(token) {
                requireModule(MODULES.sequencer);
                // A radius of two squares' distance gives a circle four squares across
                const id = await saveVisage(token, 35, { effects: [radiusVisual(2 * canvas.scene.grid.distance)] });
                await kit.applyVisage(token, id);
                await expectDiameter(token, maskTag(id), 4, "for a radius of two squares");
                const size = token.document.width + 1;
                await token.document.update({ width: size, height: size }, { animate: false });
                await kit.sleep(QUIET_PERIOD_MS);
                await expectDiameter(token, maskTag(id), 4, `after the token is resized to ${size}x${size}`);
            },
        },
        {
            name: "Sequencer: a radius follows the scene's distance per square, including after the canvas reloads",
            async run(token) {
                requireModule(MODULES.sequencer);
                const scene = token.document.parent;
                const distance = scene.grid.distance;
                const id = await saveVisage(token, 36, { effects: [radiusVisual(2 * distance)] });
                await kit.applyVisage(token, id);
                await expectDiameter(token, maskTag(id), 4, "at the scene's own distance per square");

                // Doubling the distance per square halves the circle; the grid change redraws the
                // canvas, so this also checks the restored effect
                onCleanUp(async () => {
                    await scene.update({ "grid.distance": distance });
                    await kit.waitForCanvasSettled();
                });
                await scene.update({ "grid.distance": distance * 2 });
                await kit.waitForCanvasSettled();
                const redrawn = await kit.drawnToken(token.id);
                await expectDiameter(redrawn, maskTag(id), 2, "with twice the distance per square");
            },
        },
        {
            name: "Sequencer: an effect sized by radius with no radius isn't played, and the layer's other effects are",
            async run(token) {
                requireModule(MODULES.sequencer);
                const id = await saveVisage(token, 37, { effects: [radiusVisual(null), visual({ path: SECOND_EFFECT_IMAGE })] });
                await kit.applyVisage(token, id);
                await expectEffects(token, maskTag(id), 1, "(only the effect sized by scale)");
            },
        },
        {
            name: "Sequencer: with the art fitted, the frame is enlarged so the art's edge sits on the radius",
            async run(token) {
                requireModule(MODULES.sequencer);
                const fill = await (await artFit()).measure(EFFECT_IMAGE);
                kit.check(fill > 0, `Expected ${EFFECT_IMAGE} to be measurable; it measured ${kit.describe(fill)}.`);

                const effect = radiusVisual(2 * canvas.scene.grid.distance, { fitArt: true });
                const id = await saveVisage(token, 38, { effects: [effect] });
                await kit.applyVisage(token, id);
                const stored = layerEffect(token, id, effect.id);
                kit.check(stored?.resolvedFile === EFFECT_IMAGE && Math.abs((stored?.resolvedFill ?? 0) - fill) < 0.001, `Expected the layer to store the file and its fill of ${fill}; it stored ${kit.describe({ file: stored?.resolvedFile, fill: stored?.resolvedFill })}.`);
                await expectDiameter(token, maskTag(id), 4 / fill, `for a radius of two squares and art reaching ${Math.round(fill * 100)}% of its frame`);
            },
        },
        {
            name: "Art fit: a circle drawn to half its frame measures as a half, and art with nothing visible can't be measured",
            noToken: true,
            async run() {
                const fit = await artFit();
                // The edge holds 95% of the visible weight, which for a solid disc is at 97.5% of its radius
                const half = await fit.measure(circleImage(200, 50));
                kit.check(Math.abs(half - 0.5 * Math.sqrt(0.95)) <= 0.02, `Expected a circle of radius 50 in a 200 pixel frame to measure about 0.49; it measured ${kit.describe(half)}.`);
                const empty = await fit.measure(circleImage(200, 0));
                kit.check(empty === null, `Expected an empty image to be unmeasurable; it measured ${kit.describe(empty)}.`);
                kit.check(fit.pickFile("folder/aura-*.webm") === null, "Expected a file pattern not to be picked from.");
                kit.check(fit.pickFile(EFFECT_IMAGE) === EFFECT_IMAGE, "Expected a file path to pick itself.");
            },
        },
        {
            name: "Sequencer: a file picked from a database path is kept when the layer is switched off and on and after a canvas reload",
            async run(token, { scene }) {
                requireModule(MODULES.sequencer);
                const candidates = await registerTestFiles();
                const effect = visual({ path: `${TEST_DATABASE}.aura` });
                const id = await saveVisage(token, 40, { effects: [effect] });
                await kit.applyVisage(token, id);
                const picked = layerEffect(token, id, effect.id)?.resolvedFile;
                kit.check(candidates.includes(picked), `Expected the layer to store one of ${kit.describe(candidates)}; it stored ${kit.describe(picked)}.`);
                await expectPlaying(token, maskTag(id), picked, "after applying");

                await kit.api().toggleLayer(token.id, id);
                await expectEffects(token, maskTag(id), 0, "with the layer switched off");
                await kit.api().toggleLayer(token.id, id);
                await expectPlaying(token, maskTag(id), picked, "with the layer switched on again");

                await canvas.draw();
                await kit.waitForScene(scene.id);
                await expectPlaying(await kit.drawnToken(token.id), maskTag(id), picked, "after the canvas reloads");
            },
        },
        {
            name: "Sequencer: applying again picks a new file from a database path, for an effect sized by scale and one sized by radius",
            async run(token) {
                requireModule(MODULES.sequencer);
                const candidates = await registerTestFiles();
                const scaled = visual({ path: `${TEST_DATABASE}.aura` });
                const sized = radiusVisual(canvas.scene.grid.distance, { path: `${TEST_DATABASE}.aura` });
                const id = await saveVisage(token, 44, { effects: [scaled, sized] });
                await kit.applyVisage(token, id);
                const first = { scaled: layerEffect(token, id, scaled.id)?.resolvedFile, sized: layerEffect(token, id, sized.id)?.resolvedFile };
                kit.check(candidates.includes(first.scaled) && candidates.includes(first.sized), `Expected both effects to store one of ${kit.describe(candidates)}; they stored ${kit.describe(first)}.`);

                // Each apply picks at random from two files, so a different file turns up well within this many tries
                const seen = { scaled: new Set([first.scaled]), sized: new Set([first.sized]) };
                for (let attempt = 0; attempt < REPICK_ATTEMPTS && (seen.scaled.size < 2 || seen.sized.size < 2); attempt++) {
                    await kit.removeVisage(token, id);
                    await kit.applyVisage(token, id);
                    seen.scaled.add(layerEffect(token, id, scaled.id)?.resolvedFile);
                    seen.sized.add(layerEffect(token, id, sized.id)?.resolvedFile);
                }
                kit.check(seen.scaled.size === 2 && seen.sized.size === 2, `Expected applying again to pick each file in turn; after ${REPICK_ATTEMPTS} tries the effects picked ${kit.describe({ scaled: [...seen.scaled], sized: [...seen.sized] })}.`);
            },
        },
        {
            name: "Sequencer: a player whose canvas reloads plays the file the GM's client picked",
            async run(token, { scene }) {
                requireModule(MODULES.sequencer);
                await registerTestFiles();
                await connectPlayer(scene);
                const effect = visual({ path: `${TEST_DATABASE}.aura` });
                const id = await saveVisage(token, 45, { effects: [effect] });
                await kit.applyVisage(token, id);
                const picked = layerEffect(token, id, effect.id)?.resolvedFile;
                await expectPlayerEffects(token, maskTag(id), 1, "after the GM applied it");

                // The player's own copy, restored from the stored layer, must play the GM's pick
                await kit.runAsPlayer(async ({ sceneId }) => {
                    await canvas.draw();
                    await globalThis.VisageTestKit.showScene(sceneId);
                }, { sceneId: scene.id });
                await expectPlayerEffects(token, maskTag(id), 1, "after the player's canvas reloaded");
                const files = await playerFiles(token, maskTag(id));
                kit.check(files.length === 1 && files[0] === picked, `Expected the player's client to play ${picked}; it plays ${kit.describe(files)}.`);
            },
        },
        {
            name: "Sequencer: a changed radius resizes the running effect in place, and a canvas reload keeps the new size",
            async run(token, { scene }) {
                requireModule(MODULES.sequencer);
                const distance = canvas.scene.grid.distance;
                const effect = radiusVisual(2 * distance);
                const id = await saveVisage(token, 41, { effects: [effect] });
                await kit.applyVisage(token, id);
                await expectDiameter(token, maskTag(id), 4, "for a radius of two squares");
                const [before] = effectIdsTagged(token, maskTag(id));

                await resizeTo(token, 41, effect, 3 * distance);
                await expectDiameter(token, maskTag(id), 6, "after the radius changes to three squares");
                const after = effectIdsTagged(token, maskTag(id));
                kit.check(after.length === 1 && after[0] === before, `Expected the same effect (${before}) to be resized, not played again; the layer's effects are ${kit.describe(after)}.`);
                const stored = layerEffect(token, id, effect.id)?.resolvedRadius;
                kit.check(stored === 3 * distance, `Expected the layer to store the new radius of ${3 * distance}; it stored ${kit.describe(stored)}.`);

                await canvas.draw();
                await kit.waitForScene(scene.id);
                const redrawn = await kit.drawnToken(token.id);
                await expectDiameter(redrawn, maskTag(id), 6, "after the canvas reloads");
                await expectEffects(redrawn, maskTag(id), 1, "after the canvas reloads");
            },
        },
        {
            name: "Sequencer: a changed radius resizes the player's own copy of the effect too",
            async run(token, { scene }) {
                requireModule(MODULES.sequencer);
                await connectPlayer(scene);
                const distance = canvas.scene.grid.distance;
                const effect = radiusVisual(2 * distance);
                const id = await saveVisage(token, 42, { effects: [effect] });
                await kit.applyVisage(token, id);
                await expectPlayerDiameter(token, maskTag(id), 4, "after the GM applied it");

                // After a reload, the player's client shows its own copy (a restore plays on that
                // client only), which only Visage's message can resize
                await kit.runAsPlayer(async ({ sceneId }) => {
                    await canvas.draw();
                    await globalThis.VisageTestKit.showScene(sceneId);
                }, { sceneId: scene.id });
                await expectPlayerDiameter(token, maskTag(id), 4, "after the player's canvas reloaded");

                await resizeTo(token, 42, effect, 3 * distance);
                await expectDiameter(token, maskTag(id), 6, "on the GM's client after the radius changes");
                await expectPlayerDiameter(token, maskTag(id), 6, "after the radius changes");
            },
        },
        {
            name: "Sequencer: a delayed radius effect resized before it starts plays at the new size",
            async run(token) {
                requireModule(MODULES.sequencer);
                const distance = canvas.scene.grid.distance;
                const effect = radiusVisual(2 * distance, { delay: DELAY_SECONDS * 2 });
                const id = await saveVisage(token, 43, { effects: [effect] });
                await kit.applyVisage(token, id);
                await resizeTo(token, 43, effect, 3 * distance);
                kit.check(effectsTagged(token, maskTag(id)).length === 0, "Expected the delayed effect not to have started before it was resized; the test needs a longer delay.");

                await expectDiameter(token, maskTag(id), 6, "once its delay has passed");
                await expectEffects(token, maskTag(id), 1, "once its delay has passed");
            },
        },
        {
            name: "Sequencer: a revert and a canvas reload leave stored effects and Sequencer data from elsewhere alone",
            async run(token) {
                // Sequencer keeps stored (persistent) effects in its own journal. Anything under a
                // token's flags.sequencer.effects belongs to someone else, and Visage must leave it.
                requireModule(MODULES.sequencer);
                const id = await saveVisage(token, 34, { effects: [visual()] });
                onCleanUp(() => Sequencer.EffectManager.endEffects({ name: OUTSIDE_EFFECT_NAME }));
                await new Sequence().effect().file(EFFECT_IMAGE).attachTo(token).name(OUTSIDE_EFFECT_NAME).persist().play();
                await kit.expectEventually("the stored outside effect to be playing", () => outsideEffects(token).length === 1, () => sequencerEffectsOn(token), {
                    timeout: EFFECT_TIMEOUT_MS,
                });
                await token.document.setFlag("sequencer", "effects", OUTSIDE_SEQUENCER_FLAG);

                await kit.applyVisage(token, id);
                await expectEffects(token, maskTag(id), 1, "for the overlay");
                await kit.api().revert(token.id);
                await expectEffects(token, maskTag(id), 0, "after revert");
                await kit.sleep(QUIET_PERIOD_MS);
                kit.check(outsideEffects(token).length === 1, `Expected the stored outside effect to keep playing after revert; observed ${kit.describe(sequencerEffectsOn(token))}`);
                const afterRevert = token.document.getFlag("sequencer", "effects");
                kit.check(foundry.utils.objectsEqual(afterRevert, OUTSIDE_SEQUENCER_FLAG), `Expected the token's Sequencer data to be left alone after revert; it is ${kit.describe(afterRevert)}`);

                // A canvas reload restores every token's Visage effects, and Sequencer its stored ones
                await canvas.draw();
                await kit.waitForCanvasSettled();
                const redrawn = await kit.drawnToken(token.id);
                await kit.expectEventually("the stored outside effect to be playing after the canvas reloads", () => outsideEffects(redrawn).length === 1, () => sequencerEffectsOn(redrawn), {
                    timeout: EFFECT_TIMEOUT_MS,
                });
                const afterReload = redrawn.document.getFlag("sequencer", "effects");
                kit.check(foundry.utils.objectsEqual(afterReload, OUTSIDE_SEQUENCER_FLAG), `Expected the token's Sequencer data to be left alone after the canvas reloads; it is ${kit.describe(afterReload)}`);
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
            async run(token, { scene }) {
                requireModule(MODULES.sequencer);
                await connectPlayer(scene);
                const id = await saveVisage(token, 9, { effects: [visual()] });
                await kit.applyVisage(token, id);
                await expectEffects(token, maskTag(id), 1, "on the GM's client");
                await expectPlayerEffects(token, maskTag(id), 1, "after the GM applied it");
                await kit.runAsPlayer(startEffectLog, { prefix: maskTag(id) });
                // A player joining or changing scene redraws their canvas, which restores Visage's effects
                await kit.runAsPlayer(async ({ sceneId }) => {
                    await canvas.draw();
                    await globalThis.VisageTestKit.showScene(sceneId);
                }, { sceneId: scene.id });
                try {
                    await expectPlayerEffects(token, maskTag(id), 1, "after the player's canvas reloaded");
                } catch (error) {
                    const playerLog = await kit.runAsPlayer(() => globalThis.__visageEffectLog ?? null);
                    throw new Error(`${error.message} The player's client recorded: ${kit.describe(playerLog)}`);
                }
                await kit.sleep(QUIET_PERIOD_MS);
                const onGm = effectsTagged(token, maskTag(id)).length;
                kit.check(onGm === 1, `Expected the GM's client to still show the effect once after the player's reload; it shows ${onGm}.`);
                await kit.removeVisage(token, id);
                await expectPlayerEffects(token, maskTag(id), 0, "after the GM removed it");
            },
        },

        {
            name: "Sequencer: after the GM's canvas reloads, both clients still show a looping effect once",
            async run(token, { scene }) {
                requireModule(MODULES.sequencer);
                await connectPlayer(scene);
                const id = await saveVisage(token, 29, { effects: [visual()] });
                await kit.applyVisage(token, id);
                await expectEffects(token, maskTag(id), 1, "on the GM's client");
                await expectPlayerEffects(token, maskTag(id), 1, "after the GM applied it");
                startEffectLog({ prefix: maskTag(id) });
                await canvas.draw();
                await kit.waitForScene(scene.id);
                const redrawn = await kit.drawnToken(token.id);
                await expectEffects(redrawn, maskTag(id), 1, "on the GM's client after its canvas reloaded");
                await kit.sleep(QUIET_PERIOD_MS);
                const shown = effectsTagged(redrawn, maskTag(id)).length;
                kit.check(shown === 1, `Expected the GM's client to show the effect once; it shows ${shown}. The GM's client recorded: ${kit.describe(readEffectLog())}`);
                await expectPlayerEffects(token, maskTag(id), 1, "after the GM's canvas reloaded");
            },
        },
        {
            name: "Sequencer: a copy of a token with an active Visage shows its effect once on each client",
            async run(token, { scene }) {
                requireModule(MODULES.sequencer);
                await connectPlayer(scene);
                const id = await saveVisage(token, 30, { effects: [visual()] });
                await kit.applyVisage(token, id);
                await expectEffects(token, maskTag(id), 1, "on the original token");
                const data = token.document.toObject();
                delete data._id;
                data.x += canvas.grid.size * 3;
                const [copyDoc] = await scene.createEmbeddedDocuments("Token", [data]);
                onCleanUp(() => scene.tokens.has(copyDoc.id) && copyDoc.delete());
                const copy = await kit.drawnToken(copyDoc.id);
                await expectEffects(copy, maskTag(id), 1, "on the copy, on the GM's client");
                await expectPlayerEffects(copy, maskTag(id), 1, "on the copy, on the player's client");
                await kit.sleep(QUIET_PERIOD_MS);
                kit.check(effectsTagged(copy, maskTag(id)).length === 1, `Expected the GM's client to show the copy's effect once; it shows ${effectsTagged(copy, maskTag(id)).length}.`);
                kit.check(effectsTagged(token, maskTag(id)).length === 1, `Expected the original token's effect to be unchanged; it shows ${effectsTagged(token, maskTag(id)).length}.`);
            },
        },

        {
            name: "Sequencer: when a player removes a Visage the GM applied, its effect ends on every client",
            async run(token, { scene }) {
                requireModule(MODULES.sequencer);
                await connectPlayer(scene);
                const player = await kit.runAsPlayer(() => game.user.id);
                const actor = game.actors.get(token.document.actorId);
                const owner = foundry.CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER;
                onCleanUp(() => actor.update({ [`ownership.-=${player}`]: null }));
                await actor.update({ [`ownership.${player}`]: owner });
                const id = await saveVisage(token, 33, { effects: [visual()] });
                await kit.applyVisage(token, id);
                await expectEffects(token, maskTag(id), 1, "on the GM's client");
                await expectPlayerEffects(token, maskTag(id), 1, "after the GM applied it");
                const removed = await kit.runAsPlayer(
                    async ({ tokenId, layerId }) => {
                        const playerToken = await globalThis.VisageTestKit.drawnToken(tokenId);
                        return globalThis.VisageTestKit.api().remove(playerToken.id, layerId);
                    },
                    { tokenId: token.id, layerId: id },
                );
                kit.check(removed === true, `Expected the player's remove to succeed; it returned ${kit.describe(removed)}.`);
                await expectEffects(token, maskTag(id), 0, "on the GM's client after the player removed it");
                await expectPlayerEffects(token, maskTag(id), 0, "after the player removed it");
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
            name: "Sound: a sound picked from a database path plays the same file for the player and after a canvas reload",
            async run(token, { scene }) {
                requireAudio();
                requireModule(MODULES.sequencer);
                await registerTestFiles();
                await connectPlayer(scene);
                const effect = sound({ path: `${TEST_DATABASE}.sounds` });
                const id = await saveVisage(token, 46, { effects: [effect] });
                await kit.applyVisage(token, id);
                const picked = layerEffect(token, id, effect.id)?.resolvedFile;
                kit.check([LOOP_SOUND, ONE_SHOT_SOUND].includes(picked), `Expected the layer to store one of the two test sounds; it stored ${kit.describe(picked)}.`);
                const other = picked === LOOP_SOUND ? ONE_SHOT_SOUND : LOOP_SOUND;

                await expectSoundPlaying(picked, "after applying");
                kit.check(playingSounds(other).length === 0, `Expected only the picked sound (${picked}) to play; ${other} is playing too.`);
                const heard = await playerHears(picked, true);
                kit.check(heard.playing, `Expected the player's client to play the picked sound, ${picked}.`);

                await canvas.draw();
                await kit.waitForScene(scene.id);
                await expectSoundPlaying(picked, "after the canvas reloads");
                kit.check(playingSounds(other).length === 0, `Expected only the picked sound (${picked}) to play after the canvas reloads; ${other} is playing too.`);
            },
        },
        {
            name: "Sound: the player hears a looping sound the GM applies",
            async run(token, { scene }) {
                requireAudio();
                await connectPlayer(scene);
                const id = await saveVisage(token, 14, { effects: [sound()] });
                await kit.applyVisage(token, id);
                await expectSoundPlaying(LOOP_SOUND, "on the GM's client");
                const heard = await playerHears(LOOP_SOUND, true);
                kit.check(heard.playing, "Expected the player's client to play the sound too.");
            },
        },
        {
            name: "Sound: the player's copy fades out and stops when the GM removes the layer",
            async run(token, { scene }) {
                requireAudio();
                await connectPlayer(scene);
                const id = await saveVisage(token, 31, { effects: [sound({ fadeOut: FADE_MS })] });
                await kit.applyVisage(token, id);
                kit.check((await playerHears(LOOP_SOUND, true)).playing, "Expected the player's client to play the sound.");
                await kit.removeVisage(token, id);
                await kit.sleep(FADE_MS / 3);
                kit.check((await playerHears(LOOP_SOUND, true, 0)).playing, "Expected the player's sound to still be fading out shortly after the GM removed the layer.");
                const after = await playerHears(LOOP_SOUND, false, FADE_MS + EFFECT_TIMEOUT_MS);
                kit.check(!after.playing, "Expected the player's sound to stop once its fade-out ended.");
            },
        },
        {
            name: "Sound: the player doesn't hear a sound on a token hidden from them",
            async run(token, { scene }) {
                requireAudio();
                await connectPlayer(scene);
                await token.document.update({ hidden: true });
                const id = await saveVisage(token, 32, { effects: [sound()] });
                await kit.applyVisage(token, id);
                await expectSoundPlaying(LOOP_SOUND, "on the GM's client");
                await kit.sleep(QUIET_PERIOD_MS);
                const heard = await playerHears(LOOP_SOUND, false, 0);
                kit.check(!heard.playing, "Expected the player not to hear a sound on a token hidden from them.");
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
