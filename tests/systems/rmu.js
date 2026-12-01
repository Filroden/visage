/**
 * Visage test profile for Rolemaster Unified (rmu).
 *
 * Loaded by the runner after tests/lib/browser-helpers.js when the world's system is `rmu`. Holds
 * the values that differ between game systems, so the suites stay system-neutral. A test that needs
 * a value the profile does not provide is skipped. `npm test -- --describe` prints the actor types,
 * status ids and data paths a profile can draw on.
 */
globalThis.VisageTestSystem = {
    id: "rmu",

    /** Actor types to try first when creating fixture actors (others are tried afterwards). */
    actorTypes: ["Creature"],

    /** A status id the system defines, used by status automation tests (actor.toggleStatusEffect). */
    statusId: "prone",

    /** Where the actor's current and maximum hit points live, used by attribute automation tests. */
    hitPoints: { value: "system.health.hp.value", max: "system.health.hp.max" },

    /**
     * The actor's creature size, and a larger value to change it to, used by tests of a system
     * resizing a token while a Visage is active. Tests first check whether the system resizes
     * tokens at all, and skip if it doesn't.
     *
     * RMU actors store their size either as a word ("Medium") or as the rules' size code ("H" for
     * Huge, one of Mi, D, T, S, M, B, L, H, G, E, I, O and V).
     */
    size: { path: "system.appearance.size", larger: "H" },
};
