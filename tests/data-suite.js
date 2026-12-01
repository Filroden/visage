/**
 * Visage data and migration test suite.
 *
 * Runs inside a Foundry world as a Game Master and exercises Visage's storage layer (`VisageData`,
 * published as `game.modules.get("visage").api.Data`) and its world migration:
 * - legacy local storage shapes (arrays with no ids, objects keyed by index) are repaired into
 *   distinct, stable, 16-character ids, with stale keys removed;
 * - save, delete, restore and destroy work for local and global Visages, and each local write is
 *   a single actor update;
 * - repairs are not written when the user does not own the actor;
 * - an interrupted v5.10 migration is recovered from its backup.
 *
 * Each test creates its own temporary actor and deletes it afterwards. Legacy data shapes are
 * written straight into the actor's flags, bypassing Visage's data model, which is how genuinely
 * old data looks. Leftovers from an interrupted run are cleared before the next run starts.
 *
 * The migration test runs Visage's whole-world migration. Every step of it is meant to be safe to
 * repeat, but it does touch every actor and every unlinked token in the world, so run this suite in
 * test worlds.
 *
 * This file is self-contained rather than sharing helpers with visage-suite.js, so it can also be
 * pasted on its own into a Script macro and executed. The automated runner (`npm test`, see
 * tests/README.md) injects it after the token suite.
 */
(() => {
    const MODULE_ID = "visage";
    const FLAG_KEY = "alternateVisages";
    const BACKUP_FLAG_KEY = "migrationBackup_v510";
    const MIGRATION_MODULE_PATH = `modules/${MODULE_ID}/src/data/visage-migration.js`;

    /** Foundry ids are 16 letters or digits; repaired local Visages are keyed by such ids. */
    const ID_LENGTH = 16;

    /** Polling for writes that Visage makes in the background, and the timeout for them. */
    const POLL_INTERVAL_MS = 50;
    const EXPECT_TIMEOUT_MS = 4000;

    /**
     * How long to wait when checking that something does not happen (no polling can prove an
     * absence). Long enough for a background write to have been issued.
     */
    const QUIET_PERIOD_MS = 500;

    const FIXTURE_ACTOR_NAME = "Visage Test Data Actor";
    const GLOBAL_TEST_ID = "VisageTestGlobCr";
    const RECOVERED_ID = "VisageTestRecovr";
    const EXISTING_ID = "VisageTestHasId1";
    const MISPLACED_ID = "VisageTestWrongK";
    const PREFERRED_ACTOR_TYPES = ["npc", "creature", "character"];

    // ======================================================================
    // Small utilities
    // ======================================================================

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    const Data = () => game.modules.get(MODULE_ID)?.api?.Data;

    const rawLocal = (actor) => actor.getFlag(MODULE_ID, FLAG_KEY) ?? {};

    const isRepairedKey = (key) => key.length === ID_LENGTH;

    function check(condition, message) {
        if (!condition) throw new Error(message);
    }

    /** Waits until the predicate holds, or throws with the message once the timeout passes. */
    async function expectEventually(predicate, message) {
        const deadline = performance.now() + EXPECT_TIMEOUT_MS;
        while (performance.now() <= deadline) {
            if (predicate()) return;
            await sleep(POLL_INTERVAL_MS);
        }
        throw new Error(message());
    }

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

    const legacyEntry = (label, extra = {}) => ({ label, mode: "identity", changes: {}, ...extra });

    // ======================================================================
    // Fixtures
    // ======================================================================

    function orderedActorTypes() {
        const types = (game.documentTypes?.Actor ?? []).filter((type) => type !== "base");
        const preferred = PREFERRED_ACTOR_TYPES.filter((type) => types.includes(type));
        return [...preferred, ...types.filter((type) => !preferred.includes(type))];
    }

    /** Systems define their own actor types and some reject a bare creation, so each is tried in turn. */
    async function createFixtureActor() {
        let lastError = null;
        for (const type of orderedActorTypes()) {
            try {
                const actor = await Actor.implementation.create({ name: FIXTURE_ACTOR_NAME, type });
                if (actor) return actor;
            } catch (error) {
                lastError = error;
            }
        }
        throw new Error(`Could not create a test actor in this system: ${lastError?.message ?? "no actor types"}`);
    }

    async function removeLeftovers() {
        const actors = game.actors.filter((actor) => actor.name === FIXTURE_ACTOR_NAME);
        if (actors.length) await Actor.implementation.deleteDocuments(actors.map((actor) => actor.id));
        await Data().destroy(GLOBAL_TEST_ID);
    }

    // ======================================================================
    // Tests
    // ======================================================================

    /** Each test receives a fresh actor with no Visage data, which the runner deletes afterwards. */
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
                await expectEventually(
                    () => Object.keys(rawLocal(actor)).every(isRepairedKey),
                    () => `Stale legacy keys should have been removed; found ${Object.keys(rawLocal(actor)).join(", ")}.`,
                );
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
                await expectEventually(
                    () => Object.keys(rawLocal(actor)).every(isRepairedKey),
                    () => "The repaired id was not written back to the actor.",
                );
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
                        await sleep(QUIET_PERIOD_MS);
                    });
                    check(count === 0, `Expected no write when the user does not own the actor; got ${count}.`);
                } finally {
                    delete actor.isOwner;
                }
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
    ];

    // ======================================================================
    // Runner
    // ======================================================================

    function environmentSummary() {
        return {
            world: game.world.id,
            system: `${game.system.id} ${game.system.version}`,
            foundry: game.version,
            visage: game.modules.get(MODULE_ID)?.version ?? null,
        };
    }

    function preflightProblem() {
        if (!Data()) return "Visage is not active in this world.";
        if (!game.user.isGM) return "The data suite must be run by a Game Master.";
        return null;
    }

    async function runTest(test) {
        let actor = null;
        try {
            actor = await createFixtureActor();
            await test.run(actor);
            return { name: test.name, passed: true };
        } catch (error) {
            return { name: test.name, passed: false, error: error?.message ?? String(error) };
        } finally {
            await actor?.delete().catch(() => {});
        }
    }

    /**
     * Runs the tests and returns a plain, serialisable report.
     * @param {Object} [options]
     * @param {string} [options.only] - Case-insensitive text; only tests whose name contains it run.
     */
    async function run({ only = "" } = {}) {
        const environment = environmentSummary();
        const problem = preflightProblem();
        if (problem) return { environment, error: problem, results: [] };

        const filter = only.toLowerCase();
        const selected = TESTS.filter((test) => test.name.toLowerCase().includes(filter));
        const results = [];
        try {
            await removeLeftovers();
            for (const test of selected) results.push(await runTest(test));
        } catch (error) {
            return { environment, error: error?.message ?? String(error), results };
        } finally {
            await removeLeftovers().catch((error) => console.error(`${MODULE_ID} | data test cleanup failed`, error));
        }
        return { environment, error: null, results };
    }

    /** Console and notification output for a manual (macro) run. */
    function report({ environment, error, results }) {
        console.group(`${MODULE_ID} | Data suite in ${environment.world} (${environment.system})`);
        if (error) console.error(`${MODULE_ID} | ${error}`);
        for (const result of results) {
            if (result.passed) console.log(`${MODULE_ID} | PASS ${result.name}`);
            else console.error(`${MODULE_ID} | FAIL ${result.name}: ${result.error}`);
        }
        const failed = results.filter((result) => !result.passed).length + (error ? 1 : 0);
        console.log(`${MODULE_ID} | ${results.length - failed} passed, ${failed} failed`);
        console.groupEnd();
        const message = failed ? `Visage data tests: ${failed} failed. See the console.` : `Visage data tests: all ${results.length} passed.`;
        if (failed) ui.notifications.error(message);
        else ui.notifications.info(message);
    }

    globalThis.VisageDataSuite = { run, tests: TESTS.map((test) => test.name) };

    // The automated runner sets this flag before injecting the file and calls run() itself.
    if (!globalThis.VISAGE_TEST_RUNNER) run().then(report);
})();
