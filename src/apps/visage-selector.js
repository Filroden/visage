import { Visage } from "../core/visage.js";
import { VisageGallery } from "./visage-gallery.js";
import { VisageData } from "../data/visage-data.js";
import { VisageUtilities } from "../utils/visage-utilities.js";
import { VisageStackController } from "./helpers/visage-stack-controller.js";
import { MODULE_ID, DATA_NAMESPACE } from "../core/visage-constants.js";
import { VisageStack } from "../core/visage-stack.js";
import { VisageAudience } from "../core/visage-audience.js";
import { VisageShowTo } from "./helpers/visage-show-to.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

/**
 * The transient "HUD" application for quick Visage selection.
 * Designed to appear next to the token, allow a quick selection, and then disappear.
 * Handles auto-dismissal when clicking outside the window.
 */
export class VisageSelector extends HandlebarsApplicationMixin(ApplicationV2) {
    /**
     * @param {Object} options - Application options.
     * @param {string} options.actorId - The ID of the target actor.
     * @param {string} options.tokenId - The ID of the target token.
     * @param {string} [options.sceneId] - The ID of the scene (if unlinked).
     * @param {string} [options.toggleSelector] - CSS selector for elements whose clicks don't close the Selector.
     */
    constructor(options = {}) {
        // Apply distinct CSS classes based on the mode
        if (options.isWindowMode) {
            options.classes = ["visage", "visage-selector-window"];
        } else {
            options.classes = ["visage", "visage-selector-app", "borderless"];
        }

        super(options);

        this.actorId = options.actorId;
        this.tokenId = options.tokenId;
        this.sceneId = options.sceneId;
        this.uiPosition = options.uiPosition;
        this.toggleSelector = options.toggleSelector || VisageSelector.DEFAULT_TOGGLE_SELECTOR;
        this.isWindowMode = options.isWindowMode || false;
        this.showPublic = options.showPublic ?? VisageSelector.showPublic ?? true;

        /** The open tab: "apply" or "stack" (On this token). Kept across renders and pinning. */
        this.tab = options.tab === "stack" ? "stack" : "apply";

        /** The Apply tab's search text. Kept across renders and pinning. */
        this.search = options.search ?? "";

        /**
         * The apply bar's audience: who sees each overlay applied while the HUD is open (null for
         * everyone). Kept when pinning; forgotten when the HUD closes.
         */
        this.barAudience = VisageAudience.normalise(options.barAudience);

        /** The Visages on the Apply tab, by key, for the right-click and the apply bar. */
        this._visages = new Map();

        this._showTo = new VisageShowTo({ getToken: () => canvas.tokens.get(this.tokenId) });

        this._activeHooks = [];
    }

    static DEFAULT_OPTIONS = {
        tag: "div",
        id: "visage-selector",
        window: { frame: false, positioned: false, controls: [] },
        actions: {
            selectVisage: VisageSelector.prototype._onSelectVisage,
            openConfig: VisageSelector.prototype._onOpenConfig,
            revertGlobal: VisageSelector.prototype._onRevertGlobal,
            removeLayer: VisageSelector.prototype._onRemoveLayer,
            toggleVisibility: VisageSelector.prototype._onToggleLayerVisibility,
            toggleGlobal: VisageSelector.prototype._onToggleGlobal,
            togglePin: VisageSelector.prototype._onTogglePin,
            applyAutoImage: VisageSelector.prototype._onApplyAutoImage,
            toggleAutomation: VisageSelector.prototype._onToggleAutomation,
            switchTab: VisageSelector.prototype._onSwitchTab,
            openShowTo: VisageSelector.prototype._onOpenShowTo,
            editAudience: VisageSelector.prototype._onEditAudience,
        },
    };

    static PARTS = {
        form: {
            template: "modules/visage/templates/visage-selector.hbs",
            scrollable: [".visage-selector-grid-wrapper", ".visage-hud-stack-scroll"],
        },
    };

    /** Width of the frameless Selector in rem, matching `.visage-selector-app` in visage.css. */
    static WIDTH_REM = 33;

    /** Space left between the Selector and the element it opens beside, in pixels. */
    static ANCHOR_GAP = 32;

    /** With less space than this below the anchor (in pixels), the Selector grows upwards instead. */
    static MIN_SPACE_BELOW = 500;

    /** Space kept between the floating Selector and the edge of the screen it grows towards, in pixels. */
    static SCREEN_MARGIN = 16;

    /** The floating Selector is never made shorter than this to fit the screen, in pixels. */
    static MIN_HEIGHT = 240;

    /** Where the Selector opens when given no position or anchor: this fraction of the viewport's height from the top. */
    static DEFAULT_TOP_RATIO = 0.1;

    /** Clicks inside elements matching this never count as clicks outside the Selector (the token HUD's Visage button). */
    static DEFAULT_TOGGLE_SELECTOR = ".visage-button";

    /**
     * The application id of the Selector for a token. One id per token means every way of opening
     * it (the token HUD, the API) finds and toggles the same Selector.
     * @param {string} actorId
     * @param {string} tokenId
     * @returns {string}
     */
    static getId(actorId, tokenId) {
        return `visage-selector-${actorId}-${tokenId}`;
    }

    /**
     * Whether the current user may use Visage on a token. Players are refused while GM-only mode is
     * on, and anyone who can't update the token is refused. A token without an actor still passes,
     * so the token HUD can show its button and explain why the Selector can't open.
     * @param {TokenDocument} tokenDoc
     * @returns {boolean}
     */
    static isPermitted(tokenDoc) {
        if (!tokenDoc) return false;
        if (!game.user.isGM && game.settings.get(MODULE_ID, "gmOnlyMode")) return false;
        return tokenDoc.canUserModify(game.user, "update");
    }

    /**
     * Whether the Selector can open for a token: it is on the viewed scene, has an actor, and the
     * user is permitted. Lets other modules hide their own Visage button without copying these rules.
     * @param {Token|TokenDocument|string} tokenOrId - A token, its document, or a token id on the viewed scene.
     * @returns {boolean}
     */
    static canOpen(tokenOrId) {
        const token = this._resolveToken(tokenOrId);
        return !!token?.actor && this.isPermitted(token.document);
    }

    /**
     * Opens the Selector for a token, or toggles it when it's already open: a floating Selector
     * closes, and a pinned one (a window) is brought to the front instead.
     *
     * Placement, in order of preference:
     * - `position`: viewport edges in pixels, the same shape as `uiPosition` (one of `left`/`right`
     *   and one of `top`/`bottom`). A missing axis falls back to the default placement.
     * - `anchor`: an element or rect to open beside, with the same side and direction choice as the token HUD.
     * - otherwise centred horizontally, near the top of the viewport.
     *
     * @param {Token|TokenDocument|string} tokenOrId - A token, its document, or a token id on the viewed scene.
     * @param {Object} [options]
     * @param {{left?: number, right?: number, top?: number, bottom?: number}} [options.position]
     * @param {Element|DOMRect} [options.anchor]
     * @param {string} [options.toggleSelector] - CSS selector for the caller's own button. Clicks inside
     *   it don't close the Selector on pointerdown, so the button's click can toggle it instead.
     * @returns {VisageSelector|null} The Selector that is open afterwards, or null when it was closed or refused.
     */
    static open(tokenOrId, { position, anchor, toggleSelector } = {}) {
        const token = this._resolveToken(tokenOrId);
        if (!token || !this.isPermitted(token.document)) return null;

        if (!token.actor) {
            ui.notifications.warn(game.i18n.localize("VISAGE.Warnings.OrphanedToken"));
            return null;
        }

        const id = this.getId(token.actor.id, token.id);
        const existing = foundry.applications.instances.get(id);
        if (existing) return this._toggleExisting(existing);

        const selector = new VisageSelector({
            actorId: token.actor.id,
            tokenId: token.id,
            sceneId: token.document.parent.id,
            id,
            uiPosition: this._resolvePosition(position, anchor),
            toggleSelector: this._toggleSelectorFor(toggleSelector),
        });
        selector.render(true);
        return selector;
    }

    /**
     * Works out where to open beside an anchor. Horizontally, the Selector opens to the left of the
     * anchor when it fits there, and otherwise to the right of `farRight`. Vertically, it grows down
     * from the anchor's top, or up from its bottom when there isn't enough space below.
     * @param {{left: number, top: number, right: number, bottom: number}} anchorRect - Viewport pixels.
     * @param {number} [farRight] - The edge to open to the right of. The token HUD passes its right
     *   column, so the Selector clears the whole HUD rather than just the button.
     * @returns {{left?: number, right?: number, top?: number, bottom?: number}}
     */
    static positionBeside(anchorRect, farRight = anchorRect.right) {
        const gap = this.ANCHOR_GAP;
        const viewportHeight = window.innerHeight;
        const position = {};

        if (anchorRect.left > this._widthInPixels() + gap) {
            position.right = window.innerWidth - anchorRect.left + gap;
        } else {
            position.left = farRight + gap;
        }

        if (viewportHeight - anchorRect.top < this.MIN_SPACE_BELOW) {
            position.bottom = viewportHeight - anchorRect.bottom;
        } else {
            position.top = anchorRect.top;
        }

        return position;
    }

    /**
     * Resolves a token on the viewed scene. The Selector reads its token from the canvas, so a token
     * on another scene can't be opened.
     * @param {Token|TokenDocument|string} tokenOrId
     * @returns {Token|null}
     */
    static _resolveToken(tokenOrId) {
        if (typeof tokenOrId === "string") return canvas.tokens?.get(tokenOrId) ?? null;
        const tokenDoc = tokenOrId instanceof foundry.abstract.Document ? tokenOrId : tokenOrId?.document;
        if (!tokenDoc || tokenDoc.parent !== canvas.scene) return null;
        return tokenDoc.object ?? null;
    }

    /**
     * Toggles a Selector that is already open. A pinned Selector stays open, because it's a window the
     * user chose to keep.
     * @param {VisageSelector} existing
     * @returns {VisageSelector|null}
     */
    static _toggleExisting(existing) {
        if (existing.isWindowMode) {
            existing.bringToFront();
            return existing;
        }
        existing.close();
        return null;
    }

    /**
     * @param {Object} [position]
     * @param {Element|DOMRect} [anchor]
     * @returns {{left?: number, right?: number, top?: number, bottom?: number}}
     */
    static _resolvePosition(position, anchor) {
        const edges = this._finiteEdges(position);
        const hasHorizontal = edges.left !== undefined || edges.right !== undefined;
        const hasVertical = edges.top !== undefined || edges.bottom !== undefined;

        if (!hasHorizontal && !hasVertical) {
            const anchorRect = this._anchorRect(anchor);
            return anchorRect ? this.positionBeside(anchorRect) : this._defaultPosition();
        }

        const fallback = this._defaultPosition();
        if (!hasHorizontal) edges.left = fallback.left;
        if (!hasVertical) edges.top = fallback.top;
        return edges;
    }

    /**
     * Copies the edges that are finite numbers. Reads each edge by name, so a DOMRect (whose edges
     * are getters) works as well as a plain object.
     * @param {Object} [source]
     * @returns {{left?: number, right?: number, top?: number, bottom?: number}}
     */
    static _finiteEdges(source) {
        const edges = {};
        for (const edge of ["left", "right", "top", "bottom"]) {
            const value = source?.[edge];
            if (Number.isFinite(value)) edges[edge] = value;
        }
        return edges;
    }

    /**
     * @param {Element|DOMRect} [anchor]
     * @returns {{left: number, top: number, right: number, bottom: number}|null} Null unless all four edges are known.
     */
    static _anchorRect(anchor) {
        if (anchor instanceof Element) return anchor.getBoundingClientRect();
        const edges = this._finiteEdges(anchor);
        return Object.keys(edges).length === 4 ? edges : null;
    }

    static _defaultPosition() {
        return {
            left: Math.max(0, Math.round((window.innerWidth - this._widthInPixels()) / 2)),
            top: Math.round(window.innerHeight * this.DEFAULT_TOP_RATIO),
        };
    }

    /**
     * The Selector's width in pixels. It's sized in rem, so it grows with Foundry's font scale and
     * has to be measured against the root font size rather than assumed.
     * @returns {number}
     */
    static _widthInPixels() {
        const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
        return this.WIDTH_REM * rootFontSize;
    }

    /**
     * Combines the token HUD's button with a caller's own selector, so clicks on either toggle the
     * Selector rather than closing it on pointerdown. An invalid selector is ignored, because it would
     * otherwise throw on every click on the page.
     * @param {string} [extra]
     * @returns {string}
     */
    static _toggleSelectorFor(extra) {
        if (typeof extra !== "string" || !extra.trim()) return this.DEFAULT_TOGGLE_SELECTOR;
        const combined = `${this.DEFAULT_TOGGLE_SELECTOR}, ${extra}`;
        try {
            document.querySelector(combined);
            return combined;
        } catch {
            console.warn(`${MODULE_ID} | Ignoring an invalid toggleSelector: ${extra}`);
            return this.DEFAULT_TOGGLE_SELECTOR;
        }
    }

    /**
     * Prepares the data context for the HUD.
     * Fetches Local Visages AND Public Global Visages.
     */
    async _prepareContext(_options) {
        // 1. Resolve Entities (Start from Token)
        const token = canvas.tokens.get(this.tokenId);
        if (!token?.actor) return { identities: [], overlays: [] };

        const currentFormKey = token.document.getFlag(DATA_NAMESPACE, "identity") || "default";

        // =======================================================
        // PART A: THE DEFAULT IDENTITY
        // =======================================================

        const defaultRaw = VisageData.getDefaultAsVisage(token.document);
        const defaultForm = await VisageData.buildPresentationContext(defaultRaw, { isActive: currentFormKey === "default" });
        defaultForm.key = "default";
        defaultForm.searchText = VisageSelector._searchText(defaultForm);
        defaultForm.themeClass = "visage-theme-local"; // Default is always Gold/Local

        // =======================================================
        // PART B: FETCH STORED ITEMS
        // =======================================================

        // We use the API to get all available items.
        // Note: For GMs, this returns ALL globals (Private & Public).
        let allVisages = Visage.getAvailable(this.tokenId);

        // FILTER 0: Remove Soft-Deleted Items
        allVisages = allVisages.filter((v) => !v.deleted);

        // FILTER 1: Strict "HUD" Visibility Rule
        // Private items are reserved for the Global Library (GM view).
        allVisages = allVisages.filter((v) => {
            if (v.type === "global") {
                // Must be public to show in HUD
                return v.public === true;
            }
            return true; // Keep locals
        });

        // FILTER 2: User Toggle (Show/Hide Public Globals)
        if (!this.showPublic) {
            allVisages = allVisages.filter((v) => v.type !== "global");
        }

        // Process stored items for display
        const processedItems = await Promise.all(
            allVisages.map(async (v) => {
                const isGlobal = v.type === "global";

                // Convert to presentation format using the new data layer factory
                const presentational = await VisageData.buildPresentationContext(v, { isActive: v.id === currentFormKey });

                presentational.key = v.id;
                presentational.searchText = VisageSelector._searchText(presentational);

                // Apply Theme Class (Blue for Global, Gold for Local)
                presentational.themeClass = isGlobal ? "visage-theme-global" : "visage-theme-local";

                return presentational;
            }),
        );

        // Sort Alphabetically
        processedItems.sort((a, b) => a.label.localeCompare(b.label));

        // =======================================================
        // PART C: MERGE & SPLIT
        // =======================================================

        // Identity List: Start with Default, then append stored identities
        const identities = [defaultForm, ...processedItems.filter((v) => v.mode === "identity")];

        // If a global identity is currently active but isn't in the identities list
        // (e.g., it's a private GM Visage or the player hid public globals),
        // fetch it and inject it so the player knows why their token is changed.
        if (currentFormKey !== "default" && !identities.some((i) => i.isActive)) {
            const localDict = VisageData.getLocalDictionary(token.actor);
            const isLocal = !!localDict[currentFormKey];
            const source = VisageData.getVisage(currentFormKey, token.actor);

            if (source) {
                let isHidden = false;

                if (!game.user.isGM) {
                    if (!isLocal && !source.public) isHidden = true;
                    if (isLocal && source.playerVisibility === "hidden") isHidden = true;
                }

                if (isHidden) {
                    identities.splice(1, 0, {
                        key: currentFormKey,
                        label: game.i18n.localize("VISAGE.Selector.HiddenIdentity"),
                        themeClass: !isLocal ? "visage-theme-global" : "visage-theme-local",
                        isActive: true,
                        isEnforced: true,
                        img: "icons/svg/mystery-man.svg",
                    });
                } else {
                    const p = await VisageData.buildPresentationContext(source, {
                        isActive: true,
                        isGlobal: !isLocal,
                    });
                    p.key = currentFormKey;
                    p.searchText = VisageSelector._searchText(p);
                    p.themeClass = !isLocal ? "visage-theme-global" : "visage-theme-local";
                    p.isEnforced = false; // Locked visages are NOT enforced in the HUD
                    identities.splice(1, 0, p);
                }
            }
        }

        // Overlay List: Just stored overlays
        const overlays = processedItems.filter((v) => v.mode === "overlay");

        // =======================================================
        // PART D: ACTIVE STACK (Sidebar)
        // =======================================================
        const activeStack = VisageStack.read(token);
        const localDict = VisageData.getLocalDictionary(token.actor);
        const stackRow = (layer) => this._stackRow(token, layer, localDict);

        // Overlays, top of the stack (highest priority) first; the identity has its own row
        const overlayRows = activeStack
            .filter((layer) => layer.id !== currentFormKey)
            .map(stackRow)
            .reverse();
        const identityLayer = currentFormKey === "default" ? null : activeStack.find((layer) => layer.id === currentFormKey);
        const identityRow = identityLayer ? stackRow(identityLayer) : null;

        const tokenName = token.document.name || token.name || "";
        const ownLook = {
            label: game.i18n.format("VISAGE.HUD.OwnLook", { name: tokenName }),
            icon: defaultForm.resolvedPath || token.document.texture?.src || "icons/svg/mystery-man.svg",
            isVideo: !!defaultForm.isVideo,
        };

        // --- Auto-Mapped Images ---
        let autoImages = [];
        const autoDir = game.settings.get("visage", "autoImageDirectory");
        const cache = game.settings.get("visage", "autoImageCache") || [];

        if (autoDir && cache.length > 0) {
            const tokenName = token.name || token.document.name || "";
            if (tokenName) {
                // 1. Escape special characters so "(Huge)" doesn't break the Regex engine!
                const escapedName = tokenName.trim().replaceAll(/[.+^${}()|[\]\\]/g, String.raw`\$&`);

                // 2. Transform spaces to generic separators
                const flexiblePattern = escapedName.replaceAll(/\s+/g, String.raw`[_\-\s]+`);

                // 3. STRICT BOUNDARY MATCH
                const exactRegex = new RegExp(String.raw`(^|[_\-\s])${flexiblePattern}([_\-\s\.]|$)`, "i");

                autoImages = cache
                    .filter((f) => f.startsWith(autoDir) && exactRegex.test(f.split("/").pop()))
                    .map((path) => {
                        const filename = path.split("/").pop();
                        const nameWithoutExt = filename.substring(0, filename.lastIndexOf("."));
                        // Determine if the file is a video based on common Foundry video extensions
                        const isVideo = path.match(/\.(webm|mp4|m4v)$/i) !== null;

                        return { path: path, name: nameWithoutExt, isVideo: isVideo };
                    });
            }
        }

        this._visages = new Map([...identities, ...overlays].filter((v) => !v.isEnforced).map((v) => [v.key, v]));

        const mayChoose = VisageSelector._mayChooseAudience();
        const applyBar = {
            show: overlays.length > 0,
            label: VisageShowTo.label(this.barAudience),
            isSet: this.barAudience !== null,
            disabled: !mayChoose,
            tooltip: mayChoose ? game.i18n.localize("VISAGE.ShowTo.BarTooltip") : game.i18n.localize("VISAGE.ShowTo.PlayersOff"),
        };

        return {
            identities,
            overlays,
            applyBar,
            stack: { overlays: overlayRows, identity: identityRow, ownLook },
            stackCount: overlayRows.length + (identityRow ? 1 : 0),
            tokenName,
            tab: this.tab,
            search: this.search,
            tokenId: this.tokenId,
            isGM: game.user.isGM,
            showPublic: this.showPublic,
            isWindowMode: this.isWindowMode,
            autoImages: autoImages,
        };
    }

    /**
     * A row on the On this token tab. A layer whose Visage is hidden from this user (a private
     * global Visage, or a local one set to hidden, for a player) is shown without its name or
     * art, and can't be moved, hidden or removed.
     * @param {Token} token
     * @param {Object} layer - A layer from the token's stack.
     * @param {Object} localDict - The actor's local Visages, by id.
     * @returns {Object}
     * @private
     */
    _stackRow(token, layer, localDict) {
        const isLocal = !!localDict[layer.id];
        const source = VisageData.getVisage(layer.id, token.actor);

        let isHidden = false;
        if (!game.user.isGM && source) {
            if (!isLocal && !source.public) isHidden = true;
            if (isLocal && source.playerVisibility === "hidden") isHidden = true;
        }

        const isIdentity = layer.mode === "identity";
        const icon = isHidden ? "icons/svg/mystery-man.svg" : layer.changes?.img || layer.changes?.texture?.src || "icons/svg/aura.svg";
        const hiddenLabel = isIdentity ? "VISAGE.Selector.HiddenIdentity" : "VISAGE.Selector.HiddenOverlay";
        return {
            id: layer.id,
            label: isHidden ? game.i18n.localize(hiddenLabel) : layer.label,
            icon,
            isVideo: foundry.helpers.media.VideoHelper.hasVideoExtension(icon),
            themeClass: isLocal ? "visage-theme-local" : "visage-theme-global",
            disabled: layer.disabled,
            isEnforced: isHidden,
            audience: isHidden ? null : VisageSelector._audienceLabel(token, VisageAudience.normalise(layer.audience), layer.changes),
        };
    }

    /**
     * The label under a stack row's name saying who sees the layer, and its tooltip, which also
     * names what an audience leaves out for everyone. Null for a layer everyone sees. A GM is
     * told every token (any no longer on the scene are counted). A player is only told the names
     * of tokens they can see now, and nothing about the rest, so a label can't hint at a token
     * out of their view; when they can see none of them, it only says the layer is limited.
     * @param {Token} token - The token wearing the layer.
     * @param {Object|null} audience - The layer's audience, normalised.
     * @param {Object} changes - The layer's changes.
     * @returns {{text: string, tooltip: string, icon: string, isRegion: boolean}|null}
     * @private
     */
    static _audienceLabel(token, audience, changes) {
        if (!audience) return null;
        const { KINDS } = VisageAudience;

        if (audience.kind === KINDS.REGION) {
            return { text: game.i18n.localize("VISAGE.ShowTo.Region"), tooltip: VisageSelector._regionText(audience), icon: "region", isRegion: true };
        }

        const isGM = game.user.isGM;
        const names = [];
        let others = 0;
        for (const id of audience.tokens) {
            const other = canvas.tokens.get(id);
            const onScene = other && other.document.parent === token.document.parent;
            if (onScene && (isGM || other.isVisible)) names.push(other.document.name || other.name);
            else if (isGM) others++;
        }

        const isOnly = audience.kind === KINDS.ONLY;
        const describe = (list) => {
            if (list) return game.i18n.format(isOnly ? "VISAGE.HUD.SeenBy" : "VISAGE.HUD.HiddenFrom", { list });
            if (isOnly && audience.tokens.length === 0) return game.i18n.localize("VISAGE.HUD.SeenByNobody");
            return game.i18n.localize(isOnly ? "VISAGE.HUD.SeenBySome" : "VISAGE.HUD.HiddenFromSome");
        };
        const text = describe(VisageSelector._nameList(names, others, 2));

        const { leftOut } = VisageShowTo.summary(changes ?? {});
        const full = describe(VisageSelector._nameList(names, others, Infinity));
        const tooltip = leftOut ? `${full}. ${game.i18n.format("VISAGE.HUD.LeftOutForAll", { list: leftOut })}` : full;

        return { text, tooltip, icon: audience.kind === KINDS.ONLY ? "audience" : "visage-hidden", isRegion: false };
    }

    /**
     * A list of token names for an audience label: up to `max` names, then a count of the rest
     * and of any tokens counted but not named, such as "Guard 1, Guard 2 and 3 others".
     * @param {string[]} names
     * @param {number} hidden - Tokens counted but not named.
     * @param {number} max
     * @returns {string}
     * @private
     */
    static _nameList(names, hidden, max) {
        const shown = names.slice(0, max);
        const extra = names.length - shown.length + hidden;
        const list = shown.join(", ");
        if (!list) return extra ? game.i18n.format(extra === 1 ? "VISAGE.HUD.OneOther" : "VISAGE.HUD.Others", { count: extra }) : "";
        if (!extra) return list;
        return game.i18n.format(extra === 1 ? "VISAGE.HUD.AndOneOther" : "VISAGE.HUD.AndOthers", { list, count: extra });
    }

    /**
     * What the Apply tab's search matches on a tile: its name and tags, in lower case.
     * @param {Object} visage - A Visage's presentation context.
     * @returns {string}
     * @private
     */
    static _searchText(visage) {
        return [visage.label, ...(visage.tags ?? [])].join(" ").toLocaleLowerCase(game.i18n.lang);
    }

    /**
     * AppV2 Lifecycle: Fires when the application is rendered from a closed state.
     */
    _onFirstRender(context, options) {
        super._onFirstRender(context, options);

        // 1. Bind the Document Pointer Down (Click Outside) listener
        this._onDocPointerDown = (ev) => {
            if (this.isWindowMode) return;

            const root = this.element;
            if (!root) return;

            if (root.contains(ev.target)) return;
            if (ev.target instanceof Element && ev.target.closest(".visage-show-to")) return;

            // A click on a button that toggles the Selector is left to that button's click handler.
            // Closing here on pointerdown would let the click open it again.
            if (ev.target instanceof Element && ev.target.closest(this.toggleSelector)) return;

            const dirApp = ev.target.closest(".visage-gallery");
            const editorApp = ev.target.closest(".visage-editor");
            if (dirApp || editorApp) return;

            this.close();
        };
        document.addEventListener("pointerdown", this._onDocPointerDown, true);

        // Enter or Space on a tile, and right-click on a tile (the element itself stays across
        // renders, so these are bound once)
        this._bindTileKeys();
        this.element.addEventListener("contextmenu", (event) => this._onTileContextMenu(event));

        // 2. Bind the Token Update Hook using the Registry
        if (this._activeHooks.length === 0) {
            const hookId = Hooks.on("updateToken", (document) => {
                if (this._isTransitioning) return;
                if (document.id === this.tokenId) {
                    this.render();
                }
            });
            this._activeHooks.push({ name: "updateToken", id: hookId });
        }
    }

    _onRender(_context, _options) {
        // Theme Application
        VisageUtilities.applyVisageTheme(this.element, "local");

        // Drag and Drop Binding
        this._bindDragDrop();

        // Manual Position Application
        if (this.uiPosition && !this.isWindowMode) {
            const el = this.element;

            // Enforce Fixed Positioning (Overrides any centring defaults)
            el.style.position = "fixed";

            // Clear potential conflicting styles
            el.style.left = "auto";
            el.style.top = "auto";
            el.style.bottom = "auto";
            el.style.right = "auto";

            // Apply Horizontal Anchor (Safely checking for undefined)
            if (this.uiPosition.right !== undefined) {
                el.style.right = `${this.uiPosition.right}px`;
            } else if (this.uiPosition.left !== undefined) {
                el.style.left = `${this.uiPosition.left}px`;
            }

            // Apply Vertical Anchor
            if (this.uiPosition.bottom !== undefined) {
                el.style.bottom = `${this.uiPosition.bottom}px`;
            } else if (this.uiPosition.top !== undefined) {
                el.style.top = `${this.uiPosition.top}px`;
            }

            // The HUD grows away from its anchor, so it may only use the space left on that side
            const edge = this.uiPosition.bottom ?? this.uiPosition.top;
            if (Number.isFinite(edge)) {
                const space = Math.max(VisageSelector.MIN_HEIGHT, window.innerHeight - edge - VisageSelector.SCREEN_MARGIN);
                el.style.setProperty("--visage-hud-space", `${Math.round(space)}px`);
            }
        }

        this._bindSearch();
    }

    /**
     * Filters the Apply tab's tiles as the user types, without a render, so the field keeps
     * focus. The text is kept, so a render (after a Visage is applied, say) filters again.
     * @private
     */
    _bindSearch() {
        const input = this.element.querySelector(".visage-hud-search input");
        if (!input) return;
        input.addEventListener("input", () => {
            this.search = input.value;
            this._applySearch();
        });
        this._applySearch();
    }

    /**
     * Hides the tiles (and auto-mapped images) the search doesn't match, any section left
     * empty, and shows a note when nothing matches.
     * @private
     */
    _applySearch() {
        const root = this.element;
        const query = this.search.trim().toLocaleLowerCase(game.i18n.lang);
        let shown = 0;
        for (const section of root.querySelectorAll(".visage-hud-panel[data-panel='apply'] .visage-section")) {
            let inSection = 0;
            for (const item of section.querySelectorAll(".visage-tile, .visage-auto-tile")) {
                const text = item.dataset.search ?? (item.dataset.name ?? "").toLocaleLowerCase(game.i18n.lang);
                const match = !query || text.includes(query);
                item.hidden = !match;
                if (match) inSection++;
            }
            section.hidden = inSection === 0;
            shown += inSection;
        }
        const note = root.querySelector(".visage-hud-no-match");
        if (note) note.hidden = shown > 0;
    }

    /**
     * Lets Enter or Space apply a focused tile, as a click does.
     * @private
     */
    _bindTileKeys() {
        this.element.addEventListener("keydown", (event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            const tile = event.target.closest?.("[data-action='selectVisage']");
            if (!tile || tile !== event.target) return;
            event.preventDefault();
            tile.click();
        });
    }

    /* -------------------------------------------- */
    /* Event Listeners                             */
    /* -------------------------------------------- */

    /** Switches the Apply tab between every Visage the token can use and only its actor's own. */
    _onToggleGlobal(_event, _target) {
        this.showPublic = !this.showPublic;
        VisageSelector.showPublic = this.showPublic;
        this.render();
    }

    /**
     * Switches between the Apply and On this token tabs without a render, so each keeps its
     * scroll position.
     */
    _onSwitchTab(_event, target) {
        const tab = target.dataset.tab === "stack" ? "stack" : "apply";
        this.tab = tab;
        this._showTo.close();
        for (const button of this.element.querySelectorAll(".visage-hud-tab")) {
            const selected = button.dataset.tab === tab;
            button.classList.toggle("active", selected);
            button.setAttribute("aria-selected", String(selected));
        }
        for (const panel of this.element.querySelectorAll(".visage-hud-panel")) {
            panel.hidden = panel.dataset.panel !== tab;
        }
    }

    async _onTogglePin(_event, _target) {
        // 1. Capture physical screen coordinates
        const rect = this.element.getBoundingClientRect();
        const isBecomingWindow = !this.isWindowMode;

        // 2. Calculate smart width expansion to account for window padding
        let targetWidth = rect.width;
        let targetLeft = rect.left;

        if (isBecomingWindow) {
            const paddingCompensation = 40;
            targetWidth += paddingCompensation;

            // Find the Token HUD
            const tokenHud = document.getElementById("token-hud");
            if (tokenHud) {
                const hudRect = tokenHud.getBoundingClientRect();
                // If selector is on the left side of the Token HUD, shift the
                // starting 'left' coordinate so the added width grows outwards
                if (rect.left < hudRect.left) {
                    targetLeft -= paddingCompensation;
                }
            }
        }

        // 3. Build the options tree for the new instance
        const newOptions = {
            id: this.id,
            actorId: this.actorId,
            tokenId: this.tokenId,
            sceneId: this.sceneId,
            showPublic: this.showPublic,
            tab: this.tab,
            search: this.search,
            barAudience: this.barAudience,
            toggleSelector: this.toggleSelector,
            isWindowMode: isBecomingWindow,
            uiPosition: {
                left: targetLeft,
                top: isBecomingWindow ? Math.max(0, rect.top - 40) : rect.top,
                width: targetWidth,
                height: isBecomingWindow ? rect.height : "auto",
            },
        };

        // 4. Inject Window Configuration directly if pinning
        if (newOptions.isWindowMode) {
            newOptions.window = {
                frame: true,
                positioned: true,
                resizable: true,
                title: game.i18n.localize("VISAGE.Selector.Title"),
                icon: "visage-icon domino",
                controls: [
                    {
                        icon: "visage-icon unpin",
                        label: "VISAGE.Selector.PinToggle",
                        action: "togglePin",
                    },
                    {
                        icon: "visage-icon config",
                        label: "VISAGE.Selector.Configure",
                        action: "openConfig",
                    },
                ],
            };
            // Seed the Position Manager
            newOptions.position = newOptions.uiPosition;
        }

        // 5. Close the current instance instantly and await it to clear the DOM
        await this.close({ animate: false });

        // 6. Spawn the new instance
        new VisageSelector(newOptions).render(true, { animate: false });
    }

    async _onSelectVisage(event, target) {
        const formKey = target.dataset.formKey;
        if (!formKey) return;

        // The apply bar's audience goes to overlays only, and not to a Visage with its own region rule
        const visage = this._visages.get(formKey);
        const options = {};
        if (this.barAudience && visage?.mode === "overlay" && !VisageSelector._regionRule(visage)) options.audience = this.barAudience;

        await this._applyVisage(formKey, options);
    }

    /**
     * Applies a Visage (or, for the Default Visage, removes the identity), then closes a
     * floating Selector or re-renders a pinned one.
     * @param {string} formKey
     * @param {Object} [options] - Passed to Visage.apply.
     * @private
     */
    async _applyVisage(formKey, options = {}) {
        // Block rapid double-clicks and intermediate database hooks
        if (this._isTransitioning) return;

        this._isTransitioning = true;

        try {
            if (formKey === "default") {
                const token = canvas.tokens.get(this.tokenId);
                const currentIdentity = token.document.getFlag(MODULE_ID, "identity");
                if (currentIdentity) {
                    const success = await Visage.remove(this.tokenId, currentIdentity);
                    if (success === false && !game.user.isGM) return;
                }
            } else {
                const success = await Visage.apply(this.tokenId, formKey, options);
                if (success === false && !game.user.isGM) return;
            }

            // Auto-close only if acting as a transient HUD (pinned). Stay open if unpinned.
            if (!this.isWindowMode) {
                this.close();
            } else {
                // Force one final clean render after all operations are complete
                this.render();
            }
        } finally {
            this._isTransitioning = false;
        }
    }

    /** Opens (or closes) Show to for the apply bar's audience. */
    _onOpenShowTo(_event, target) {
        if (this._showTo.isOpen && this._showTo.state?.mode === "bar") {
            this._showTo.close();
            return;
        }
        this._showTo.open({
            anchor: target,
            mode: "bar",
            audience: this.barAudience,
            title: game.i18n.localize("VISAGE.ShowTo.BarTitle"),
            themeClass: "visage-theme-local",
            onConfirm: (audience) => {
                this.barAudience = audience;
                this.render();
            },
        });
    }

    /**
     * A right-click on a tile opens Show to for that Visage, with its own Apply. A Visage that
     * can't have an audience gets a short notice saying why instead.
     * @param {MouseEvent} event
     * @private
     */
    _onTileContextMenu(event) {
        const row = event.target.closest?.(".visage-hud-panel[data-panel='stack'] .visage-hud-row[data-layer-id]");
        if (row) {
            event.preventDefault();
            if (!row.classList.contains("is-enforced")) this._openLayerShowTo(row, row.dataset.layerId);
            return;
        }

        const tile = event.target.closest?.(".visage-hud-panel[data-panel='apply'] .visage-tile[data-form-key]");
        if (!tile) return;
        event.preventDefault();

        const key = tile.dataset.formKey;
        const visage = this._visages.get(key);
        if (!visage) return;

        const themeClass = visage.themeClass ?? "visage-theme-local";
        const notice = (text) => this._showTo.notice({ anchor: tile, text, themeClass });
        const region = VisageSelector._regionRule(visage);

        if (visage.mode !== "overlay") return notice(game.i18n.localize("VISAGE.ShowTo.IdentityNotice"));
        if (region) return notice(VisageSelector._regionText(region));
        if (!VisageSelector._mayChooseAudience()) return notice(game.i18n.localize("VISAGE.ShowTo.PlayersOff"));
        if (!VisageAudience.canShow(visage.changes)) return notice(VisageSelector._nothingToShowText(visage.changes));

        const token = canvas.tokens.get(this.tokenId);
        const applied = token ? VisageStack.read(token).find((layer) => layer.id === key) : null;
        const audience = applied ? VisageAudience.normalise(applied.audience) : this.barAudience;

        this._showTo.open({
            anchor: tile,
            mode: "tile",
            audience,
            title: visage.label,
            themeClass,
            changes: visage.changes,
            onConfirm: (chosen) => this._applyVisage(key, { audience: chosen }),
        });
    }

    /** A click on a stack row's audience label opens Show to for that layer. */
    _onEditAudience(_event, target) {
        const id = target.dataset.layerId;
        if (id) this._openLayerShowTo(target, id);
    }

    /**
     * Show to for a layer already on the token, changing who sees it in place (Visage.setAudience).
     * An identity, a layer with a region rule, or one with nothing to show gets a notice instead.
     * @param {Element} anchor
     * @param {string} layerId
     * @private
     */
    _openLayerShowTo(anchor, layerId) {
        const token = canvas.tokens.get(this.tokenId);
        const layer = token ? VisageStack.read(token).find((l) => l.id === layerId) : null;
        if (!layer) return;

        const themeClass = anchor.closest(".visage-theme-global") ? "visage-theme-global" : "visage-theme-local";
        const notice = (text) => this._showTo.notice({ anchor, text, themeClass });
        const rule = VisageAudience.normalise(layer.audience);
        const isIdentity = layer.mode === "identity" || token.document.getFlag(MODULE_ID, "identity") === layerId;

        if (isIdentity) return notice(game.i18n.localize("VISAGE.ShowTo.IdentityNotice"));
        if (rule?.kind === VisageAudience.KINDS.REGION) return notice(VisageSelector._regionText(rule));
        if (!VisageSelector._mayChooseAudience()) return notice(game.i18n.localize("VISAGE.ShowTo.PlayersOff"));
        if (!VisageAudience.canShow(layer.changes)) return notice(VisageSelector._nothingToShowText(layer.changes));

        this._showTo.open({
            anchor,
            mode: "tile",
            audience: rule,
            title: layer.label,
            themeClass,
            changes: layer.changes,
            onConfirm: (chosen) => Visage.setAudience(token, layerId, chosen),
        });
    }

    /**
     * Whether this user may choose who sees an overlay: a GM always may, a player unless the GM
     * has turned audiences off for players.
     * @returns {boolean}
     * @private
     */
    static _mayChooseAudience() {
        return game.user.isGM || game.settings.get(MODULE_ID, "playerAudiences");
    }

    /**
     * A Visage's own region rule, or null.
     * @param {Object} visage
     * @returns {{kind: string, region: string|null}|null}
     * @private
     */
    static _regionRule(visage) {
        const rule = VisageAudience.normalise(visage?.audience);
        return rule?.kind === VisageAudience.KINDS.REGION ? rule : null;
    }

    /** The notice for a Visage with a region rule. @private */
    static _regionText(rule) {
        return rule.region ? game.i18n.format("VISAGE.ShowTo.RegionNamed", { region: rule.region }) : game.i18n.localize("VISAGE.ShowTo.RegionAny");
    }

    /** The notice for a Visage with nothing an audience can be shown. @private */
    static _nothingToShowText(changes) {
        const { leftOut } = VisageShowTo.summary(changes);
        return leftOut ? game.i18n.format("VISAGE.ShowTo.NothingToShow", { list: leftOut }) : game.i18n.localize("VISAGE.ShowTo.NothingAtAll");
    }

    _onOpenConfig(_event, _target) {
        const appId = `visage-gallery-${this.actorId}-${this.tokenId}`;
        const existingApp = foundry.applications.instances.get(appId);

        if (existingApp) {
            existingApp.bringToFront();
        } else {
            new VisageGallery({
                actorId: this.actorId,
                tokenId: this.tokenId,
                sceneId: this.sceneId,
                id: appId,
            }).render(true);
        }
        this.close();
    }

    // Delegated to Controller
    async _onRevertGlobal(_event, _target) {
        await VisageStackController.revertGlobal(this.tokenId);
    }

    // Delegated to Controller
    async _onRemoveLayer(event, target) {
        await VisageStackController.removeLayer(this.tokenId, target.dataset.layerId);
    }

    // Delegated to Controller
    async _onToggleLayerVisibility(event, target) {
        await VisageStackController.toggleLayerVisibility(this.tokenId, target.dataset.layerId);
    }

    async close(options) {
        this._showTo.close();

        // 1. Remove Document Event Listener
        if (this._onDocPointerDown) {
            document.removeEventListener("pointerdown", this._onDocPointerDown, true);
            this._onDocPointerDown = null;
        }

        // 2. Automatically unhook everything registered by this UI
        for (const hook of this._activeHooks) {
            Hooks.off(hook.name, hook.id);
        }
        this._activeHooks = []; // Clear the registry

        return super.close(options);
    }

    /**
     * Handles Drag and Drop reordering using the shared controller.
     */
    _bindDragDrop() {
        const list = this.element.querySelector(".visage-sortable-list");
        VisageStackController.bindDragDrop(list, this.tokenId, () => this.render());
    }

    /**
     * Handles clicking a Quick Visage image.
     * Extracts the token's visual baseline, injects the new image, creates a local Identity Visage, and applies it.
     */
    async _onApplyAutoImage(event, target) {
        const path = target.dataset.path;
        const filename = target.dataset.name;

        const token = canvas.tokens.get(this.tokenId);
        if (!path || !token?.actor) return;

        // Extract current base visual state
        const baseState = VisageUtilities.extractVisualState(token.document);
        const autoMapSuffix = game.i18n.localize("VISAGE.Suffix.AutoMapped") || " (Quick Visage)";

        // 1. Generate the ID explicitly so we can reference it immediately
        const newId = foundry.utils.randomID(16);

        // Format the new Visage payload
        const payload = {
            id: newId,
            label: `${filename}${autoMapSuffix}`,
            mode: "identity", // Drops it into the top section
            changes: {
                ...baseState,
                // Map default 'false' states to 'null' (inherit) to keep the HUD clean
                lockRotation: baseState.lockRotation === false ? null : baseState.lockRotation,
                mirrorX: baseState.mirrorX === false ? null : baseState.mirrorX,
                mirrorY: baseState.mirrorY === false ? null : baseState.mirrorY,
                texture: {
                    ...baseState.texture,
                    src: path,
                },
            },
        };

        // 2. Save the new Visage to the Actor's local library
        await VisageData.save(payload, token.actor);

        // 3. Command the core engine to immediately apply the newly created Visage
        await Visage.apply(this.tokenId, newId);

        ui.notifications.info(`Quick Visage applied: ${payload.label}`);

        // 4. Force the HUD to re-render so the new Visage appears in Section 1
        this.render();
    }

    async _onToggleAutomation(event, target) {
        // Prevent the click from bubbling up and triggering the tile's _onSelectVisage action
        event.preventDefault();
        event.stopPropagation();

        const tile = target.closest(".visage-tile");
        if (!tile) return;

        const id = tile.dataset.formKey;
        const actor = canvas.tokens.get(this.tokenId)?.actor;
        if (!actor) return;

        // Determine if the Visage is Local or Global
        const localDict = VisageData.getLocalDictionary(actor);
        const isLocal = !!localDict[id];
        const source = VisageData.getVisage(id, actor);

        if (!source?.automation) return;

        // Guard: Prevent players from modifying Global automation states
        if (!isLocal && !game.user.isGM) {
            ui.notifications.error("VISAGE.Notifications.Error.PermissionDenied", { localize: true });
            return;
        }

        // Toggle state and merge into a fresh payload
        const newEnabled = !source.automation.enabled;
        const payload = foundry.utils.mergeObject(foundry.utils.deepClone(source), { "automation.enabled": newEnabled });

        await VisageData.save(payload, isLocal ? actor : null);

        // Re-render the HUD to instantly reflect the new active/muted state of the icon
        this.render();
    }
}
