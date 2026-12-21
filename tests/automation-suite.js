/**
 * Visage automation suite.
 *
 * Runs inside a Foundry world as a Game Master, after tests/lib/browser-helpers.js and the system
 * profile. Each scenario saves Visages with automation rules onto the fixture actor (or as global
 * Visages), makes the rule's conditions true and false, and checks that Visage's automation engine
 * applies and removes them.
 *
 * It covers:
 * - status conditions (the profile's status id, and an Active Effect found by name), and a status
 *   condition's value test on the effect it matched (numbers, text, true/false and percentages; any
 *   matched effect passing; only passing effects giving `@effect.` values; ignored for a status that
 *   isn't applied; its "In words" sentence);
 * - attribute conditions: every number operator, numbers stored as text (and what isn't a number),
 *   percentages (with an explicit denominator path and with the `.value` to `.max` default), text
 *   and true/false values, and the profile's hit points;
 * - the shared path reading used by conditions and effect settings (the number rule, actor and
 *   effect paths, the largest value and the fallback);
 * - effect values read from game data: a radius read from the effect that triggered the Visage,
 *   the largest of several, a change of number resizing the running effect in place (with
 *   Sequencer active), a radius that appears or disappears starting or stopping the effect, the
 *   typed fallback, and a manual apply;
 * - events: combat, targeting, facing, elevation, global light, darkness, regions (including a
 *   region moved onto, created over or deleted from a token that doesn't move), time of day
 *   (including Visage's own calendar settings), weather and visibility (including a token hidden
 *   while the canvas is being drawn);
 * - combining conditions with AND and OR, disabled conditions, priority between Visages that trigger
 *   together, rapid changes, edits to an active automated Visage, switching an automation off,
 *   linked tokens and global Visages.
 *
 * Most attribute scenarios watch a value under `flags.world`, so they behave the same in every game
 * system; one scenario uses the system's real hit points.
 *
 * The automation engine only runs for the active GM, which is the user running the suites. Every
 * scenario's Visages are destroyed afterwards, and anything a scenario changes outside the test
 * scene (world time, Visage's calendar settings, combats, targets, the world actor) is put back.
 */
(() => {
    const kit = globalThis.VisageTestKit;
    if (!kit) throw new Error("Load tests/lib/browser-helpers.js before this suite.");
    const { MODULE_ID, SIZE } = kit;

    const BASE_SIZE = 1;
    const BASE_TEXTURE = "icons/svg/mystery-man.svg";
    const HIGH_PRIORITY_TEXTURE = "icons/svg/sun.svg";
    const LOW_PRIORITY_TEXTURE = "icons/svg/cowled.svg";

    /** What the automated overlays change: opacity only, so nothing interacts with size or system links. */
    const MARK_ALPHA = 0.5;

    /** Where the test auras keep their radius, the radius typed into the test Visage, and its image. */
    const AURA_RADIUS_FLAG = "flags.world.visageTestRadius";

    /** More values a test aura can hold, for status conditions' value tests. */
    const AURA_KIND_FLAG = "flags.world.visageTestKind";
    const AURA_LIT_FLAG = "flags.world.visageTestLit";
    const AURA_MAX_FLAG = "flags.world.visageTestRadiusMax";
    const TYPED_RADIUS = 5;
    const AURA_IMAGE = "icons/svg/aura.svg";
    const LOW_PRIORITY_ALPHA = 0.7;
    const HIGH_PRIORITY_ALPHA = 0.3;
    const EDITED_ALPHA = 0.2;

    const FIXTURE_ACTOR_NAME = "Visage Test Automation Actor";
    const FIXTURE_TOKEN_NAME = "Visage Test Automation Token";
    const FIXTURE_EFFECT_NAME = "Visage Test Rage";
    const FIXTURE_REGION_NAME = "Visage Test Region";

    /**
     * The engine waits 250ms after the last relevant change before it evaluates a token, then
     * applies or removes through Visage's per-token queue, so results are polled for longer than a
     * plain document update.
     */
    const AUTOMATION_TIMEOUT_MS = 5000;

    /** How long to wait before checking that the engine has not done something. */
    const QUIET_PERIOD_MS = 1000;

    /** How long a canvas.draw() call may take to start (the canvas stops being ready). */
    const REDRAW_START_TIMEOUT_MS = 2000;

    /** Values used by the attribute scenarios. */
    const THRESHOLD = 10;
    const ELEVATION_THRESHOLD = 10;
    const DARKNESS_THRESHOLD = 0.5;
    /** The maximum hit points the scenario asks for; a system that calculates its own maximum keeps its value. */
    const HIT_POINTS_MAX = 20;

    /** A facing range that wraps past 0°, which the engine treats as two ranges joined at north. */
    const FACING_RANGE = { startAngle: 315, endAngle: 44 };

    /** A time window that wraps past midnight. */
    const NIGHT_WINDOW = { startTime: "22:00", endTime: "04:00" };

    /** A calendar unlike Foundry's default, to show the time condition uses Visage's own settings. */
    const CUSTOM_CALENDAR = { hoursPerDay: 10, minutesPerHour: 100 };
    const CUSTOM_WINDOW = { startTime: "02:00", endTime: "04:00" };

    /** Where the scenarios put the region, well away from where fixture tokens are placed. */
    const REGION_RECT = { x: 1000, y: 0, width: 600, height: 1000 };
    const INSIDE_REGION = { x: 1200, y: 400 };

    /** Visage's calendar settings, changed and restored by the calendar scenario. */
    const CALENDAR_SETTINGS = ["hoursPerDay", "minutesPerHour"];

    /** The world flag that the system-neutral attribute scenarios watch and set. */
    const FLAG_ROOT = "flags.world.visageTest";

    /**
     * Fixed ids (Foundry ids are 16 letters or digits), so a rerun replaces rather than duplicates.
     * Each scenario uses its own, so no automation is left watching a later scenario's token.
     */
    const automationId = (n) => `VisageTestAuto${String(n).padStart(2, "0")}`;
    const GLOBAL_ID = "VisageTestAutoGl";

    const fixtures = kit.tokenSuiteFixtures({
        actorName: FIXTURE_ACTOR_NAME,
        prototypeToken: { name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), texture: { src: BASE_TEXTURE }, actorLink: false },
        baseToken: { name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), "texture.src": BASE_TEXTURE, rotation: 0, elevation: 0, hidden: false },
        visages: [],
    });

    // ======================================================================
    // Per-scenario bookkeeping
    // ======================================================================

    /** Visages saved by the running scenario, and how to undo what it changed outside the test scene. */
    const created = [];
    const restorers = [];

    const onCleanUp = (restore) => restorers.push(restore);

    /** Undoes the scenario's changes in reverse order, so later changes are undone before the ones they built on. */
    async function runRestorers() {
        while (restorers.length) {
            const restore = restorers.pop();
            await Promise.resolve(restore()).catch((error) => console.error(`${MODULE_ID} | automation clean-up failed`, error));
        }
    }

    async function destroyCreated() {
        while (created.length) {
            const { id, actor } = created.pop();
            await kit.api().Data.destroy(id, actor ?? null);
        }
    }

    const destroyGlobalLeftovers = () => kit.api().Data.destroy(GLOBAL_ID);

    async function beforeAll() {
        await destroyGlobalLeftovers();
        // Reach the engine now, so reading its record during a scenario adds no delay that could
        // hide a timing problem
        await automationEngine();
        return fixtures.beforeAll();
    }

    /**
     * The scenario's changes are undone while its token still exists (a target can only be released
     * on a token that is still there), then the token is deleted, then its Visages are destroyed.
     */
    async function afterEach(token, context) {
        await runRestorers();
        await fixtures.afterEach(token, context);
        await destroyCreated();
    }

    async function afterAll(context) {
        await runRestorers();
        await destroyCreated();
        await destroyGlobalLeftovers();
        await fixtures.afterAll(context);
    }

    // ======================================================================
    // Building automated Visages
    // ======================================================================

    /**
     * A Visage with an automation rule. Conditions get ids in order; anything not given uses the
     * defaults the Editor uses (apply on enter, remove on exit, priority 0, AND).
     */
    function automatedVisage(id, { label = `Test Automation ${id}`, mode = "overlay", changes = { alpha: MARK_ALPHA }, logic = "AND", priority = 0, conditions }) {
        return {
            id,
            label,
            mode,
            category: "Visage Tests",
            tags: [],
            changes,
            automation: {
                enabled: true,
                logic,
                onEnter: { action: "apply", priority },
                onExit: { action: "remove", priority: 0 },
                conditions: conditions.map((condition, index) => ({ id: `condition${index}`, disabled: false, ...condition })),
            },
        };
    }

    const worldActorOf = (token) => game.actors.get(token.document.actorId);

    /**
     * Saves Visages onto the token's world actor (an unlinked token sees its actor's Visages), and
     * records them for clean-up. Saving announces the change, and the engine re-reads its rules and
     * evaluates every watched token straight away.
     */
    async function automate(token, ...visages) {
        const actor = worldActorOf(token);
        for (const visage of visages) {
            created.push({ id: visage.id, actor });
            await kit.api().Data.save(visage, actor);
        }
    }

    // ----- Effect values read from game data -----

    /**
     * A Visage triggered by the fixture's named Active Effect, whose one visual effect is sized by a
     * radius read from that effect (or typed, as the fallback).
     */
    const radiusVisage = (id, { radius = TYPED_RADIUS, radiusPath = `@effect.${AURA_RADIUS_FLAG}` } = {}) =>
        automatedVisage(id, {
            changes: { alpha: MARK_ALPHA, effects: [{ id: "VisageTestAura01", type: "visual", label: "Test aura", path: AURA_IMAGE, sizeMode: "radius", radius, radiusPath, loop: true }] },
            conditions: [{ type: "status", operator: "active", statusId: null, customStatus: FIXTURE_EFFECT_NAME }],
        });

    /** The radius the applied layer stored for its aura effect (undefined while it isn't applied). */
    const storedRadius = (token, id) => (token.document.getFlag(MODULE_ID, "activeStack") ?? []).find((layer) => layer.id === id)?.changes?.effects?.[0]?.resolvedRadius;

    /**
     * The actor's aura effects as the engine sees them: every effect with the aura's name, whether
     * it is among the actor's applied effects (the list Visage matches against), and its radius.
     */
    const auraFacts = (token) => {
        const applied = new Set(Array.from(token.actor?.appliedEffects ?? []).map((effect) => effect.id));
        return Array.from(token.actor?.effects ?? [])
            .filter((effect) => effect.name === FIXTURE_EFFECT_NAME)
            .map((effect) => ({ id: effect.id, applied: applied.has(effect.id), disabled: effect.disabled, radius: foundry.utils.getProperty(effect, AURA_RADIUS_FLAG) }));
    };

    /**
     * The running Sequencer effects of a radius Visage's aura on this client: each one's Sequencer
     * id and the diameter Sequencer was given, in grid squares. Empty without Sequencer.
     */
    const auraEffects = (token, id) => {
        if (!game.modules.get("sequencer")?.active) return [];
        return Sequencer.EffectManager.getEffects({ object: token })
            .filter((effect) => (effect.data?.name ?? "").startsWith(`visage-mask-${id}|`))
            .map((effect) => ({ id: effect.id, width: effect.data?.size?.width ?? null }));
    };

    /** The aura's one running effect once it plays, or null without Sequencer (the scenario then checks stored values only). */
    async function runningAura(token, id) {
        if (!game.modules.get("sequencer")?.active) return null;
        await kit.expectEventually("the aura's effect to be playing", () => auraEffects(token, id).length === 1, () => ({ effects: auraEffects(token, id), stack: stackIds(token) }), {
            timeout: AUTOMATION_TIMEOUT_MS,
        });
        return auraEffects(token, id)[0];
    }

    /**
     * Waits until the same running effect (the same Sequencer id, so it wasn't ended and played
     * again) is `factor` times its earlier diameter. The art is the same file throughout, so the
     * diameter changes with the radius alone. Does nothing without Sequencer.
     */
    async function expectResizedInPlace(token, id, before, factor, when) {
        if (!before) return;
        const expected = before.width * factor;
        const resized = () => {
            const now = auraEffects(token, id);
            return now.length === 1 && now[0].id === before.id && Math.abs(now[0].width - expected) < 0.01;
        };
        await kit.expectEventually(`the same running effect to be ${expected} squares across ${when}`, resized, () => ({ before, now: auraEffects(token, id), stored: storedRadius(token, id) }), {
            timeout: AUTOMATION_TIMEOUT_MS,
        });
    }

    const expectStoredRadius = (token, id, expected, when) =>
        kit.expectEventually(`the stored radius to be ${expected} ${when}`, () => storedRadius(token, id) === expected, () => ({ stored: storedRadius(token, id), stack: stackIds(token), auras: auraFacts(token) }), {
            timeout: AUTOMATION_TIMEOUT_MS,
        });

    /**
     * Adds an aura (the fixture's named Active Effect) holding a radius, and any other values given
     * (by path), removed when the scenario ends.
     */
    async function addAura(token, radius, values = {}) {
        let effect;
        try {
            [effect] = await token.actor.createEmbeddedDocuments("ActiveEffect", [{ name: FIXTURE_EFFECT_NAME, img: AURA_IMAGE, [AURA_RADIUS_FLAG]: radius, ...values }]);
        } catch (error) {
            kit.skip(`The system does not allow Active Effects on this actor (${error.message}).`);
        }
        if (!effect) kit.skip("The system did not create the Active Effect.");
        onCleanUp(() => effect.delete().catch(() => {}));
        return effect;
    }

    /**
     * A status condition on the fixture's named Active Effect with a value test on that effect. The
     * test's path is inside the effect; anything not given is a number compared as it is.
     */
    const testedStatus = (test, operator = "active") => ({ type: "status", operator, statusId: null, customStatus: FIXTURE_EFFECT_NAME, test: { dataType: "number", mode: "absolute", ...test } });

    /** Skips a scenario that needs two effects of one name when the system keeps only one. */
    function requireTwoAuras(token) {
        const auras = auraFacts(token);
        if (auras.filter((aura) => aura.applied).length < 2) kit.skip(`The system keeps only one effect with the same name: ${kit.describe(auras)}.`);
    }

    async function automateGlobally(visage) {
        created.push({ id: visage.id, actor: null });
        await kit.api().Data.save(visage);
    }

    // ----- Conditions -----

    const statusCondition = (operator = "active") => {
        const statusId = kit.profile().statusId;
        if (!statusId) kit.skip("The system profile has no status id.");
        return { type: "status", operator, statusId };
    };

    const flagCondition = (operator, value, extra = {}) => ({ type: "attribute", path: `${FLAG_ROOT}.value`, dataType: "number", mode: "absolute", operator, value, ...extra });

    const eventCondition = (eventId, extra = {}) => ({ type: "event", eventId, operator: "active", ...extra });

    // ======================================================================
    // The automation engine's own record of a token, for failure messages
    // ======================================================================

    /**
     * The running engine and the data paths module, imported through kit.importModuleFile, which
     * gives the copy the browser already loaded. An import of a second copy would give an idle
     * engine with an empty registry, so the engine is only trusted if the data file it is imported
     * beside returns the same VisageData class that the module publishes on globalThis.
     */
    const ENGINE_FILE = "src/core/visage-automation.js";
    const DATA_FILE = "src/data/visage-data.js";
    const DATA_PATHS_FILE = "src/core/visage-data-paths.js";

    let engine;

    /** The data paths module (the shared path reading and number rule). It holds no state. */
    async function dataPaths() {
        return (await kit.importModuleFile(DATA_PATHS_FILE)).VisageDataPaths;
    }

    /** The running engine, or null if it can't be reached for certain. */
    async function automationEngine() {
        if (engine !== undefined) return engine;
        engine = null;
        const { VisageData } = await kit.importModuleFile(DATA_FILE);
        if (VisageData !== globalThis.VisageData) return engine;
        engine = (await kit.importModuleFile(ENGINE_FILE)).VisageAutomation;
        return engine;
    }

    /**
     * Whether the engine is watching the token, how long ago it recorded the token being hidden or
     * shown, and whether the token's actor (its own copy, for an unlinked token) has any automated
     * Visage.
     */
    async function engineRecordOf(token) {
        await automationEngine();
        return engineRecordSync(token);
    }

    function engineRecordSync(token) {
        const running = engine;
        if (!running) return { engine: "not reachable" };
        // Read straight from the flags: VisageData's getters can write a repaired copy back, and a
        // write here would itself make the engine rebuild its list of watched tokens
        const stored = token.actor?.flags?.[MODULE_ID]?.alternateVisages ?? {};
        const automated = Object.values(stored).filter((v) => v?.automation?.enabled && !v.deleted);
        const actorRules = automated.map((v) => v.id);
        // How long ago each rule was saved, beside how long ago the engine last recorded the token
        // being hidden or shown: a visibility rule only fires for a change made after its save
        const msSinceRuleSaved = Object.fromEntries(automated.map((v) => [v.id, v.updated ? Date.now() - v.updated : null]));
        const registry = running._registry;
        const known = running._visibility?.get(token.id);
        const visibility = known ? { hidden: known.hidden, msSinceChange: known.changedAt ? Date.now() - known.changedAt : null } : null;
        const record = registry.get(token.id);
        if (!record) return { watched: false, watchedTokens: registry.size, actorRules, msSinceRuleSaved, visibility };
        return { watched: true, rules: record.visages.length, actorRules, msSinceRuleSaved, hidden: token.document.hidden, visibility };
    }

    /**
     * Records, until the scenario ends, every time the running engine rebuilds its list of watched
     * tokens: when (ms since recording started), the first lines of the call path that asked for
     * it, whether the canvas was ready and the token placed, the token's own automated Visages read
     * straight from its flags, whether the engine watched the token and how many tokens it watched
     * afterwards, and any error the rebuild threw. The rebuild clears the list before refilling it,
     * so an error part way through leaves it empty or part-built, and Foundry's hook runner only
     * logs such an error to the console.
     *
     * Actor flag updates, Visage data changes and the token's visibility changes are recorded too,
     * so the order can be read. These hooks were registered after the engine's own, so each is
     * recorded after the engine has handled it.
     *
     * The rebuild is wrapped on the running engine (its own calls go through `this.buildRegistry`,
     * so the wrapper sees them all) and the original is put back when the scenario ends.
     * @returns {Promise<() => Object[]>} Reads the record.
     */
    async function startRegistryLog(token) {
        const running = await automationEngine();
        const log = [];
        if (!running) return () => log;

        const started = performance.now();
        const ms = () => Math.round(performance.now() - started);
        const callPath = () =>
            (new Error().stack ?? "")
                .split("\n")
                .slice(3, 9)
                .map((line) => line.trim());
        const ownRules = () =>
            Object.values(token.actor?.flags?.[MODULE_ID]?.alternateVisages ?? {})
                .filter((v) => v?.automation?.enabled && !v.deleted)
                .map((v) => v.id);

        const original = running.buildRegistry;
        running.buildRegistry = function (...args) {
            const entry = { event: "rebuild", ms: ms(), calledFrom: callPath(), canvasReady: canvas.ready, tokenPlaced: Boolean(canvas.tokens.get(token.id)), ownRules: ownRules() };
            try {
                return original.apply(this, args);
            } catch (error) {
                entry.error = String(error?.stack ?? error)
                    .split("\n")
                    .slice(0, 4)
                    .join(" | ");
                throw error;
            } finally {
                entry.watchedAfter = running._registry.has(token.id);
                entry.watchedTokens = running._registry.size;
                log.push(entry);
            }
        };

        const hooks = [
            [
                "updateActor",
                Hooks.on("updateActor", (actor, changes) => {
                    if (foundry.utils.hasProperty(changes, `flags.${MODULE_ID}`)) log.push({ event: "actor flags updated", ms: ms(), tokenActor: actor.isToken, ownRules: ownRules() });
                }),
            ],
            [
                "updateToken",
                Hooks.on("updateToken", (doc, changes) => {
                    if (doc.id !== token.id) return;
                    const stackChanged = foundry.utils.hasProperty(changes, `flags.${MODULE_ID}.activeStack`);
                    if (!("hidden" in changes || "delta" in changes || stackChanged)) return;
                    const known = running._visibility?.get(token.id);
                    log.push({
                        event: "token updated",
                        ms: ms(),
                        keys: Object.keys(changes),
                        hidden: "hidden" in changes ? changes.hidden : undefined,
                        stack: stackChanged ? (doc.getFlag(MODULE_ID, "activeStack") ?? []).map((layer) => layer.id) : undefined,
                        watched: running._registry.has(token.id),
                        engineVisibility: known ? { hidden: known.hidden, msSinceChange: known.changedAt ? Date.now() - known.changedAt : null } : null,
                    });
                }),
            ],
            ["visageDataChanged", Hooks.on("visageDataChanged", () => log.push({ event: "visage data changed", ms: ms() }))],
        ];

        onCleanUp(() => {
            running.buildRegistry = original;
            for (const [hook, id] of hooks) Hooks.off(hook, id);
        });
        return () => log;
    }

    /** What the global light condition reads from the scene the canvas shows. */
    function globalLightOf(scene) {
        const env = canvas.scene?.environment;
        return {
            shown: { enabled: env?.globalLight?.enabled, darkness: env?.darknessLevel, range: env?.globalLight?.darkness },
            saved: { enabled: scene._source.environment?.globalLight?.enabled, darkness: scene._source.environment?.darknessLevel },
        };
    }

    // ======================================================================
    // Checks
    // ======================================================================

    const stackIds = (token) => (token.document.getFlag(MODULE_ID, "activeStack") ?? []).map((layer) => layer.id);

    const isApplied = (token, id) => kit.api().isActive(token.id, id);

    const expectApplied = (token, id, when) =>
        kit.expectEventually(`${id} to be applied ${when}`, () => isApplied(token, id), () => ({ stack: stackIds(token) }), { timeout: AUTOMATION_TIMEOUT_MS });

    const expectRemoved = (token, id, when) =>
        kit.expectEventually(`${id} to be removed ${when}`, () => !isApplied(token, id), () => ({ stack: stackIds(token) }), { timeout: AUTOMATION_TIMEOUT_MS });

    /** Opacity changes are animated, so the token's opacity passes through other values on the way. */
    const expectAlpha = (token, alpha) =>
        kit.expectEventually(`the token's opacity to be ${alpha}`, () => kit.closeTo(token.document.alpha, alpha), () => token.document.alpha, { timeout: AUTOMATION_TIMEOUT_MS });

    /** @param {() => Object} [details] - Extra facts for the failure message. */
    async function expectNotApplied(token, id, when, details = () => ({})) {
        await kit.sleep(QUIET_PERIOD_MS);
        kit.check(!isApplied(token, id), `Expected ${id} not to be applied ${when}; observed ${kit.describe({ stack: stackIds(token), ...details() })}`);
    }

    async function expectStillApplied(token, id, when) {
        await kit.sleep(QUIET_PERIOD_MS);
        kit.check(isApplied(token, id), `Expected ${id} to stay applied ${when}; observed ${kit.describe({ stack: stackIds(token) })}`);
    }

    // ======================================================================
    // Changing the game state
    // ======================================================================

    async function setStatus(actor, active) {
        await actor.toggleStatusEffect(kit.profile().statusId, { active });
    }

    /** Sets the watched world flag on the token's actor (its own copy, for an unlinked token). */
    const setFlag = (token, values) => token.actor.update({ [FLAG_ROOT]: values });

    const updateToken = (token, changes) => token.document.update(changes, { animate: false });

    async function moveTo(token, position) {
        await updateToken(token, position);
        await kit.expectEventually(`the token to reach ${kit.describe(position)}`, () => token.document.x === position.x && token.document.y === position.y, () => kit.positionOf(token.document));
    }

    /** Changes the test scene's environment; the test scene is removed after the suite, so nothing outside it changes. */
    const updateScene = (scene, changes) => scene.update(changes);

    /**
     * Foundry keeps a scene's weather on the scene itself; the field is looked up on the scene's
     * data so the test follows Foundry if the field moves into the scene's environment.
     */
    function weatherChange(scene, weatherId) {
        if (Object.hasOwn(scene._source, "weather")) return { weather: weatherId };
        return { "environment.weather": weatherId };
    }

    function testWeatherId() {
        const ids = Object.keys(CONFIG.weatherEffects ?? {});
        return ids.includes("rain") ? "rain" : (ids[0] ?? null);
    }

    // ----- World time -----

    const secondsPerDay = ({ hoursPerDay, minutesPerHour }) => hoursPerDay * minutesPerHour * 60;

    const positiveModulo = (value, divisor) => ((value % divisor) + divisor) % divisor;

    const calendarSettings = () => Object.fromEntries(CALENDAR_SETTINGS.map((key) => [key, game.settings.get(MODULE_ID, key)]));

    async function setWorldTime(worldTime) {
        if (typeof game.time.set === "function") await game.time.set(worldTime);
        else await game.time.advance(worldTime - game.time.worldTime);
        await kit.expectEventually(`the world time to be ${worldTime}`, () => game.time.worldTime === worldTime, () => game.time.worldTime);
    }

    /** Moves world time to the given time of day (in the given calendar), on the current day. */
    async function setTimeOfDay(hours, minutes, calendar = calendarSettings()) {
        const now = game.time.worldTime;
        const dayStart = now - positiveModulo(now, secondsPerDay(calendar));
        await setWorldTime(dayStart + (hours * calendar.minutesPerHour + minutes) * 60);
    }

    /** Records the world time now, and puts it back when the scenario ends. */
    function restoreWorldTimeAfterwards() {
        const original = game.time.worldTime;
        onCleanUp(() => setWorldTime(original));
    }

    // ----- Combat and targets -----

    async function startCombatWith(scene, token) {
        const combat = await CONFIG.Combat.documentClass.create({ scene: scene.id });
        onCleanUp(() => game.combats.has(combat.id) && combat.delete());
        await combat.createEmbeddedDocuments("Combatant", [{ tokenId: token.id, sceneId: scene.id, actorId: token.document.actorId }]);
        await combat.startCombat();
        return combat;
    }

    function setTarget(token, targeted) {
        if (targeted) onCleanUp(() => token.setTarget(false, { releaseOthers: false }));
        token.setTarget(targeted, { releaseOthers: true, groupSelection: false });
    }

    // ----- Regions -----

    const rectangle = (rect) => ({ type: "rectangle", ...rect, rotation: 0, hole: false });

    async function createRegion(scene, rect = REGION_RECT) {
        const [region] = await scene.createEmbeddedDocuments("Region", [
            {
                name: FIXTURE_REGION_NAME,
                shapes: [rectangle(rect)],
            },
        ]);
        onCleanUp(() => scene.regions.has(region.id) && region.delete());
        return region;
    }

    /** A rectangle a grid square wider than the token on every side, so it covers the whole token. */
    function around(token, scene) {
        const size = scene.grid.size;
        return { x: token.document.x - size, y: token.document.y - size, width: (token.document.width + 2) * size, height: (token.document.height + 2) * size };
    }

    // ======================================================================
    // Scenario builders
    // ======================================================================

    /**
     * An attribute operator scenario: the Visage applies when the flag is set to a value that meets
     * the condition, and is removed when it's set to one that doesn't.
     */
    const operatorScenario = (n, operator, metValue, unmetValue) => ({
        name: `Attribute "${operator}" ${THRESHOLD}: applies at ${metValue} and is removed at ${unmetValue}`,
        async run(token) {
            const id = automationId(n);
            await setFlag(token, { value: unmetValue });
            await automate(token, automatedVisage(id, { conditions: [flagCondition(operator, THRESHOLD)] }));
            await expectNotApplied(token, id, `while the value is ${unmetValue}`);
            await setFlag(token, { value: metValue });
            await expectApplied(token, id, `when the value is ${metValue}`);
            await setFlag(token, { value: unmetValue });
            await expectRemoved(token, id, `when the value is ${unmetValue}`);
        },
    });

    /** AND and OR over a status condition and an elevation condition (actor data and token data). */
    const statusAndElevation = (operator = "active") => [statusCondition(operator), eventCondition("elevation", { operator: "gte", value: ELEVATION_THRESHOLD })];

    /** Hides the token, as the GM does from the Token HUD. */
    const setHidden = (token, hidden) => updateToken(token, { hidden });

    // ======================================================================
    // Scenarios
    // ======================================================================

    const SCENARIOS = [
        // ----- Status -----
        {
            name: "Status active: applies when the status is added and is removed when it's taken off",
            async run(token) {
                const id = automationId(1);
                await automate(token, automatedVisage(id, { conditions: [statusCondition()] }));
                await expectNotApplied(token, id, "before the status is added");
                await setStatus(token.actor, true);
                await expectApplied(token, id, "when the status is added");
                await expectAlpha(token, MARK_ALPHA);
                await setStatus(token.actor, false);
                await expectRemoved(token, id, "when the status is taken off");
            },
        },
        {
            name: "Status inactive: applies while the status is missing and is removed when it's added",
            async run(token) {
                const id = automationId(2);
                await automate(token, automatedVisage(id, { conditions: [statusCondition("inactive")] }));
                await expectApplied(token, id, "as soon as it's saved, as the status is missing");
                await setStatus(token.actor, true);
                await expectRemoved(token, id, "when the status is added");
                await setStatus(token.actor, false);
                await expectApplied(token, id, "when the status is taken off again");
            },
        },
        {
            name: "Status by Active Effect name: applies while an effect with that name is on the actor",
            async run(token) {
                const id = automationId(3);
                await automate(token, automatedVisage(id, { conditions: [{ type: "status", operator: "active", statusId: null, customStatus: FIXTURE_EFFECT_NAME }] }));
                let effect;
                try {
                    [effect] = await token.actor.createEmbeddedDocuments("ActiveEffect", [{ name: FIXTURE_EFFECT_NAME, img: "icons/svg/fire.svg" }]);
                } catch (error) {
                    kit.skip(`The system does not allow Active Effects on this actor (${error.message}).`);
                }
                if (!effect) kit.skip("The system did not create the Active Effect.");
                await expectApplied(token, id, "when the effect is added");
                await effect.delete();
                await expectRemoved(token, id, "when the effect is deleted");
            },
        },
        {
            name: "Linked tokens: a status on the actor applies the Visage to every token of that actor",
            linked: true,
            async run(token, { scene }) {
                const id = automationId(4);
                const actor = worldActorOf(token);
                onCleanUp(() => setStatus(actor, false));
                const second = await kit.createToken(scene, actor, { linked: true, base: { name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), x: 600, y: 200 } });
                onCleanUp(() => kit.deleteToken(scene, second));
                await automate(token, automatedVisage(id, { conditions: [statusCondition()] }));
                await setStatus(actor, true);
                await expectApplied(token, id, "to the first token when the actor gets the status");
                await expectApplied(second, id, "to the second token when the actor gets the status");
                await setStatus(actor, false);
                await expectRemoved(token, id, "from the first token");
                await expectRemoved(second, id, "from the second token");
            },
        },

        // ----- Attributes -----
        operatorScenario(5, "lt", THRESHOLD - 1, THRESHOLD),
        operatorScenario(6, "lte", THRESHOLD, THRESHOLD + 1),
        operatorScenario(7, "eq", THRESHOLD, THRESHOLD + 1),
        operatorScenario(8, "neq", THRESHOLD + 1, THRESHOLD),
        operatorScenario(9, "gte", THRESHOLD, THRESHOLD - 1),
        operatorScenario(10, "gt", THRESHOLD + 1, THRESHOLD),
        {
            name: "Attribute number: text that is a number counts as that number",
            async run(token) {
                // Flags have no data model, so a number can be stored as text
                const id = automationId(46);
                await setFlag(token, { value: "5" });
                await automate(token, automatedVisage(id, { conditions: [flagCondition("gte", THRESHOLD)] }));
                await expectNotApplied(token, id, `while the value is the text "5"`);
                await setFlag(token, { value: ` ${THRESHOLD} ` });
                await expectApplied(token, id, `when the value is the text " ${THRESHOLD} "`);
            },
        },
        {
            name: "Attribute number: blank text and true or false are not numbers",
            async run(token) {
                const id = automationId(47);
                await setFlag(token, { value: 5 });
                await automate(token, automatedVisage(id, { conditions: [flagCondition("eq", 0)] }));
                await setFlag(token, { value: "" });
                await expectNotApplied(token, id, "while the value is blank text (it isn't 0)");
                await setFlag(token, { value: false });
                await expectNotApplied(token, id, "while the value is false (it isn't 0)");
                await setFlag(token, { value: "0" });
                await expectApplied(token, id, `when the value is the text "0"`);
            },
        },
        {
            name: "Data paths: the number rule, actor and effect paths, the largest value and the fallback",
            noToken: true,
            async run() {
                const paths = await dataPaths();
                const check = (label, actual, expected) => kit.check(Object.is(actual, expected), `Expected ${label} to be ${kit.describe(expected)}; it was ${kit.describe(actual)}.`);

                for (const [raw, expected] of [[15, 15], [-2.5, -2.5], ["15", 15], [" 2.5 ", 2.5], ["1e3", 1000], ["", null], ["  ", null], ["15ft", null], [true, null], [false, null], [null, null], [Number.NaN, null], [Infinity, null], [[1], null]]) {
                    check(`toNumber(${kit.describe(raw)})`, paths.toNumber(raw), expected);
                }

                const actor = { system: { level: 7 }, flags: { world: { text: "12" } } };
                const effects = [{ flags: { test: { radius: 10 } } }, { flags: { test: { radius: "25" } } }, { flags: {} }];
                check("a path with no prefix", paths.read("system.level", { actor }), 7);
                check("an @actor path", paths.read("@actor.flags.world.text", { actor }), "12");
                check("the largest of the matched effects' values", paths.resolveNumber({ value: 5, path: "@effect.flags.test.radius" }, { actor, effects }).number, 25);
                check("a path that gives nothing", paths.resolveNumber({ value: 5, path: "@effect.flags.test.missing" }, { actor, effects }).source, "value");
                check("a path that gives text", paths.resolveNumber({ value: 5, path: "@actor.system.name" }, { actor: { system: { name: "Aldric" } } }).number, 5);
                check("neither a path nor a value", paths.resolveNumber({ value: "", path: "" }, { actor }).source, "none");

                const listed = paths.listFields({ system: { a: 1, b: "2", c: "two", d: true } }, { type: "number" }).map((field) => `${field.path}=${field.value}`);
                check("the numbers listed", listed.join(","), "system.a=1,system.b=2");
            },
        },
        {
            name: "Attribute percentage with a denominator path: applies below half and is removed above it",
            async run(token) {
                const id = automationId(11);
                await setFlag(token, { value: 8, total: 10 });
                await automate(token, automatedVisage(id, { conditions: [flagCondition("lt", 50, { mode: "percent", denominatorPath: `${FLAG_ROOT}.total` })] }));
                await expectNotApplied(token, id, "at 80%");
                await setFlag(token, { value: 3 });
                await expectApplied(token, id, "at 30%");
                await setFlag(token, { value: 6 });
                await expectRemoved(token, id, "at 60%");
            },
        },
        {
            name: "Attribute percentage without a denominator path: uses the .max next to the .value",
            async run(token) {
                const id = automationId(12);
                await setFlag(token, { value: 8, max: 10 });
                await automate(token, automatedVisage(id, { conditions: [flagCondition("lte", 50, { mode: "percent" })] }));
                await expectNotApplied(token, id, "at 80%");
                await setFlag(token, { value: 5 });
                await expectApplied(token, id, "at 50%");
                await setFlag(token, { value: 9 });
                await expectRemoved(token, id, "at 90%");
            },
        },
        {
            name: "Attribute text: matches regardless of case, and 'includes' matches part of the text",
            async run(token) {
                const exactId = automationId(13);
                const partId = automationId(14);
                const textCondition = (operator, value) => ({ type: "attribute", path: `${FLAG_ROOT}.text`, dataType: "string", operator, value });
                await setFlag(token, { text: "calm" });
                await automate(token, automatedVisage(exactId, { conditions: [textCondition("eq", "Raging")] }), automatedVisage(partId, { conditions: [textCondition("includes", "rag")] }));
                await setFlag(token, { text: "raging" });
                await expectApplied(token, exactId, "when the text is 'raging'");
                await expectApplied(token, partId, "when the text includes 'rag'");
                await setFlag(token, { text: "calm" });
                await expectRemoved(token, exactId, "when the text is 'calm'");
                await expectRemoved(token, partId, "when the text is 'calm'");
            },
        },
        {
            name: "Attribute true/false: applies while the value is true",
            async run(token) {
                const id = automationId(15);
                await setFlag(token, { enabled: false });
                await automate(token, automatedVisage(id, { conditions: [{ type: "attribute", path: `${FLAG_ROOT}.enabled`, dataType: "boolean", operator: "eq", value: "true" }] }));
                await expectNotApplied(token, id, "while the value is false");
                await setFlag(token, { enabled: true });
                await expectApplied(token, id, "when the value is true");
                await setFlag(token, { enabled: false });
                await expectRemoved(token, id, "when the value is false again");
            },
        },
        {
            name: "Attribute on a linked token: a change to the actor applies the Visage",
            linked: true,
            async run(token) {
                const id = automationId(16);
                const actor = worldActorOf(token);
                onCleanUp(() => actor.update({ "flags.world.-=visageTest": null }));
                await setFlag(token, { value: THRESHOLD + 1 });
                await automate(token, automatedVisage(id, { conditions: [flagCondition("lte", THRESHOLD)] }));
                await actor.update({ [`${FLAG_ROOT}.value`]: THRESHOLD });
                await expectApplied(token, id, "when the actor's value drops to the threshold");
                await actor.update({ [`${FLAG_ROOT}.value`]: THRESHOLD + 1 });
                await expectRemoved(token, id, "when the actor's value rises again");
            },
        },
        {
            name: "Hit points: a percentage of the system's hit points applies the Visage when the creature is bloodied",
            async run(token) {
                const id = automationId(17);
                const hitPoints = kit.profile().hitPoints;
                if (!hitPoints) kit.skip("The system profile has no hit point paths.");
                const read = (path) => Number(foundry.utils.getProperty(token.actor, path));
                // Some systems (RMU among them) calculate the maximum from the creature's other
                // statistics and ignore a direct change, so the scenario works from whatever
                // maximum the system settles on.
                await token.actor.update({ [hitPoints.max]: HIT_POINTS_MAX });
                const max = read(hitPoints.max);
                if (!(max > 0)) kit.skip(`The system reports no maximum hit points (read ${max}).`);
                const half = Math.floor(max / 2);
                const setHitPoints = async (value) => {
                    await token.actor.update({ [hitPoints.value]: value });
                    if (read(hitPoints.value) !== value) kit.skip(`The system did not keep the hit points set (set ${value} of ${max}, read ${read(hitPoints.value)}).`);
                };
                await setHitPoints(max);
                await automate(token, automatedVisage(id, { conditions: [{ type: "attribute", path: hitPoints.value, dataType: "number", mode: "percent", operator: "lte", value: 50 }] }));
                await expectNotApplied(token, id, `at full hit points (${max})`);
                await setHitPoints(half);
                await expectApplied(token, id, `at half hit points (${half} of ${max})`);
                await setHitPoints(max);
                await expectRemoved(token, id, "when healed");
            },
        },

        // ----- Events -----
        {
            name: "Combat: applies when combat with the token starts and is removed when it ends",
            async run(token, { scene }) {
                const id = automationId(18);
                await automate(token, automatedVisage(id, { conditions: [eventCondition("combat")] }));
                const combat = await startCombatWith(scene, token);
                await expectApplied(token, id, "when combat starts");
                await combat.delete();
                await expectRemoved(token, id, "when combat is deleted");
            },
        },
        {
            name: "Targeted: applies while the token is targeted",
            async run(token) {
                const id = automationId(19);
                await automate(token, automatedVisage(id, { conditions: [eventCondition("targeted")] }));
                setTarget(token, true);
                await expectApplied(token, id, "when the token is targeted");
                setTarget(token, false);
                await expectRemoved(token, id, "when the target is released");
            },
        },
        {
            name: "Facing: a range that wraps past 0° (315° to 44°) includes both ends",
            async run(token) {
                const id = automationId(20);
                await automate(token, automatedVisage(id, { conditions: [eventCondition("facing", FACING_RANGE)] }));
                await expectApplied(token, id, "at 0°");
                const steps = [
                    [90, false],
                    [350, true],
                    [200, false],
                    [44, true],
                    [45, false],
                    [315, true],
                    [314, false],
                ];
                for (const [rotation, inside] of steps) {
                    await updateToken(token, { rotation });
                    if (inside) await expectApplied(token, id, `at ${rotation}°`);
                    else await expectRemoved(token, id, `at ${rotation}°`);
                }
            },
        },
        {
            name: "Elevation: applies at or above the elevation and is removed below it",
            async run(token) {
                const id = automationId(21);
                await automate(token, automatedVisage(id, { conditions: [eventCondition("elevation", { operator: "gte", value: ELEVATION_THRESHOLD })] }));
                await expectNotApplied(token, id, "at elevation 0");
                await updateToken(token, { elevation: ELEVATION_THRESHOLD });
                await expectApplied(token, id, `at elevation ${ELEVATION_THRESHOLD}`);
                await updateToken(token, { elevation: ELEVATION_THRESHOLD / 2 });
                await expectRemoved(token, id, `at elevation ${ELEVATION_THRESHOLD / 2}`);
            },
        },
        {
            name: "Global light: applies while global light is on, and not when the darkness is outside its range",
            async run(token, { scene }) {
                const id = automationId(22);
                onCleanUp(() => updateScene(scene, { "environment.globalLight.enabled": true, "environment.globalLight.darkness.max": 1, "environment.darknessLevel": 0 }));
                await automate(token, automatedVisage(id, { conditions: [eventCondition("globalLight")] }));
                await expectApplied(token, id, "as soon as it's saved, as the test scene has global light");
                await updateScene(scene, { "environment.globalLight.enabled": false });
                await kit.sleep(QUIET_PERIOD_MS);
                if (canvas.scene.environment.globalLight.enabled) {
                    kit.skip(`The system keeps global light on itself (saved off, shown ${kit.describe(globalLightOf(scene).shown)}).`);
                }
                await kit.expectEventually(
                    `${id} to be removed when global light is switched off`,
                    () => !isApplied(token, id),
                    () => ({ stack: stackIds(token), globalLight: globalLightOf(scene) }),
                    { timeout: AUTOMATION_TIMEOUT_MS },
                );
                await updateScene(scene, { "environment.globalLight.darkness.max": DARKNESS_THRESHOLD, "environment.darknessLevel": 0.8 });
                await updateScene(scene, { "environment.globalLight.enabled": true });
                await expectNotApplied(token, id, "when global light is on but the darkness is above its range");
                await updateScene(scene, { "environment.darknessLevel": 0 });
                await expectApplied(token, id, "when the darkness falls back into global light's range");
            },
        },
        {
            name: "Darkness: applies at or above the darkness level and is removed below it",
            async run(token, { scene }) {
                const id = automationId(23);
                onCleanUp(() => updateScene(scene, { "environment.darknessLevel": 0 }));
                await automate(token, automatedVisage(id, { conditions: [eventCondition("darkness", { operator: "gte", value: DARKNESS_THRESHOLD })] }));
                await expectNotApplied(token, id, "at darkness 0");
                await updateScene(scene, { "environment.darknessLevel": 0.8 });
                await expectApplied(token, id, "at darkness 0.8");
                await updateScene(scene, { "environment.darknessLevel": 0.2 });
                await expectRemoved(token, id, "at darkness 0.2");
            },
        },
        {
            name: "Region: applies when the token enters the region (by id or by name) and is removed when it leaves",
            async run(token, { scene }) {
                const byIdVisage = automationId(24);
                const byNameVisage = automationId(25);
                const region = await createRegion(scene);
                const outside = kit.positionOf(token.document);
                await automate(
                    token,
                    automatedVisage(byIdVisage, { conditions: [eventCondition("region", { regionId: region.id })] }),
                    automatedVisage(byNameVisage, { conditions: [eventCondition("region", { regionId: FIXTURE_REGION_NAME })] }),
                );
                await expectNotApplied(token, byIdVisage, "outside the region");
                await moveTo(token, INSIDE_REGION);
                await expectApplied(token, byIdVisage, "inside the region (matched by id)");
                await expectApplied(token, byNameVisage, "inside the region (matched by name)");
                await moveTo(token, outside);
                await expectRemoved(token, byIdVisage, "after leaving the region");
                await expectRemoved(token, byNameVisage, "after leaving the region");
            },
        },
        {
            name: "Region: a region moved onto, created over or deleted from a token that doesn't move applies and removes the Visage",
            async run(token, { scene }) {
                const id = automationId(62);
                const region = await createRegion(scene);
                const start = kit.positionOf(token.document);
                await automate(token, automatedVisage(id, { conditions: [eventCondition("region", { regionId: FIXTURE_REGION_NAME })] }));
                await expectNotApplied(token, id, "while the region is elsewhere");

                await region.update({ shapes: [rectangle(around(token, scene))] });
                await expectApplied(token, id, "after the region was moved onto the token");
                await region.update({ shapes: [rectangle(REGION_RECT)] });
                await expectRemoved(token, id, "after the region was moved off the token");

                await region.delete();
                const covering = await createRegion(scene, around(token, scene));
                await expectApplied(token, id, "after a region was created over the token");
                await covering.delete();
                await expectRemoved(token, id, "after the region over the token was deleted");

                kit.check(kit.describe(kit.positionOf(token.document)) === kit.describe(start), `The token should not have moved; it is at ${kit.describe(kit.positionOf(token.document))}.`);
            },
        },
        {
            name: "Time of day: a window that wraps past midnight (22:00 to 04:00) includes its start and excludes its end",
            async run(token) {
                const id = automationId(26);
                restoreWorldTimeAfterwards();
                await setTimeOfDay(12, 0);
                await automate(token, automatedVisage(id, { conditions: [eventCondition("time", NIGHT_WINDOW)] }));
                await expectNotApplied(token, id, "at 12:00");
                const steps = [
                    [22, 0, true],
                    [12, 0, false],
                    [3, 59, true],
                    [4, 0, false],
                ];
                for (const [hours, minutes, inside] of steps) {
                    await setTimeOfDay(hours, minutes);
                    const when = `at ${hours}:${String(minutes).padStart(2, "0")}`;
                    if (inside) await expectApplied(token, id, when);
                    else await expectRemoved(token, id, when);
                }
            },
        },
        {
            name: "Time of day: uses Visage's hours per day and minutes per hour settings",
            async run(token) {
                const id = automationId(27);
                const original = calendarSettings();
                restoreWorldTimeAfterwards();
                onCleanUp(async () => {
                    for (const key of CALENDAR_SETTINGS) await game.settings.set(MODULE_ID, key, original[key]);
                });
                for (const key of CALENDAR_SETTINGS) await game.settings.set(MODULE_ID, key, CUSTOM_CALENDAR[key]);
                // In this calendar 03:00 is 18,000 seconds into the day. In a 24-hour, 60-minute day
                // that is 05:00, outside the window, so the Visage only applies if the settings are used.
                await setTimeOfDay(5, 0, CUSTOM_CALENDAR);
                await automate(token, automatedVisage(id, { conditions: [eventCondition("time", CUSTOM_WINDOW)] }));
                await expectNotApplied(token, id, "at 05:00 in a 10-hour day");
                await setTimeOfDay(3, 0, CUSTOM_CALENDAR);
                await expectApplied(token, id, "at 03:00 in a 10-hour day");
                await setTimeOfDay(5, 0, CUSTOM_CALENDAR);
                await expectRemoved(token, id, "at 05:00 in a 10-hour day");
            },
        },
        {
            name: "Weather: applies while the scene has the weather and is removed when it clears",
            async run(token, { scene }) {
                const id = automationId(28);
                const weatherId = testWeatherId();
                if (!weatherId) kit.skip("No weather effects are defined.");
                onCleanUp(() => updateScene(scene, weatherChange(scene, "")));
                await automate(token, automatedVisage(id, { conditions: [eventCondition("weather", { weatherId })] }));
                await expectNotApplied(token, id, "with no weather");
                await updateScene(scene, weatherChange(scene, weatherId));
                await expectApplied(token, id, `when the weather is ${weatherId}`);
                await updateScene(scene, weatherChange(scene, ""));
                await expectRemoved(token, id, "when the weather clears");
            },
        },
        {
            name: "Visibility: applies when the token is hidden and is removed when it's shown",
            async run(token) {
                const id = automationId(29);
                const registryLog = await startRegistryLog(token);
                await automate(token, automatedVisage(id, { conditions: [eventCondition("visibility")] }));
                await expectNotApplied(token, id, "while the token is visible");
                const beforeHiding = await engineRecordOf(token);
                await setHidden(token, true);
                const afterHiding = await engineRecordOf(token);
                await kit.expectEventually(
                    `${id} to be applied when the token is hidden`,
                    () => isApplied(token, id),
                    () => ({ stack: stackIds(token), engineBeforeHiding: beforeHiding, engineAfterHiding: afterHiding, engineNow: engineRecordSync(token), registry: registryLog() }),
                    { timeout: AUTOMATION_TIMEOUT_MS },
                );
                await setHidden(token, false);
                await expectRemoved(token, id, "when the token is shown");
            },
        },
        {
            name: "Visibility: hiding a token straight after saving the rule applies the Visage",
            async run(token) {
                const id = automationId(42);
                const registryLog = await startRegistryLog(token);
                await automate(token, automatedVisage(id, { conditions: [eventCondition("visibility")] }));
                const beforeHiding = await engineRecordOf(token);
                await setHidden(token, true);
                const afterHiding = await engineRecordOf(token);
                await kit.expectEventually(
                    `${id} to be applied when the token is hidden`,
                    () => isApplied(token, id),
                    () => ({ stack: stackIds(token), engineBeforeHiding: beforeHiding, engineAfterHiding: afterHiding, engineNow: engineRecordSync(token), registry: registryLog() }),
                    { timeout: AUTOMATION_TIMEOUT_MS },
                );
            },
        },
        {
            name: "Visibility: a token hidden while the canvas is being drawn applies the Visage once it's drawn",
            async run(token) {
                // The engine watches no tokens while the canvas is being drawn (its list is rebuilt
                // on canvasReady), so it has to learn afterwards that the token was hidden in that
                // time, rather than take it to have been hidden all along. The rule is saved during
                // the draw too: a save rebuilds the list, and a rebuild while the canvas isn't ready
                // leaves it empty.
                const id = automationId(45);
                const redraw = canvas.draw();
                await kit.expectEventually("the canvas to start drawing", () => !canvas.ready, () => ({ ready: canvas.ready }), { timeout: REDRAW_START_TIMEOUT_MS });
                await automate(token, automatedVisage(id, { conditions: [eventCondition("visibility")] }));
                await setHidden(token, true);
                kit.check(!canvas.ready, "Expected to hide the token before the canvas finished drawing, but it had already finished, so this run checked nothing.");
                await redraw;
                const redrawn = await kit.drawnToken(token.id);
                await expectApplied(redrawn, id, "after the canvas is drawn");
                await setHidden(redrawn, false);
                await expectRemoved(redrawn, id, "when the token is shown");
            },
        },
        {
            name: "Visibility: a token that was already hidden is not changed until it's hidden again",
            async run(token) {
                // The engine only reacts to the token being hidden, not to it being hidden already,
                // so saving the rule doesn't change every hidden token on the scene at once.
                const id = automationId(30);
                const registryLog = await startRegistryLog(token);
                await setHidden(token, true);
                await automate(token, automatedVisage(id, { conditions: [eventCondition("visibility")] }));
                await expectNotApplied(token, id, "to a token that was hidden before the rule was saved", () => ({ engineNow: engineRecordSync(token), registry: registryLog() }));
                await setHidden(token, false);
                await setHidden(token, true);
                await expectApplied(token, id, "when the token is hidden again");
            },
        },

        // ----- Effect values read from game data -----
        {
            name: "Effect values: the radius is read from the effect that triggered the Visage",
            async run(token) {
                const id = automationId(48);
                await automate(token, radiusVisage(id));
                await addAura(token, 15);
                await expectApplied(token, id, "when the aura is added");
                await expectStoredRadius(token, id, 15, "from the aura");
            },
        },
        {
            name: "Effect values: with several matching effects the largest is used, and the next takes over in place when it ends",
            async run(token) {
                const id = automationId(49);
                await automate(token, radiusVisage(id));
                await addAura(token, 15);
                const larger = await addAura(token, 25);
                // A system may keep only one effect of a name (RMU allows an aura once), which this
                // scenario then can't test
                const auras = auraFacts(token);
                if (auras.filter((aura) => aura.applied).length < 2) kit.skip(`The system keeps only one effect with the same name: ${kit.describe(auras)}.`);
                await expectStoredRadius(token, id, 25, "with auras of 15 and 25");
                const before = await runningAura(token, id);
                await larger.delete();
                await expectStoredRadius(token, id, 15, "once the larger aura has ended");
                await expectResizedInPlace(token, id, before, 15 / 25, "once the larger aura has ended");
                kit.check(isApplied(token, id), "Expected the Visage to stay applied while the smaller aura remains.");
            },
        },
        {
            name: "Effect values: changing the effect's value resizes the running effect in place",
            async run(token) {
                const id = automationId(50);
                await automate(token, radiusVisage(id));
                const aura = await addAura(token, 15);
                await expectStoredRadius(token, id, 15, "from the aura");
                const before = await runningAura(token, id);
                await aura.update({ [AURA_RADIUS_FLAG]: "20" });
                await expectStoredRadius(token, id, 20, "after the aura's radius changes to the text \"20\"");
                await expectResizedInPlace(token, id, before, 20 / 15, "after the aura's radius changes");
            },
        },
        {
            name: "Effect values: an effect that gains a radius starts, and one that loses it stops, while the Visage stays applied",
            async run(token) {
                const id = automationId(61);
                const hasSequencer = Boolean(game.modules.get("sequencer")?.active);
                await automate(token, radiusVisage(id, { radius: null }));
                const aura = await addAura(token, "none");
                await expectApplied(token, id, "when the aura is added");
                await expectStoredRadius(token, id, null, "while the aura's radius isn't a number");
                kit.check(auraEffects(token, id).length === 0, `Expected no running effect without a radius; observed ${kit.describe(auraEffects(token, id))}.`);

                await aura.update({ [AURA_RADIUS_FLAG]: 20 });
                await expectStoredRadius(token, id, 20, "once the aura has a radius");
                if (hasSequencer) await runningAura(token, id);

                await aura.update({ [AURA_RADIUS_FLAG]: "none" });
                await expectStoredRadius(token, id, null, "once the aura's radius is no longer a number");
                if (hasSequencer) {
                    await kit.expectEventually("the effect to stop", () => auraEffects(token, id).length === 0, () => auraEffects(token, id), { timeout: AUTOMATION_TIMEOUT_MS });
                }
                kit.check(isApplied(token, id), "Expected the Visage to stay applied while the aura remains.");
            },
        },
        {
            name: "Effect values: without a usable value the typed radius is used, and with neither none is stored",
            async run(token) {
                const typed = automationId(51);
                const neither = automationId(52);
                await automate(token, radiusVisage(typed), radiusVisage(neither, { radius: null }));
                await addAura(token, "wide");
                await expectStoredRadius(token, typed, TYPED_RADIUS, "when the aura's radius is text that isn't a number");
                await expectApplied(token, neither, "when the aura is added");
                kit.check(storedRadius(token, neither) === null, `Expected no radius for a Visage with neither a usable path nor a typed radius; stored ${kit.describe(storedRadius(token, neither))}.`);
            },
        },
        {
            name: "Effect values: applied by hand, an effect path finds nothing and the typed radius is used",
            async run(token) {
                const id = automationId(53);
                // Saved with its automation off, so only the manual apply puts it on the token
                const visage = radiusVisage(id);
                visage.automation.enabled = false;
                await automate(token, visage);
                await addAura(token, 15);
                await kit.applyVisage(token, id);
                await expectStoredRadius(token, id, TYPED_RADIUS, "when applied by hand");
            },
        },

        // ----- A status condition's value test -----
        {
            name: "Status value test: applies only while the matched effect's value passes, and follows a change to it",
            async run(token) {
                const id = automationId(54);
                await automate(token, automatedVisage(id, { conditions: [testedStatus({ path: AURA_RADIUS_FLAG, operator: "gte", value: 20 })] }));
                const aura = await addAura(token, 15);
                await expectNotApplied(token, id, "while the aura's value (15) is below 20", () => ({ auras: auraFacts(token) }));
                await aura.update({ [AURA_RADIUS_FLAG]: 25 });
                await expectApplied(token, id, "when the aura's value rises to 25");
                await aura.update({ [AURA_RADIUS_FLAG]: 10 });
                await expectRemoved(token, id, "when the aura's value falls to 10");
            },
        },
        {
            name: "Status value test: met when any matched effect passes, and only passing effects give @effect values",
            async run(token) {
                const id = automationId(55);
                const visage = radiusVisage(id);
                visage.automation.conditions = [{ id: "condition0", disabled: false, ...testedStatus({ path: AURA_RADIUS_FLAG, operator: "lte", value: 20 }) }];
                await automate(token, visage);
                await addAura(token, 25);
                await expectNotApplied(token, id, "with only an aura of 25, which fails the test", () => ({ auras: auraFacts(token) }));
                await addAura(token, 15);
                requireTwoAuras(token);
                await expectApplied(token, id, "when a second aura, of 15, passes the test");
                await expectStoredRadius(token, id, 15, "from the aura that passes the test, not the larger one that doesn't");
            },
        },
        {
            name: "Status value test: text, true/false and percentage tests read the matched effect, with or without an @effect prefix",
            async run(token) {
                const text = automationId(56);
                const flag = automationId(57);
                const percent = automationId(58);
                const prefixed = automationId(59);
                await automate(
                    token,
                    automatedVisage(text, { conditions: [testedStatus({ path: AURA_KIND_FLAG, dataType: "string", operator: "includes", value: "FIRE" })] }),
                    automatedVisage(flag, { conditions: [testedStatus({ path: AURA_LIT_FLAG, dataType: "boolean", operator: "eq", value: true })] }),
                    automatedVisage(percent, { conditions: [testedStatus({ path: AURA_RADIUS_FLAG, operator: "gte", value: 50, mode: "percent", denominatorPath: AURA_MAX_FLAG })] }),
                    automatedVisage(prefixed, { conditions: [testedStatus({ path: `@effect.${AURA_RADIUS_FLAG}`, operator: "eq", value: 15 })] }),
                );

                // "Wildfire" contains "fire" (case ignored), lit is true, 15 is 75% of 20, and 15 equals 15
                const aura = await addAura(token, 15, { [AURA_KIND_FLAG]: "Wildfire", [AURA_LIT_FLAG]: true, [AURA_MAX_FLAG]: 20 });
                for (const [id, what] of [[text, "text"], [flag, "true/false"], [percent, "percentage"], [prefixed, "@effect-prefixed"]]) {
                    await expectApplied(token, id, `when the aura passes the ${what} test`);
                }

                // "Frost" doesn't contain "fire", lit is false, 16 is 40% of 40, and 16 isn't 15
                await aura.update({ [AURA_KIND_FLAG]: "Frost", [AURA_LIT_FLAG]: false, [AURA_MAX_FLAG]: 40, [AURA_RADIUS_FLAG]: 16 });
                for (const [id, what] of [[text, "text"], [flag, "true/false"], [percent, "percentage"], [prefixed, "@effect-prefixed"]]) {
                    await expectRemoved(token, id, `when the aura no longer passes the ${what} test`);
                }
            },
        },
        {
            name: "Status value test: ignored for a status that isn't applied",
            async run(token) {
                const id = automationId(60);
                await automate(token, automatedVisage(id, { conditions: [testedStatus({ path: AURA_RADIUS_FLAG, operator: "gte", value: 1000 }, "inactive")] }));
                await expectApplied(token, id, "as soon as it's saved, as the aura is missing");
                await addAura(token, 15);
                await expectRemoved(token, id, "when the aura is added, though its value would fail the test");
            },
        },
        {
            name: "In words: a status condition with a value test",
            noToken: true,
            async run() {
                const { VisageAutomationText } = await kit.importModuleFile("src/core/visage-automation-text.js");
                const text = (condition) => VisageAutomationText.describeCondition(condition);
                const test = { path: "@effect.flags.rmu.level", dataType: "number", operator: "gte", value: 3, mode: "absolute" };

                const expected = game.i18n.format("VISAGE.Automation.Text.Status.ActiveWithTest", {
                    status: "Aura",
                    test: game.i18n.format("VISAGE.Automation.Text.Attribute.Number", { path: "flags.rmu.level", op: VisageAutomationText.operatorWords("gte"), value: 3 }),
                });
                const withTest = text({ type: "status", operator: "active", customStatus: "Aura", test });
                kit.check(withTest === expected, `Expected "${expected}"; got "${withTest}".`);

                const withoutTest = game.i18n.format("VISAGE.Automation.Text.Status.Active", { status: "Aura" });
                for (const [label, condition] of [
                    ["no test", { type: "status", operator: "active", customStatus: "Aura", test: null }],
                    ["a test with no path", { type: "status", operator: "active", customStatus: "Aura", test: { ...test, path: "" } }],
                ]) {
                    const actual = text(condition);
                    kit.check(actual === withoutTest, `Expected "${withoutTest}" with ${label}; got "${actual}".`);
                }

                const inactive = text({ type: "status", operator: "inactive", customStatus: "Aura", test });
                const inactiveExpected = game.i18n.format("VISAGE.Automation.Text.Status.Inactive", { status: "Aura" });
                kit.check(inactive === inactiveExpected, `Expected a test on "isn't applied" to be left out: "${inactiveExpected}"; got "${inactive}".`);
            },
        },

        // ----- Combining conditions -----
        {
            name: "AND: applies only while every condition is met",
            async run(token) {
                const id = automationId(31);
                onCleanUp(() => setStatus(token.actor, false));
                await automate(token, automatedVisage(id, { logic: "AND", conditions: statusAndElevation() }));
                await setStatus(token.actor, true);
                await expectNotApplied(token, id, "with only the status");
                await updateToken(token, { elevation: ELEVATION_THRESHOLD });
                await expectApplied(token, id, "with the status and the elevation");
                await setStatus(token.actor, false);
                await expectRemoved(token, id, "when the status is taken off");
            },
        },
        {
            name: "OR: applies while any condition is met",
            async run(token) {
                const id = automationId(32);
                await automate(token, automatedVisage(id, { logic: "OR", conditions: statusAndElevation() }));
                await setStatus(token.actor, true);
                await expectApplied(token, id, "with only the status");
                await setStatus(token.actor, false);
                await expectRemoved(token, id, "with neither condition");
                await updateToken(token, { elevation: ELEVATION_THRESHOLD });
                await expectApplied(token, id, "with only the elevation");
            },
        },
        {
            name: "A disabled condition is ignored",
            async run(token) {
                const id = automationId(33);
                const [status, elevation] = statusAndElevation();
                await automate(token, automatedVisage(id, { logic: "AND", conditions: [status, { ...elevation, disabled: true }] }));
                await setStatus(token.actor, true);
                await expectApplied(token, id, "with the status, as the elevation condition is disabled");
            },
        },
        {
            name: "A rule whose conditions are all disabled never applies",
            async run(token) {
                const id = automationId(34);
                await automate(token, automatedVisage(id, { conditions: [{ ...statusCondition(), disabled: true }] }));
                await setStatus(token.actor, true);
                await expectNotApplied(token, id, "when the disabled condition's status is added");
            },
        },

        // ----- Priority, timing and editing -----
        {
            name: "Priority: when two identities trigger together, the higher priority one is shown and stays shown",
            async run(token) {
                const high = automationId(35);
                const low = automationId(36);
                await automate(
                    token,
                    automatedVisage(low, { mode: "identity", priority: 1, changes: { texture: { src: LOW_PRIORITY_TEXTURE } }, conditions: [statusCondition()] }),
                    automatedVisage(high, { mode: "identity", priority: 5, changes: { texture: { src: HIGH_PRIORITY_TEXTURE } }, conditions: [statusCondition()] }),
                );
                await setStatus(token.actor, true);
                await expectApplied(token, high, "when both identities trigger");
                await kit.expectTexture(token, HIGH_PRIORITY_TEXTURE);
                kit.check(!isApplied(token, low), `Expected the lower priority identity not to be applied; observed ${kit.describe({ stack: stackIds(token) })}`);
                // Any later change the engine reacts to evaluates the token again, with both rules still met
                await updateToken(token, { rotation: 90 });
                await expectStillApplied(token, high, "after the token is evaluated again");
                await kit.expectTexture(token, HIGH_PRIORITY_TEXTURE);
            },
        },
        {
            name: "Priority: when the higher priority identity's conditions end, the lower one takes over",
            async run(token) {
                const high = automationId(43);
                const low = automationId(44);
                await setFlag(token, { value: THRESHOLD });
                await automate(
                    token,
                    automatedVisage(low, { mode: "identity", priority: 1, changes: { texture: { src: LOW_PRIORITY_TEXTURE } }, conditions: [flagCondition("eq", THRESHOLD)] }),
                    automatedVisage(high, { mode: "identity", priority: 5, changes: { texture: { src: HIGH_PRIORITY_TEXTURE } }, conditions: [statusCondition()] }),
                );
                await expectApplied(token, low, "while only its own condition is met");
                await setStatus(token.actor, true);
                await expectApplied(token, high, "when its condition is also met");
                await expectRemoved(token, low, "once the higher priority identity takes over");
                await kit.expectTexture(token, HIGH_PRIORITY_TEXTURE);
                await setStatus(token.actor, false);
                await expectApplied(token, low, "when the higher priority identity's condition ends");
                await expectRemoved(token, high, "when its condition ends");
                await kit.expectTexture(token, LOW_PRIORITY_TEXTURE);
            },
        },
        {
            name: "Priority: when two overlays trigger together, the higher priority one goes on top",
            async run(token) {
                const high = automationId(37);
                const low = automationId(38);
                await automate(
                    token,
                    automatedVisage(high, { priority: 5, changes: { alpha: HIGH_PRIORITY_ALPHA }, conditions: [statusCondition()] }),
                    automatedVisage(low, { priority: 1, changes: { alpha: LOW_PRIORITY_ALPHA }, conditions: [statusCondition()] }),
                );
                await setStatus(token.actor, true);
                await expectApplied(token, high, "when both overlays trigger");
                await expectApplied(token, low, "when both overlays trigger");
                const order = stackIds(token);
                kit.check(order.indexOf(low) < order.indexOf(high), `Expected the higher priority overlay above the lower one; observed ${kit.describe(order)}`);
                await expectAlpha(token, HIGH_PRIORITY_ALPHA);
            },
        },
        {
            name: "Rapid changes: the final state wins, and the Visage is applied once",
            async run(token) {
                const id = automationId(39);
                const toggles = [true, false, true, false, true, false, true];
                await automate(token, automatedVisage(id, { conditions: [statusCondition()] }));
                for (const active of toggles) await setStatus(token.actor, active);
                await expectApplied(token, id, "after a burst of changes that ends with the status on");
                await kit.sleep(QUIET_PERIOD_MS);
                const copies = stackIds(token).filter((layerId) => layerId === id).length;
                kit.check(copies === 1, `Expected the Visage once in the stack; observed ${copies} copies.`);
                for (const active of [...toggles].reverse().map((value) => !value)) await setStatus(token.actor, active);
                await expectRemoved(token, id, "after a burst of changes that ends with the status off");
            },
        },
        {
            name: "Editing an applied automated Visage shows the edit straight away",
            async run(token) {
                const id = automationId(40);
                const conditions = [statusCondition()];
                await automate(token, automatedVisage(id, { conditions }));
                await setStatus(token.actor, true);
                await expectApplied(token, id, "when the status is added");
                await kit.api().Data.save(automatedVisage(id, { conditions, changes: { alpha: EDITED_ALPHA } }), worldActorOf(token));
                await expectAlpha(token, EDITED_ALPHA);
                kit.check(isApplied(token, id), "Expected the edited Visage to still be applied.");
            },
        },
        {
            name: "Editing an applied automated overlay keeps the audience it was given",
            async run(token) {
                const id = automationId(63);
                const conditions = [statusCondition()];
                await automate(token, automatedVisage(id, { conditions }));
                await setStatus(token.actor, true);
                await expectApplied(token, id, "when the status is added");
                // "Except" layers are part of the token's own appearance, so the edit can be seen on it
                const exceptBearer = { kind: "except", tokens: [token.id] };
                kit.check((await kit.api().setAudience(token.id, id, exceptBearer)) === true, "Expected the overlay to take an audience.");
                await kit.api().Data.save(automatedVisage(id, { conditions, changes: { alpha: EDITED_ALPHA } }), worldActorOf(token));
                await expectAlpha(token, EDITED_ALPHA);
                await kit.expectEventually(
                    "the refreshed overlay to keep its audience",
                    () => kit.describe(kit.api().getAudience(token.id, id)) === kit.describe(exceptBearer),
                    () => kit.api().getAudience(token.id, id),
                );
            },
        },
        {
            name: "Switching an automation off removes its Visage",
            async run(token) {
                const id = automationId(41);
                const visage = automatedVisage(id, { conditions: [statusCondition()] });
                await automate(token, visage);
                await setStatus(token.actor, true);
                await expectApplied(token, id, "when the status is added");
                await kit.api().Data.save({ ...visage, automation: { ...visage.automation, enabled: false } }, worldActorOf(token));
                await expectRemoved(token, id, "when its automation is switched off");
                await expectNotApplied(token, id, "afterwards, although the status is still on");
            },
        },
        {
            name: "A global Visage's automation applies to tokens of any actor",
            async run(token) {
                await automateGlobally(automatedVisage(GLOBAL_ID, { label: "Visage Test Global Automation", conditions: [statusCondition()] }));
                await setStatus(token.actor, true);
                await expectApplied(token, GLOBAL_ID, "when the status is added");
                await setStatus(token.actor, false);
                await expectRemoved(token, GLOBAL_ID, "when the status is taken off");
            },
        },
    ];

    const suite = { title: "Automation", needsCanvas: true, tests: SCENARIOS, beforeAll, beforeEach: fixtures.beforeEach, afterEach, afterAll };

    globalThis.VisageAutomationSuite = {
        title: suite.title,
        tests: SCENARIOS.map((scenario) => scenario.name),
        run: (options) => kit.runSuite(suite, options),
    };

    // The automated runner sets this flag before injecting the file and calls run() itself.
    if (!globalThis.VISAGE_TEST_RUNNER) globalThis.VisageAutomationSuite.run().then((report) => kit.printReport(suite.title, report));
})();
