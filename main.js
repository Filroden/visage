/**
 * Initialises the API, registers settings, and manages hooks for UI integration.
 */

import { Visage } from "./src/core/visage.js";
import { VisageSelector } from "./src/apps/visage-selector.js";
import { VisageData } from "./src/data/visage-data.js";
import { VisageEditor } from "./src/apps/visage-editor.js";
import { VisageGallery } from "./src/apps/visage-gallery.js";
import { handleTokenHUD } from "./src/apps/visage-hud.js";
import { migrateWorldData } from "./src/data/visage-migration.js";
import { handleGhostEdit } from "./src/apps/visage-ghost.js";
import { MODULE_ID } from "./src/core/visage-constants.js";
import { VisageSequencer } from "./src/integrations/visage-sequencer.js";
import { VisageAutomation } from "./src/core/visage-automation.js";
import { VisageMassEdit } from "./src/integrations/visage-mass-edit.js";
import { VisageSettings } from "./src/core/visage-settings.js";
import { VisageInterceptor } from "./src/core/visage-interceptor.js";
import { VisageRangeDisplay } from "./src/utils/visage-range-display.js";

/**
 * Singleton instance of the global gallery when opened via Scene Controls.
 * @type {VisageGallery|null}
 */
let globalDirectoryInstance = null;

/**
 * The version of the latest change to how Visages are stored (5.15: the Dynamic Ring and Light
 * Source states). Worlds last run on an older version run the migration utility, which repeats
 * every step (each is safe to repeat), so this must move whenever a migration step is added.
 * @constant {string}
 */
const NEEDS_MIGRATION_VERSION = "5.15.0";

/**
 * Opens the Visage Configuration window (Gallery) for a specific actor or token.
 * Handles duplicate window checks to bring existing windows to focus rather than
 * opening multiple instances for the same entity.
 * * @param {Actor} actor - The target actor document.
 * @param {TokenDocument|null} [token=null] - The specific token document, if applicable.
 */
function openVisageConfig(actor, token = null) {
    if (!actor) return;
    try {
        let tokenId = token?.id || null;
        let sceneId = token?.parent?.id || null;

        // If no specific token is provided but the actor is synthetic (unlinked),
        // we must extract the token context from the actor itself.
        if (!tokenId && actor.isToken) {
            tokenId = actor.token.id;
            sceneId = actor.token.parent.id;
        }

        // Generate a unique App ID to prevent duplicate windows for the same entity.
        const appId = `visage-gallery-${actor.id}-${tokenId || "sidebar"}`;

        if (Visage.apps[appId]) {
            Visage.apps[appId].bringToTop();
            return;
        }

        new VisageGallery({
            actorId: actor.id,
            tokenId: tokenId,
            sceneId: sceneId,
            id: appId,
        }).render(true);
    } catch (err) {
        console.error("Visage | Failed to open configuration window:", err);
    }
}

/**
 * Helper to extract the Actor ID from a DOM element (directory entry).
 * Supports both jQuery objects and native DOM elements.
 * * @param {jQuery|HTMLElement} li - The list item element from the sidebar.
 * @returns {string|undefined} The Actor ID, or undefined if not found.
 */
function getActorIdFromElement(li) {
    const element = li instanceof jQuery ? li[0] : li;
    return element.dataset?.entryId || element.dataset?.documentId;
}

/* -------------------------------------------- */
/* Initialization Hooks                        */
/* -------------------------------------------- */

/**
 * Keeps every Visage range slider (templates/parts/visage-range.hbs) in step with its value chip
 * and track fill, in every Visage window, including windows opened after this runs.
 *
 * A single document-level listener is used rather than one bound inside each application's
 * _onRender, because listeners added on render are easily added again on every re-render, which
 * multiplies the work done on each movement of a slider. Only inputs inside a .visage element
 * are handled, so Foundry's own sliders and other modules' sliders are never touched.
 *
 * This only updates what the slider row displays. Anything an application does in response to a
 * slider (such as the editor marking itself dirty and refreshing its preview) is handled by that
 * application's own listener.
 */
function registerRangeSliderSync() {
    document.addEventListener(
        "input",
        (event) => {
            const target = event.target;
            if (!(target instanceof HTMLInputElement) || !target.closest(".visage")) return;

            if (target.matches(VisageRangeDisplay.SLIDER_SELECTOR)) VisageRangeDisplay.sync(target);
            else if (target.matches(VisageRangeDisplay.NUMBER_SELECTOR)) VisageRangeDisplay.syncFromNumber(target);
        },
        { passive: true },
    );

    // Drawing or redrawing a window sets every chip, editable number and track fill from the
    // values and disabled states the template wrote.
    Hooks.on("renderApplicationV2", (_application, element) => {
        if (element?.classList?.contains("visage")) VisageRangeDisplay.refreshAll(element);
    });
}

/**
 * Initialization hook.
 * Sets up the API, registers Handlebars helpers, loads templates, and injects UI controls.
 */
Hooks.once("init", () => {
    try {
        Visage.initialize();
        VisageData.registerSettings();
        VisageSettings.register();

        // Expose API classes to the global scope and module API for third-party integration.
        globalThis.VisageData = VisageData;
        globalThis.VisageEditor = VisageEditor;
        globalThis.VisageGallery = VisageGallery;

        game.modules.get("visage").api.Data = VisageData;
        game.modules.get("visage").api.Editor = VisageEditor;
        game.modules.get("visage").api.Gallery = VisageGallery;
        game.modules.get("visage").api.openSelector = VisageSelector.open.bind(VisageSelector);
        game.modules.get("visage").api.canOpen = VisageSelector.canOpen.bind(VisageSelector);

        // Register Handlebars helpers for logic and data formatting in templates
        Handlebars.registerHelper("visageNeq", (a, b) => a !== b);
        Handlebars.registerHelper("visageEq", (a, b) => a === b);
        Handlebars.registerHelper("visageSelected", (condition) => (condition ? "selected" : ""));
        Handlebars.registerHelper("visageJson", (context) => JSON.stringify(context));
        Handlebars.registerHelper("visagePercent", (value) => {
            const num = Number(value);
            if (Number.isNaN(num)) return "0%";
            return `${Math.round(num * 100)}%`;
        });

        // Preload interface templates
        foundry.applications.handlebars.loadTemplates([
            "modules/visage/templates/visage-selector.hbs",
            "modules/visage/templates/visage-editor.hbs",
            "modules/visage/templates/visage-gallery.hbs",
            "modules/visage/templates/visage-samples.hbs",
            "modules/visage/templates/parts/visage-preview.hbs",
            "modules/visage/templates/parts/visage-card.hbs",
            "modules/visage/templates/parts/visage-chat-welcome.hbs",
            "modules/visage/templates/parts/visage-effectCard.hbs",
            "modules/visage/templates/parts/visage-tile.hbs",
            "modules/visage/templates/parts/visage-editor-appearance.hbs",
            "modules/visage/templates/parts/visage-editor-effects.hbs",
            "modules/visage/templates/parts/visage-editor-layers.hbs",
            "modules/visage/templates/parts/visage-condition-card.hbs",
            "modules/visage/templates/parts/visage-condition-operator.hbs",
            "modules/visage/templates/parts/visage-condition-test.hbs",
            "modules/visage/templates/parts/visage-editor-triggers.hbs",
            "modules/visage/templates/parts/visage-active-stack.hbs",
            "modules/visage/templates/parts/visage-local-grid.hbs",
            "modules/visage/templates/parts/visage-token-list-item.hbs",
            "modules/visage/templates/parts/visage-range.hbs",
            "modules/visage/templates/helpers/visage-attribute-picker.hbs",
            "modules/visage/templates/helpers/visage-media-timeline.hbs",
        ]);

        registerRangeSliderSync();

        /**
         * Inject "Visage" option into the Actor Directory context menu.
         * Checks if the user is the owner of the actor before showing the option.
         * @param {Array} options - The context menu options array.
         */
        const addSidebarOption = (options) => {
            options.push({
                label: "VISAGE.Title",
                icon: '<i class="visage-icon-domino"></i>',
                visible: (li) => {
                    const documentId = getActorIdFromElement(li);
                    if (!documentId) return false;
                    const actor = game.actors.get(documentId);
                    return actor?.isOwner;
                },
                onClick: (event, li) => {
                    const documentId = getActorIdFromElement(li);
                    const actor = game.actors.get(documentId);
                    if (actor) openVisageConfig(actor);
                },
            });
        };

        // Hook into both standard and enriched directory context menus
        Hooks.on("getActorContextOptions", (html, options) => {
            if (!game.user.isGM && game.settings.get(MODULE_ID, "gmOnlyMode")) return;
            addSidebarOption(options);
        });
        Hooks.on("getActorDirectoryEntryContext", (html, options) => {
            if (!game.user.isGM && game.settings.get(MODULE_ID, "gmOnlyMode")) return;

            // Prevent duplicate entries if other modules trigger this hook multiple times
            if (!options.some((o) => o.name === "VISAGE.Title")) addSidebarOption(options);
        });

        /**
         * Inject Header Button into Legacy Actor Sheets (ApplicationV1).
         * @param {Object} sheet - The ActorSheet application.
         * @param {Array} buttons - The existing header buttons.
         */
        Hooks.on("getActorSheetHeaderButtons", (sheet, buttons) => {
            if (!sheet.actor.isOwner || game.settings.get("visage", "gmOnlyMode")) return;
            buttons.unshift({
                label: "VISAGE.Title",
                class: "visage-config",
                icon: "visage-icon-domino",
                onclick: () => openVisageConfig(sheet.actor),
            });
        });

        /**
         * Inject Control Button into ApplicationV2 Actor Sheets.
         * Handles both `getHeaderControls` and `getActorSheetV2HeaderControls` for compatibility.
         * @param {Object} app - The ApplicationV2 instance.
         * @param {Array} controls - The controls array.
         */
        const addAppV2Control = (app, controls) => {
            const actor = app.document;
            if (!actor?.isOwner) return;
            controls.push({
                label: "VISAGE.Title",
                icon: "visage-icon-domino",
                action: "visageConfigure",
                onClick: () => openVisageConfig(actor),
                order: 0,
            });
        };

        // Enforce custom styling classes on tooltips generated by Visage elements
        document.addEventListener(
            "pointerover",
            (event) => {
                const target = event.target.closest("[data-tooltip]");
                if (target?.closest(".visage")) {
                    if (!Object.hasOwn(target.dataset, "tooltipClass")) {
                        target.dataset.tooltipClass = "visage-tooltip";
                    }
                }
            },
            { capture: true, passive: true },
        );

        Hooks.on("getHeaderControlsActorSheetV2", (app, controls) => {
            if (!game.user.isGM && game.settings.get(MODULE_ID, "gmOnlyMode")) return;
            addAppV2Control(app, controls);
        });
        Hooks.on("getActorSheetV2HeaderControls", (app, controls) => {
            if (!game.user.isGM && game.settings.get(MODULE_ID, "gmOnlyMode")) return;
            addAppV2Control(app, controls);
        });
    } catch (err) {
        console.error("Visage | Initialization failed:", err);
    }
});

/* -------------------------------------------- */
/* Scene Controls                              */
/* -------------------------------------------- */

/**
 * Adds the Visage Gallery tool to the Scene Controls (Token Layer).
 * This allows GMs to access the global Visage directory.
 */
Hooks.on("getSceneControlButtons", (controls) => {
    if (!game.user.isGM) return;

    // Locate the Token Layer controls.
    // Handles system-specific control structures (arrays vs objects).
    let tokenLayer = null;
    if (Array.isArray(controls)) tokenLayer = controls.find((c) => c.name === "token");
    else {
        for (const key in controls) {
            const layer = controls[key];
            if (layer.name === "token" || layer.name === "tokens") {
                tokenLayer = layer;
                break;
            }
        }
    }

    if (!tokenLayer) return;

    const visageTool = {
        name: "visage-gallery",
        title: "VISAGE.Directory.Title.Global",
        icon: "visage-tool-icon",
        visible: true,
        toggle: false,
        button: true,
        // Using onChange ensures compatibility with newer Foundry versions (V13+)
        onChange: () => {
            if (!globalDirectoryInstance) globalDirectoryInstance = new VisageGallery();
            globalDirectoryInstance.render(true);
        },
    };

    if (Array.isArray(tokenLayer.tools)) tokenLayer.tools.push(visageTool);
    else tokenLayer.tools["visage-gallery"] = visageTool;
});

/* -------------------------------------------- */
/* Ready & Runtime Hooks                       */
/* -------------------------------------------- */

/**
 * Ready hook.
 * Performs environment checks, garbage collection, and data migration if necessary.
 */
Hooks.once("ready", async () => {
    // Enforce Active GM strictly to prevent database write race conditions
    const isActiveGM = game.user.isGM && game.users.activeGM?.id === game.user.id;
    if (!isActiveGM) return;

    const lastVersion = game.settings.get(MODULE_ID, "worldVersion");
    const currentVersion = game.modules.get(MODULE_ID).version;

    const disableWelcome = game.settings.get(MODULE_ID, "disableWelcome");

    // RECENT MESSAGE GUARD
    // Look at the last 5 messages in the chat log
    const recentMessages = game.messages.contents.slice(-5);
    const alreadyPosted = recentMessages.some((m) => m.content.includes("visage-chat-card") && m.content.includes("https://foundryvtt.com/packages/visage"));

    if (!disableWelcome && !alreadyPosted) {
        const visageHtml = await foundry.applications.handlebars.renderTemplate("modules/visage/templates/parts/visage-chat-welcome.hbs", {
            version: currentVersion,
        });

        await ChatMessage.create({
            user: game.user.id,
            content: visageHtml,
            whisper: [game.user.id],
            speaker: { alias: "Visage" },
        });
    }

    try {
        // Clean up deleted items older than retention period
        VisageData.runGarbageCollection();

        // Initialise the Automation Engine Watcher
        VisageAutomation.initialize();

        // Initialise the Mass Edit Watcher
        VisageMassEdit.initialize();

        // Check if a migration is required based on the version difference
        if (foundry.utils.isNewerVersion(currentVersion, lastVersion)) {
            // Trigger data migration if the previous version is older than the schema change
            if (foundry.utils.isNewerVersion(NEEDS_MIGRATION_VERSION, lastVersion)) {
                console.log(`Visage | Detected legacy data (v${lastVersion}). Migrating to v${NEEDS_MIGRATION_VERSION}...`);

                // Await migration before updating version
                await migrateWorldData();
            }
            // Only update the version flag if migration succeeded
            await game.settings.set(MODULE_ID, "worldVersion", currentVersion);
        }
    } catch (err) {
        console.warn("Visage | Version check failed:", err);
    }

    if (game.system.id === "rmu") {
        const lvrmu = game.modules.get("rmu-lighting-vision");

        // If it is installed and active, verify the version threshold
        if (lvrmu?.active && foundry.utils.isNewerVersion("2.2.0", lvrmu.version)) {
            ui.notifications.warn(game.i18n.localize("VISAGE.Notifications.LVRMUOutdated"));
            console.warn("Visage | LVRMU version is outdated. Recommended: >= 2.2.0");
        }
    }
});

// Initialise application registry
Visage.apps = {};

/**
 * Tracks rendered Visage applications in the `Visage.apps` registry.
 * This allows singletons to be enforced by ID (e.g., prevent opening the same editor twice).
 * @param {Application} app - The application instance being rendered.
 */
Hooks.on("renderApplication", (app) => {
    if (app instanceof VisageSelector || app instanceof VisageEditor || app instanceof VisageGallery) {
        const appId = app.id || app.options?.id;
        if (appId) Visage.apps[appId] = app;
    }
});

/**
 * Removes closed Visage applications from the registry to allow re-opening.
 * @param {Application} app - The application instance being closed.
 */
Hooks.on("closeApplication", (app) => {
    if (app instanceof VisageSelector || app instanceof VisageEditor || app instanceof VisageGallery) {
        const appId = app.id || app.options?.id;
        if (appId && Visage.apps[appId]) delete Visage.apps[appId];
    }
});

/**
 * Handles Drag-and-Drop of Visage data onto the Canvas.
 * Supports applying a global visage to a specific token via drag.
 * * Uses dynamic imports to avoid circular dependencies during initial load.
 * * @param {Canvas} canvas - The canvas instance.
 * @param {Object} data - The dropped data object.
 */
Hooks.on("dropCanvasData", async (canvas, data) => {
    if (data.type !== "Visage" || !data.id) return;

    // Dynamic import required here because VisageData relies on initialization
    // occurring before it can be fully utilized in this context.
    const { VisageData } = await import("./src/data/visage-data.js");
    const { Visage } = await import("./src/core/visage.js");

    // Ensure the dropped ID is valid
    const visageData = VisageData.getVisage(data.id);
    if (!visageData) return;

    // Calculate intersection to find the token under the cursor
    const target = canvas.tokens.placeables.find((t) => {
        return t.visible && data.x >= t.x && data.x < t.x + t.w && data.y >= t.y && data.y < t.y + t.h;
    });

    if (target) {
        await Visage.apply(target, data.id, { clearStack: false });
        ui.notifications.info(
            game.i18n.format("VISAGE.Notifications.Applied", {
                label: visageData.label,
            }),
        );
    }
});

// Intercept Token Config rendering to handle Ghost Edits (modifications to tokens with active Visages)
Hooks.on("renderTokenConfig", handleGhostEdit);
Hooks.on("closeTokenConfig", (app) => {
    delete app._visageWarned;
});

// Integrate with the Token HUD
Hooks.on("renderTokenHUD", (app, html, data) => {
    handleTokenHUD(app, html, data);
});

// Monitor token updates to capture default state changes or maintain Visage persistence.
// The handler's return value is passed back to core: false cancels the update, which the
// interceptor does when it has to replace an update it cannot rewrite in place.
Hooks.on("preUpdateToken", (document, change, options, userId) => {
    return VisageInterceptor.handlePreUpdate(document, change, options, userId);
});

/* -------------------------------------------- */
/* Cleanup Hooks                               */
/* -------------------------------------------- */

/**
 * Handle Token Deletion.
 * 1. Cleans up any active Sequencer effects (particles/sounds).
 * 2. If the token was Linked (Actor), reverts the Actor's portrait to its pre-Visage state.
 */
Hooks.on("deleteToken", async (tokenDoc, options, userId) => {
    // 1. Concurrency Control: Only the user who triggered the delete handles the cleanup
    // This prevents race conditions where 4 players delete a token and all 4 try to update the Actor.
    if (game.user.id !== userId) return;

    // 2. Clean up Visual/Audio Effects (Only if Sequencer is active). Every client also does this
    // for itself when a token is deleted (see Visage.initialize), so nothing is sent to the others.
    if (tokenDoc.object && game.modules.get("sequencer")?.active) {
        VisageSequencer.revert(tokenDoc.object, { broadcast: false });
    }

    // 3. Revert Actor Portrait (Linked Tokens Only)
    if (tokenDoc.isLinked && tokenDoc.actorId) {
        const actor = game.actors.get(tokenDoc.actorId);
        if (!actor) return;

        const flags = tokenDoc.flags[MODULE_ID] || {};
        const originalPortrait = flags.originalState?.portrait;

        // Restore if we have a record of the original and it differs from current
        if (originalPortrait && actor.img !== originalPortrait) {
            console.log(`Visage | Reverting Actor Portrait for ${actor.name} upon token deletion.`);
            await actor.update({ img: originalPortrait });
        }
    }
});
