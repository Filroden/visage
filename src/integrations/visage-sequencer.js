import { VisageUtilities } from "../utils/visage-utilities.js";
import { VisageComposer } from "../core/visage-composer.js";
import { VisageSocket } from "../core/visage-socket.js";
import { VisageDataPaths } from "../core/visage-data-paths.js";
import { VisageStack } from "../core/visage-stack.js";
import { VisageAudience } from "../core/visage-audience.js";
import { VisageView } from "../core/visage-view.js";

/**
 * The messages this file sends on Visage's socket channel, so the other clients keep a token's
 * effects in step with the client that changed them. See registerMessages.
 */
const MESSAGES = {
    layerStarted: "effects.layerStarted",
    layerStopped: "effects.layerStopped",
    allStopped: "effects.allStopped",
    realigned: "effects.realigned",
    resized: "effects.resized",
};

/** The tag (effect name prefix) Visage gives a token's identity effects. */
const BASE_TAG = "visage-base";

/** The tag prefix Visage gives an overlay's effects, followed by the overlay's id. */
const MASK_TAG_PREFIX = "visage-mask-";

/**
 * The tag prefix of a client's own copies of an overlay's effects when the overlay has an
 * audience, followed by the overlay's id. These copies are named and found apart from the shared
 * ones (their tag is also their origin), so nothing that ends or realigns shared copies touches
 * them, and the reverse. Each time a layer's copies are played, their names also carry a number
 * for that play (`visage-local-<layer>~<play>|<effect>`), so copies from a play that has since
 * been stopped can be told apart from the current ones (see _endIfStale).
 */
const LOCAL_TAG_PREFIX = "visage-local-";

/**
 * How long after a play this client looks again for its copies if the play has been stopped
 * meanwhile: Sequencer registers an effect a moment after it is played, so a stop that comes
 * first can't find it.
 */
const STALE_CHECKS_MS = Object.freeze([0, 250, 1000, 3000]);

/**
 * Handles interactions with the Sequencer module to play and stop visual/audio effects on tokens.
 * Acts as a bridge between Visage data layers and the Sequencer/AudioHelper APIs.
 * @module visage
 */
/**
 * Who plays and stops what, across clients:
 * - Visual effects are played and ended through Sequencer, which sends them to every connected
 *   client. That keeps Sequencer's own permission settings in charge of who may create effects.
 * - A client can only end effects it created (or is allowed to delete in Sequencer's settings).
 *   So when a layer stops, every client ends the copies of its effects that it owns, through
 *   Sequencer, which sends those endings on to the others. Every copy has an owner, so every copy
 *   ends, whoever stopped the layer. The client that stops the layer does its part and sends a
 *   message on Visage's socket channel for the others to do theirs.
 * - Sounds aren't sent anywhere by Foundry's audio, so every client plays and stops each layer's
 *   sounds itself, told by the same messages, and only if its user can see the token.
 * - Restores (see restore) happen on one client, for that client only.
 * - An overlay with an audience is never played for everyone. Each client plays its own copies
 *   of its effects and sounds (named with LOCAL_TAG_PREFIX, on that client only) while the layer
 *   is shown to the tokens its user is looking through (see VisageView), and ends them when it
 *   stops being shown. Applying such a layer sends the same message as any other, and each client
 *   decides for itself; after that, each client keeps its copies in step with its view (see
 *   followView). Its copies are placed from that client's view of the token, not the public one.
 */
export class VisageSequencer {
    /**
     * Map of active pending visual timeouts, keyed by `${tokenId}-${layerTag}`.
     * @type {Map<string, Array<number>>}
     * @private
     */
    static _activeVisualTimeouts = new Map();

    /**
     * Map of active audio instances, keyed by `${tokenId}-${layerTag}`.
     * Used to track and stop looping audio effects when masks are removed.
     * @type {Map<string, Array<Sound|Promise>>}
     * @private
     */
    static _activeSounds = new Map();

    /**
     * The radius values of this client's radius effects that are waiting for their delay, keyed by
     * `${tokenId}|${effectId}`. A delayed effect reads its values from here when it starts, so a
     * resize while it waits (see resize) also gives it its new size. Each entry is removed when its
     * effect starts or all its token's pending effects are cancelled. One left behind by a layer
     * stopped while its effect waited does nothing (its timer is cancelled), and is replaced when
     * that effect is played again.
     * @type {Map<string, {resolvedRadius: number|null|undefined, resolvedFill: number|undefined, radius: *}>}
     * @private
     */
    static _pendingRadii = new Map();

    /**
     * The overlays with an audience whose own copies this client is playing, by token id, then by
     * layer id. `frame` is the view frame the copies were placed in (see _frameKey), so a change of
     * view can realign them. `pending` marks a layer started from an apply whose write hasn't
     * reached this client yet (its pre-effect can hold the write back), so following the view
     * doesn't end it for not being on the token. `play` is the number of the play the copies came
     * from (see LOCAL_TAG_PREFIX).
     * @type {Map<string, Map<string, {frame: string, pending: boolean, play: number}>>}
     * @private
     */
    static _localLayers = new Map();

    /** The number of the last play of this client's own copies (see LOCAL_TAG_PREFIX). @private */
    static _lastLocalPlay = 0;

    /**
     * Whether effects can be played on this client's canvas. Set once Sequencer has set up a newly
     * drawn canvas (see Visage._restoreAll), which destroys any effect played before; cleared when
     * the canvas is torn down.
     * @type {boolean}
     * @private
     */
    static _canvasReady = false;

    /**
     * Listens for the other clients' messages about effects, and for changes to this client's
     * view (see followView). Called once, at start-up.
     */
    static registerMessages() {
        VisageSocket.on(MESSAGES.layerStarted, (message) => this._onLayerStarted(message));
        VisageSocket.on(MESSAGES.layerStopped, (message) => this._onLayerStopped(message));
        VisageSocket.on(MESSAGES.allStopped, (message) => this._onAllStopped(message));
        VisageSocket.on(MESSAGES.realigned, (message) => this._onRealigned(message));
        VisageSocket.on(MESSAGES.resized, (message) => this._onResized(message));
        VisageView.afterRecompute((view) => this.followView(view));
    }

    /** The effect name prefix for a layer's effects. */
    static _tagFor(layerId, isBaseLayer) {
        return isBaseLayer ? BASE_TAG : `${MASK_TAG_PREFIX}${layerId}`;
    }

    /** The effect name prefix, and origin, of this client's own copies of an overlay's effects. */
    static _localTagFor(layerId) {
        return `${LOCAL_TAG_PREFIX}${layerId}`;
    }

    /** Whether a layer is played as each client's own copies: an overlay with an audience. */
    static _hasAudience(layer, isBaseLayer = false) {
        return !isBaseLayer && !VisageAudience.isEveryone(layer);
    }

    /** Effects can be played on this canvas again (see _canvasReady). */
    static canvasReady() {
        this._canvasReady = true;
    }

    /** The canvas is being torn down: stops every sound and forgets this client's own copies. */
    static clearCanvas() {
        this._canvasReady = false;
        this._localLayers.clear();
        this.stopAllAudio();
    }

    /**
     * Applies all visual and audio effects defined in a Visage Layer to a token.
     * Uses "Infinite Duration" strategy to avoid Persistence crashes on refresh.
     * @param {Token} token
     * @param {Object} layer
     * @param {boolean} isBaseLayer
     * @param {boolean} isRestore - If true, non-looping (one-shot) effects are skipped, and the
     *   effects are played on this client only (see restore).
     *
     * An overlay with an audience isn't played for everyone (see _startForAudience), and isn't
     * restored here (see restore).
     */
    static async apply(token, layer, isBaseLayer = false, isRestore = false, anticipatedState = null) {
        if (this._hasAudience(layer, isBaseLayer)) {
            if (!isRestore) await this._startForAudience(token, layer);
            return;
        }

        // 1. Clean Slate. A restore has already cleared this client's playback, and must not end
        // the layer's effects on other clients (remove ends them everywhere).
        if (!isRestore) await this.remove(token, layer.id, isBaseLayer);

        if (layer.disabled || !layer.changes?.effects?.length) return;

        this._playShared(token, layer, isBaseLayer, { loopsOnly: isRestore, onThisClientOnly: isRestore, anticipatedState });
    }

    /**
     * Plays the shared copies of a layer's looping effects, for a layer that has just been shown
     * to everyone again (see Visage.setAudience). One-shot effects aren't played again: the layer
     * was already applied, and only who sees it changed. Every client ends its own copies of the
     * layer as it follows its view, so nothing is ended here.
     * @param {Token} token
     * @param {Object} layer - The layer, now without an audience.
     * @param {Object} [anticipatedState] - The token's texture state with the layer shown to everyone.
     */
    static playShared(token, layer, anticipatedState = null) {
        if (this._hasAudience(layer) || layer.disabled || !layer.changes?.effects?.length) return;
        this._playShared(token, layer, false, { loopsOnly: true, anticipatedState });
    }

    /**
     * Plays a layer's effects through Sequencer and its sounds on this client, and (unless on this
     * client only) tells the other clients to play the layer's sounds.
     * @param {Token} token
     * @param {Object} layer
     * @param {boolean} isBaseLayer
     * @param {Object} options
     * @param {boolean} [options.loopsOnly=false] - Play only the looping effects.
     * @param {boolean} [options.onThisClientOnly=false] - Play on this client only (a restore).
     * @param {Object} [options.anticipatedState] - The token's texture state the effects line up with.
     * @private
     */
    static _playShared(token, layer, isBaseLayer, { loopsOnly = false, onThisClientOnly = false, anticipatedState = null } = {}) {
        const tag = this._tagFor(layer.id, isBaseLayer);

        // Which effects play, and the Zero Anchor offset
        const { visuals, audios, offsetMS } = this._layerPlayback(layer, loopsOnly);

        if (!anticipatedState) {
            const stack = VisageStack.read(token);
            const originalState = token.document?.getFlag("visage", "originalState") || {};
            anticipatedState = VisageComposer.resolveTextureState(stack, originalState);
        }

        if (VisageUtilities.hasSequencer) {
            this._playVisualEffects(token, visuals, tag, offsetMS, anticipatedState, { origin: layer.id, onThisClientOnly });
        }

        if (audios.length > 0) this._playAudioEffects(token, audios, tag, offsetMS);

        // The visual effects reach the other clients through Sequencer; their sounds don't
        if (!onThisClientOnly) VisageSocket.emit(MESSAGES.layerStarted, { tokenId: token.id, layer, isBaseLayer, loopsOnly });
    }

    /**
     * Applies an overlay with an audience: ends its earlier copies everywhere (shared and each
     * client's own), then tells every client to play its own copies if the layer is shown to it,
     * and does so here. Nothing is played for everyone.
     *
     * This runs before the layer is written, so each client works out its copies from its stack
     * with the layer added, and marks the layer pending until the write arrives (see _localLayers).
     * @param {Token} token
     * @param {Object} layer
     * @private
     */
    static async _startForAudience(token, layer) {
        await this.remove(token, layer.id, false);
        if (layer.disabled || !layer.changes?.effects?.length) return;

        VisageSocket.emit(MESSAGES.layerStarted, { tokenId: token.id, layer, isBaseLayer: false, loopsOnly: false });
        this._startLocalFor(token, layer, { loopsOnly: false });
    }

    /**
     * Which of a layer's effects play, and the "Zero Anchor" offset: a negative delay starts an
     * effect before the layer's change lands, so every delay is shifted by the most negative one.
     * @param {Object} layer
     * @param {boolean} loopsOnly - Only looping effects (a restore, or a change of who sees the
     *   layer: its one-shots have played).
     * @returns {{visuals: Object[], audios: Object[], offsetMS: number}}
     * @private
     */
    static _layerPlayback(layer, loopsOnly) {
        const effects = layer.changes?.effects || [];
        const isLooping = (e) => (e.loop ?? true) === true;

        let visuals = effects.filter((e) => e.type === "visual" && !e.disabled);
        let audios = effects.filter((e) => e.type === "audio" && !e.disabled);

        if (loopsOnly) {
            visuals = visuals.filter(isLooping);
            audios = audios.filter(isLooping);
        }

        const minDelaySeconds = Math.min(0, ...[...visuals, ...audios].map((e) => e.delay || 0));
        return { visuals, audios, offsetMS: Math.abs(minDelaySeconds) * 1000 };
    }

    /**
     * Builds and plays the visual Sequence for a layer using native timeouts.
     * @param {Object} options
     * @param {string} options.origin - The origin the effects are given: the layer's id for shared
     *   copies, the local tag for this client's own (see _localTagFor).
     * @param {boolean} [options.onThisClientOnly=false] - Play on this client only.
     * @param {string} [options.namePrefix] - What each effect's name starts with, before
     *   `|<effect id>`: the tag unless given.
     * @param {Function} [options.afterPlay] - Called once each effect's Sequence has been played.
     * @private
     */
    static _playVisualEffects(token, visuals, tag, offsetMS, anticipatedState, { origin, onThisClientOnly = false, namePrefix = tag, afterPlay = null }) {
        if (visuals.length === 0) return;

        const tokenId = typeof token === "string" ? token : token?.id;
        const visualKey = `${tokenId}-${tag}`;
        const activeTimeouts = [];
        this._activeVisualTimeouts.set(visualKey, activeTimeouts);

        for (const effect of visuals) {
            // An effect plays the file picked for it when its layer was applied (see
            // Visage._resolveEffectFile), so every client and every restore draws the same one
            const isRadius = VisageDataPaths.readsRadius(effect);
            const path = this._resolveEffectPath(effect.resolvedFile || effect.path);
            if (!path || typeof path !== "string") continue;

            // An effect sized by radius with no radius to draw isn't played (see _radiusDiameter)
            if (isRadius && this._radiusDiameter(effect) === null) continue;

            const isLoop = effect.loop ?? true;
            const trueDelayMS = (effect.delay || 0) * 1000 + offsetMS;
            const effectScale = effect.scale ?? 1;

            const effectName = `${namePrefix}|${effect.id}`;

            // A delayed radius effect takes its size when it starts, so a resize while it waits counts
            const pendingKey = `${tokenId}|${effect.id}`;
            if (isRadius && trueDelayMS > 0) this._pendingRadii.set(pendingKey, radiusValues(effect));

            const playTask = () => {
                if (token && !canvas.tokens.get(tokenId)) return;

                const waited = isRadius && trueDelayMS > 0 ? this._takePendingRadius(pendingKey) : null;
                const diameter = isRadius ? this._radiusDiameter(waited ?? effect) : null;
                if (isRadius && diameter === null) return;

                try {
                    const sequence = new Sequence();
                    const { anchorX, anchorY, scaleX, scaleY, mirrorX: flipX, mirrorY: flipY } = anticipatedState;
                    const bindRotation = effect.bindRotation ?? true;
                    // A radius is measured from the token's centre, so it doesn't follow the image
                    const bindToSprite = !isRadius && (effect.bindToSprite ?? true);

                    const tScaleX = Math.abs(scaleX ?? 1);
                    const tScaleY = Math.abs(scaleY ?? 1);

                    // 1. Local user offsets (Sequencer will natively flip these, so we pass them raw)
                    let userOffsetX = effect.offsetX ?? 0;
                    let userOffsetY = effect.offsetY ?? 0;

                    // 2. Global displacement (Pre-invert so Sequencer's native .mirrorX cancels out)
                    let globalOffsetX = 0;
                    let globalOffsetY = 0;

                    if (bindToSprite) {
                        globalOffsetX = (0.5 - anchorX) * tScaleX;
                        globalOffsetY = (0.5 - anchorY) * tScaleY;

                        if (flipX) globalOffsetX *= -1;
                        if (flipY) globalOffsetY *= -1;
                    }

                    const totalOffsetX = userOffsetX + globalOffsetX;
                    const totalOffsetY = userOffsetY + globalOffsetY;

                    const tWidth = anticipatedState?.width ?? token.document?.width ?? 1;
                    const tHeight = anticipatedState?.height ?? token.document?.height ?? 1;
                    const gridSize = canvas.grid?.size ?? 100;

                    const pixelOffsetX = totalOffsetX * tWidth * gridSize;
                    const pixelOffsetY = totalOffsetY * tHeight * gridSize;

                    const seqEffect = sequence
                        .effect()
                        .file(path)
                        .attachTo(token, {
                            bindRotation: bindRotation,
                        })
                        .anchor({ x: 0.5, y: 0.5 })
                        .mirrorX(flipX)
                        .mirrorY(flipY)
                        .opacity(effect.opacity ?? 1)
                        .spriteRotation(effect.rotation ?? 0)
                        .belowTokens(effect.zOrder === "below")
                        .name(effectName)
                        .origin(origin);

                    // A radius is a fixed distance on the scene, so the token's size and image scale
                    // don't change it; a scale is relative to the token
                    if (isRadius) seqEffect.size(diameter, { gridUnits: true });
                    else seqEffect.scaleToObject(effectScale, { considerTokenScale: true });

                    if (onThisClientOnly) this._playOnThisClientOnly(seqEffect);

                    if (effect.tint) {
                        seqEffect.tint(effect.tint);
                    }

                    if (pixelOffsetX !== 0 || pixelOffsetY !== 0) {
                        seqEffect.spriteOffset({ x: pixelOffsetX, y: pixelOffsetY });
                    }

                    if (effect.maskToToken) seqEffect.mask(token);

                    if (effect.fadeIn > 0) {
                        seqEffect.fadeIn(effect.fadeIn, { ease: effect.fadeEase || "linear" });
                    }

                    if (effect.scaleIn != null) {
                        seqEffect.scaleIn(effect.scaleIn, effect.scaleInDuration || 500, { ease: effect.scaleEase || "linear" });
                    }

                    if (isLoop) seqEffect.duration(31536000000);
                    else seqEffect.missed(false);

                    const playing = sequence.play();
                    if (afterPlay) Promise.resolve(playing).then(afterPlay, () => {});
                } catch (err) {
                    console.error("Visage | Visual Effect Error:", err);
                }
            };

            if (trueDelayMS > 0) {
                const tid = setTimeout(playTask, trueDelayMS);
                activeTimeouts.push(tid);
            } else {
                playTask();
            }
        }
    }

    /**
     * The width, in grid squares, Sequencer draws an effect sized by radius at: twice its radius
     * (in the scene's distance units, measured from the token's centre) divided by the scene's
     * distance per square, then divided by how far out its art reaches. Sequencer sizes the whole
     * frame, so art that only reaches halfway to the frame's edge (a fill of 0.5) needs a frame
     * twice as wide for its edge to land on the radius. Null when there is no radius to draw, so
     * the effect isn't played: an aura at an invented size would look real and mislead the table.
     *
     * The radius and the fill are the ones worked out when the layer was applied (see
     * Visage._resolveLayerEffects), so every client draws the same size. A copy of an effect
     * without them falls back to its typed radius, with its frame on the radius.
     * @param {Object} effect
     * @returns {number|null}
     * @private
     */
    static _radiusDiameter(effect) {
        const radius = effect.resolvedRadius !== undefined ? effect.resolvedRadius : VisageDataPaths.toNumber(effect.radius);
        const gridDistance = canvas.scene?.grid?.distance;
        if (!(radius > 0) || !(gridDistance > 0)) return null;
        const fill = effect.resolvedFill > 0 ? effect.resolvedFill : 1;
        return (2 * radius) / gridDistance / fill;
    }

    /**
     * The values a delayed radius effect waited with (see _pendingRadii), removing them, or null
     * when it has none (an effect that played straight away).
     * @param {string} key - `${tokenId}|${effectId}`.
     * @returns {Object|null}
     * @private
     */
    static _takePendingRadius(key) {
        const values = this._pendingRadii.get(key) ?? null;
        this._pendingRadii.delete(key);
        return values;
    }

    /**
     * Resizes the running copies of a layer's radius effects to new radii, on this client and
     * (unless told not to) every other, without ending and playing them again. Used when the
     * values a layer reads from game data change while it stays applied (see Visage.resizeLayer).
     *
     * Each client resizes the copies it may update, as refreshMatrix does for realigning (with
     * several GMs connected, a GM who isn't the active GM updates only its own: see
     * _actsOnOwnCopiesOnly). Sequencer rebuilds each updated copy from its new data on every client
     * that has it: the same file, with its intro (fade-in, scale-in) not played again, but the
     * art's loop starts again from its first frame, as for a realign.
     *
     * The values travel in the message rather than being read from the token's stack on the other
     * clients, because the message can arrive before the stack update does. A delayed effect still
     * waiting on this client gets the new values too (see _pendingRadii).
     *
     * This client's own copies of an overlay with an audience are resized too: a radius is a
     * distance on the scene, the same in every view.
     * @param {Token} token
     * @param {string} layerId
     * @param {Array<{id: string, resolvedRadius: number, resolvedFill: number|undefined}>} effects -
     *   The resized effects (see Visage.resizeLayer).
     * @param {Object} [options]
     * @param {boolean} [options.broadcast=true] - Also tell the other clients.
     */
    static resize(token, layerId, effects, { broadcast = true } = {}) {
        if (!VisageUtilities.hasSequencer || effects.length === 0) return;
        if (broadcast) VisageSocket.emit(MESSAGES.resized, { tokenId: token.id, layerId, effects });

        const byId = new Map(effects.map((effect) => [effect.id, effect]));
        for (const effect of effects) this._resizePending(token.id, effect);

        const running = [
            ...Sequencer.EffectManager.getEffects({ object: token, origin: layerId }).filter((effect) => effect.userCanUpdate !== false && this._mayActOn(effect)),
            ...Sequencer.EffectManager.getEffects({ object: token, origin: this._localTagFor(layerId) }),
        ];
        for (const seqEffect of running) {
            const effect = byId.get(effectIdOf(seqEffect));
            const diameter = effect ? this._radiusDiameter(effect) : null;
            if (diameter === null) continue;

            seqEffect.update({ size: { width: diameter, height: diameter, gridUnits: true } }).catch((err) => {
                console.debug("Visage | Could not resize an effect (it may have ended).", err);
            });
        }
    }

    /** Gives a delayed radius effect still waiting on this client its new radius. @private */
    static _resizePending(tokenId, { id, resolvedRadius }) {
        const pending = this._pendingRadii.get(`${tokenId}|${id}`);
        if (pending) pending.resolvedRadius = resolvedRadius;
    }

    /** Another client resized a layer's effects: this client resizes its own copies. @private */
    static _onResized({ tokenId, layerId, effects }) {
        const token = canvas.tokens.get(tokenId);
        if (token && Array.isArray(effects)) this.resize(token, layerId, effects, { broadcast: false });
    }

    /**
     * Restores a token's looping effects from its active stack, on this client only.
     *
     * Every client restores for itself: when its canvas is drawn (joining, changing scene,
     * refreshing) and when a token is created on its canvas. So a restore must not end or play
     * effects on other clients. Sequencer sends a normal play and end to every connected client,
     * so restoring with them would give every client that already shows a token's effects another
     * copy each time someone else's canvas loads. A restore therefore clears only this client's
     * pending effects and sounds, and plays its effects on this client only.
     *
     * It doesn't check for a copy already showing on this client. A restore only runs on a
     * freshly drawn canvas or a newly created token, where there is no live copy, and straight
     * after a redraw Sequencer still lists effects attached to the token's discarded sprite; a
     * check would mistake those for a live copy and skip the effect, which Sequencer then clears.
     *
     * Overlays with an audience are left to followView, which plays only the ones shown to this
     * client: the view is worked out again once the current task ends.
     * @param {Token} token
     */
    static async restore(token) {
        this._clearVisualTimeouts(token.id);
        this._revertAudio(token.id);
        this._localLayers.delete(token.id);

        const stack = VisageStack.read(token);
        const identityId = token.document.getFlag("visage", "identity");
        if (stack.some((layer) => layer.id !== identityId && this._hasAudience(layer))) VisageView.schedule();

        const baseLayer = stack.find((l) => l.id === identityId);
        if (baseLayer) {
            try {
                await this.apply(token, baseLayer, true, true);
            } catch (err) {
                console.warn("Visage | Restore Base Failed:", err);
            }
        }

        const masks = stack.filter((l) => l.id !== identityId && !this._hasAudience(l));
        for (const mask of masks) {
            try {
                await this.apply(token, mask, false, true);
            } catch (err) {
                console.warn("Visage | Restore Mask Failed:", err);
            }
        }
    }

    // ==========================================
    // THIS CLIENT'S OWN COPIES (LAYERS WITH AN AUDIENCE)
    // ==========================================

    /**
     * Keeps this client's own copies of overlays with an audience in step with its view: plays the
     * looping effects and sounds of each such layer now shown to the tokens its user is looking
     * through, ends those of each layer no longer shown (or switched off, removed, or shown to
     * everyone again), and realigns the ones still shown if the token's frame in this client's view
     * changed. Called after every recompute of the view (see VisageView.afterRecompute), which
     * follows control changes and every change to a token with layers that have an audience.
     * Safe to repeat: a layer already playing isn't played again.
     * @param {Object} view
     * @param {Set<string>} view.bearers - The viewed scene's tokens with layers that have an audience.
     */
    static followView({ bearers }) {
        if (!this._canvasReady) return;
        const ids = new Set([...bearers, ...this._localLayers.keys()]);
        for (const id of ids) {
            const token = canvas.tokens.get(id);
            if (token) this._followToken(token);
            else this._localLayers.delete(id);
        }
    }

    /**
     * Brings one token's own copies in step with this client's view (see followView).
     * @param {Token} token
     * @private
     */
    static _followToken(token) {
        const stack = VisageStack.read(token);
        const wanted = stack.filter((layer) => !layer.disabled && this._hasAudience(layer) && VisageView.isShown(token.document, layer));
        const wantedIds = new Set(wanted.map((layer) => layer.id));

        for (const [layerId, entry] of [...(this._localLayers.get(token.id) ?? [])]) {
            if (wantedIds.has(layerId)) continue;
            // Started by an apply whose write hasn't arrived yet
            if (entry.pending && !stack.some((layer) => layer.id === layerId)) continue;
            this._stopLocalHere(token, layerId);
        }
        if (wanted.length === 0) return;

        const frame = this._viewFrame(token, stack);
        const frameKey = this._frameKey(frame);
        for (const layer of wanted) {
            const entry = this._localLayers.get(token.id)?.get(layer.id);
            if (!entry) {
                this._playLocal(token, layer, { loopsOnly: true, frame });
                continue;
            }
            entry.pending = false;
            if (entry.frame !== frameKey) {
                entry.frame = frameKey;
                this._realignLocal(token, layer, frame);
            }
        }
    }

    /**
     * Plays this client's own copies of an overlay with an audience if the layer is shown here,
     * for an apply (here or on another client) that hasn't been written yet. The copies are placed
     * from this client's stack with the layer added, and the layer is marked pending.
     * @param {Token} token
     * @param {Object} layer
     * @param {Object} options
     * @param {boolean} options.loopsOnly - Only the looping effects.
     * @private
     */
    static _startLocalFor(token, layer, { loopsOnly }) {
        if (!this._canvasReady || !VisageView.isViewing(token.document)) return;
        if (!VisageView.isShown(token.document, layer)) return;
        this._playLocal(token, layer, { loopsOnly, pending: true, stack: withLayer(VisageStack.read(token), layer) });
    }

    /**
     * Plays this client's own copies of a layer's effects (on this client only) and its sounds,
     * placed from this client's view of the token, and records the layer as playing here. Any
     * copies of the layer already playing here are ended first.
     * @param {Token} token
     * @param {Object} layer
     * @param {Object} options
     * @param {boolean} options.loopsOnly - Only the looping effects.
     * @param {boolean} [options.pending=false] - The layer hasn't been written yet (see _localLayers).
     * @param {Object} [options.frame] - The token's frame in this client's view; worked out from
     *   `stack` (or the token's stack) when not given.
     * @param {Object[]} [options.stack]
     * @private
     */
    static _playLocal(token, layer, { loopsOnly, pending = false, frame = null, stack = null }) {
        this._stopLocalHere(token, layer.id);

        const tag = this._localTagFor(layer.id);
        frame ??= this._viewFrame(token, stack ?? VisageStack.read(token));

        const play = ++this._lastLocalPlay;
        let layers = this._localLayers.get(token.id);
        if (!layers) this._localLayers.set(token.id, (layers = new Map()));
        layers.set(layer.id, { frame: this._frameKey(frame), pending, play });

        const { visuals, audios, offsetMS } = this._layerPlayback(layer, loopsOnly);
        if (VisageUtilities.hasSequencer) {
            this._playVisualEffects(token, visuals, tag, offsetMS, frame, {
                origin: tag,
                onThisClientOnly: true,
                namePrefix: `${tag}~${play}`,
                afterPlay: () => this._endIfStale(token, layer.id, play),
            });
        }
        if (audios.length > 0) this._playAudioEffects(token, audios, tag, offsetMS);
    }

    /**
     * Ends this client's own copies of a layer's effects and stops its sounds, here only. The
     * copies are found and their ids taken before anything waits, so copies played straight after
     * (a stop and a start for the same layer can arrive together) aren't ended with them.
     * @param {Token|string} token
     * @param {string} layerId
     * @returns {Promise<void>}
     * @private
     */
    static async _stopLocalHere(token, layerId) {
        const tokenId = typeof token === "string" ? token : token?.id;
        if (!tokenId) return;
        const tag = this._localTagFor(layerId);

        this._cancelVisualTimeouts(tokenId, tag);
        this._stopLayerAudio(tokenId, tag);

        const layers = this._localLayers.get(tokenId);
        layers?.delete(layerId);
        if (layers?.size === 0) this._localLayers.delete(tokenId);

        const tokenOnCanvas = canvas.tokens.get(tokenId);
        if (!tokenOnCanvas || !VisageUtilities.hasSequencer) return;
        await this._endOwnCopies(Sequencer.EffectManager.getEffects({ object: tokenOnCanvas, origin: tag }));
    }

    /**
     * Ends this client's copies from one play of a layer if that play has been stopped (or
     * replaced) by the time they appear. Sequencer registers an effect a moment after it is
     * played, so a stop can come before the copies exist and miss them; this looks again a few
     * times over the next seconds (see STALE_CHECKS_MS). A play that is still current is left
     * alone, and nothing is looked up for it.
     * @param {Token} token
     * @param {string} layerId
     * @param {number} play
     * @private
     */
    static _endIfStale(token, layerId, play) {
        const tag = this._localTagFor(layerId);
        const prefix = `${tag}~${play}|`;
        for (const ms of STALE_CHECKS_MS) {
            setTimeout(() => {
                if (this._localLayers.get(token.id)?.get(layerId)?.play === play) return;
                const tokenOnCanvas = canvas.tokens?.get(token.id);
                if (!tokenOnCanvas) return;
                const copies = Sequencer.EffectManager.getEffects({ object: tokenOnCanvas, origin: tag });
                this._endOwnCopies(copies.filter((effect) => effect.data?.name?.startsWith(prefix)));
            }, ms);
        }
    }

    /**
     * Ends effects that only this client has (its own copies), by their ids.
     * @param {Object[]} effects - Sequencer CanvasEffects.
     * @private
     */
    static async _endOwnCopies(effects) {
        const ids = effects.map((effect) => effect.id);
        if (ids.length === 0) return;
        try {
            await Sequencer.EffectManager.endEffects({ effects: ids });
        } catch (err) {
            console.debug("Visage | Silently ignoring error ending this client's own effects.", err);
        }
    }

    /**
     * Realigns this client's own copies of a layer's effects to the token's frame in this
     * client's view.
     * @private
     */
    static _realignLocal(token, layer, frame) {
        if (!VisageUtilities.hasSequencer) return;
        const copies = Sequencer.EffectManager.getEffects({ object: token, origin: this._localTagFor(layer.id) });
        this._realign(token, copies, layer.changes?.effects ?? [], frame);
    }

    /**
     * The token's frame (texture anchors, scale and mirroring, and size) as this client shows it:
     * composed from the layers this client shows, not from the public stack.
     * @param {Token} token
     * @param {Object[]} stack
     * @returns {Object}
     * @private
     */
    static _viewFrame(token, stack) {
        const originalState = token.document?.getFlag("visage", "originalState") || {};
        const shown = VisageView.shownLayers(token.document, stack);
        return { ...VisageComposer.resolveTextureState(stack, originalState, shown), ...VisageComposer.resolveScale(stack, originalState) };
    }

    /** A frame as a string, to tell whether it changed. @private */
    static _frameKey({ anchorX, anchorY, scaleX, scaleY, mirrorX, mirrorY, width, height }) {
        return JSON.stringify([anchorX, anchorY, scaleX, scaleY, mirrorX, mirrorY, width, height]);
    }

    /**
     * Stops a layer's effects and sounds, on this client and (through Visage's socket channel)
     * every other.
     * @param {Token|string} token
     * @param {string} layerId
     * @param {boolean} [isBaseLayer=false]
     * @param {Object} [options]
     * @param {boolean} [options.broadcast=true] - Also tell the other clients. False when every
     *   client is stopping the layer for itself anyway.
     */
    static async remove(token, layerId, isBaseLayer = false, { broadcast = true } = {}) {
        const tokenId = typeof token === "string" ? token : token?.id;

        await this._stopLayerHere(token, layerId, isBaseLayer);
        if (broadcast && tokenId) VisageSocket.emit(MESSAGES.layerStopped, { tokenId, layerId, isBaseLayer });
    }

    /**
     * Ends the shared copies of an overlay's effects and its shared sounds, on this client and
     * every other, and leaves each client's own copies alone. Used when an overlay shown to
     * everyone is given an audience (see Visage.setAudience): each client then plays its own
     * copies as it follows its view, whichever arrives first.
     * @param {Token} token
     * @param {string} layerId
     */
    static async endShared(token, layerId) {
        await this._stopLayerHere(token, layerId, false, { sharedOnly: true });
        VisageSocket.emit(MESSAGES.layerStopped, { tokenId: token.id, layerId, isBaseLayer: false, sharedOnly: true });
    }

    /**
     * Stops a layer's effects and sounds on this client: cancels its delayed effects, ends the
     * copies of its visual effects this client may end (Sequencer passes those endings on to the
     * other clients), and stops its sounds. For an overlay, this client's own copies (see
     * _stopLocalHere) are stopped too, unless only the shared ones are asked for.
     * @param {Token|string} token
     * @param {string} layerId
     * @param {boolean} isBaseLayer
     * @param {Object} [options]
     * @param {boolean} [options.sharedOnly=false] - Leave this client's own copies alone.
     * @private
     */
    static async _stopLayerHere(token, layerId, isBaseLayer, { sharedOnly = false } = {}) {
        const tag = this._tagFor(layerId, isBaseLayer);
        const tokenId = typeof token === "string" ? token : token?.id;

        // Started first, so its copies are found before anything here waits
        const stoppingLocal = !isBaseLayer && !sharedOnly ? this._stopLocalHere(token, layerId) : null;

        if (tokenId) this._cancelVisualTimeouts(tokenId, tag);

        const tokenOnCanvas = token && canvas.tokens.get(tokenId);

        if (tokenOnCanvas && VisageUtilities.hasSequencer) {
            try {
                await this._endEffectsHere({
                    object: token,
                    name: `${tag}*`,
                });
            } catch (err) {
                console.debug(`Visage | Silently ignoring error during Sequencer effect removal for ${tag}.`, err);
            }
        }

        if (tokenId) this._stopLayerAudio(tokenId, tag);
        await stoppingLocal;
    }

    /**
     * Cancels this client's delayed effects for one layer of a token that haven't started yet.
     * @param {string} tokenId
     * @param {string} tag
     * @private
     */
    static _cancelVisualTimeouts(tokenId, tag) {
        const visualKey = `${tokenId}-${tag}`;
        if (!this._activeVisualTimeouts.has(visualKey)) return;
        this._activeVisualTimeouts.get(visualKey).forEach(clearTimeout);
        this._activeVisualTimeouts.delete(visualKey);
    }

    /**
     * Stops this client's sounds for one layer of a token, fading out the ones that fade.
     * @private
     */
    static _stopLayerAudio(tokenId, tag) {
        const soundKey = `${tokenId}-${tag}`;
        if (this._activeSounds.has(soundKey)) {
            const instances = this._activeSounds.get(soundKey);
            instances.forEach((item) => {
                if (item.isTimeout) {
                    clearTimeout(item.id);
                } else if (item.isPromise) {
                    item.playResult.then((s) => {
                        if (s && typeof s.stop === "function") {
                            s.volume = 0;
                            s.stop();
                        }
                    });
                } else if (item && typeof item.stop === "function") {
                    const fadeOut = item.visageFadeOut || 0;
                    if (fadeOut > 0 && item.playing) {
                        this._fadeAudio(item, item.volume, 0, fadeOut).then(() => item.stop());
                    } else {
                        item.volume = 0;
                        item.stop();
                    }
                }
            });
            this._activeSounds.delete(soundKey);
        }
    }

    /**
     * Stops all of a token's Visage effects and sounds, on this client and (through Visage's
     * socket channel) every other.
     *
     * Effects are ended through Sequencer, which also removes any it stored. Visage never edits a
     * token's `flags.sequencer` itself: Sequencer 4 keeps stored effects in its own journal (its
     * 4.0.0 migration moved effects stored on tokens there and deleted the token flag), so
     * anything left under that flag belongs to another module and isn't Visage's to remove.
     * @param {Token|string} tokenOrId
     * @param {Object} [options]
     * @param {boolean} [options.broadcast=true] - Also tell the other clients. False when every
     *   client is clearing the token for itself anyway (for example when it's deleted).
     */
    static async revert(tokenOrId, { broadcast = true } = {}) {
        const token = typeof tokenOrId === "string" ? canvas.tokens.get(tokenOrId) : tokenOrId;
        const tokenId = typeof tokenOrId === "string" ? tokenOrId : tokenOrId?.id;

        this._localLayers.delete(tokenId);
        if (VisageUtilities.hasSequencer) {
            await this._revertVisuals(token);
        }
        this._revertAudio(tokenId);

        if (broadcast && tokenId) VisageSocket.emit(MESSAGES.allStopped, { tokenId });
    }

    // ==========================================
    // MESSAGES FROM OTHER CLIENTS
    // ==========================================

    /**
     * Another client started a layer. Its visual effects arrive through Sequencer; this client
     * plays the layer's sounds itself (any it was still playing for the layer are stopped first).
     * For an overlay with an audience, nothing arrives through Sequencer: this client plays its
     * own copies of the effects and sounds if the layer is shown here (see _startLocalFor).
     * @private
     */
    static _onLayerStarted({ tokenId, layer, isBaseLayer, loopsOnly }) {
        const token = canvas.tokens.get(tokenId);
        if (!token || !layer) return;

        if (this._hasAudience(layer, isBaseLayer)) {
            this._stopLocalHere(token, layer.id);
            if (!layer.disabled) this._startLocalFor(token, layer, { loopsOnly: loopsOnly === true });
            return;
        }

        const tag = this._tagFor(layer.id, isBaseLayer);
        this._stopLayerAudio(tokenId, tag);
        if (layer.disabled) return;

        const { audios, offsetMS } = this._layerPlayback(layer, loopsOnly === true);
        if (audios.length > 0) this._playAudioEffects(token, audios, tag, offsetMS);
    }

    /** Another client stopped a layer: this client stops its part (see _stopLayerHere). @private */
    static async _onLayerStopped({ tokenId, layerId, isBaseLayer, sharedOnly }) {
        await this._stopLayerHere(canvas.tokens.get(tokenId) ?? tokenId, layerId, isBaseLayer, { sharedOnly: sharedOnly === true });
    }

    /**
     * Another client stopped all of a token's effects: this client ends the copies it may end and
     * stops its sounds.
     * @private
     */
    static async _onAllStopped({ tokenId }) {
        this._localLayers.delete(tokenId);
        const token = canvas.tokens.get(tokenId);
        if (token && VisageUtilities.hasSequencer) await this._revertVisuals(token);
        this._revertAudio(tokenId);
    }

    /** Another client realigned a layer's effects: this client realigns its own copies. @private */
    static _onRealigned({ tokenId, layerId, anticipatedState }) {
        const token = canvas.tokens.get(tokenId);
        if (token && anticipatedState) this.refreshMatrix(token, layerId, anticipatedState, { broadcast: false });
    }

    static async _revertVisuals(token) {
        if (!token) return;
        const tokenId = token.id;

        this._clearVisualTimeouts(tokenId);
        this._localLayers.delete(tokenId);

        if (!canvas.tokens.get(tokenId)) return;

        try {
            // This client's own copies, found before anything here waits (see _stopLocalHere)
            const ownCopies = Sequencer.EffectManager.getEffects({ object: token }).filter((e) => e.data?.name?.startsWith(LOCAL_TAG_PREFIX));
            const endingOwn = this._endOwnCopies(ownCopies);

            await this._endEffectsHere({ object: token, name: `${BASE_TAG}*` });
            const effects = Sequencer.EffectManager.getEffects({ object: token });
            const targets = effects.filter((e) => e.data.name?.startsWith(MASK_TAG_PREFIX));

            for (const effect of targets) {
                await this._endEffectsHere({ object: token, name: effect.data.name });
            }
            await endingOwn;
        } catch (err) {
            console.debug("Visage | Silently ignoring error during full Sequencer revert.", err);
        }
    }

    /**
     * Whether this client ends and realigns only the copies of Visage's effects that it created.
     *
     * Every client ends and realigns the copies it may act on, and Sequencer passes each change on
     * to the other clients. A GM may act on anyone's copies, so with several GMs connected each
     * would act on every copy and Sequencer would pass every change on once per GM. So only the
     * active GM acts on other users' copies (which also covers copies whose creator has left), and
     * any other GM acts only on its own, as a player does. Players don't need this: Sequencer's
     * own permissions already limit them to their copies.
     * @returns {boolean}
     * @private
     */
    static _actsOnOwnCopiesOnly() {
        const activeGM = game.users.activeGM;
        return game.user.isGM && Boolean(activeGM) && !activeGM.isSelf;
    }

    /**
     * Whether this client should end or realign a copy of an effect (see _actsOnOwnCopiesOnly).
     * @param {Object} effect - A Sequencer CanvasEffect.
     * @returns {boolean}
     * @private
     */
    static _mayActOn(effect) {
        return !this._actsOnOwnCopiesOnly() || effect.data?.creatorUserId === game.user.id;
    }

    /**
     * Ends the effects matching a Sequencer filter that this client should end. Every copy of a
     * Visage effect has the same name, whoever created it, so a GM who isn't the active GM can't
     * end only its own copies by name: it ends them by their ids.
     * @param {Object} filter - A filter for Sequencer's EffectManager (object, name).
     * @private
     */
    static async _endEffectsHere(filter) {
        if (!this._actsOnOwnCopiesOnly()) {
            await Sequencer.EffectManager.endEffects(filter);
            return;
        }

        const ownIds = Sequencer.EffectManager.getEffects(filter)
            .filter((effect) => this._mayActOn(effect))
            .map((effect) => effect.id);
        if (ownIds.length > 0) await Sequencer.EffectManager.endEffects({ effects: ownIds });
    }

    /**
     * Cancels this client's delayed effects that haven't started yet for a token, on every layer.
     * @param {string} tokenId
     * @private
     */
    static _clearVisualTimeouts(tokenId) {
        for (const [key, timeouts] of this._activeVisualTimeouts) {
            if (key.startsWith(`${tokenId}-`)) {
                timeouts.forEach(clearTimeout);
                this._activeVisualTimeouts.delete(key);
            }
        }
        for (const key of this._pendingRadii.keys()) {
            if (key.startsWith(`${tokenId}|`)) this._pendingRadii.delete(key);
        }
    }

    /**
     * Limits an effect to this client. Sequencer's `locally()` does this directly; `forUsers()`
     * with only the current user does the same where `locally()` isn't available.
     * @private
     */
    static _playOnThisClientOnly(seqEffect) {
        if (typeof seqEffect.locally === "function") seqEffect.locally();
        else seqEffect.forUsers([game.user.id]);
    }

    static _stopAudioInstance(soundOrPromise) {
        // A sound waiting for its delay, or still loading, is held in a wrapper (see _playAudioEffects)
        if (soundOrPromise?.isTimeout) return clearTimeout(soundOrPromise.id);
        if (soundOrPromise?.isPromise) soundOrPromise = soundOrPromise.playResult;
        if (soundOrPromise instanceof Promise) {
            soundOrPromise.then((s) => {
                if (s && typeof s.stop === "function") {
                    s.volume = 0;
                    s.stop();
                }
            });
        } else if (soundOrPromise && typeof soundOrPromise.stop === "function") {
            soundOrPromise.volume = 0;
            soundOrPromise.stop();
        }
    }

    static _revertAudio(tokenId) {
        if (!tokenId) return;
        for (const [key, instances] of this._activeSounds) {
            if (key.startsWith(`${tokenId}-`)) {
                for (const soundOrPromise of instances) {
                    this._stopAudioInstance(soundOrPromise);
                }
                this._activeSounds.delete(key);
            }
        }
    }

    static stopAllAudio() {
        for (const instances of this._activeSounds.values()) {
            instances.forEach((soundOrPromise) => {
                this._stopAudioInstance(soundOrPromise);
            });
        }
        this._activeSounds.clear();
    }

    static _fadeAudio(sound, startVol, endVol, durationMS) {
        return new Promise((resolve) => {
            if (!sound || durationMS <= 0) {
                if (sound) sound.volume = endVol;
                return resolve();
            }
            let startTime = Date.now();
            const interval = setInterval(() => {
                const elapsed = Date.now() - startTime;
                let progress = elapsed / durationMS;
                if (progress >= 1) {
                    progress = 1;
                    clearInterval(interval);
                }
                sound.volume = startVol + (endVol - startVol) * progress;
                if (progress === 1) resolve();
            }, 20);
        });
    }

    static _playAudioEffects(token, audios, tag, offsetMS = 0) {
        const tokenId = typeof token === "string" ? token : token?.id;
        if (!tokenId) return;
        if (!this._userCanHear(typeof token === "string" ? canvas.tokens.get(token) : token)) return;

        const soundKey = `${tokenId}-${tag}`;
        const activeInstances = [];
        this._activeSounds.set(soundKey, activeInstances);

        audios.forEach((effect) => {
            // The file picked when the layer was applied (see Visage._resolveEffectFile), so every
            // client hears the same one
            const path = this._resolveEffectPath(effect.resolvedFile || effect.path);
            if (!path || typeof path !== "string") return;

            const isLoop = effect.loop ?? true;
            const targetVol = Number.isFinite(effect.opacity) ? effect.opacity : 0.8;
            const trueDelayMS = (effect.delay || 0) * 1000 + offsetMS;
            const fadeInMS = effect.fadeIn || 0;
            const fadeOutMS = effect.fadeOut || 0;

            const playTask = () => {
                const playResult = foundry.audio.AudioHelper.play(
                    {
                        src: path,
                        volume: fadeInMS > 0 ? 0 : targetVol,
                        loop: isLoop,
                    },
                    false,
                );

                const handleSoundLoad = (sound) => {
                    const currentInstances = this._activeSounds.get(soundKey);
                    if (!currentInstances || currentInstances !== activeInstances) {
                        if (sound) {
                            try {
                                sound.volume = 0;
                                sound.stop();
                            } catch (err) {
                                console.debug("Visage | Silently ignoring error stopping orphaned audio instance.", err);
                            }
                        }
                        return null;
                    }

                    if (sound) {
                        sound.visageFadeOut = fadeOutMS;
                        const idx = this._findAudioInstanceIndex(currentInstances, playResult);
                        if (idx > -1) currentInstances[idx] = sound;
                        if (fadeInMS > 0) this._fadeAudio(sound, 0, targetVol, fadeInMS);
                        if (!isLoop) {
                            sound.addEventListener("end", this._removeFinishedAudio.bind(this, soundKey, sound));
                        }
                    }
                    return sound;
                };

                if (playResult instanceof Promise) {
                    activeInstances.push({ isPromise: true, playResult });
                    playResult.then(handleSoundLoad);
                } else {
                    activeInstances.push(playResult);
                    handleSoundLoad(playResult);
                }
            };

            if (trueDelayMS > 0) {
                const tid = setTimeout(playTask, trueDelayMS);
                activeInstances.push({ isTimeout: true, id: tid });
            } else {
                playTask();
            }
        });
    }

    /**
     * Whether this client's user hears a token's sounds: a GM always does; a player only if the
     * token isn't hidden from players. A sound that starts while its token is hidden stays silent
     * for players after the token is revealed, until their canvas next loads.
     * @private
     */
    static _userCanHear(token) {
        return game.user.isGM || !token?.document?.hidden;
    }

    static _findAudioInstanceIndex(instances, playResult) {
        for (let i = 0; i < instances.length; i++) {
            if (instances[i] === playResult || instances[i].playResult === playResult) return i;
        }
        return -1;
    }

    static _removeFinishedAudio(soundKey, sound) {
        const latestInstances = this._activeSounds.get(soundKey);
        if (latestInstances) {
            const sIdx = latestInstances.indexOf(sound);
            if (sIdx > -1) latestInstances.splice(sIdx, 1);
        }
    }

    static _resolveEffectPath(rawPath) {
        if (!rawPath) return null;
        if (rawPath.includes("/")) return rawPath;

        if (!VisageUtilities.hasSequencer) {
            console.warn(`Visage | Audio/Visual key "${rawPath}" cannot be resolved because Sequencer is disabled.`);
            return null;
        }

        const entry = this._resolveSequencerRecursively(rawPath);
        if (entry) {
            const file = this._extractFileFromEntry(entry);
            if (file) return file;
        }
        console.warn(`Visage | Sequencer Database Key not found: "${rawPath}".`);
        return null;
    }

    static _extractFileFromEntry(entry) {
        let file = Array.isArray(entry) ? entry[Math.floor(Math.random() * entry.length)] : entry.file;
        if (Array.isArray(file)) {
            file = file[Math.floor(Math.random() * file.length)];
        }
        if (file && typeof file === "object" && file.file) {
            file = file.file;
        }
        return typeof file === "string" ? file : null;
    }

    static _resolveSequencerRecursively(path, depth = 0) {
        if (depth > 10) return null;
        if (Sequencer.Database.entryExists(path)) {
            const entry = Sequencer.Database.getEntry(path);
            if (Array.isArray(entry) || entry.file) return entry;
        }
        try {
            const children = Sequencer.Database.getEntriesUnder(path);
            if (children && children.length > 0) {
                const randomKey = children[Math.floor(Math.random() * children.length)];
                return this._resolveSequencerRecursively(randomKey, depth + 1);
            }
        } catch (err) {
            console.debug(`Visage | Sequencer path "${path}" has no children or failed to resolve.`, err);
        }
        return null;
    }

    /**
     * Realigns a layer's visual effects to the token's new texture frame (anchor, scale and
     * mirroring), on this client and (through Visage's socket channel) every other. Each client
     * updates only the copies it may update (with several GMs connected, a GM who isn't the active
     * GM updates only its own: see _actsOnOwnCopiesOnly); Sequencer passes those updates on to the
     * others.
     * @param {Token} token
     * @param {string} layerId
     * @param {Object} anticipatedState - The token's texture state once its change lands.
     * @param {Object} [options]
     * @param {boolean} [options.broadcast=true] - Also tell the other clients.
     */
    static refreshMatrix(token, layerId, anticipatedState, { broadcast = true } = {}) {
        if (!VisageUtilities.hasSequencer) return;
        if (broadcast) VisageSocket.emit(MESSAGES.realigned, { tokenId: token.id, layerId, anticipatedState });

        const currentStack = VisageStack.read(token);
        const layer = currentStack.find((l) => l.id === layerId);
        const visuals = layer?.changes?.effects || [];

        const activeEffects = Sequencer.EffectManager.getEffects({ object: token, origin: layerId }).filter((effect) => effect.userCanUpdate !== false && this._mayActOn(effect));
        this._realign(token, activeEffects, visuals, anticipatedState);
    }

    /**
     * Moves running copies of a layer's effects to a texture frame (anchor, scale and mirroring),
     * as they were placed when played (see _playVisualEffects).
     * @param {Token} token
     * @param {Object[]} activeEffects - The Sequencer CanvasEffects to move.
     * @param {Object[]} visuals - The layer's effects, for each copy's own settings.
     * @param {Object} anticipatedState - The frame.
     * @private
     */
    static _realign(token, activeEffects, visuals, anticipatedState) {
        const { anchorX, anchorY, scaleX, scaleY, mirrorX: flipX, mirrorY: flipY, width, height } = anticipatedState;
        const tWidth = width ?? token.document?.width ?? 1;
        const tHeight = height ?? token.document?.height ?? 1;
        const tScaleX = Math.abs(scaleX ?? 1);
        const tScaleY = Math.abs(scaleY ?? 1);
        const gridSize = canvas.grid?.size ?? 100;

        for (const effect of activeEffects) {
            const effectId = effectIdOf(effect);
            const visageEffect = visuals.find((v) => v.id === effectId);
            // As when the effect was played: a radius effect stays centred on the token, and its
            // size (a scene distance) is left alone
            const bindToSprite = !VisageDataPaths.readsRadius(visageEffect) && (visageEffect?.bindToSprite ?? true);

            let userOffsetX = visageEffect?.offsetX ?? 0;
            let userOffsetY = visageEffect?.offsetY ?? 0;

            let globalOffsetX = 0;
            let globalOffsetY = 0;

            if (bindToSprite) {
                globalOffsetX = (0.5 - anchorX) * tScaleX;
                globalOffsetY = (0.5 - anchorY) * tScaleY;

                if (flipX) globalOffsetX *= -1;
                if (flipY) globalOffsetY *= -1;
            }

            const totalOffsetX = userOffsetX + globalOffsetX;
            const totalOffsetY = userOffsetY + globalOffsetY;

            const pixelOffsetX = totalOffsetX * tWidth * gridSize;
            const pixelOffsetY = totalOffsetY * tHeight * gridSize;

            effect.update({
                anchor: { x: 0.5, y: 0.5 },
                mirrorX: flipX,
                mirrorY: flipY,
                spriteOffset: { x: pixelOffsetX, y: pixelOffsetY },
            });
        }
    }
}

/**
 * The Visage effect id a Sequencer effect was played for. Visage names each effect
 * `${tag}|${effectId}` (see _playVisualEffects).
 * @param {Object} seqEffect - A Sequencer CanvasEffect.
 * @returns {string|null}
 */
function effectIdOf(seqEffect) {
    const nameParts = (seqEffect.data?.name || seqEffect.name || "").split("|");
    return nameParts.length === 2 ? nameParts[1] : null;
}

/**
 * A stack with an overlay added on top, or put in place of the layer with its id.
 * @param {Object[]} stack
 * @param {Object} layer
 * @returns {Object[]}
 */
function withLayer(stack, layer) {
    const index = stack.findIndex((l) => l.id === layer.id);
    if (index === -1) return [...stack, layer];
    return stack.map((l, i) => (i === index ? layer : l));
}

/** The fields of a radius effect that decide its size (see VisageSequencer._radiusDiameter), copied. */
function radiusValues({ resolvedRadius, resolvedFill, radius }) {
    return { resolvedRadius, resolvedFill, radius };
}
