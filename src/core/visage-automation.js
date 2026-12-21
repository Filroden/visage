import { VisageData } from "../data/visage-data.js";
import { MODULE_ID } from "./visage-constants.js";
import { VisageDataPaths } from "./visage-data-paths.js";
import { Visage } from "./visage.js";
import { VisageStack } from "./visage-stack.js";
import { VisageAudience } from "./visage-audience.js";

/**
 * What an evaluation does with a Visage that is already applied (see _layerChange): nothing, a
 * full refresh (removed and applied again), or a resize of its running effects in place.
 */
const LAYER_CHANGE = Object.freeze({ none: "none", refresh: "refresh", resize: "resize" });

/**
 * How recently a token must have been hidden or shown for a visibility rule to apply to it. A
 * token that was already hidden (or visible) for longer is left alone, so saving a rule doesn't
 * change every matching token on the scene at once.
 */
const VISIBILITY_CHANGE_WINDOW_MS = 3000;

/**
 * The Visage Automation Engine (Watcher).
 * A singleton responsible for listening to game state changes and
 * automatically applying or removing Visages based on defined conditions.
 */
export class VisageAutomation {
    /**
     * The active registry of tokens being watched.
     * Structure: Map<tokenId, { actorId: string, visages: Array, stateCache: Object }>
     */
    static _registry = new Map();

    /**
     * A queue to debounce rapid token updates (like scroll-wheel rotation) on a per-token basis.
     * Structure: Map<tokenId, timeoutId>
     */
    static _evaluationQueue = new Map();

    static _lastEvaluatedMinute = null;

    /**
     * Each token's last known visibility, and when it last changed (Date.now(), or 0 if it hasn't
     * changed since the engine first saw the token). Kept for every token on the canvas, watched
     * or not, and apart from the registry, because the registry is cleared and refilled on every
     * rebuild and comes back empty while the canvas is being drawn: a token hidden in that time
     * would otherwise be taken to have been hidden all along once the engine starts watching it,
     * and its visibility rule would not fire.
     *
     * A change is only recorded when the visibility differs from the last known value. Some game
     * systems send token updates that repeat `hidden` without changing it (when the actor
     * changes, for example), and those must not count as the token being hidden again.
     * Structure: Map<tokenId, { hidden: boolean, changedAt: number }>
     */
    static _visibility = new Map();

    /**
     * Initializes the Automation Engine.
     * Called once during the `ready` hook.
     */
    static initialize() {
        // The Watcher only runs on the primary active GM's machine to prevent multi-GM race conditions
        if (!game.users.activeGM?.isSelf) return;

        // 1. Registry Maintenance Hooks
        Hooks.on("canvasReady", () => this._sweepRegistry());
        Hooks.on("createToken", () => this._sweepRegistry());
        Hooks.on("deleteToken", (token) => {
            this._registry.delete(token.id);
            this._visibility.delete(token.id);
        });
        Hooks.on("visageDataChanged", () => this._sweepRegistry());

        // 2. Data Observation Hooks
        Hooks.on("updateActor", this._onUpdateActor.bind(this));
        Hooks.on("createActiveEffect", this._onStatusChange.bind(this));
        Hooks.on("updateActiveEffect", this._onStatusChange.bind(this));
        Hooks.on("deleteActiveEffect", this._onStatusChange.bind(this));
        Hooks.on("createItem", this._onItemChange.bind(this));
        Hooks.on("updateItem", this._onItemChange.bind(this));
        Hooks.on("deleteItem", this._onItemChange.bind(this));

        // 3. Event Hooks
        Hooks.on("updateCombat", this._onCombatChange.bind(this));
        Hooks.on("deleteCombat", this._onCombatChange.bind(this));
        Hooks.on("updateToken", this._onUpdateToken.bind(this));
        Hooks.on("targetToken", this._onTargetToken.bind(this));
        Hooks.on("updateScene", this._onUpdateScene.bind(this));
        Hooks.on("updateWorldTime", this._onUpdateWorldTime.bind(this));

        console.log("Visage | Automation Engine Initialized.");
        this.buildRegistry();
    }

    /**
     * Scans the current canvas and builds the registry of tokens that have
     * active Automations configured in their Visages.
     */
    static buildRegistry() {
        // Save a reference to the old registry so we don't wipe our memory during saves
        const oldRegistry = new Map(this._registry);
        this._registry.clear();

        if (!canvas.ready) return;

        // Fetch all automated Global Visages to act as "Universal Rules"
        const globalAutomations = VisageData.globals.filter((v) => !v.deleted && v.automation?.enabled && v.automation?.conditions?.length > 0);

        for (const token of canvas.tokens.placeables) {
            this._noteKnownVisibility(token.document);
            if (!token.actor) continue;

            const localVisages = VisageData.getLocal(token.actor);
            const automatedVisages = localVisages.filter((v) => !v.deleted && v.automation?.enabled && v.automation?.conditions?.length > 0);

            // Combine the token's specific local automations with the universal global automations
            const combinedAutomations = [...automatedVisages, ...globalAutomations];

            if (combinedAutomations.length > 0) {
                // Preserve the region boundary cache to prevent false triggers on rebuild
                const oldRecord = oldRegistry.get(token.id);

                this._registry.set(token.id, {
                    actorId: token.actor.id,
                    visages: combinedAutomations,
                    _lastRegionState: oldRecord ? oldRecord._lastRegionState : undefined,
                });
            }
        }
    }

    /**
     * Records a token's visibility the first time the engine sees it, without counting that as a
     * change (see _visibility).
     * @param {TokenDocument} tokenDoc
     * @private
     */
    static _noteKnownVisibility(tokenDoc) {
        if (!this._visibility.has(tokenDoc.id)) this._visibility.set(tokenDoc.id, { hidden: tokenDoc.hidden, changedAt: 0 });
    }

    /**
     * Records a token's visibility after an update, with the time if it changed. A token the
     * engine hasn't seen before (one created while the canvas was being drawn, say) counts as
     * changed, since the update may be the change that matters.
     * @param {TokenDocument} tokenDoc
     * @private
     */
    static _recordVisibility(tokenDoc) {
        const known = this._visibility.get(tokenDoc.id);
        if (known?.hidden === tokenDoc.hidden) return;
        this._visibility.set(tokenDoc.id, { hidden: tokenDoc.hidden, changedAt: Date.now() });
    }

    /**
     * Rebuilds the internal registry and forces an immediate evaluation sweep of all active tokens.
     * @private
     */
    static _sweepRegistry() {
        this.buildRegistry();

        for (const tokenId of this._registry.keys()) {
            const token = canvas.tokens.get(tokenId);
            if (token) this._queueEvaluation(token.document);
        }
    }

    // ==========================================
    // OBSERVATION HOOKS
    // ==========================================

    static _onUpdateActor(actor, _changes, _options, _userId) {
        // Cache Refresh: Only rebuild memory if the Local Visage Library definitions change
        // Strictly isolated to prevent infinite loops from activeStack mutations
        if (foundry.utils.hasProperty(_changes, `flags.${MODULE_ID}.alternateVisages`)) {
            this.buildRegistry();
        }

        // 1. Handle Unlinked Tokens
        if (actor.isToken) {
            const tokenDoc = actor.token;
            if (tokenDoc && this._registry.has(tokenDoc.id)) {
                this._queueEvaluation(tokenDoc);
            }
            return;
        }

        // 2. Handle Linked Tokens
        const linkedTokens = canvas.tokens.placeables.filter((t) => t.actor?.id === actor.id && t.document.actorLink && this._registry.has(t.id));

        for (const token of linkedTokens) {
            this._queueEvaluation(token.document);
        }
    }

    static _onStatusChange(effect, _options, _userId) {
        const actor = effect.parent?.documentName === "Item" ? effect.parent.parent : effect.parent;
        if (actor?.documentName !== "Actor") return;

        if (actor.isToken) {
            // Unlinked Token
            if (this._registry.has(actor.token.id)) {
                this._queueEvaluation(actor.token);
            }
        } else {
            // Linked Token
            const linkedTokens = canvas.tokens.placeables.filter((t) => t.actor?.id === actor.id && t.document.actorLink && this._registry.has(t.id));
            for (const token of linkedTokens) {
                this._queueEvaluation(token.document);
            }
        }
    }

    static _onItemChange(item, _options, _userId) {
        const actor = item.parent;
        // Ensure the item belongs to an Actor (not a compendium or world item)
        if (actor?.documentName !== "Actor") return;

        if (actor.isToken) {
            // Unlinked Token
            if (this._registry.has(actor.token.id)) {
                this._queueEvaluation(actor.token);
            }
        } else {
            // Linked Token
            const linkedTokens = canvas.tokens.placeables.filter((t) => t.actor?.id === actor.id && t.document.actorLink && this._registry.has(t.id));
            for (const token of linkedTokens) {
                this._queueEvaluation(token.document);
            }
        }
    }

    static _onCombatChange(_combat, _changes, _options, _userId) {
        for (const tokenId of this._registry.keys()) {
            const token = canvas.tokens.get(tokenId);
            if (token) this._queueEvaluation(token.document);
        }
    }

    static _onUpdateToken(tokenDoc, changes, _options, _userId) {
        // Recorded before anything else, for watched and unwatched tokens alike (see _visibility)
        if ("hidden" in changes) this._recordVisibility(tokenDoc);

        // Cache Refresh: Unlinked tokens saving Local Visages
        // Strictly isolated to prevent infinite loops from activeStack mutations
        if (foundry.utils.hasProperty(changes, `flags.${MODULE_ID}.alternateVisages`)) {
            this.buildRegistry();
            this._queueEvaluation(tokenDoc);
            return;
        }

        if (!this._registry.has(tokenDoc.id)) return;

        // 1. Throttle: Spatial changes, Visibility, region membership, AND Unlinked Token attribute
        // changes. Core sends `_regions` to a token whenever its regions change, including when a
        // region is created, moved, resized or deleted over a token that doesn't move.
        const keys = Object.keys(changes);
        const isRelevant = keys.some(
            (k) =>
                k === "x" ||
                k === "y" ||
                k === "elevation" ||
                k === "-=elevation" ||
                k === "rotation" ||
                k === "hidden" ||
                k === "_regions" ||
                k === "delta" ||
                k.startsWith("delta.") ||
                k === "actorData" ||
                k.startsWith("actorData."),
        );

        if (!isRelevant) return;

        // 2. The Boundary Bypass Cache
        // Safely extract the IDs of the Regions the token is currently standing in
        const currentRegionIds = Array.from(tokenDoc.regions || [])
            .map((r) => r.id)
            .sort((a, b) => a.localeCompare(b))
            .join(",");

        // Retrieve the last known regions from our registry (or initialise it to current)
        const registryEntry = this._registry.get(tokenDoc.id);
        const previousRegionIds = registryEntry._lastRegionState ?? currentRegionIds;
        registryEntry._lastRegionState = currentRegionIds;

        // 3. Evaluation Routing
        if (currentRegionIds !== previousRegionIds) {
            const token = tokenDoc.object;
            if (token) this._evaluate(token);
            return;
        }

        // NO BOUNDARY CROSSED: Normal movement within the same space.
        // Send to the queue to safely wait for animations to finish.
        this._queueEvaluation(tokenDoc);
    }

    static _onTargetToken(_user, token, _targeted) {
        if (this._registry.has(token.id)) {
            this._queueEvaluation(token.document);
        }
    }

    static _onUpdateScene(scene, changes) {
        if (scene.id !== canvas.scene?.id) return;

        const expanded = foundry.utils.expandObject(changes);

        if (
            expanded.environment?.darknessLevel !== undefined ||
            expanded.environment?.globalLight?.enabled !== undefined ||
            expanded.environment?.weather !== undefined ||
            expanded.weather !== undefined
        ) {
            for (const tokenId of this._registry.keys()) {
                const t = canvas.tokens.get(tokenId);
                if (t) this._queueEvaluation(t.document);
            }
        }
    }

    static _onUpdateWorldTime(worldTime, _dt) {
        const currentMinute = Math.floor(worldTime / 60);
        if (this._lastEvaluatedMinute === currentMinute) return;

        this._lastEvaluatedMinute = currentMinute;

        for (const tokenId of this._registry.keys()) {
            const token = canvas.tokens.get(tokenId);
            if (token) this._queueEvaluation(token.document);
        }
    }

    // ==========================================
    // THE EVALUATION LOOP
    // ==========================================

    /**
     * Safely queues a token for evaluation.
     * Uses a lightweight 50ms debounce to batch simultaneous database hooks
     * (e.g., updateActor and updateToken firing concurrently)
     * @param {TokenDocument} tokenDoc - The document of the token to evaluate.
     */
    static _queueEvaluation(tokenDoc) {
        if (!this._registry.has(tokenDoc.id)) return;

        // 1. Clear any existing pending evaluation for this specific token
        if (this._evaluationQueue.has(tokenDoc.id)) {
            clearTimeout(this._evaluationQueue.get(tokenDoc.id));
        }

        // 2. Set a rapid debounce. 250ms is enough to catch duplicate data packets
        // without introducing any human-perceptible input lag.
        const timeoutId = setTimeout(() => {
            this._evaluationQueue.delete(tokenDoc.id);

            // Fetch the freshest canvas object and evaluate instantly
            const freshToken = canvas.tokens.get(tokenDoc.id);
            if (freshToken) this._evaluate(freshToken);
        }, 250);

        this._evaluationQueue.set(tokenDoc.id, timeoutId);
    }

    /**
     * Evaluates all automated visages for a specific token and fires transitions.
     * @param {Token} token - The token to evaluate.
     */
    static async _evaluate(token) {
        const record = this._registry.get(token.id);
        if (!record) return;

        const VisageApi = game.modules.get(MODULE_ID).api;
        const activeStack = VisageStack.read(token);

        // 1. Build the Transition Queue
        const { queue, refreshSet, resizeSet, metIdentities, triggeringEffects } = await this._buildTransitionQueue(token, record.visages, activeStack, VisageApi);

        // 2. Process Transitions
        await this._processRemovals(token, queue.remove, VisageApi);
        await this._processApplies(token, queue.apply, refreshSet, VisageApi, metIdentities, triggeringEffects);
        await this._processResizes(token, resizeSet, VisageApi, triggeringEffects);
    }

    /**
     * Iterates through visages and routes them to the correct transition queue.
     *
     * Also returns every identity whose conditions are met and which applies on entry, whether or
     * not it is already applied. Choosing between identities needs all of them (see
     * _identityToApply), not only the ones queued to apply.
     *
     * It also returns, for each Visage whose conditions are met, the active effects that triggered
     * it (see _triggeringEffects). They are passed to apply, for `@effect.` paths to read from.
     * When the values an applied Visage reads from them change, it is refreshed, or only resized
     * (see _layerChange): the resized ones are returned in `resizeSet` and aren't queued.
     * @returns {Promise<{queue: {apply: Object[], remove: Object[]}, refreshSet: Set<string>, resizeSet: Set<string>, metIdentities: Object[], triggeringEffects: Map<string, ActiveEffect[]>}>}
     * @private
     */
    static async _buildTransitionQueue(token, visages, activeStack, VisageApi) {
        const queue = { apply: [], remove: [] };
        const refreshSet = new Set();
        const resizeSet = new Set();
        const metIdentities = [];
        const triggeringEffects = new Map();

        for (const visage of visages) {
            const isActive = await VisageApi.isActive(token.id, visage.id);
            const hasMetConditions = this._checkConditions(token.actor, token, visage.automation, visage.updated ?? 0, isActive);

            if (hasMetConditions === null) continue;
            if (hasMetConditions) triggeringEffects.set(visage.id, this._triggeringEffects(token.actor, visage.automation));

            const change = isActive ? this._layerChange(token, visage, activeStack, triggeringEffects.get(visage.id), hasMetConditions) : LAYER_CHANGE.none;
            const needsRefresh = change === LAYER_CHANGE.refresh;

            if (needsRefresh) refreshSet.add(visage.id);
            if (change === LAYER_CHANGE.resize) resizeSet.add(visage.id);
            if (hasMetConditions && this._appliesAsIdentity(visage)) metIdentities.push(visage);

            this._routeToQueue(queue, visage, hasMetConditions, isActive, needsRefresh);
        }

        return { queue, refreshSet, resizeSet, metIdentities, triggeringEffects };
    }

    /**
     * The active effects that trigger a Visage: those matched by its first enabled status
     * condition that is looking for an active status and finds one. When that condition has a
     * value test, only the matched effects that pass it count: an effect that doesn't meet the
     * rule didn't trigger it. `@effect.` paths read from these. Empty when no such condition
     * matches anything (an attribute or event rule, or a status condition looking for an inactive
     * status).
     * @param {Actor} actor
     * @param {Object} automation - The Visage's automation settings.
     * @returns {ActiveEffect[]}
     * @private
     */
    static _triggeringEffects(actor, automation) {
        for (const condition of automation?.conditions ?? []) {
            if (condition.disabled || condition.type !== "status" || condition.operator !== "active") continue;
            const effects = this._statusEffects(actor, condition);
            if (effects.length > 0) return effects;
        }
        return [];
    }

    /**
     * What an applied Visage needs in this evaluation (see LAYER_CHANGE).
     *
     * - A Visage saved since it was applied is refreshed, as its data has changed.
     * - One whose effects would now read different values from game data than its layer stored
     *   (the value on the matched Active Effect changed, or the largest matching one ended and a
     *   smaller one remains) is resized in place when it stays applied and every changed value
     *   goes from one number to another (see VisageDataPaths.layerValueChanges). Otherwise it is
     *   refreshed: an effect that appears or disappears has to start or stop, and a Visage whose
     *   conditions are no longer met (or that removes itself on entry) leaves through its queue.
     * @param {Token} token
     * @param {Object} visage
     * @param {Object[]} activeStack
     * @param {ActiveEffect[]} [triggeringEffects]
     * @param {boolean} conditionsMet
     * @returns {string} One of LAYER_CHANGE.
     * @private
     */
    static _layerChange(token, visage, activeStack, triggeringEffects = [], conditionsMet = false) {
        if (this._checkNeedsRefresh(visage, activeStack)) return LAYER_CHANGE.refresh;

        const layer = activeStack.find((l) => l.id === visage.id);
        if (!layer) return LAYER_CHANGE.none;

        const { changed, inPlace } = VisageDataPaths.layerValueChanges(visage.changes?.effects, layer.changes?.effects, { actor: token.actor, effects: triggeringEffects });
        if (Object.keys(changed).length === 0) return LAYER_CHANGE.none;

        const staysApplied = conditionsMet && this._appliesOnEntry(visage);
        return inPlace && staysApplied ? LAYER_CHANGE.resize : LAYER_CHANGE.refresh;
    }

    /** Whether a visage's automation applies it (rather than removes it) when its conditions are met. @private */
    static _appliesOnEntry(visage) {
        return (visage.automation.onEnter?.action || "apply") === "apply";
    }

    /**
     * Whether a visage is an identity that its automation applies when its conditions are met.
     * @private
     */
    static _appliesAsIdentity(visage) {
        return visage.mode === "identity" && this._appliesOnEntry(visage);
    }

    /**
     * Checks if a visage's data has been updated since it was applied to the token.
     * @private
     */
    static _checkNeedsRefresh(visage, activeStack) {
        const activeInstance = activeStack.find((v) => v.id === visage.id);
        if (!activeInstance) return false;

        if (visage.updated && activeInstance.updated) {
            return visage.updated > activeInstance.updated;
        }

        return false;
    }

    /**
     * Processes the removal queue safely.
     * @private
     */
    static async _processRemovals(token, removals, VisageApi) {
        for (const visage of removals) {
            if (await VisageApi.isActive(token.id, visage.id)) {
                await VisageApi.remove(token.id, visage.id);
            }
        }
    }

    /**
     * Processes the apply queue, handling stack priorities, teardowns, and the Highlander Rule.
     * @param {Token} token
     * @param {Object[]} applies - Visages queued to apply.
     * @param {Set<string>} refreshSet - Ids of applied visages whose data, or the values they read
     *   from game data, have changed since.
     * @param {Object} VisageApi
     * @param {Object[]} metIdentities - Every identity whose conditions are met (see _buildTransitionQueue).
     * @param {Map<string, ActiveEffect[]>} [triggeringEffects] - The effects that triggered each
     *   Visage, passed to apply.
     * @private
     */
    static async _processApplies(token, applies, refreshSet, VisageApi, metIdentities, triggeringEffects = new Map()) {
        if (applies.length === 0) return;

        const overlays = applies.filter((v) => v.mode !== "identity");

        const winningIdentity = this._identityToApply(applies, metIdentities);
        const sortedOverlays = this._sortOverlays(overlays);
        const finalApplies = winningIdentity ? [winningIdentity, ...sortedOverlays] : sortedOverlays;

        for (const visage of finalApplies) {
            const needsRefresh = refreshSet.has(visage.id);
            // A refresh removes the layer first, so an audience chosen for it is read beforehand
            const audience = needsRefresh ? this._keptAudience(token, visage) : undefined;

            // Force a synchronous teardown to bypass the API's duplicate prevention guard
            if (needsRefresh) {
                await VisageApi.remove(token.id, visage.id);

                // Yield to the event loop so Foundry can commit the database write
                await new Promise((resolve) => setTimeout(resolve, 200));
            }

            if (needsRefresh || !(await VisageApi.isActive(token.id, visage.id))) {
                const options = { triggeringEffects: triggeringEffects.get(visage.id) ?? [] };
                if (audience) options.audience = audience;
                await VisageApi.apply(token.id, visage.id, options);
            }
        }
    }

    /**
     * The "only" or "except" audience a refreshed layer had, to give it again once it is applied
     * afresh, so a refresh can't show it to tokens it was hidden from. Tokens no longer on the
     * scene are left out. A region rule isn't kept (it comes from the Visage each time), and
     * neither is any audience the Visage can no longer have (it became an identity, or has
     * nothing an audience can be shown).
     * @param {Token} token
     * @param {Object} visage - The Visage as the automation holds it.
     * @returns {Object|undefined}
     * @private
     */
    static _keptAudience(token, visage) {
        const audience = Visage.getAudience(token, visage.id);
        if (!audience || audience.kind === VisageAudience.KINDS.REGION) return undefined;
        if (visage.mode === "identity" || !VisageAudience.canShow(visage.changes ?? {})) return undefined;
        const scene = token.document.parent;
        return { kind: audience.kind, tokens: audience.tokens.filter((id) => scene.tokens.has(id)) };
    }

    /**
     * Resizes the running effects of each Visage whose values changed in place (see _layerChange).
     * Runs after the applies and removals, and skips a Visage they took off the token (another
     * identity won, for example).
     * @param {Token} token
     * @param {Set<string>} resizeSet
     * @param {Object} VisageApi
     * @param {Map<string, ActiveEffect[]>} triggeringEffects - The effects that triggered each Visage.
     * @private
     */
    static async _processResizes(token, resizeSet, VisageApi, triggeringEffects) {
        for (const visageId of resizeSet) {
            if (!(await VisageApi.isActive(token.id, visageId))) continue;
            await Visage.resizeLayer(token, visageId, { triggeringEffects: triggeringEffects.get(visageId) ?? [] });
        }
    }

    /**
     * Checks if a visage's conditions are met. Returns null if no valid conditions exist.
     * @param {Actor} actor
     * @param {Token} token
     * @param {Object} auto - The visage's automation settings.
     * @param {number} savedAt - When the visage was last saved (its `updated` time), or 0.
     * @param {boolean} isActive - Whether the visage is applied to the token.
     */
    static _checkConditions(actor, token, auto, savedAt, isActive) {
        const results = [];
        for (const cond of auto.conditions) {
            if (cond.disabled) continue;
            if (cond.type === "attribute") results.push(this._evalAttribute(actor, cond));
            else if (cond.type === "status") results.push(this._evalStatus(actor, cond));
            else if (cond.type === "event") results.push(this._evalEvent(token, cond, savedAt, isActive));
        }

        if (results.length === 0) return null;
        return auto.logic === "AND" ? results.every(Boolean) : results.some(Boolean);
    }

    /**
     * Routes a visage to the correct transition queue based on its state and conditions.
     * @private
     */
    static _routeToQueue(queue, visage, isTrue, isActive, needsRefresh = false) {
        const auto = visage.automation;

        if (isTrue && (!isActive || needsRefresh)) {
            const action = auto.onEnter?.action || "apply";
            if (queue[action]) queue[action].push(visage);
            return;
        }

        if (!isTrue && isActive) {
            const action = auto.onExit?.action || "remove";
            if (queue[action]) queue[action].push(visage);
        }
    }

    /**
     * Chooses which queued identity, if any, to apply in this evaluation (the "Highlander Rule":
     * a token shows one identity at a time).
     *
     * The winner is chosen from every identity whose conditions are met, including one that is
     * already applied, and is applied only if it's queued (not yet applied, or needing a refresh).
     * Choosing only among the queued identities would break once the winner is applied: on the
     * token's next evaluation the winner is no longer queued, so a lower priority identity whose
     * conditions are still met would be the only candidate and replace it, and the two would then
     * swap on every evaluation. When the winner's conditions end, it is removed before applies are
     * processed and is no longer met, so the next highest met identity takes over in the same
     * evaluation.
     * @param {Object[]} applies - Visages queued to apply.
     * @param {Object[]} metIdentities - Every identity whose conditions are met.
     * @returns {Object|null} The identity to apply, or null.
     * @private
     */
    static _identityToApply(applies, metIdentities) {
        const queued = applies.filter((v) => v.mode === "identity");
        if (queued.length === 0) return null;

        const winner = this._resolveWinningIdentity(metIdentities);
        return queued.includes(winner) ? winner : null;
    }

    /**
     * Resolves the "Highlander Rule" to find the highest priority Identity.
     */
    static _resolveWinningIdentity(identities) {
        if (identities.length === 0) return null;
        return identities.reduce((prev, curr) => {
            const prevPri = prev.automation.onEnter?.priority || 0;
            const currPri = curr.automation.onEnter?.priority || 0;
            if (prevPri === currPri) return prev.id.localeCompare(curr.id) > 0 ? prev : curr;
            return prevPri > currPri ? prev : curr;
        });
    }

    /**
     * Sorts overlays by their application priority.
     */
    static _sortOverlays(overlays) {
        return overlays.sort((a, b) => {
            const priA = a.automation.onEnter?.priority || 0;
            const priB = b.automation.onEnter?.priority || 0;
            if (priA === priB) return a.id.localeCompare(b.id);
            return priA - priB;
        });
    }

    // -- Logic Resolvers --

    /**
     * Evaluates an Attribute condition against an actor's data.
     * @param {Actor} actor - The actor to evaluate.
     * @param {Object} condition - The condition configuration.
     * @returns {boolean} True if the condition is met.
     */
    static _evalAttribute(actor, condition) {
        return this._passesValueTest(actor, condition);
    }

    /**
     * Whether a value read from a document passes a test: an attribute condition's fields, or a
     * status condition's test. The document is the actor for an attribute condition, and one
     * matched effect for a status condition's test; the path (and a percentage's maximum path) is
     * read from that document.
     * @param {foundry.abstract.Document} document - The actor, or one active effect.
     * @param {Object} test - path, dataType, operator, value, mode and denominatorPath.
     * @returns {boolean}
     * @private
     */
    static _passesValueTest(document, test) {
        if (!test?.path) return false;

        // 1. Fetch the raw value (a path with no prefix is read from the document itself)
        const rawVal = VisageDataPaths.read(test.path, { actor: document });
        if (rawVal === undefined) return false;

        // 2. Route to the appropriate data type evaluator
        if (test.dataType === "boolean") return this._evalBooleanAttribute(rawVal, test);
        if (test.dataType === "string") return this._evalStringAttribute(rawVal, test);

        // Default to Number logic
        return this._evalNumberAttribute(rawVal, test, document);
    }

    /**
     * Evaluates a Boolean attribute condition.
     */
    static _evalBooleanAttribute(rawVal, condition) {
        const checkVal = Boolean(rawVal);
        const targetVal = String(condition.value) === "true"; // Safely cast to bool

        if (condition.operator === "eq") return checkVal === targetVal;
        if (condition.operator === "neq") return checkVal !== targetVal;
        return false;
    }

    /**
     * Evaluates a String attribute condition.
     */
    static _evalStringAttribute(rawVal, condition) {
        const checkVal = String(rawVal).toLowerCase();
        const targetVal = String(condition.value).toLowerCase();

        if (condition.operator === "eq") return checkVal === targetVal;
        if (condition.operator === "neq") return checkVal !== targetVal;
        if (condition.operator === "includes") return checkVal.includes(targetVal);
        return false;
    }

    /**
     * Evaluates a Number attribute condition (including percentages). A percentage's maximum is
     * read from the same document as the value.
     */
    static _evalNumberAttribute(rawVal, condition, document) {
        // The shared number rule: a number, or text that is just a number
        let checkVal = VisageDataPaths.toNumber(rawVal);
        const targetVal = VisageDataPaths.toNumber(condition.value);

        if (checkVal === null || targetVal === null) return false;

        // Handle Percentage Calculations
        if (condition.mode === "percent") {
            const maxPath = condition.denominatorPath || condition.path.replace(/\.value$/, ".max");
            const numMaxVal = VisageDataPaths.toNumber(VisageDataPaths.read(maxPath, { actor: document }));

            if (numMaxVal !== null && numMaxVal > 0) {
                checkVal = (checkVal / numMaxVal) * 100;
            } else {
                console.warn(`Visage | Cannot calculate percentage for ${condition.path} - no valid max found at ${maxPath}`);
                return false;
            }
        }

        // Evaluate the Operator
        switch (condition.operator) {
            case "lte":
                return checkVal <= targetVal;
            case "gte":
                return checkVal >= targetVal;
            case "eq":
                return checkVal === targetVal;
            case "neq":
                return checkVal !== targetVal;
            case "lt":
                return checkVal < targetVal;
            case "gt":
                return checkVal > targetVal;
            default:
                return false;
        }
    }

    /**
     * Evaluates a Status/Active Effect condition against an actor.
     * @param {Actor} actor - The actor to evaluate.
     * @param {Object} condition - The condition configuration.
     * @returns {boolean} True if the condition is met.
     */
    static _evalStatus(actor, condition) {
        const targetStatus = condition.customStatus || condition.statusId;
        if (!targetStatus) return false;

        if (condition.operator === "active") {
            // With a value test, at least one matched effect must pass it
            if (this._hasValueTest(condition)) return this._statusEffects(actor, condition).length > 0;
            return this._statusIsActive(actor, condition); // True if the actor HAS the effect
        } else if (condition.operator === "inactive") {
            return !this._statusIsActive(actor, condition); // True if the actor DOES NOT HAVE the effect
        }

        return false;
    }

    /**
     * Whether a status is active on the actor: a core status (e.g. "prone", "blinded") on the
     * actor, or an active effect matching by name, slug or status id (e.g. "Rage", "Disguise
     * Self"). The matching rule is shared with @effect. paths, which read from the same effects.
     * @private
     */
    static _statusIsActive(actor, condition) {
        return Boolean(actor.statuses?.has(condition.statusId)) || VisageDataPaths.matchingEffects(actor, condition).length > 0;
    }

    /**
     * Whether a status condition has a value test on the effect it matches. A test only applies
     * while looking for an active status: an absent status has no effect to read. A test with no
     * path is no test (as in rules saved before tests existed).
     * @private
     */
    static _hasValueTest(condition) {
        return condition.operator === "active" && Boolean(condition.test?.path?.trim());
    }

    /**
     * The effects a status condition matches on the actor and, if it has a value test, that pass
     * it. A status active on the actor with no effect document behind it can't pass a test, as
     * there is nothing to read.
     * @param {Actor} actor
     * @param {Object} condition - A status condition.
     * @returns {ActiveEffect[]}
     * @private
     */
    static _statusEffects(actor, condition) {
        const matched = VisageDataPaths.matchingEffects(actor, condition);
        if (!this._hasValueTest(condition)) return matched;

        const test = VisageDataPaths.effectTest(condition.test);
        return matched.filter((effect) => this._passesValueTest(effect, test));
    }

    /**
     * Evaluates a Game Event condition against a token's state.
     * @param {Token} token - The token object on the canvas.
     * @param {Object} condition - The condition configuration.
     * @returns {boolean} True if the condition is met.
     */
    static _evalEvent(token, condition, savedAt, isActive) {
        switch (condition.eventId) {
            case "combat":
                return this._evalCombatEvent(token, condition);
            case "targeted":
                return this._evalTargetedEvent(token, condition);
            case "facing":
                return this._evalFacingEvent(token, condition);
            case "elevation":
                return this._evalElevationEvent(token, condition);
            case "globalLight":
                return this._evalGlobalLightEvent(condition);
            case "darkness":
                return this._evalDarknessEvent(condition);
            case "region":
                return this._evalRegionEvent(token, condition);
            case "time":
                return this._evalTimeEvent(condition);
            case "weather":
                return this._evalWeatherEvent(condition);
            case "visibility":
                return this._evalVisibilityEvent(token, condition, savedAt, isActive);
            default:
                return false;
        }
    }

    // -- Event Logic Helpers --

    static _evalCombatEvent(token, condition) {
        const isActive = game.combats.some((c) => c.started && c.combatants.some((cb) => cb.tokenId === token.id));
        return condition.operator === "active" ? isActive : !isActive;
    }

    static _evalTargetedEvent(token, condition) {
        const isActive = token.targeted.size > 0;
        return condition.operator === "active" ? isActive : !isActive;
    }

    static _evalFacingEvent(token, condition) {
        if (condition.startAngle === undefined || condition.endAngle === undefined) return false;

        const currentAngle = ((token.document.rotation % 360) + 360) % 360;
        const startAngle = Number(condition.startAngle) || 0;
        const endAngle = Number(condition.endAngle) || 0;

        const isBetween = startAngle <= endAngle ? currentAngle >= startAngle && currentAngle <= endAngle : currentAngle >= startAngle || currentAngle <= endAngle;

        return condition.operator === "active" ? isBetween : !isBetween;
    }

    static _evalGlobalLightEvent(condition) {
        const env = canvas.scene?.environment;
        let isLit = false;
        if (env?.globalLight?.enabled) {
            const dark = env.darknessLevel || 0;
            const min = env.globalLight.darkness?.min ?? 0;
            const max = env.globalLight.darkness?.max ?? 1;
            isLit = dark >= min && dark <= max;
        }
        return condition.operator === "active" ? isLit : !isLit;
    }

    static _evalRegionEvent(token, condition) {
        if (!condition.regionId) return false;
        const regionSet = token.document?.regions || [];
        const inRegion = Array.from(regionSet).some((r) => r.id === condition.regionId || r.name === condition.regionId);
        return condition.operator === "active" ? inRegion : !inRegion;
    }

    static _evalTimeEvent(condition) {
        if (!condition.startTime || !condition.endTime) return false;

        const hoursPerDay = game.settings.get(MODULE_ID, "hoursPerDay");
        const minsPerHour = game.settings.get(MODULE_ID, "minutesPerHour");
        const secsPerDay = hoursPerDay * minsPerHour * 60;

        const timeOfDay = game.time.worldTime % secsPerDay;
        const toSecs = (timeStr) => {
            const [h, m] = timeStr.split(":").map(Number);
            return h * minsPerHour * 60 + m * 60;
        };

        const startSecs = toSecs(condition.startTime);
        const endSecs = toSecs(condition.endTime);

        const isBetween = startSecs <= endSecs ? timeOfDay >= startSecs && timeOfDay < endSecs : timeOfDay >= startSecs || timeOfDay < endSecs;

        return condition.operator === "active" ? isBetween : !isBetween;
    }

    static _evalWeatherEvent(condition) {
        const targetWeather = condition.customWeather || condition.weatherId;
        if (!targetWeather) return false;
        const isMatch = (canvas.scene?.weather || "") === targetWeather;
        return condition.operator === "active" ? isMatch : !isMatch;
    }

    /**
     * Whether the token's visibility meets the condition. An inactive visage only applies on a
     * change: the token must have been hidden or shown within VISIBILITY_CHANGE_WINDOW_MS, and
     * after the visage was last saved. Without the second rule, a token hidden a moment before
     * its rule was saved would be changed by the save. A change in the same millisecond as the
     * save counts as before it: the save time is taken when the save starts, so a token hidden
     * just before can share its millisecond. The change time comes from
     * _visibility, so a change made before the engine started watching the token (while
     * the canvas was being drawn, say) still counts.
     *
     * The saved time is the saving client's clock, so it assumes clocks agree to within a moment;
     * only a change in the second or two around a save could be judged on the wrong side of it.
     * @param {Token} token
     * @param {Object} condition
     * @param {number} savedAt - When the visage was last saved, or 0.
     * @param {boolean} isActive - Whether the visage is applied to the token.
     * @private
     */
    static _evalVisibilityEvent(token, condition, savedAt, isActive) {
        const isHidden = token.document.hidden;
        const wantsHidden = condition.operator === "active";
        const isMet = wantsHidden ? isHidden : !isHidden;

        if (isMet && !isActive) {
            const changedAt = this._visibility.get(token.id)?.changedAt ?? 0;
            const isRecent = Date.now() - changedAt <= VISIBILITY_CHANGE_WINDOW_MS;
            if (!isRecent || changedAt <= savedAt) return false;
        }

        return isMet;
    }

    // -- Numeric Comparison Utility --
    static _compareNumericEvent(valA, valB, operator) {
        if (operator === "gt") return valA > valB;
        if (operator === "gte") return valA >= valB;
        if (operator === "lt") return valA < valB;
        if (operator === "lte") return valA <= valB;
        if (operator === "neq") return valA !== valB;
        return valA === valB; // eq
    }

    static _evalElevationEvent(token, condition) {
        const el = Math.round(Number(token.document.elevation ?? 0) * 100) / 100;
        const val = Math.round(Number(condition.value ?? 0) * 100) / 100;
        return this._compareNumericEvent(el, val, condition.operator);
    }

    static _evalDarknessEvent(condition) {
        const dark = Math.round(Number(canvas.scene?.environment?.darknessLevel ?? 0) * 100) / 100;
        const val = Math.round(Number(condition.value ?? 0) * 100) / 100;
        return this._compareNumericEvent(dark, val, condition.operator);
    }
}
