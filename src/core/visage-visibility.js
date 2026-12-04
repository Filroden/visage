/**
 * @file Which Visages a user may use: the one rule that apply, remove, toggleLayer, revert, the
 * Selector's "Clear All" and the stack writer all enforce.
 * @module visage
 */

import { VisageData } from "../data/visage-data.js";

/**
 * A GM may use every Visage. A player may not use a private global Visage, or a local Visage set
 * to hidden from players (one the GM applies to show a change the player shouldn't control).
 *
 * The rule takes the user to check rather than always reading `game.user`, because the stack
 * writer runs on the GM's client and checks each change against the user who asked for it.
 */
export class VisageVisibility {
    /**
     * Finds a Visage by id: the actor's own (local) Visages first, then the global library.
     * @param {Actor|null} actor - The token's actor (for an unlinked token, the token's own copy).
     * @param {string} visageId
     * @returns {{data: Object, source: "local"|"global"}|null} Null if no Visage has this id.
     */
    static find(actor, visageId) {
        const localDict = VisageData.getLocalDictionary(actor);
        if (localDict[visageId]) return { data: foundry.utils.deepClone(localDict[visageId]), source: "local" };

        // Without an actor, getVisage reads only the global library
        const global = VisageData.getVisage(visageId);
        return global ? { data: global, source: "global" } : null;
    }

    /**
     * Whether a user is barred from a Visage.
     * @param {{data: Object, source: string}} found - From find.
     * @param {User} [user=game.user]
     * @returns {boolean}
     */
    static isHiddenFrom({ data, source }, user = game.user) {
        if (user.isGM) return false;
        if (source === "global") return !data.public;
        return data.playerVisibility === "hidden";
    }

    /**
     * The ids of the layers in a stack whose Visage is hidden from a user (always none for a GM).
     * A layer whose Visage no longer exists isn't counted: nothing enforces it, so a revert
     * clears it.
     * @param {Actor|null} actor - The token's actor.
     * @param {Object[]} stack - The token's active stack.
     * @param {User} [user=game.user]
     * @returns {string[]}
     */
    static hiddenLayerIds(actor, stack, user = game.user) {
        if (user.isGM) return [];

        return stack
            .filter((layer) => {
                const found = this.find(actor, layer.id);
                return found && this.isHiddenFrom(found, user);
            })
            .map((layer) => layer.id);
    }
}
