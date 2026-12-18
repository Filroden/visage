import { MODULE_ID } from "./visage-constants.js";
import { VisageComposer } from "./visage-composer.js";
import { VisageDataModel } from "../data/visage-data-model.js";
import { VisageStack } from "./visage-stack.js";
import { VisageAudience } from "./visage-audience.js";
import { VisageView } from "./visage-view.js";

/**
 * Token fields that core Foundry (v13+) treats as movement. Used only if the document class does not
 * expose its own list.
 */
const FALLBACK_MOVEMENT_FIELDS = ["x", "y", "elevation", "width", "height", "depth", "shape", "level"];

/**
 * Intercepts and intelligently routes third-party token modifications.
 * Ensures external geometric changes are passed through to the background
 * snapshot while maintaining Visage's active visual authority.
 */
export class VisageInterceptor {
    /**
     * Hook handler for preUpdateToken.
     * Evaluates incoming changes and routes whitelisted properties into the
     * background snapshot before calculating a new visual composite.
     *
     * Most intercepted changes are rewritten inside the in-flight payload. Movement fields
     * (`width`, `height` and `depth` among the controlled keys) cannot be: from v13, core Foundry
     * turns any change to them into a movement whose waypoints are final before this hook runs,
     * and it discards the whole update if the payload no longer matches those waypoints. When an
     * active Visage would override an incoming size change, this handler therefore cancels the
     * update and issues a replacement (see `_reissueWithoutMovement`).
     * @returns {false|void} False when the update has been cancelled and replaced.
     */
    static handlePreUpdate(tokenDoc, changes, options, userId) {
        if (options.visageUpdate) return;
        if (game.user.id !== userId) return;

        // First, so a value this client only shows (a layer with an audience) is never taken
        // for a change to the token
        VisageView.stripIllusion(tokenDoc, changes);

        const flags = tokenDoc.flags?.[MODULE_ID] || {};
        const activeStack = VisageStack.read(tokenDoc);

        if (activeStack.length === 0) return;

        const originalState = flags.originalState;
        if (!originalState) return;

        const flatChanges = foundry.utils.flattenObject(changes);
        const interceptedData = this._extractWhitelistedData(tokenDoc, flatChanges, originalState);

        // Early return if no valid, differing data was intercepted
        if (foundry.utils.isEmpty(interceptedData)) return;

        const updatedState = this._mergeIntoSnapshot(originalState, interceptedData);
        const flatFinalData = this._computeFlatComposite(updatedState, activeStack);

        if (this._overridesMovement(interceptedData, flatFinalData)) {
            this._reissueWithoutMovement(tokenDoc, flatChanges, interceptedData, flatFinalData, updatedState);
            return false;
        }

        this._rewritePayload(changes, interceptedData, flatFinalData, updatedState);
    }

    /**
     * Isolates whitelisted properties from the incoming changes that represent a genuine
     * third-party edit, i.e. values that both alter the token as it currently stands and
     * differ from the background snapshot.
     *
     * The "alters the token as it currently stands" test is essential. Many update payloads
     * carry controlled keys whose values simply repeat what the token already has:
     * - Core token movement (v13+) treats `width`, `height`, `depth` and `shape` as movement
     *   fields, so every drag or keyboard move includes the token's current dimensions.
     * - Submitting the Token Config sheet sends every field on the form, edited or not.
     * While a Visage is active those repeated values are the Visage's own composited output
     * (for example a 1x1 disguise on a 2x2 creature). Comparing them only against the
     * snapshot would mistake them for a new baseline and overwrite the true original size,
     * so removing the Visage would then "restore" the disguise's dimensions.
     * @param {TokenDocument} tokenDoc - The token being updated, still holding its pre-update source.
     * @param {Object} flatChanges - The flattened incoming update payload.
     * @param {Object} originalState - The background snapshot of the token before Visage was applied.
     * @returns {Object} Flattened key/value pairs that should be shunted into the snapshot.
     * @private
     */
    static _extractWhitelistedData(tokenDoc, flatChanges, originalState) {
        const intercepted = {};
        const flatOriginal = foundry.utils.flattenObject(originalState);

        for (const [key, value] of Object.entries(flatChanges)) {
            if (!this._isControlledKey(key)) continue;
            if (this._matchesCurrentSource(tokenDoc, key, value)) continue;
            if (value === flatOriginal[key]) continue;

            intercepted[key] = value;
        }

        return intercepted;
    }

    /**
     * Checks whether a flattened key is one of the properties Visage controls,
     * either exactly or as a nested child of a controlled property.
     * @param {string} key - A flattened property path such as "texture.src".
     * @returns {boolean} True if Visage manages this property.
     * @private
     */
    static _isControlledKey(key) {
        return VisageDataModel.CONTROLLED_KEYS.some((controlled) => key === controlled || key.startsWith(`${controlled}.`));
    }

    /**
     * Checks whether an incoming value is identical to the token's current source value,
     * meaning the update does not actually change that property.
     * During preUpdateToken the document's `_source` has not yet been modified, so it still
     * reflects the token exactly as it appears on the canvas (including any active Visage).
     * @param {TokenDocument} tokenDoc - The token being updated.
     * @param {string} key - A flattened property path.
     * @param {*} value - The incoming value for that path.
     * @returns {boolean} True if the value repeats the current state and should be ignored.
     * @private
     */
    static _matchesCurrentSource(tokenDoc, key, value) {
        return foundry.utils.getProperty(tokenDoc._source, key) === value;
    }

    /**
     * The token fields core Foundry treats as movement, from the document class where available.
     * @returns {string[]}
     * @private
     */
    static _movementFields() {
        return CONFIG.Token?.documentClass?.MOVEMENT_FIELDS ?? FALLBACK_MOVEMENT_FIELDS;
    }

    /**
     * Checks whether a flattened key is a movement field (movement fields are all top-level).
     * @param {string} key - A flattened property path.
     * @returns {boolean}
     * @private
     */
    static _isMovementKey(key) {
        return this._movementFields().includes(key);
    }

    /**
     * Shunts the intercepted third-party values into a copy of the background snapshot.
     * @param {Object} originalState - The current background snapshot.
     * @param {Object} interceptedData - Flattened intercepted values.
     * @returns {Object} The new background snapshot.
     * @private
     */
    static _mergeIntoSnapshot(originalState, interceptedData) {
        return foundry.utils.mergeObject(foundry.utils.deepClone(originalState), foundry.utils.expandObject(interceptedData));
    }

    /**
     * Calculates the visual composite of the stack over the given snapshot, synchronously: what
     * the token's document shows, which is the public stack (see VisageAudience).
     * @param {Object} snapshot - The background snapshot to compose over.
     * @param {Object[]} activeStack - The active Visage layers.
     * @returns {Object} The flattened values the token should display.
     * @private
     */
    static _computeFlatComposite(snapshot, activeStack) {
        const compositeState = VisageComposer._calculateCompositeState(snapshot, VisageAudience.publicComposition(activeStack));
        const finalData = VisageComposer._reconstructFinalData(compositeState);
        return foundry.utils.flattenObject(finalData);
    }

    /**
     * Checks whether the composite would replace an incoming movement value, meaning an active
     * Visage overrides it (for example a 1x1 disguise while something resizes the token to 3x3).
     * A movement value the composite leaves as it is can stay in the payload untouched.
     * @param {Object} interceptedData - Flattened intercepted values.
     * @param {Object} flatFinalData - Flattened composite values.
     * @returns {boolean}
     * @private
     */
    static _overridesMovement(interceptedData, flatFinalData) {
        return Object.entries(interceptedData).some(
            ([key, value]) => this._isMovementKey(key) && flatFinalData[key] !== undefined && flatFinalData[key] !== value,
        );
    }

    /**
     * Rewrites intercepted values in the in-flight hook payload with the composite and records
     * the new background snapshot in the same update.
     * @param {Object} changes - The in-flight update payload, modified in place.
     * @param {Object} interceptedData - Flattened intercepted values.
     * @param {Object} flatFinalData - Flattened composite values.
     * @param {Object} updatedState - The new background snapshot.
     * @private
     */
    static _rewritePayload(changes, interceptedData, flatFinalData, updatedState) {
        for (const key of Object.keys(interceptedData)) {
            if (flatFinalData[key] !== undefined) {
                changes[key] = flatFinalData[key];
            }
        }

        // Persistence: Ensure the new baseline is saved to the database silently
        changes[`flags.${MODULE_ID}.originalState`] = updatedState;
    }

    /**
     * Replaces a cancelled update with one that records the third-party baseline without asking
     * core Foundry to move or resize the token against an active Visage.
     *
     * The replacement carries:
     * - every non-movement change from the original payload, with intercepted values replaced by
     *   the composite (so, for example, a rename in the same Token Config save still applies);
     * - controlled movement values (`width`, `height`, `depth`) only where the composite actually
     *   changes the displayed token, which core Foundry then handles as a fresh, consistent movement;
     * - the new background snapshot.
     *
     * Movement fields that core Foundry derived for the cancelled movement (such as the `x` and `y`
     * that keep a resized token's centre in place) are dropped, because the displayed size has not
     * changed and the token should stay where it is. A genuine reposition sent in the same update as
     * an overridden resize is therefore dropped too. This is expected to be rare, because resizes and
     * repositions normally arrive as separate updates.
     *
     * The replacement is flagged `visageUpdate` so this interceptor does not process it again.
     * Other modules' preUpdateToken hooks do see it, as a second update.
     * @param {TokenDocument} tokenDoc - The token being updated.
     * @param {Object} flatChanges - The flattened original payload.
     * @param {Object} interceptedData - Flattened intercepted values.
     * @param {Object} flatFinalData - Flattened composite values.
     * @param {Object} updatedState - The new background snapshot.
     * @private
     */
    static _reissueWithoutMovement(tokenDoc, flatChanges, interceptedData, flatFinalData, updatedState) {
        const replacement = {};

        for (const [key, value] of Object.entries(flatChanges)) {
            if (key === "_id" || this._isMovementKey(key)) continue;
            replacement[key] = key in interceptedData && flatFinalData[key] !== undefined ? flatFinalData[key] : value;
        }

        for (const key of Object.keys(interceptedData)) {
            if (!this._isMovementKey(key)) continue;
            const displayed = flatFinalData[key];
            if (displayed !== undefined && !this._matchesCurrentSource(tokenDoc, key, displayed)) replacement[key] = displayed;
        }

        replacement[`flags.${MODULE_ID}.originalState`] = updatedState;

        tokenDoc.update(replacement, { visageUpdate: true }).catch((error) => {
            console.error(`${MODULE_ID} | Failed to record an outside change to ${tokenDoc.name} while a Visage is active.`, error);
        });
    }
}
