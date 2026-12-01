/**
 * Visage test profile for Pathfinder Second Edition (pf2e).
 *
 * Loaded by the runner after tests/lib/browser-helpers.js when the world's system is `pf2e`. Holds
 * the values that differ between game systems, so the suites stay system-neutral. A test that needs
 * a value the profile does not provide is skipped. `npm test -- --describe` prints the actor types,
 * status ids and data paths a profile can draw on.
 */
globalThis.VisageTestSystem = {
    id: "pf2e",

    /** Actor types to try first when creating fixture actors (others are tried afterwards). */
    actorTypes: ["npc", "character"],

    /** A status id the system defines, used by status automation tests (actor.toggleStatusEffect). */
    statusId: "prone",

    /** Where the actor's current and maximum hit points live, used by attribute automation tests. */
    hitPoints: { value: "system.attributes.hp.value", max: "system.attributes.hp.max" },

    /**
     * The actor's creature size, and a larger value to change it to, used by tests of a system
     * resizing a token while a Visage is active. Tests first check whether the system resizes
     * tokens at all, and skip if it doesn't.
     */
    size: { path: "system.traits.size.value", larger: "lg" },
};
