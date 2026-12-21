/**
 * @file Writes every change to a token's stack of layers, on one client.
 * @module visage
 */

import { MODULE_ID, DATA_NAMESPACE } from "./visage-constants.js";
import { VisageSocket } from "./visage-socket.js";
import { VisageComposer } from "./visage-composer.js";
import { VisageStackOps } from "./visage-stack-ops.js";
import { VisageVisibility } from "./visage-visibility.js";
import { VisageUtilities } from "../utils/visage-utilities.js";
import { VisageStack } from "./visage-stack.js";
import { VisageAudience } from "./visage-audience.js";

const MESSAGES = {
    request: "stack.request",
    reply: "stack.reply",
};

/**
 * How long a client waits for the GM's reply before writing the change itself. Long enough for a
 * busy GM's client; short enough that a GM who has just disconnected or is reloading doesn't
 * leave the change hanging.
 */
const REPLY_TIMEOUT_MS = 5000;

/**
 * What a waiting request resolves to when this client has become the writer while it waited (it
 * is now the active GM, or no GM is left), so the change is written here without a warning.
 */
const WRITE_HERE = Symbol("write here");

/** Why the writer refused a request. Shown in the writer's console only. */
const REFUSALS = {
    unknownUser: "the sender isn't a connected user",
    unknownToken: "the token isn't in the world",
    unknownChange: "the change isn't one Visage makes",
    badPayload: "the change is incomplete",
    gmOnly: "GM-only mode is on",
    notOwner: "the sender doesn't own the token",
    hidden: "the Visage is hidden from the sender",
    hiddenIdentity: "the token's identity is hidden from the sender",
    clearsHidden: "clearing the stack would remove Visages hidden from the sender",
    identityAudience: "an identity is seen by everyone, so it can't have an audience",
    nothingToShow: "the Visage only changes what every token shares, so it can't have an audience",
    playerAudiences: "players can't set audiences in this world",
};

/**
 * @typedef {Object} StackResult
 * @property {boolean} ok - False if the writer refused the change (nothing was written).
 * @property {string} [reason] - Why it was refused.
 * @property {boolean} [changed] - False if the change made no difference (nothing was written).
 * @property {Object[]} [stack] - The stack after the change.
 * @property {string|null} [identity] - The token's identity after the change.
 * @property {string|null} [previousIdentity] - The token's identity before the change.
 * @property {string[]} [removedIds] - The layers the change removed.
 * @property {boolean} [reverted] - For a revert: true if the token is back to its original state.
 */

/**
 * Every change to a token's stack is written by one client: the active GM's. Any other client
 * (a player's, or another GM's) sends the GM a request saying what to change, and the GM makes
 * the change to the token's current stack (see VisageStackOps for why that matters), writes it,
 * composes the token's appearance and replies.
 *
 * Only the stack, the token's appearance and the actor's portrait are written here. Effects,
 * sounds, macros and Token Magic FX filters stay on the client that made the change: a macro must
 * run as the user who applied the Visage (on the GM's client it would have the GM's rights), and
 * Sequencer and Token Magic FX check the permissions of whoever creates and removes their effects.
 *
 * With no GM connected, each client writes its own changes, as a player can only change tokens
 * they own. If the GM doesn't reply in time, the requesting client writes the change itself
 * (each change is safe to repeat, so it doesn't matter if the GM wrote it too). If the GM it asked
 * leaves, or reloads, while the request waits, the request is sent again at once to whichever GM
 * is now active, or written here if that is this client (see _onUserConnected).
 *
 * The GM's client checks every request against the user who sent it, as Foundry's server
 * reports them (never an id in the message): the user must own the token, GM-only mode must
 * allow them, and they may not use, remove or switch off a Visage hidden from them.
 */
export class VisageStackWriter {
    /**
     * Each token's queue of changes, keyed by the token's UUID (a token's id is only unique in
     * its scene). Changes to one token are written one after another, each from the stack the
     * previous one left.
     * @type {Map<string, Promise<void>>}
     * @private
     */
    static _queues = new Map();

    /**
     * This client's requests still waiting for a reply, keyed by request id: the message sent, the
     * GM it was last sent to, the timer for its wait, and the function that ends the wait.
     * @type {Map<string, {message: Object, gmId: string|null, timer: number|null, resolve: (result: StackResult|null|symbol) => void}>}
     * @private
     */
    static _pending = new Map();

    /** The changes the writer makes, and the method that writes each. @private */
    static _WRITERS = {
        apply: "_writeApply",
        remove: "_writeRemove",
        setDisabled: "_writeSetDisabled",
        setEffectValues: "_writeSetEffectValues",
        setAudience: "_writeSetAudience",
        reorder: "_writeReorder",
        revert: "_writeRevert",
    };

    /**
     * Listens for requests and replies on Visage's socket channel, and for GMs connecting and
     * disconnecting while this client's requests wait (see _onUserConnected).
     */
    static registerMessages() {
        VisageSocket.on(MESSAGES.request, (message, senderId) => this._onRequest(message, senderId), { anyScene: true });
        VisageSocket.on(MESSAGES.reply, (message) => this._onReply(message), { anyScene: true });
        Hooks.on("userConnected", (user, connected) => this._onUserConnected(user, connected));
    }

    /**
     * Makes a change to a token's stack: written here when this client is the writer, otherwise
     * sent to the active GM.
     * @param {TokenDocument} tokenDoc
     * @param {"apply"|"remove"|"setDisabled"|"setEffectValues"|"setAudience"|"reorder"|"revert"} change
     * @param {Object} [payload] - apply: `{ layer, switchIdentity, clearStack }`; remove:
     *   `{ layerId }`; setDisabled: `{ layerId, disabled }`; setEffectValues: `{ layerId, values }`
     *   (a radius for each effect, by effect id); setAudience: `{ layerId, audience }` (null for
     *   everyone); reorder: `{ order }`; revert: none.
     * @returns {Promise<StackResult>}
     */
    static async change(tokenDoc, change, payload = {}) {
        if (!this._isWriter()) {
            const result = await this._send(tokenDoc, change, payload);
            if (result && result !== WRITE_HERE) return result;
            if (!result) console.warn(`Visage | No reply from the GM for a "${change}" change to ${tokenDoc.name}. Writing it here instead.`);
        }
        return this._queue(tokenDoc.uuid, () => this._write(tokenDoc, change, payload, game.user));
    }

    /** Whether this client writes stacks: it's the active GM's, or no GM is connected. @private */
    static _isWriter() {
        const gm = game.users.activeGM;
        return !gm || gm.isSelf;
    }

    // ==========================================
    // REQUESTING CLIENT
    // ==========================================

    /**
     * Sends a change to the active GM and waits for the reply.
     * @returns {Promise<StackResult|null|symbol>} Null if no reply came in time; WRITE_HERE if
     *   this client became the writer while it waited.
     * @private
     */
    static _send(tokenDoc, change, payload) {
        const message = { requestId: foundry.utils.randomID(), change, tokenSceneId: tokenDoc.parent?.id, tokenId: tokenDoc.id, payload };
        return new Promise((resolve) => {
            const entry = {
                message,
                gmId: null,
                timer: null,
                resolve: (result) => {
                    clearTimeout(entry.timer);
                    this._pending.delete(message.requestId);
                    resolve(result);
                },
            };
            this._pending.set(message.requestId, entry);
            this._dispatch(entry);
        });
    }

    /**
     * Sends a waiting request to the active GM, and starts its wait for the reply again.
     * @param {{message: Object, gmId: string|null, timer: number|null, resolve: Function}} entry
     * @private
     */
    static _dispatch(entry) {
        clearTimeout(entry.timer);
        entry.gmId = game.users.activeGM?.id ?? null;
        entry.timer = setTimeout(() => entry.resolve(null), REPLY_TIMEOUT_MS);
        VisageSocket.emit(MESSAGES.request, entry.message);
    }

    /** A reply from the GM: hands it to the request waiting for it. Replies to other users are ignored. @private */
    static _onReply({ requestId, toUserId, result }) {
        if (toUserId !== game.user.id) return;

        // Gone if it already timed out and was written here, or a GM it was sent to before replied first
        this._pending.get(requestId)?.resolve(result);
    }

    /**
     * A GM connected or disconnected. A request still waiting for a GM who is no longer the
     * active GM (it left, or another GM took over), or for a GM who has just connected again (a
     * reload, so its new session never saw the request), would otherwise wait out the timeout:
     * it is sent again at once to the GM who is active now. If that is this client, or no GM is
     * left, the change is written here.
     *
     * A request can so reach two GMs (the one it was first sent to may have written it just
     * before leaving, or reply just after another took over). Every change is safe to repeat, and
     * only the first reply is used.
     * @param {User} user
     * @param {boolean} connected
     * @private
     */
    static _onUserConnected(user, connected) {
        if (!user?.isGM || this._pending.size === 0) return;
        const activeId = game.users.activeGM?.id ?? null;

        for (const entry of [...this._pending.values()]) {
            const reconnected = connected && user.id === entry.gmId;
            if (entry.gmId === activeId && !reconnected) continue;
            if (this._isWriter()) entry.resolve(WRITE_HERE);
            else this._dispatch(entry);
        }
    }

    // ==========================================
    // WRITER (the active GM's client)
    // ==========================================

    /**
     * A request from another client. Only the active GM's client acts on it, and it always
     * replies, refusal or not, so the requester never writes a change the GM refused.
     * @param {Object} message
     * @param {string} senderId - The sender's user id, as Foundry's server reports it.
     * @private
     */
    static async _onRequest(message, senderId) {
        if (!game.users.activeGM?.isSelf) return;

        const { requestId, change, tokenSceneId, tokenId, payload } = message;
        const sender = game.users.get(senderId);
        const tokenDoc = game.scenes.get(tokenSceneId)?.tokens.get(tokenId);

        const result = await this._resultFor(sender, tokenDoc, change, payload ?? {});
        if (!result.ok) console.warn(`Visage | Refused a "${change}" change to ${tokenDoc?.name ?? tokenId} from ${sender?.name ?? senderId}: ${result.reason}.`);

        VisageSocket.emit(MESSAGES.reply, { requestId, toUserId: senderId, result });
    }

    /**
     * Checks a request that doesn't depend on the token's stack, then queues the write.
     * @returns {Promise<StackResult>}
     * @private
     */
    static async _resultFor(sender, tokenDoc, change, payload) {
        const refusal = this._requestRefusal(sender, tokenDoc, change);
        if (refusal) return refused(refusal);

        try {
            return await this._queue(tokenDoc.uuid, () => this._write(tokenDoc, change, payload, sender));
        } catch (err) {
            console.error(`Visage | Failed to write a "${change}" change to ${tokenDoc.name}.`, err);
            return refused(String(err?.message ?? err));
        }
    }

    /**
     * Why a request must be refused before its change is looked at, or null.
     * @private
     */
    static _requestRefusal(sender, tokenDoc, change) {
        if (!sender?.active) return REFUSALS.unknownUser;
        if (!tokenDoc) return REFUSALS.unknownToken;
        if (!Object.hasOwn(this._WRITERS, change)) return REFUSALS.unknownChange;
        if (!sender.isGM && game.settings.get(MODULE_ID, "gmOnlyMode")) return REFUSALS.gmOnly;
        if (!tokenDoc.testUserPermission(sender, "OWNER")) return REFUSALS.notOwner;
        return null;
    }

    /**
     * Queues a task for one token. Each task starts once the one before it has finished, whether
     * it succeeded or not; a failure is passed to the task's own caller.
     * @param {string} key - The token's UUID.
     * @param {() => Promise<*>} task
     * @returns {Promise<*>}
     * @private
     */
    static _queue(key, task) {
        const previous = this._queues.get(key) ?? Promise.resolve();
        const run = previous.then(task);
        const settled = run.catch(() => undefined);

        this._queues.set(key, settled);
        settled.then(() => {
            if (this._queues.get(key) === settled) this._queues.delete(key);
        });
        return run;
    }

    /**
     * Reads the token's stack as it is now and makes the change for the user who asked for it.
     * @param {TokenDocument} tokenDoc
     * @param {string} change
     * @param {Object} payload
     * @param {User} user - Whose permissions apply.
     * @returns {Promise<StackResult>}
     * @private
     */
    static _write(tokenDoc, change, payload, user) {
        const current = {
            stack: VisageStack.read(tokenDoc),
            identity: tokenDoc.getFlag(DATA_NAMESPACE, "identity") ?? null,
        };
        return this[this._WRITERS[change]](tokenDoc, current, payload, user);
    }

    // ==========================================
    // THE CHANGES
    // ==========================================

    /** @private */
    static async _writeApply(tokenDoc, current, { layer, switchIdentity = false, clearStack = false }, user) {
        if (typeof layer?.id !== "string") return refused(REFUSALS.badPayload);

        const audienceRefusal = this._audienceRefusal(tokenDoc, current, layer, { switchIdentity, clearStack }, user);
        if (audienceRefusal) return refused(audienceRefusal);

        const refusal = this._applyRefusal(tokenDoc, current, layer.id, { switchIdentity, clearStack }, user);
        if (refusal) return refused(refusal);

        // The portrait falls back to the token's look before any Visage, taken now if this is the first layer
        const originalState = tokenDoc.getFlag(DATA_NAMESPACE, "originalState") ?? VisageUtilities.extractVisualState(tokenDoc);
        const next = VisageStackOps.apply(current, { layer, switchIdentity, clearStack });

        await this._writeStack(tokenDoc, next, current);
        await this._updatePortrait(tokenDoc, VisageComposer.resolvePortrait(next.stack, originalState, tokenDoc.actor?.img));
        return written(next, current, removedBetween(current.stack, next.stack));
    }

    /**
     * Why a user may not apply a Visage, or null. A player may only apply a Visage they can see
     * (one that exists and isn't hidden from them), may not replace an identity they couldn't
     * apply themselves, and may not clear a stack that holds Visages hidden from them.
     *
     * Clearing is refused outright rather than keeping the hidden layers (as a player's revert
     * does): an apply that clears the stack makes the new layer the identity, and keeping a hidden
     * layer (perhaps the current identity) beside it would leave two layers claiming that role.
     * @param {TokenDocument} tokenDoc
     * @param {{stack: Object[], identity: string|null}} current
     * @param {string} layerId
     * @param {{switchIdentity: boolean, clearStack: boolean}} options
     * @param {User} user
     * @returns {string|null} One of REFUSALS.
     * @private
     */
    static _applyRefusal(tokenDoc, current, layerId, { switchIdentity, clearStack }, user) {
        if (user.isGM) return null;

        const found = VisageVisibility.find(tokenDoc.actor, layerId);
        if (!found || VisageVisibility.isHiddenFrom(found, user)) return REFUSALS.hidden;
        if (clearStack && VisageVisibility.hiddenLayerIds(tokenDoc.actor, current.stack, user).length > 0) return REFUSALS.clearsHidden;

        if (!switchIdentity || !current.identity || current.identity === layerId) return null;
        const identity = VisageVisibility.find(tokenDoc.actor, current.identity);
        return !identity || VisageVisibility.isHiddenFrom(identity, user) ? REFUSALS.hiddenIdentity : null;
    }

    /**
     * Why a layer being applied can't have the audience it carries, or null. A layer without an
     * `audience` key keeps the one it replaces (see VisageStackOps.apply); null is everyone.
     * @param {TokenDocument} tokenDoc
     * @param {{stack: Object[]}} current - The token's stack as it is.
     * @param {Object} layer
     * @param {{switchIdentity: boolean, clearStack: boolean}} options
     * @param {User} user
     * @returns {string|null} One of REFUSALS.
     * @private
     */
    static _audienceRefusal(tokenDoc, current, layer, { switchIdentity, clearStack }, user) {
        if (!Object.hasOwn(layer, "audience")) return null;
        if (layer.audience !== null && VisageAudience.problem(layer.audience)) return REFUSALS.badPayload;
        if (!VisageAudience.normalise(layer.audience)) return this._clearsAudience(tokenDoc, current, layer.id, user) ? REFUSALS.playerAudiences : null;
        return this._newAudienceRefusal(tokenDoc, layer, layer.audience, switchIdentity || clearStack, user);
    }

    /**
     * Whether showing a layer to everyone would set aside an audience, for a player the world
     * setting stops from setting audiences: its Visage's own region rule, or the audience the
     * layer already has on the token. That is a choice of audience too, as it is through
     * setAudience, so a hidden aura or an illusion can't be shown to everyone by applying it again
     * with no audience.
     * @param {TokenDocument} tokenDoc
     * @param {{stack: Object[]}} current - The token's stack as it is.
     * @param {string} visageId - The layer's id (its Visage's).
     * @param {User} user
     * @returns {boolean}
     * @private
     */
    static _clearsAudience(tokenDoc, current, visageId, user) {
        if (user.isGM || game.settings.get(MODULE_ID, "playerAudiences")) return false;
        const applied = current.stack?.find((l) => l.id === visageId);
        if (VisageAudience.normalise(applied?.audience)) return true;
        const found = VisageVisibility.find(tokenDoc.actor, visageId);
        return Boolean(VisageAudience.normalise(found?.data?.audience));
    }

    /**
     * Why a layer can't be given an audience (other than everyone), or null: an identity is seen
     * by everyone, a Visage with nothing an audience can be shown would show nothing to anyone,
     * and the world setting can stop players setting audiences (see _playerMaySet).
     *
     * A Visage's own region rule is refused like any other audience on an identity or a Visage
     * with nothing to show, so a hidden aura is never shown to everyone instead.
     * @param {TokenDocument} tokenDoc
     * @param {Object} layer - The layer as it is (for its mode and changes).
     * @param {Object} audience - The audience it would have.
     * @param {boolean} isIdentity - The layer is, or is becoming, the token's identity.
     * @param {User} user
     * @returns {string|null} One of REFUSALS.
     * @private
     */
    static _newAudienceRefusal(tokenDoc, layer, audience, isIdentity, user) {
        if (!this._playerMaySet(tokenDoc, layer.id, audience, user)) return REFUSALS.playerAudiences;
        if (isIdentity || layer.mode === "identity") return REFUSALS.identityAudience;
        if (!VisageAudience.canShow(layer.changes)) return REFUSALS.nothingToShow;
        return null;
    }

    /**
     * Whether a user may give a layer this audience as far as the world setting goes: a GM
     * always may, and a player when the setting allows it. A Visage's own region rule is part of
     * the Visage, not a choice, so a player may apply it (or set it back) with the setting off.
     * @param {TokenDocument} tokenDoc
     * @param {string} visageId - The layer's id (its Visage's).
     * @param {Object|null} audience
     * @param {User} user
     * @returns {boolean}
     * @private
     */
    static _playerMaySet(tokenDoc, visageId, audience, user) {
        if (user.isGM || game.settings.get(MODULE_ID, "playerAudiences")) return true;
        if (!VisageAudience.isRegion({ audience })) return false;
        const found = VisageVisibility.find(tokenDoc.actor, visageId);
        return Boolean(found) && VisageAudience.same(found.data?.audience, audience);
    }

    /** @private */
    static async _writeRemove(tokenDoc, current, { layerId }, user) {
        if (typeof layerId !== "string") return refused(REFUSALS.badPayload);
        if (this._isHiddenLayer(tokenDoc, layerId, user)) return refused(REFUSALS.hidden);

        const next = VisageStackOps.remove(current, layerId);
        if (!next.removed) return unchanged(current);

        // Read before writing: removing the last layer clears the token's original state
        const originalState = tokenDoc.getFlag(DATA_NAMESPACE, "originalState");
        await this._writeStack(tokenDoc, next, current);
        await this._updatePortrait(tokenDoc, VisageComposer.resolvePortrait(next.stack, originalState, originalState?.portrait));
        return written(next, current, [layerId]);
    }

    /** @private */
    static async _writeSetDisabled(tokenDoc, current, { layerId, disabled }, user) {
        if (typeof layerId !== "string" || typeof disabled !== "boolean") return refused(REFUSALS.badPayload);
        if (this._isHiddenLayer(tokenDoc, layerId, user)) return refused(REFUSALS.hidden);

        const { stack, changed } = VisageStackOps.setDisabled(current.stack, layerId, disabled);
        if (!changed) return unchanged(current);

        const next = { stack, identity: current.identity };
        await this._writeStack(tokenDoc, next, current);
        return written(next, current, []);
    }

    /**
     * Stores new values read from game data on a layer's effects (see
     * VisageStackOps.setEffectValues). Only numbers are accepted: a value that can't be drawn
     * stops its effect, which takes a full refresh of the layer rather than this change.
     * @private
     */
    static async _writeSetEffectValues(tokenDoc, current, { layerId, values }, user) {
        if (typeof layerId !== "string" || !isRadiusMap(values)) return refused(REFUSALS.badPayload);
        if (this._isHiddenLayer(tokenDoc, layerId, user)) return refused(REFUSALS.hidden);

        const { stack, changed } = VisageStackOps.setEffectValues(current.stack, layerId, values);
        if (!changed) return unchanged(current);

        const next = { stack, identity: current.identity };
        await this._writeStack(tokenDoc, next, current);
        return written(next, current, []);
    }

    /**
     * Sets who sees a layer (see VisageStackOps.setAudience). Only an overlay with something an
     * audience can be shown can have an audience, and only a GM when the world setting stops
     * players (except the Visage's own region rule, see _playerMaySet). A layer the stack doesn't
     * have changes nothing, as for setDisabled.
     *
     * A layer with an audience leaves the portrait out, so the portrait is worked out again.
     * @private
     */
    static async _writeSetAudience(tokenDoc, current, { layerId, audience }, user) {
        if (typeof layerId !== "string" || audience === undefined || VisageAudience.problem(audience)) return refused(REFUSALS.badPayload);
        if (this._isHiddenLayer(tokenDoc, layerId, user)) return refused(REFUSALS.hidden);

        const layer = current.stack.find((l) => l.id === layerId);
        if (!layer) return unchanged(current);
        if (!this._playerMaySet(tokenDoc, layerId, audience, user)) return refused(REFUSALS.playerAudiences);
        if (VisageAudience.normalise(audience)) {
            const refusal = this._newAudienceRefusal(tokenDoc, layer, audience, layerId === current.identity, user);
            if (refusal) return refused(refusal);
        }

        const { stack, changed } = VisageStackOps.setAudience(current.stack, layerId, audience);
        if (!changed) return unchanged(current);

        const originalState = tokenDoc.getFlag(DATA_NAMESPACE, "originalState");
        const next = { stack, identity: current.identity };
        await this._writeStack(tokenDoc, next, current);
        await this._updatePortrait(tokenDoc, VisageComposer.resolvePortrait(next.stack, originalState, originalState?.portrait ?? tokenDoc.actor?.img));
        return written(next, current, []);
    }

    /** @private */
    static async _writeReorder(tokenDoc, current, { order }) {
        if (!Array.isArray(order) || !order.every((id) => typeof id === "string")) return refused(REFUSALS.badPayload);

        const next = { stack: VisageStackOps.reorder(current.stack, order), identity: current.identity };
        await this._writeStack(tokenDoc, next, current);
        return written(next, current, []);
    }

    /**
     * Reverts the token. For a player, the layers hidden from them stay (as the Selector's "Clear
     * All" keeps them) and everything else goes in one write; with nothing hidden from them, or
     * for a GM, the token goes back to its original state.
     * @private
     */
    static async _writeRevert(tokenDoc, current, _payload, user) {
        const hiddenIds = VisageVisibility.hiddenLayerIds(tokenDoc.actor, current.stack, user);
        const originalState = tokenDoc.getFlag(DATA_NAMESPACE, "originalState");

        if (hiddenIds.length === 0) {
            await VisageComposer.revertToDefault(tokenDoc);
            await this._updatePortrait(tokenDoc, originalState?.portrait);
            const next = { stack: [], identity: null };
            return { ...written(next, current, current.stack.map((l) => l.id)), reverted: true };
        }

        const { removedIds, ...next } = VisageStackOps.keepOnly(current, hiddenIds);
        if (removedIds.length === 0) return { ...unchanged(current), reverted: false };

        await this._writeStack(tokenDoc, next, current);
        await this._updatePortrait(tokenDoc, VisageComposer.resolvePortrait(next.stack, originalState, originalState?.portrait));
        return { ...written(next, current, removedIds), reverted: false };
    }

    // ==========================================
    // HELPERS
    // ==========================================

    /**
     * Whether a layer's Visage is hidden from a user. A layer whose Visage no longer exists isn't
     * hidden: nothing enforces it.
     * @private
     */
    static _isHiddenLayer(tokenDoc, layerId, user) {
        if (user.isGM) return false;
        const found = VisageVisibility.find(tokenDoc.actor, layerId);
        return Boolean(found && VisageVisibility.isHiddenFrom(found, user));
    }

    /**
     * Writes the new stack (and identity, if it changed), then composes the token's appearance
     * from it. An empty stack deletes the flag, and composing an empty stack puts the token back
     * to its original state.
     * @private
     */
    static async _writeStack(tokenDoc, next, current) {
        const deletion = () => new foundry.data.operators.ForcedDeletion();
        const update = {
            [`flags.${DATA_NAMESPACE}.activeStack`]: next.stack.length > 0 ? next.stack : deletion(),
        };
        if (next.identity !== current.identity) {
            update[`flags.${DATA_NAMESPACE}.identity`] = next.identity ?? deletion();
        }

        await tokenDoc.update(update);
        await VisageComposer.compose(tokenDoc);
    }

    /** Sets the actor's portrait, if the token has an actor and the portrait differs. @private */
    static async _updatePortrait(tokenDoc, portrait) {
        const actor = tokenDoc.actor;
        if (!actor || !portrait || actor.img === portrait) return;
        await actor.update({ img: portrait });
    }
}

/** @returns {StackResult} */
function refused(reason) {
    return { ok: false, reason };
}

/** A change that made no difference, so nothing was written. @returns {StackResult} */
function unchanged(current) {
    return { ok: true, changed: false, stack: current.stack, identity: current.identity, previousIdentity: current.identity, removedIds: [] };
}

/** @returns {StackResult} */
function written(next, current, removedIds) {
    return { ok: true, changed: true, stack: next.stack, identity: next.identity, previousIdentity: current.identity, removedIds };
}

/** Whether a payload's values are a plain object of finite numbers (a radius for each effect id). */
function isRadiusMap(values) {
    if (!values || typeof values !== "object" || Array.isArray(values)) return false;
    return Object.values(values).every((value) => Number.isFinite(value));
}

/** The ids of the layers in one stack that aren't in another. */
function removedBetween(before, after) {
    const kept = new Set(after.map((l) => l.id));
    return before.filter((l) => !kept.has(l.id)).map((l) => l.id);
}
