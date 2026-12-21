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
import { VisageVisibility } from "./visage-visibility.js";
import { VisageStackWriter } from "./visage-stack-writer.js";
import { VisageStackOps } from "./visage-stack-ops.js";
import { VisageStack } from "./visage-stack.js";
import { VisageAudience } from "./visage-audience.js";
import { VisageView } from "./visage-view.js";

/** The effect types whose file Visage picks once per application (see Visage._resolveEffectFile). */
const PICKED_EFFECT_TYPES = new Set(["visual", "audio"]);

/**
 * The core API class for the Visage module.
 * Manages the application, removal, and restoration of visual modifications (Visages) on tokens.
 * Acts as the central controller orchestrating Data, Composer, and Sequencer components.
 *
 * Every change to a token's stack is written by VisageStackWriter, which sends it to the active
 * GM's client when this client isn't that one. Building the change, checking what the user may
 * do, and playing and stopping effects, sounds, macros and Token Magic FX filters all happen here,
 * on the client that made the change, before or after the write.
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
            setAudience: this.setAudience.bind(this),
            getAudience: this.getAudience.bind(this),
            isVisibleHere: this.isVisibleHere.bind(this),
            restoreMassEdit: VisageMassEdit.forceRestore.bind(VisageMassEdit),
        };

        // 0. Visage's socket channel, which keeps every client's effects and sounds in step and
        // carries players' stack changes to the GM who writes them
        VisageSocket.initialize();
        VisageSequencer.registerMessages();
        VisageStackWriter.registerMessages();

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
            VisageSequencer.clearCanvas();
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
        VisageSequencer.canvasReady();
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
     * @param {Object|string|null} [options.audience] - Who sees the layer (see setAudience for the
     *   forms). Left out, the Visage's own region rule is used if it has one; otherwise a Visage
     *   already applied keeps the audience it had, and a new one is seen by everyone. Given, it
     *   is used instead of the Visage's rule. Only an overlay can have an audience.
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

        // Who sees the layer, if the caller says (undefined keeps what an applied layer has, or
        // uses the Visage's own rule, which is refused like any audience where it can't apply)
        const becomesIdentity = mode === "identity" || switchIdentity || clearStack;
        const ownRule = VisageAudience.normalise(data.audience);
        let audience;
        if (options.audience !== undefined) {
            audience = this._resolveAudience(token, options.audience);
            if (audience === undefined) return false;
            if (audience && !this._mayHaveAudience(data, becomesIdentity, VisageAudience.same(audience, ownRule))) return false;
            // Showing to everyone a Visage with its own region rule, or a layer that has an
            // audience, is a choice of audience too
            if (!audience && (ownRule || this.getAudience(token, maskId)) && !this._playersMaySetAudiences()) return false;
        } else if (ownRule && !this._mayHaveAudience(data, becomesIdentity, true)) {
            return false;
        }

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

        // Queued, so this client's own changes to the token play and write one after another
        return this._queueTask(token.id, async () => {
            const layer = await VisageData.toLayer(data, source);
            layer.changes.effects = await this._resolveLayerEffects(token, layer, options.triggeringEffects);
            if (audience !== undefined) layer.audience = audience;
            const change = { layer, switchIdentity, clearStack };
            const isBase = switchIdentity || clearStack;

            // 1. The stack this client expects. The writer makes the change to the token's stack as
            // it is when the change is written, which can hold a change from another client that
            // hasn't reached this one yet; the effects are realigned to the written stack after.
            const currentStack = VisageStack.read(token);
            const currentIdentity = token.document.getFlag(DATA_NAMESPACE, "identity") ?? null;
            const { stack } = VisageStackOps.apply({ stack: currentStack, identity: currentIdentity }, change);

            // 2. Tear down what the new layer replaces, then work out the token's new frame
            await this._applyTeardown(token, layer, change, currentStack);
            const { anticipatedState, matrixChanged } = this._evaluateMatrixDiff(token.document, currentStack, stack);

            // 3. Compute Timing Anchors
            const activeEffects = layer.changes.effects.filter((e) => !e.disabled);
            const minDelaySeconds = activeEffects.length ? Math.min(0, ...activeEffects.map((e) => e.delay)) : 0;
            const offsetMS = Math.abs(minDelaySeconds) * 1000;

            // 4. Orchestrate Subsystems. The layer is played as the stack will hold it: applying a
            // Visage again keeps the audience it had unless told otherwise.
            const played = stack.find((l) => l.id === layer.id) ?? layer;
            this._runVisualFX(token, played, stack, matrixChanged, anticipatedState, isBase);
            this._runMacros(token, data, offsetMS, activeEffects);
            if (VisageAudience.isEveryone(played)) this._runTMFX(token, layer.id, offsetMS, activeEffects);
            else this._noteFiltersLeftOut(token, played);

            if (offsetMS > 0) {
                // Pause the queue so the pre-effect can play before the stack is written
                await new Promise((resolve) => setTimeout(resolve, offsetMS));
            }

            // 5. Write the change (on the active GM's client, if this isn't it)
            const result = await VisageStackWriter.change(token.document, "apply", change);
            if (!result.ok) {
                await this._stopRefusedLayer(token, layer, isBase);
                return false;
            }

            this._realignToWrittenStack(token, stack, result.stack);
            Hooks.callAll("visageApplied", token, data);
            return true;
        });
    }

    /**
     * Resizes an applied layer's effects in place when the values they read from game data have
     * changed (the radius on the Active Effect that triggered it, for example), instead of
     * removing the layer and applying it again. The automation calls this when every changed
     * value goes from one number to another (see VisageAutomation._layerChange).
     *
     * The new values are written to the layer first (through the stack writer), so every client,
     * and every restore after a reload, uses them. The running copies are then resized on this
     * client and, through Visage's socket channel, on the others (see VisageSequencer.resize).
     * Nothing else about the layer is touched: its sounds, macros and filters carry on.
     *
     * The values are worked out again here, from the token as it is now. If one has meanwhile
     * become unreadable (the effect would have to stop), nothing is resized: that change also
     * triggers an evaluation, which refreshes the layer.
     * @param {Token|string} tokenOrId
     * @param {string} visageId
     * @param {Object} [options]
     * @param {ActiveEffect[]} [options.triggeringEffects] - The Active Effects the automation
     *   matched, for `@effect.` paths to read from.
     * @returns {Promise<boolean>} True if the layer now holds the current values.
     */
    static async resizeLayer(tokenOrId, visageId, { triggeringEffects = [] } = {}) {
        const token = typeof tokenOrId === "string" ? canvas.tokens.get(tokenOrId) : tokenOrId;
        if (!token) return false;

        const found = this._getVisageData(token, visageId);
        if (!found) return false;

        return this._queueTask(token.id, async () => {
            const stack = VisageStack.read(token);
            const layer = stack.find((l) => l.id === visageId);
            if (!layer) return false;

            const context = { actor: token.actor, effects: triggeringEffects };
            const { changed, inPlace } = VisageDataPaths.layerValueChanges(found.data.changes?.effects, layer.changes?.effects, context);
            if (Object.keys(changed).length === 0) return true;
            if (!inPlace) return false;

            const result = await VisageStackWriter.change(token.document, "setEffectValues", { layerId: visageId, values: changed });
            if (!result.ok) return false;

            const written = result.stack.find((l) => l.id === visageId);
            if (written && !written.disabled) VisageSequencer.resize(token, visageId, resizedEffects(written, changed));
            return true;
        });
    }

    // ==========================================
    // APPLY HELPER METHODS
    // ==========================================

    /**
     * Works out what a layer's effects need from the game and their files before they play: the
     * values they read from game data (see VisageDataPaths.resolveLayerEffects), the file each
     * visual effect and sound plays, and for effects sized by radius, how far out its art reaches
     * (see _resolveEffectFile). Says in the console when an effect's path gave no usable number, so a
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
        return Promise.all(effects.map((effect) => this._resolveEffectFile(token, layer, effect)));
    }

    /**
     * The file a visual effect or sound plays (`resolvedFile`), picked when the layer is applied
     * (at random from its path's files, see VisageArtFit.pickFile) and stored on the layer. Every
     * client, every restore after a reload and every refresh of the layer (switching it off and on,
     * a resize) then plays that file, while applying the Visage again makes a new pick. A path
     * Visage can't pick from is left for Sequencer (a file pattern, which it picks from on every
     * play) or for playback's own lookup (a database path that doesn't exist) as before.
     *
     * For an effect sized by radius, also how far out that file's art reaches (see _fitRadiusArt).
     * An effect sized by radius with no radius isn't played, so nothing is picked for it.
     * @returns {Promise<Object>} The effect, with its file (and fill) when they apply.
     * @private
     */
    static async _resolveEffectFile(token, layer, effect) {
        if (effect.disabled || !PICKED_EFFECT_TYPES.has(effect.type)) return effect;

        const isRadius = VisageDataPaths.readsRadius(effect);
        if (isRadius && effect.resolvedRadius === null) return effect;

        const resolvedFile = VisageArtFit.pickFile(effect.path);
        if (!isRadius) return resolvedFile ? { ...effect, resolvedFile } : effect;
        return this._fitRadiusArt(token, layer, effect, resolvedFile);
    }

    /**
     * For an effect sized by radius: its picked file, and how far out that file's art reaches
     * (`resolvedFill`, see VisageArtFit.measure), stored on the layer so every client and every
     * restore draws it at the same size. With "Fit the art to the radius" off, or when the art can't
     * be measured, the fill is 1 (the frame's edge sits on the radius). Without a picked file (a file
     * pattern), the frame sits on the radius, as Visage can't know which file Sequencer will play.
     * @param {Token} token
     * @param {Object} layer
     * @param {Object} effect
     * @param {string|null} resolvedFile - The file picked for it (see _resolveEffectFile).
     * @returns {Promise<Object>}
     * @private
     */
    static async _fitRadiusArt(token, layer, effect, resolvedFile) {
        const fitArt = effect.fitArt ?? true;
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
     * Retrieves and validates Visage data, enforcing GM permissions for private globals (the rule
     * is VisageVisibility's).
     * @returns {{data: Object, source: string}|null} Null if the Visage doesn't exist or is hidden from the current user.
     * @private
     */
    static _getVisageData(token, maskId) {
        const found = VisageVisibility.find(token.actor, maskId);
        if (!found) return null;
        if (!VisageVisibility.isHiddenFrom(found)) return found;

        const kind = found.source === "global" ? "private Global" : "hidden Local";
        console.warn(`Visage | User ${game.user.name} attempted to access ${kind} Visage ${maskId}`);
        return null;
    }

    /**
     * Ends the effects and filters of whatever the new layer replaces: every layer when the
     * stack is cleared, the current identity when switching identity, and the layer's own earlier
     * copy when the Visage is already applied. The stack itself is changed by the writer.
     * @private
     */
    static async _applyTeardown(token, layer, { switchIdentity, clearStack }, currentStack) {
        let remaining = currentStack;
        if (clearStack) remaining = await this._handleClearStackTeardown(token);
        else if (switchIdentity) remaining = await this._handleSwitchIdentityTeardown(token, currentStack);

        // Wipe old TMFX state if overwriting an existing Visage with the exact same ID
        const overwrittenLayer = remaining.find((l) => l.id === layer.id);
        if (overwrittenLayer && VisageTokenMagic.isActive) {
            await VisageTokenMagic.removeLayer(token, overwrittenLayer);
        }
    }

    /**
     * Stops the effects and filters of a layer the writer refused to add. Its effects have
     * already started (they play before the write, so a pre-effect can lead), so without this
     * they would keep playing for a layer that isn't on the token. The writer only refuses what
     * this client's own checks allow when the two clients disagree about what the user may do
     * (for example, a Visage hidden from players a moment ago), so this is rare. A macro the
     * layer ran, and layers the teardown ended, are not brought back.
     * @private
     */
    static async _stopRefusedLayer(token, layer, isBase) {
        await VisageSequencer.remove(token, layer.id, isBase);
        if (VisageTokenMagic.isActive) await VisageTokenMagic.removeLayer(token, layer);
    }

    /**
     * Realigns the token's effects when the stack the writer wrote isn't the one this client
     * expected (a change from another client reached the token first), so they follow the
     * token's actual frame (anchor, scale and mirroring).
     * @param {Token} token
     * @param {Object[]} expectedStack - The stack this client worked out and lined the effects up with.
     * @param {Object[]} writtenStack - The stack the writer wrote.
     * @private
     */
    static _realignToWrittenStack(token, expectedStack, writtenStack) {
        if (!writtenStack?.length || sameLayers(expectedStack, writtenStack)) return;

        const { anticipatedState, matrixChanged } = this._evaluateMatrixDiff(token.document, expectedStack, writtenStack);
        if (!matrixChanged) return;
        for (const layer of writtenStack) {
            if (!layer.disabled) VisageSequencer.refreshMatrix(token, layer.id, anticipatedState);
        }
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

    /**
     * Says in the console, for a GM, that a layer's Token Magic FX filters aren't applied because
     * it has an audience: filters are drawn for everyone, so a layer with an audience leaves them
     * out (see VisageAudience.split).
     * @param {Token} token
     * @param {Object} layer
     * @private
     */
    static _noteFiltersLeftOut(token, layer) {
        if (!game.user.isGM || !VisageTokenMagic.isActive) return;
        if (!(layer.changes?.effects ?? []).some((e) => e.type === "tmfx" && !e.disabled)) return;
        console.info(`Visage | "${layer.label}" on ${token.name} has an audience, so its Token Magic FX filters aren't applied (they are drawn for everyone).`);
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
            const currentStack = VisageStack.read(token);

            // The writer removes the layer from the token's current stack (and restores the
            // portrait); this client then stops its effects and filters
            const result = await VisageStackWriter.change(token.document, "remove", { layerId: maskId });
            if (!result.ok || !result.changed) return false;

            await this._stopRemovedLayers(token, result, currentStack);
            return true;
        });
    }

    // ==========================================
    // REMOVE HELPER METHODS
    // ==========================================

    /**
     * After the writer has removed layers: stops each removed layer's effects and filters, fires
     * visageRemoved for it, and realigns the layers that are left if the token's frame changed.
     *
     * The frame is compared after the write, from the token's own data, so it only runs while
     * layers are left: removing the last layer also clears the token's original state, and with no
     * layers there is nothing to realign.
     * @param {Token} token
     * @param {import("./visage-stack-writer.js").StackResult} result - The writer's result.
     * @param {Object[]} previousStack - This client's copy of the stack before the change, for the
     *   removed layers' Token Magic FX filters.
     * @private
     */
    static async _stopRemovedLayers(token, result, previousStack) {
        for (const layerId of result.removedIds) {
            await VisageSequencer.remove(token, layerId, layerId === result.previousIdentity);
            await this._stopRemovedTMFX(token, layerId, previousStack);
            Hooks.callAll("visageRemoved", token, layerId);
        }

        const survivors = result.stack ?? [];
        if (survivors.length === 0) return;

        const { anticipatedState, matrixChanged } = this._evaluateMatrixDiff(token.document, previousStack, survivors);
        if (!matrixChanged) return;
        for (const layer of survivors) {
            VisageSequencer.refreshMatrix(token, layer.id, anticipatedState);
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
     * Reverts a token to its original, default state.
     * Removes all active Visage stacks and visual effects.
     *
     * For a player, Visages hidden from them (applied by the GM) stay, as the Selector's "Clear
     * All" keeps them: the writer removes every other layer in one write, and this client stops
     * their effects and fires visageRemoved for each. Without that, a player's revert (for example
     * from a macro) would clear Visages the GM applied and hid from them, which remove and
     * toggleLayer refuse. visageReverted fires only when the token is back to its original state.
     * @param {Token|string} tokenOrId - The target Token object or its ID.
     * @returns {Promise<boolean>} True if anything was reverted or removed.
     */
    static async revert(tokenOrId) {
        if (!game.user.isGM && game.settings.get(MODULE_ID, "gmOnlyMode")) return false;

        const token = typeof tokenOrId === "string" ? canvas.tokens.get(tokenOrId) : tokenOrId;
        if (!token) return;

        return this._queueTask(token.id, async () => {
            const currentStack = VisageStack.read(token);

            // The writer reverts the token's data and portrait; this client then stops the effects
            const result = await VisageStackWriter.change(token.document, "revert");
            if (!result.ok) return false;
            if (!result.reverted) {
                await this._stopRemovedLayers(token, result, currentStack);
                return result.removedIds.length > 0;
            }

            // Remove all Sequencer effects
            await VisageSequencer.revert(token);

            // Remove all Visage-owned TMFX filters
            if (VisageTokenMagic.isActive) await VisageTokenMagic.revert(token);

            Hooks.callAll("visageReverted", token);
            return true;
        });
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
        const stack = VisageStack.read(token);
        return stack.some((l) => l.id === maskId);
    }

    // ==========================================
    // AUDIENCES
    // ==========================================

    /**
     * Sets who sees a layer applied to a token. Only an overlay with something an audience can be
     * shown (see VisageAudience.split) can have an audience; showing a layer to everyone is always
     * possible. A player can set audiences on tokens they own, unless the GM has turned that off.
     *
     * The audience can be given as:
     * - `null` or `"everyone"`: everyone;
     * - `{ only: tokens }`: only these tokens;
     * - `{ except: tokens }`: everyone except these tokens;
     * - `{ region: name }`: the tokens inside a region attached to the token wearing the layer,
     *   found by its name or id; `{ region: true }`: inside any region attached to it;
     * - an audience as getAudience returns it (`{ kind, tokens }`, or `{ kind: "region", region }`
     *   with null for any region).
     *
     * `tokens` is a list of token ids, TokenDocuments or tokens on the canvas, all on the scene of
     * the token wearing the layer, or `"targets"` for this user's targeted tokens on that scene.
     *
     * The layer's effects follow (see _followAudienceChange): given an audience, its shared copies
     * end and each client plays its own where the layer is shown; shown to everyone again, each
     * client ends its own and this client plays the shared copies of its looping effects.
     * @param {Token|string} tokenOrId - The token wearing the layer, or its id.
     * @param {string} layerId - The layer (the applied Visage's id).
     * @param {Object|string|null} audience
     * @returns {Promise<boolean>} True if the token's stack now gives the layer that audience.
     */
    static async setAudience(tokenOrId, layerId, audience) {
        if (!game.user.isGM && game.settings.get(MODULE_ID, "gmOnlyMode")) return false;

        const token = typeof tokenOrId === "string" ? canvas.tokens.get(tokenOrId) : tokenOrId;
        if (!token) return false;

        if (!game.user.isGM && !this._getVisageData(token, layerId)) {
            ui.notifications.warn(game.i18n.localize("VISAGE.Notifications.EnforcedVisage"));
            return false;
        }

        const resolved = this._resolveAudience(token, audience);
        if (resolved === undefined) return false;

        return this._queueTask(token.id, async () => {
            const currentStack = VisageStack.read(token);
            const layer = currentStack.find((l) => l.id === layerId);
            if (!layer) return false;

            const identity = token.document.getFlag(DATA_NAMESPACE, "identity") ?? null;
            const ownRule = VisageAudience.normalise(this._getVisageData(token, layerId)?.data?.audience);
            if (resolved && !this._mayHaveAudience({ label: layer.label, mode: layer.mode, changes: layer.changes }, layer.id === identity, VisageAudience.same(resolved, ownRule))) return false;
            if (!resolved && !this._playersMaySetAudiences()) return false;

            const result = await VisageStackWriter.change(token.document, "setAudience", { layerId, audience: resolved });
            if (!result.ok) return false;

            // Unchanged on the token: another client already made this change, and its effects
            const written = result.stack?.find((l) => l.id === layerId);
            if (result.changed && written) await this._followAudienceChange(token, layer, written, currentStack, result.stack);
            return true;
        });
    }

    /**
     * After the writer has changed who sees a layer: moves its effects between the shared copies
     * every client sees and each client's own copies (see VisageSequencer), and adds or removes
     * its Token Magic FX filters, which only a layer shown to everyone has. Each client starts or
     * ends its own copies as it follows its view, so only the shared copies are handled here.
     *
     * Who sees the layer can also change what the token's document shows (an "everyone except"
     * layer is composed, an "only" layer isn't), so the shared copies of the other layers are
     * realigned if the token's frame moved.
     * @param {Token} token
     * @param {Object} before - The layer as this client had it.
     * @param {Object} after - The layer as written.
     * @param {Object[]} currentStack - This client's stack before the change.
     * @param {Object[]} writtenStack - The stack as written.
     * @private
     */
    static async _followAudienceChange(token, before, after, currentStack, writtenStack) {
        const { anticipatedState, matrixChanged } = this._evaluateMatrixDiff(token.document, currentStack, writtenStack);
        if (matrixChanged) {
            for (const layer of writtenStack) {
                if (layer.id !== after.id && !layer.disabled) VisageSequencer.refreshMatrix(token, layer.id, anticipatedState);
            }
        }

        const wasEveryone = VisageAudience.isEveryone(before);
        const isEveryone = VisageAudience.isEveryone(after);
        if (wasEveryone === isEveryone || after.disabled) return;

        if (isEveryone) {
            VisageSequencer.playShared(token, after, anticipatedState);
            if (VisageTokenMagic.isActive) await VisageTokenMagic.applyLayer(token, after);
            return;
        }

        await VisageSequencer.endShared(token, after.id);
        if (VisageTokenMagic.isActive) await VisageTokenMagic.removeLayer(token, after);
        this._noteFiltersLeftOut(token, after);
    }

    /**
     * Who sees a layer applied to a token.
     * @param {Token|string} tokenOrId - The token wearing the layer, or its id.
     * @param {string} layerId - The layer (the applied Visage's id).
     * @returns {{kind: "only"|"except", tokens: string[]}|null} The audience, or null when
     *   everyone sees the layer (or the token has no such layer).
     */
    static getAudience(tokenOrId, layerId) {
        const token = typeof tokenOrId === "string" ? canvas.tokens.get(tokenOrId) : tokenOrId;
        const layer = token ? VisageStack.read(token).find((l) => l.id === layerId) : null;
        return VisageAudience.normalise(layer?.audience);
    }

    /**
     * Whether this client shows a layer applied to a token now: to everyone, or to a token this
     * user is looking through (the tokens they control; with none, for a player, the tokens their
     * vision uses, and for a GM, the public view).
     * @param {Token|string} tokenOrId - The token wearing the layer, or its id.
     * @param {string} layerId - The layer (the applied Visage's id).
     * @returns {boolean} False if the token has no such layer.
     */
    static isVisibleHere(tokenOrId, layerId) {
        const token = typeof tokenOrId === "string" ? canvas.tokens.get(tokenOrId) : tokenOrId;
        return token ? VisageView.isShownHere(token.document ?? token, layerId) : false;
    }

    /**
     * Turns an audience given to the API into its stored shape (see setAudience for the forms).
     * Warns in the console and returns undefined for anything else, including a token that isn't
     * on the scene of the token wearing the layer.
     * @param {Token} token - The token wearing the layer.
     * @param {*} audience
     * @returns {{kind: string, tokens: string[]}|{kind: string, region: string|null}|null|undefined}
     *   Null for everyone.
     * @private
     */
    static _resolveAudience(token, audience) {
        const notUnderstood = (why) => {
            console.warn(`Visage | Couldn't use the audience given for ${token.name}: ${why}.`, audience);
            return undefined;
        };
        if (audience === null || audience === "everyone") return null;
        if (!audience || typeof audience !== "object" || Array.isArray(audience)) return notUnderstood("it isn't an audience");

        const { ONLY, EXCEPT, REGION } = VisageAudience.KINDS;
        if (audience.kind === REGION || (!Object.hasOwn(audience, "kind") && Object.hasOwn(audience, REGION))) {
            if (Object.hasOwn(audience, ONLY) || Object.hasOwn(audience, EXCEPT)) return notUnderstood(`give either "${REGION}", "${ONLY}" or "${EXCEPT}"`);
            const region = audience.region;
            const named = typeof region === "string" && region.trim().length > 0;
            if (!named && region !== true && region !== null && !(audience.kind === REGION && region === undefined)) return notUnderstood("its region isn't a name, an id or true");
            return VisageAudience.normalise({ kind: REGION, region: named ? region : null });
        }
        let kind;
        let list;
        if (Object.hasOwn(audience, "kind")) [kind, list] = [audience.kind, audience.tokens];
        else if (Object.hasOwn(audience, ONLY) !== Object.hasOwn(audience, EXCEPT)) [kind, list] = Object.hasOwn(audience, ONLY) ? [ONLY, audience[ONLY]] : [EXCEPT, audience[EXCEPT]];
        else return notUnderstood(`give either "${ONLY}" or "${EXCEPT}"`);

        const scene = token.document.parent;
        if (list === "targets") list = [...game.user.targets].filter((target) => target.document.parent === scene);
        if (!Array.isArray(list)) return notUnderstood("its tokens aren't a list");

        const ids = [];
        for (const entry of list) {
            const doc = typeof entry === "string" ? scene.tokens.get(entry) : entry instanceof foundry.abstract.Document ? entry : entry?.document;
            if (!(doc instanceof foundry.abstract.Document) || doc.documentName !== "Token" || doc.parent !== scene || !scene.tokens.has(doc.id)) {
                return notUnderstood(`${typeof entry === "string" ? entry : (entry?.name ?? entry)} isn't a token on ${scene.name}`);
            }
            ids.push(doc.id);
        }

        const resolved = { kind, tokens: ids };
        const problem = VisageAudience.problem(resolved);
        if (problem) return notUnderstood(problem);
        return VisageAudience.normalise(resolved);
    }

    /**
     * Whether this user may give a Visage an audience, telling them why not: players may be
     * stopped by the GM (except from a Visage's own rule), an identity is seen by everyone, and a
     * Visage that only changes what every token shares has nothing to show. A Visage's own rule is
     * checked the same way, so one that can't apply is refused rather than shown to everyone.
     * @param {{label: string, mode: string, changes: Object}} visage - The Visage, or its layer.
     * @param {boolean} isIdentity - It is, or would become, the token's identity.
     * @param {boolean} [ownRule=false] - The audience is the Visage's own region rule, which is
     *   part of the Visage rather than a choice, so the GM's setting for players doesn't apply.
     * @returns {boolean}
     * @private
     */
    static _mayHaveAudience(visage, isIdentity, ownRule = false) {
        if (!ownRule && !this._playersMaySetAudiences()) return false;
        if (isIdentity || visage.mode === "identity") {
            ui.notifications.warn(game.i18n.localize("VISAGE.Notifications.IdentityAudience"));
            return false;
        }
        if (!VisageAudience.canShow(visage.changes)) {
            ui.notifications.warn(game.i18n.format("VISAGE.Notifications.NothingToShow", { label: visage.label }));
            return false;
        }
        return true;
    }

    /**
     * Whether this user may set audiences: a GM always may, a player unless the GM has turned it
     * off (telling them so).
     * @returns {boolean}
     * @private
     */
    static _playersMaySetAudiences() {
        if (game.user.isGM || game.settings.get(MODULE_ID, "playerAudiences")) return true;
        ui.notifications.warn(game.i18n.localize("VISAGE.Notifications.PlayerAudiencesOff"));
        return false;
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

            const activeStack = VisageStack.read(tokenDocument);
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
     *
     * On or off is decided from this client's copy of the stack, and the writer is told which
     * (rather than to flip it), so two users switching the same layer at once both get what they
     * asked for. If the writer finds the layer already in that state, another client has already
     * started or stopped its effects, so nothing more happens here.
     * @param {Token|string} tokenOrId
     * @param {string} layerId
     * @returns {Promise<boolean|undefined>} False if refused; undefined if the token or layer isn't there.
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
            const currentStack = VisageStack.read(token);
            const current = currentStack.find((l) => l.id === layerId);
            if (!current) return;

            // 1. Write the new state
            const disabled = !current.disabled;
            const result = await VisageStackWriter.change(token.document, "setDisabled", { layerId, disabled });
            if (!result.ok) return false;
            if (!result.changed) return true;

            // 2. Fire Subsystems, from the stack as written
            const layer = result.stack.find((l) => l.id === layerId) ?? { ...current, disabled };
            const isVisible = !disabled;
            const { anticipatedState, matrixChanged } = this._evaluateMatrixDiff(token.document, currentStack, result.stack);
            await this._toggleSequencerFX(token, layer, result.stack, isVisible, matrixChanged, anticipatedState);
            await this._toggleTMFX(token, layer, isVisible);
            return true;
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
     * Handles applying or removing Token Magic FX for a toggled layer. A layer with an audience
     * has no filters (they are drawn for everyone).
     * @private
     */
    static async _toggleTMFX(token, layer, isVisible) {
        if (!VisageTokenMagic.isActive) return;

        if (!isVisible) await VisageTokenMagic.removeLayer(token, layer);
        else if (VisageAudience.isEveryone(layer)) await VisageTokenMagic.applyLayer(token, layer);
        else this._noteFiltersLeftOut(token, layer);
    }

    /**
     * Reorders the active stack based on a list of IDs.
     * This triggers a "Silent Update" (updates data/Z-index, skips One-Shots).
     * @param {Token|string} tokenOrId
     * @param {Array<string>} newOrderIds - Array of Layer IDs in the desired order (Bottom to Top).
     * @returns {Promise<boolean|undefined>} False if refused; undefined if the token isn't there.
     */
    static async reorderStack(tokenOrId, newOrderIds) {
        if (!game.user.isGM && game.settings.get(MODULE_ID, "gmOnlyMode")) return false;

        const token = typeof tokenOrId === "string" ? canvas.tokens.get(tokenOrId) : tokenOrId;
        if (!token) return;

        return this._queueTask(token.id, async () => {
            // 1. The writer sorts the token's current stack and recomposes it (stacking rules)
            const result = await VisageStackWriter.change(token.document, "reorder", { order: newOrderIds });
            if (!result.ok) return false;

            // 2. Update Sequencer (Z-Index Only)
            if (Visage.sequencerReady && VisageSequencer.updateStackOrder) {
                await VisageSequencer.updateStackOrder(token);
            }
            return true;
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

/**
 * Whether two stacks hold the same layers in the same order, each switched on or off alike.
 * @param {Object[]} a
 * @param {Object[]} b
 * @returns {boolean}
 */
function sameLayers(a, b) {
    if (a.length !== b.length) return false;
    return a.every((layer, index) => layer.id === b[index].id && Boolean(layer.disabled) === Boolean(b[index].disabled));
}

/**
 * What VisageSequencer.resize needs of each resized effect: its id, its new radius, and how far
 * out its art reaches (unchanged, as the same file is playing).
 * @param {Object} layer - The layer as written.
 * @param {Object<string, number>} changed - The new radius of each changed effect, by id.
 * @returns {Array<{id: string, resolvedRadius: number, resolvedFill: number|undefined}>}
 */
function resizedEffects(layer, changed) {
    return (layer.changes?.effects ?? [])
        .filter((effect) => Object.hasOwn(changed, effect.id) && !effect.disabled)
        .map(({ id, resolvedRadius, resolvedFill }) => ({ id, resolvedRadius, resolvedFill }));
}
