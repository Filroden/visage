import { VisageComposer } from "./visage-composer.js";
import { VisageData } from "../data/visage-data.js";
import { VisageUtilities } from "../utils/visage-utilities.js";
import { VisageSequencer } from "../integrations/visage-sequencer.js";
import { VisageTokenMagic } from "../integrations/visage-tmfx.js";
import { MODULE_ID, DATA_NAMESPACE } from "./visage-constants.js";
import { VisageMassEdit } from "../integrations/visage-mass-edit.js";
import { VisageSocket } from "./visage-socket.js";
import { VisageDataPaths } from "./visage-data-paths.js";
import { VisageArtFit } from "../integrations/visage-art-fit.js";

/**
 * The core API class for the Visage module.
 * Manages the application, removal, and restoration of visual modifications (Visages) on tokens.
 * Acts as the central controller orchestrating Data, Composer, and Sequencer components.
 */
export class Visage {
    static sequencerReady = false;
    static _lastDirectoryWarn = 0;
    static _updateQueues = new Map();
    static _matrixRefreshTimers = new Map();
    static MATRIX_REFRESH_DELAY_MS = 100;

    /**
     * Queues a task for a specific token to ensure database reads/writes are strictly sequential.
     * @private
     */
    static async _queueTask(tokenId, taskFn) {
        if (!this._updateQueues.has(tokenId)) {
            this._updateQueues.set(tokenId, Promise.resolve());
        }

        // Chain the new task onto the existing promise for this token
        const queue = this._updateQueues
            .get(tokenId)
            .then(taskFn)
            .catch((err) => {
                console.error(`Visage | Task Queue Error for token ${tokenId}:`, err);
            });

        this._updateQueues.set(tokenId, queue);
        return queue;
    }

    /**
     * Throttled UI warning to prevent notification spam when applying
     * auto-mapped Visages to multiple tokens simultaneously.
     */
    static notifyMissingDirectory() {
        const now = Date.now();
        if (now - this._lastDirectoryWarn > 5000) {
            this._lastDirectoryWarn = now;
            ui.notifications.warn(game.i18n.localize("VISAGE.Notifications.AutoMapMissingDirectory"));
        }
    }

    static log(message, force = false) {
        VisageUtilities.log(message, force);
    }

    static async resolvePath(path) {
        return VisageUtilities.resolvePath(path);
    }

    /**
     * Initialises the Visage API and registers necessary hooks.
     * Sets up the public API under `game.modules.get('visage').api`.
     */
    static initialize() {
        this.log("Initializing Visage API (v3)");

        // Expose public API methods
        game.modules.get(MODULE_ID).api = {
            apply: this.apply.bind(this),
            remove: this.remove.bind(this),
            revert: this.revert.bind(this),
            getAvailable: this.getAvailable.bind(this),
            isActive: this.isActive.bind(this),
            resolvePath: VisageUtilities.resolvePath.bind(VisageUtilities),
            toggleLayer: this.toggleLayer.bind(this),
            reorderStack: this.reorderStack.bind(this),
            restoreMassEdit: VisageMassEdit.forceRestore.bind(VisageMassEdit),
        };

        // 0. Visage's socket channel, which keeps every client's effects and sounds in step
        VisageSocket.initialize();
        VisageSequencer.registerMessages();

        // 1. Sequencer-Specific Initialisation
        Hooks.once("sequencer.ready", () => {
            Visage.sequencerReady = true;
        });

        // 2. Core Scene Synchronisation
        // Effects are restored once the canvas is ready for them. With Sequencer active, that is
        // after Sequencer has set up the newly drawn canvas, not on canvasReady: a short while
        // after canvasReady (100 to 450ms), Sequencer clears every effect on the canvas while it
        // sets up its stored effects (destroying them without ending them), then announces
        // sequencerEffectManagerReady. Effects restored before that are lost. This also covers the
        // first load, as Sequencer's set-up follows its own sequencer.ready. Without Sequencer
        // (sounds only), canvasReady is soon enough.
        Hooks.on("sequencerEffectManagerReady", () => Visage._restoreAll());
        Hooks.on("canvasReady", () => {
            if (!game.modules.get("sequencer")?.active) Visage._restoreAll();
        });

        // 3. Token Generation
        // Every client restores the new token's effects for itself (a restore plays on this
        // client only), so a token created with Visages already active (a copy, or one with
        // Visage flags in its data) shows their effects for everyone, once each.
        Hooks.on("createToken", (tokenDoc) => {
            const seqActive = game.modules.get("sequencer")?.active;

            // Safely check both the physical object and the dependency natively
            if ((Visage.sequencerReady || !seqActive) && tokenDoc.object) {
                VisageSequencer.restore(tokenDoc.object);
            }
        });

        // Cleanup audio when a token is physically deleted from the canvas. Every client does
        // this for itself, so nothing is sent to the others.
        Hooks.on("deleteToken", (tokenDoc) => {
            VisageSequencer.revert(tokenDoc.id, { broadcast: false });
        });

        // Terminate all audio gracefully when the scene unloads
        Hooks.on("canvasTearDown", () => {
            VisageSequencer.stopAllAudio();
        });
    }

    /**
     * Internal method to restore visual states for all tokens on the canvas.
     * Called once the canvas is ready for effects (see initialize) to replay the effects of each
     * token's active Visages. Each client calls it for its own canvas, and restores play on that
     * client only (see VisageSequencer.restore). With Sequencer active, nothing is restored until
     * Sequencer has started.
     * @private
     */
    static _restoreAll() {
        if (!canvas.ready) return;
        if (game.modules.get("sequencer")?.active && !Visage.sequencerReady) return;
        canvas.tokens.placeables.forEach((token) => VisageSequencer.restore(token));
    }

    /**
     * Applies a Visage (mask) to a token.
     * Handles both "Identity" swaps (changing the base token appearance) and "Overlay" additions.
     * @param {Token|string} tokenOrId - The target Token object or its ID.
     * @param {string} maskId - The ID of the Visage data to apply.
     * @param {Object} [options={}] - Application options.
     * @param {ActiveEffect[]} [options.triggeringEffects] - The active effects that made an
     *   automation apply this Visage. `@effect.` paths in its effect settings read from these;
     *   without them (a Visage applied by hand) such paths find nothing and the typed values are used.
     * @returns {Promise<boolean>} True if application was successful, false otherwise.
     */
    static async apply(tokenOrId, maskId, options = {}) {
        if (!game.user.isGM && game.settings.get(MODULE_ID, "gmOnlyMode")) return false;

        const token = typeof tokenOrId === "string" ? canvas.tokens.get(tokenOrId) : tokenOrId;
        if (!token) return false;

        // 1. Fetch Data (Safe to do outside the queue)
        const visageRecord = this._getVisageData(token, maskId);
        if (!visageRecord) return false;

        const { data, source } = visageRecord;
        const mode = data.mode || (source === "local" ? "identity" : "overlay");
        const switchIdentity = options.switchIdentity ?? mode === "identity";
        const clearStack = options.clearStack ?? false;

        // SECURITY: If switching identities, verify the player has permission to remove the outgoing identity.
        if (switchIdentity && !game.user.isGM) {
            const currentIdentity = token.document.getFlag(DATA_NAMESPACE, "identity");
            // If an identity exists and we are trying to overwrite it, test it against the permission guard.
            if (currentIdentity && currentIdentity !== maskId) {
                if (!this._getVisageData(token, currentIdentity)) {
                    ui.notifications.warn(game.i18n.localize("VISAGE.Notifications.EnforcedVisage"));
                    return false;
                }
            }
        }

        // Wrap the read/modify/write cycle in the queue
        return this._queueTask(token.id, async () => {
            const layer = await VisageData.toLayer(data, source);
            layer.changes.effects = await this._resolveLayerEffects(token, layer, options.triggeringEffects);

            // Re-read the stack inside the queue so it is guaranteed to be fresh!
            const currentStack = token.document.getFlag(DATA_NAMESPACE, "activeStack") || [];

            // 2. Compute Stack and Data Deltas
            const { stack, updateFlags } = await this._prepareApplyStack(token, layer, { switchIdentity, clearStack }, currentStack);
            const { originalState, anticipatedState, matrixChanged } = this._evaluateMatrixDiff(token.document, currentStack, stack);
            const targetPortrait = VisageComposer.resolvePortrait(stack, originalState, token.actor?.img);

            // 3. Compute Timing Anchors
            const activeEffects = layer.changes.effects.filter((e) => !e.disabled);
            const minDelaySeconds = activeEffects.length ? Math.min(0, ...activeEffects.map((e) => e.delay)) : 0;
            const offsetMS = Math.abs(minDelaySeconds) * 1000;

            // 4. Orchestrate Subsystems
            this._runVisualFX(token, layer, stack, matrixChanged, anticipatedState, switchIdentity || clearStack);
            this._runMacros(token, data, offsetMS, activeEffects);
            this._runTMFX(token, layer.id, offsetMS, activeEffects);

            // 5. Execute Core Data Update
            const executeDataUpdate = async () => {
                await this._runDataUpdate(token, updateFlags, targetPortrait);
                Hooks.callAll("visageApplied", token, data);
            };

            if (offsetMS > 0) {
                // Pause the queue so the pre-effect can play before the DB is written
                await new Promise((resolve) => setTimeout(resolve, offsetMS));
            }

            await executeDataUpdate();
            return true;
        });
    }

    // ==========================================
    // APPLY HELPER METHODS
    // ==========================================

    /**
     * Works out what a layer's effects need from the game and their files before they play: the
     * values they read from game data (see VisageDataPaths.resolveLayerEffects), and for effects
     * sized by radius, the file they play and how far out its art reaches (see
     * _resolveEffectArt). Says in the console when an effect's path gave no usable number, so a
     * GM can see why an effect has its typed size or isn't playing.
     * @returns {Promise<Object[]>} The layer's effects, with what was worked out for them.
     * @private
     */
    static async _resolveLayerEffects(token, layer, triggeringEffects = []) {
        const context = { actor: token.actor, effects: triggeringEffects };
        const effects = VisageDataPaths.resolveLayerEffects(layer.changes.effects, context);
        for (const effect of effects) {
            if (!VisageDataPaths.readsRadius(effect) || effect.disabled) continue;
            const { source, found } = VisageDataPaths.resolveEffectRadius(effect, context);
            if (source === "path" || (source === "value" && !effect.radiusPath)) continue;
            const outcome = source === "value" ? `using its radius of ${effect.radius}` : "so it won't play";
            const read = effect.radiusPath ? `${effect.radiusPath} gave ${found.length ? JSON.stringify(found) : "nothing"}` : "it has no radius";
            console.warn(`Visage | "${layer.label}" on ${token.name}: effect "${effect.label}": ${read}, ${outcome}.`);
        }
        return Promise.all(effects.map((effect) => this._resolveEffectArt(token, layer, effect)));
    }

    /**
     * For an effect sized by radius: the file it plays (`resolvedFile`, picked for this token, see
     * VisageArtFit.pickFile) and how far out that file's art reaches (`resolvedFill`, see
     * VisageArtFit.measure), stored on the layer so every client and every restore draws the same
     * file at the same size. With "Fit the art to the radius" off, or when the art can't be
     * measured, the fill is 1 (the frame's edge sits on the radius).
     *
     * An effect that won't play (no radius), or whose file Visage can't pick (a file pattern, or a
     * database path that doesn't exist), is left for Sequencer to resolve as before.
     * @returns {Promise<Object>} The effect, with its file and fill when they apply.
     * @private
     */
    static async _resolveEffectArt(token, layer, effect) {
        if (!VisageDataPaths.readsRadius(effect) || effect.disabled || effect.resolvedRadius === null) return effect;

        const fitArt = effect.fitArt ?? true;
        const resolvedFile = VisageArtFit.pickFile(effect.path, VisageArtFit.seed(token.document.id, layer.id, effect.id));
        if (!resolvedFile) {
            if (fitArt && VisageArtFit.isFilePattern(effect.path)) {
                console.warn(`Visage | "${layer.label}" on ${token.name}: effect "${effect.label}": the art of a file pattern can't be measured, so its frame sits on the radius.`);
            }
            return effect;
        }
        if (!fitArt) return { ...effect, resolvedFile, resolvedFill: 1 };

        const fill = await VisageArtFit.measure(resolvedFile);
        return { ...effect, resolvedFile, resolvedFill: fill ?? 1 };
    }

    /**
     * Retrieves and validates Visage data, enforcing GM permissions for private globals.
     * @returns {{data: Object, source: string}|null} Null if the Visage doesn't exist or is hidden from the current user.
     * @private
     */
    static _getVisageData(token, maskId) {
        const found = this._findVisageSource(token, maskId);
        if (!found) return null;
        if (!this._isHiddenFromUser(found)) return found;

        const kind = found.source === "global" ? "private Global" : "hidden Local";
        console.warn(`Visage | User ${game.user.name} attempted to access ${kind} Visage ${maskId}`);
        return null;
    }

    /**
     * Finds a Visage by id: the token's own (local) Visages first, then the global library.
     * @returns {{data: Object, source: "local"|"global"}|null}
     * @private
     */
    static _findVisageSource(token, maskId) {
        const localDict = VisageData.getLocalDictionary(token.actor);
        if (localDict[maskId]) return { data: foundry.utils.deepClone(localDict[maskId]), source: "local" };

        const global = VisageData.getVisage(maskId); // Fetches global directly since we didn't pass an actor
        return global ? { data: global, source: "global" } : null;
    }

    /**
     * Whether the current user is barred from a Visage: for a non-GM, a private global Visage or
     * a local one set to hidden. This is the one rule for what players may apply, remove, switch
     * off and revert.
     * @param {{data: Object, source: string}} found - From _findVisageSource.
     * @private
     */
    static _isHiddenFromUser({ data, source }) {
        if (game.user.isGM) return false;
        if (source === "global") return !data.public;
        return data.playerVisibility === "hidden";
    }

    /**
     * Safely handles tearing down old layers and inserting the new one.
     * @private
     */
    static async _prepareApplyStack(token, layer, options, currentStack) {
        let stack = foundry.utils.deepClone(currentStack);
        const updateFlags = {};

        // 1. Execute required teardowns
        if (options.clearStack) {
            stack = await this._handleClearStackTeardown(token);
            updateFlags[`flags.${DATA_NAMESPACE}.identity`] = layer.id;
        } else if (options.switchIdentity) {
            stack = await this._handleSwitchIdentityTeardown(token, stack);
            updateFlags[`flags.${DATA_NAMESPACE}.identity`] = layer.id;
        }

        // 2. Wipe old TMFX state if overwriting an existing Visage with the exact same ID
        const overwrittenLayer = stack.find((l) => l.id === layer.id);
        if (overwrittenLayer && VisageTokenMagic.isActive) {
            await VisageTokenMagic.removeLayer(token, overwrittenLayer);
        }

        // 3. Inject the new layer
        stack = stack.filter((l) => l.id !== layer.id);
        if (options.switchIdentity) stack.unshift(layer);
        else stack.push(layer);

        updateFlags[`flags.${DATA_NAMESPACE}.activeStack`] = stack;

        return { stack, updateFlags };
    }

    /**
     * Tears down all visual modifications on the token.
     * @private
     */
    static async _handleClearStackTeardown(token) {
        await VisageSequencer.revert(token);
        if (VisageTokenMagic.isActive) await VisageTokenMagic.revert(token);
        return []; // Returns the new, empty stack
    }

    /**
     * Tears down only the current active identity.
     * @private
     */
    static async _handleSwitchIdentityTeardown(token, stack) {
        const currentIdentity = token.document.getFlag(DATA_NAMESPACE, "identity");
        if (!currentIdentity) return stack;

        const oldIdentityLayer = stack.find((l) => l.id === currentIdentity);
        const newStack = stack.filter((l) => l.id !== currentIdentity);

        await VisageSequencer.remove(token, currentIdentity, true);
        if (VisageTokenMagic.isActive && oldIdentityLayer) {
            await VisageTokenMagic.removeLayer(token, oldIdentityLayer);
        }

        return newStack;
    }

    static async _runVisualFX(token, layer, stack, matrixChanged, anticipatedState, isBase) {
        if (matrixChanged && VisageUtilities.hasSequencer) {
            for (const activeLayer of stack) {
                if (activeLayer.id === layer.id) continue;
                VisageSequencer.refreshMatrix(token, activeLayer.id, anticipatedState);
            }
        }
        await VisageSequencer.apply(token, layer, isBase, false, anticipatedState);
    }

    static async _runDataUpdate(token, updateFlags, targetPortrait) {
        await token.document.update(updateFlags);
        await VisageComposer.compose(token);

        if (targetPortrait && token.actor && token.actor.img !== targetPortrait) {
            await token.actor.update({ img: targetPortrait });
        }
    }

    static _runMacros(token, data, offsetMS, activeFX) {
        const macros = activeFX.filter((e) => e.type === "macro" && e.uuid);

        for (const macroEffect of macros) {
            const trueDelayMS = (macroEffect.delay || 0) * 1000 + offsetMS;
            setTimeout(async () => {
                try {
                    const macroObj = await fromUuid(macroEffect.uuid);
                    if (macroObj) {
                        macroObj.execute({
                            actor: token.actor,
                            token: token.document,
                            visage: data,
                            action: "apply",
                        });
                    } else {
                        ui.notifications.warn(game.i18n.format("VISAGE.Notifications.MacroNotFound", { uuid: macroEffect.uuid }));
                    }
                } catch (err) {
                    console.error("Visage | Macro Execution Error:", err);
                }
            }, trueDelayMS);
        }
    }

    static _runTMFX(token, layerId, offsetMS, activeFX) {
        if (!VisageTokenMagic.isActive) return;

        const tmfxEffects = activeFX.filter((e) => e.type === "tmfx" && (e.tmfxPreset || e.tmfxPayload));
        for (const effect of tmfxEffects) {
            const trueDelayMS = (effect.delay || 0) * 1000 + offsetMS;
            setTimeout(() => {
                VisageTokenMagic.applyEffect(token, layerId, effect);
            }, trueDelayMS);
        }
    }

    /**
     * Removes a specific Visage mask from a token.
     * @param {Token|string} tokenOrId - The target Token object or its ID.
     * @param {string} maskId - The ID of the mask to remove.
     * @returns {Promise<boolean>} True if removed successfully, false if not found.
     */
    static async remove(tokenOrId, maskId) {
        if (!game.user.isGM && game.settings.get(MODULE_ID, "gmOnlyMode")) return false;

        const token = typeof tokenOrId === "string" ? canvas.tokens.get(tokenOrId) : tokenOrId;
        if (!token) return false;

        // Abort and warn if a player tries to remove a hidden Visage
        if (!game.user.isGM && !this._getVisageData(token, maskId)) {
            ui.notifications.warn(game.i18n.localize("VISAGE.Notifications.EnforcedVisage"));
            return false;
        }

        return this._queueTask(token.id, async () => {
            const currentIdentity = token.document.getFlag(DATA_NAMESPACE, "identity");
            const currentStack = token.document.getFlag(DATA_NAMESPACE, "activeStack") || [];

            // Safely extract the target from the stack
            const stack = foundry.utils.deepClone(currentStack).filter((l) => l.id !== maskId);
            if (stack.length === currentStack.length) return false; // Exit if nothing was actually removed

            // 1. Calculate Deltas & Flags
            const { originalState, anticipatedState, matrixChanged } = this._evaluateMatrixDiff(token.document, currentStack, stack);
            const updateFlags = this._buildRemovalFlags(maskId, currentIdentity, stack);

            // 2. Update Core Data
            await token.document.update(updateFlags);
            await VisageComposer.compose(token);

            // 3. Tear down Visual/Shader Subsystems & Restore UI
            await this._stopRemovedVisualFX(token, maskId, currentIdentity === maskId, matrixChanged, stack, anticipatedState);
            await this._stopRemovedTMFX(token, maskId, currentStack);
            await this._restorePortraitAfterRemoval(token, stack, originalState);

            Hooks.callAll("visageRemoved", token, maskId);
            return true;
        });
    }

    // ==========================================
    // REMOVE HELPER METHODS
    // ==========================================

    /**
     * Builds the V14 deletion flags for removing a Visage.
     * @private
     */
    static _buildRemovalFlags(maskId, currentIdentity, stack) {
        const updateFlags = {};

        // Use V14 explicit deletion operators for atomic batch updates
        if (currentIdentity === maskId) {
            updateFlags[`flags.${DATA_NAMESPACE}.identity`] = new foundry.data.operators.ForcedDeletion();
        }

        if (stack.length === 0) {
            updateFlags[`flags.${DATA_NAMESPACE}.activeStack`] = new foundry.data.operators.ForcedDeletion();
        } else {
            updateFlags[`flags.${DATA_NAMESPACE}.activeStack`] = stack;
        }

        return updateFlags;
    }

    /**
     * Halts Sequencer animations for a removed layer and realigns survivors.
     * @private
     */
    static async _stopRemovedVisualFX(token, maskId, isBase, matrixChanged, stack, anticipatedState) {
        await VisageSequencer.remove(token, maskId, isBase);

        // Re-align survivors if the underlying physical frame changed
        if (matrixChanged && stack.length > 0) {
            for (const activeLayer of stack) {
                VisageSequencer.refreshMatrix(token, activeLayer.id, anticipatedState);
            }
        }
    }

    /**
     * Halts Token Magic FX for a removed layer.
     * @private
     */
    static async _stopRemovedTMFX(token, maskId, currentStack) {
        if (!VisageTokenMagic.isActive) return;

        const removedLayer = currentStack.find((l) => l.id === maskId);
        if (removedLayer) await VisageTokenMagic.removeLayer(token, removedLayer);
    }

    /**
     * Restores the actor's portrait if necessary after removal.
     * @private
     */
    static async _restorePortraitAfterRemoval(token, stack, originalState) {
        if (!token.actor) return;

        const targetPortrait = VisageComposer.resolvePortrait(stack, originalState, originalState?.portrait);
        if (targetPortrait && token.actor.img !== targetPortrait) {
            await token.actor.update({ img: targetPortrait });
        }
    }

    /**
     * Reverts a token to its original, default state.
     * Removes all active Visage stacks and visual effects.
     *
     * For a player, Visages hidden from them (applied by the GM) stay: see _revertAroundHidden.
     * * @param {Token|string} tokenOrId - The target Token object or its ID.
     * @returns {Promise<boolean>} True if successful.
     */
    static async revert(tokenOrId) {
        if (!game.user.isGM && game.settings.get(MODULE_ID, "gmOnlyMode")) return false;

        const token = typeof tokenOrId === "string" ? canvas.tokens.get(tokenOrId) : tokenOrId;
        if (!token) return;

        const hiddenIds = this._layerIdsHiddenFromUser(token);
        if (hiddenIds.length > 0) return this._revertAroundHidden(token, hiddenIds);

        return this._queueTask(token.id, async () => {
            const flags = token.document.flags[MODULE_ID] || {};
            const originalPortrait = flags.originalState?.portrait;

            // Remove all Sequencer effects
            await VisageSequencer.revert(token);

            // Remove all Visage-owned TMFX filters
            if (VisageTokenMagic.isActive) await VisageTokenMagic.revert(token);

            // Revert Token Data (Composer wipes flags here)
            await VisageComposer.revertToDefault(token.document);

            // Revert Actor Portrait (using cached value)
            if (token.actor && originalPortrait && token.actor.img !== originalPortrait) {
                await token.actor.update({ img: originalPortrait });
            }

            Hooks.callAll("visageReverted", token);
        });
    }

    /**
     * The ids of the token's active layers whose Visage is hidden from the current user (always
     * none for a GM). A layer whose Visage no longer exists isn't counted: nothing enforces it,
     * so a full revert still clears it.
     * @param {Token} token
     * @returns {string[]}
     * @private
     */
    static _layerIdsHiddenFromUser(token) {
        if (game.user.isGM) return [];

        const stack = token.document.getFlag(DATA_NAMESPACE, "activeStack") || [];
        return stack
            .filter((layer) => {
                const found = this._findVisageSource(token, layer.id);
                return found && this._isHiddenFromUser(found);
            })
            .map((layer) => layer.id);
    }

    /**
     * A player's revert while Visages hidden from them are active: removes every other layer and
     * keeps the hidden ones, as the Selector's "Clear All" does. Without this, a player's revert
     * (for example from a macro) would clear Visages the GM applied and hid from them, which
     * remove and toggleLayer refuse.
     *
     * Each layer goes through remove, so its effects, filters and portrait are torn down as usual.
     * This runs outside the token's task queue on purpose: remove queues its own work on that
     * queue, so calling it from inside a queued task would wait on itself forever. The
     * visageReverted hook doesn't fire, as the token isn't back to its original state.
     * @param {Token} token
     * @param {string[]} hiddenIds - Layers to keep.
     * @returns {Promise<boolean>} True if any layer was removed.
     * @private
     */
    static async _revertAroundHidden(token, hiddenIds) {
        const stack = token.document.getFlag(DATA_NAMESPACE, "activeStack") || [];
        const removable = stack.filter((layer) => !hiddenIds.includes(layer.id));

        let removedAny = false;
        for (const layer of removable) {
            if (await this.remove(token, layer.id)) removedAny = true;
        }
        return removedAny;
    }

    /**
     * Checks if a specific mask is currently active on a token.
     * * @param {Token|string} tokenOrId - The target Token object or its ID.
     * @param {string} maskId - The ID of the mask to check.
     * @returns {boolean} True if the mask is in the active stack.
     */
    static isActive(tokenOrId, maskId) {
        const token = typeof tokenOrId === "string" ? canvas.tokens.get(tokenOrId) : tokenOrId;
        if (!token) return false;
        const stack = token.document.getFlag(DATA_NAMESPACE, "activeStack") || [];
        return stack.some((l) => l.id === maskId);
    }

    /**
     * Retrieves all available Visage options for a specific token.
     * Combines Actor-specific (local) and World-level (global) options.
     * * @param {Token|string} tokenOrId - The target Token object or its ID.
     * @returns {Array<Object>} An array of available Visage data objects.
     */
    static getAvailable(tokenOrId) {
        const token = typeof tokenOrId === "string" ? canvas.tokens.get(tokenOrId) : tokenOrId;
        const actor = token?.actor;
        if (!actor) return [];

        let local = VisageData.getLocal(actor).map((v) => ({
            ...v,
            type: "local",
        }));

        // Filter out hidden local visages for players
        if (!game.user.isGM) {
            local = local.filter((v) => v.playerVisibility !== "hidden");
        }

        let globals = VisageData.globals.map((v) => ({ ...v, type: "global" }));
        if (!game.user.isGM) {
            globals = globals.filter((v) => v.public === true);
        }

        return [...local, ...globals];
    }

    /**
     * Debounces and executes a physical matrix refresh for Sequencer effects.
     * Waits for the canvas ticker to redraw the PIXI mesh before recalculating offsets.
     * @param {TokenDocument} tokenDocument - The document being updated.
     * @private
     */
    static _queuePhysicalMatrixRefresh(tokenDocument) {
        const tokenId = tokenDocument.id;

        if (this._matrixRefreshTimers.has(tokenId)) {
            clearTimeout(this._matrixRefreshTimers.get(tokenId));
        }

        const timerId = setTimeout(() => {
            this._matrixRefreshTimers.delete(tokenId);

            const token = tokenDocument.object;
            if (!token?.mesh) return;

            const activeStack = tokenDocument.flags[MODULE_ID]?.activeStack || [];
            if (activeStack.length === 0) return;

            const originalState = tokenDocument.flags[MODULE_ID]?.originalState;
            const state = VisageComposer.resolveTextureState(activeStack, originalState);
            const dim = VisageComposer.resolveScale(activeStack, originalState);
            const anticipatedState = { ...state, ...dim };

            for (const layer of activeStack) {
                if (layer.disabled) continue;
                VisageSequencer.refreshMatrix(token, layer.id, anticipatedState);
            }
        }, this.MATRIX_REFRESH_DELAY_MS);

        this._matrixRefreshTimers.set(tokenId, timerId);
    }

    /**
     * Toggles the visibility of a specific layer in the stack.
     * This triggers a "Loud Update" (plays effects if turning ON).
     * @param {Token|string} tokenOrId
     * @param {string} layerId
     */
    static async toggleLayer(tokenOrId, layerId) {
        if (!game.user.isGM && game.settings.get(MODULE_ID, "gmOnlyMode")) return false;

        const token = typeof tokenOrId === "string" ? canvas.tokens.get(tokenOrId) : tokenOrId;
        if (!token) return;

        // Abort and warn if a player tries to toggle a hidden Visage.
        if (!game.user.isGM && !this._getVisageData(token, layerId)) {
            ui.notifications.warn(game.i18n.localize("VISAGE.Notifications.EnforcedVisage"));
            return false;
        }

        return this._queueTask(token.id, async () => {
            const currentStack = token.document.getFlag(DATA_NAMESPACE, "activeStack") || [];
            const stack = foundry.utils.deepClone(currentStack);
            const layer = stack.find((l) => l.id === layerId);
            if (!layer) return;

            // 1. Toggle State & Compute Deltas
            layer.disabled = !layer.disabled;
            const isVisible = !layer.disabled;
            const { anticipatedState, matrixChanged } = this._evaluateMatrixDiff(token.document, currentStack, stack);

            // 2. Update Core Data
            await token.document.update({ [`flags.${DATA_NAMESPACE}.activeStack`]: stack });
            await VisageComposer.compose(token);

            // 3. Fire Subsystems
            await this._toggleSequencerFX(token, layer, stack, isVisible, matrixChanged, anticipatedState);
            await this._toggleTMFX(token, layer, isVisible);
        });
    }

    // ==========================================
    // TOGGLE HELPER METHODS
    // ==========================================

    /**
     * Handles starting/stopping Sequencer animations for a toggled layer,
     * and realigning survivors if the matrix shifted.
     * @private
     */
    static async _toggleSequencerFX(token, layer, stack, isVisible, matrixChanged, anticipatedState) {
        // 1. Handle the targeted layer
        if (isVisible) {
            await VisageSequencer.apply(token, layer, false, false, anticipatedState);
        } else {
            await VisageSequencer.remove(token, layer.id, false);
        }

        // Re-align the OTHER layers if the physical token frame changed
        if (matrixChanged && VisageUtilities.hasSequencer) {
            for (const activeLayer of stack) {
                if (activeLayer.id !== layer.id) {
                    VisageSequencer.refreshMatrix(token, activeLayer.id, anticipatedState);
                }
            }
        }
    }

    /**
     * Handles applying or removing Token Magic FX for a toggled layer.
     * @private
     */
    static async _toggleTMFX(token, layer, isVisible) {
        if (!VisageTokenMagic.isActive) return;

        if (isVisible) await VisageTokenMagic.applyLayer(token, layer);
        else await VisageTokenMagic.removeLayer(token, layer);
    }

    /**
     * Reorders the active stack based on a list of IDs.
     * This triggers a "Silent Update" (updates data/Z-index, skips One-Shots).
     * @param {Token|string} tokenOrId
     * @param {Array<string>} newOrderIds - Array of Layer IDs in the desired order (Bottom to Top).
     */
    static async reorderStack(tokenOrId, newOrderIds) {
        if (!game.user.isGM && game.settings.get(MODULE_ID, "gmOnlyMode")) return false;

        const token = typeof tokenOrId === "string" ? canvas.tokens.get(tokenOrId) : tokenOrId;
        if (!token) return;

        return this._queueTask(token.id, async () => {
            const currentStack = token.document.getFlag(DATA_NAMESPACE, "activeStack") || [];

            // Sort the stack to match the new ID order
            const newStack = currentStack.sort((a, b) => {
                const indexA = newOrderIds.indexOf(a.id);
                const indexB = newOrderIds.indexOf(b.id);
                return (indexA === -1 ? 0 : indexA) - (indexB === -1 ? 0 : indexB);
            });

            // 1. Update Data
            await token.document.update({
                [`flags.${DATA_NAMESPACE}.activeStack`]: newStack,
            });

            // 2. Update Composer (Recalculate Stacking Rules)
            await VisageComposer.compose(token);

            // 3. Update Sequencer (Z-Index Only)
            if (Visage.sequencerReady && VisageSequencer.updateStackOrder) {
                await VisageSequencer.updateStackOrder(token);
            }
        });
    }

    /**
     * Evaluates the visual matrix difference between the current stack and the anticipated stack.
     * Centralises the logic for detecting scale, anchor, and mirror changes.
     * @param {TokenDocument} tokenDocument - The document of the target token.
     * @param {Array<Object>} currentStack - The stack currently active on the token.
     * @param {Array<Object>} newStack - The anticipated stack after changes are applied.
     * @returns {Object} { originalState, anticipatedState, matrixChanged }
     * @private
     */
    static _evaluateMatrixDiff(tokenDocument, currentStack, newStack) {
        let originalState = tokenDocument.getFlag(DATA_NAMESPACE, "originalState");

        if (!originalState && newStack.length > 0) {
            originalState = VisageUtilities.extractVisualState(tokenDocument);
        }

        // Merge texture state and scale state into single objects
        const currentTex = VisageComposer.resolveTextureState(currentStack, originalState);
        const currentDim = VisageComposer.resolveScale(currentStack, originalState);
        const currentState = { ...currentTex, ...currentDim };

        const anticipatedTex = VisageComposer.resolveTextureState(newStack, originalState);
        const anticipatedDim = VisageComposer.resolveScale(newStack, originalState);
        const anticipatedState = { ...anticipatedTex, ...anticipatedDim };

        const matrixChanged =
            currentState.anchorX !== anticipatedState.anchorX ||
            currentState.anchorY !== anticipatedState.anchorY ||
            currentState.mirrorX !== anticipatedState.mirrorX ||
            currentState.mirrorY !== anticipatedState.mirrorY ||
            currentState.scaleX !== anticipatedState.scaleX ||
            currentState.scaleY !== anticipatedState.scaleY ||
            currentState.width !== anticipatedState.width ||
            currentState.height !== anticipatedState.height;

        return { originalState, anticipatedState, matrixChanged };
    }
}
