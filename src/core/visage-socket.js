/**
 * @file Visage's socket channel, which lets the connected clients keep each other in step.
 * @module visage
 */

import { MODULE_ID } from "./visage-constants.js";

/** Foundry gives each module with `"socket": true` in its manifest one channel, named after the module. */
const CHANNEL = `module.${MODULE_ID}`;

/** A relayed message arrives as two arguments: the message, then the sender's user id. */
const RELAYED_ARGUMENTS = 2;

/**
 * Sends and receives Visage's messages between connected clients.
 *
 * A message has a type, which picks the function that handles it, and the id of the scene the
 * sender was viewing. By default a client ignores messages about a scene it isn't viewing: most
 * messages are about tokens on the sender's canvas, and a client can only act on tokens on its
 * own. A type registered with `anyScene` (the stack writer's requests and replies, which work on
 * token documents rather than the canvas) is handled whatever scene the client is viewing.
 *
 * Each handler is also given the sender's user id, as Foundry's server reports it. The server
 * passes on only the message a client sends and adds the sender's id after it, so the id can't be
 * forged by the sender (unlike anything inside the message).
 *
 * Foundry doesn't deliver a client's own messages back to it, so the sender always does its own
 * part directly and sends a message for the other clients.
 */
export class VisageSocket {
    /** @type {Map<string, {handler: (message: Object, senderId: string) => (void|Promise<void>), anyScene: boolean}>} */
    static _handlers = new Map();

    static _listening = false;

    /** Starts listening on Visage's channel. Safe to call more than once. */
    static initialize() {
        if (this._listening || !game.socket) return;
        game.socket.on(CHANNEL, (...args) => this._receive(args));
        this._listening = true;
    }

    /**
     * Registers the function that handles one type of message.
     * @param {string} type
     * @param {(message: Object, senderId: string) => (void|Promise<void>)} handler
     * @param {Object} [options]
     * @param {boolean} [options.anyScene=false] - Handle the message whatever scene this client is
     *   viewing (and when its canvas isn't ready).
     */
    static on(type, handler, { anyScene = false } = {}) {
        this._handlers.set(type, { handler, anyScene });
    }

    /**
     * Sends a message to every other connected client.
     * @param {string} type
     * @param {Object} payload - Plain data, sent as it is.
     */
    static emit(type, payload) {
        if (!game.socket) return;
        game.socket.emit(CHANNEL, { ...payload, type, sceneId: canvas.scene?.id ?? null });
    }

    /**
     * Passes a message to its handler. A failing handler is logged rather than thrown, so one bad
     * message can't stop the channel.
     * @param {Array} args - What the listener received: the message, then the sender's user id.
     *   Anything else isn't a message Foundry relayed from a client, so it is ignored.
     * @private
     */
    static _receive(args) {
        if (args.length !== RELAYED_ARGUMENTS) return;
        const [message, senderId] = args;

        const entry = this._handlers.get(message?.type);
        if (!entry) return;
        if (!entry.anyScene && !this._isAboutThisScene(message)) return;

        Promise.resolve()
            .then(() => entry.handler(message, senderId))
            .catch((err) => console.error(`Visage | Failed to handle the "${message.type}" message.`, err));
    }

    /** Whether a message is about the scene this client is viewing (and has drawn). @private */
    static _isAboutThisScene(message) {
        return canvas.ready && message.sceneId === canvas.scene?.id;
    }
}
