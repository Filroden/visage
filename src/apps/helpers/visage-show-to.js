import { MODULE_ID } from "../../core/visage-constants.js";
import { VisageAudience } from "../../core/visage-audience.js";

/**
 * The Show to popover: who sees an overlay. Used by the Selector HUD and the library in three ways:
 * - `bar`: the apply bar's audience, used for every overlay the user applies while the window is
 *   open;
 * - `tile`: one Visage or layer, from a right-click, with its own Apply;
 * - `notice`: a short message beside a tile that can't have an audience (an identity, say).
 *
 * The popover is placed in the document body, so it isn't cut off by the HUD's edges, and is
 * re-rendered from its state on each change, keeping the token list's scroll and the focus. Only
 * the latest render is shown: a change made while another render is still building (targeting
 * one token fires `targetToken` twice) replaces it. The side it opens on is chosen once, from the
 * taller token list layout, so switching between Everyone, Only and Except doesn't move it.
 * It never decides what is allowed: the API refuses what it can't do, with its own message.
 */
export class VisageShowTo {
    static TEMPLATE = "modules/visage/templates/parts/visage-show-to.hbs";

    /** Space kept between the popover, its anchor and the edges of the screen, in pixels. */
    static MARGIN = 8;

    /**
     * @param {Object} options
     * @param {() => Token[]} options.getTokens - The tokens wearing, or about to wear, the layer.
     *   The list of tokens to choose from is their scene's, or the viewed scene's when there are
     *   none yet (the apply bar, before any token is selected).
     * @param {() => void} [options.onClose] - Called whenever the popover closes.
     */
    constructor({ getTokens, onClose } = {}) {
        this.getTokens = getTokens;
        this.onClose = onClose;
        this.element = null;
        this.state = null;
        this._onOutside = this._onOutside.bind(this);
        this._targetHook = null;

        /** Counts renders, so one that finishes after a newer one has started is dropped. */
        this._renderCount = 0;
    }

    /** Whether the popover is open. */
    get isOpen() {
        return !!this.element;
    }

    /**
     * Opens the popover for an audience.
     * @param {Object} options
     * @param {Element} options.anchor - The element it opens beside.
     * @param {"bar"|"tile"} options.mode
     * @param {Object|null} options.audience - The audience to start from (null for everyone).
     * @param {string} options.title - The Visage's name, or the apply bar's label.
     * @param {string} [options.themeClass] - The mode's hue (local or global).
     * @param {Object} [options.changes] - The Visage's changes, for the Shown and Left out lines.
     * @param {(audience: Object|null) => void} options.onConfirm - Called with the audience chosen.
     */
    async open({ anchor, mode, audience, title, themeClass, changes, onConfirm }) {
        this.close();
        const normal = VisageAudience.normalise(audience);
        const isList = normal && normal.kind !== VisageAudience.KINDS.REGION;
        this.state = {
            mode,
            title,
            themeClass: themeClass ?? "visage-theme-local",
            changes: changes ?? null,
            onConfirm,
            anchorRect: anchor.getBoundingClientRect(),
            anchor,
            kind: isList ? normal.kind : "everyone",
            tokens: new Set(isList ? normal.tokens : []),
        };
        await this._render({ focusFirst: true });
    }

    /**
     * Opens a short notice beside an element.
     * @param {Object} options
     * @param {Element} options.anchor
     * @param {string} options.text
     * @param {string} [options.themeClass]
     */
    async notice({ anchor, text, themeClass }) {
        this.close();
        this.state = {
            mode: "notice",
            text,
            themeClass: themeClass ?? "visage-theme-local",
            anchorRect: anchor.getBoundingClientRect(),
            anchor,
        };
        await this._render({ focusFirst: true });
    }

    /** Closes the popover, returning the focus to its anchor if it was inside the popover. */
    close() {
        this._renderCount++;
        if (!this.element) {
            this.state = null;
            return;
        }
        const hadFocus = this.element.contains(document.activeElement);
        document.removeEventListener("pointerdown", this._onOutside, true);
        if (this._targetHook !== null) Hooks.off("targetToken", this._targetHook);
        this._targetHook = null;
        this.element.remove();
        this.element = null;
        const anchor = this.state?.anchor;
        this.state = null;
        if (hadFocus && anchor?.isConnected) anchor.focus();
        this.onClose?.();
    }

    /** The audience the popover holds: null for everyone, otherwise `{ kind, tokens }`. */
    get audience() {
        if (!this.state || this.state.kind === "everyone") return null;
        // A token deleted since the audience was set can't be ticked off, so it is left out
        const scene = this._scene();
        const tokens = [...this.state.tokens].filter((id) => !scene || scene.tokens.has(id));
        return VisageAudience.normalise({ kind: this.state.kind, tokens });
    }

    /**
     * A short label for an audience, as the apply bar and the tile tooltip show it.
     * @param {Object|null} audience
     * @returns {string}
     */
    static label(audience) {
        const normal = VisageAudience.normalise(audience);
        if (!normal) return game.i18n.localize("VISAGE.ShowTo.Everyone");
        if (normal.kind === VisageAudience.KINDS.REGION) return game.i18n.localize("VISAGE.ShowTo.Region");
        const count = normal.tokens.length;
        if (normal.kind === VisageAudience.KINDS.ONLY) {
            if (count === 0) return game.i18n.localize("VISAGE.ShowTo.Nobody");
            return game.i18n.format(count === 1 ? "VISAGE.ShowTo.OnlyOne" : "VISAGE.ShowTo.OnlyMany", { count });
        }
        return game.i18n.format(count === 1 ? "VISAGE.ShowTo.ExceptOne" : "VISAGE.ShowTo.ExceptMany", { count });
    }

    /**
     * The names of what a Visage shows to an audience and what it leaves out, as text.
     * @param {Object} changes
     * @returns {{shown: string, leftOut: string}}
     */
    static summary(changes) {
        const { shown, leftOut } = VisageAudience.split(changes);
        const names = (groups) => groups.map((group) => game.i18n.localize(`VISAGE.Audience.Group.${group}`)).join(", ");
        return { shown: names(shown), leftOut: names(leftOut) };
    }

    /**
     * Whether this user may choose who sees an overlay: a GM always may, a player unless the GM
     * has turned audiences off for players.
     * @returns {boolean}
     */
    static mayChoose() {
        return game.user.isGM || game.settings.get(MODULE_ID, "playerAudiences");
    }

    /**
     * A Visage's own region rule, or null.
     * @param {Object} visage - A Visage (or its presentation context).
     * @returns {{kind: string, region: string|null}|null}
     */
    static regionRule(visage) {
        const rule = VisageAudience.normalise(visage?.audience);
        return rule?.kind === VisageAudience.KINDS.REGION ? rule : null;
    }

    /**
     * Why Show to can't open for a Visage or layer, as a notice, or null when it can.
     * @param {Object} subject
     * @param {string} subject.mode - "identity" or "overlay".
     * @param {Object} [subject.audience] - Its own rule, or the layer's audience.
     * @param {Object} subject.changes
     * @param {boolean} [subject.isIdentity] - A layer that is the token's identity.
     * @returns {string|null}
     */
    static refusal({ mode, audience, changes, isIdentity = false }) {
        if (isIdentity || mode !== "overlay") return game.i18n.localize("VISAGE.ShowTo.IdentityNotice");
        const region = VisageShowTo.regionRule({ audience });
        if (region) return VisageShowTo.regionText(region);
        if (!VisageShowTo.mayChoose()) return game.i18n.localize("VISAGE.ShowTo.PlayersOff");
        if (!VisageAudience.canShow(changes)) {
            const { leftOut } = VisageShowTo.summary(changes);
            return leftOut ? game.i18n.format("VISAGE.ShowTo.NothingToShow", { list: leftOut }) : game.i18n.localize("VISAGE.ShowTo.NothingAtAll");
        }
        return null;
    }

    /** Who a region rule shows a layer to, as a sentence. */
    static regionText(rule) {
        return rule.region ? game.i18n.format("VISAGE.ShowTo.RegionNamed", { region: rule.region }) : game.i18n.localize("VISAGE.ShowTo.RegionAny");
    }

    // ----------------------------------------------------------------------

    /**
     * Builds the popover from its state and places it, keeping the list's scroll and the focus.
     * @param {{focusFirst?: boolean}} [options]
     * @private
     */
    async _render({ focusFirst = false } = {}) {
        const state = this.state;
        if (!state) return;
        const ticket = ++this._renderCount;

        const html = await foundry.applications.handlebars.renderTemplate(VisageShowTo.TEMPLATE, this._context());
        const placement = state.placement ?? (await this._choosePlacement(state));
        if (this.state !== state || ticket !== this._renderCount) return;
        state.placement = placement;

        // Read these from what's on screen now, after the await, so the newest render wins
        const previous = this.element;
        const scrollTop = previous?.querySelector(".visage-show-to-list")?.scrollTop ?? 0;
        const focusKey = previous?.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;

        const element = VisageShowTo._build(html, state.themeClass);
        if (previous) previous.replaceWith(element);
        else document.body.append(element);
        this.element = element;
        this._bind(element);
        this._place(element, placement);

        const list = element.querySelector(".visage-show-to-list");
        if (list) list.scrollTop = scrollTop;

        const focusTarget = (focusKey && element.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`)) || (focusFirst ? element.querySelector("[data-focus-key]") : null);
        focusTarget?.focus();

        if (!previous) {
            document.addEventListener("pointerdown", this._onOutside, true);
            if (state.mode !== "notice") this._targetHook = Hooks.on("targetToken", (user) => user.isSelf && this._render());
        }
    }

    /**
     * The popover's element from its rendered HTML, in the mode's hue.
     * @param {string} html
     * @param {string} themeClass
     * @returns {HTMLElement}
     * @private
     */
    static _build(html, themeClass) {
        const template = document.createElement("template");
        template.innerHTML = html.trim();
        const element = template.content.firstElementChild;
        element.classList.add(themeClass);
        return element;
    }

    /**
     * Chooses the side the popover opens on, once: below its anchor if its tallest layout (with
     * the token list) fits there, otherwise above if it fits there, otherwise on the side with
     * more room, where the list scrolls.
     * @param {Object} state
     * @returns {Promise<{above: boolean, maxHeight: number}>}
     * @private
     */
    async _choosePlacement(state) {
        const margin = VisageShowTo.MARGIN;
        const rect = state.anchorRect;
        const below = window.innerHeight - rect.bottom - margin * 1.5;
        const above = rect.top - margin * 1.5;

        let height;
        if (state.mode === "notice") {
            height = 0;
        } else {
            const tallest = { ...this._context(), isList: true, tokens: this._tokens(), summary: state.changes ? VisageShowTo.summary(state.changes) : null };
            tallest.hasLeftOut = !!tallest.summary?.leftOut;
            const html = await foundry.applications.handlebars.renderTemplate(VisageShowTo.TEMPLATE, tallest);
            const probe = VisageShowTo._build(html, state.themeClass);
            probe.style.visibility = "hidden";
            probe.style.top = "0";
            probe.style.left = "0";
            document.body.append(probe);
            height = probe.getBoundingClientRect().height;
            probe.remove();
        }

        if (height <= below) return { above: false, maxHeight: below };
        if (height <= above) return { above: true, maxHeight: above };
        return above > below ? { above: true, maxHeight: above } : { above: false, maxHeight: below };
    }

    /** @private */
    _context() {
        const state = this.state;
        if (state.mode === "notice") return { isNotice: true, text: state.text };

        const { ONLY, EXCEPT } = VisageAudience.KINDS;
        const kinds = [
            { kind: "everyone", label: game.i18n.localize("VISAGE.ShowTo.Everyone") },
            { kind: ONLY, label: game.i18n.localize("VISAGE.ShowTo.Only") },
            { kind: EXCEPT, label: game.i18n.localize("VISAGE.ShowTo.Except") },
        ].map((entry) => ({ ...entry, active: entry.kind === state.kind }));

        const isList = state.kind !== "everyone";
        const tokens = isList ? this._tokens() : [];
        const summary = isList && state.changes ? VisageShowTo.summary(state.changes) : null;

        return {
            isNotice: false,
            isBar: state.mode === "bar",
            title: state.title,
            kinds,
            isList,
            tokens,
            targetCount: this._targetIds().length,
            summary,
            hasLeftOut: !!summary?.leftOut,
            confirmLabel: game.i18n.localize(state.mode === "bar" ? "VISAGE.ShowTo.Done" : "VISAGE.ShowTo.Apply"),
        };
    }

    /**
     * The tokens on the scene of the token wearing the layer that this user can pick: every token
     * for a GM; for a player, only the tokens they can see now (sight and detection modes). Ticked
     * and targeted tokens come first, then the rest by name.
     * @private
     */
    _tokens() {
        const bearers = this.getTokens().filter(Boolean);
        const scene = this._scene();
        if (!scene) return [];
        const bearerIds = new Set(bearers.map((token) => token.id));
        const bearerBadge = game.i18n.localize(bearers.length === 1 ? "VISAGE.ShowTo.ThisToken" : "VISAGE.ShowTo.WearingIt");
        const targets = new Set(this._targetIds());
        const chosen = this.state.tokens;
        const lang = game.i18n.lang;

        return this._listed(scene)
            .map((token) => {
                const src = token.document.texture?.src ?? "";
                return {
                    id: token.id,
                    name: token.document.name || token.name || "",
                    src,
                    isVideo: foundry.helpers.media.VideoHelper.hasVideoExtension(src),
                    checked: chosen.has(token.id),
                    targeted: targets.has(token.id),
                    bearerBadge: bearerIds.has(token.id) ? bearerBadge : null,
                    owner: VisageShowTo._ownerLabel(token.document),
                };
            })
            .sort((a, b) => Number(b.checked) - Number(a.checked) || Number(b.targeted) - Number(a.targeted) || a.name.localeCompare(b.name, lang));
    }

    /** The scene whose tokens can be chosen: the bearers', or the viewed scene. @private */
    _scene() {
        return this.getTokens().find(Boolean)?.document.parent ?? canvas.scene ?? null;
    }

    /** This user's targeted tokens on the bearer's scene. @private */
    _targetIds() {
        const scene = this._scene();
        return [...game.user.targets].filter((token) => token.document.parent === scene).map((token) => token.id);
    }

    /**
     * Who owns a token, as a short badge: "You", a player's name (with "+n" for more), or "GM".
     * @param {TokenDocument} tokenDoc
     * @returns {string}
     * @private
     */
    static _ownerLabel(tokenDoc) {
        const owners = game.users.filter((user) => !user.isGM && tokenDoc.testUserPermission(user, "OWNER"));
        if (owners.some((user) => user.isSelf)) return game.i18n.localize("VISAGE.ShowTo.You");
        if (owners.length === 0) return game.i18n.localize("VISAGE.ShowTo.GM");
        return owners.length === 1 ? owners[0].name : `${owners[0].name} +${owners.length - 1}`;
    }

    /** @private */
    _bind(element) {
        element.addEventListener("click", (event) => {
            if (element !== this.element || !this.state) return;
            const control = event.target.closest("[data-show-to]");
            if (!control || !element.contains(control)) return;
            const action = control.dataset.showTo;
            if (action === "kind") this._setKind(control.dataset.kind);
            else if (action === "targets") this._useTargets();
            else if (action === "confirm") this._confirm();
            else if (action === "close") this.close();
        });
        element.addEventListener("change", (event) => {
            if (element !== this.element || !this.state) return;
            const box = event.target.closest("input[data-token-id]");
            if (!box) return;
            if (box.checked) this.state.tokens.add(box.dataset.tokenId);
            else this.state.tokens.delete(box.dataset.tokenId);
            this._render();
        });
        element.addEventListener("keydown", (event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            this.close();
        });
    }

    /** @private */
    _setKind(kind) {
        if (kind === this.state.kind) return;
        this.state.kind = kind;
        this._render();
    }

    /**
     * The scene's tokens this user can choose from: every token for a GM, and for a player the
     * tokens they can see now.
     * @param {Scene} scene
     * @returns {Token[]}
     * @private
     */
    _listed(scene) {
        return canvas.tokens.placeables.filter((token) => token.document.parent === scene && (game.user.isGM || token.isVisible));
    }

    /**
     * Replaces the ticked tokens with this user's targets. Tokens in the audience that a player
     * can't see now aren't in their list, so they are kept rather than dropped unseen.
     * @private
     */
    _useTargets() {
        const scene = this._scene();
        const listed = new Set(scene ? this._listed(scene).map((token) => token.id) : []);
        const unseen = [...this.state.tokens].filter((id) => !listed.has(id) && scene?.tokens.has(id));
        this.state.tokens = new Set([...unseen, ...this._targetIds()]);
        this._render();
    }

    /** @private */
    _confirm() {
        if (!this.state) return;
        const { onConfirm } = this.state;
        const audience = this.audience;
        this.close();
        onConfirm?.(audience);
    }

    /** Closes the popover on a pointerdown outside it and its anchor. @private */
    _onOutside(event) {
        if (!this.element) return;
        if (this.element.contains(event.target)) return;
        if (this.state?.anchor?.contains(event.target)) return;
        this.close();
    }

    /**
     * Places the popover on the side chosen when it opened, lined up with the anchor's end edge
     * and kept on screen. Above its anchor, it's held by its bottom edge, so it grows upwards.
     * @param {HTMLElement} element
     * @param {{above: boolean, maxHeight: number}} placement
     * @private
     */
    _place(element, placement) {
        const margin = VisageShowTo.MARGIN;
        const rect = this.state.anchorRect;
        element.style.maxHeight = `${Math.max(0, Math.round(placement.maxHeight))}px`;
        if (placement.above) {
            element.style.top = "auto";
            element.style.bottom = `${Math.round(window.innerHeight - rect.top + margin / 2)}px`;
        } else {
            element.style.bottom = "auto";
            element.style.top = `${Math.round(rect.bottom + margin / 2)}px`;
        }
        const { width } = element.getBoundingClientRect();
        const isRtl = getComputedStyle(element).direction === "rtl";
        const preferred = isRtl ? rect.left : rect.right - width;
        const left = Math.min(Math.max(margin, preferred), window.innerWidth - width - margin);
        element.style.left = `${Math.round(left)}px`;
    }
}
