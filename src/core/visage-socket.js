/**
 * @file Visage's socket channel, which lets the connected clients keep each other in step.
 * @module visage
 */

import { MODULE_ID } from "./visage-constants.js";

/** Foundry gives each module with `"socket": true` in its manifest one channel, named after the module. */
const CHANNEL = `module.${MODULE_ID}`;

/**
 * Sends and receives Visage's messages between connected clients.
 *
 * A message has a type, which picks the function that handles it, and the id of the scene the
 * sender was viewing. A client ignores messages about a scene it isn't viewing: everything sent
 * here is about tokens on the sender's canvas, and a client can only act on tokens on its own.
 *
 * Foundry doesn't deliver a client's own messages back to it, so the sender always does its own
 * part directly and sends a message for the other clients.
 */
export class VisageSocket {
    /** @type {Map<string, (message: Object) => (void|Promise<void>)>} */
    static _handlers = new Map();

    static _listening = false;

    /** Starts listening on Visage's channel. Safe to call more than once. */
    static initialize() {
        if (this._listening || !game.socket) return;
        game.socket.on(CHANNEL, (message) => this._receive(message));
        this._listening = true;
    }

    /**
     * Registers the function that handles one type of message.
     * @param {string} type
     * @param {(message: Object) => (void|Promise<void>)} handler
     */
    static on(type, handler) {
        this._handlers.set(type, handler);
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
     * @private
     */
    static _receive(message) {
        const handler = this._handlers.get(message?.type);
        if (!handler) return;
        if (!canvas.ready || message.sceneId !== canvas.scene?.id) return;

        Promise.resolve()
            .then(() => handler(message))
            .catch((err) => console.error(`Visage | Failed to handle the "${message.type}" message.`, err));
    }
}
