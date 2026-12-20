import { Visage } from "../core/visage.js";
import { VisageData } from "../data/visage-data.js";
import { VisageEditor } from "./visage-editor.js";
import { VisageUtilities } from "../utils/visage-utilities.js";
import { cleanVisageData } from "../data/visage-migration.js";
import { VisageStackController } from "./helpers/visage-stack-controller.js";
import { MODULE_ID } from "../core/visage-constants.js";
import { VisageStack } from "../core/visage-stack.js";
import { VisageAudience } from "../core/visage-audience.js";
import { VisageShowTo } from "./helpers/visage-show-to.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

/**
 * The primary user interface for browsing, selecting, and managing Visages.
 * Acts as both the "Global Library" (World Settings) and "Local Gallery" (Actor Sheet).
 * Handles filtering, searching, drag-and-drop application, and import/export operations.
 */
export class VisageGallery extends HandlebarsApplicationMixin(ApplicationV2) {
    /**
     * @param {Object} options - Application options.
     * @param {string} [options.actorId] - The ID of the actor (if Local Gallery).
     * @param {string} [options.tokenId] - The ID of the token (if context is a specific token).
     * @param {string} [options.sceneId] - The ID of the scene (if token is unlinked).
     */
    constructor(options = {}) {
        super(options);

        this.actorId = options.actorId || null;
        this.tokenId = options.tokenId || null;
        this.sceneId = options.sceneId || null;

        /**
         * Internal state for search and filtering.
         * @type {Object}
         */
        this.filters = {
            search: "",
            category: null,
            tags: new Set(),
            automation: false,
            showBin: false,
            globalPublic: false,
            localRestricted: false,
        };

        /**
         * The apply bar's audience: who sees each overlay applied from a card while the library is
         * open (null for everyone). Forgotten when the library closes.
         */
        this.barAudience = null;

        this._showTo = new VisageShowTo({ getTokens: () => this._applyTargets() });

        // Token Panel
        this.tokenPanelOpen = false;
        this.selectedTokenId = null;
        this.tokenSearch = "";
        this.showOnlyActive = false;

        // --- Reactivity Bindings ---

        // Listener for Global Data changes (Settings updates)
        this._onDataChanged = () => this.render();

        // Listener for Local Data changes (Actor flag updates)
        this._onActorUpdate = (doc) => {
            if (doc.id === this.actorId) this.render();
        };

        // Listener for Token updates (debounced to prevent UI flicker)
        this._debouncedTokenRender = foundry.utils.debounce(() => {
            if (this.rendered) this.render();
        }, 100);

        this._onTokenUpdate = (doc, _changes, _options, _userId) => {
            let shouldRender = false;

            if (this.isLocal && this.tokenId === doc.id) shouldRender = true;
            if (!this.isLocal && this.tokenPanelOpen && doc.parent?.id === canvas.scene?.id) shouldRender = true;

            if (shouldRender) this._debouncedTokenRender();
        };

        // Scene Change Listener
        this._onCanvasReady = () => {
            if (this.rendered && !this.isLocal) {
                // If the GM changes scenes, any previously selected token is no longer valid.
                // Clear the selection so the side panel returns to the full list view safely.
                this.selectedTokenId = null;
                this.render();
            }
        };

        // Token Creation/Deletion Listener
        this._onTokenAddRemove = (doc) => {
            // Only trigger a re-render if the Global Library's token panel is actively open
            if (this.rendered && !this.isLocal && this.tokenPanelOpen) {
                // If the currently selected token was just deleted, clear the selection
                if (this.selectedTokenId === doc.id) {
                    this.selectedTokenId = null;
                }
                this._debouncedTokenRender();
            }
        };

        this._activeHooks = [];
    }

    /**
     * @returns {boolean} True if this gallery is scoped to a specific Actor.
     */
    get isLocal() {
        return !!this.actorId;
    }

    /**
     * @returns {Actor|null} The resolved Actor document.
     */
    get actor() {
        return VisageUtilities.resolveTarget(this.options).actor;
    }

    /**
     * Clean up hooks when the window is closed to prevent memory leaks.
     */
    async close(options) {
        // Automatically unhook everything registered by this UI
        for (const hook of this._activeHooks) {
            Hooks.off(hook.name, hook.id);
        }
        this._activeHooks = []; // Clear the registry

        this._showTo.close();

        // Reset transient UI state so the library opens fresh next time
        this.barAudience = null;
        this.tokenPanelOpen = false;
        this.selectedTokenId = null;
        this.tokenSearch = "";
        this.showOnlyActive = false;

        return super.close(options);
    }

    static DEFAULT_OPTIONS = {
        tag: "div",
        id: "visage-gallery",
        classes: ["visage", "visage-gallery"],
        window: {
            title: "VISAGE.Directory.Title.Global",
            icon: "visage-icon-domino",
            resizable: true,
        },
        position: { width: 1350, height: 700 },
        actions: {
            // CRUD Actions
            create: VisageGallery.prototype._onCreate,
            edit: VisageGallery.prototype._onEdit,
            delete: VisageGallery.prototype._onDelete,
            restore: VisageGallery.prototype._onRestore,
            destroy: VisageGallery.prototype._onDestroy,

            // Application Actions
            apply: VisageGallery.prototype._onApply,
            toggleMode: VisageGallery.prototype._onToggleMode,
            swapDefault: VisageGallery.prototype._onSwapDefault,
            promote: VisageGallery.prototype._onPromote,
            copyToLocal: VisageGallery.prototype._onCopyToLocal,
            applyAlternate: VisageGallery.prototype._onApplyAlternate,

            // Filtering Actions
            selectCategory: VisageGallery.prototype._onSelectCategory,
            toggleBin: VisageGallery.prototype._onToggleBin,
            clearSearch: VisageGallery.prototype._onClearSearch,
            toggleTag: VisageGallery.prototype._onToggleTag,
            clearTags: VisageGallery.prototype._onClearTags,
            toggleAutomationFilter: VisageGallery.prototype._onToggleAutomationFilter,
            filterPublic: VisageGallery.prototype._onFilterPublic,
            filterRestricted: VisageGallery.prototype._onFilterRestricted,

            // Menu / Data Actions
            toggleMenu: VisageGallery.prototype._onToggleMenu,
            toggleAutomation: VisageGallery.prototype._onToggleAutomation,
            duplicate: VisageGallery.prototype._onDuplicate,
            copyMacro: VisageGallery.prototype._onCopyMacro,
            export: VisageGallery.prototype._onExport,
            import: VisageGallery.prototype._onImport,
            exportIndividual: VisageGallery.prototype._onExportIndividual,

            // Token Panel Actions
            toggleTokenPanel: VisageGallery.prototype._onToggleTokenPanel,
            openTokenPanel: VisageGallery.prototype._onOpenTokenPanel,
            backToTokenList: VisageGallery.prototype._onBackToTokenList,
            pingToken: VisageGallery.prototype._onPingToken,
            openLocalLibrary: VisageGallery.prototype._onOpenLocalLibrary,
            updateTokenSearch: VisageGallery.prototype._onUpdateTokenSearch,
            toggleActiveFilter: VisageGallery.prototype._onToggleActiveFilter,
            clearTokenSearch: VisageGallery.prototype._onClearTokenSearch,
            selectVisage: VisageGallery.prototype._onSelectVisage,
            openShowTo: VisageGallery.prototype._onOpenShowTo,
            revertGlobal: async function () {
                await VisageStackController.revertGlobal(this.selectedTokenId);
            },
            removeLayer: async function (e, t) {
                await VisageStackController.removeLayer(this.selectedTokenId, t.dataset.layerId);
            },
            toggleVisibility: async function (e, t) {
                await VisageStackController.toggleLayerVisibility(this.selectedTokenId, t.dataset.layerId);
            },
        },
    };

    static PARTS = {
        directory: {
            template: "modules/visage/templates/visage-gallery.hbs",
            scrollable: [".visage-browser-grid", ".visage-sidebar"],
        },
    };

    get title() {
        if (this.isLocal && this.actor) {
            return game.i18n.format("VISAGE.Directory.Title.Local", {
                actor: this.actor.name,
            });
        }
        return game.i18n.localize("VISAGE.Directory.Title.Global");
    }

    /**
     * Prepares the data context for the Handlebars template.
     * Handles sorting, filtering, and splitting data into "Identities" and "Overlays".
     */
    async _prepareContext(_options) {
        // 1. Fetch Source Data
        const source = this._fetchBaseData();

        // 2. Prepare Sidebar Lists (Calculated before filtering to show full scope)
        const sidebarData = this._prepareSidebarData(source);

        // 3. Apply Filters
        const filteredItems = this._applyFilters(source);

        // 4. Prepare Presentation & Split by Mode
        const { identities, overlays } = await this._formatAndSplitItems(filteredItems);

        // 5. Prepare Token Panel (Global Gallery Only)
        let sceneTokens = [];
        let selectedTokenData = null;

        if (!this.isLocal) {
            sceneTokens = this._prepareSceneTokens();
            if (this.selectedTokenId) {
                selectedTokenData = await this._prepareTokenContext(this.selectedTokenId);
            }
        }

        const emptyMsg = this.isLocal ? game.i18n.localize("VISAGE.Directory.Empty.Local") : game.i18n.localize("VISAGE.Directory.Empty.Global");

        const mayChoose = VisageShowTo.mayChoose();
        const applyBar = {
            show: !this.filters.showBin && overlays.length > 0,
            label: VisageShowTo.label(this.barAudience),
            isSet: this.barAudience !== null,
            disabled: !mayChoose,
            tooltip: game.i18n.localize(mayChoose ? "VISAGE.ShowTo.LibraryBarTooltip" : "VISAGE.ShowTo.PlayersOff"),
        };

        return {
            isLocal: this.isLocal,
            isGM: game.user.isGM,

            identities: identities,
            overlays: overlays,
            hasItems: identities.length > 0 || overlays.length > 0,

            categories: sidebarData.categoryList,
            filters: this.filters,
            activeTags: sidebarData.activeTags,
            popularTags: sidebarData.popularTags,
            hasFilterBar: sidebarData.activeTags.length > 0 || sidebarData.popularTags.length > 0,

            isBin: this.filters.showBin,
            emptyMessage: emptyMsg,
            applyBar,

            tokenPanelOpen: this.tokenPanelOpen,
            selectedTokenData: selectedTokenData,
            sceneTokens: sceneTokens,
            tokenSearch: this.tokenSearch,
            showOnlyActive: this.showOnlyActive,
        };
    }

    /**
     * Gathers the base data array and injects the "Default" token state if local.
     * @private
     */
    _fetchBaseData() {
        if (!this.isLocal) {
            return this.filters.showBin ? VisageData.bin : VisageData.globals;
        }

        if (!this.actor) return [];
        let rawItems = VisageData.getLocal(this.actor).filter((v) => (this.filters.showBin ? v.deleted : !v.deleted));

        // Remove hidden visages from the gallery for players
        if (!game.user.isGM) {
            rawItems = rawItems.filter((v) => v.playerVisibility !== "hidden");
        }

        // Inject Default Entry
        if (!this.filters.showBin) {
            const targetDocument = (this.tokenId ? canvas.tokens.get(this.tokenId)?.document : null) || this.actor.prototypeToken;
            if (targetDocument) {
                const defaultRaw = VisageData.getDefaultAsVisage(targetDocument);
                if (defaultRaw) rawItems.unshift(defaultRaw);
            }
        }
        return rawItems;
    }

    /**
     * Calculates tag frequencies and builds the sidebar arrays.
     * @private
     */
    _prepareSidebarData(source) {
        const categories = new Set();
        const tagCounts = {};
        source.forEach((v) => {
            if (v.category) categories.add(v.category);
            if (v.tags && Array.isArray(v.tags)) {
                v.tags.forEach((t) => {
                    tagCounts[t] = (tagCounts[t] || 0) + 1;
                });
            }
        });

        const activeTags = Array.from(this.filters.tags)
            .sort((a, b) => a.localeCompare(b))
            .map((t) => ({ label: t, active: true }));

        const popularTags = Object.entries(tagCounts)
            .sort((a, b) => b[1] - a[1]) // Sort by count desc
            .slice(0, 10) // Top 10
            .map(([tag, count]) => ({ label: tag, count }))
            .filter((t) => !this.filters.tags.has(t.label)) // Exclude already active
            .map((t) => ({ label: t.label, active: false, count: t.count }));

        const categoryList = Array.from(categories)
            .sort((a, b) => a.localeCompare(b))
            .map((c) => ({ label: c, active: this.filters.category === c }));

        return { activeTags, popularTags, categoryList };
    }

    /**
     * Filters the source array based on active UI toggles.
     * @private
     */
    _applyFilters(source) {
        return source.filter((entry) => {
            if (this.filters.category && entry.category !== this.filters.category) return false;

            if (this.filters.search) {
                const term = this.filters.search.toLowerCase();
                const matchesLabel = entry.label.toLowerCase().includes(term);
                const matchesTags = entry.tags?.some((t) => t.toLowerCase().includes(term));
                if (!matchesLabel && !matchesTags) return false;
            }

            if (this.filters.tags.size > 0) {
                const entryTags = entry.tags || [];
                if (!Array.from(this.filters.tags).every((t) => entryTags.includes(t))) return false;
            }

            if (this.filters.automation && !entry.automation?.conditions?.length) return false;

            // GM Auditing Filters
            if (this.filters.globalPublic && !this.isLocal && !entry.public) return false;
            if (this.filters.localRestricted && this.isLocal) {
                if (entry.playerVisibility !== "locked" && entry.playerVisibility !== "hidden") return false;
            }

            return true;
        });
    }

    /**
     * Resolves presentation data, runs async path resolution, and splits into modes.
     * @private
     */
    async _formatAndSplitItems(filteredItems) {
        const identities = [];
        const overlays = [];

        for (const entry of filteredItems) {
            const context = await VisageData.buildPresentationContext(entry, { isActive: false });

            Object.assign(context, context.meta);

            context.isLocked = entry.playerVisibility === "locked" && !game.user.isGM;

            if (context.mode === "identity") identities.push(context);
            else overlays.push(context);
        }

        identities.sort((a, b) => {
            if (a.id === "default") return -1;
            if (b.id === "default") return 1;
            return a.label.localeCompare(b.label);
        });
        overlays.sort((a, b) => a.label.localeCompare(b.label));

        return { identities, overlays };
    }

    _onToggleTag(event, target) {
        const tag = target.dataset.tag;
        if (this.filters.tags.has(tag)) this.filters.tags.delete(tag);
        else this.filters.tags.add(tag);
        this.render();
    }

    _onClearTags(_event, _target) {
        this.filters.tags.clear();
        this.render();
    }

    _onToggleAutomationFilter(_event, _target) {
        this.filters.automation = !this.filters.automation;
        this.render();
    }

    _onFilterPublic(_event, _target) {
        this.filters.globalPublic = !this.filters.globalPublic;
        this.render();
    }

    _onFilterRestricted(_event, _target) {
        this.filters.localRestricted = !this.filters.localRestricted;
        this.render();
    }

    /**
     * AppV2 Lifecycle: Fires when the application is rendered from a closed state.
     * Perfect for binding hooks dynamically when the UI is actually alive.
     */
    _onFirstRender(context, options) {
        super._onFirstRender(context, options);
        this._bindHooks();

        // The window's element stays across renders, so this is bound once
        this.element.addEventListener("contextmenu", (event) => this._onCardContextMenu(event));
    }

    /**
     * Registers and tracks all necessary Foundry hooks based on the gallery's scope.
     */
    _bindHooks() {
        // Safety: Prevent double-binding if the window is already active
        if (this._activeHooks.length > 0) return;

        const register = (name, fn) => this._activeHooks.push({ name, id: Hooks.on(name, fn) });

        if (this.isLocal) {
            register("updateActor", this._onActorUpdate);
        } else {
            register("visageDataChanged", this._onDataChanged);
            register("canvasReady", this._onCanvasReady);
            register("createToken", this._onTokenAddRemove);
            register("deleteToken", this._onTokenAddRemove);
        }

        // Token updates are monitored in both modes
        register("updateToken", this._onTokenUpdate);
    }

    _onRender(_context, _options) {
        VisageUtilities.applyVisageTheme(this.element, this.isLocal);

        // Close Popover menus when clicking outside
        if (!this._clickListener) {
            this._clickListener = (event) => {
                if (!event.target.closest('[data-action="toggleMenu"]') && !event.target.closest(".visage-popover-menu")) {
                    this.element.querySelectorAll(".visage-popover-menu.active").forEach((menu) => {
                        menu.classList.remove("active");
                    });
                }
            };
            this.element.addEventListener("click", this._clickListener);
        }

        // 1. Sidebar Search Debounce
        const sidebarSearchInput = this.element.querySelector(".visage-sidebar .search-bar input");
        if (sidebarSearchInput) {
            sidebarSearchInput.addEventListener(
                "input",
                foundry.utils.debounce(async (e) => {
                    this.filters.search = e.target.value;

                    // Wait until the DOM update finishes
                    await this.render();

                    const input = this.element.querySelector(".visage-sidebar .search-bar input");
                    if (input) {
                        input.focus();
                        const len = input.value.length;
                        input.setSelectionRange(len, len);
                    }
                }, 300),
            );
        }

        // 2. Token Panel Search Debounce
        const tokenSearchInput = this.element.querySelector(".token-filters .search-bar input");
        if (tokenSearchInput) {
            tokenSearchInput.addEventListener(
                "input",
                foundry.utils.debounce(async (e) => {
                    this.tokenSearch = e.target.value;

                    // Wait until the DOM update finishes
                    await this.render();

                    const input = this.element.querySelector(".token-filters .search-bar input");
                    if (input) {
                        input.focus();
                        const len = input.value.length;
                        input.setSelectionRange(len, len);
                    }
                }, 300),
            );
        }

        // Enable Drag-and-Drop for Global Library items only
        if (this.isLocal) {
            const cards = this.element.querySelectorAll(".visage-card");
            cards.forEach((card) => card.removeAttribute("draggable"));
        } else {
            const cards = this.element.querySelectorAll(".visage-card");
            cards.forEach((card) => {
                card.setAttribute("draggable", "true");
                card.addEventListener("dragstart", this._onDragStart.bind(this));
            });
        }

        // Connect Drag & Drop for the Token Manager's active stack
        if (this.tokenPanelOpen && this.selectedTokenId) {
            const list = this.element.querySelector(".visage-sortable-list");
            VisageStackController.bindDragDrop(list, this.selectedTokenId, () => this.render());
        }
    }

    /* -------------------------------------------- */
    /* Actions                                     */
    /* -------------------------------------------- */

    _onToggleMenu(event, target) {
        // Close other menus
        this.element.querySelectorAll(".visage-popover-menu.active").forEach((menu) => {
            if (menu !== target.nextElementSibling) menu.classList.remove("active");
        });
        const menu = target.nextElementSibling;
        if (menu) menu.classList.toggle("active");
    }

    async _onDuplicate(event, target) {
        const card = target.closest(".visage-card");
        const id = card.dataset.id;
        const source = VisageData.getVisage(id, this.isLocal ? this.actor : null);

        if (!source) return;

        const copySuffix = game.i18n.localize("VISAGE.Suffix.Copy");

        // Deep clone the entire source to preserve all properties
        const payload = foundry.utils.deepClone(source);
        payload.label = `${source.label}${copySuffix}`;
        delete payload.id; // Force the creation of a new ID upon saving

        await VisageData.save(payload, this.isLocal ? this.actor : null);
        target.closest(".visage-popover-menu").classList.remove("active");
    }

    /**
     * Silently copies a pre-formatted API command to the user's clipboard.
     * Appends the human-readable Label as a comment for context.
     */
    async _onCopyMacro(event, target) {
        event.preventDefault();
        event.stopPropagation();

        const card = target.closest(".visage-card");
        const id = card.dataset.id;
        const source = VisageData.getVisage(id, this.isLocal ? this.actor : null);

        if (!source) return;

        // Format the string exactly as proposed in the roadmap
        const macroText = `game.modules.get("visage").api.apply(token.id, "${id}"); // Applies: "${source.label}"`;

        // Push to clipboard using Foundry's native helper
        game.clipboard.copyPlainText(macroText);

        // Notify the GM
        ui.notifications.info(
            game.i18n.format("VISAGE.Notifications.MacroCopied", {
                name: source.label,
            }),
        );

        // Close the popover menu visually
        const popover = target.closest(".visage-popover-menu");
        if (popover) popover.classList.remove("active");
    }

    async _onExportIndividual(event, target) {
        const card = target.closest(".visage-card");
        const id = card.dataset.id;
        const source = VisageData.getVisage(id, this.isLocal ? this.actor : null);

        if (!source) return;

        const data = [source];
        const safeName = source.label.replaceAll(/[^a-z0-9]/gi, "_");
        const filename = `Visage_${safeName}.json`;

        foundry.utils.saveDataToFile(JSON.stringify(data, null, 2), "application/json", filename);
        target.closest(".visage-popover-menu").classList.remove("active");
    }

    async _onPromote(event, target) {
        const visageId = target.dataset.visageId;
        if (!visageId || !this.isLocal) return;

        await VisageData.promote(this.actor, visageId);
    }

    /**
     * Action: Copy Global Visage to Local Actors.
     * Applies the selected Global Visage as a Local entry on all currently selected tokens.
     */
    async _onCopyToLocal(event, target) {
        if (this.isLocal) return;

        const card = target.closest(".visage-card");
        const id = card.dataset.id;
        const globalMask = VisageData.getVisage(id);
        if (!globalMask) return;

        const tokens = canvas.tokens.controlled.filter((t) => t.document.isOwner);
        if (tokens.length === 0)
            return ui.notifications.warn("VISAGE.Notifications.NoTokens", {
                localize: true,
            });

        const targetActors = new Set(tokens.map((t) => t.actor).filter(Boolean));

        // Deep clone to preserve all properties
        const basePayload = foundry.utils.deepClone(globalMask);
        delete basePayload.id; // Force new local IDs for each actor

        let count = 0;
        for (const actor of targetActors) {
            await VisageData.save(basePayload, actor);
            count++;
        }

        ui.notifications.info(
            game.i18n.format("VISAGE.Notifications.CopyStats", {
                label: globalMask.label,
                count: count,
            }),
        );
    }

    /**
     * Handles applying a Visage in its non-native mode via the context menu.
     * @param {Event} event - The triggering click event.
     * @param {HTMLElement} target - The button element clicked.
     * @private
     */
    async _onApplyAlternate(event, target) {
        event.stopPropagation();

        const card = target.closest(".visage-card");
        const visageId = card.dataset.id;
        const requestedMode = target.dataset.mode;

        // Translate the requested mode into the API option
        const switchIdentity = requestedMode === "identity";

        await game.modules.get("visage").api.apply(this.tokenId, visageId, { switchIdentity });

        // Close the popover menu after application
        const menu = target.closest(".visage-popover-menu");
        if (menu) menu.classList.remove("show");
    }

    /**
     * Action: Commit Visage to Default.
     * Overwrites the token's base data with the selected Visage's data.
     */
    async _onSwapDefault(event, target) {
        if (!this.isLocal || !this.tokenId) return;
        const visageId = target.dataset.visageId;
        const visageLabel = target.closest(".visage-card")?.querySelector(".card-title")?.innerText || "Visage";

        const confirmed = await foundry.applications.api.DialogV2.confirm({
            window: {
                title: game.i18n.localize("VISAGE.Dialog.SwapDefault.Title"),
            },
            content: game.i18n.format("VISAGE.Dialog.SwapDefault.Content", {
                label: visageLabel,
            }),
            modal: true,
            rejectClose: false,
        });

        if (!confirmed) return;

        try {
            await VisageData.commitToDefault(this.tokenId, visageId);
        } catch (err) {
            console.error(err);
            ui.notifications.error(game.i18n.localize("VISAGE.Notifications.DefaultSwapFailed"));
        }
    }

    async _onExport(_event, _target) {
        let data;
        let filename;

        if (this.isLocal) {
            data = VisageData.getLocal(this.actor).filter((v) => !v.deleted);
            const safeName = this.actor.name.replaceAll(/[^a-z0-9]/gi, "_");
            filename = `Visage_Local_${safeName}.json`;
        } else {
            data = VisageData.globals;
            filename = "Visage_Global_Library.json";
        }

        if (data.length === 0) {
            return ui.notifications.warn("VISAGE.Notifications.ExportEmpty", {
                localize: true,
            });
        }

        foundry.utils.saveDataToFile(JSON.stringify(data, null, 2), "application/json", filename);
        ui.notifications.info(
            game.i18n.format("VISAGE.Notifications.Exported", {
                count: data.length,
            }),
        );
    }

    async _onImport(_event, _target) {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".json";

        input.onchange = async () => {
            const file = input.files[0];
            if (!file) return;

            try {
                const text = await file.text();
                const json = JSON.parse(text);

                if (!Array.isArray(json)) {
                    throw new TypeError(game.i18n.localize("VISAGE.Errors.ImportInvalidFormat"));
                }

                // Delegate data processing to a dedicated helper
                const stats = await this._processImportPayload(json);

                // Delegate UI feedback to a dedicated helper
                this._reportImportResults(stats);
            } catch (err) {
                ui.notifications.error(err.message, { permanent: true });
                console.error("Visage | Import Failed:", err);
            }
        };

        input.click();
    }

    /**
     * Processes an array of imported Visage payloads.
     * Handles sanitisation tracking, duplicate prevention, and database execution.
     * @param {Array} json - The parsed JSON array.
     * @returns {Promise<Object>} The statistics from the import operation.
     * @private
     */
    async _processImportPayload(json) {
        let imported = 0;
        let skipped = 0;
        let requiredSanitization = false;

        const currentItems = this.isLocal ? VisageData.getLocal(this.actor) : VisageData.globals;
        const currentIds = new Set(currentItems.map((i) => i.id));
        const targetActor = this.isLocal ? this.actor : null;

        for (const entry of json) {
            const cleanEntry = cleanVisageData(entry);

            // Check for the temporary flag, record it, and immediately strip it
            if (cleanEntry._wasSanitized) {
                requiredSanitization = true;
                delete cleanEntry._wasSanitized;
            }

            // Flatten guard clauses to avoid nesting
            if (!cleanEntry.id || !cleanEntry.changes) continue;

            if (currentIds.has(cleanEntry.id)) {
                skipped++;
                continue;
            }

            await VisageData.save(cleanEntry, targetActor);
            imported++;
        }

        return { imported, skipped, requiredSanitization };
    }

    /**
     * Reports the results of an import operation to the user interface.
     * @param {Object} stats - The statistics from the import operation.
     * @private
     */
    _reportImportResults(stats) {
        const { imported, skipped, requiredSanitization } = stats;

        if (imported > 0) {
            ui.notifications.info(
                game.i18n.format("VISAGE.Notifications.Imported", {
                    count: imported,
                }),
            );
            // Force a refresh of the UI so the newly imported Visages immediately appear
            this.render();
        } else if (skipped > 0) {
            // Provide a fallback string just in case the localization key for skipped items isn't defined yet
            ui.notifications.warn(game.i18n.format("VISAGE.Notifications.ImportSkipped", { count: skipped }) || `Skipped ${skipped} duplicate Visages.`);
        } else {
            ui.notifications.warn(game.i18n.localize("VISAGE.Notifications.ImportEmpty") || "No valid Visages found to import.");
        }

        if (requiredSanitization) {
            console.warn("Visage | Some imported data was automatically sanitized to meet current DataModel schema standards.");
        }
    }

    _onDragStart(event) {
        const card = event.target.closest(".visage-card");
        if (!card) return;
        const dragData = { type: "Visage", id: card.dataset.id };
        event.dataTransfer.setData("text/plain", JSON.stringify(dragData));
    }

    async _onCreate() {
        new VisageEditor({
            actorId: this.actorId,
            tokenId: this.tokenId,
        }).render(true);
    }

    async _onEdit(event, target) {
        const id = target.closest(".visage-card").dataset.id;
        new VisageEditor({
            visageId: id,
            actorId: this.actorId,
            tokenId: this.tokenId,
        }).render(true);
    }

    async _onDelete(event, target) {
        const card = target.closest(".visage-card");
        if (!card) return;
        const id = card.dataset.id;

        // Safety Check: Prevent deletion if Visage is currently active on the token
        if (this.isLocal && this.tokenId) {
            // Manual check in case isActive returns stale data
            const token = canvas.tokens.get(this.tokenId);
            const currentIdentity = token?.document.getFlag(MODULE_ID, "identity");
            const inStack = VisageStack.read(token).some((i) => i.id === id);

            if (currentIdentity === id || inStack) {
                const confirm = await foundry.applications.api.DialogV2.confirm({
                    window: {
                        title: game.i18n.localize("VISAGE.Dialog.DeleteActive.Title"),
                    },
                    content: `<p>${game.i18n.localize("VISAGE.Warnings.DeleteActive")}</p>`,
                    modal: true,
                });
                if (!confirm) return;

                // If confirmed, force remove the Visage first
                await Visage.remove(this.tokenId, id);
            }
        }

        await VisageData.delete(id, this.actor);
        if (this.isLocal) this.render();
    }

    async _onRestore(event, target) {
        const card = target.closest(".visage-card");
        if (!card) return;

        await VisageData.restore(card.dataset.id, this.actor);
        if (this.isLocal) this.render();
    }

    async _onDestroy(event, target) {
        const card = target.closest(".visage-card");
        if (!card) return;

        const confirm = await foundry.applications.api.DialogV2.confirm({
            window: {
                title: game.i18n.localize("VISAGE.Dialog.Destroy.Title"),
            },
            content: game.i18n.localize("VISAGE.Dialog.Destroy.Content"),
            modal: true,
        });

        if (confirm) {
            await VisageData.destroy(card.dataset.id, this.actor);
            if (this.isLocal) this.render();
        }
    }

    _onSelectCategory(event, target) {
        const cat = target.dataset.category;
        this.filters.category = this.filters.category === cat ? null : cat;
        this.render();
    }

    _onToggleBin(event, target) {
        const mode = target.dataset.mode;
        const requestingBin = mode === "bin";
        if (this.filters.showBin === requestingBin) return;
        this.filters.showBin = requestingBin;
        this.filters.category = null;
        this.render();
    }

    _onClearSearch() {
        this.filters.search = "";
        this.render();
    }

    /**
     * Applies a Visage to the target token(s).
     * Routes to local or global logic based on the gallery's context.
     */
    async _onApply(event, target) {
        const card = target.closest(".visage-card");
        if (!card) return;

        const id = card.dataset.id;
        const name = card.querySelector(".card-title")?.innerText || "Visage";

        // The apply bar's audience goes to overlays only, and not to a Visage with its own region rule
        const visage = this._visageFor(id);
        const options = {};
        if (this.barAudience && visage?.mode === "overlay" && !VisageShowTo.regionRule(visage)) options.audience = this.barAudience;

        await this._applyVisage(id, name, options);
    }

    /**
     * Applies a Visage to the tokens a card's Apply works on (see _applyTargets).
     * @param {string} id
     * @param {string} name - For the notification.
     * @param {Object} [options] - Passed to Visage.apply (an audience, say).
     * @private
     */
    async _applyVisage(id, name, options = {}) {
        if (this.isLocal) await this._applyLocalVisage(id, name, options);
        else await this._applyGlobalVisage(id, name, options);
    }

    /**
     * The tokens a card's Apply works on: the actor's token in a local library; in the global
     * library, the token open in the token manager, or else the tokens selected on the canvas
     * that this user owns.
     * @returns {Token[]}
     * @private
     */
    _applyTargets() {
        if (this.isLocal) return [canvas.tokens.get(this.tokenId)].filter(Boolean);
        if (this.tokenPanelOpen && this.selectedTokenId) return [canvas.tokens.get(this.selectedTokenId)].filter(Boolean);
        return canvas.tokens.controlled.filter((t) => t.document.isOwner);
    }

    /**
     * A card's Visage, from this library (null for the Default Visage).
     * @param {string} id
     * @returns {Object|null}
     * @private
     */
    _visageFor(id) {
        if (id === "default") return null;
        return VisageData.getVisage(id, this.isLocal ? this.actor : null) ?? null;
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
            themeClass: this.isLocal ? "visage-theme-local" : "visage-theme-global",
            onConfirm: (audience) => {
                this.barAudience = audience;
                this.render();
            },
        });
    }

    /**
     * A right-click on a card's Apply button or its art opens Show to for that Visage, with its own
     * Apply. A Visage that can't have an audience, or no tokens to apply it to, gets a notice.
     * @param {MouseEvent} event
     * @private
     */
    _onCardContextMenu(event) {
        if (this.filters.showBin) return;
        const anchor = event.target.closest?.('.visage-card [data-action="apply"], .visage-card .visage-vcard-art');
        if (!anchor) return;
        event.preventDefault();

        const id = anchor.closest(".visage-card").dataset.id;
        const themeClass = this.isLocal ? "visage-theme-local" : "visage-theme-global";
        const notice = (text) => this._showTo.notice({ anchor, text, themeClass });

        const visage = this._visageFor(id);
        const refusal = visage ? VisageShowTo.refusal(visage) : game.i18n.localize("VISAGE.ShowTo.IdentityNotice");
        if (refusal) return notice(refusal);

        const tokens = this._applyTargets();
        if (!tokens.length) return notice(game.i18n.localize("VISAGE.ShowTo.SelectTokens"));

        // One token already wearing it starts from its audience; otherwise from the apply bar's
        let audience = this.barAudience;
        if (tokens.length === 1) {
            const layer = VisageStack.read(tokens[0]).find((l) => l.id === id);
            if (layer) audience = VisageAudience.normalise(layer.audience);
        }

        this._showTo.open({
            anchor,
            mode: "tile",
            audience,
            title: visage.label,
            themeClass,
            changes: visage.changes,
            onConfirm: (chosen) => this._applyVisage(id, visage.label, { audience: chosen }),
        });
    }

    /**
     * Handles applying a Visage from the Local (Actor) Gallery.
     * @private
     */
    async _applyLocalVisage(id, name, options = {}) {
        if (!this.tokenId) {
            return ui.notifications.warn("VISAGE.Notifications.NoTokens", { localize: true });
        }

        if (id === "default") {
            const token = canvas.tokens.get(this.tokenId);
            const currentIdentity = token?.document.getFlag(MODULE_ID, "identity");
            if (currentIdentity) await Visage.remove(this.tokenId, currentIdentity);
        } else {
            await Visage.apply(this.tokenId, id, options);
        }

        ui.notifications.info(game.i18n.format("VISAGE.Notifications.Updated", { name }));
    }

    /**
     * Handles applying a Visage from the Global (World) Library.
     * @private
     */
    async _applyGlobalVisage(id, name, options = {}) {
        // --- 1. Token Panel Override ---
        // If the GM is inspecting a specific token in the slide-over panel
        if (this.tokenPanelOpen && this.selectedTokenId) {
            await Visage.apply(this.selectedTokenId, id, { clearStack: false, ...options });
            return ui.notifications.info(game.i18n.format("VISAGE.Notifications.Applied", { count: 1, label: name }));
        }

        // --- 2. Global Canvas Logic ---
        // Apply to ALL selected tokens on canvas
        const tokens = canvas.tokens.controlled.filter((t) => t.document.isOwner);
        if (tokens.length === 0) {
            return ui.notifications.warn("VISAGE.Notifications.NoTokens", { localize: true });
        }

        const visageData = VisageData.getVisage(id);
        if (!visageData) return;

        for (const token of tokens) {
            await Visage.apply(token, id, { clearStack: false, ...options });
        }

        ui.notifications.info(game.i18n.format("VISAGE.Notifications.Applied", { count: tokens.length, label: name }));
    }

    /**
     * Toggles the mode of a specific Visage item (Identity <-> Overlay).
     * Updates the data source and saves immediately.
     */
    async _onToggleMode(event, target) {
        const card = target.closest(".visage-card");
        const id = card.dataset.id;
        const source = VisageData.getVisage(id, this.isLocal ? this.actor : null);

        if (!source) return;

        // Flip Mode
        const newMode = source.mode === "identity" ? "overlay" : "identity";

        // Prepare Update Payload
        // We merge the change into the existing source to ensure all properties are preserved
        const payload = foundry.utils.mergeObject(source, { mode: newMode });

        await VisageData.save(payload, this.isLocal ? this.actor : null);

        // No manual render needed as save triggers hooks
    }

    /**
     * Switches a Visage's automation on or off, from a library card or from a tile in the token
     * manager. A tile's Visage may be local to the selected token's actor.
     */
    async _onToggleAutomation(event, target) {
        event.preventDefault();
        event.stopPropagation();

        const tile = target.closest(".visage-tile");
        const card = tile ?? target.closest(".visage-card");
        if (!card) return;

        const id = tile ? tile.dataset.formKey : card.dataset.id;
        const actor = tile ? canvas.tokens.get(this.selectedTokenId)?.actor : this.actor;
        const isLocal = tile ? !!(actor && VisageData.getLocalDictionary(actor)[id]) : this.isLocal;
        const source = VisageData.getVisage(id, isLocal ? actor : null);

        if (!source?.automation) return;
        if (!isLocal && !game.user.isGM) {
            ui.notifications.error("VISAGE.Notifications.Error.PermissionDenied", { localize: true });
            return;
        }

        const newEnabled = !source.automation.enabled;
        const payload = foundry.utils.mergeObject(foundry.utils.deepClone(source), { "automation.enabled": newEnabled });

        await VisageData.save(payload, isLocal ? actor : null);
        if (tile) this.render();
    }

    /**
     * Helper Method: Generates and filters the list of all scene tokens for the Token Manager side panel.
     */
    _prepareSceneTokens() {
        let sceneTokens = canvas.tokens.placeables.map((t) => {
            const flags = t.document.flags[MODULE_ID] || {};
            const activeStack = VisageStack.read(t);
            const currentIdentityKey = flags.identity || "default";

            // Grab the clean original name
            const baseName = flags.originalState?.name || t.document.name;

            // Parse the stack for specific modes
            let activeIdentityName = null;
            let overlayCount = 0;

            activeStack.forEach((layer) => {
                if (layer.mode === "identity" || layer.id === currentIdentityKey) {
                    activeIdentityName = layer.label;
                } else {
                    overlayCount++;
                }
            });

            return {
                id: t.id,
                name: baseName,
                img: t.document.texture.src,
                activeIdentityName: activeIdentityName,
                overlayCount: overlayCount,
                hasActiveLayers: activeIdentityName !== null || overlayCount > 0,
                isActive: this.selectedTokenId === t.id,
            };
        });

        // Apply Filters
        if (this.showOnlyActive) {
            sceneTokens = sceneTokens.filter((t) => t.hasActiveLayers);
        }

        if (this.tokenSearch) {
            const term = this.tokenSearch.toLowerCase();
            sceneTokens = sceneTokens.filter((t) => t.name.toLowerCase().includes(term));
        }

        return sceneTokens;
    }

    /**
     * Extracts the specific data needed for the HUD partials.
     */
    async _prepareTokenContext(tokenId) {
        const token = canvas.tokens.get(tokenId);
        if (!token) return null;

        const flags = token.document.flags[MODULE_ID] || {};
        const currentFormKey = flags.identity || "default";

        // Grab the original name for the detail header
        const baseName = flags.originalState?.name || token.document.name;

        // Generate Default Form
        const defaultRaw = VisageData.getDefaultAsVisage(token.document);
        const defaultForm = await VisageData.buildPresentationContext(defaultRaw, { isActive: currentFormKey === "default" });
        defaultForm.key = "default";
        defaultForm.themeClass = "visage-theme-local";

        // Fetch and process all available Visages
        // Exclude global visages as they are already visible in the main gallery,
        // UNLESS the global visage is the currently active Identity.
        let allVisages = Visage.getAvailable(tokenId).filter((v) => {
            if (v.deleted) return false;
            return v.type !== "global" || v.id === currentFormKey;
        });

        const processedItems = await Promise.all(
            allVisages.map(async (v) => {
                const isGlobal = v.type === "global";
                const p = await VisageData.buildPresentationContext(v, { isActive: v.id === currentFormKey });

                p.key = v.id;
                p.themeClass = isGlobal ? "visage-theme-global" : "visage-theme-local";

                p.isLocked = v.playerVisibility === "locked" && !game.user.isGM;

                return p;
            }),
        );

        processedItems.sort((a, b) => a.label.localeCompare(b.label));

        const localDict = VisageData.getLocalDictionary(token.actor);

        const activeStack = VisageStack.read(token)
            .filter((layer) => layer.id !== currentFormKey)
            .map((layer) => ({
                id: layer.id,
                label: layer.label,
                themeClass: !localDict[layer.id] ? "visage-theme-global" : "visage-theme-local",
                disabled: layer.disabled,
            }))
            .reverse();

        return {
            token: token,
            baseName: baseName,
            identities: [defaultForm, ...processedItems.filter((v) => v.mode === "identity")],
            overlays: processedItems.filter((v) => v.mode === "overlay"),
            activeStack: activeStack,
        };
    }

    // --- Action Listeners ---
    _onToggleTokenPanel(event, target) {
        this.tokenPanelOpen = !this.tokenPanelOpen;

        // 1. Synchronous UI Update
        const panel = this.element.querySelector(".visage-token-panel");
        const btn = target.closest(".visage-token-panel-btn");

        if (panel) panel.classList.toggle("open", this.tokenPanelOpen);
        if (btn) btn.classList.toggle("active", this.tokenPanelOpen);

        // 2. Async Data Update
        this.render();
    }

    _onOpenTokenPanel(event, target) {
        // Prevent opening if the user clicked the ping button
        if (event.target.closest('[data-action="pingToken"]')) return;
        this.selectedTokenId = target.dataset.tokenId;
        this.render();
    }

    _onBackToTokenList(_event, _target) {
        this.selectedTokenId = null;
        this.render();
    }

    _onPingToken(event, target) {
        event.stopPropagation();
        const token = canvas.tokens.get(target.dataset.tokenId);
        if (token) canvas.ping(token.center);
    }

    _onOpenLocalLibrary(event, target) {
        event.stopPropagation();

        const tokenId = target.dataset.tokenId;
        const token = canvas.tokens.get(tokenId);
        if (!token?.actor) return;

        const actorId = token.actor.id;
        const sceneId = token.document.parent?.id;
        const appId = `visage-gallery-${actorId}-${tokenId}`;

        const existingApp = foundry.applications.instances.get(appId);

        if (existingApp) {
            existingApp.bringToFront();
        } else {
            new VisageGallery({
                actorId: actorId,
                tokenId: tokenId,
                sceneId: sceneId,
                id: appId,
            }).render(true);
        }
    }

    _onUpdateTokenSearch(event, target) {
        this.tokenSearch = target.value;
        this.render();
    }

    _onToggleActiveFilter(_event, _target) {
        this.showOnlyActive = !this.showOnlyActive;
        this.render();
    }

    _onClearTokenSearch(_event, _target) {
        this.tokenSearch = "";
        this.render();
    }

    async _onSelectVisage(event, target) {
        // This catches tile clicks in the side panel
        const formKey = target.dataset.formKey;
        if (formKey && this.selectedTokenId) {
            if (formKey === "default") {
                const token = canvas.tokens.get(this.selectedTokenId);
                const currentIdentity = token.document.getFlag(MODULE_ID, "identity");
                if (currentIdentity) await Visage.remove(this.selectedTokenId, currentIdentity);
            } else {
                await Visage.apply(this.selectedTokenId, formKey);
            }
        }
    }
}
