/**
 * @file Who sees a layer: the audience stored on a layer in a token's stack.
 * @module visage
 */

import { VisageDataModel } from "../data/visage-data-model.js";

/**
 * The parts of a Visage's changes that a layer with an audience shows, by group. Each group is
 * named for what a user sees change (the Stage 10 interface lists them).
 */
const SHOWN = Object.freeze({
    image: (c) => Boolean(c.texture?.src) || c.scale != null || c.mirrorX != null || c.mirrorY != null || c.texture?.anchorX != null || c.texture?.anchorY != null || c.texture?.fit != null,
    opacity: (c) => c.alpha != null,
    name: (c) => Boolean(c.name),
    ring: (c) => isSwitched(c.ring),
    effects: (c) => hasEffects(c, "visual"),
    sounds: (c) => hasEffects(c, "audio"),
});

/**
 * The parts a layer with an audience leaves out, for everyone: each is shared by every user
 * (size and rotation lock decide movement and measurement, light and Token Magic FX filters are
 * drawn for everyone, the portrait is the actor's), or can't yet follow an audience (Dylan's
 * Animated Tokens sprite sheets).
 */
const LEFT_OUT = Object.freeze({
    size: (c) => c.width != null || c.height != null || c.depth != null,
    disposition: (c) => c.disposition != null,
    light: (c) => isSwitched(c.light) || Object.values(c.flags?.["rmu-lighting-vision"] ?? {}).some((value) => value != null),
    rotationLock: (c) => c.lockRotation != null,
    portrait: (c) => Boolean(c.portrait),
    filters: (c) => hasEffects(c, "tmfx"),
    animation: (c) => c.flags?.["dylans-animated-tokens"]?.spritesheet === true,
});

/** The keys of a layer's changes kept for a layer with an audience (see visualChanges). */
const VISUAL_KEYS = Object.freeze(["name", "alpha", "texture", "scale", "mirrorX", "mirrorY", "ring", "effects"]);

/** A region rule's region: a name or id with its spaces trimmed, or null for any region. */
function regionKey(value) {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

/** Whether a ring or light is switched on or off (not inherited). */
function isSwitched(part) {
    const { ON, OFF } = VisageDataModel.SWITCH;
    return part?.state === ON || part?.state === OFF;
}

/** Whether a Visage has an effect of a type that is switched on. */
function hasEffects(changes, type) {
    return (changes.effects ?? []).some((effect) => effect?.type === type && !effect.disabled);
}

/**
 * A layer's audience says which tokens it is shown to. What a client shows depends on the tokens
 * its user is looking through (the viewers): a layer is shown on that client if any viewer is in
 * its audience, as Foundry joins the vision of several controlled tokens.
 *
 * An audience is stored on the layer (`layer.audience`) as one of:
 * - nothing (no `audience` key): everyone, as every layer without an audience;
 * - `{ kind: "only", tokens: [ids] }`: only these tokens;
 * - `{ kind: "except", tokens: [ids] }`: everyone except these tokens;
 * - `{ kind: "region", region: name | null }`: the tokens inside a region attached to the token
 *   wearing the layer (the bearer), found by name or id among the bearer's own regions, or inside
 *   any of them (null). A region that doesn't exist yet, or no longer does, has no tokens inside.
 *   Which tokens are inside isn't known here: it comes from the client asking (see isShownTo).
 *
 * Tokens are listed by id, on the scene of the token wearing the layer. Several tokens of one
 * actor (guards, say) are separate tokens, so the actor can't be the key. An id for a token that
 * no longer exists stays in the list and never matches.
 *
 * Only an overlay can have an audience: an identity is who the token is, so everyone sees it.
 *
 * Layers everyone sees, and "everyone except" layers (most users see those), make up the public
 * stack, which is what the token's document shows. "Only" and region layers are never part of
 * it: each client that should see one shows it itself.
 *
 * A layer with an audience shows only its visual changes (image, opacity, name, ring, effects and
 * sounds); what it leaves out (see split) reaches nobody, including the public stack, so the
 * tokens an "everyone except" layer is hidden from don't see it change size, say. The layer keeps
 * those changes, so showing it to everyone again brings them back.
 *
 * Everything here is a pure function of its arguments.
 */
export class VisageAudience {
    /** The kinds of audience, other than everyone. */
    static KINDS = Object.freeze({
        ONLY: "only",
        EXCEPT: "except",
        REGION: "region",
    });

    /** The most tokens an audience may list. */
    static MAX_TOKENS = 200;

    /**
     * An audience in its stored shape: the kind, and the token ids sorted with no repeats (or, for
     * a region rule, the region's name or id trimmed, or null for any region). Null stands for
     * everyone: no audience, an "everyone except" list with no tokens, or anything that isn't an
     * audience. An "only" list with no tokens is kept (a layer nobody sees for now).
     * @param {Object|null|undefined} audience
     * @returns {{kind: string, tokens: string[]}|{kind: string, region: string|null}|null}
     */
    static normalise(audience) {
        if (!audience || typeof audience !== "object") return null;
        const { kind, tokens } = audience;
        if (kind === this.KINDS.REGION) return { kind, region: regionKey(audience.region) };
        if (!Object.values(this.KINDS).includes(kind) || !Array.isArray(tokens)) return null;

        const ids = [...new Set(tokens.filter((id) => typeof id === "string" && id.length > 0))].sort();
        if (kind === this.KINDS.EXCEPT && ids.length === 0) return null;
        return { kind, tokens: ids };
    }

    /**
     * Whether an audience is already in its stored shape (so reading it needs no copy).
     * @param {Object|null|undefined} audience
     * @returns {boolean}
     */
    static isNormal(audience) {
        if (audience === undefined || audience === null) return true;
        const normal = this.normalise(audience);
        return normal !== null && JSON.stringify(normal) === JSON.stringify(audience);
    }

    /**
     * Why an audience sent to the stack writer can't be stored, or null if it can. Null (for
     * everyone) is accepted. Unlike `normalise`, this refuses rather than repairs: the stack
     * writer must not store something other than what was asked for.
     * @param {*} audience
     * @returns {string|null}
     */
    static problem(audience) {
        if (audience === null) return null;
        if (!audience || typeof audience !== "object" || Array.isArray(audience)) return "it isn't an audience";
        if (!Object.values(this.KINDS).includes(audience.kind)) return `"${audience.kind}" isn't a kind of audience`;
        if (audience.kind === this.KINDS.REGION) {
            return audience.region === null || audience.region === undefined || typeof audience.region === "string" ? null : "its region isn't a name or an id";
        }
        if (!Array.isArray(audience.tokens)) return "its tokens aren't a list";
        if (!audience.tokens.every((id) => typeof id === "string" && id.length > 0)) return "its tokens aren't all token ids";
        if (audience.tokens.length > this.MAX_TOKENS) return `it lists more than ${this.MAX_TOKENS} tokens`;
        return null;
    }

    /**
     * Whether two audiences are the same once normalised (null and an empty "except" list both
     * mean everyone).
     * @param {Object|null|undefined} a
     * @param {Object|null|undefined} b
     * @returns {boolean}
     */
    static same(a, b) {
        return JSON.stringify(this.normalise(a)) === JSON.stringify(this.normalise(b));
    }

    /**
     * Whether a layer's audience is a region rule (see the class description).
     * @param {Object} layer
     * @returns {boolean}
     */
    static isRegion(layer) {
        return this.normalise(layer?.audience)?.kind === this.KINDS.REGION;
    }

    /**
     * Whether a region is one a region rule names: any region for a rule without a name, or one
     * whose name or id is the rule's (as the automation's region condition matches). Whether the
     * region is attached to the bearer is for the caller to check.
     * @param {{kind: string, region: string|null}} rule - A region rule, normalised.
     * @param {{id: string, name: string}} region - A region (a RegionDocument, say).
     * @returns {boolean}
     */
    static matchesRegion(rule, region) {
        if (!region) return false;
        return rule.region === null || region.id === rule.region || region.name === rule.region;
    }

    /**
     * Whether everyone sees a layer (it has no audience).
     * @param {Object} layer
     * @returns {boolean}
     */
    static isEveryone(layer) {
        return this.normalise(layer?.audience) === null;
    }

    /**
     * Whether a layer is part of the public stack (the token's document): everyone sees it, or
     * everyone except some tokens.
     * @param {Object} layer
     * @returns {boolean}
     */
    static isPublic(layer) {
        const audience = this.normalise(layer?.audience);
        return audience === null || audience.kind === this.KINDS.EXCEPT;
    }

    /**
     * Whether a layer is shown to a set of viewers (the tokens a user is looking through). With
     * no viewers, the user sees the public stack.
     *
     * A region layer is shown when a viewer is inside one of the bearer's regions the rule names.
     * Those tokens come from `regions.tokensInside(rule)`, which the client asking provides for
     * the bearer (a Set of token ids); without it, a region layer is shown to nobody.
     * @param {Object} layer
     * @param {Set<string>|string[]} viewerIds
     * @param {{tokensInside: (rule: Object) => Set<string>}|null} [regions=null]
     * @returns {boolean}
     */
    static isShownTo(layer, viewerIds, regions = null) {
        const audience = this.normalise(layer?.audience);
        if (audience === null) return true;

        const viewers = [...viewerIds];
        if (viewers.length === 0) return audience.kind === this.KINDS.EXCEPT;

        if (audience.kind === this.KINDS.REGION) {
            const inside = regions?.tokensInside?.(audience);
            return Boolean(inside) && viewers.some((id) => inside.has(id));
        }

        const listed = new Set(audience.tokens);
        if (audience.kind === this.KINDS.ONLY) return viewers.some((id) => listed.has(id));
        return viewers.some((id) => !listed.has(id));
    }

    /**
     * What a Visage would show to an audience, and what it would leave out, by group (see SHOWN
     * and LEFT_OUT). Works on a Visage's `changes` as saved or on a layer's: an inherited ring or
     * light is in neither list, and a wildcard image path counts as an image. Macros are in
     * neither: they run once, for the user who applies the Visage.
     * @param {Object|null|undefined} changes
     * @returns {{shown: string[], leftOut: string[]}}
     */
    static split(changes) {
        const c = changes ?? {};
        const groups = (tests) => Object.entries(tests).filter(([, test]) => test(c)).map(([group]) => group);
        return { shown: groups(SHOWN), leftOut: groups(LEFT_OUT) };
    }

    /**
     * Every part an audience can show, and every part it leaves out, in the order split lists them.
     * @type {{shown: string[], leftOut: string[]}}
     */
    static get GROUPS() {
        return { shown: Object.keys(SHOWN), leftOut: Object.keys(LEFT_OUT) };
    }

    /**
     * Whether a Visage has anything an audience can be shown. One that doesn't can't be given
     * an audience.
     * @param {Object|null|undefined} changes
     * @returns {boolean}
     */
    static canShow(changes) {
        return this.split(changes).shown.length > 0;
    }

    /**
     * A copy of a layer's changes with only what an audience is shown (see split).
     * @param {Object|null|undefined} changes
     * @returns {Object}
     */
    static visualChanges(changes) {
        const kept = {};
        for (const key of VISUAL_KEYS) {
            if (changes && Object.hasOwn(changes, key)) kept[key] = foundry.utils.deepClone(changes[key]);
        }
        return kept;
    }

    /**
     * Layers ready to compose: a layer with an audience is replaced by a copy holding only its
     * visual changes, so what it leaves out reaches nobody; other layers are passed as they are.
     * @param {Object[]} layers
     * @returns {Object[]}
     */
    static forComposing(layers) {
        return (layers ?? []).map((layer) => (this.isEveryone(layer) ? layer : { ...layer, changes: this.visualChanges(layer.changes) }));
    }

    /**
     * The public stack, ready to compose: what the token's document shows.
     * @param {Object[]} stack
     * @returns {Object[]}
     */
    static publicComposition(stack) {
        return this.forComposing(this.publicLayers(stack));
    }

    /**
     * The public stack: the layers the token's document shows, in the stack's order.
     * @param {Object[]} stack
     * @returns {Object[]}
     */
    static publicLayers(stack) {
        return (stack ?? []).filter((layer) => this.isPublic(layer));
    }

    /**
     * The layers shown to a set of viewers, in the stack's order (see isShownTo).
     * @param {Object[]} stack
     * @param {Set<string>|string[]} viewerIds
     * @param {{tokensInside: (rule: Object) => Set<string>}|null} [regions=null] - For region layers.
     * @returns {Object[]}
     */
    static visibleLayers(stack, viewerIds, regions = null) {
        return (stack ?? []).filter((layer) => this.isShownTo(layer, viewerIds, regions));
    }
}
