/**
 * @file Who sees a layer: the audience stored on a layer in a token's stack.
 * @module visage
 */

/**
 * A layer's audience says which tokens it is shown to. What a client shows depends on the tokens
 * its user is looking through (the viewers): a layer is shown on that client if any viewer is in
 * its audience, as Foundry joins the vision of several controlled tokens.
 *
 * An audience is stored on the layer (`layer.audience`) as one of:
 * - nothing (no `audience` key): everyone, as every layer without an audience;
 * - `{ kind: "only", tokens: [ids] }`: only these tokens;
 * - `{ kind: "except", tokens: [ids] }`: everyone except these tokens.
 *
 * Tokens are listed by id, on the scene of the token wearing the layer. Several tokens of one
 * actor (guards, say) are separate tokens, so the actor can't be the key. An id for a token that
 * no longer exists stays in the list and never matches.
 *
 * Only an overlay can have an audience: an identity is who the token is, so everyone sees it.
 *
 * Layers everyone sees, and "everyone except" layers (most users see those), make up the public
 * stack, which is what the token's document shows. "Only" layers are never part of it: each
 * client that should see one shows it itself.
 *
 * Everything here is a pure function of its arguments.
 */
export class VisageAudience {
    /** The kinds of audience, other than everyone. */
    static KINDS = Object.freeze({
        ONLY: "only",
        EXCEPT: "except",
    });

    /** The most tokens an audience may list. */
    static MAX_TOKENS = 200;

    /**
     * An audience in its stored shape: the kind, and the token ids sorted with no repeats. Null
     * stands for everyone: no audience, an "everyone except" list with no tokens, or anything that
     * isn't an audience. An "only" list with no tokens is kept (a layer nobody sees for now).
     * @param {Object|null|undefined} audience
     * @returns {{kind: string, tokens: string[]}|null}
     */
    static normalise(audience) {
        if (!audience || typeof audience !== "object") return null;
        const { kind, tokens } = audience;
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
        if (!normal || Object.keys(audience).length !== 2) return false;
        return normal.kind === audience.kind && normal.tokens.length === audience.tokens.length && normal.tokens.every((id, i) => id === audience.tokens[i]);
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
        const x = this.normalise(a);
        const y = this.normalise(b);
        if (!x || !y) return x === y;
        return x.kind === y.kind && x.tokens.length === y.tokens.length && x.tokens.every((id, i) => id === y.tokens[i]);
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
     * @param {Object} layer
     * @param {Set<string>|string[]} viewerIds
     * @returns {boolean}
     */
    static isShownTo(layer, viewerIds) {
        const audience = this.normalise(layer?.audience);
        if (audience === null) return true;

        const viewers = [...viewerIds];
        if (viewers.length === 0) return audience.kind === this.KINDS.EXCEPT;

        const listed = new Set(audience.tokens);
        if (audience.kind === this.KINDS.ONLY) return viewers.some((id) => listed.has(id));
        return viewers.some((id) => !listed.has(id));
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
     * The layers shown to a set of viewers, in the stack's order.
     * @param {Object[]} stack
     * @param {Set<string>|string[]} viewerIds
     * @returns {Object[]}
     */
    static visibleLayers(stack, viewerIds) {
        return (stack ?? []).filter((layer) => this.isShownTo(layer, viewerIds));
    }
}
