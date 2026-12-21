/**
 * @file Each client's own view of tokens wearing layers with an audience.
 * @module visage
 */

import { MODULE_ID } from "./visage-constants.js";
import { VisageAudience } from "./visage-audience.js";
import { VisageComposer } from "./visage-composer.js";
import { VisageStack } from "./visage-stack.js";

/**
 * The token data a client may show differently from the token's document: the image (path,
 * scale, mirroring, anchors and fit), opacity, name and dynamic ring. Size can't be among them:
 * core sends size changes to the server, because size drives movement, collisions and regions.
 */
const VIEW_PATHS = Object.freeze([
    "texture.src",
    "texture.scaleX",
    "texture.scaleY",
    "texture.anchorX",
    "texture.anchorY",
    "texture.fit",
    "alpha",
    "name",
    "ring.enabled",
    "ring.colors.ring",
    "ring.colors.background",
    "ring.effects",
    "ring.subject.texture",
    "ring.subject.scale",
]);

/**
 * The id of the token a region is attached to, or null. The field may hold the id or, once
 * prepared, the token itself.
 */
function attachedTokenId(region) {
    const token = region?.attachment?.token;
    return (typeof token === "string" ? token : token?.id) ?? null;
}

/** The paths whose prepared values are Colors. */
const COLOUR_PATHS = new Set(["ring.colors.ring", "ring.colors.background"]);

/** A value in a form that compares the same whether it is a Color, a hex string or a number. */
function comparable(value) {
    if (value instanceof foundry.utils.Color) return Number(value);
    if (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value)) return Number(foundry.utils.Color.from(value));
    return value ?? null;
}

const sameValue = (a, b) => comparable(a) === comparable(b);

/**
 * Removes a path from an update, given flat (`"texture.src"`), nested (`{ texture: { src } }`)
 * or partly flat (`{ "texture": { "src" } }` inside `{ "ring.subject": {...} }`).
 */
function removePath(changes, path) {
    if (Object.hasOwn(changes, path)) {
        delete changes[path];
        return;
    }
    const parts = path.split(".");
    for (let i = parts.length - 1; i > 0; i--) {
        const head = parts.slice(0, i).join(".");
        const container = Object.hasOwn(changes, head) ? changes[head] : foundry.utils.getProperty(changes, head);
        if (!container || typeof container !== "object") continue;
        const tail = parts.slice(i);
        const parent = tail.length > 1 ? foundry.utils.getProperty(container, tail.slice(0, -1).join(".")) : container;
        if (parent && typeof parent === "object" && Object.hasOwn(parent, tail.at(-1))) {
            delete parent[tail.at(-1)];
            return;
        }
    }
}

/**
 * Shows each client its own view of tokens whose stack has layers with an audience.
 *
 * The token's document holds the public appearance (see VisageAudience). On each client, the
 * viewers are the tokens its user is looking through:
 * - the tokens the user controls on the viewed scene;
 * - with none controlled, for a player, the tokens with sight whose actor they own and the GM
 *   hasn't hidden (any they own and can see, on a scene without token vision). Foundry's vision also looks through tokens the player only
 *   observes, but an audience names tokens, so a player who observes another player's character
 *   or a shared token would see overlays meant only for it whenever they controlled nothing
 *   (opening Token Config releases the token it configures, for one);
 * - with none controlled, for a GM, no tokens: the GM sees the public appearance, and every
 *   region layer (the GM runs an aura and needs to see where it is drawn).
 *
 * A region layer is shown when a viewer is inside one of the regions attached to the bearer that
 * its rule names (see VisageAudience). Which tokens are inside comes from Foundry's own region
 * membership, which every client keeps current as tokens and regions move, so working it out
 * here writes nothing.
 *
 * Where the layers shown to the viewers differ from the public stack, the client composes both
 * and writes the visual fields that differ (VIEW_PATHS) into the token's prepared data, after
 * Foundry's and the system's own preparation. Nothing is written to the document: everything on
 * this client that reads the token (the canvas, the nameplate, the ring, the combat tracker and
 * other modules) sees this client's view, and every other client is unaffected.
 *
 * Token Config's preview is a copy of the document, and shows the stored appearance, as its form
 * does. The `preUpdateToken` guard (stripIllusion) stops this client saving its view by echoing
 * prepared values back to the document.
 *
 * The view is worked out again once per task, after anything that can change it: control, a
 * bearer's stack, a token's sight or ownership, tokens created or deleted, a new scene, and,
 * while a token on the scene has a region layer, any token's regions changing and any region
 * being created, changed or deleted.
 */
export class VisageView {
    /** This client's changes to prepared data, by token id, for the viewed scene. */
    static _overrides = new Map();

    /** Ids of the viewed scene's tokens with at least one layer that has an audience. */
    static _bearers = new Set();

    /** Ids of the bearers with at least one region layer (see VisageAudience.isRegion). */
    static _regionBearers = new Set();

    /**
     * The tokens inside each bearer's regions for each rule, kept while a recompute runs (Foundry
     * can't change them meanwhile), so a token with many layers asks once. Null otherwise.
     * @type {Map<string, Set<string>>|null}
     */
    static _insideCache = null;

    /** The tokens this client's user is looking through, as worked out last. */
    static _viewers = new Set();

    /** The scene the overrides and bearers belong to. */
    static _sceneId = null;

    static _timer = null;

    static _installed = false;

    /** Functions called after every recompute (see afterRecompute). */
    static _listeners = [];

    /**
     * Wraps token data preparation and starts listening for changes to the view. Called once, at
     * `setup`, when every module has set its token document class.
     */
    static initialize() {
        if (this._installed) return;
        this._installed = true;
        this._wrapPrepareData();

        Hooks.on("canvasReady", () => this._onCanvasReady());
        Hooks.on("canvasTearDown", () => this._clear());
        Hooks.on("controlToken", () => this.schedule());
        Hooks.on("createToken", (doc) => this._onTokenChanged(doc, true));
        Hooks.on("deleteToken", (doc) => this._onTokenDeleted(doc));
        Hooks.on("updateToken", (doc, changes) => this._onTokenChanged(doc, this._changesViewers(changes)));
        for (const hook of ["createRegion", "updateRegion", "deleteRegion"]) Hooks.on(hook, (region) => this._onRegionChanged(region));
        Hooks.on("updateActor", (actor, changes) => {
            if ("ownership" in changes && !game.user.isGM) this.schedule();
        });
        // Switching token vision on or off changes which tokens a player with none selected sees through
        Hooks.on("updateScene", (scene, changes) => {
            if ("tokenVision" in changes && scene === canvas.scene && !game.user.isGM) this.schedule();
        });
    }

    // ==========================================
    // DATA PREPARATION
    // ==========================================

    /**
     * Wraps prepareData on the token document class once, so this client's view is applied after
     * all other preparation, whenever the document is prepared again.
     * @private
     */
    static _wrapPrepareData() {
        const cls = CONFIG.Token.documentClass;
        const wrapped = Symbol.for(`${MODULE_ID}.prepareData`);
        if (cls.prototype[wrapped]) return;

        const original = cls.prototype.prepareData;
        const view = this;
        Object.defineProperty(cls.prototype, wrapped, { value: true });
        cls.prototype.prepareData = function prepareData(...args) {
            const result = original.apply(this, args);
            view._applyOverride(this);
            return result;
        };
    }

    /**
     * Writes this client's view into a token's prepared data. A copy of the document (Token
     * Config's preview, say) isn't the scene's document, and keeps the stored appearance.
     * @param {TokenDocument} doc
     * @private
     */
    static _applyOverride(doc) {
        if (this._overrides.size === 0 || doc.parent?.id !== this._sceneId) return;
        const override = this._overrides.get(doc.id);
        if (!override || doc.parent.tokens.get(doc.id) !== doc) return;

        for (const [path, value] of Object.entries(override)) {
            const prepared = COLOUR_PATHS.has(path) && value != null ? foundry.utils.Color.from(value) : value;
            foundry.utils.setProperty(doc, path, prepared);
        }

        // Core infers the ring's subject from the image while preparing, before this; infer it
        // again from the view's image when the ring names no subject of its own
        const subject = Object.hasOwn(override, "ring.subject.texture") ? override["ring.subject.texture"] : doc._source.ring?.subject?.texture;
        if (doc.ring?.enabled && !subject && typeof doc._inferRingSubjectTexture === "function") {
            doc.ring.subject.texture = doc._inferRingSubjectTexture();
        }
    }

    // ==========================================
    // WORKING OUT THE VIEW
    // ==========================================

    /**
     * Works out the view again at the end of the current task. Foundry changes control one token
     * at a time (a click releases the others first), so this waits until the change is complete.
     */
    static schedule() {
        clearTimeout(this._timer);
        this._timer = setTimeout(() => this.recompute(), 0);
    }

    /**
     * Works out the viewers and each bearer's view now, and refreshes the tokens whose view
     * changed.
     * @returns {TokenDocument[]} The tokens whose view changed.
     */
    static recompute() {
        clearTimeout(this._timer);
        this._timer = null;
        const scene = canvas.ready ? canvas.scene : null;
        if (!scene || scene.id !== this._sceneId) return [];

        this._viewers = this._currentViewers(scene);
        this._insideCache = new Map();

        const changed = [];
        const ids = new Set([...this._bearers, ...this._overrides.keys()]);
        for (const id of ids) {
            const doc = scene.tokens.get(id);
            const next = doc ? this._overrideFor(doc, this._viewers) : null;
            const current = this._overrides.get(id) ?? null;
            if (foundry.utils.equals(next ?? {}, current ?? {})) continue;

            if (next) this._overrides.set(id, next);
            else this._overrides.delete(id);
            if (doc) {
                this._refresh(doc);
                changed.push(doc);
            }
        }

        if (changed.length) {
            if (game.combat) ui.combat?.render();
            Hooks.callAll("visageViewChanged", changed);
        }

        for (const listener of this._listeners) {
            try {
                listener({ viewers: this._viewers, bearers: this._bearers });
            } catch (err) {
                console.error("Visage | Failed to follow a change of view.", err);
            }
        }
        this._insideCache = null;
        return changed;
    }

    /**
     * Calls a function after every recompute of the view, whether or not any token's appearance
     * changed: a layer with an audience can have effects and sounds and nothing else, so the
     * layers shown can change when no appearance does. The function is given the viewers and the
     * viewed scene's tokens with layers that have an audience (ids, as Sets it mustn't change).
     * @param {(view: {viewers: Set<string>, bearers: Set<string>}) => void} listener
     */
    static afterRecompute(listener) {
        if (!this._listeners.includes(listener)) this._listeners.push(listener);
    }

    /**
     * The tokens this client's user is looking through on a scene (see the class description).
     * @param {Scene} scene
     * @returns {Set<string>}
     * @private
     */
    static _currentViewers(scene) {
        const controlled = canvas.tokens.controlled.map((token) => token.document).filter((doc) => doc.parent === scene);
        if (controlled.length) return new Set(controlled.map((doc) => doc.id));
        if (game.user.isGM) return new Set();

        const needsSight = Boolean(scene.tokenVision);
        const seeing = scene.tokens.filter((doc) => !doc.hidden && (!needsSight || doc.sight?.enabled) && doc.actor?.testUserPermission(game.user, "OWNER"));
        return new Set(seeing.map((doc) => doc.id));
    }

    /**
     * The visual fields this client shows differently from a token's document, or null.
     * @param {TokenDocument} doc
     * @param {Set<string>} viewers
     * @returns {Object<string, *>|null} Values by path (see VIEW_PATHS).
     * @private
     */
    static _overrideFor(doc, viewers) {
        const stack = VisageStack.read(doc);
        const shown = this._shownLayers(doc, stack, viewers);
        const everyone = VisageAudience.publicLayers(stack);
        if (shown.length === everyone.length && shown.every((layer, i) => layer.id === everyone[i].id)) return null;

        const originalState = doc.getFlag(MODULE_ID, "originalState");
        if (!originalState) return null;

        const compose = (layers) => {
            const state = VisageComposer._calculateCompositeState(originalState, VisageAudience.forComposing(layers));
            return foundry.utils.flattenObject(VisageComposer._reconstructFinalData(state));
        };
        const publicView = compose(everyone);
        const ownView = compose(shown);

        const override = {};
        for (const path of VIEW_PATHS) {
            if (ownView[path] === undefined || sameValue(publicView[path], ownView[path])) continue;
            override[path] = ownView[path];
        }
        return foundry.utils.isEmpty(override) ? null : override;
    }

    /**
     * Prepares a token again with this client's view and redraws what depends on it.
     * @param {TokenDocument} doc
     * @private
     */
    static _refresh(doc) {
        const token = doc.object;
        if (token && !token.destroyed) {
            const wasRingEnabled = Boolean(doc.ring?.enabled);
            // Resets the document, and the copy of the animated fields the token keeps (which
            // would otherwise put the previous values back on its next animation frame)
            token.stopAnimation({ reset: true });
            token.renderFlags.set({ refreshNameplate: true, refreshRingVisuals: true, redraw: wasRingEnabled !== Boolean(doc.ring?.enabled) });
        } else doc.reset();

        // A combatant copies the token's image and name when it is prepared
        for (const combat of game.combats ?? []) {
            for (const combatant of combat.combatants) if (combatant.tokenId === doc.id) combatant.reset();
        }
    }

    // ==========================================
    // WHICH LAYERS ARE SHOWN
    // ==========================================

    /**
     * Whether a layer on a token is shown to a set of viewers (by default, this client's). A
     * region layer is shown to a GM with nothing controlled; otherwise it is shown when a viewer
     * is inside one of the bearer's regions its rule names (see _tokensInside).
     * @param {TokenDocument} doc - The bearer.
     * @param {Object} layer - A layer on it, or one about to be.
     * @param {Set<string>} [viewers]
     * @returns {boolean}
     * @private
     */
    static _isShown(doc, layer, viewers = this._viewers) {
        if (viewers.size === 0 && game.user.isGM && VisageAudience.isRegion(layer)) return true;
        return VisageAudience.isShownTo(layer, viewers, { tokensInside: (rule) => this._tokensInside(doc, rule) });
    }

    /** The layers of a stack shown to a set of viewers, in its order (see _isShown). @private */
    static _shownLayers(doc, stack, viewers = this._viewers) {
        return (stack ?? []).filter((layer) => this._isShown(doc, layer, viewers));
    }

    /**
     * Whether this client shows a layer on a token now, for a token on the scene it is viewing:
     * a layer already on the token, or one about to be (an apply not yet written).
     * @param {TokenDocument} doc
     * @param {Object} layer
     * @returns {boolean}
     */
    static isShown(doc, layer) {
        return this._isShown(doc, layer);
    }

    /**
     * The layers of a token's stack this client shows now, in its order (see isShown).
     * @param {TokenDocument} doc
     * @param {Object[]} stack - The token's stack (or the stack it is about to have).
     * @returns {Object[]}
     */
    static shownLayers(doc, stack) {
        return this._shownLayers(doc, stack);
    }

    /**
     * The tokens inside the regions attached to a bearer that a region rule names (by name or id,
     * or any of them), as ids. Only the bearer's own regions are searched, so two tokens with
     * regions of the same name don't affect each other. A region that doesn't exist (yet, or any
     * more) has nobody inside.
     * @param {TokenDocument} doc - The bearer.
     * @param {{kind: string, region: string|null}} rule - A region rule, normalised.
     * @returns {Set<string>}
     * @private
     */
    static _tokensInside(doc, rule) {
        const key = `${doc.id}|${rule.region ?? ""}`;
        const cached = this._insideCache?.get(key);
        if (cached) return cached;

        const inside = new Set();
        const scene = doc.parent;
        for (const region of scene?.regions ?? []) {
            if (attachedTokenId(region) !== doc.id || !VisageAudience.matchesRegion(rule, region)) continue;
            const tokens = region.tokens ?? scene.tokens.filter((token) => token.regions?.has(region));
            for (const token of tokens) inside.add(token.id);
        }
        this._insideCache?.set(key, inside);
        return inside;
    }

    // ==========================================
    // WHAT CHANGES THE VIEW
    // ==========================================

    /** @private */
    static _onCanvasReady() {
        this._clear();
        const scene = canvas.scene;
        if (!scene) return;
        this._sceneId = scene.id;
        for (const doc of scene.tokens) this._index(doc);
        this.recompute();
    }

    /**
     * Whether a token's update can change who this client looks through, or (with a region layer
     * on the scene) which tokens are inside a region: core sends a token `_regions` whenever it
     * moves into or out of a region, or a region is created, moved, resized or deleted over it.
     * @param {Object} changes
     * @returns {boolean}
     * @private
     */
    static _changesViewers(changes) {
        if ("sight" in changes || "hidden" in changes || "actorLink" in changes || "actorId" in changes || foundry.utils.hasProperty(changes, "delta.ownership")) return true;
        return "_regions" in changes && this._regionBearers.size > 0;
    }

    /**
     * A region on the viewed scene was created, changed or deleted: with a region layer on the
     * scene, its name, its attachment or the tokens inside it may have changed who sees the layer.
     * (A region changing over a token also updates the token, but a rename or a new attachment
     * doesn't.)
     * @param {RegionDocument} region
     * @private
     */
    static _onRegionChanged(region) {
        if (region.parent?.id === this._sceneId && this._regionBearers.size > 0) this.schedule();
    }

    /**
     * A token on the viewed scene was created or updated: it may have become or stopped being a
     * bearer, or changed who a player looks through.
     * @param {TokenDocument} doc
     * @param {boolean} changesViewers
     * @private
     */
    static _onTokenChanged(doc, changesViewers) {
        if (doc.parent?.id !== this._sceneId) return;
        const wasBearer = this._bearers.has(doc.id);
        const isBearer = this._index(doc);
        if (wasBearer || isBearer || changesViewers) this.schedule();
    }

    /** @private */
    static _onTokenDeleted(doc) {
        if (doc.parent?.id !== this._sceneId) return;
        this._bearers.delete(doc.id);
        this._regionBearers.delete(doc.id);
        this._overrides.delete(doc.id);
        this.schedule();
    }

    /**
     * Records whether a token on the viewed scene is a bearer, and whether it has a region layer.
     * @param {TokenDocument} doc
     * @returns {boolean} Whether it is a bearer.
     * @private
     */
    static _index(doc) {
        const stack = VisageStack.read(doc);
        const isBearer = stack.some((layer) => !VisageAudience.isEveryone(layer));
        const hasRegion = isBearer && stack.some((layer) => VisageAudience.isRegion(layer));
        if (isBearer) this._bearers.add(doc.id);
        else this._bearers.delete(doc.id);
        if (hasRegion) this._regionBearers.add(doc.id);
        else this._regionBearers.delete(doc.id);
        return isBearer;
    }

    /** @private */
    static _clear() {
        clearTimeout(this._timer);
        this._timer = null;
        this._overrides.clear();
        this._bearers.clear();
        this._regionBearers.clear();
        this._insideCache = null;
        this._viewers = new Set();
        this._sceneId = null;
    }

    // ==========================================
    // QUESTIONS AND THE WRITE GUARD
    // ==========================================

    /**
     * Whether this client shows a layer on a token now. A token on a scene this client isn't
     * viewing is seen as the public stack.
     * @param {TokenDocument} doc
     * @param {string} layerId
     * @returns {boolean} False if the token has no such layer.
     */
    static isShownHere(doc, layerId) {
        const layer = VisageStack.read(doc).find((l) => l.id === layerId);
        if (!layer) return false;
        if (doc.parent?.id !== this._sceneId) return VisageAudience.isPublic(layer);
        return this._isShown(doc, layer);
    }

    /**
     * The tokens this client's user is looking through, as last worked out (ids).
     * @returns {string[]}
     */
    static get viewers() {
        return [...this._viewers];
    }

    /**
     * Whether this client's view has been worked out for a token's scene (it is the scene this
     * client has drawn), so the viewers apply to it.
     * @param {TokenDocument} doc
     * @returns {boolean}
     */
    static isViewing(doc) {
        return this._sceneId !== null && doc?.parent?.id === this._sceneId;
    }

    /**
     * Removes from this client's own update any value it would only be saving because this
     * client shows it: a value equal to this client's view and different from the stored one
     * (a module that writes back what it reads from the token, say). A value that matches
     * neither is a real change and is kept, as is one the user sets to the stored value.
     * @param {TokenDocument} doc
     * @param {Object} changes - The update, changed in place.
     * @returns {string[]} The paths removed.
     */
    static stripIllusion(doc, changes) {
        const override = this._overrides.get(doc.id);
        if (!override || doc.parent?.id !== this._sceneId) return [];

        // The ring's subject can be inferred from this client's image without being in the view
        const paths = new Set([...Object.keys(override), "ring.subject.texture"]);
        const flat = foundry.utils.flattenObject(changes);
        const removed = [];
        for (const path of paths) {
            if (!Object.hasOwn(flat, path)) continue;
            const value = flat[path];
            if (sameValue(value, foundry.utils.getProperty(doc, path)) && !sameValue(value, foundry.utils.getProperty(doc._source, path))) {
                removePath(changes, path);
                removed.push(path);
            }
        }
        return removed;
    }
}
