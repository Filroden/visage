/**
 * Visage test profile used when no profile exists for the world's system.
 *
 * Provides only the generic fixture settings, so every test that needs system-specific values is
 * skipped. Copy one of the other profiles to add a system.
 */
globalThis.VisageTestSystem = {
    id: "default",

    /** Actor types to try first when creating fixture actors (others are tried afterwards). */
    actorTypes: ["npc", "creature", "character"],
};
