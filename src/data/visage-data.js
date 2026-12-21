import { VisageUtilities } from "../utils/visage-utilities.js";
import { VisageDataModel } from "./visage-data-model.js";
import { MODULE_ID, DATA_NAMESPACE } from "../core/visage-constants.js";
import { VisageAutomationText } from "../core/visage-automation-text.js";
import { VisageStack } from "../core/visage-stack.js";
import { VisageAudience } from "../core/visage-audience.js";

/**
 * The primary data controller class for Visage.
 * Responsible for CRUD operations on both Global (World Settings) and Local (Actor Flags) data.
 * Handles data normalisation, presentation formatting, and state extraction.
 */
export class VisageData {
    // ==========================================
    // 1. CONSTANTS & REGISTRATION
    // ==========================================

    /** Flag key for storing local visages on an Actor. */
    static ALTERNATE_FLAG_KEY = "alternateVisages";

    /** Setting key for storing global visages in world settings. */
    static SETTING_KEY = "globalVisages";

    /**
     * Registers the module settings required for data storage.
     * Sets up the global dictionary object and change listeners.
     */
    static registerSettings() {
        game.settings.register(MODULE_ID, this.SETTING_KEY, {
            name: "Global Visage Library",
            scope: "world",
            config: false,
            type: Object,
            default: {},
            onChange: () => Hooks.callAll("visageDataChanged"),
        });
    }

    // ==========================================
    // 2. CORE DATA ACCESS (GETTERS)
    // ==========================================

    /**
     * Retrieves all active global visages.
     * @returns {Array} List of global visages, sorted by creation date (newest first).
     */
    static get globals() {
        const raw = this._getRawGlobal();
        return Object.values(raw)
            .filter((v) => !v.deleted)
            .map((v) => this._readGlobal(v))
            .sort((a, b) => b.created - a.created);
    }

    /**
     * Retrieves all soft-deleted global visages.
     * @returns {Array} List of deleted global visages (Trash), sorted by deletion date.
     */
    static get bin() {
        const raw = this._getRawGlobal();
        return Object.values(raw)
            .filter((v) => v.deleted)
            .map((v) => this._readGlobal(v))
            .sort((a, b) => b.deletedAt - a.deletedAt);
    }

    /**
     * Retrieves a single Visage by ID.
     * Checks the Local actor dictionary first, then falls back to the Global library.
     * @param {string} id - The ID of the Visage to retrieve.
     * @param {Actor|null} [actor=null] - The context actor for local lookups.
     * @returns {Object|null} The cloned Visage data object, or null if not found.
     */
    static getVisage(id, actor = null) {
        // 1. Check Local Actor Storage
        if (actor) {
            const localDict = this.getLocalDictionary(actor);
            if (localDict[id]) {
                return foundry.utils.deepClone(localDict[id]);
            }
        }

        // 2. Check Global World Storage
        const globalDict = this._getRawGlobal();
        if (globalDict[id]) {
            return this._readGlobal(globalDict[id]);
        }

        return null;
    }

    /**
     * Retrieves a single global visage by its ID.
     * @param {string} id - The ID of the visage.
     * @returns {Object|null} The cloned visage data or null if not found.
     */
    static getGlobal(id) {
        const data = this._getRawGlobal()[id];
        return data ? this._readGlobal(data) : null;
    }

    /**
     * Pure computation pass: normalises an actor's raw local flag (array, legacy
     * integer-keyed object, or already-clean dictionary) into a repaired ID-keyed
     * dictionary. Never writes to the database - callers decide how/when to persist.
     * @param {Actor} actor - The actor document.
     * @returns {{dictionary: Object, isArray: boolean, staleKeys: string[], isDirty: boolean}}
     * @private
     */
    static _computeRepairedLocal(actor) {
        const sourceData = actor.flags?.[DATA_NAMESPACE]?.[this.ALTERNATE_FLAG_KEY] || {};
        const isArray = Array.isArray(sourceData);
        const entries = isArray ? sourceData.map((data, i) => [String(i), data]) : Object.entries(sourceData);

        const dictionary = {};
        const staleKeys = [];

        for (const [key, data] of entries) {
            if (!data) continue;

            // Handle legacy objects where ID might not be in the body
            const id = !isArray && key.length === 16 ? key : data.id || foundry.utils.randomID(16);

            // Only object-shaped storage can have "stale" keys that need explicit removal;
            // a straggler array is replaced wholesale, so there's nothing to individually clear.
            if (!isArray && key !== id) staleKeys.push(key);

            try {
                const model = new VisageDataModel({ ...data, id });
                dictionary[id] = model.toObject();
            } catch (err) {
                console.warn(`Visage | Could not parse local Visage '${id}' for ${actor.name}. It may be corrupted.`, err);
                if (!isArray) staleKeys.push(key);
            }
        }

        const isDirty = isArray || staleKeys.length > 0;
        return { dictionary, isArray, staleKeys, isDirty };
    }

    /**
     * Persists a repaired local dictionary in a single atomic write, explicitly clearing
     * any stale legacy keys so the actor is fully upgraded rather than merged-and-lingering.
     * @param {Actor} actor - The actor document.
     * @param {Object} dictionary - The final, repaired dictionary to write.
     * @param {string[]} [keysToDelete=[]] - Legacy/removed keys to force-delete alongside the write.
     * @param {boolean} [isArray=false] - Whether the source flag was a raw array (full replace).
     * @returns {Promise<Actor>}
     * @private
     */
    static async _persistRepairedLocal(actor, dictionary, keysToDelete = [], isArray = false) {
        const base = `flags.${DATA_NAMESPACE}.${this.ALTERNATE_FLAG_KEY}`;

        // A straggler array vs. an object is a type mismatch, so a plain assignment
        // fully replaces it - no separate deletion step needed.
        if (isArray) {
            return actor.update({ [base]: dictionary });
        }

        const payload = {};
        for (const key of keysToDelete) {
            payload[`${base}.${key}`] = new foundry.data.operators.ForcedDeletion();
        }
        for (const [id, entry] of Object.entries(dictionary)) {
            payload[`${base}.${id}`] = entry;
        }
        return actor.update(payload);
    }

    /**
     * Retrieves all local visages stored on a specific Actor as an ID-keyed dictionary.
     * Includes a lazy-evaluation fallback for unmigrated legacy arrays.
     * @param {Actor} actor - The actor document.
     * @returns {Object} Dictionary of local visages.
     */
    static getLocalDictionary(actor) {
        if (!actor) return {};
        const { dictionary, isArray, staleKeys, isDirty } = this._computeRepairedLocal(actor);

        // Fire-and-forget self-heal for plain reads (e.g. getAvailable()). This is not paired
        // with any other write in the same call stack, so it cannot race - unlike delete/restore/
        // destroy/_saveLocal, which build and persist their own repaired copy in one atomic call.
        if (isDirty && actor.isOwner) {
            this._persistRepairedLocal(actor, dictionary, staleKeys, isArray).catch((err) => {
                console.warn(`Visage | Could not persist self-healed dictionary for ${actor.name}.`, err);
            });
        }

        return dictionary;
    }

    /**
     * Retrieves all local visages stored on a specific Actor.
     * Preserves legacy Array return format for UI component compatibility.
     * @param {Actor} actor - The actor document.
     * @returns {Array} Sorted list of local visages (alphabetical by label).
     */
    static getLocal(actor) {
        const dictionary = this.getLocalDictionary(actor);
        return Object.values(dictionary).sort((a, b) => a.label.localeCompare(b.label));
    }

    // ==========================================
    // 3. PERSISTENCE (CRUD)
    // ==========================================

    /**
     * Saves a Visage (creates or updates). Routes to local or global storage automatically.
     * @param {Object} payload - The data to save.
     * @param {Actor|null} [actor=null] - The target actor (null implies Global storage).
     */
    static async save(payload, actor = null) {
        if (!actor && !game.user.isGM) {
            ui.notifications.error("VISAGE.Notifications.Error.PermissionDenied", { localize: true });
            return;
        }
        return actor ? this._saveLocal(payload, actor) : this._saveGlobal(payload);
    }

    /**
     * Soft-deletes a Visage.
     * @param {string} id - The ID of the visage.
     * @param {Actor|null} [actor=null] - The target actor (null implies Global storage).
     */
    static async delete(id, actor = null) {
        if (!actor && !game.user.isGM) return;

        if (actor) {
            const { dictionary, staleKeys, isArray } = this._computeRepairedLocal(actor);
            if (!dictionary[id]) return;

            dictionary[id].deleted = true;
            await this._persistRepairedLocal(actor, dictionary, staleKeys, isArray);
            Hooks.callAll("visageDataChanged");
            return;
        }

        return this.updateGlobal(id, { deleted: true, deletedAt: Date.now() });
    }

    /**
     * Restores a soft-deleted Visage from the bin.
     * @param {string} id - The ID of the visage.
     * @param {Actor|null} [actor=null] - The target actor.
     */
    static async restore(id, actor = null) {
        if (actor) {
            const { dictionary, staleKeys, isArray } = this._computeRepairedLocal(actor);
            if (!dictionary[id]) return;

            dictionary[id].deleted = false;
            await this._persistRepairedLocal(actor, dictionary, staleKeys, isArray);
            Hooks.callAll("visageDataChanged");
            return;
        }

        return this.updateGlobal(id, { deleted: false, deletedAt: null });
    }

    /**
     * Permanently destroys a Visage record.
     * @param {string} id - The ID of the visage.
     * @param {Actor|null} [actor=null] - The target actor.
     */
    static async destroy(id, actor = null) {
        if (actor) {
            const { dictionary, staleKeys, isArray } = this._computeRepairedLocal(actor);
            if (!dictionary[id]) return;

            delete dictionary[id];
            // The target id itself must also be force-deleted: it may already have been
            // stored under its own correct 16-char key, so it wouldn't appear in staleKeys.
            const keysToDelete = isArray ? [] : [...staleKeys, id];

            await this._persistRepairedLocal(actor, dictionary, keysToDelete, isArray);
            Hooks.callAll("visageDataChanged");
            return;
        }

        const all = this._getRawGlobal();
        if (all[id]) {
            delete all[id];
            await game.settings.set(MODULE_ID, this.SETTING_KEY, all);
        }
    }

    // --- Private Storage Helpers ---

    /**
     * A stored global Visage as the data model gives it: in the current shape (the model's
     * migrateData converts older data), with defaults for anything missing, as local Visages
     * are read. The model is built from a copy, so the stored setting isn't changed.
     *
     * A Visage that fails validation is still returned (a copy, with the ring and light
     * converted) rather than left out, so it stays visible in the library to be fixed or deleted.
     * @param {Object} entry - A stored global Visage.
     * @returns {Object}
     * @private
     */
    static _readGlobal(entry) {
        const copy = foundry.utils.deepClone(entry);
        try {
            return new VisageDataModel(copy).toObject();
        } catch (err) {
            console.warn(`Visage | Global Visage ${entry?.id ?? "(no id)"} failed validation and is shown as stored:`, err);
            VisageDataModel.migrateSwitches(copy.changes);
            return copy;
        }
    }

    /** @private */
    static _getRawGlobal() {
        return game.settings.get(MODULE_ID, this.SETTING_KEY);
    }

    /** @private */
    static async _saveGlobal(data) {
        const all = this._getRawGlobal();
        const id = data.id || foundry.utils.randomID(16);
        const timestamp = Date.now();
        const existing = all[id];

        // 1. Purify and STRICTLY VALIDATE the payload
        const purifiedData = this._validateDataModel(data, id);

        // 2. Attach DB-specific tracking metadata
        const entry = {
            ...purifiedData,
            created: existing ? existing.created : timestamp,
            updated: timestamp,
            deleted: false,
            deletedAt: null,
        };

        // 1. Update Database FIRST
        all[id] = entry;
        await game.settings.set(MODULE_ID, this.SETTING_KEY, all);

        // 2. Clear Watcher Memory SECOND (By firing the change hook)
        Hooks.callAll("visageDataChanged");

        // 3. Clean the Canvas THIRD
        if (existing?.automation?.enabled && !data.automation?.enabled) {
            const VisageApi = game.modules.get(MODULE_ID)?.api;
            if (VisageApi) {
                for (const t of canvas.tokens.placeables) {
                    await VisageApi.remove(t.id, id);
                }
            }
        }

        return entry;
    }

    /** @private */
    static async updateGlobal(id, updates) {
        const all = this._getRawGlobal();
        if (!all[id]) return;

        const merged = foundry.utils.mergeObject(all[id], updates, {
            inplace: false,
        });
        merged.updated = Date.now();
        all[id] = merged;

        await game.settings.set(MODULE_ID, this.SETTING_KEY, all);
    }

    /** @private */
    static async _saveLocal(data, actor) {
        const id = data.id || foundry.utils.randomID(16);
        const purifiedData = this._validateDataModel(data, id);
        const entry = {
            ...purifiedData,
            updated: Date.now(),
        };

        // Fetch the repaired dictionary (fixes any stale keys / missing ids in the same pass),
        // fold in this save, and persist it all as a single atomic write.
        const { dictionary, staleKeys, isArray } = this._computeRepairedLocal(actor);
        const existing = dictionary[id] || null;
        dictionary[id] = entry;

        await this._persistRepairedLocal(actor, dictionary, staleKeys, isArray);

        console.log(`Visage | Saved Local Visage for ${actor.name}: ${entry.label}`);
        Hooks.callAll("visageDataChanged");

        // Clean the Canvas if automation was disabled
        if (existing?.automation?.enabled && !data.automation?.enabled) {
            const VisageApi = game.modules.get(MODULE_ID)?.api;
            if (VisageApi) {
                const linkedTokens = canvas.tokens.placeables.filter((t) => t.actor?.id === actor.id);
                for (const t of linkedTokens) {
                    await VisageApi.remove(t.id, id);
                }
            }
        }
    }

    /**
     * Validates a Visage payload against the strict DataModel.
     * Allows Foundry to natively clamp/sanitise values, throwing UI errors
     * only when structural validation completely fails.
     * @param {Object} data - The raw payload.
     * @param {string} id - The document ID.
     * @returns {Object} The purified data object.
     * @throws {Error} Contains the plain-text formatted validation failures.
     * @private
     */
    static _validateDataModel(data, id) {
        const model = new VisageDataModel({ ...data, id });
        const failures = model.validate();

        // Only trigger the error if 'failures' is an actual Object (meaning validation failed).
        if (failures && typeof failures === "object") {
            const foundryError = new foundry.data.validation.DataModelValidationError(failures);

            const header = game.i18n.localize("VISAGE.Notifications.SaveFailed");
            const footer = game.i18n.localize("VISAGE.Notifications.SaveReview");

            // UX Sanitisation: Strip out the technical Foundry prefix and the JSON formatting, leaving only the human-readable list of validation errors
            const cleanMessage = foundryError.message.split("validation errors:").pop().trim();

            // Throw a standard Error using the beautifully formatted plain-text message
            throw new Error(`${header}\n${cleanMessage}\n\n${footer}`);
        }

        return model.toObject();
    }

    // ==========================================
    // 4. TRANSFORMERS (Adapters & UI Prep)
    // ==========================================

    /**
     * Converts a stored DB data object into a runtime 'Layer' object.
     * Guarantees shape via DataModel, resolves wildcards, and prepares for canvas application.
     * @param {Object} data - The stored Visage data.
     * @param {string} [source="unknown"] - The source type ('local' or 'global').
     * @returns {Promise<Object|null>} The sanitised runtime Layer object.
     */
    static async toLayer(data, source = "unknown") {
        if (!data) return null;

        // 1. Purify the raw database entry through the model to guarantee structural integrity
        const cleanData = new VisageDataModel(data).toObject();
        const resolvedMode = cleanData.mode || (source === "local" ? "identity" : "overlay");

        const layer = {
            id: cleanData.id,
            label: cleanData.label,
            mode: resolvedMode,
            source: source,
            changes: cleanData.changes,
            automation: cleanData.automation,
            updated: cleanData.updated,
        };

        // The Visage's own audience rule goes with every layer made from it. A Visage without one
        // gives the layer no `audience` key, so a layer applied again keeps the audience it had
        // (see VisageStackOps.apply).
        const audience = VisageAudience.normalise(cleanData.audience);
        if (audience) layer.audience = audience;

        // 2. Resolve Wildcard Paths
        if (layer.changes.texture.src) {
            const resolved = await VisageUtilities.resolvePath(layer.changes.texture.src);
            layer.changes.texture.src = resolved || layer.changes.texture.src;
        }

        if (layer.changes.portrait) {
            const resolvedPortrait = await VisageUtilities.resolvePath(layer.changes.portrait);
            if (resolvedPortrait) layer.changes.portrait = resolvedPortrait;
        }

        // 3. Keep the ring's settings only when the layer switches the ring on: inheriting or
        // switching it off uses none of them
        const { SWITCH } = VisageDataModel;
        if (layer.changes.ring) {
            const { state = SWITCH.INHERIT, colors, effects, subject } = layer.changes.ring;
            layer.changes.ring = state === SWITCH.ON ? { state, colors, effects, subject } : { state };
        }

        // 4. Resolve a wildcard ring subject, as for the texture: the ring can't load a pattern,
        // and picking here keeps the file until the Visage is applied again
        const subject = layer.changes.ring?.subject;
        if (layer.changes.ring?.state === SWITCH.ON && subject?.texture) {
            const resolvedSubject = await VisageUtilities.resolvePath(subject.texture);
            if (resolvedSubject) layer.changes.ring.subject = { ...subject, texture: resolvedSubject };
        }

        return layer;
    }

    /**
     * Captures the default state of a Token as a virtual Visage object.
     * This represents the "True Form" of the token before any Visage is applied.
     * @param {TokenDocument} tokenDoc - The target token document.
     * @returns {Object|null} A Visage data object representing the default state.
     */
    static getDefaultAsVisage(tokenDoc) {
        if (!tokenDoc) return null;

        // Retrieve cached original state, otherwise snapshot now
        const stack = VisageStack.read(tokenDoc);
        const cachedState = tokenDoc.getFlag(MODULE_ID, "originalState");
        let sourceData;

        // Self-Healing Logic
        if (stack.length > 0 && cachedState) {
            sourceData = cachedState;
        } else {
            sourceData = VisageUtilities.extractVisualState(tokenDoc);
        }

        return this._stateAsVisage(tokenDoc, sourceData);
    }

    /**
     * Captures how a Token looks right now as a virtual Visage object, including the changes of
     * any Visages applied to it. This is what the token shows on the canvas.
     * @param {TokenDocument} tokenDoc - The target token document.
     * @returns {Object|null} A Visage data object representing the token's current appearance.
     */
    static getCurrentAsVisage(tokenDoc) {
        if (!tokenDoc) return null;
        return this._stateAsVisage(tokenDoc, VisageUtilities.extractVisualState(tokenDoc));
    }

    /**
     * Builds a virtual Visage object from a snapshot of a token's visual state.
     * @param {TokenDocument} tokenDoc - The token the snapshot was taken from.
     * @param {Object} sourceData - The snapshot (from VisageUtilities.extractVisualState or the originalState flag).
     * @returns {Object} A Visage data object.
     * @private
     */
    static _stateAsVisage(tokenDoc, sourceData) {
        const src = sourceData.texture?.src || tokenDoc.texture.src;
        const scaleX = sourceData.texture?.scaleX ?? sourceData.scaleX ?? 1;
        const scaleY = sourceData.texture?.scaleY ?? sourceData.scaleY ?? 1;

        // The token's own ring and light, described as a Visage would: on when the token has one,
        // and otherwise inherited, so a backup saved from this snapshot leaves alone a ring or
        // light the token has gained since
        const { SWITCH } = VisageDataModel;
        const rawRing = sourceData.ring?.toObject ? sourceData.ring.toObject() : sourceData.ring || {};
        const { enabled: ringEnabled, ...ringSettings } = rawRing;
        const ringData = { ...ringSettings, state: ringEnabled ? SWITCH.ON : SWITCH.INHERIT };

        // The light counts as on when it actually gives light
        const rawLight = sourceData.light?.toObject ? sourceData.light.toObject() : sourceData.light || tokenDoc.light?.toObject?.() || tokenDoc.light || {};
        const lightData = {
            ...rawLight,
            state: rawLight.dim > 0 || rawLight.bright > 0 ? SWITCH.ON : SWITCH.INHERIT,
        };

        const portrait = sourceData.portrait || tokenDoc.actor?.img || null;

        return {
            id: "default",
            label: game.i18n.localize("VISAGE.Selector.Default"),
            category: "",
            tags: [],
            isDefault: true,
            mode: "identity",
            changes: {
                name: sourceData.name,
                scale: Math.abs(scaleX),
                texture: {
                    src: src,
                    scaleX: Math.abs(scaleX) * (scaleX < 0 ? -1 : 1),
                    scaleY: Math.abs(scaleY) * (scaleY < 0 ? -1 : 1),
                    anchorX: sourceData.texture?.anchorX ?? 0.5,
                    anchorY: sourceData.texture?.anchorY ?? 0.5,
                    fit: sourceData.texture?.fit ?? "contain",
                },
                width: sourceData.width ?? 1,
                height: sourceData.height ?? 1,
                depth: sourceData.depth ?? 1,
                disposition: sourceData.disposition ?? 0,
                light: lightData,
                portrait: portrait,
                ring: ringData,
                alpha: sourceData.alpha ?? 1,
                lockRotation: sourceData.lockRotation ?? false,
                animateTransition: true,
                flags: sourceData.flags || {},
            },
        };
    }

    /**
     * Generates the default structure for a new automation block.
     * @returns {Object} The default automation schema.
     */
    static getDefaultAutomation() {
        return {
            enabled: false,
            logic: "AND",
            conditions: [],
            onEnter: { action: "apply", priority: 0 },
            onExit: { action: "remove", delay: 0 },
        };
    }

    /**
     * Asynchronously builds the presentation context for a Visage.
     * Centralises media path resolution and wildcard detection before formatting the UI object.
     * @param {Object} data - The raw Visage data.
     * @param {Object} [options={}] - Custom presentation flags (e.g., isActive).
     * @param {function(string): Promise<string|null>} [options.resolvePath] - Resolves an image
     *   path (picking a file for a wildcard). Defaults to VisageUtilities.resolvePath.
     * @returns {Promise<Object>} The fully resolved data formatted for the UI.
     */
    static async buildPresentationContext(data, options = {}) {
        const c = data.changes || {};
        // A caller can resolve wildcards its own way (the editor keeps its picks between redraws)
        const { resolvePath = (path) => VisageUtilities.resolvePath(path), ...presentation } = options;

        // 1. Extract the raw path
        const rawPath = this.getRepresentativeImage(c);

        // 2. Detect wildcards
        const isWildcard = (rawPath || "").includes("*") || (rawPath || "").includes("?");

        // 3. Resolve media paths asynchronously
        const resolvedPath = await resolvePath(rawPath);
        const resolvedPortrait = c.portrait ? await resolvePath(c.portrait) : undefined;

        // 4. Delegate to the synchronous formatter
        return this.toPresentation(data, {
            ...presentation,
            isWildcard,
            resolvedPath,
            resolvedPortrait,
        });
    }

    /**
     * Formats raw Visage data into a rich View-Model object ready for Handlebars rendering.
     * Extracts metadata for UI badges (scales, flips, rings, effects).
     * @param {Object} data - The raw Visage data.
     * @param {Object} [options={}] - Formatting options (isActive, isWildcard, resolvedPath, etc.).
     * @returns {Object} The data formatted for the UI.
     */
    static toPresentation(data, options = {}) {
        const c = data.changes || {};
        const tx = c.texture || {};

        // 1. Path & Media Resolutions
        const resolvedPath = options.resolvedPath || this.getRepresentativeImage(c);
        const cleanPath = VisageUtilities.cleanPath(resolvedPath);
        const isVideo = options.isVideo ?? VisageUtilities.isVideo(cleanPath);

        // 2. Base Scales & Flips
        const bakedScaleX = tx.scaleX ?? 1;
        const bakedScaleY = tx.scaleY ?? 1;
        const finalScale = c.scale ?? Math.abs(bakedScaleX);
        const alpha = c.alpha ?? 1;
        const lockRotation = c.lockRotation ?? false;

        const anchorXVal = tx.anchorX ?? 0.5;
        const anchorYVal = tx.anchorY ?? 0.5;

        // 3. Helper extractions
        const mirrorData = this._getMirrorData(c, bakedScaleX, bakedScaleY);
        const dispData = this._getDispositionData(c.disposition);
        const ringCtx = this.prepareRingContext(c.ring);

        // 4. Boolean Activity Flags
        const isScaleActive = (c.scale !== undefined && c.scale !== null) || Math.abs(bakedScaleX) !== 1;
        const isDimActive = (c.width !== undefined && c.width !== null) || (c.height !== undefined && c.height !== null) || (c.depth !== undefined && c.depth !== null);
        const isAnchorActive = anchorXVal !== 0.5 || anchorYVal !== 0.5;
        const isWildcard = options.isWildcard ?? false;

        const showDataChip = isScaleActive || isDimActive || isAnchorActive;

        // 5. Tooltips (Effects & Portraits)
        const activeEffects = (c.effects || []).filter((e) => !e.disabled);

        const lights = this._lightSummary(c);
        const switchedOff = this._switchedOff(c);

        const showEffectsBadge = activeEffects.length > 0 || lights.native || lights.rmu || switchedOff.length > 0 || (c.delay !== undefined && c.delay !== 0);

        let portraitTooltip = "";
        if (c.portrait) {
            const displayPortrait = VisageUtilities.cleanPath(options.resolvedPortrait || c.portrait);
            portraitTooltip = `<img src='${displayPortrait}' class='visage-tooltip-image' alt='Portrait' />`;
        }

        // 6. Dependency Evaluation
        const missingDependencies = this._getMissingDependencies(c);
        const hasMissingDependencies = missingDependencies.length > 0;
        const missingDependencyTooltip = hasMissingDependencies ? `${game.i18n.localize("VISAGE.Directory.Tooltip.MissingDependencies")}: ${missingDependencies.join(", ")}` : "";

        const card = this._cardPresentation(data, {
            isWildcard,
            resolvedPortrait: options.resolvedPortrait,
            mirrorData,
            dispData,
            activeEffects,
            missingDependencies,
            slots: {
                scale: isScaleActive ? `${Math.round(finalScale * 100)}%` : null,
                anchor: isAnchorActive ? `${anchorXVal} / ${anchorYVal}` : null,
            },
        });

        return {
            ...data,
            card,
            isActive: options.isActive ?? false,
            isVideo,
            isWildcard,
            path: cleanPath,
            resolvedPath: cleanPath,
            scale: finalScale,
            isFlippedX: mirrorData.x.flipped,
            isFlippedY: mirrorData.y.flipped,
            forceFlipX: mirrorData.x.flipped,
            forceFlipY: mirrorData.y.flipped,
            alpha,
            lockRotation,
            mode: data.mode,
            isPublic: data.public ?? false,

            meta: {
                hasAutomation: data.automation?.enabled ?? false,
                // The automation rule in words, for the automation button's tooltip
                automationSummary: VisageAutomationText.describe(data.automation),
                hasRing: ringCtx.enabled,
                hasPulse: ringCtx.hasPulse,
                hasGradient: ringCtx.hasGradient,
                hasWave: ringCtx.hasWave,
                hasInvisibility: ringCtx.hasInvisibility,
                ringColor: ringCtx.colors.ring,
                ringBkg: ringCtx.colors.background,
                showDataChip,
                showFlipBadge: mirrorData.x.active || mirrorData.y.active,
                showDispositionChip: dispData.class !== "none",
                tokenName: c.name || null,
                showEffectsBadge,
                effectsTooltip: showEffectsBadge ? this._getTooltipContent(c, activeEffects) : "",
                hasPortrait: !!c.portrait,
                portraitTooltip,
                hasMissingDependencies,
                missingDependencyTooltip,
                slots: {
                    scale: {
                        active: isScaleActive,
                        val: `${Math.round(finalScale * 100)}%`,
                    },
                    dim: {
                        active: isDimActive,
                        // Only present the Z dimension to the UI if it is defined and not the default 1
                        val:
                            (c.depth !== undefined && c.depth !== null && c.depth !== 1) || (data.isDefault && c.depth > 1)
                                ? `${c.width ?? 1}x${c.height ?? 1}x${c.depth ?? 1}`
                                : `${c.width ?? 1}x${c.height ?? 1}`,
                    },
                    anchor: {
                        active: isAnchorActive,
                        val: `${anchorXVal} / ${anchorYVal}`,
                    },
                    alpha: {
                        active: c.alpha !== undefined && c.alpha !== null && c.alpha !== 1,
                        val: `${Math.round(alpha * 100)}%`,
                    },
                    lock: {
                        // For the Default tile: Only show if actively locked.
                        // For Standard Visages: Show if explicitly overridden (true OR false).
                        active: data.isDefault ? c.lockRotation === true : c.lockRotation !== undefined && c.lockRotation !== null,
                        val: c.lockRotation ? game.i18n.localize("VISAGE.RotationLock.Locked") : game.i18n.localize("VISAGE.RotationLock.Unlocked"),
                    },
                    flipH: mirrorData.x.slot,
                    flipV: mirrorData.y.slot,
                    wildcard: {
                        active: isWildcard,
                        val: game.i18n.localize("VISAGE.Wildcard.Label"),
                    },
                    disposition: dispData,
                },
            },
        };
    }

    /**
     * Prepares data for the Ring Configuration UI.
     * Parses bitmask effects into readable boolean flags and UI-ready objects.
     * @param {Object} ringData - The raw ring data from the document.
     * @returns {Object} Context object for the Handlebars template.
     */
    static prepareRingContext(ringData) {
        const data = ringData || {};
        const currentEffects = data.effects || 0;

        const availableEffects = [
            {
                value: 2,
                label: "VISAGE.RingConfig.Effects.Pulse",
                key: "RING_PULSE",
            },
            {
                value: 4,
                label: "VISAGE.RingConfig.Effects.Gradient",
                key: "RING_GRADIENT",
            },
            {
                value: 8,
                label: "VISAGE.RingConfig.Effects.Wave",
                key: "BKG_WAVE",
            },
            {
                value: 16,
                label: "VISAGE.RingConfig.Effects.Invisibility",
                key: "INVISIBILITY",
            },
        ];

        return {
            enabled: data.state === VisageDataModel.SWITCH.ON,
            colors: {
                ring: data.colors?.ring ?? null,
                background: data.colors?.background ?? null,
            },
            subject: {
                texture: data.subject?.texture ?? "",
                scale: data.subject?.scale ?? 1,
            },
            rawEffects: currentEffects,
            hasPulse: (currentEffects & 2) !== 0,
            hasGradient: (currentEffects & 4) !== 0,
            hasWave: (currentEffects & 8) !== 0,
            hasInvisibility: (currentEffects & 16) !== 0,
            effects: availableEffects.map((eff) => ({
                ...eff,
                isActive: (currentEffects & eff.value) !== 0,
            })),
        };
    }

    /**
     * Determines the most representative image path for a Visage.
     * Prioritises Dynamic Token Ring subjects over DAT Sprite Sheets over standard texture files.
     * @param {Object} changes - The changes object containing visual data.
     * @returns {string} The resolved file path.
     */
    static getRepresentativeImage(changes) {
        if (!changes) return "";

        // PRIORITY 1: Dynamic Ring Subject
        if (changes.ring?.state === VisageDataModel.SWITCH.ON && changes.ring.subject?.texture) {
            return changes.ring.subject.texture;
        }

        // PRIORITY 2: Dylan's Animated Tokens (DAT) Sprite Sheet
        if (changes.flags?.["dylans-animated-tokens"]?.spritesheet && changes.flags["dylans-animated-tokens"].sheetsrc) {
            return changes.flags["dylans-animated-tokens"].sheetsrc;
        }

        // PRIORITY 3: Core Texture
        return changes.texture?.src || "";
    }

    // --- Private Presentation Helpers ---

    /** @private */
    static _getMirrorData(changes, bakedScaleX, bakedScaleY) {
        const pathIcon = "modules/visage/icons/navigation.svg";
        const isFlippedX = changes.mirrorX !== undefined && changes.mirrorX !== null ? changes.mirrorX : bakedScaleX < 0;
        const isFlippedY = changes.mirrorY !== undefined && changes.mirrorY !== null ? changes.mirrorY : bakedScaleY < 0;

        return {
            x: {
                flipped: isFlippedX,
                active: (changes.mirrorX !== undefined && changes.mirrorX !== null) || bakedScaleX < 0,
                slot: {
                    active: (changes.mirrorX !== undefined && changes.mirrorX !== null) || bakedScaleX < 0,
                    src: pathIcon,
                    cls: isFlippedX ? "visage-rotate-270" : "visage-rotate-90",
                    val: game.i18n.localize("VISAGE.Mirror.Badge.H"),
                    flipped: isFlippedX,
                    state: game.i18n.localize(isFlippedX ? "VISAGE.Mirror.Option.Flipped" : "VISAGE.Mirror.Option.Standard"),
                },
            },
            y: {
                flipped: isFlippedY,
                active: (changes.mirrorY !== undefined && changes.mirrorY !== null) || bakedScaleY < 0,
                slot: {
                    active: (changes.mirrorY !== undefined && changes.mirrorY !== null) || bakedScaleY < 0,
                    src: pathIcon,
                    cls: isFlippedY ? "visage-rotate-180" : "visage-rotate-0",
                    val: game.i18n.localize("VISAGE.Mirror.Badge.V"),
                    flipped: isFlippedY,
                    state: game.i18n.localize(isFlippedY ? "VISAGE.Mirror.Option.Flipped" : "VISAGE.Mirror.Option.Standard"),
                },
            },
        };
    }

    /** @private */
    static _getDispositionData(disposition) {
        if (disposition === undefined || disposition === null) {
            return {
                class: "none",
                val: game.i18n.localize("VISAGE.Disposition.NoChange"),
            };
        }
        const map = {
            1: { class: "friendly", val: "VISAGE.Disposition.Friendly" },
            0: { class: "neutral", val: "VISAGE.Disposition.Neutral" },
            "-1": { class: "hostile", val: "VISAGE.Disposition.Hostile" },
            "-2": { class: "secret", val: "VISAGE.Disposition.Secret" },
        };
        const target = map[disposition] || map[0];
        return { class: target.class, val: game.i18n.localize(target.val) };
    }

    /**
     * Which lights a Visage shows in its summaries: its native light, when switched on and giving
     * light, and its RMU light, unless the light is switched off (which removes an RMU light too).
     * @private
     */
    static _lightSummary(c) {
        const state = c.light?.state;
        const rmu = c.flags?.["rmu-lighting-vision"];
        const hasRmuSettings = rmu && (rmu.baseIllumination !== "-1" || rmu.isMagical || rmu.isUtter || rmu.isConstant);
        return {
            native: state === VisageDataModel.SWITCH.ON && (c.light.dim > 0 || c.light.bright > 0),
            rmu: !!hasRmuSettings && state !== VisageDataModel.SWITCH.OFF,
        };
    }

    /**
     * The token's ring and light a Visage switches off, as tooltip rows: switching off changes
     * the token, so it is listed before the Visage is applied. An inherited ring or light isn't.
     * @private
     */
    static _switchedOff(c) {
        const { OFF } = VisageDataModel.SWITCH;
        const rows = [];
        if (c.ring?.state === OFF) rows.push({ icon: "visage-icon ring", label: "VISAGE.Editor.Tabs.Ring" });
        if (c.light?.state === OFF) rows.push({ icon: "visage-icon light", label: "VISAGE.Editor.Light.Title" });
        return rows;
    }

    /**
     * The name of an RMU light's illumination tier, or a generic label when only "magical" or
     * "constant" is set.
     * @private
     */
    static _rmuTierName(rmu) {
        const tierMap = {
            "-1": "rmu.light.tiers.none",
            0: "rmu.light.tiers.bright",
            1: "rmu.light.tiers.uneven",
            2: "rmu.light.tiers.dim",
            3: "rmu.light.tiers.shadowy",
            4: "rmu.light.tiers.dark",
            5: "rmu.light.tiers.extremelyDark",
            6: "rmu.light.tiers.pitchBlack",
        };
        const key = tierMap[rmu?.baseIllumination];
        return key ? game.i18n.localize(key) : game.i18n.localize("VISAGE.Editor.Switch.On");
    }

    /**
     * The name of the light's animation, or an empty string when it has none.
     * @private
     */
    static _lightAnimationLabel(c) {
        const type = c.light?.animation?.type;
        if (!type) return "";
        const key = `VISAGE.LightAnim.${type.charAt(0).toUpperCase() + type.slice(1)}`;
        const label = game.i18n.has(key) ? game.i18n.localize(key) : type;
        return label.replace(" (*)", "");
    }

    /**
     * What the Visage card shows: the token name as a nameplate, a stacked edge when the image is
     * a wildcard, whether the Visage has changes the art can't show, and a tooltip with one line
     * per kind of change.
     * @param {Object} data - The raw Visage data.
     * @param {Object} parts - Values toPresentation has already worked out.
     * @returns {{plate: string, wildcard: boolean, more: boolean, tooltip: string}}
     * @private
     */
    static _cardPresentation(data, parts) {
        if (data.isDefault) {
            return {
                plate: "",
                wildcard: false,
                region: false,
                more: false,
                tooltip: this._cardTooltip(data, [{ value: foundry.utils.escapeHTML(game.i18n.localize("VISAGE.Card.DefaultNote")) }]),
            };
        }

        const rows = this._cardRows(data, parts);
        return {
            plate: data.changes?.name || "",
            wildcard: parts.isWildcard,
            region: VisageAudience.normalise(data.audience)?.kind === VisageAudience.KINDS.REGION,
            more: rows.some((row) => row.more),
            tooltip: this._cardTooltip(data, rows),
        };
    }

    /**
     * The card tooltip's lines, in a fixed order. Each line is one kind of change, with its icon,
     * its label and its value as safe HTML. `more` marks changes the card's art doesn't show.
     * @private
     */
    static _cardRows(data, { isWildcard, resolvedPortrait, mirrorData, dispData, activeEffects, missingDependencies, slots }) {
        const c = data.changes || {};
        const { ON, OFF } = VisageDataModel.SWITCH;
        const esc = (text) => foundry.utils.escapeHTML(String(text));
        const t = (key, values) => (values ? game.i18n.format(key, values) : game.i18n.localize(key));
        const join = (items) => items.map(esc).join(" · ");
        const rows = [];

        if (missingDependencies.length) {
            rows.push({ icon: "warning", label: t("VISAGE.Directory.Tooltip.MissingDependencies"), value: esc(missingDependencies.join(", ")), cls: "warning" });
        }

        if (c.name) {
            rows.push({ icon: "id-card", label: t("VISAGE.Card.Row.TokenName"), value: esc(c.name) });
        }

        if (c.portrait) {
            const src = VisageUtilities.cleanPath(resolvedPortrait || c.portrait);
            rows.push({ icon: "portrait", label: t("VISAGE.Card.Row.Portrait"), value: `<img src="${esc(src)}" class="visage-tooltip-image" alt="">`, more: true });
        }

        const wildcardFields = [];
        if (this._isWildcardPath(c.texture?.src)) wildcardFields.push(t("VISAGE.Card.Wildcard.TokenImage"));
        if (this._isWildcardPath(c.portrait)) wildcardFields.push(t("VISAGE.Card.Wildcard.Portrait"));
        if (this._isWildcardPath(c.ring?.subject?.texture)) wildcardFields.push(t("VISAGE.Card.Wildcard.RingSubject"));
        if (wildcardFields.length) {
            const fields = wildcardFields.join(", ");
            rows.push({ icon: "wildcard", label: t("VISAGE.Wildcard.Label"), value: esc(fields.charAt(0).toLocaleUpperCase(game.i18n.lang) + fields.slice(1)), more: !isWildcard });
        }

        const image = [];
        for (const [axis, mirror] of [
            ["X", mirrorData.x],
            ["Y", mirrorData.y],
        ]) {
            if (mirror.active) image.push(t(`VISAGE.Card.${mirror.flipped ? "Mirrored" : "NotMirrored"}${axis}`));
        }
        if (c.alpha !== undefined && c.alpha !== null && c.alpha !== 1) image.push(t("VISAGE.Card.Opacity", { value: `${Math.round(c.alpha * 100)}%` }));
        if (slots.anchor) image.push(t("VISAGE.Card.Anchor", { value: slots.anchor }));
        if (image.length) rows.push({ icon: "flip", label: t("VISAGE.Card.Row.Image"), value: join(image), more: true });

        if (c.ring?.state === ON) {
            const ringCtx = this.prepareRingContext(c.ring);
            const effects = ringCtx.effects.filter((e) => e.isActive).map((e) => t(e.label));
            const value = effects.length ? t("VISAGE.Card.OnWith", { list: effects.join(", ") }) : t("VISAGE.Editor.Switch.On");
            rows.push({ icon: "ring", label: t("VISAGE.Editor.Tabs.Ring"), value: esc(value), more: true });
        } else if (c.ring?.state === OFF) {
            rows.push({ icon: "ring", label: t("VISAGE.Editor.Tabs.Ring"), value: esc(t("VISAGE.Editor.Layers.Off")), more: true });
        }

        const size = [];
        const hasDimensions = [c.width, c.height, c.depth].some((v) => v !== undefined && v !== null);
        if (hasDimensions) size.push(c.depth !== undefined && c.depth !== null && c.depth !== 1 ? `${c.width ?? 1}x${c.height ?? 1}x${c.depth}` : `${c.width ?? 1}x${c.height ?? 1}`);
        if (slots.scale) size.push(slots.scale);
        if (c.lockRotation === true) size.push(t("VISAGE.Card.RotationLocked"));
        else if (c.lockRotation === false) size.push(t("VISAGE.Card.RotationUnlocked"));
        if (size.length) rows.push({ icon: "dimensions", label: t("VISAGE.Card.Row.SizeScale"), value: `<span class="visage-readout">${join(size)}</span>`, more: true });

        if (dispData.class !== "none") {
            rows.push({ icon: "visible", label: t("VISAGE.Disposition.Label"), value: esc(dispData.val), more: true });
        }

        const lights = this._lightSummary(c);
        if (c.light?.state === OFF) {
            rows.push({ icon: "light", label: t("VISAGE.Editor.Light.Title"), value: esc(t("VISAGE.Editor.Layers.Off")), more: true });
        } else if (lights.rmu || lights.native) {
            const animation = this._lightAnimationLabel(c);
            const base = lights.rmu ? this._rmuTierName(c.flags?.["rmu-lighting-vision"]) : t("VISAGE.Card.LightRadii", { dim: c.light.dim, bright: c.light.bright });
            const label = t(lights.rmu ? "VISAGE.Editor.Light.RMUTitle" : "VISAGE.Editor.Light.Title");
            rows.push({ icon: "light", label, value: join(animation ? [base, animation] : [base]), more: true });
        }

        if (activeEffects.length) {
            const kinds = { audio: "VISAGE.Card.Effect.Sound", macro: "VISAGE.Card.Effect.Macro", tmfx: "VISAGE.Card.Effect.Filter" };
            const list = activeEffects.map((e) => {
                const kind = kinds[e.type] ?? (e.zOrder === "below" ? "VISAGE.Card.Effect.Below" : "VISAGE.Card.Effect.Above");
                return `${e.label || t("VISAGE.Editor.Tabs.Effects")} (${t(kind)})`;
            });
            rows.push({ icon: "wand-stars", label: t("VISAGE.Editor.Tabs.Effects"), value: esc(list.join(", ")), more: true });
        }

        const rule = VisageAudience.normalise(data.audience);
        if (rule?.kind === VisageAudience.KINDS.REGION) {
            const value = rule.region ? t("VISAGE.ShowTo.RegionNamed", { region: rule.region }) : t("VISAGE.ShowTo.RegionAny");
            rows.push({ icon: "region", label: t("VISAGE.Card.Row.Audience"), value: esc(value) });
        }

        if (data.automation?.conditions?.length) {
            rows.push({
                icon: "power",
                label: t("VISAGE.Editor.Tabs.Triggers"),
                value: esc(VisageAutomationText.describe(data.automation)),
                cls: data.automation.enabled ? "on" : "off",
            });
        }

        if (data.tags?.length) {
            rows.push({ icon: "tag", label: t("VISAGE.Card.Row.Tags"), value: esc(data.tags.join(", ")) });
        }

        return rows;
    }

    /**
     * The card tooltip as HTML: the Visage's name and kind, then its lines. A line without a
     * label spans both columns.
     * @private
     */
    static _cardTooltip(data, rows) {
        const esc = (text) => foundry.utils.escapeHTML(String(text ?? ""));
        const kind = game.i18n.localize(data.mode === "overlay" ? "VISAGE.Mode.Overlay" : "VISAGE.Mode.Identity");
        const lines = rows
            .map((row) => {
                if (!row.label) return `<p class="visage-vcard-tip-note">${row.value}</p>`;
                const cls = row.cls ? ` class="${row.cls}"` : "";
                return `<dt${cls}><i class="visage-icon ${row.icon}"></i>${esc(row.label)}</dt><dd>${row.value}</dd>`;
            })
            .join("");
        const body = rows.some((row) => row.label) ? `<dl class="visage-vcard-tip-rows">${lines}</dl>` : lines;
        return `<div class="visage-vcard-tip"><div class="visage-vcard-tip-head"><strong>${esc(data.label)}</strong><span class="visage-vcard-tip-kind">${esc(kind)}</span></div>${body}</div>`;
    }

    /**
     * Whether a file path is a wildcard (picks one of several files).
     * @private
     */
    static _isWildcardPath(path) {
        return typeof path === "string" && (path.includes("*") || path.includes("?"));
    }

    /** @private */
    static _getTooltipContent(c, activeEffects) {
        let content = "";

        const rmu = c.flags?.["rmu-lighting-vision"];
        const lights = this._lightSummary(c);

        // A. Ring and light switched off, then the light (top)
        for (const row of this._switchedOff(c)) {
            content += `
            <div class='visage-tooltip-row header'>
                <i class='${row.icon}'></i> 
                <span class='label'>${game.i18n.localize(row.label)}</span>
                <span class='meta'>${game.i18n.localize("VISAGE.Editor.Layers.Off")}</span>
            </div>`;
        }

        if (lights.rmu || lights.native) {
            const animLabel = this._lightAnimationLabel(c);
            const meta = lights.rmu ? this._rmuTierName(rmu) : `${c.light.dim} / ${c.light.bright}`;
            const title = lights.rmu ? "VISAGE.Editor.Light.RMUTitle" : "VISAGE.Editor.Light.Title";
            content += `
            <div class='visage-tooltip-row header'>
                <i class='visage-icon light'></i> 
                <span class='label'>${game.i18n.localize(title)}</span>
                <span class='meta'>${meta}${animLabel ? ` • ${animLabel}` : ""}</span>
            </div>`;
        }

        // B. Effects (Visual, Audio, Macro, TMFX)
        if (activeEffects.length > 0) {
            content += activeEffects
                .map((e) => {
                    let icon, meta;

                    if (e.type === "audio") {
                        icon = "visage-icon audio";
                        meta = `${game.i18n.localize("VISAGE.Editor.Effects.Volume")}: ${Math.round((e.opacity ?? 0.8) * 100)}%`;
                    } else if (e.type === "macro") {
                        icon = "visage-icon macro";
                        meta = e.uuid || game.i18n.localize("VISAGE.Editor.Effects.NoUUID");
                    } else if (e.type === "tmfx") {
                        icon = "visage-icon filter-fx";
                        meta = e.tmfxPreset || game.i18n.localize("VISAGE.Editor.Effects.TmfxPreset");
                    } else {
                        // Visual
                        icon = "visage-icon visual";
                        meta = `${e.zOrder === "below" ? game.i18n.localize("VISAGE.Editor.Effects.Below") : game.i18n.localize("VISAGE.Editor.Effects.Above")} • ${Math.round((e.scale ?? 1) * 100)}%`;
                    }

                    return `
                <div class='visage-tooltip-row'>
                    <i class='${icon}'></i> 
                    <span class='label'>${e.label || "Effect"}</span>
                    <span class='meta'>${meta}</span>
                </div>`;
                })
                .join("");
        }

        return `<div class='visage-tooltip-content'>${content}</div>`;
    }

    /**
     * Evaluates a Visage payload against currently active modules to find missing dependencies.
     * @param {Object} changes - The visual payload of the Visage.
     * @returns {Array<string>} An array of missing module names (empty if all dependencies are met).
     * @private
     */
    static _getMissingDependencies(changes) {
        const missing = [];
        const effects = changes.effects || [];

        // 1. Evaluate Sequencer
        if (!game.modules.get("sequencer")?.active) {
            const needsSequencer = effects.some((e) => (e.type === "visual" && !e.disabled) || (e.type === "audio" && !e.disabled && e.path && !e.path.includes("/")));
            if (needsSequencer) missing.push("Sequencer");
        }

        // 2. Evaluate Token Magic FX
        if (!game.modules.get("tokenmagic")?.active) {
            const needsTMFX = effects.some((e) => e.type === "tmfx" && !e.disabled);
            if (needsTMFX) missing.push("Token Magic FX");
        }

        // 3. Evaluate Dylan's Animated Tokens
        if (!game.modules.get("dylans-animated-tokens")?.active) {
            const needsDAT = changes.flags?.["dylans-animated-tokens"]?.spritesheet === true;
            if (needsDAT) missing.push("Dylan's Animated Tokens");
        }

        return missing;
    }

    // ==========================================
    // 5. BUSINESS OPERATIONS (State Logic)
    // ==========================================

    /**
     * Promotes a Local Visage (Actor-specific) to a Global Visage (World Setting).
     * @param {Actor} actor - The source actor.
     * @param {string} visageId - The ID of the local visage to promote.
     */
    static async promote(actor, visageId) {
        const localVisages = this.getLocal(actor);
        const source = localVisages.find((v) => v.id === visageId);

        if (!source) return ui.notifications.warn("Visage | Source not found.");

        // Deep clone to guarantee perfect preservation of all custom schema flags
        const payload = foundry.utils.deepClone(source);
        delete payload.id; // Force new ID creation for the global library

        // Apply GM-friendly defaults
        payload.public = true;
        payload.label = game.i18n.format("VISAGE.Gallery.PromotedLabel", { label: source.label });

        await this._saveGlobal(payload);
        ui.notifications.info(
            game.i18n.format("VISAGE.Notifications.Promoted", {
                name: payload.label,
            }),
        );
    }

    /**
     * Commits a Visage to be the new "Default" appearance of a token/actor.
     * @param {Token|string} tokenOrId - The target token.
     * @param {string} visageId - The ID of the Visage to commit.
     */
    static async commitToDefault(tokenOrId, visageId) {
        const token = typeof tokenOrId === "string" ? canvas.tokens.get(tokenOrId) : tokenOrId;
        if (!token?.actor) return ui.notifications.warn("Visage | No actor found.");

        const targetVisage = this.getLocal(token.actor).find((v) => v.id === visageId);
        if (!targetVisage) return ui.notifications.warn("Visage | Target Visage not found.");

        const currentDefault = this.getDefaultAsVisage(token.document);
        if (!currentDefault) return;

        // 1. Backup current default
        const backupChanges = foundry.utils.deepClone(currentDefault.changes);

        // Map the native texture scale to the atomic Visage scale
        // so the Editor UI recognises it as an active override.
        backupChanges.scale = Math.abs(backupChanges.texture?.scaleX ?? 1);

        await this._saveLocal(
            {
                label: `${currentDefault.changes.name || token.name} (Backup)`,
                category: "Backup",
                tags: ["Backup", ...(currentDefault.tags || [])],
                mode: "identity",
                changes: backupChanges,
            },
            token.actor,
        );

        // 2. Prepare new default data by merging the target into the current state
        const newDefaultData = foundry.utils.mergeObject(foundry.utils.deepClone(currentDefault), foundry.utils.deepClone(targetVisage), { inplace: false, insertKeys: true, overwrite: true });

        // 3. Leverage the DataModel to validate and sanitise the merged data
        const commitModel = new VisageDataModel(newDefaultData);
        const cleanData = commitModel.toObject();

        // Build payloads using the controller's internal translators
        const tokenUpdatePayload = this._buildTokenPayload(cleanData);
        const actorUpdatePayload = this._buildActorPayload(cleanData);

        // 4. Apply Updates
        await token.document.update(tokenUpdatePayload);

        const actorUpdates = {};
        if (token.document.isLinked) actorUpdates.prototypeToken = tokenUpdatePayload;

        // Merge in any Actor-specific updates (like the portrait image)
        Object.assign(actorUpdates, actorUpdatePayload);

        if (Object.keys(actorUpdates).length > 0) {
            await token.actor.update(actorUpdates);
        }

        // 5. Update the "Original State" flag
        const stack = VisageStack.read(token);

        if (stack.length > 0) {
            const mergedData = foundry.utils.mergeObject(token.document.toObject(), foundry.utils.expandObject(tokenUpdatePayload), { inplace: false });
            const newOriginalState = VisageUtilities.extractVisualState(mergedData);

            // Explicitly inject the portrait into the state snapshot
            if (newDefaultData.changes.portrait) {
                newOriginalState.portrait = newDefaultData.changes.portrait;
            }

            await token.document.update({
                [`flags.${DATA_NAMESPACE}.originalState`]: newOriginalState,
            });
        } else {
            // Clean up: Ensure no orphaned snapshot remains when the token is bare
            await token.document.unsetFlag(DATA_NAMESPACE, "originalState");
        }

        // 6. Remove the active mask
        const VisageApi = game.modules.get(MODULE_ID).api;
        if (VisageApi) await VisageApi.remove(token.id, visageId);

        ui.notifications.info(
            game.i18n.format("VISAGE.Notifications.DefaultSwapped", {
                label: targetVisage.label,
            }),
        );
    }

    /**
     * Runs garbage collection on Global Visages.
     * Removes items from the bin that have exceeded the 30-day retention period.
     */
    static async runGarbageCollection() {
        if (!game.user.isGM) return;

        const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
        const now = Date.now();
        const all = this._getRawGlobal();
        let dirty = false;

        for (const [id, entry] of Object.entries(all)) {
            if (entry.deleted && entry.deletedAt && now - entry.deletedAt > RETENTION_MS) {
                delete all[id];
                dirty = true;
            }
        }

        if (dirty) await game.settings.set(MODULE_ID, this.SETTING_KEY, all);
    }

    // ==========================================
    // 6. PAYLOAD GENERATORS
    // ==========================================

    /**
     * Translates atomic Visage data into a flat payload ready for Token.update()
     * @private
     */
    static _buildTokenPayload(cleanData) {
        const c = cleanData.changes;
        const payload = {};

        // A. Handle simple root properties
        const rootKeys = ["name", "width", "height", "depth", "alpha", "lockRotation", "disposition", "effects", "flags"];
        for (const key of rootKeys) {
            if (c[key] !== null && c[key] !== undefined) payload[key] = c[key];
        }

        // The ring and light in the token's own form; a Visage that inherits them leaves them alone
        const ring = VisageDataModel.tokenRing(c.ring);
        if (ring) payload.ring = ring;
        const light = VisageDataModel.tokenLight(c.light);
        if (light) payload.light = light;

        // B. Handle basic texture properties
        const texKeys = ["src", "anchorX", "anchorY", "fit"];
        for (const key of texKeys) {
            if (c.texture?.[key] !== null) {
                payload[`texture.${key}`] = c.texture[key];
            }
        }

        // C. Translate Atomic Scale & Mirroring into Foundry's composite syntax
        const scale = c.scale ?? 1;
        const signX = c.mirrorX ? -1 : 1;
        const signY = c.mirrorY ? -1 : 1;

        payload["texture.scaleX"] = scale * signX;
        payload["texture.scaleY"] = scale * signY;

        return payload;
    }

    /**
     * Extracts properties destined for an Actor Document update.
     * @private
     */
    static _buildActorPayload(cleanData) {
        const payload = {};
        if (cleanData.changes?.portrait) {
            payload.img = cleanData.changes.portrait;
        }
        return payload;
    }
}
