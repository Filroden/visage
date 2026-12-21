/**
 * @file The changes Visage makes to a token's stack of layers, as pure functions.
 * @module visage
 */

import { VisageAudience } from "./visage-audience.js";

/**
 * Each change takes the stack (and the token's identity) as they are when the change is written,
 * and returns new values without changing its arguments. None of them reads a token or writes
 * anything; the stack writer (VisageStackWriter) does that.
 *
 * Working from the current stack is what keeps changes from different clients from overwriting
 * each other. A client asks for a change ("add this layer", "remove that one"), and the writer
 * makes it to the stack as it is at that moment. A stack a client built from its own copy of the
 * token could be out of date by then, and writing it would undo whatever reached the token in
 * between.
 *
 * Each change is also safe to repeat: making it twice gives the same result as making it once.
 * The writer relies on this when a request gets no reply and is written by the requesting client
 * instead, in case the GM's client wrote it as well.
 *
 * A stack lists layers from the bottom (index 0, where an identity sits) to the top.
 */
export class VisageStackOps {
    /**
     * Adds a layer. A layer with the same id is replaced, so applying a Visage again refreshes it
     * rather than adding a second copy.
     *
     * The replaced layer's audience is kept when the new layer doesn't say who sees it (has no
     * `audience` key), so refreshing a layer (as the automation does) can't reveal it to tokens
     * it was hidden from. `audience: null` shows the new layer to everyone. A layer that becomes
     * the identity never keeps an audience: an identity is seen by everyone.
     *
     * A region rule isn't kept: it comes from the Visage each time it is applied (see
     * VisageData.toLayer), so a Visage whose rule has been removed loses it on its next apply.
     * @param {{stack: Object[], identity: string|null}} current
     * @param {Object} change
     * @param {Object} change.layer - The layer to add (it must have an `id`). Its `audience`, if
     *   given, is stored normalised (see VisageAudience.normalise).
     * @param {boolean} [change.switchIdentity=false] - The layer becomes the token's identity: the
     *   current identity's layer is removed, and the new layer goes to the bottom of the stack.
     * @param {boolean} [change.clearStack=false] - Every other layer is removed first, and the
     *   layer becomes the identity.
     * @returns {{stack: Object[], identity: string|null}}
     */
    static apply({ stack, identity }, { layer, switchIdentity = false, clearStack = false }) {
        const becomesIdentity = switchIdentity || clearStack;
        const replaced = (stack ?? []).find((l) => l.id === layer.id);

        let next = clearStack ? [] : copyOf(stack);
        if (switchIdentity && identity) next = next.filter((l) => l.id !== identity);
        next = next.filter((l) => l.id !== layer.id);

        const added = foundry.utils.deepClone(layer);
        const kept = VisageAudience.isRegion(replaced) ? null : replaced?.audience;
        const audience = becomesIdentity ? null : Object.hasOwn(layer, "audience") ? layer.audience : kept;
        setAudienceOn(added, audience);
        if (switchIdentity) next.unshift(added);
        else next.push(added);

        return { stack: next, identity: becomesIdentity ? layer.id : (identity ?? null) };
    }

    /**
     * Removes a layer. If it was the identity, the token no longer has one.
     * @param {{stack: Object[], identity: string|null}} current
     * @param {string} layerId
     * @returns {{stack: Object[], identity: string|null, removed: boolean}} `removed` is false (and
     *   nothing changes) when the stack has no such layer.
     */
    static remove({ stack, identity }, layerId) {
        const next = copyOf(stack).filter((l) => l.id !== layerId);
        const removed = next.length !== (stack ?? []).length;
        if (!removed) return { stack: next, identity: identity ?? null, removed };

        return { stack: next, identity: identity === layerId ? null : (identity ?? null), removed };
    }

    /**
     * Switches a layer on or off.
     *
     * This sets the state it is given rather than flipping the current one. The client asking for
     * the change works out on or off from what it shows; if two such requests cross on their way
     * to the writer, flipping would cancel them out, while setting gives the result both asked for.
     * @param {Object[]} stack
     * @param {string} layerId
     * @param {boolean} disabled - True to switch the layer off.
     * @returns {{stack: Object[], changed: boolean}} `changed` is false when the stack has no such
     *   layer or it is already in that state.
     */
    static setDisabled(stack, layerId, disabled) {
        const next = copyOf(stack);
        const layer = next.find((l) => l.id === layerId);
        if (!layer || Boolean(layer.disabled) === disabled) return { stack: next, changed: false };

        layer.disabled = disabled;
        return { stack: next, changed: true };
    }

    /**
     * Sets who sees a layer. Like setDisabled, this sets the audience it is given rather than
     * changing the current one, so it is safe to repeat.
     *
     * This doesn't check that the layer may have an audience (an identity may not); the stack
     * writer does, as it knows which layer is the token's identity.
     * @param {Object[]} stack
     * @param {string} layerId
     * @param {Object|null} audience - The audience (see VisageAudience), or null for everyone.
     * @returns {{stack: Object[], changed: boolean}} `changed` is false when the stack has no such
     *   layer or it already has that audience.
     */
    static setAudience(stack, layerId, audience) {
        const next = copyOf(stack);
        const layer = next.find((l) => l.id === layerId);
        if (!layer || VisageAudience.same(layer.audience, audience)) return { stack: next, changed: false };

        setAudienceOn(layer, audience);
        return { stack: next, changed: true };
    }

    /**
     * Sets the values a layer's effects read from game data (each effect's `resolvedRadius`, see
     * VisageDataPaths.resolveLayerEffects), leaving the rest of the layer as it is. Used when such
     * a value changes while the layer stays applied, so the running effects can be resized rather
     * than played again.
     *
     * Like setDisabled, this sets the values it is given rather than adjusting the current ones,
     * so it is safe to repeat.
     * @param {Object[]} stack
     * @param {string} layerId
     * @param {Object<string, number>} values - The new radius for each effect, by effect id.
     *   Effects not named keep theirs, and a named effect the layer doesn't have is ignored.
     * @returns {{stack: Object[], changed: boolean}} `changed` is false when the stack has no such
     *   layer or every named effect already has its value.
     */
    static setEffectValues(stack, layerId, values) {
        const next = copyOf(stack);
        const effects = next.find((l) => l.id === layerId)?.changes?.effects ?? [];

        let changed = false;
        for (const effect of effects) {
            if (!Object.hasOwn(values, effect.id) || effect.resolvedRadius === values[effect.id]) continue;
            effect.resolvedRadius = values[effect.id];
            changed = true;
        }
        return { stack: next, changed };
    }

    /**
     * Puts the layers in a new order. Layers missing from the order sort as if they were first in
     * it, keeping their places relative to each other (Array.prototype.sort is stable).
     * @param {Object[]} stack
     * @param {string[]} order - Layer ids, bottom to top.
     * @returns {Object[]}
     */
    static reorder(stack, order) {
        const position = (layer) => Math.max(order.indexOf(layer.id), 0);
        return copyOf(stack).sort((a, b) => position(a) - position(b));
    }

    /**
     * Removes every layer except the ones listed, which keep their order. Used for a player's
     * revert, which keeps the layers hidden from that player.
     * @param {{stack: Object[], identity: string|null}} current
     * @param {string[]} keepIds
     * @returns {{stack: Object[], identity: string|null, removedIds: string[]}}
     */
    static keepOnly({ stack, identity }, keepIds) {
        const all = copyOf(stack);
        const next = all.filter((l) => keepIds.includes(l.id));
        const removedIds = all.filter((l) => !keepIds.includes(l.id)).map((l) => l.id);
        const keepsIdentity = identity && keepIds.includes(identity);
        return { stack: next, identity: keepsIdentity ? identity : null, removedIds };
    }
}

/**
 * Stores an audience on a layer (a copy, never a stored layer), normalised. Everyone is stored as
 * no `audience` key, as on layers that never had one.
 */
function setAudienceOn(layer, audience) {
    const normal = VisageAudience.normalise(audience);
    if (normal) layer.audience = normal;
    else delete layer.audience;
}

/** A deep copy, so a change never alters the stack it was given (which may be the token's own data). */
function copyOf(stack) {
    return foundry.utils.deepClone(stack ?? []);
}
