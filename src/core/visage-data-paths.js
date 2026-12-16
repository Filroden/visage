/**
 * @file Reads values from game data by path, checks their type, and lists the paths a document
 * offers. Shared by the automation engine's conditions, by effect settings that can be read from
 * game data, and by the attribute picker, so every part of Visage reads paths and decides what
 * counts as a number the same way.
 * @module visage
 */

/**
 * The prefixes a path can start with, naming where it is read from. A path with no prefix is read
 * from the actor: attribute conditions have always stored actor paths without one.
 */
const PATH_PREFIXES = Object.freeze({
    effect: "@effect.",
    actor: "@actor.",
});

/** Text that is a plain number: optional sign, digits with an optional decimal part, optional exponent. */
const NUMBER_TEXT = /^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i;

/**
 * Text values longer than this are left out of field lists. Long text is usually a description
 * or HTML, which nobody compares against.
 */
const MAX_LISTED_TEXT_LENGTH = 50;

/** The value types a field list can be limited to, as `typeof` names them. */
const LISTABLE_TYPES = new Set(["number", "boolean", "string"]);

export class VisageDataPaths {
    static PREFIXES = PATH_PREFIXES;

    /**
     * Splits a path into where it is read from and the path inside that document.
     * @param {string} path - For example `@effect.flags.rmu.aura.radius` or `system.attributes.hp.value`.
     * @returns {{source: "effect"|"actor", path: string}}
     */
    static parse(path) {
        const text = String(path ?? "").trim();
        if (text.startsWith(PATH_PREFIXES.effect)) return { source: "effect", path: text.slice(PATH_PREFIXES.effect.length) };
        if (text.startsWith(PATH_PREFIXES.actor)) return { source: "actor", path: text.slice(PATH_PREFIXES.actor.length) };
        return { source: "actor", path: text };
    }

    /**
     * A status condition's value test with its paths made relative to the effect it reads. The
     * condition already says which effect the test reads (the ones it matched), so a test's path is
     * written inside the effect (`flags.world.level`). An `@effect.` prefix typed in front is
     * accepted and dropped, so either way of writing it reads the same value.
     * @param {Object} test - The condition's `test`: path, dataType, operator, value, mode and
     *   denominatorPath, as for an attribute condition.
     * @returns {Object} A copy, with `path` and `denominatorPath` relative to the effect.
     */
    static effectTest(test) {
        return { ...test, path: this._withinEffect(test.path), denominatorPath: this._withinEffect(test.denominatorPath) };
    }

    /** A path with any `@effect.` prefix removed. @private */
    static _withinEffect(path) {
        const text = String(path ?? "").trim();
        return text.startsWith(PATH_PREFIXES.effect) ? text.slice(PATH_PREFIXES.effect.length) : text;
    }

    /**
     * Reads a path and returns every value found. An actor path gives at most one value; an
     * effect path gives one for each matched effect that has it. Missing values (undefined or
     * null) are left out, so an empty list means "not found".
     * @param {string} path
     * @param {Object} context
     * @param {Actor} [context.actor] - The actor that actor paths are read from.
     * @param {ActiveEffect[]} [context.effects] - The effects that effect paths are read from.
     * @returns {Array<*>}
     */
    static readAll(path, { actor, effects = [] } = {}) {
        const { source, path: inner } = this.parse(path);
        if (!inner) return [];
        const documents = source === "effect" ? effects : [actor];
        return documents.map((doc) => (doc ? foundry.utils.getProperty(doc, inner) : undefined)).filter((value) => value !== undefined && value !== null);
    }

    /**
     * Reads a path from the actor (or, for an effect path, the first matched effect that has it)
     * and returns the raw value, or undefined if it isn't there.
     * @param {string} path
     * @param {Object} context - As for readAll.
     * @returns {*}
     */
    static read(path, context = {}) {
        return this.readAll(path, context)[0];
    }

    /**
     * The one rule for what counts as a number: a finite number, or text that is just a number
     * ("15", "-2.5", "1e3", with spaces around it allowed). Anything else (empty text, other text,
     * true or false, objects) is not a number.
     *
     * Text has to be accepted: flags have no data model, so the same flag can be written as text
     * by one piece of code and as a number by another. JavaScript's own Number() is not used on
     * its own because it treats empty text as 0 and true and false as 1 and 0, which would let a
     * blank field meet a condition such as "equals 0".
     * @param {*} raw
     * @returns {number|null} The number, or null if the value isn't one.
     */
    static toNumber(raw) {
        if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
        if (typeof raw !== "string") return null;
        const text = raw.trim();
        if (!NUMBER_TEXT.test(text)) return null;
        const number = Number(text);
        return Number.isFinite(number) ? number : null;
    }

    /**
     * Works out a number from a setting that has a value and an optional path. The path wins when
     * it gives a number; when it gives several (an effect path with several matched effects), the
     * largest is used. Otherwise the value is used, if it is a number.
     * @param {Object} setting
     * @param {*} [setting.value] - The value typed in the setting.
     * @param {string} [setting.path] - The path to read, if any.
     * @param {Object} context - As for readAll.
     * @returns {{number: number|null, source: "path"|"value"|"none", found: Array<*>}} `found` holds
     *   the raw values the path gave, for messages explaining why a path wasn't used.
     */
    static resolveNumber({ value, path } = {}, context = {}) {
        const found = path ? this.readAll(path, context) : [];
        const numbers = found.map((raw) => this.toNumber(raw)).filter((number) => number !== null);
        if (numbers.length > 0) return { number: Math.max(...numbers), source: "path", found };

        const fallback = this.toNumber(value);
        if (fallback !== null) return { number: fallback, source: "value", found };
        return { number: null, source: "none", found };
    }

    /**
     * Gives a layer's copy of each effect the values it reads from game data. Only a visual effect
     * sized by radius reads anything (its `radius`, and its `radiusPath` if set); the result is
     * stored on the copy as `resolvedRadius`, or null when neither gives a number, in which case
     * the effect isn't played. Values are worked out when a layer is applied and kept on the layer,
     * so every client, and every restore after a canvas reload, uses the same number without
     * needing the data it came from.
     * @param {Object[]} effects - The layer's effects. They are not changed: new objects are returned
     *   for the effects that read values.
     * @param {Object} context - As for readAll.
     * @returns {Object[]}
     */
    static resolveLayerEffects(effects = [], context = {}) {
        return effects.map((effect) => (this.readsRadius(effect) ? { ...effect, resolvedRadius: this.resolveEffectRadius(effect, context).number } : effect));
    }

    /**
     * The values each effect would now read from game data that differ from what the applied
     * layer stored for it (a different effect now matches, or the value it holds has changed).
     *
     * `inPlace` says whether the running effects can simply be resized: every changed value goes
     * from one number to another. A value that appears (an effect that wasn't drawn now has a
     * radius) or disappears (an effect that was drawn has none, and must stop) needs the layer
     * refreshed instead.
     * @param {Object[]} effects - The Visage's effects, as saved.
     * @param {Object[]} layerEffects - The applied layer's copies of them.
     * @param {Object} context - As for readAll.
     * @returns {{changed: Object<string, number|null>, inPlace: boolean}} The new radius of each
     *   changed effect, by effect id (empty when nothing changed).
     */
    static layerValueChanges(effects = [], layerEffects = [], context = {}) {
        const changed = {};
        let inPlace = true;
        for (const effect of effects) {
            if (!this.readsRadius(effect) || effect.disabled) continue;

            const stored = layerEffects.find((copy) => copy.id === effect.id)?.resolvedRadius ?? null;
            const now = this.resolveEffectRadius(effect, context).number;
            if (now === stored) continue;

            changed[effect.id] = now;
            if (now === null || stored === null) inPlace = false;
        }
        return { changed, inPlace };
    }

    /** Whether an effect is a visual effect sized by radius, and so reads its radius from data. */
    static readsRadius(effect) {
        return effect?.type === "visual" && effect.sizeMode === "radius";
    }

    /**
     * An effect's radius: from its path if that gives a number (the largest, if several matched
     * effects have one), otherwise its typed radius.
     * @returns {{number: number|null, source: "path"|"value"|"none", found: Array<*>}}
     */
    static resolveEffectRadius(effect, context = {}) {
        return this.resolveNumber({ value: effect.radius, path: effect.radiusPath }, context);
    }

    /**
     * The active effects on an actor that match a status condition: an effect whose name, slug or
     * one of its status ids is the condition's status (case ignored, and hyphens in a status id
     * read as spaces, so a typed "dim light" matches "dim-light"). An effect that carries the
     * condition's core status id (`statusId`) matches too.
     *
     * The status condition uses this for whether the status is active, and an `@effect.` path
     * reads from the same list, so "the effect that triggered the rule" always means exactly the
     * effects the condition matched.
     * @param {Actor} actor
     * @param {Object} condition
     * @param {string} [condition.statusId] - A core status id, such as "prone".
     * @param {string} [condition.customStatus] - A typed status, effect name or slug.
     * @returns {ActiveEffect[]}
     */
    static matchingEffects(actor, { statusId, customStatus } = {}) {
        const target = customStatus || statusId;
        if (!actor || !target) return [];
        const searchKey = target.trim().toLowerCase();
        // appliedEffects includes effects carried by the actor's items; fall back to the actor's own
        const effects = actor.appliedEffects || actor.effects || [];
        return Array.from(effects).filter((effect) => this._effectMatches(effect, searchKey, statusId));
    }

    /** @private */
    static _effectMatches(effect, searchKey, statusId) {
        const statuses = Array.from(effect.statuses || []);
        if (statusId && statuses.includes(statusId)) return true;

        const name = (effect.name || effect.label || "").toLowerCase();
        const slug = (effect.system?.slug || "").toLowerCase();
        if (name === searchKey || slug === searchKey) return true;

        return statuses.some((status) => {
            const clean = status.toLowerCase();
            return clean === searchKey || clean.replaceAll("-", " ") === searchKey;
        });
    }

    /**
     * Lists the values a document offers under some of its top-level fields, for the attribute
     * picker. Numbers and true or false values are listed, and text if it is short and isn't HTML.
     * @param {foundry.abstract.Document} document - An actor or an active effect.
     * @param {Object} [options]
     * @param {string[]} [options.roots=["system"]] - The top-level fields to list.
     * @param {string} [options.prefix=""] - Put before each path (for example "@effect.").
     * @param {string} [options.type] - Only list values of this type ("number", "boolean" or
     *   "string"). For "number", text that is a number is listed too, as the number it reads as.
     * @returns {Array<{path: string, value: *, type: string}>} Sorted by path.
     */
    static listFields(document, { roots = ["system"], prefix = "", type } = {}) {
        if (!document) return [];
        const fields = [];
        for (const root of roots) {
            const data = foundry.utils.getProperty(document, root);
            if (!data || typeof data !== "object") continue;
            for (const [key, value] of Object.entries(foundry.utils.flattenObject(data))) {
                const field = this._listedField(value, type);
                if (field) fields.push({ path: `${prefix}${root}.${key}`, ...field });
            }
        }
        return fields.sort((a, b) => a.path.localeCompare(b.path));
    }

    /**
     * Whether a value is listed, and as what type. Returns null for a value that isn't listed.
     * @private
     */
    static _listedField(value, wantedType) {
        if (wantedType === "number") {
            const number = this.toNumber(value);
            return number === null ? null : { value: number, type: "number" };
        }
        const valueType = typeof value;
        if (!LISTABLE_TYPES.has(valueType)) return null;
        if (valueType === "string" && (value.length >= MAX_LISTED_TEXT_LENGTH || value.includes("<"))) return null;
        if (wantedType && valueType !== wantedType) return null;
        return { value, type: valueType };
    }
}
