/**
 * Visage data and migration suite.
 *
 * Runs inside a Foundry world as a Game Master, after tests/lib/browser-helpers.js (and the system
 * profile). It exercises Visage's storage layer (`VisageData`, published as
 * `game.modules.get("visage").api.Data`) and its world migration:
 * - legacy local storage shapes (arrays with no ids, objects keyed by index) are repaired into
 *   distinct, stable, 16-character ids, with stale keys removed;
 * - save, delete, restore and destroy work for local and global Visages, and each local write is
 *   a single actor update;
 * - an effect's size settings (scale or radius, and the radius's path) are kept on save;
 * - repairs are not written when the user does not own the actor;
 * - a sample pack limited to game systems is only offered in those systems;
 * - the migration steps are in version order, and the newest decides which worlds migrate;
 * - an interrupted v5.10 migration is recovered from its backup;
 * - the changes the stack writer makes to a token's stack (VisageStackOps) give the right stack,
 *   leave the stack they were given alone, and are safe to repeat, including setting a layer's
 *   audience and keeping it when the layer is applied again;
 * - a layer's audience (VisageAudience) decides which layers the token's document shows and which
 *   each set of viewers sees, is stored in one shape, and is read as everyone when it isn't one;
 *   and what a Visage shows to an audience and leaves out;
 * - a region rule (shown to the tokens inside a region attached to the bearer) is stored in one
 *   shape, is never public, is shown to viewers inside the region the client reports, goes with
 *   every layer made from its Visage, and isn't kept by a layer applied again without it;
 * - the Dynamic Ring and Light Source switches saved before 5.15 (`ring.enabled`, `light.active`)
 *   become states when a Visage is loaded, the v5.15 migration saves them, and layers already on
 *   tokens (VisageStack) are read in the new shape without changing what's stored.
 *
 * Each test creates its own temporary actor and deletes it afterwards. Legacy data shapes are
 * written straight into the actor's flags, bypassing Visage's data model, which is how genuinely
 * old data looks. Leftovers from an interrupted run are cleared before the next run starts.
 *
 * The migration test runs Visage's whole-world migration. Every step of it is meant to be safe to
 * repeat, but it does touch every actor and every unlinked token in the world, so run this suite in
 * test worlds. The runner runs it after the token suite for the same reason.
 */
(() => {
    const kit = globalThis.VisageTestKit;
    if (!kit) throw new Error("Load tests/lib/browser-helpers.js before this suite.");
    const { MODULE_ID, check } = kit;

    const FLAG_KEY = "alternateVisages";
    const BACKUP_FLAG_KEY = "migrationBackup_v510";
    const MIGRATION_MODULE_PATH = `modules/${MODULE_ID}/src/data/visage-migration.js`;
    const SAMPLES_MODULE_PATH = `modules/${MODULE_ID}/src/data/visage-samples.js`;
    const STACK_OPS_MODULE_PATH = `modules/${MODULE_ID}/src/core/visage-stack-ops.js`;
    const STACK_MODULE_PATH = "src/core/visage-stack.js";
    const AUDIENCE_MODULE_PATH = `modules/${MODULE_ID}/src/core/visage-audience.js`;
    const DATA_MODEL_MODULE_PATH = "src/data/visage-data-model.js";

    /** Foundry ids are 16 letters or digits; repaired local Visages are keyed by such ids. */
    const ID_LENGTH = 16;

    /**
     * How long to wait when checking that something does not happen (no polling can prove an
     * absence). Long enough for a background write to have been issued.
     */
    const QUIET_PERIOD_MS = 500;

    const FIXTURE_ACTOR_NAME = "Visage Test Data Actor";
    const GLOBAL_TEST_ID = "VisageTestGlobCr";
    const RECOVERED_ID = "VisageTestRecovr";
    const EXISTING_ID = "VisageTestHasId1";
    const SWITCHES_ON_ID = "VisageTestSwOn01";
    const SWITCHES_OFF_ID = "VisageTestSwOff1";
    const MISPLACED_ID = "VisageTestWrongK";

    const Data = () => kit.api().Data;

    const rawLocal = (actor) => actor.getFlag(MODULE_ID, FLAG_KEY) ?? {};

    const rawKeys = (actor) => Object.keys(rawLocal(actor));

    const isRepairedKey = (key) => key.length === ID_LENGTH;

    const legacyEntry = (label, extra = {}) => ({ label, mode: "identity", changes: {}, ...extra });

    /** The stack changes are pure functions, so a second copy of the module is as good as the running one. */
    const stackOps = async () => (await import(foundry.utils.getRoute(STACK_OPS_MODULE_PATH))).VisageStackOps;

    const layer = (id, extra = {}) => ({ id, changes: {}, ...extra });

    const layerIds = (stack) => stack.map((entry) => entry.id).join(",");

    /** Audiences are pure functions too, so a second copy of the module is as good as the running one. */
    const audiences = async () => (await import(foundry.utils.getRoute(AUDIENCE_MODULE_PATH))).VisageAudience;

    const only = (...tokens) => ({ kind: "only", tokens });
    const except = (...tokens) => ({ kind: "except", tokens });
    const region = (name = null) => ({ kind: "region", region: name });

    /** What a client would report for region rules: the tokens inside, by the rule's region (any: null). */
    const regionsReporting = (insideByRegion) => {
        const asked = [];
        return {
            asked,
            tokensInside(rule) {
                asked.push(rule.region);
                return new Set(insideByRegion[rule.region ?? "any"] ?? []);
            },
        };
    };

    /** Visage changes in the shape saved before 5.15: the ring and light switched on, or not. */
    const oldSwitches = (on) => ({
        ring: { enabled: on, colors: { ring: "#ff0000", background: null }, subject: { texture: "", scale: 1 }, effects: 0 },
        light: { active: on, dim: 10, bright: 5 },
    });

    /** Local Visages in the old shape, one with the ring and light on and one with them off. */
    const oldSwitchVisages = () => ({
        [SWITCHES_ON_ID]: { id: SWITCHES_ON_ID, label: "Switches On", mode: "overlay", changes: oldSwitches(true) },
        [SWITCHES_OFF_ID]: { id: SWITCHES_OFF_ID, label: "Switches Off", mode: "overlay", changes: oldSwitches(false) },
    });

    /** The switch states of each of the two Visages, by id, in a fixed order (loading sorts by label). */
    const switchStatesById = (entries) => {
        const byId = Object.fromEntries(entries.map(([id, visage]) => [id, switchStates(visage.changes)]));
        return { [SWITCHES_ON_ID]: byId[SWITCHES_ON_ID], [SWITCHES_OFF_ID]: byId[SWITCHES_OFF_ID] };
    };

    const switchStates = (changes) => ({ ring: changes?.ring?.state, light: changes?.light?.state, oldRing: "enabled" in (changes?.ring ?? {}), oldLight: "active" in (changes?.light ?? {}) });

    /** A stack with an identity at the bottom and two overlays. */
    const sampleStack = () => ({ stack: [layer("base"), layer("a"), layer("b")], identity: "base" });

    /**
     * Replaces the actor's local Visage flag with an exact value. The old value is force-deleted
     * first because Foundry merges object updates recursively, which would otherwise blend the
     * legacy shape with whatever was there.
     */
    async function setRawLocal(actor, value) {
        await actor.update({ [`flags.${MODULE_ID}.${FLAG_KEY}`]: new foundry.data.operators.ForcedDeletion() });
        await actor.update({ [`flags.${MODULE_ID}.${FLAG_KEY}`]: value });
    }

    /**
     * Counts this actor's update() calls while fn runs. The counter is installed on the instance,
     * not on Actor.prototype, so it also counts updates when a system's actor class overrides
     * update(), and it cannot leak to other actors.
     */
    async function countActorUpdates(actor, fn) {
        let count = 0;
        const original = actor.update;
        actor.update = function (...args) {
            count++;
            return original.apply(this, args);
        };
        try {
            await fn();
        } finally {
            delete actor.update;
        }
        return count;
    }

    const expectRepairedKeys = (actor) => kit.expectEventually("only repaired 16-character keys in the stored data", () => rawKeys(actor).every(isRepairedKey), () => rawKeys(actor));

    // ======================================================================
    // Fixtures
    // ======================================================================

    async function removeLeftovers() {
        await kit.removeActorsNamed(FIXTURE_ACTOR_NAME);
        await Data().destroy(GLOBAL_TEST_ID);
    }

    const beforeAll = () => removeLeftovers();

    /** Each test receives a fresh actor with no Visage data. */
    const beforeEach = () => kit.createActor({ name: FIXTURE_ACTOR_NAME });

    const afterEach = (actor) => actor?.delete();

    const afterAll = () => removeLeftovers();

    // ======================================================================
    // Tests
    // ======================================================================

    const TESTS = [
        {
            name: "Legacy array entries without ids get distinct ids",
            async run(actor) {
                await setRawLocal(actor, [legacyEntry("Wolf Form"), legacyEntry("Bear Form"), legacyEntry("Already Has Id", { id: EXISTING_ID })]);
                const count = Object.keys(Data().getLocalDictionary(actor)).length;
                check(count === 3, `Expected 3 distinct Visages, got ${count}: entries without ids are colliding.`);
            },
        },
        {
            name: "Repairing index-keyed legacy data removes the stale keys",
            async run(actor) {
                await setRawLocal(actor, { 0: legacyEntry("Legacy Zero"), 1: legacyEntry("Real Id Under Wrong Key", { id: MISPLACED_ID }) });
                // Reading triggers the repair, which Visage writes in the background
                Data().getLocalDictionary(actor);
                await expectRepairedKeys(actor);
            },
        },
        {
            name: "Local Visages can be saved, updated, deleted, restored and destroyed",
            async run(actor) {
                await Data().save({ label: "Local Test", mode: "identity", changes: { texture: { src: "test.webp" } } }, actor);
                let dictionary = Data().getLocalDictionary(actor);
                const entry = Object.values(dictionary).find((visage) => visage.label === "Local Test");
                check(entry, "save() did not create a retrievable entry.");
                check(entry.mode === "identity", `The saved entry has the wrong mode: ${entry.mode}.`);
                check(entry.changes?.texture?.src === "test.webp", "The saved entry's changes were not stored.");
                check(entry.deleted !== true, "A new entry should not be soft-deleted.");
                const id = entry.id;

                await Data().save({ id, label: "Local Test Renamed", mode: "identity", changes: { texture: { src: "test.webp" } } }, actor);
                dictionary = Data().getLocalDictionary(actor);
                check(Object.keys(dictionary).length === 1, `Expected 1 entry after saving an existing id, got ${Object.keys(dictionary).length}.`);
                check(dictionary[id].label === "Local Test Renamed", "save() with an existing id did not update it in place.");

                await Data().delete(id, actor);
                check(Data().getLocalDictionary(actor)[id]?.deleted === true, "delete() did not set the deleted flag.");

                await Data().restore(id, actor);
                check(Data().getLocalDictionary(actor)[id]?.deleted === false, "restore() did not clear the deleted flag.");

                await Data().destroy(id, actor);
                check(!Data().getLocalDictionary(actor)[id], "destroy() did not remove the entry.");
            },
        },
        {
            name: "An effect's size settings are kept on save, and an effect saved without them is sized by scale",
            async run(actor) {
                const visual = (id, extra = {}) => ({ id, type: "visual", label: id, path: "icons/svg/aura.svg", ...extra });
                await Data().save(
                    {
                        label: "Size Test",
                        mode: "overlay",
                        changes: {
                            effects: [visual("RadiusEffect0001", { sizeMode: "radius", radius: 15, radiusPath: "@effect.flags.world.radius" }), visual("ScaleEffect00001", { scale: 2 })],
                        },
                    },
                    actor,
                );
                const entry = Object.values(Data().getLocalDictionary(actor)).find((visage) => visage.label === "Size Test");
                check(entry, "save() did not create a retrievable entry.");
                const [radiusEffect, scaleEffect] = entry.changes.effects ?? [];
                check(radiusEffect?.sizeMode === "radius" && radiusEffect.radius === 15 && radiusEffect.radiusPath === "@effect.flags.world.radius", `The radius settings weren't kept: ${kit.describe(radiusEffect)}.`);
                check((scaleEffect?.sizeMode ?? "scale") === "scale" && scaleEffect.scale === 2 && scaleEffect.radius == null, `An effect saved without size settings should be sized by its scale: ${kit.describe(scaleEffect)}.`);
            },
        },
        {
            name: "Global Visages can be saved, updated, deleted, restored and destroyed",
            async run() {
                const stored = () => Data()._getRawGlobal()[GLOBAL_TEST_ID];
                await Data().save({ id: GLOBAL_TEST_ID, label: "Visage Test Global", mode: "identity", changes: { texture: { src: "test-global.webp" } } }, null);
                check(stored(), "Global save() did not store a retrievable entry.");
                check(stored().changes?.texture?.src === "test-global.webp", "The global entry's changes were not stored.");

                await Data().save({ id: GLOBAL_TEST_ID, label: "Visage Test Global Renamed", mode: "identity", changes: { texture: { src: "test-global.webp" } } }, null);
                check(stored()?.label === "Visage Test Global Renamed", "Global save() with an existing id did not update it in place.");

                await Data().delete(GLOBAL_TEST_ID, null);
                check(stored()?.deleted === true, "Global delete() did not set the deleted flag.");

                await Data().restore(GLOBAL_TEST_ID, null);
                check(stored()?.deleted === false, "Global restore() did not clear the deleted flag.");

                await Data().destroy(GLOBAL_TEST_ID, null);
                check(!stored(), "Global destroy() did not remove the entry.");
            },
        },
        {
            name: "Each local save, delete, restore and destroy is a single actor update",
            async run(actor) {
                const counts = {};
                counts.save = await countActorUpdates(actor, () => Data().save({ label: "Single Write", mode: "identity", changes: {} }, actor));
                const id = Object.keys(Data().getLocalDictionary(actor))[0];
                counts.delete = await countActorUpdates(actor, () => Data().delete(id, actor));
                counts.restore = await countActorUpdates(actor, () => Data().restore(id, actor));
                counts.destroy = await countActorUpdates(actor, () => Data().destroy(id, actor));
                for (const [operation, count] of Object.entries(counts)) {
                    check(count === 1, `${operation}() made ${count} actor update(s); expected exactly 1.`);
                }
            },
        },
        {
            name: "Ids given to legacy entries stay the same across reads",
            async run(actor) {
                await setRawLocal(actor, [legacyEntry("No Id Entry")]);
                const first = Object.keys(Data().getLocalDictionary(actor))[0];
                await expectRepairedKeys(actor);
                const second = Object.keys(Data().getLocalDictionary(actor))[0];
                check(first === second, `The id should be stable across reads; got ${first} then ${second}.`);
            },
        },
        {
            name: "Repairs are not written for actors the user does not own",
            async run(actor) {
                await setRawLocal(actor, [legacyEntry("No Id, Not Owned")]);
                // An own property hides the prototype's getter for this instance only
                Object.defineProperty(actor, "isOwner", { value: false, configurable: true });
                try {
                    const count = await countActorUpdates(actor, async () => {
                        Data().getLocalDictionary(actor);
                        await kit.sleep(QUIET_PERIOD_MS);
                    });
                    check(count === 0, `Expected no write when the user does not own the actor; got ${count}.`);
                } finally {
                    delete actor.isOwner;
                }
            },
        },
        {
            name: "A sample pack limited to game systems is only offered in those systems",
            async run() {
                const { VisageSamples } = await import(foundry.utils.getRoute(SAMPLES_MODULE_PATH));
                const packs = [{ id: "everywhere" }, { id: "empty", systems: [] }, { id: "mine", systems: ["visage-test-system", "other"] }, { id: "elsewhere", systems: ["other"] }];
                const offered = VisageSamples.availablePacks("visage-test-system", packs).map((pack) => pack.id);
                check(offered.join(",") === "everywhere,empty,mine", `Expected the packs without systems and the one for this system; got ${kit.describe(offered)}.`);

                // Every shipped pack that lists systems is offered in exactly those systems
                const shipped = VisageSamples.availablePacks();
                for (const pack of VisageSamples.PACKS) {
                    const expected = !pack.systems?.length || pack.systems.includes(game.system.id);
                    check(shipped.includes(pack) === expected, `Expected the ${pack.id} pack to be ${expected ? "offered" : "hidden"} in ${game.system.id}.`);
                }
            },
        },
        {
            name: "Migration steps are in version order and the newest decides which worlds migrate",
            async run() {
                const { MIGRATION_STEPS, LATEST_MIGRATION_VERSION, needsMigration } = await import(foundry.utils.getRoute(MIGRATION_MODULE_PATH));
                const versions = MIGRATION_STEPS.map((step) => step.version);
                check(versions.length > 1, `Expected the migration steps to be listed; got ${kit.describe(versions)}.`);
                check(MIGRATION_STEPS.every((step) => typeof step.run === "function"), "Every migration step should have a function to run.");
                for (let i = 1; i < versions.length; i++) {
                    check(foundry.utils.isNewerVersion(versions[i], versions[i - 1]), `Expected the migration steps in ascending version order; got ${versions.join(", ")}.`);
                }
                check(LATEST_MIGRATION_VERSION === versions.at(-1), `Expected the migration version to be the newest step's (${versions.at(-1)}); got ${LATEST_MIGRATION_VERSION}.`);

                check(needsMigration(versions.at(-2)), `A world last run on ${versions.at(-2)} should migrate.`);
                check(!needsMigration(LATEST_MIGRATION_VERSION), `A world last run on ${LATEST_MIGRATION_VERSION} should not migrate.`);
                check(!needsMigration(game.modules.get(MODULE_ID).version), "A world last run on the installed version should not migrate.");
            },
        },
        {
            name: "An interrupted v5.10 migration is recovered from its backup",
            async run(actor) {
                await actor.setFlag(MODULE_ID, BACKUP_FLAG_KEY, { [RECOVERED_ID]: { id: RECOVERED_ID, label: "Recovered Visage", mode: "identity", changes: {} } });
                // The state an interrupted migration leaves: the backup exists but the main data is gone
                await actor.update({ [`flags.${MODULE_ID}.${FLAG_KEY}`]: new foundry.data.operators.ForcedDeletion() });

                const { migrateWorldData } = await import(foundry.utils.getRoute(MIGRATION_MODULE_PATH));
                await migrateWorldData();

                check(rawLocal(actor)[RECOVERED_ID]?.label === "Recovered Visage", "The actor's Visages should have been restored from the migration backup.");
                check(!actor.getFlag(MODULE_ID, BACKUP_FLAG_KEY), "The migration backup should be removed after a successful recovery.");
            },
        },
        {
            name: "Stack changes: applying adds or replaces a layer, switches the identity and clears the stack",
            async run() {
                const Ops = await stackOps();
                const start = sampleStack();
                const untouched = kit.describe(start);

                const added = Ops.apply(start, { layer: layer("c") });
                check(layerIds(added.stack) === "base,a,b,c" && added.identity === "base", `Adding an overlay gave ${kit.describe(added)}.`);

                const replaced = Ops.apply(start, { layer: layer("a", { label: "Newer" }) });
                check(layerIds(replaced.stack) === "base,b,a" && replaced.stack[2].label === "Newer", `Applying an active Visage again should move its new layer to the top; got ${kit.describe(replaced)}.`);

                const switched = Ops.apply(start, { layer: layer("form"), switchIdentity: true });
                check(layerIds(switched.stack) === "form,a,b" && switched.identity === "form", `Switching identity gave ${kit.describe(switched)}.`);

                const cleared = Ops.apply(start, { layer: layer("only"), clearStack: true });
                check(layerIds(cleared.stack) === "only" && cleared.identity === "only", `Clearing the stack gave ${kit.describe(cleared)}.`);

                const twice = Ops.apply(added, { layer: layer("c") });
                check(kit.describe(twice) === kit.describe(added), `Applying the same layer twice should give the same stack as once; got ${kit.describe(twice)}.`);
                check(kit.describe(start) === untouched, `apply changed the stack it was given: ${kit.describe(start)}.`);
            },
        },
        {
            name: "Stack changes: removing, switching off, reordering and keeping some layers",
            async run() {
                const Ops = await stackOps();
                const start = sampleStack();
                const untouched = kit.describe(start);

                const removed = Ops.remove(start, "a");
                check(removed.removed && layerIds(removed.stack) === "base,b" && removed.identity === "base", `Removing an overlay gave ${kit.describe(removed)}.`);
                const removedIdentity = Ops.remove(start, "base");
                check(layerIds(removedIdentity.stack) === "a,b" && removedIdentity.identity === null, `Removing the identity gave ${kit.describe(removedIdentity)}.`);
                const removedAgain = Ops.remove(removed, "a");
                check(!removedAgain.removed && layerIds(removedAgain.stack) === "base,b", `Removing a layer that's already gone should change nothing; got ${kit.describe(removedAgain)}.`);

                const off = Ops.setDisabled(start.stack, "a", true);
                check(off.changed && off.stack[1].disabled === true, `Switching a layer off gave ${kit.describe(off)}.`);
                const offAgain = Ops.setDisabled(off.stack, "a", true);
                check(!offAgain.changed && offAgain.stack[1].disabled === true, `Switching off a layer that's already off should change nothing; got ${kit.describe(offAgain)}.`);
                const on = Ops.setDisabled(off.stack, "a", false);
                check(on.changed && on.stack[1].disabled === false, `Switching a layer back on gave ${kit.describe(on)}.`);
                check(!Ops.setDisabled(start.stack, "missing", true).changed, "Switching off a layer the stack doesn't have should change nothing.");

                const reordered = Ops.reorder(start.stack, ["b", "base", "a"]);
                check(layerIds(reordered) === "b,base,a", `Reordering gave ${layerIds(reordered)}.`);

                const kept = Ops.keepOnly(start, ["b"]);
                check(layerIds(kept.stack) === "b" && kept.identity === null && kept.removedIds.join(",") === "base,a", `Keeping one overlay gave ${kit.describe(kept)}.`);
                const keptIdentity = Ops.keepOnly(start, ["base", "b"]);
                check(layerIds(keptIdentity.stack) === "base,b" && keptIdentity.identity === "base", `Keeping the identity gave ${kit.describe(keptIdentity)}.`);

                check(kit.describe(start) === untouched, `A change altered the stack it was given: ${kit.describe(start)}.`);
            },
        },
        {
            name: "Stack changes: setting the values a layer's effects read from game data",
            async run() {
                const Ops = await stackOps();
                const aura = (id, resolvedRadius) => ({ id, type: "visual", sizeMode: "radius", resolvedRadius, resolvedFill: 0.6 });
                const start = [layer("base"), layer("a", { changes: { effects: [aura("e1", 15), aura("e2", 10)] } })];
                const untouched = kit.describe(start);

                const set = Ops.setEffectValues(start, "a", { e1: 30 });
                const effects = set.stack[1].changes.effects;
                check(set.changed && effects[0].resolvedRadius === 30 && effects[0].resolvedFill === 0.6 && effects[1].resolvedRadius === 10, `Setting one effect's radius gave ${kit.describe(set)}.`);

                const again = Ops.setEffectValues(set.stack, "a", { e1: 30 });
                check(!again.changed && kit.describe(again.stack) === kit.describe(set.stack), `Setting the same radius again should change nothing; got ${kit.describe(again)}.`);
                check(!Ops.setEffectValues(start, "missing", { e1: 30 }).changed, "Setting values on a layer the stack doesn't have should change nothing.");
                check(!Ops.setEffectValues(start, "a", { other: 30 }).changed, "Setting a value for an effect the layer doesn't have should change nothing.");
                check(kit.describe(start) === untouched, `setEffectValues changed the stack it was given: ${kit.describe(start)}.`);
            },
        },
        {
            name: "Audiences: which layers the document shows and which each set of viewers sees",
            async run() {
                const Audience = await audiences();
                const stack = [layer("base"), layer("everyone"), layer("onlyA", { audience: only("A") }), layer("exceptA", { audience: except("A") }), layer("onlyAB", { audience: only("B", "A") })];
                const untouched = kit.describe(stack);
                const seen = (viewers) => layerIds(Audience.visibleLayers(stack, viewers));

                check(layerIds(Audience.publicLayers(stack)) === "base,everyone,exceptA", `The public stack should hold the layers everyone sees and the "everyone except" layers; got ${layerIds(Audience.publicLayers(stack))}.`);
                check(seen([]) === "base,everyone,exceptA", `With no viewers, the public stack should be seen; got ${seen([])}.`);
                check(seen(["A"]) === "base,everyone,onlyA,onlyAB", `Viewer A gave ${seen(["A"])}.`);
                check(seen(new Set(["B"])) === "base,everyone,exceptA,onlyAB", `Viewer B gave ${seen(["B"])}.`);
                check(seen(["C"]) === "base,everyone,exceptA", `Viewer C gave ${seen(["C"])}.`);
                check(seen(["A", "C"]) === "base,everyone,onlyA,exceptA,onlyAB", `Viewers A and C together should see what either sees; got ${seen(["A", "C"])}.`);
                check(kit.describe(stack) === untouched, `Working out what is seen changed the stack: ${kit.describe(stack)}.`);
            },
        },
        {
            name: "Audiences: stored in one shape, and anything else read as everyone",
            async run() {
                const Audience = await audiences();
                check(kit.describe(Audience.normalise(only("b", "a", "b"))) === kit.describe(only("a", "b")), `Token ids should be sorted with no repeats; got ${kit.describe(Audience.normalise(only("b", "a", "b")))}.`);
                check(kit.describe(Audience.normalise(only())) === kit.describe(only()), "An \"only\" audience with no tokens should be kept (a layer nobody sees for now).");
                for (const everyone of [null, undefined, except(), { kind: "nearby" }, { kind: "only" }, "A", ["A"]]) {
                    check(Audience.normalise(everyone) === null, `${kit.describe(everyone)} should be read as everyone; got ${kit.describe(Audience.normalise(everyone))}.`);
                }
                check(Audience.same(null, except()) && Audience.same(only("b", "a"), only("a", "b")) && !Audience.same(only("a"), except("a")), "Audiences should compare by meaning: everyone matches an empty exception list, and token order doesn't count.");

                check(Audience.problem(null) === null && Audience.problem(only("a")) === null, "Null and a list of token ids should be accepted by the stack writer.");
                const tooMany = only(...Array.from({ length: Audience.MAX_TOKENS + 1 }, (_, i) => `token${i}`));
                for (const bad of [undefined, "everyone", { kind: "anyone", tokens: [] }, { kind: "only" }, only("a", 7), only(""), tooMany]) {
                    check(Audience.problem(bad) !== null, `The stack writer should refuse ${String(kit.describe(bad)).slice(0, 80)}.`);
                }

                const { VisageStack } = await kit.importModuleFile(STACK_MODULE_PATH);
                const stored = layer("odd", { audience: { kind: "except", tokens: [] } });
                const read = VisageStack.normaliseLayer(stored);
                check(!("audience" in read) && "audience" in stored, `A layer whose audience means everyone should be read without one, leaving the stored layer alone; got ${kit.describe(read)}.`);
                const unsorted = VisageStack.normaliseLayer(layer("unsorted", { audience: only("b", "a") }));
                check(kit.describe(unsorted.audience) === kit.describe(only("a", "b")), `A stored audience should be read in its stored shape; got ${kit.describe(unsorted.audience)}.`);
                const current = layer("current", { audience: only("a") });
                check(VisageStack.normaliseLayer(current) === current, "A layer whose audience is already in its stored shape should be returned as it is.");
            },
        },
        {
            name: "Audiences: what a Visage shows to an audience and what it leaves out",
            async run() {
                const Audience = await audiences();
                const visage = {
                    texture: { src: "icons/svg/*.svg" },
                    alpha: 0.5,
                    ring: { state: "inherit" },
                    light: { state: "on", dim: 10 },
                    width: 1,
                    portrait: "icons/svg/book.svg",
                    effects: [
                        { id: "e1", type: "visual", disabled: false },
                        { id: "e2", type: "audio", disabled: true },
                        { id: "e3", type: "tmfx", disabled: false },
                        { id: "e4", type: "macro", disabled: false },
                    ],
                };
                const split = Audience.split(visage);
                check(kit.describe(split.shown) === kit.describe(["image", "opacity", "effects"]), `Expected image (a wildcard counts), opacity and effects to be shown, not an inherited ring or a switched-off sound; got ${kit.describe(split.shown)}.`);
                check(kit.describe(split.leftOut) === kit.describe(["size", "light", "portrait", "filters"]), `Expected size, light, portrait and filters to be left out; got ${kit.describe(split.leftOut)}.`);
                check(!Audience.canShow({ light: { state: "off" }, disposition: -1 }) && Audience.canShow({ ring: { state: "off" } }), "A Visage that only changes the light and disposition has nothing to show; switching the ring off does show.");
                check(kit.describe(Audience.split(undefined)) === kit.describe({ shown: [], leftOut: [] }), "A Visage with no changes should show and leave out nothing.");

                const kept = Audience.visualChanges(visage);
                check(kit.describe(Object.keys(kept).sort()) === kit.describe(["alpha", "effects", "ring", "texture"]), `The visual changes should keep only what an audience is shown; got ${kit.describe(Object.keys(kept))}.`);

                const stack = [layer("base", { changes: { width: 2 } }), layer("onlyA", { audience: only("A"), changes: { alpha: 0.5 } }), layer("exceptA", { audience: except("A"), changes: { alpha: 0.4, width: 1 } })];
                const composed = Audience.publicComposition(stack);
                check(layerIds(composed) === "base,exceptA" && composed[0] === stack[0], `The public composition should hold the base layer as it is and the "everyone except" layer; got ${kit.describe(composed)}.`);
                check(kit.describe(composed[1].changes) === kit.describe({ alpha: 0.4 }) && stack[2].changes.width === 1, `An audience layer should be composed with its visual changes only, leaving the stored layer alone; got ${kit.describe(composed[1].changes)}.`);
            },
        },
        {
            name: "Audiences: a region rule is stored in one shape and shown to the viewers inside its region",
            async run() {
                const Audience = await audiences();
                check(kit.describe(Audience.normalise({ kind: "region", region: "  Fear Aura " })) === kit.describe(region("Fear Aura")), `A region's name should be stored trimmed; got ${kit.describe(Audience.normalise({ kind: "region", region: "  Fear Aura " }))}.`);
                for (const any of [{ kind: "region" }, { kind: "region", region: "" }, { kind: "region", region: "   " }, { kind: "region", region: null, tokens: ["A"] }]) {
                    check(kit.describe(Audience.normalise(any)) === kit.describe(region()), `${kit.describe(any)} should be a rule for any region; got ${kit.describe(Audience.normalise(any))}.`);
                }
                check(Audience.isNormal(region("Aura")) && !Audience.isNormal({ kind: "region", region: " Aura" }) && !Audience.isNormal({ region: "Aura", kind: "region", tokens: [] }), "Only a region rule in its stored shape should be read without a copy.");
                check(Audience.same(region("Aura"), { kind: "region", region: " Aura " }) && Audience.same(region(), { kind: "region", region: "" }), "Region rules should compare by meaning.");
                check(!Audience.same(region("Aura"), region()) && !Audience.same(region(), null) && !Audience.same(region(), only()), "A named region, any region, everyone and an empty \"only\" list are all different.");
                check(Audience.problem(region("Aura")) === null && Audience.problem(region()) === null && Audience.problem({ kind: "region" }) === null, "The stack writer should accept a region rule with a name, or with none.");
                for (const bad of [{ kind: "region", region: 5 }, { kind: "region", region: ["Aura"] }]) {
                    check(Audience.problem(bad) !== null, `The stack writer should refuse ${kit.describe(bad)}.`);
                }

                const aura = layer("aura", { audience: region("Fear Aura") });
                check(Audience.isRegion(aura) && !Audience.isRegion(layer("x", { audience: only("A") })) && !Audience.isRegion(layer("y")), "isRegion should tell region layers apart.");
                check(!Audience.isPublic(aura) && !Audience.isEveryone(aura), "A region layer should never be part of the public stack.");

                const regions = regionsReporting({ "Fear Aura": ["A"], any: ["A", "B"] });
                check(Audience.isShownTo(aura, ["A"], regions) && !Audience.isShownTo(aura, ["B"], regions), "A region layer should be shown to a viewer inside its region and not to one outside it.");
                check(kit.describe(regions.asked) === kit.describe(["Fear Aura", "Fear Aura"]), `The client should be asked about the rule's own region; it was asked about ${kit.describe(regions.asked)}.`);
                check(Audience.isShownTo(layer("any", { audience: region() }), ["C", "B"], regions), "A rule for any region should be shown when any viewer is inside one of the bearer's regions.");
                check(!Audience.isShownTo(aura, ["A"]) && !Audience.isShownTo(aura, ["A"], { tokensInside: () => null }), "Without a client's report of who is inside, a region layer should be shown to nobody.");
                check(!Audience.isShownTo(aura, [], regions), "With no viewers, a region layer should not be shown (it isn't public).");

                const stack = [layer("base"), aura, layer("onlyB", { audience: only("B") })];
                check(layerIds(Audience.visibleLayers(stack, ["A"], regions)) === "base,aura" && layerIds(Audience.visibleLayers(stack, ["A"])) === "base", "visibleLayers should pass the client's report on to each region layer.");
                check(layerIds(Audience.publicLayers(stack)) === "base", `The public stack should leave region layers out; got ${layerIds(Audience.publicLayers(stack))}.`);

                const fear = { id: "RegionId00000001", name: "Fear Aura" };
                check(Audience.matchesRegion(region("Fear Aura"), fear) && Audience.matchesRegion(region("RegionId00000001"), fear) && Audience.matchesRegion(region(), fear), "A region should match a rule by name, by id, or a rule for any region.");
                check(!Audience.matchesRegion(region("fear aura"), fear) && !Audience.matchesRegion(region("Fear Aura"), null), "A region should match by its exact name only, and no region matches nothing.");

                const { VisageStack } = await kit.importModuleFile(STACK_MODULE_PATH);
                const stored = layer("stored", { audience: region("Aura") });
                check(VisageStack.normaliseLayer(stored) === stored, "A layer with a region rule in its stored shape should be read as it is.");
                check(kit.describe(VisageStack.normaliseLayer(layer("odd", { audience: { kind: "region", region: " Aura " } })).audience) === kit.describe(region("Aura")), "A region rule not in its stored shape should be read in it.");
            },
        },
        {
            name: "Stack changes: a region rule isn't kept when a Visage is applied again without one",
            async run() {
                const Ops = await stackOps();
                const start = { stack: [layer("base"), layer("aura", { audience: region("Aura") }), layer("illusion", { audience: only("t1") })], identity: "base" };
                const untouched = kit.describe(start);
                const audienceOf = (stack, id) => stack.find((entry) => entry.id === id)?.audience;

                const withoutRule = Ops.apply(start, { layer: layer("aura") });
                check(!("audience" in withoutRule.stack.at(-1)), `A layer applied again without a region rule should lose it; got ${kit.describe(withoutRule.stack.at(-1))}.`);
                const withRule = Ops.apply(start, { layer: layer("aura", { audience: region(" Aura ") }) });
                check(kit.describe(audienceOf(withRule.stack, "aura")) === kit.describe(region("Aura")), `A layer applied again with its rule should store it normalised; got ${kit.describe(audienceOf(withRule.stack, "aura"))}.`);
                const illusion = Ops.apply(start, { layer: layer("illusion") });
                check(kit.describe(audienceOf(illusion.stack, "illusion")) === kit.describe(only("t1")), "A token audience should still be kept when a layer is applied again without one.");

                const set = Ops.setAudience(start.stack, "illusion", region());
                check(set.changed && kit.describe(audienceOf(set.stack, "illusion")) === kit.describe(region()), `Setting a region rule gave ${kit.describe(set)}.`);
                check(!Ops.setAudience(set.stack, "illusion", { kind: "region", region: "" }).changed, "Setting the same region rule again should change nothing.");
                check(kit.describe(start) === untouched, `A change altered the stack it was given: ${kit.describe(start)}.`);
            },
        },
        {
            name: "A Visage's audience rule is saved with it and goes with every layer made from it",
            async run() {
                const { VisageDataModel } = await kit.importModuleFile(DATA_MODEL_MODULE_PATH);
                const saved = new VisageDataModel({ label: "Test Aura", mode: "overlay", audience: { kind: "region", region: "Fear Aura" }, changes: { alpha: 0.5 } }).toObject();
                check(kit.describe(saved.audience) === kit.describe(region("Fear Aura")), `A Visage's region rule should be saved; got ${kit.describe(saved.audience)}.`);
                const anyRegion = new VisageDataModel({ label: "Test Aura", mode: "overlay", audience: { kind: "region" }, changes: {} }).toObject();
                check(kit.describe(anyRegion.audience) === kit.describe(region()), `A rule with no region named should be saved as any region; got ${kit.describe(anyRegion.audience)}.`);
                const none = new VisageDataModel({ label: "Test Plain", mode: "overlay", changes: {} }).toObject();
                check(none.audience === null, `A Visage without a rule should save none; got ${kit.describe(none.audience)}.`);

                const layered = await Data().toLayer({ id: "VisageTestAura01", label: "Test Aura", mode: "overlay", audience: { kind: "region", region: " Fear Aura " }, changes: { alpha: 0.5 } }, "global");
                check(kit.describe(layered.audience) === kit.describe(region("Fear Aura")), `A layer made from a Visage with a rule should carry it; got ${kit.describe(layered.audience)}.`);
                const plain = await Data().toLayer({ id: "VisageTestPlain1", label: "Test Plain", mode: "overlay", changes: { alpha: 0.5 } }, "global");
                check(!("audience" in plain), `A layer made from a Visage without a rule should have no audience key (so an applied layer keeps its own); got ${kit.describe(plain.audience)}.`);
            },
        },
        {
            name: "A Visage saved without a mirroring, rotation lock or transition setting leaves it to the token",
            async run() {
                const { VisageDataModel } = await kit.importModuleFile(DATA_MODEL_MODULE_PATH);
                const { changes } = new VisageDataModel({ label: "Test Inherit", mode: "overlay", changes: { alpha: 0.5 } }).toObject();
                for (const key of ["mirrorX", "mirrorY", "lockRotation", "animateTransition"]) {
                    check(changes[key] === null, `A Visage that doesn't set ${key} should store null (left to the token); it stores ${kit.describe(changes[key])}.`);
                }
                const set = new VisageDataModel({ label: "Test Set", mode: "overlay", changes: { mirrorX: false, mirrorY: true } }).toObject().changes;
                check(set.mirrorX === false && set.mirrorY === true, `A Visage that sets its mirroring should keep it; it stores ${kit.describe({ mirrorX: set.mirrorX, mirrorY: set.mirrorY })}.`);
            },
        },
        {
            name: "Stack changes: setting an audience, and applying a Visage again keeps it",
            async run() {
                const Ops = await stackOps();
                const start = { stack: [layer("base"), layer("a", { audience: only("t1") }), layer("b")], identity: "base" };
                const untouched = kit.describe(start);
                const audienceOf = (stack, id) => stack.find((entry) => entry.id === id)?.audience;

                const refreshed = Ops.apply(start, { layer: layer("a", { label: "Refreshed" }) });
                check(kit.describe(audienceOf(refreshed.stack, "a")) === kit.describe(only("t1")), `Applying a layer again without an audience should keep the one it had; got ${kit.describe(audienceOf(refreshed.stack, "a"))}.`);
                const toEveryone = Ops.apply(start, { layer: layer("a", { audience: null }) });
                check(!("audience" in toEveryone.stack.at(-1)), `Applying a layer with audience null should show it to everyone; got ${kit.describe(toEveryone.stack.at(-1))}.`);
                const given = Ops.apply(start, { layer: layer("c", { audience: only("t2", "t2") }) });
                check(kit.describe(audienceOf(given.stack, "c")) === kit.describe(only("t2")), `A new layer's audience should be stored normalised; got ${kit.describe(audienceOf(given.stack, "c"))}.`);
                const asIdentity = Ops.apply(start, { layer: layer("a"), switchIdentity: true });
                check(!("audience" in asIdentity.stack[0]), `A layer that becomes the identity should not keep an audience; got ${kit.describe(asIdentity.stack[0])}.`);

                const set = Ops.setAudience(start.stack, "b", except("t3"));
                check(set.changed && kit.describe(audienceOf(set.stack, "b")) === kit.describe(except("t3")), `Setting an audience gave ${kit.describe(set)}.`);
                const again = Ops.setAudience(set.stack, "b", except("t3", "t3"));
                check(!again.changed && kit.describe(again.stack) === kit.describe(set.stack), `Setting the same audience again should change nothing; got ${kit.describe(again)}.`);
                const cleared = Ops.setAudience(set.stack, "b", null);
                check(cleared.changed && !("audience" in cleared.stack[2]), `Clearing an audience should leave the layer with none; got ${kit.describe(cleared)}.`);
                check(!Ops.setAudience(start.stack, "b", except()).changed, "Setting an empty exception list on a layer everyone sees should change nothing.");
                check(!Ops.setAudience(start.stack, "missing", only("t1")).changed, "Setting an audience on a layer the stack doesn't have should change nothing.");
                check(kit.describe(start) === untouched, `A change altered the stack it was given: ${kit.describe(start)}.`);
            },
        },
        {
            name: "Ring and light switches saved before 5.15 become states when a Visage is loaded",
            async run(actor) {
                await setRawLocal(actor, oldSwitchVisages());
                const loaded = switchStatesById(Data().getLocal(actor).map((visage) => [visage.id, visage]));
                const expected = {
                    [SWITCHES_ON_ID]: { ring: "on", light: "on", oldRing: false, oldLight: false },
                    [SWITCHES_OFF_ID]: { ring: "inherit", light: "inherit", oldRing: false, oldLight: false },
                };
                check(kit.describe(loaded) === kit.describe(expected), `Loaded switches should be ${kit.describe(expected)}; got ${kit.describe(loaded)}.`);
                check(rawLocal(actor)[SWITCHES_ON_ID]?.changes?.ring?.enabled === true, "Loading a Visage shouldn't write to the actor.");
            },
        },
        {
            name: "Global Visages saved before 5.15 are read with ring and light states",
            async run() {
                // Written straight into the world setting, as an older version stored it
                const key = Data().SETTING_KEY;
                const all = foundry.utils.deepClone(game.settings.get(MODULE_ID, key) ?? {});
                all[GLOBAL_TEST_ID] = { id: GLOBAL_TEST_ID, label: "Old Global", mode: "overlay", deleted: false, created: Date.now(), changes: oldSwitches(true) };
                await game.settings.set(MODULE_ID, key, all);

                const expected = { ring: "on", light: "on", oldRing: false, oldLight: false };
                const byId = switchStates(Data().getGlobal(GLOBAL_TEST_ID)?.changes);
                check(kit.describe(byId) === kit.describe(expected), `getGlobal should read ${kit.describe(expected)}; got ${kit.describe(byId)}.`);
                const listed = switchStates(Data().globals.find((visage) => visage.id === GLOBAL_TEST_ID)?.changes);
                check(kit.describe(listed) === kit.describe(expected), `The library list should read ${kit.describe(expected)}; got ${kit.describe(listed)}.`);
                const stored = game.settings.get(MODULE_ID, key)[GLOBAL_TEST_ID]?.changes?.light;
                check(stored?.active === true, "Reading a global Visage shouldn't change what's stored.");
            },
        },
        {
            name: "The v5.15 migration saves the ring and light states and removes the old switches",
            async run(actor) {
                await setRawLocal(actor, oldSwitchVisages());
                const { migrateWorldData } = await import(foundry.utils.getRoute(MIGRATION_MODULE_PATH));
                await migrateWorldData();

                const stored = switchStatesById(Object.entries(rawLocal(actor)));
                const expected = {
                    [SWITCHES_ON_ID]: { ring: "on", light: "on", oldRing: false, oldLight: false },
                    [SWITCHES_OFF_ID]: { ring: "inherit", light: "inherit", oldRing: false, oldLight: false },
                };
                check(kit.describe(stored) === kit.describe(expected), `Stored switches should be ${kit.describe(expected)}; got ${kit.describe(stored)}.`);
                check(rawLocal(actor)[SWITCHES_ON_ID]?.changes?.light?.dim === 10, "The migration should keep the light's settings.");

                await migrateWorldData();
                const again = switchStatesById(Object.entries(rawLocal(actor)));
                check(kit.describe(again) === kit.describe(expected), `Running the migration again should change nothing; got ${kit.describe(again)}.`);
            },
        },
        {
            name: "Layers stored on a token before 5.15 are read with states, without changing what's stored",
            async run() {
                const { VisageStack } = await kit.importModuleFile(STACK_MODULE_PATH);
                const stored = { id: "old", changes: oldSwitches(true) };
                const untouched = kit.describe(stored);

                const read = VisageStack.normaliseLayer(stored);
                check(kit.describe(switchStates(read.changes)) === kit.describe({ ring: "on", light: "on", oldRing: false, oldLight: false }), `An old layer should read as on; got ${kit.describe(read.changes)}.`);
                check(read.changes.ring.colors.ring === "#ff0000" && read.changes.light.dim === 10, "Reading an old layer should keep its settings.");
                check(kit.describe(stored) === untouched, `Reading changed the stored layer: ${kit.describe(stored)}.`);

                const current = { id: "new", changes: { ring: { state: "off" } } };
                check(VisageStack.normaliseLayer(current) === current, "A layer already in the current shape should be returned as it is.");
            },
        },
        {
            name: "The ring and light a Visage writes to a token for each state",
            async run() {
                const { VisageDataModel } = await kit.importModuleFile(DATA_MODEL_MODULE_PATH);
                const on = { state: "on", colors: { ring: "#ff0000", background: null }, subject: { texture: "", scale: 1 }, effects: 2 };
                const ring = VisageDataModel.tokenRing(on);
                check(ring?.enabled === true && ring.effects === 2 && !("state" in ring), `A ring switched on should be written with enabled and its settings; got ${kit.describe(ring)}.`);
                const off = VisageDataModel.tokenRing({ state: "off", colors: { ring: "#ff0000" } });
                check(off?.enabled === false && !off.subject?.texture && off.colors?.ring == null, `A ring switched off should be Foundry's default ring, disabled; got ${kit.describe(off)}.`);
                check(VisageDataModel.tokenRing({ state: "inherit" }) === null && VisageDataModel.tokenRing(undefined) === null, "An inherited ring should leave the token's ring alone.");

                const light = VisageDataModel.tokenLight({ state: "on", dim: 10, bright: 5 });
                check(light?.dim === 10 && !("state" in light), `A light switched on should be written with its settings; got ${kit.describe(light)}.`);
                const dark = VisageDataModel.tokenLight({ state: "off", dim: 10 });
                check(dark?.dim === 0 && dark.bright === 0, `A light switched off should give no light; got ${kit.describe(dark)}.`);
                check(VisageDataModel.tokenLight({ dim: 10 }) === null, "A light without a state should leave the token's light alone.");
            },
        },
    ];

    const suite = { title: "Data and migration", tests: TESTS, beforeAll, beforeEach, afterEach, afterAll };

    globalThis.VisageDataSuite = {
        title: suite.title,
        tests: TESTS.map((test) => test.name),
        run: (options) => kit.runSuite(suite, options),
    };

    // The automated runner sets this flag before injecting the file and calls run() itself.
    if (!globalThis.VISAGE_TEST_RUNNER) globalThis.VisageDataSuite.run().then((report) => kit.printReport(suite.title, report));
})();
