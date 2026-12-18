/**
 * @file The central logic engine for layering Visage effects.
 * Responsible for calculating the final token appearance by composing
 * a "Base State" (Snapshot) with a stack of "Layers" (Masks/Visages).
 * @module visage
 */

import { VisageUtilities } from "../utils/visage-utilities.js";
import { VisageSystems } from "../integrations/visage-systems.js";
import { MODULE_ID } from "./visage-constants.js";
import { VisageDAT } from "../integrations/visage-dat.js";
import { VisageRMU } from "../integrations/visage-rmu.js";
import { VisageStack } from "./visage-stack.js";
import { VisageDataModel } from "../data/visage-data-model.js";
import { VisageAudience } from "./visage-audience.js";

/**
 * The VisageComposer class handles the mathematical composition of token data.
 * It implements a non-destructive layering system that allows multiple visual
 * effects (Visages) to be stacked on top of a token's original "True Form".
 */
export class VisageComposer {
    /**
     * Composes the final appearance of a token by layering the active stack on top of its base state.
     * The document shows the public stack (see VisageAudience): layers with an audience of "only
     * these tokens" are stored in the stack but not composed, and a layer with any audience
     * contributes only what an audience is shown. Every layer is still written to the stack.
     * Works from the token's document alone, so a GM's client can compose a token on a scene it
     * isn't viewing (the stack writer does this for players' changes).
     * @param {Token|TokenDocument} tokenOrDoc - The token (canvas placeable) or its document.
     * @param {Array<Object>|null} [stackOverride=null] - An optional stack of layers to use.
     * @param {Object|null} [baseOverride=null] - An optional base state snapshot to use.
     * @returns {Promise<void>}
     */
    static async compose(tokenOrDoc, stackOverride = null, baseOverride = null) {
        const tokenDoc = tokenOrDoc instanceof foundry.abstract.Document ? tokenOrDoc : tokenOrDoc?.document;
        if (!tokenDoc) return;

        // 1. Retrieve Context & Base State
        const allFlags = tokenDoc.flags[MODULE_ID] || {};
        const currentStack = stackOverride ?? VisageStack.read(tokenDoc);

        if (currentStack.length === 0 && !baseOverride) {
            return this.revertToDefault(tokenDoc);
        }

        let base = baseOverride ?? allFlags.originalState;

        if (!base) {
            base = VisageUtilities.extractVisualState(tokenDoc);

            // Explicitly snapshot PF2E linkage flags so they can be perfectly restored
            if (game.system.id === "pf2e") {
                base.flags = base.flags || {};
                base.flags.pf2e = {
                    linkToActorSize: tokenDoc.getFlag("pf2e", "linkToActorSize"),
                    autoscale: tokenDoc.getFlag("pf2e", "autoscale"),
                };
            }
        }

        // 2. Calculate the single composite state, from the layers everyone sees
        const state = this._calculateCompositeState(base, VisageAudience.publicComposition(currentStack));

        // 3. Reconstruct Final Data
        const finalData = this._reconstructFinalData(state);
        VisageSystems.process(finalData, base, { scaleX: finalData.texture.scaleX, scaleY: finalData.texture.scaleY, tokenDoc });

        // 4. Build Atomic Update Payload
        const updateData = {
            ...finalData,
            [`flags.${MODULE_ID}.activeStack`]: currentStack,
            [`flags.${MODULE_ID}.originalState`]: base,
        };

        delete updateData.effects;
        if (updateData.flags) delete updateData.flags;
        if (finalData.light) updateData.light = finalData.light;

        // Dylan's Automated Tokens compatibility
        const datPayload = VisageDAT.getUpdatePayload(tokenDoc, state.finalData?.flags?.["dylans-animated-tokens"]);
        Object.assign(updateData, datPayload);

        // RMU Lighting compatibility
        const rmuPayload = VisageRMU.getUpdatePayload(tokenDoc, state.finalData?.flags?.["rmu-lighting-vision"]);
        Object.assign(updateData, rmuPayload);

        // Actively calculate and enforce DAT anchors
        if (VisageDAT.isActive) {
            const datState = state.finalData?.flags?.["dylans-animated-tokens"];
            if (datState?.spritesheet && !datState?.unlockedanchor) {
                const currentScale = updateData.texture?.scaleX ?? 1;
                const anchors = await VisageDAT.getCalculatedAnchors(datState.sheetsrc, datState.sheetstyle, datState.animationframes, currentScale);

                updateData.texture = updateData.texture || {};
                updateData.texture.anchorX = anchors.anchorX;
                updateData.texture.anchorY = anchors.anchorY;
            }
        }

        // Flatten the texture object to bypass third-party module collisions
        if (updateData.texture) {
            for (const [key, val] of Object.entries(updateData.texture)) {
                updateData[`texture.${key}`] = val;
            }
            delete updateData.texture; // Remove the nested object to force flat-key updates
        }

        // 5. Execute Native Update
        await tokenDoc.update(updateData, {
            visageUpdate: true,
            scenescape: true,
            animate: finalData.animateTransition ?? true,
        });
    }

    /**
     * Consolidates the iteration and override logic into a single mathematical pass.
     * Enforces strict separation of concerns by acting purely as a state calculator.
     * @private
     */
    static _calculateCompositeState(base, stack) {
        // Guarantee nested object structures exist before deep cloning
        const safeBase = foundry.utils.mergeObject({ texture: {}, flags: {} }, base);

        const state = {
            src: safeBase.texture.src || "",
            scaleX: Math.abs(safeBase.texture.scaleX ?? 1),
            scaleY: Math.abs(safeBase.texture.scaleY ?? 1),
            mirrorX: (safeBase.texture.scaleX ?? 1) < 0,
            mirrorY: (safeBase.texture.scaleY ?? 1) < 0,
            anchorX: safeBase.texture.anchorX ?? 0.5,
            anchorY: safeBase.texture.anchorY ?? 0.5,
            fit: safeBase.texture.fit ?? "contain",
            finalData: foundry.utils.deepClone(safeBase),
        };

        for (const layer of stack) {
            if (layer.disabled) continue;
            this._applyLayerChanges(state, layer.changes || {}, layer.mode);
        }

        return state;
    }

    /**
     * Helper to apply layer overrides.
     * @private
     */
    static _applyLayerChanges(state, c, mode) {
        state.src = c.texture?.src || state.src;
        state.anchorX = c.texture?.anchorX ?? state.anchorX;
        state.anchorY = c.texture?.anchorY ?? state.anchorY;
        state.fit = c.texture?.fit ?? state.fit;
        state.scaleX = c.scale ?? state.scaleX;
        state.scaleY = c.scale ?? state.scaleY;
        state.mirrorX = c.mirrorX ?? state.mirrorX;
        state.mirrorY = c.mirrorY ?? state.mirrorY;

        // Merge properties
        Object.assign(state.finalData, {
            disposition: c.disposition ?? state.finalData.disposition,
            name: c.name || state.finalData.name,
            width: c.width ?? state.finalData.width,
            height: c.height ?? state.finalData.height,
            depth: c.depth ?? state.finalData.depth,
            alpha: c.alpha ?? state.finalData.alpha,
            lockRotation: c.lockRotation ?? state.finalData.lockRotation,
            animateTransition: c.animateTransition ?? state.finalData.animateTransition,
        });

        // A layer replaces the ring and light (ON) or removes them (OFF), with all their settings;
        // one that inherits (null) leaves what the layers beneath composed
        const ring = VisageDataModel.tokenRing(c.ring);
        if (ring) state.finalData.ring = ring;
        const light = VisageDataModel.tokenLight(c.light);
        if (light) state.finalData.light = light;

        this._applyThirdPartyFlags(state, c, mode);
    }

    static _applyThirdPartyFlags(state, c, mode) {
        const datFlag = c.flags?.["dylans-animated-tokens"];
        const rmuFlag = c.flags?.["rmu-lighting-vision"];

        if (!datFlag) {
            if (mode === "identity") delete state.finalData.flags["dylans-animated-tokens"];
        } else {
            state.finalData.flags["dylans-animated-tokens"] = datFlag;
        }

        const lightState = c.light?.state;
        const { ON, OFF } = VisageDataModel.SWITCH;

        // A light switched off has no RMU light either, whatever RMU settings the layer kept
        if (rmuFlag && lightState !== OFF) {
            state.finalData.flags["rmu-lighting-vision"] = rmuFlag;
        } else if (mode === "identity") {
            delete state.finalData.flags["rmu-lighting-vision"];
        } else if (lightState === ON || lightState === OFF) {
            // An overlay setting a native light without RMU properties, or switching the light
            // off: suppress the base token's RMU flags and inject the bypass flag
            state.finalData.flags["rmu-lighting-vision"] = { isVisageOverride: true, baseIllumination: "-1", isMagical: false, isUtter: false, isConstant: false };
        }
    }

    /**
     * Re-bakes the atomic properties into the standard Foundry data structure.
     * @private
     */
    static _reconstructFinalData(state) {
        const data = state.finalData;
        data.texture.src = state.src;
        data.texture.scaleX = state.scaleX * (state.mirrorX ? -1 : 1);
        data.texture.scaleY = state.scaleY * (state.mirrorY ? -1 : 1);

        // Invert the physical anchor if the texture is mirrored so it remains inside the bounding box
        data.texture.anchorX = state.mirrorX ? 1 - (state.anchorX ?? 0.5) : (state.anchorX ?? 0.5);
        data.texture.anchorY = state.mirrorY ? 1 - (state.anchorY ?? 0.5) : (state.anchorY ?? 0.5);

        data.texture.fit = state.fit;

        return data;
    }

    /**
     * Calculates the final texture orientation, scale, and anchor state the token's document
     * shows for a stack (its public stack, see VisageAudience), or, given viewers, the state a
     * client looking through those tokens shows (the layers shown to them).
     * @param {Object[]} stack
     * @param {Object} [originalState]
     * @param {Set<string>|string[]|null} [viewers=null] - The tokens a client's user is looking
     *   through (see VisageView), for that client's view rather than the public one.
     */
    static resolveTextureState(stack, originalState, viewers = null) {
        const layers = viewers ? VisageAudience.forComposing(VisageAudience.visibleLayers(stack, viewers)) : VisageAudience.publicComposition(stack);
        const state = this._calculateCompositeState(originalState || {}, layers);

        return {
            anchorX: state.anchorX,
            anchorY: state.anchorY,
            scaleX: state.scaleX,
            scaleY: state.scaleY,
            mirrorX: state.mirrorX,
            mirrorY: state.mirrorY,
        };
    }

    /**
     * Public API to revert a token to its clean, original state.
     * Removes all Visage effects, clears the stack, and restores the original visual data.
     * @param {TokenDocument} tokenDoc - The token document to revert.
     * @returns {Promise<TokenDocument>} The updated document.
     */
    static async revertToDefault(tokenDoc) {
        if (!tokenDoc) return;
        const flags = tokenDoc.flags[MODULE_ID] || {};
        return this._revert(tokenDoc, flags);
    }

    /**
     * Internal implementation of the revert logic.
     * Distinguishes between tokens that have a "clean snapshot" and those that don't.
     * @private
     * @param {TokenDocument} tokenDoc - The token document.
     * @param {Object} flags - The current flags on the document.
     */
    static async _revert(tokenDoc, flags) {
        // Scenario A: No snapshot exists (e.g. data cleaned manually or never initialised).
        // We just remove the flags to ensure the token is marked as "clean".
        if (!flags.originalState) {
            const clearFlags = {
                [`flags.${MODULE_ID}.activeStack`]: new foundry.data.operators.ForcedDeletion(),
                [`flags.${MODULE_ID}.originalState`]: new foundry.data.operators.ForcedDeletion(),
                [`flags.${MODULE_ID}.identity`]: new foundry.data.operators.ForcedDeletion(),
            };
            return tokenDoc.update(clearFlags, { visageUpdate: true, animate: true });
        }

        // Scenario B: Snapshot exists.
        // Restore the original visual data from the snapshot AND wipe the flags in a single update.
        const original = flags.originalState;

        const updateData = {
            ...original,
            [`flags.${MODULE_ID}.activeStack`]: new foundry.data.operators.ForcedDeletion(),
            [`flags.${MODULE_ID}.stack`]: new foundry.data.operators.ForcedDeletion(), // Clean legacy key from V1
            [`flags.${MODULE_ID}.originalState`]: new foundry.data.operators.ForcedDeletion(),
            [`flags.${MODULE_ID}.identity`]: new foundry.data.operators.ForcedDeletion(),
        };

        // Enforce System Integrity
        const context = {
            scaleX: original.texture?.scaleX ?? 1,
            scaleY: original.texture?.scaleY ?? 1,
            tokenDoc,
        };

        // Dylan's Automated Tokens compatibility
        const datRestore = VisageDAT.getRestorePayload(original);
        Object.assign(updateData, datRestore);

        // RMU Lighting compatibility
        const rmuRestore = VisageRMU.getRestorePayload(original);
        Object.assign(updateData, rmuRestore);

        delete updateData.flags; // Clean up our temporary data transfer object

        VisageSystems.process(updateData, original, context);

        // Flatten the texture object to bypass third-party module collisions
        if (updateData.texture) {
            for (const [key, val] of Object.entries(updateData.texture)) {
                updateData[`texture.${key}`] = val;
            }
            delete updateData.texture; // Remove the nested object to force flat-key updates
        }

        // Execute Native Update
        await tokenDoc.update(updateData, {
            visageUpdate: true,
            scenescape: true, // Acts as a universal passport for Mass Edit compatibility
            animate: original.animateTransition ?? true,
        });
    }

    /**
     * Calculates the "Effective Portrait" based on the current stack priority.
     * Iterates from the top of the stack (Overlays) down to the bottom (Identity).
     * @param {Array<Object>} stack - The active Visage stack.
     * @param {Object} [originalState] - The snapshot of the token/actor before Visage was applied.
     * @param {string} [currentActorImage] - The current Actor image (used as a fallback if no original state exists).
     * @returns {string|null} The resolved image path to display on the Actor sheet.
     */
    static resolvePortrait(stack, originalState, currentActorImage) {
        // 1. Search Stack from Top to Bottom
        // The first layer (highest priority) with a portrait defined "wins". A layer with an
        // audience leaves its portrait out: the actor is shared by every user.
        for (let i = stack.length - 1; i >= 0; i--) {
            if (!VisageAudience.isEveryone(stack[i])) continue;
            if (stack[i].changes?.portrait) {
                return stack[i].changes.portrait;
            }
        }

        // 2. Fallback to Original State (if we are reverting to base)
        if (originalState?.portrait) {
            return originalState.portrait;
        }

        // 3. Fallback to Current Image (Safety catch for first-time application)
        return currentActorImage;
    }

    /**
     * Resolves the token's logical grid dimensions based on the active stack.
     * Iterates from the top of the stack (Overlays) down to the bottom (Identity).
     * @param {Array<Object>} stack - The active Visage stack.
     * @param {Object} [originalState] - The snapshot of the token before Visage was applied.
     * @returns {Object} The resolved { width, height } of the token.
     */
    static resolveScale(stack, originalState) {
        let width = null;
        let height = null;

        // A layer with an audience leaves size out, for everyone
        stack = VisageAudience.forComposing(stack);

        // Search top-down for the highest priority layer that overrides dimensions
        for (let i = stack.length - 1; i >= 0; i--) {
            if (stack[i].disabled) continue;

            if (width === null && stack[i].changes?.width != null) width = stack[i].changes.width;
            if (height === null && stack[i].changes?.height != null) height = stack[i].changes.height;

            // Break early if both dimensions are found
            if (width !== null && height !== null) break;
        }

        // Fallback to original state, or default to 1x1
        return {
            width: width ?? originalState?.width ?? 1,
            height: height ?? originalState?.height ?? 1,
        };
    }
}
