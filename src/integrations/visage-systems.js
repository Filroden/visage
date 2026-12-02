/**
 * @file Handles system-specific logic and overrides.
 * Keeps the core VisageComposer agnostic by isolating system quirks here.
 * @module visage
 */

import { MODULE_ID } from "../core/visage-constants.js";

/** Below this difference, two texture scales count as the same (floating-point tolerance). */
const SCALE_TOLERANCE = 0.001;

export class VisageSystems {
    /**
     * Processes system-specific overrides for the final token data.
     * @param {Object} finalData - The accumulated update payload (mutable).
     * @param {Object} base - The original "True Form" state of the token.
     * @param {Object} context - Calculated values from the composer.
     * @param {number} context.scaleX - The final texture scale (x).
     * @param {number} context.scaleY - The final texture scale (y).
     * @param {TokenDocument} [context.tokenDoc] - The token being updated. Needed to ask the system
     *   for the size it gives the token (see _pf2eLinkedAppearance).
     */
    static process(finalData, base, context) {
        const allowOverrides = game.settings.get(MODULE_ID, "allowSystemOverrides");
        if (!allowOverrides) return;

        const systemId = game.system.id;

        if (systemId === "pf2e") {
            this._handlePF2E(finalData, base, context);
        }
    }

    /**
     * Pathfinder 2e Override:
     * Unlocks the 'linkToActorSize' flag if Visage is modifying dimensions or scale, and restores
     * it (with the size PF2e gives the token) when Visage no longer is.
     */
    static _handlePF2E(finalData, base, context) {
        // 1. Dimensions
        const baseWidth = base.width ?? 1;
        const baseHeight = base.height ?? 1;

        const finalWidth = finalData.width ?? baseWidth;
        const finalHeight = finalData.height ?? baseHeight;

        const modifiesDimensions = finalWidth !== baseWidth || finalHeight !== baseHeight;

        // 2. Scale
        const baseScaleX = base.texture?.scaleX ?? 1;
        const baseScaleY = base.texture?.scaleY ?? 1;

        const modifiesScale = Math.abs(context.scaleX - baseScaleX) > SCALE_TOLERANCE || Math.abs(context.scaleY - baseScaleY) > SCALE_TOLERANCE;

        // 3. Apply Flags
        if (modifiesDimensions || modifiesScale) {
            finalData["flags.pf2e.linkToActorSize"] = false;
            finalData["flags.pf2e.autoscale"] = false;
        } else if (base.flags?.pf2e) {
            if (base.flags.pf2e.linkToActorSize !== undefined) {
                finalData["flags.pf2e.linkToActorSize"] = base.flags.pf2e.linkToActorSize;
            }
            if (base.flags.pf2e.autoscale !== undefined) {
                finalData["flags.pf2e.autoscale"] = base.flags.pf2e.autoscale;
            }
            if (base.flags.pf2e.linkToActorSize === true) this._applyPF2eLinkedAppearance(finalData, base, context.tokenDoc);
        }
    }

    /**
     * When the size link is restored, gives the token the size (and, with autoscale, the texture
     * scale) PF2e gives it for the creature's current size, instead of the snapshot's.
     *
     * PF2e works out a linked token's size while preparing the token's data and never stores it,
     * and it does so again when the actor changes, not when the token itself is updated. So a
     * creature size change made while Visage had the link switched off doesn't reach the token
     * when Visage switches the link back on: the token keeps showing the size written from the
     * snapshot. Writing PF2e's own answer stores the right size, so it shows whether or not PF2e
     * prepares the token again.
     * @param {Object} finalData - The update payload (mutable). Its `texture` is still nested.
     * @param {Object} base - The snapshot.
     * @param {TokenDocument} [tokenDoc]
     * @private
     */
    static _applyPF2eLinkedAppearance(finalData, base, tokenDoc) {
        const linked = this._pf2eLinkedAppearance(tokenDoc, base);
        if (!linked) return;

        finalData.width = linked.width;
        finalData.height = linked.height;
        // A new object: on a revert, the payload's texture is the snapshot's own object
        if (finalData.texture) finalData.texture = { ...finalData.texture, scaleX: linked.scaleX, scaleY: linked.scaleY };
    }

    /**
     * The size and texture scale PF2e gives the token with its size link restored, read from a
     * temporary copy of the token: preparing the copy runs PF2e's own size rules (creature size to
     * grid squares, vehicles' own dimensions, and autoscale when it's on), so Visage never has to
     * repeat them. The copy is never saved.
     *
     * The copy starts from the snapshot's size and scale, not the token's current ones (which may
     * still be a Visage's), so anything PF2e leaves alone comes back as the snapshot's value: the
     * texture scale when PF2e's autoscale setting is off, for example.
     * @param {TokenDocument} [tokenDoc]
     * @param {Object} base - The snapshot, with the size link flags it recorded.
     * @returns {{width: number, height: number, scaleX: number, scaleY: number}|null} Null when
     *   there's no token or the copy can't be made.
     * @private
     */
    static _pf2eLinkedAppearance(tokenDoc, base) {
        if (!tokenDoc?.actor) return null;
        try {
            const copy = tokenDoc.clone(
                {
                    width: base.width ?? 1,
                    height: base.height ?? 1,
                    texture: { scaleX: base.texture?.scaleX ?? 1, scaleY: base.texture?.scaleY ?? 1 },
                    flags: { pf2e: { linkToActorSize: true, autoscale: base.flags.pf2e.autoscale ?? true } },
                },
                { keepId: true },
            );
            // A copy of an embedded document isn't always prepared when it's made, so prepare it
            // here: this is what runs PF2e's size rules. Preparing twice does no harm.
            copy.prepareData();
            return { width: copy.width, height: copy.height, scaleX: copy.texture.scaleX, scaleY: copy.texture.scaleY };
        } catch (err) {
            console.warn("Visage | Could not work out the size PF2e gives the token; restoring the saved size.", err);
            return null;
        }
    }
}
