/**
 * @file Reads the Visage stack applied to a token.
 * @module visage
 */

import { DATA_NAMESPACE } from "./visage-constants.js";
import { VisageDataModel } from "../data/visage-data-model.js";
import { VisageAudience } from "./visage-audience.js";

/**
 * The one way to read a token's stack: the Visage layers applied to it, stored in the token's
 * `flags.visage.activeStack`, bottom of the stack first.
 *
 * Each layer on a token is a copy of a Visage record, made when the Visage was applied and kept
 * until it is applied again or removed. Visage records are brought up to date by the data model
 * whenever they are loaded, but layers already on tokens never pass through it, so a token can
 * hold layers written by an older version for as long as its Visages stay applied. Every reader
 * goes through `read`, which passes each layer through `normaliseLayer`; a change to a layer's
 * shape then needs handling in that one method, and every reader sees the current shape.
 *
 * Writing stays with the stack writer (`VisageStackWriter`), which writes every token's stack on
 * the active GM's client, and with `VisageComposer`, which writes the stack it composed from.
 */
export class VisageStack {
    /** The token flag holding the stack. */
    static FLAG = "activeStack";

    /**
     * The layers applied to a token, bottom of the stack first.
     *
     * The array is new, so callers may sort or filter it. Layers that needed no change are the
     * stored objects themselves, as Foundry's `getFlag` returns them, so callers must not modify
     * a layer in place (the stack operations build changed copies).
     * @param {Token|TokenDocument|null|undefined} tokenOrDoc - The token (canvas placeable) or its document.
     * @returns {Object[]} The layers, or an empty array for a token without a stack (or no token).
     */
    static read(tokenOrDoc) {
        const tokenDoc = tokenOrDoc instanceof foundry.abstract.Document ? tokenOrDoc : tokenOrDoc?.document;
        const stored = tokenDoc?.flags?.[DATA_NAMESPACE]?.[this.FLAG];
        if (!Array.isArray(stored)) return [];
        return stored.map((layer) => this.normaliseLayer(layer));
    }

    /**
     * Brings a layer written by an older version of Visage up to the current shape. A layer
     * already in the current shape is returned as it is; an older one is copied first, so the
     * token's stored flags aren't changed (the stack is written in the current shape the next
     * time it changes).
     *
     * Before 5.15: the ring and light switches (`ring.enabled`, `light.active`), now `state`.
     *
     * An audience (see VisageAudience) is read in its stored shape: one that isn't an audience,
     * or an "everyone except" list with no tokens, is read as everyone (no `audience` key).
     * @param {Object} layer - A stored layer.
     * @returns {Object} The layer in the current shape.
     */
    static normaliseLayer(layer) {
        const legacySwitches = VisageDataModel.hasLegacySwitches(layer?.changes);
        const oddAudience = Object.hasOwn(layer ?? {}, "audience") && (layer.audience === null || !VisageAudience.isNormal(layer.audience));
        if (!legacySwitches && !oddAudience) return layer;

        const current = foundry.utils.deepClone(layer);
        if (legacySwitches) VisageDataModel.migrateSwitches(current.changes);
        if (oddAudience) {
            const audience = VisageAudience.normalise(current.audience);
            if (audience) current.audience = audience;
            else delete current.audience;
        }
        return current;
    }
}
