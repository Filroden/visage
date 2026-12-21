/**
 * VISAGE EDITOR
 * -------------------------------------------------------------------
 * The central application for creating and modifying Visages.
 *
 * ARCHITECTURAL OVERVIEW:
 * This class uses a "Snapshot & Merge" strategy to handle the UI.
 * Because Handlebars re-renders the DOM frequently, we cannot rely
 * solely on the DOM to hold the state of the form.
 *
 * 1. _preservedData: Caches the full form state before every render.
 * 2. _prepareSaveData: The "Single Source of Truth". It gathers data
 * from active DOM inputs and merges it with the preserved memory.
 * 3. _updatePreview: A fast-update pipeline that bypasses Handlebars
 * to inject real-time DOM changes to the live stage.
 */

import { VisageData } from "../data/visage-data.js";
import { VisageUtilities } from "../utils/visage-utilities.js";
import { VisageDragDropManager } from "./helpers/visage-drag-drop.js";
import { VisageSettingsSections } from "./helpers/visage-settings-sections.js";
import { VisageTokenCopy } from "./helpers/visage-token-copy.js";
import { VisageMediaController } from "./helpers/visage-media-controller.js";
import { VisageAttributePicker } from "./helpers/visage-attribute-picker.js";
import { VisageMediaTimeline } from "./helpers/visage-media-timeline.js";
import { VisageTokenMagic } from "../integrations/visage-tmfx.js";
import { VisageDataModel } from "../data/visage-data-model.js";
import { VisageDAT } from "../integrations/visage-dat.js";
import { VisageRMU } from "../integrations/visage-rmu.js";
import { VisageTokenizer } from "../integrations/visage-tokenizer.js";
import { VisageAutomationText } from "../core/visage-automation-text.js";
import { VisageAudience } from "../core/visage-audience.js";
import { VisageRangeDisplay } from "../utils/visage-range-display.js";
import { VisageDataPaths } from "../core/visage-data-paths.js";
import { VisageArtFit } from "../integrations/visage-art-fit.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

/** How long the preview waits after a slider stops moving before it refreshes, in milliseconds. */
const SLIDER_PREVIEW_DEBOUNCE_MS = 50;

/** Multiplier between a 0 to 1 fraction and a percentage. */
const PERCENT = 100;

/** The two views of the editor's workstation. */
const EDITOR_VIEWS = Object.freeze({ DESIGN: "design", AUTOMATION: "automation", AUDIENCE: "audience" });

/** The layers that can be selected in the Layers list. */
const LAYERS = Object.freeze({ TOKEN: "token", RING: "ring", LIGHT: "light", EFFECT: "effect" });

/** Effect types whose playback can loop. */
const LOOPABLE_EFFECT_TYPES = new Set(["visual", "audio"]);

/**
 * The choices for what a Visage does to the token's Dynamic Ring or Light Source, in the order
 * the settings panel shows them, with the note shown under the choice (none for On, whose
 * settings are what the panel shows).
 */
const SWITCH_CHOICES = Object.freeze([
    { value: VisageDataModel.SWITCH.INHERIT, label: "VISAGE.Editor.Switch.Inherit", hint: "VISAGE.Editor.Switch.InheritHint", note: "VISAGE.Editor.Switch.InheritNote" },
    { value: VisageDataModel.SWITCH.ON, label: "VISAGE.Editor.Switch.On", hint: "VISAGE.Editor.Switch.OnHint", note: null },
    { value: VisageDataModel.SWITCH.OFF, label: "VISAGE.Editor.Switch.Off", hint: "VISAGE.Editor.Switch.OffHint", note: "VISAGE.Editor.Switch.OffNote" },
]);

/** Icon class for each effect type in the Layers list and the settings header. */
const EFFECT_ICONS = Object.freeze({
    visual: "visage-icon visual",
    audio: "visage-icon audio",
    tmfx: "visage-icon filter-fx",
    macro: "visage-icon macro",
});

/** Form fields whose change has to re-render the editor (they change which fields or rows exist). */
const RERENDER_FIELDS = new Set(["effectZIndex", "effectSizeMode"]);

/**
 * The distance per square the preview stage assumes for an effect sized by radius. The stage has
 * no scene, so it can't use the real one; the radius hint says so.
 */
const PREVIEW_GRID_DISTANCE = 5;

/**
 * How long a change of canvas selection waits before the editor follows it. Selecting a new token
 * releases the old one first, so controlToken fires twice in a row; waiting lets both settle and
 * the editor updates once, for the final selection.
 */
const SELECTION_REFRESH_DEBOUNCE_MS = 50;

/**
 * Automation condition fields whose change has to re-render the editor: they change which other
 * fields the condition's sentence needs. Condition fields are named condition.<id>.<field>, and a
 * status condition's test fields condition.<id>.test.<field>. A field whose name can't say this
 * (a status condition's "applied" choice shares its name with an attribute's operator) carries
 * the data-visage-rerender attribute instead.
 */
const RERENDER_CONDITION_FIELD = /^condition\.[^.]+\.(?:test\.)?(eventId|dataType|mode)$/;

/** Prefix of every automation condition field name. */
const CONDITION_FIELD_PREFIX = "condition.";

/** Prefix the condition sync helpers expect, inherited from the single-condition inspector. */
const CONDITION_SYNC_PREFIX = "inspector.";

/** Prefix of a status condition's test fields, as the condition sync helpers receive them. */
const CONDITION_TEST_SYNC_PREFIX = `${CONDITION_SYNC_PREFIX}test.`;

/**
 * The text fields of a value comparison (an attribute condition, or a status condition's test),
 * copied from the form as they are. The compared value is cast separately, by data type.
 */
const VALUE_COMPARISON_FIELDS = Object.freeze(["path", "dataType", "operator", "mode", "denominatorPath"]);

/**
 * A new test on a status condition's Active Effect: a number compared as a value, ready for a
 * path to be filled in. Without a path the test is ignored, so adding one changes nothing yet.
 */
function defaultConditionTest() {
    return { path: "", dataType: "number", operator: "gte", value: 1, mode: "absolute", denominatorPath: "" };
}

/** Light settings for a Visage that does not change the light (also what clearing it restores). */
function defaultLightData() {
    return {
        state: VisageDataModel.SWITCH.INHERIT,
        dim: 0,
        bright: 0,
        color: "#ffffff",
        alpha: 0.5,
        angle: 360,
        luminosity: 0.5,
        priority: 0,
        animation: { type: "", speed: 5, intensity: 5 },
    };
}

/** Dynamic Ring settings for a Visage that does not change the ring. */
function defaultRingData() {
    return {
        state: VisageDataModel.SWITCH.INHERIT,
        colors: { ring: null, background: null },
        subject: { texture: "", scale: 1 },
        effects: 0,
    };
}

/** Rolemaster Unified lighting settings for a Visage that does not change them. */
function defaultRmuData() {
    return { baseIllumination: "-1", isMagical: false, isUtter: false, isConstant: false };
}

// ============================================================================
// MAIN APPLICATION: VISAGE EDITOR
// ============================================================================

export class VisageEditor extends HandlebarsApplicationMixin(ApplicationV2) {
    // ==========================================
    // 1. SETUP & CONFIGURATION
    // ==========================================

    constructor(options = {}) {
        super(options);

        // --- ORPHAN PREVENTION ---
        // If another VisageEditor instance already exists in Foundry's V2 registry,
        // it must be explicitly closed before this new instance overwrites the DOM.
        for (const app of foundry.applications.instances.values()) {
            if (app instanceof VisageEditor && app !== this) {
                app.close();
            }
        }

        // Core Identity
        this.visageId = options.visageId || null;
        this.actorId = options.actorId || null;
        this.tokenId = options.tokenId || null;
        this.isDirty = false;

        // Viewport & Sub-system State
        this._viewState = {
            scale: 1,
            x: 0,
            y: 0,
            isDragging: false,
            lastX: 0,
            lastY: 0,
        };
        this._dragDropManager = new VisageDragDropManager(this);
        this._mediaController = new VisageMediaController();
        this._sections = new VisageSettingsSections();

        // Which view the workstation shows: "design" (layers, stage and settings), "automation"
        // (automation and stage) or "audience" (the audience panel). Kept here so it survives
        // re-renders.
        this._editorView = EDITOR_VIEWS.DESIGN;

        // Data Persistence & Layer Selection State. At most one of these selects a layer; when
        // none does, the Token layer is selected (see _selectedLayer).
        this._preservedData = null;
        this._effects = null;
        this._activeEffectId = null;
        this._editingLight = false;
        this._editingRing = false;

        // Automation Trackers
        this._automationData = null;

        // The Visage's audience rule (see VisageAudience): null for everyone, or a region rule set
        // in the Audience view. Undefined until the Visage is read.
        this._audienceData = undefined;

        // Sub-Data Containers for hidden UI components
        this._lightData = null;
        this._ringData = null;
        this._rmuData = null;

        // True while a Tokenizer 2 editor opened from here is still open
        this._tokenizerBusy = false;
    }

    get isLocal() {
        return !!this.actorId;
    }
    get actor() {
        return VisageUtilities.resolveTarget(this.options).actor;
    }

    static DEFAULT_OPTIONS = {
        tag: "form",
        id: "visage-editor",
        classes: ["visage", "visage-editor"],
        window: {
            title: "VISAGE.GlobalEditor.TitleNew.Global",
            icon: "visage-icon-domino",
            resizable: true,
            minimizable: true,
            contentClasses: ["standard-form"],
        },
        position: { width: 1200, height: "auto" },
        form: { handler: VisageEditor, submitOnChange: false, closeOnSubmit: false },
        actions: {
            save: VisageEditor.prototype._onSave,
            toggleField: VisageEditor.prototype._onToggleField,
            openFilePicker: VisageEditor.prototype._onOpenFilePicker,
            openTokenizer: VisageEditor.prototype._onOpenTokenizer,
            resetSettings: VisageEditor.prototype._onResetSettings,
            zoomIn: VisageEditor.prototype._onZoomIn,
            zoomOut: VisageEditor.prototype._onZoomOut,
            resetZoom: VisageEditor.prototype._onResetZoom,
            toggleGrid: VisageEditor.prototype._onToggleGrid,
            addVisual: VisageEditor.prototype._onAddVisual,
            addAudio: VisageEditor.prototype._onAddAudio,
            editEffect: VisageEditor.prototype._onEditEffect,
            selectToken: VisageEditor.prototype._onSelectToken,
            setEditorView: VisageEditor.prototype._onSetEditorView,
            toggleAllSections: VisageEditor.prototype._onToggleAllSections,
            copyFromToken: VisageEditor.prototype._onCopyFromToken,
            clearSettings: VisageEditor.prototype._onClearSettings,
            deleteEffect: VisageEditor.prototype._onDeleteEffect,
            toggleEffect: VisageEditor.prototype._onToggleEffect,
            toggleLoop: VisageEditor.prototype._onToggleLoop,
            replayPreview: VisageEditor.prototype._onReplayPreview,
            openSequencerDatabase: VisageEditor.prototype._onOpenSequencerDatabase,
            setSwitchState: VisageEditor.prototype._onSetSwitchState,
            editLight: VisageEditor.prototype._onEditLight,
            editRing: VisageEditor.prototype._onEditRing,
            toggleAutomation: VisageEditor.prototype._onToggleAutomation,
            toggleLogic: VisageEditor.prototype._onToggleLogic,
            addCondition: VisageEditor.prototype._onAddCondition,
            deleteCondition: VisageEditor.prototype._onDeleteCondition,
            openAttributePicker: VisageEditor.prototype._onOpenAttributePicker,
            openEffectTestPicker: VisageEditor.prototype._onOpenEffectTestPicker,
            addConditionTest: VisageEditor.prototype._onAddConditionTest,
            removeConditionTest: VisageEditor.prototype._onRemoveConditionTest,
            measureArt: VisageEditor.prototype._onMeasureArt,
            toggleCondition: VisageEditor.prototype._onToggleCondition,
            openTimeline: VisageEditor.prototype._onOpenTimeline,
            addTmfx: VisageEditor.prototype._onAddTmfx,
            addMacro: VisageEditor.prototype._onAddMacro,
            formatTmfxPayload: VisageEditor.prototype._onFormatTmfxPayload,
        },
    };

    static PARTS = {
        form: {
            template: "modules/visage/templates/visage-editor.hbs",
            // Scroll positions kept across re-renders, so selecting a layer does not jump the lists
            scrollable: [".visage-layers-list", ".visage-inspector-panel", ".visage-automation-body"],
        },
    };

    get title() {
        if (this.isLocal) {
            return this.visageId
                ? game.i18n.format("VISAGE.GlobalEditor.Title.Local", {
                      name: this._currentLabel || "Visage",
                  })
                : game.i18n.localize("VISAGE.GlobalEditor.TitleNew.Local");
        }
        return this.visageId
            ? game.i18n.format("VISAGE.GlobalEditor.TitleEdit", {
                  name: this._currentLabel || "Visage",
              })
            : game.i18n.localize("VISAGE.GlobalEditor.TitleNew.Global");
    }

    // ==========================================
    // 2. CORE LIFECYCLE
    // ==========================================

    /**
     * Captures the form before every re-render so unsaved edits survive it. A caller that has
     * already captured the form and changed the captured data (such as copying from a token)
     * sets _keepPreservedData so its changes are not overwritten by a fresh capture.
     */
    async render(options) {
        if (this.rendered && !this._keepPreservedData) this._preservedData = this._prepareSaveData();
        this._keepPreservedData = false;
        return super.render(options);
    }

    _onFirstRender(context, options) {
        super._onFirstRender?.(context, options);

        // Parts of the editor read the token selected on the canvas (the global editor's copy
        // buttons, and the radius reading and preview, which check a path against the selected
        // token's actor), so they follow the selection while the editor is open
        const onSelectionChanged = foundry.utils.debounce(() => this._onCanvasSelectionChanged(), SELECTION_REFRESH_DEBOUNCE_MS);
        this._controlTokenHook = Hooks.on("controlToken", onSelectionChanged);
    }

    /**
     * Brings everything that depends on the canvas selection up to date, without a re-render
     * (which would take the focus from a field being typed in). The preview is only redrawn when
     * an effect is sized by radius, as nothing else in it depends on the selection.
     * @private
     */
    _onCanvasSelectionChanged() {
        if (!this.rendered) return;
        this._refreshCopyButtons();
        this._refreshRadiusSample();
        this._refreshStatusOptions();
    }

    /**
     * Rebuilds the status lists of the automation's status conditions in place when the canvas
     * selection changes, so a global Visage offers the Active Effects of the token just selected
     * (see _getStatusEffectOptions). Rebuilt in place rather than by a re-render, so a field being
     * typed in keeps its focus. Each list keeps the value it shows, even one the new selection
     * doesn't have.
     * @private
     */
    _refreshStatusOptions() {
        for (const select of this.element.querySelectorAll(".visage-condition-card select[name$='.statusId']")) {
            const current = select.value;
            // The first option is "Custom or None", which isn't one of the listed statuses
            const noneOption = select.options[0];
            const options = this._getStatusEffectOptions([current]).map(({ value, label }) => new Option(label, value, false, value === current));
            select.replaceChildren(noneOption, ...options);
            select.value = current;
        }
    }

    /**
     * Brings everything that depends on the radius sample (see _radiusSample) up to date, without
     * a re-render: the reading line, and the preview when an effect is sized by radius (the
     * preview redraw also brings the art fit line up to date, see _updatePreview).
     * @private
     */
    _refreshRadiusSample() {
        this._refreshRadiusReading();
        if (this._effects?.some((effect) => VisageDataPaths.readsRadius(effect))) this._updatePreview();
    }

    /**
     * Keeps the editor open while Tokenizer 2 is open from it (see _warnIfTokenizerOpen). Every
     * way of closing (the header button, Escape, closing after a save) passes through here.
     * options.force closes it anyway, for callers that must not be refused.
     */
    async close(options = {}) {
        if (!options.force && this._warnIfTokenizerOpen()) return this;
        return super.close(options);
    }

    async _onClose(options) {
        if (this._controlTokenHook !== undefined) Hooks.off("controlToken", this._controlTokenHook);

        // 1. Audio preview cleanup
        if (this._mediaController) this._mediaController.stopAll();

        // 2. Timeline window cleanup
        if (this._timelineApp?.rendered) {
            this._timelineApp.close();
        }

        return super._onClose(options);
    }

    async _prepareContext(_options) {
        // 1. Fetch & Initialise Base Data
        const baseData = this._getInitialData();
        // The Visage no longer exists, so there is nothing to keep the editor open for
        if (!baseData) return this.close({ force: true });

        // PREVENT ZOMBIE DATA: The snapshot's 'changes' object is the single source
        // of truth for the form state. Overwrite the merged changes completely
        // to ensure unchecked fields stay dead during re-renders.
        let data = this._preservedData
            ? foundry.utils.mergeObject(baseData, this._preservedData, {
                  inplace: false,
              })
            : baseData;

        if (this._preservedData) {
            data.changes = foundry.utils.deepClone(this._preservedData.changes);
        }

        this._syncMemoryDefaults(data);

        // 2. Build Transformations
        let rawImg = data.changes?.texture?.src || "";
        const context = await this._presentationContext(data, { isActive: false });
        const inspectorData = this._buildInspectorContext();
        const stageData = this._buildStagePreviewContext(data.changes || {}, context);

        // 3. Collect Global Categories & Tags
        const allVisages = VisageData.globals;
        const categorySet = new Set();
        const tagSet = new Set();
        allVisages.forEach((v) => {
            if (v.category) categorySet.add(v.category);
            if (v.tags && Array.isArray(v.tags)) v.tags.forEach((t) => tagSet.add(t));
        });

        // 4. Input Preparation Helpers
        const prep = (val, def) => ({
            value: val ?? def,
            active: val !== null && val !== undefined && val !== "",
        });
        const c = data.changes || {};

        // Extract DAT Flags
        const datFlags = c.flags?.["dylans-animated-tokens"];

        return {
            ...context,
            isEdit: !!this.visageId,
            isLocal: this.isLocal,
            isGM: game.user.isGM,
            playerVisibility: data.playerVisibility ?? "visible",
            isDirty: this.isDirty,
            isPublic: data.public ?? false,
            categories: Array.from(categorySet).sort((a, b) => a.localeCompare(b)),
            allTags: Array.from(tagSet).sort((a, b) => a.localeCompare(b)),
            tagsString: (data.tags || []).join(","),
            mode: data.mode || (this.isLocal ? "identity" : "overlay"),
            appId: this.id,
            editorView: this._editorView,
            audience: { ...this._audienceContext(data.changes ?? {}, data.mode || (this.isLocal ? "identity" : "overlay")), suggestions: this._regionSuggestions() },
            canCopyFromToken: !!this._getCopySourceToken(),
            selectedLayer: this._selectedLayer,
            layers: this._buildLayersContext(),
            img: prep(rawImg, ""),
            portrait: prep(c.portrait, ""),
            light: {
                ...this._lightData,
                ...this._switchRowContext(this._lightData),
                localizedAnimation: this._getLocalizedLightAnim(),
            },
            lightAnimationOptions: this._getLightAnimationOptions(),
            ring: {
                ...this._ringData,
                ...VisageData.prepareRingContext(this._ringData),
                ...this._switchRowContext(this._ringData),
            },
            ringSubjectTexture: {
                active: this._ringOn && !!this._ringData.subject?.texture,
            },
            inspector: inspectorData,
            automation: this._automationData,
            automationConditions: this._buildConditionsContext(),
            automationSummary: VisageAutomationText.describe(this._automationData),
            statusEffects: this._getStatusEffectOptions(this._savedStatusIds()),
            weatherEffects: this._getWeatherOptions(),
            scale: {
                value: Math.round((c.scale ?? 1) * 100),
                active: c.scale != null,
            },
            anchor: {
                active: c.texture?.anchorX != null || c.texture?.anchorY != null,
                x: c.texture?.anchorX ?? 0.5,
                y: c.texture?.anchorY ?? 0.5,
            },
            fitOptions: this._getFitOptions(),
            fit: prep(c.texture?.fit, "contain"),
            isFlippedX: { value: c.mirrorX, active: c.mirrorX != null },
            isFlippedY: { value: c.mirrorY, active: c.mirrorY != null },
            alpha: {
                value: c.alpha !== undefined && c.alpha !== null ? Math.round(c.alpha * 100) : 100,
                active: c.alpha != null,
            },
            lockRotation: (() => {
                let value = "";
                if (c.lockRotation === true) value = "true";
                else if (c.lockRotation === false) value = "false";
                return {
                    value,
                    active: c.lockRotation !== null && c.lockRotation !== undefined,
                };
            })(),
            animateTransition: (() => {
                let value = "";
                if (c.animateTransition === true) value = "true";
                else if (c.animateTransition === false) value = "false";
                return {
                    value,
                    active: c.animateTransition !== null && c.animateTransition !== undefined,
                };
            })(),
            width: prep(c.width, 1),
            height: prep(c.height, 1),
            depth: prep(c.depth, 1),
            disposition: prep(c.disposition, 0),
            nameOverride: prep(c.name, ""),
            hasSequencer: VisageUtilities.hasSequencer,
            hasTmfx: VisageTokenMagic.isActive,
            tmfxPresets: await VisageTokenMagic.getAvailablePresets(),
            easingChoices: this._getEasingChoices(),
            preview: stageData,

            // DAT Context
            isDATActive: VisageDAT.isActive,
            dat: {
                active: !!datFlags,
                spritesheet: datFlags?.spritesheet ?? false,
                sheetsrc: datFlags?.sheetsrc ?? "",
                sheetstyle: datFlags?.sheetstyle ?? "dlru",
                separateidle: datFlags?.separateidle ?? false,
            },

            // RMU Context
            isRMUActive: VisageRMU.isActive,
            rmu: this._rmuData,

            // Tokenizer 2 Context
            isTokenizerAvailable: VisageTokenizer.isAvailable,
            isTokenizerBusy: this._tokenizerBusy,
        };
    }

    _onRender(context, _options) {
        this._isReady = false;

        VisageUtilities.applyVisageTheme(this.element, this.isLocal);

        // --- 1. ROOT EVENT DELEGATION (Execute Once) ---
        if (!this._rootListenersBound) {
            this._dragDropManager.bind(this.element);
            this._sections.bind(this.element);
            this._bindAddMenuDismissal();

            // --- Global Drag & Drop for External Foundry Documents ---
            this.element.addEventListener("dragover", (e) => e.preventDefault());
            this.element.addEventListener(
                "drop",
                async (e) => {
                    try {
                        const dragDataText = e.dataTransfer.getData("text/plain");
                        if (!dragDataText) return;

                        const data = JSON.parse(dragDataText);

                        if (data?.type === "Macro" && data?.uuid) {
                            e.preventDefault();
                            e.stopPropagation();

                            if (typeof this._onDropMacro === "function") {
                                await this._onDropMacro(data.uuid);
                            }
                        }
                    } catch (err) {
                        console.debug("Visage | Silently ignoring non-JSON drag data.", err);
                    }
                },
                { capture: true },
            );

            // Text input debouncing
            const debouncedTextUpdate = foundry.utils.debounce(() => this._updatePreview(), 250);
            this.element.addEventListener("input", (e) => {
                if (e.target.matches("input[type='text'], input[type='number'], color-picker, textarea")) {
                    debouncedTextUpdate();
                }
            });

            // Range sliders. Delegated from the root element, which persists across re-renders,
            // so these are bound once however often the editor re-renders. Keeping the slider's
            // value chip, editable number and track fill in step is handled separately by the
            // document-level listener registered in main.js (VisageRangeDisplay); this listener
            // only covers the editor's own response. The preview is debounced because "input"
            // fires continuously while a slider is dragged.
            const debouncedSliderUpdate = foundry.utils.debounce(() => this._updatePreview(), SLIDER_PREVIEW_DEBOUNCE_MS);
            this.element.addEventListener("input", (e) => {
                if (!e.target.matches?.('input[type="range"]')) return;
                this._markDirty();
                debouncedSliderUpdate();
            });
            this.element.addEventListener("dblclick", (e) => {
                if (e.target.matches?.(VisageRangeDisplay.SLIDER_SELECTOR)) this._resetSliderDefault(e.target);
            });

            // A radius effect's "(fallback value)" note, reading line and warnings follow the radius
            // and path fields as they are typed in. Delegated from the root, so bound once.
            this.element.addEventListener("input", (e) => {
                if (e.target.matches?.('input[name="effectRadius"], input[name="effectRadiusPath"]')) this._refreshRadiusReading();
            });

            // The Audience view's heading and "In words" follow the region name as it's typed
            const debouncedAudienceRefresh = foundry.utils.debounce(() => this._refreshAudience(), 150);
            this.element.addEventListener("input", (e) => {
                if (e.target.matches?.('input[name="audienceRegion"]')) debouncedAudienceRefresh();
            });

            this._rootListenersBound = true;
        }

        // --- 2. CHILD NODE BINDINGS (Execute Every Render) ---

        // Bind Sub-systems
        this._bindTagInput();

        // Settings panel: restore which sections were collapsed and fill in their summaries
        this._sections.restore(this.element);
        this._refreshOverrideSummaries();

        const tmfxArea = this.element.querySelector('textarea[name="effectTmfxPayload"]');
        if (tmfxArea && context.inspector?.tmfxPayload) {
            tmfxArea.value = context.inspector.tmfxPayload;
        }

        this._updatePreview();
        this._bindStaticListeners();
        this._bindDynamicListeners();
        this._applyStageTransform();

        if (this._showGrid) {
            this.element.querySelector(".visage-live-preview-stage")?.classList.add("show-grid");
            const btn = this.element.querySelector('[data-action="toggleGrid"] i');
            if (btn) btn.className = "visage-icon grid-off";
        }

        requestAnimationFrame(() => {
            this._isReady = true;
        });
    }

    async _onChangeForm(formConfig, event) {
        this._markDirty();
        const targetName = event.target.name;

        // --- RMU LIGHTING UX SYNC ---
        if (VisageRMU.isActive && targetName?.startsWith("flags.rmu-lighting-vision")) {
            const formData = new FormData(this.element);
            const isMagical = formData.get("flags.rmu-lighting-vision.isMagical") === "on";
            const isUtter = formData.get("flags.rmu-lighting-vision.isUtter") === "on";
            const isConstant = formData.get("flags.rmu-lighting-vision.isConstant") === "on";

            // Rule 1: Constant strips Magical and Utter
            if (targetName.includes("isConstant") && isConstant) {
                const magEl = this.element.querySelector('[name="flags.rmu-lighting-vision.isMagical"]');
                const uttEl = this.element.querySelector('[name="flags.rmu-lighting-vision.isUtter"]');
                if (magEl?.checked) magEl.checked = false;
                if (uttEl?.checked) uttEl.checked = false;
            }

            // Rule 2: Constant cannot be enabled if Magical or Utter is checked
            if ((targetName.includes("isMagical") || targetName.includes("isUtter")) && (isMagical || isUtter)) {
                const conEl = this.element.querySelector('[name="flags.rmu-lighting-vision.isConstant"]');
                if (conEl?.checked) conEl.checked = false;
            }

            // Rule 3: Utter implies Magical
            if (targetName.includes("isUtter") && isUtter) {
                const magEl = this.element.querySelector('[name="flags.rmu-lighting-vision.isMagical"]');
                if (magEl && !magEl.checked) magEl.checked = true;
            }

            // Rule 4: Unchecking Magical strips Utter
            if (targetName.includes("isMagical") && !isMagical) {
                const uttEl = this.element.querySelector('[name="flags.rmu-lighting-vision.isUtter"]');
                if (uttEl?.checked) uttEl.checked = false;
            }
        }

        // Some fields change which form fields or layer rows exist (an automation condition's
        // type, or which side of the token an effect is drawn), so the editor re-renders
        const name = event.target.name ?? "";
        const changesFields = RERENDER_FIELDS.has(name) || RERENDER_CONDITION_FIELD.test(name) || event.target.dataset?.visageRerender !== undefined;
        if (changesFields) {
            this.render();
            return;
        }

        // For all other standard changes, fast-update the preview and the summaries. The preview
        // reads the form back into the editor's data, so the automation sentence is rebuilt after it.
        await this._updatePreview();
        this._refreshOverrideSummaries();
        this._refreshAutomationSummary();
        this._refreshAudience();
    }

    // --- Private Context Builders ---

    _getInitialData() {
        if (this.visageId) {
            const data = VisageData.getVisage(this.visageId, this.isLocal ? this.actor : null);
            if (data) this._currentLabel = data.label;
            return data;
        } else {
            // New Visages start with nothing set, local and global alike, so they only change what
            // the user chooses. "Copy from token" fills a layer from the token when wanted.
            this._currentLabel = "";
            return {
                label: game.i18n.localize("VISAGE.Editor.DefaultLabel"),
                category: "",
                tags: [],
                changes: {},
                public: false,
                mode: this.isLocal ? "identity" : "overlay",
            };
        }
    }

    _syncMemoryDefaults(data) {
        const c = data.changes || {};

        // Effects Sync
        if (this._effects === null) this._effects = c.effects ? foundry.utils.deepClone(c.effects) : [];

        // Light Data Sync
        if (this._lightData === null) {
            this._lightData = { ...defaultLightData(), ...c.light };
        }

        // Dynamic Ring Sync
        if (this._ringData === null) {
            const defaults = defaultRingData();
            this._ringData = c.ring
                ? foundry.utils.mergeObject(defaults, c.ring, {
                      inplace: false,
                  })
                : defaults;
        }

        // RMU Lighting Sync
        if (this._rmuData === null) {
            const defaultRmu = defaultRmuData();
            this._rmuData = c.flags?.["rmu-lighting-vision"] ? foundry.utils.mergeObject(defaultRmu, c.flags["rmu-lighting-vision"], { inplace: false }) : defaultRmu;
        }

        // Automation Sync
        if (this._automationData === null) {
            this._automationData = data.automation ? foundry.utils.deepClone(data.automation) : VisageData.getDefaultAutomation();
        }

        if (this._audienceData === undefined) {
            this._audienceData = data.audience ? foundry.utils.deepClone(data.audience) : null;
        }
    }

    /**
     * The layer whose settings are shown: the ring, the light, an effect, or (when none of
     * those is selected) the token itself. An effect id that no longer exists, for example after
     * the effect was deleted, falls back to the token.
     *
     * @returns {string} One of LAYERS.
     */
    get _selectedLayer() {
        if (this._editingRing) return LAYERS.RING;
        if (this._editingLight) return LAYERS.LIGHT;
        if (this._activeEffectId && this._effects?.some((e) => e.id === this._activeEffectId)) return LAYERS.EFFECT;
        return LAYERS.TOKEN;
    }

    /**
     * Selects a layer, clearing every other selection, and re-renders.
     *
     * @param {string} layer - One of LAYERS.
     * @param {string|null} [effectId=null] - The effect to select when layer is LAYERS.EFFECT.
     */
    _selectLayer(layer, effectId = null) {
        this._editingRing = layer === LAYERS.RING;
        this._editingLight = layer === LAYERS.LIGHT;
        this._activeEffectId = layer === LAYERS.EFFECT ? effectId : null;
        this._editorView = EDITOR_VIEWS.DESIGN;
        this.render();
    }

    /**
     * Groups the effects for the Layers list in the order they are drawn: above the token, below
     * the token, then audio, then the layers that cannot be previewed (TokenMagic filters and
     * macros). Within a group, effects keep their order in the effect array.
     *
     * @returns {{above: object[], below: object[], audio: object[], hidden: object[]}}
     */
    _buildLayersContext() {
        const rows = (this._effects || []).map((e) => this._formatEffectRow(e));
        return {
            above: rows.filter((row) => row.group === "above"),
            below: rows.filter((row) => row.group === "below"),
            audio: rows.filter((row) => row.group === "audio"),
            hidden: rows.filter((row) => row.group === "hidden"),
        };
    }

    /**
     * Prepares one effect for its row in the Layers list.
     * @private
     */
    _formatEffectRow(effect) {
        return {
            ...effect,
            group: this._getEffectGroup(effect),
            icon: EFFECT_ICONS[effect.type] ?? EFFECT_ICONS.visual,
            metaLabel: this._getEffectMetaText(effect),
            selected: effect.id === this._activeEffectId,
            radiusMissing: this._isRadiusMissing(effect),
        };
    }

    // ==========================================
    // RADIUS EFFECTS
    // ==========================================

    /**
     * Whether an effect sized by radius has neither a radius nor a path, so it would never play.
     * @private
     */
    _isRadiusMissing(effect) {
        return VisageDataPaths.readsRadius(effect) && VisageDataPaths.toNumber(effect.radius) === null && !(effect.radiusPath ?? "").trim();
    }

    /**
     * What a radius path is checked against in the editor: the selected token's actor, otherwise
     * the Visage's own actor (none for a global Visage with nothing selected), and the effects on
     * it that this Visage's status conditions match, found as the automation engine finds them.
     * @returns {{actor: Actor, effects: ActiveEffect[]}|null}
     * @private
     */
    _radiusSample() {
        const actor = this._sampleActor();
        if (!actor) return null;
        for (const condition of this._statusConditions()) {
            const effects = VisageDataPaths.matchingEffects(actor, condition);
            if (effects.length > 0) return { actor, effects };
        }
        return { actor, effects: [] };
    }

    /**
     * The actor the editor checks paths against: the selected token's, otherwise the Visage's own
     * (none for a global Visage with nothing selected). The selected token comes first because it
     * is the one the user is looking at, with the Active Effects it has right now.
     * @returns {Actor|null}
     * @private
     */
    _sampleActor() {
        return canvas.tokens?.controlled?.[0]?.actor ?? this.actor ?? null;
    }

    /**
     * This Visage's enabled "status is active" conditions: the ones that can trigger it with an
     * active effect, and so supply the effects an `@effect.` path reads from.
     * @returns {Object[]}
     * @private
     */
    _statusConditions() {
        return (this._automationData?.conditions ?? []).filter((condition) => !condition.disabled && condition.type === "status" && condition.operator === "active");
    }

    /**
     * The reading line under a radius path: what the path reads as on the sample (see
     * _radiusSample), or why it can't be used and what happens instead. Null when there is
     * nothing to say (a typed radius with no path). It only warns: nothing stops a Visage being
     * saved, as the data a path reads often doesn't exist until the effect is active.
     * @param {number|null} radius - The typed radius.
     * @param {string} path - The path, trimmed.
     * @returns {{state: string, icon: string, text: string}|null}
     * @private
     */
    _radiusReading(radius, path) {
        const t = (key, data) => (data ? game.i18n.format(`VISAGE.Editor.Effects.Reading.${key}`, data) : game.i18n.localize(`VISAGE.Editor.Effects.Reading.${key}`));
        const warning = (text) => ({ state: "warning", icon: "warning", text });

        if (!path) return radius === null ? warning(t("Neither")) : null;

        const sample = this._radiusSample();
        if (!sample) return { state: "", icon: "info", text: t("NoSample") };

        const fromEffects = VisageDataPaths.parse(path).source === "effect";
        const candidates = fromEffects ? sample.effects.map((effect) => ({ effect, value: VisageDataPaths.read(path, { effects: [effect] }) })) : [{ value: VisageDataPaths.read(path, { actor: sample.actor }) }];
        const found = candidates.filter((candidate) => candidate.value !== undefined);
        const numbers = found.map((candidate) => ({ ...candidate, number: VisageDataPaths.toNumber(candidate.value) })).filter((candidate) => candidate.number !== null);

        if (numbers.length > 0) {
            const best = numbers.reduce((largest, candidate) => (candidate.number > largest.number ? candidate : largest));
            const text = fromEffects ? t("FromEffect", { value: best.number, effect: best.effect.name, actor: sample.actor.name }) : t("FromActor", { value: best.number, actor: sample.actor.name });
            return { state: "found", icon: "check-circle", text };
        }

        const instead = t(radius === null ? "WontPlay" : "UsesRadius");
        if (found.length > 0) return warning(`${t("WrongType")} ${instead}`);
        return warning(`${t(this._notFoundKey(fromEffects, sample), { actor: sample.actor.name })} ${instead}`);
    }

    /**
     * Why a path found nothing on the sample. For an `@effect.` path there are three reasons, each
     * with a different fix: the Visage has no status condition (so nothing triggers it, and no
     * effect is ever read from), the sample has no effect the condition matches, or the matched
     * effects don't hold the path.
     * @private
     */
    _notFoundKey(fromEffects, sample) {
        if (!fromEffects) return "NotFoundActor";
        if (this._statusConditions().length === 0) return "NoStatusCondition";
        if (sample.effects.length === 0) return "NoMatchingEffect";
        return "NotFoundEffect";
    }

    /**
     * Brings the radius fields' surroundings up to date as they are typed in, without a re-render
     * (which would take the focus away): the "(fallback value)" note, the reading line, the
     * warning outlines, and the warning icon on the effect's row in the Layers list.
     * @private
     */
    _refreshRadiusReading() {
        const radiusInput = this.element.querySelector('input[name="effectRadius"]');
        const pathInput = this.element.querySelector('input[name="effectRadiusPath"]');
        if (!radiusInput || !pathInput) return;

        const radius = VisageDataPaths.toNumber(radiusInput.value);
        const path = pathInput.value.trim();
        const missing = radius === null && !path;

        this.element.querySelector(".visage-radius-fallback")?.toggleAttribute("hidden", !path);
        radiusInput.classList.toggle("visage-input-warning", missing);
        pathInput.classList.toggle("visage-input-warning", missing);

        const reading = this._radiusReading(radius, path);
        const line = this.element.querySelector(".visage-radius-reading");
        if (line) {
            line.hidden = !reading;
            line.className = `visage-reading ${reading?.state ?? ""}`.trim();
            line.querySelector(".visage-icon").className = `visage-icon ${reading?.icon ?? ""}`.trim();
            line.querySelector(".visage-reading-text").textContent = reading?.text ?? "";
        }

        this._setRowRadiusWarning(this._activeEffectId, missing);
    }

    /**
     * Shows or hides the "no radius" warning icon on an effect's row in the Layers list.
     * @private
     */
    _setRowRadiusWarning(effectId, missing) {
        const row = this.element.querySelector(`.visage-layer[data-id="${effectId}"]`);
        if (!row) return;
        const existing = row.querySelector(".visage-layer-warning");
        if (!missing) return existing?.remove();
        if (existing) return;

        const label = game.i18n.localize("VISAGE.Editor.Effects.NoRadiusWarning");
        const icon = document.createElement("i");
        icon.className = "visage-icon warning visage-layer-warning";
        icon.setAttribute("role", "img");
        icon.setAttribute("aria-label", label);
        icon.dataset.tooltip = label;
        row.querySelector(".visage-layer-eye")?.before(icon);
    }

    /**
     * The scale at which the preview stage draws an effect sized by radius, relative to the
     * token: its diameter in squares at PREVIEW_GRID_DISTANCE per square, over the token's size in
     * squares. The radius is the one the effect would get on the sample (see _radiusSample), or
     * its typed radius; with neither it isn't drawn.
     * @private
     */
    _previewRadiusScale(effect) {
        const diameter = this._previewRadiusDiameter(effect);
        if (diameter === null) return 0;
        return diameter / this._previewArtFill(effect) / (this._previewTokenSize || 1);
    }

    /**
     * The diameter, in squares at PREVIEW_GRID_DISTANCE per square, of the circle an effect sized
     * by radius covers in the preview: the radius it would get on the sample (see _radiusSample),
     * or its typed radius. Null with neither.
     * @private
     */
    _previewRadiusDiameter(effect) {
        const { number } = VisageDataPaths.resolveEffectRadius(effect, this._radiusSample() ?? {});
        return number > 0 ? (2 * number) / PREVIEW_GRID_DISTANCE : null;
    }

    /**
     * The file a visual effect previews. A path naming several files (a database path, or a file
     * pattern) gets a new pick each time the effect is applied, so the preview can't show the file
     * the canvas will play; it picks one of its own, kept per effect and path while the editor is
     * open (or until the preview is replayed, see _onReplayPreview), so the preview and the art fit line
     * don't change file on every redraw.
     *
     * A database or file path is picked here (see VisageArtFit.pickFile). A file pattern is looked
     * up on the server, which takes a moment, so it is picked before the preview is built (see
     * _pickPatternFiles) and is null until then. Null too when the path names no file Visage can
     * pick.
     * @private
     */
    _previewFile(effect) {
        this._previewPicks ??= new Map();
        const kept = this._previewPicks.get(effect.id);
        if (kept?.path === effect.path) return kept.file;
        if (VisageArtFit.isFilePattern(effect.path)) return null;

        const file = VisageArtFit.pickFile(effect.path);
        this._previewPicks.set(effect.id, { path: effect.path, file });
        return file;
    }

    /**
     * Picks a file for each visual effect whose path is a file pattern and has no pick yet (see
     * _previewFile), with the wildcard lookup the token's own image uses.
     * @param {Object[]} effects - The visual effects being previewed.
     * @private
     */
    async _pickPatternFiles(effects) {
        this._previewPicks ??= new Map();
        for (const effect of effects) {
            if (!VisageArtFit.isFilePattern(effect.path) || this._previewPicks.get(effect.id)?.path === effect.path) continue;
            const file = await VisageUtilities.resolvePath(effect.path);
            this._previewPicks.set(effect.id, { path: effect.path, file: file || null });
        }
    }

    /**
     * The file an image path previews: the token image, the portrait or the ring's subject. A file
     * pattern (a wildcard) is looked up on the server and the pick is kept per path, so the
     * preview doesn't show a different image on every redraw (see _onReplayPreview for a new
     * pick). As on the canvas, where the pick is made when the Visage is applied and kept until it
     * is applied again. Any other path is returned as it is.
     * @param {string} path
     * @returns {Promise<string|null>}
     * @private
     */
    _previewImage(path) {
        if (!VisageArtFit.isFilePattern(path)) return VisageUtilities.resolvePath(path);
        this._imagePicks ??= new Map();
        // The promise is kept, so redraws asking at the same moment share one lookup
        if (!this._imagePicks.has(path)) this._imagePicks.set(path, VisageUtilities.resolvePath(path));
        return this._imagePicks.get(path);
    }

    /** Builds the presentation context with the preview's kept image picks (see _previewImage). @private */
    _presentationContext(data, options = {}) {
        return VisageData.buildPresentationContext(data, { ...options, resolvePath: (path) => this._previewImage(path) });
    }

    /**
     * How far out a radius effect's previewed art reaches (see VisageArtFit.measure), or 1 (its
     * frame on the radius) when fitting is off, or until the art is measured, or when it can't be.
     * @private
     */
    _previewArtFill(effect) {
        // A file pattern's art isn't fitted on the canvas (see Visage._fitRadiusArt), so not here either
        if (effect.fitArt === false || VisageArtFit.isFilePattern(effect.path)) return 1;
        const file = this._previewFile(effect);
        const { fill } = file ? VisageArtFit.peek(file) : { fill: null };
        return fill > 0 ? fill : 1;
    }

    /**
     * The line under "Fit the art to the radius": how far out the previewed art reaches, that it is
     * being measured, or why it can't be fitted and what happens instead. Asking for it starts the
     * measurement when the art hasn't been measured yet. Null when fitting is off or there is no
     * art to fit.
     * @returns {{state: string, icon: string, text: string}|null}
     * @private
     */
    _artFitStatus(effect) {
        if (effect.fitArt === false || !effect.path) return null;
        const t = (key, data) => (data ? game.i18n.format(`VISAGE.Editor.Effects.ArtFit.${key}`, data) : game.i18n.localize(`VISAGE.Editor.Effects.ArtFit.${key}`));

        if (VisageArtFit.isFilePattern(effect.path)) return { state: "warning", icon: "warning", text: t("FilePattern") };
        const file = this._previewFile(effect);
        if (!file) return null;

        const { measured, fill } = VisageArtFit.peek(file);
        if (!measured) {
            this._measureArtFor(file);
            return { state: "", icon: "info", text: t("Measuring") };
        }
        if (fill === null) return { state: "warning", icon: "warning", text: t("Failed") };

        const count = VisageArtFit.candidates(effect.path).length;
        const measuredText = t("Measured", { percent: Math.round(fill * 100) });
        const text = count > 1 ? `${measuredText} ${t("OneOf", { count })}` : measuredText;
        return { state: "found", icon: "check-circle", text };
    }

    /**
     * Measures a file for the preview, then redraws the preview (and with it the art fit line) at
     * the measured size. A file already being measured isn't asked for twice.
     * @private
     */
    _measureArtFor(file) {
        this._artMeasures ??= new Set();
        if (this._artMeasures.has(file)) return;
        this._artMeasures.add(file);
        VisageArtFit.measure(file).then(() => {
            this._artMeasures.delete(file);
            if (this.rendered) this._updatePreview();
        });
    }

    /**
     * Brings the art fit line and the "Measure again" button up to date without a re-render.
     * @private
     */
    _refreshArtFit() {
        const effect = this._effects?.find((e) => e.id === this._activeEffectId);
        const line = this.element?.querySelector(".visage-art-fit-reading");
        if (!effect || !line) return;

        const status = this._artFitStatus(effect);
        line.hidden = !status;
        line.className = `visage-reading visage-art-fit-reading ${status?.state ?? ""}`.trim();
        line.querySelector(".visage-icon").className = `visage-icon ${status?.icon ?? ""}`.trim();
        line.querySelector(".visage-reading-text").textContent = status?.text ?? "";
        this.element.querySelector('[data-action="measureArt"]')?.toggleAttribute("hidden", !status);
    }

    /**
     * Measures the selected effect's previewed art again, for art replaced on the server since it
     * was measured. This also clears the measurement this client uses when the effect is applied.
     * @private
     */
    _onMeasureArt() {
        const effect = this._effects?.find((e) => e.id === this._activeEffectId);
        const file = effect ? this._previewFile(effect) : null;
        if (!file) return;
        VisageArtFit.forget(file);
        this._refreshArtFit();
    }

    /**
     * The Layers list group an effect belongs to.
     * @private
     */
    _getEffectGroup(effect) {
        if (effect.type === "visual") return effect.zOrder === "below" ? "below" : "above";
        if (effect.type === "audio") return "audio";
        return "hidden";
    }

    /**
     * The title, icon and header controls of the settings panel for the selected layer.
     * @private
     */
    _buildSettingsHeaderContext(effect) {
        if (this._editingRing) {
            return { icon: "visage-icon ring", title: game.i18n.localize("VISAGE.Editor.Tabs.Ring"), switch: this._switchChoicesContext(LAYERS.RING, this._ringData) };
        }
        if (this._editingLight) {
            return { icon: "visage-icon light", title: game.i18n.localize("VISAGE.Editor.Light.Title"), switch: this._switchChoicesContext(LAYERS.LIGHT, this._lightData) };
        }
        if (!effect) return {};

        return {
            icon: EFFECT_ICONS[effect.type] ?? EFFECT_ICONS.visual,
            title: effect.label || game.i18n.localize("VISAGE.Editor.Effects.SettingsTitle"),
            canLoop: LOOPABLE_EFFECT_TYPES.has(effect.type),
            disabled: !!effect.disabled,
            isOff: !!effect.disabled,
        };
    }

    _buildInspectorContext() {
        const inspectorData = {
            // Enables the timeline button: there is something with timing to show
            hasEffects: this._effects.length > 0 || this._lightOn || this._ringOn,
            type: null,
        };

        const selectedEffect = this._editingRing || this._editingLight ? null : this._effects.find((e) => e.id === this._activeEffectId);
        Object.assign(inspectorData, this._buildSettingsHeaderContext(selectedEffect));

        if (this._editingRing) inspectorData.type = "ring";
        else if (this._editingLight) {
            inspectorData.type = "light";
            foundry.utils.mergeObject(inspectorData, {
                dim: this._lightData.dim,
                bright: this._lightData.bright,
                color: this._lightData.color,
                alpha: this._lightData.alpha,
                animation: this._lightData.animation,
            });
        } else if (this._activeEffectId) {
            const effect = this._effects.find((e) => e.id === this._activeEffectId);
            if (effect) {
                foundry.utils.mergeObject(inspectorData, {
                    id: effect.id,
                    label: effect.label,
                    path: effect.path,
                    type: effect.type,
                    scale: Math.round((effect.scale ?? 1) * 100),
                    sizeMode: effect.sizeMode ?? "scale",
                    radius: effect.radius ?? "",
                    radiusPath: effect.radiusPath ?? "",
                    fitArt: effect.fitArt ?? true,
                    opacity: effect.opacity ?? 1,
                    rotation: effect.rotation ?? 0,
                    rotationRandom: effect.rotationRandom ?? false,
                    bindRotation: effect.bindRotation ?? true,
                    tint: effect.tint || null,
                    zOrder: effect.zOrder ?? "above",
                    blendMode: effect.blendMode || "normal",
                    bindToSprite: effect.bindToSprite ?? true,
                    offsetX: effect.offsetX ?? 0,
                    offsetY: effect.offsetY ?? 0,
                    loop: effect.loop ?? true,
                    delay: effect.delay || 0,
                    fadeIn: effect.fadeIn || 0,
                    fadeOut: effect.fadeOut || 0,
                    uuid: effect.uuid || "",
                    tmfxPreset: effect.tmfxPreset || "",
                    tmfxPayload: effect.tmfxPayload || "",
                    maskToToken: effect.maskToToken ?? false,
                    constrainedByWalls: effect.constrainedByWalls ?? false,
                    fadeEase: effect.fadeEase || "",
                    scaleIn: effect.scaleIn ?? "",
                    scaleInDuration: effect.scaleInDuration || "",
                    scaleEase: effect.scaleEase || "",
                });

                if (VisageDataPaths.readsRadius(effect)) {
                    inspectorData.radiusMissing = this._isRadiusMissing(effect);
                    inspectorData.reading = this._radiusReading(VisageDataPaths.toNumber(effect.radius), (effect.radiusPath ?? "").trim());
                    inspectorData.artFit = this._artFitStatus(effect);
                }

                // Calculate if the Advanced drawer should be highlighted green
                inspectorData.hasAdvancedSettings = !!(
                    inspectorData.maskToToken ||
                    inspectorData.constrainedByWalls ||
                    inspectorData.fadeEase ||
                    inspectorData.scaleEase ||
                    inspectorData.scaleIn !== ""
                );
            }
        }
        return inspectorData;
    }

    /**
     * The automation conditions prepared for their cards. Each gets the localisation key of its
     * type for the card heading; the conditions themselves are left untouched, so nothing extra is
     * saved with them.
     *
     * @returns {object[]}
     */
    _buildConditionsContext() {
        return (this._automationData?.conditions ?? []).map((c) => ({
            ...c,
            typeKey: `VISAGE.Editor.Triggers.Type${c.type.charAt(0).toUpperCase()}${c.type.slice(1)}`,
        }));
    }

    _buildStagePreviewContext(c, context) {
        const gridDist = canvas.scene?.grid?.distance || 5;
        const lMax = Math.max(this._lightData?.dim || 0, this._lightData?.bright || 0);
        const sizeRatio = lMax > 0 ? (lMax * 2) / gridDist / (c.width || 1) : 1;
        const brightPct = lMax > 0 ? ((this._lightData?.bright || 0) / lMax) * 100 : 0;
        const speed = this._lightData.animation?.speed ?? 5;

        return {
            ...context.meta,
            img: context.resolvedPath,
            name: c.name,
            isVideo: context.isVideo,
            flipX: context.isFlippedX,
            flipY: context.isFlippedY,
            alpha: c.alpha ?? 1,
            hasLight: this._lightOn,
            lightColor: this._lightData.color,
            lightAlpha: this._lightData.alpha ?? 0.5,
            lightDim: this._lightData.dim,
            lightBright: this._lightData.bright,
            lightSizePct: sizeRatio * 100,
            lightBrightPct: brightPct,
            lightAnimType: this._lightData.animation?.type || "",
            lightAnimDuration: Math.max(0.5, (11 - speed) * 0.35) + "s",
        };
    }

    // ==========================================
    // 3. STATE & DATA MANAGEMENT
    // ==========================================

    /**
     * Gathers raw form data and internal state, passing it through the DataModel
     * for strict validation and sanitisation before saving.
     * @private
     */
    _prepareSaveData() {
        const formData = new foundry.applications.ux.FormDataExtended(this.element).object;

        // 1. Sync internal state from form inputs
        this._syncLightState(formData);
        this._syncEffectState(formData);
        this._syncRingState(formData);
        this._syncAutomationState(formData);
        this._syncAudienceState(formData);
        this._syncRMUState(formData);

        // -----------------------------------------------------------
        // THIRD-PARTY INTEGRATION ROUTING & PRESERVATION
        // -----------------------------------------------------------

        // Aggressively scrub HTML flat keys
        // FormDataExtended generates flat keys (e.g. "flags.rmu-lighting-vision.baseIllumination").
        // We must eradicate these before evaluation, otherwise they bypass our nested deletions
        // and force ghost data into the DataModel payload.
        for (const key of Object.keys(formData)) {
            if (key.startsWith("flags.rmu-lighting-vision")) {
                delete formData[key];
            }
        }

        // RMU Lighting Preservation
        if (VisageRMU.isActive && this._rmuData) {
            // ONLY inject RMU flags if the Visage is actively asserting a Light override
            if (this._lightOn) {
                const isRmuEmpty = this._rmuData.baseIllumination === "-1" && !this._rmuData.isMagical && !this._rmuData.isUtter && !this._rmuData.isConstant;

                if (isRmuEmpty) {
                    // Scrub the empty RMU data so it saves as a pure native Foundry light
                    if (formData.flags) delete formData.flags["rmu-lighting-vision"];
                } else {
                    formData.flags = formData.flags || {};
                    formData.flags["rmu-lighting-vision"] = this._rmuData;
                }
            } else {
                // If light is disabled, ensure we don't accidentally push an empty RMU object
                if (formData.flags) delete formData.flags["rmu-lighting-vision"];
            }
        } else if (!VisageRMU.isActive && this._preservedData?.changes?.flags?.["rmu-lighting-vision"]) {
            // Module is disabled, but we have legacy data to preserve
            formData.flags = formData.flags || {};
            formData.flags["rmu-lighting-vision"] = this._preservedData.changes.flags["rmu-lighting-vision"];
        }

        // DAT Preservation
        if (!VisageDAT.isActive && this._preservedData?.changes?.flags?.["dylans-animated-tokens"]) {
            formData.flags = formData.flags || {};
            formData.flags["dylans-animated-tokens"] = this._preservedData.changes.flags["dylans-animated-tokens"];

            // Spoof the checkbox state so the cleanup block below ignores it
            formData.dat_active = true;
        }

        // 2. Enforce Active States (UX Cleanup)
        // If the UI is rendered and the user explicitly unchecks the activation box, scrub the data.
        if (!formData.dat_active && formData.flags?.["dylans-animated-tokens"]) {
            delete formData.flags["dylans-animated-tokens"];
        }

        // Retrieve the preserved texture state to avoid destroying hidden scales/flips
        const preservedTexture = this._preservedData?.changes?.texture || {};
        const rootScale = formData.scale !== undefined && formData.scale !== "" && formData.scale !== null ? Number(formData.scale) / 100 : null;

        const texturePayload = {
            ...preservedTexture, // Preserve native scales if they exist
            src: formData.img_active ? formData.img : null,
            anchorX: formData.anchor_active && formData.anchorX !== "" && !Number.isNaN(Number.parseFloat(formData.anchorX)) ? Number.parseFloat(formData.anchorX) : null,
            anchorY: formData.anchor_active && formData.anchorY !== "" && !Number.isNaN(Number.parseFloat(formData.anchorY)) ? Number.parseFloat(formData.anchorY) : null,
            fit: formData.fit_active && formData.fit !== "" ? formData.fit : null,
            scaleX: rootScale === null ? null : (preservedTexture.scaleX ?? 1),
            scaleY: rootScale === null ? null : (preservedTexture.scaleY ?? 1),
        };

        // Aggressive cleanup: if saving as an Overlay without a root scale, eradicate the background texture scales
        if (formData.mode === "overlay" && rootScale === null) {
            texturePayload.scaleX = null;
            texturePayload.scaleY = null;
        }

        // Safely extract visibility or fall back to memory if the inputs were not rendered (e.g. Player editing)
        const fallbackVisibility = this._preservedData?.playerVisibility || this._getInitialData()?.playerVisibility || "visible";

        // 2. Assemble the raw payload matching the DataModel's root structure
        const rawPayload = {
            id: this.visageId,
            label: formData.label,
            category: formData.category,
            tags: formData.tags ? formData.tags.split(",").filter((t) => t.trim()) : [],
            mode: formData.mode,
            public: formData.public === "true",
            playerVisibility: formData.playerVisibility || fallbackVisibility,
            automation: this._automationData,
            audience: this._audienceData ?? null,
            changes: {
                ...formData,
                name: formData.nameOverride_active && formData.nameOverride !== "" ? formData.nameOverride : null,
                scale: rootScale,
                alpha: formData.alpha !== undefined && formData.alpha !== "" && formData.alpha !== null ? Number(formData.alpha) / 100 : null,
                texture: texturePayload,
                mirrorX: formData.isFlippedX === undefined || formData.isFlippedX === "" ? null : formData.isFlippedX === "true",
                mirrorY: formData.isFlippedY === undefined || formData.isFlippedY === "" ? null : formData.isFlippedY === "true",
                lockRotation: formData.lockRotation === undefined || formData.lockRotation === "" ? null : formData.lockRotation === "true",
                animateTransition: formData.animateTransition === undefined || formData.animateTransition === "" ? null : formData.animateTransition === "true",
                light: this._lightData,
                ring: this._ringData,
                // Switched-off effects are saved with disabled: true, so they keep their settings
                // and can be switched on again later; playback and the effect summaries skip them
                effects: this._effects,
            },
        };

        const validatedModel = new VisageDataModel(rawPayload);

        return validatedModel.toObject();
    }

    /** @private */
    _syncLightState(formData) {
        // Guard clause: if light data isn't present in this form submission, abort
        if (foundry.utils.getProperty(formData, "light.color") === undefined) return;

        // 1. Sync standard light properties
        const numericKeys = ["dim", "bright", "alpha", "angle", "luminosity", "priority"];
        for (const key of numericKeys) {
            const rawValue = foundry.utils.getProperty(formData, `light.${key}`);
            if (rawValue !== undefined && rawValue !== "") {
                this._lightData[key] = rawValue;
            }
        }

        // 2. Sync Color
        const color = foundry.utils.getProperty(formData, "light.color");
        if (color !== undefined && color !== "") {
            this._lightData.color = color;
        }

        // 3. Sync Animation
        const animType = foundry.utils.getProperty(formData, "light.animation.type");
        if (animType !== undefined && animType !== "") {
            this._lightData.animation = this._lightData.animation || {};
            this._lightData.animation.type = animType;

            const speed = foundry.utils.getProperty(formData, "light.animation.speed");
            if (speed !== undefined && speed !== "") {
                this._lightData.animation.speed = speed;
            }

            const intensity = foundry.utils.getProperty(formData, "light.animation.intensity");
            if (intensity !== undefined && intensity !== "") {
                this._lightData.animation.intensity = intensity;
            }
        }
    }

    /** @private */
    _syncRMUState(formData) {
        // If the inspector is closed, rely on the persistent memory cache
        if (!formData.rmu_active) return;

        // Safely expand the flat keys generated by FormDataExtended
        const expanded = foundry.utils.expandObject(formData);
        const rmuFlags = expanded.flags?.["rmu-lighting-vision"] || {};

        this._rmuData.baseIllumination = rmuFlags.baseIllumination ?? "-1";
        // Explicitly cast to boolean to handle FormData omitting unchecked boxes
        this._rmuData.isMagical = !!rmuFlags.isMagical;
        this._rmuData.isUtter = !!rmuFlags.isUtter;
        this._rmuData.isConstant = !!rmuFlags.isConstant;
    }

    /** @private */
    _syncEffectState(formData) {
        const renderedEffectId = formData["inspector.effectId"];
        if (!renderedEffectId) return;

        const activeEffect = this._effects.find((e) => e.id === renderedEffectId);
        if (!activeEffect) return;

        if (formData.effectLabel !== undefined) activeEffect.label = formData.effectLabel;
        if (formData.effectPath !== undefined) activeEffect.path = formData.effectPath;

        // Delegate to flat helpers to eliminate switch-statement complexity
        if (activeEffect.type === "visual") this._syncVisualEffect(activeEffect, formData);
        else if (activeEffect.type === "audio") this._syncAudioEffect(activeEffect, formData);
        else if (activeEffect.type === "macro") this._syncMacroEffect(activeEffect, formData);
        else if (activeEffect.type === "tmfx") this._syncTmfxEffect(activeEffect, formData);
    }

    /** @private */
    _syncVisualEffect(effect, formData) {
        if (formData.effectScale !== undefined && formData.effectScale !== "") {
            effect.scale = Number(formData.effectScale) / 100;
        }
        if (formData.effectOpacity !== undefined && formData.effectOpacity !== "") effect.opacity = formData.effectOpacity;
        if (formData.effectBlendMode !== undefined) effect.blendMode = formData.effectBlendMode;
        if (formData.effectRotation !== undefined && formData.effectRotation !== "") effect.rotation = formData.effectRotation;

        effect.rotationRandom = !!formData.effectRotationRandom;
        effect.bindRotation = !!formData.effectBindRotation;
        // The checkbox is only on the form in scale mode, and an unticked checkbox is missing from
        // the form data, so reading it in radius mode would switch it off. The scale field shows
        // which mode the form was drawn in (the size choice may already say the other one).
        if (formData.effectScale !== undefined) effect.bindToSprite = !!formData.effectBindToSprite;

        // Size: scale, or a radius (a typed value and an optional path to read it from)
        if (formData.effectSizeMode !== undefined) effect.sizeMode = formData.effectSizeMode;
        if (formData.effectRadius !== undefined) effect.radius = VisageDataPaths.toNumber(formData.effectRadius);
        if (formData.effectRadiusPath !== undefined) effect.radiusPath = String(formData.effectRadiusPath ?? "").trim() || null;
        // As with "Bind to Sprite", the checkbox is only on the form in radius mode, which the
        // radius field shows
        if (formData.effectRadius !== undefined) effect.fitArt = !!formData.effectFitArt;

        if (formData.effectTint !== undefined) effect.tint = formData.effectTint;
        if (formData.effectZIndex !== undefined) effect.zOrder = formData.effectZIndex;
        if (formData.effectDelay !== undefined && formData.effectDelay !== "") effect.delay = formData.effectDelay;
        if (formData.effectOffsetX !== undefined && formData.effectOffsetX !== "") effect.offsetX = Number(formData.effectOffsetX);
        if (formData.effectOffsetY !== undefined && formData.effectOffsetY !== "") effect.offsetY = Number(formData.effectOffsetY);

        effect.maskToToken = !!formData.effectMaskToToken;
        effect.constrainedByWalls = !!formData.effectConstrainedByWalls;

        if (formData.effectFadeIn !== undefined && formData.effectFadeIn !== "") effect.fadeIn = Number(formData.effectFadeIn);
        if (formData.effectFadeEase !== undefined) effect.fadeEase = formData.effectFadeEase;

        if (formData.effectScaleIn !== undefined && formData.effectScaleIn !== "") effect.scaleIn = Number(formData.effectScaleIn);
        else effect.scaleIn = null;
        if (formData.effectScaleInDuration !== undefined && formData.effectScaleInDuration !== "") effect.scaleInDuration = Number(formData.effectScaleInDuration);
        if (formData.effectScaleEase !== undefined) effect.scaleEase = formData.effectScaleEase;
    }

    /** @private */
    _syncAudioEffect(effect, formData) {
        if (formData.effectVolume !== undefined && formData.effectVolume !== "") effect.opacity = formData.effectVolume;
        if (formData.effectDelay !== undefined && formData.effectDelay !== "") effect.delay = formData.effectDelay;
        if (formData.effectFadeIn !== undefined && formData.effectFadeIn !== "") effect.fadeIn = formData.effectFadeIn;
        if (formData.effectFadeOut !== undefined && formData.effectFadeOut !== "") effect.fadeOut = formData.effectFadeOut;
    }

    /** @private */
    _syncMacroEffect(effect, formData) {
        if (formData.effectUuid !== undefined) effect.uuid = formData.effectUuid;
        if (formData.effectDelay !== undefined && formData.effectDelay !== "") effect.delay = formData.effectDelay;
    }

    /** @private */
    _syncTmfxEffect(effect, formData) {
        if (formData.effectTmfxPreset !== undefined) effect.tmfxPreset = formData.effectTmfxPreset;
        if (formData.effectTmfxPayload !== undefined) effect.tmfxPayload = formData.effectTmfxPayload;
        if (formData.effectDelay !== undefined && formData.effectDelay !== "") effect.delay = formData.effectDelay;
    }

    /** @private */
    _syncRingState(formData) {
        if (formData.ringColor === undefined) return;

        let effectsMask = 0;
        for (const [k, v] of Object.entries(formData)) {
            if (k.startsWith("effect_") && v === true) effectsMask |= Number.parseInt(k.split("_")[1]);
        }

        this._ringData.colors.ring = formData.ringColor;
        this._ringData.colors.background = formData.ringBackgroundColor;
        this._ringData.subject.texture = formData.ringSubjectTexture;
        this._ringData.subject.scale = formData.ringSubjectScale;
        this._ringData.effects = effectsMask;
    }

    /** @private */
    _syncAutomationState(formData) {
        if (!this._automationData) return;

        // automation.enabled is not a form field: the power toggle changes it directly
        // (_onToggleAutomation), so it is left alone here

        if (!this._automationData.onEnter) this._automationData.onEnter = { action: "apply", priority: 0 };

        if (formData["automation.onEnter.action"] !== undefined) {
            this._automationData.onEnter.action = formData["automation.onEnter.action"];
        }

        if (formData["automation.onEnter.priority"] !== undefined && formData["automation.onEnter.priority"] !== "") {
            this._automationData.onEnter.priority = formData["automation.onEnter.priority"];
        }

        // Every condition is edited in place, so each one is read back from its own fields
        for (const cond of this._automationData.conditions) {
            const fields = this._extractConditionFields(formData, cond.id);
            if (fields) this._syncConditionState(cond, fields);
        }
    }

    /**
     * Collects one condition's fields (named condition.<id>.<field>) under the names the
     * condition sync helpers read (inspector.<field>), so those helpers serve every card.
     *
     * @param {object} formData - The flat form data.
     * @param {string} id - The condition's id.
     * @returns {object|null} The condition's fields, or null if none are in the form.
     * @private
     */
    _extractConditionFields(formData, id) {
        const prefix = `${CONDITION_FIELD_PREFIX}${id}.`;
        const fields = {};
        for (const [name, value] of Object.entries(formData)) {
            if (name.startsWith(prefix)) fields[`${CONDITION_SYNC_PREFIX}${name.slice(prefix.length)}`] = value;
        }
        return Object.keys(fields).length ? fields : null;
    }

    /** @private */
    _syncConditionState(cond, formData) {
        switch (cond.type) {
            case "attribute":
                this._syncAttributeCondition(cond, formData);
                break;
            case "status":
                this._syncStatusCondition(cond, formData);
                break;
            case "event":
                this._syncEventCondition(cond, formData);
                break;
        }
    }

    /** @private */
    _syncAttributeCondition(cond, formData) {
        this._syncValueComparison(cond, formData, CONDITION_SYNC_PREFIX);
    }

    /**
     * Copies a value comparison's fields from the form onto its target: an attribute condition
     * itself, or a status condition's test. The fields share their names in both, under a
     * different prefix. A field missing from the form (one the sentence doesn't show for the
     * current data type or mode) keeps its value.
     *
     * @param {object} target - The condition, or the condition's test.
     * @param {object} formData - The condition's fields, as _extractConditionFields gives them.
     * @param {string} prefix - The prefix of the comparison's fields in formData.
     * @private
     */
    _syncValueComparison(target, formData, prefix) {
        for (const field of VALUE_COMPARISON_FIELDS) {
            const value = formData[`${prefix}${field}`];
            if (value !== undefined) target[field] = value;
        }

        // The data type is copied first, so the value is cast to the type just chosen
        const value = this._castComparisonValue(formData[`${prefix}value`], target.dataType);
        if (value !== undefined) target.value = value;
    }

    /**
     * A compared value from the form, as the type the comparison reads. The value is stored in a
     * DataField (any type), so it has to be cast here for the automation to compare like with
     * like: a form always gives text.
     *
     * @param {string|undefined} rawValue - The form's value.
     * @param {string} dataType - "number", "string" or "boolean".
     * @returns {number|string|boolean|undefined} The cast value, or undefined to keep the stored
     *   one (no value in the form, an empty field, or text that isn't a number).
     * @private
     */
    _castComparisonValue(rawValue, dataType) {
        if (rawValue === undefined || rawValue === "") return undefined;
        if (dataType === "boolean") return rawValue === "true";
        if (dataType !== "number") return rawValue;

        const num = Number(rawValue);
        return Number.isNaN(num) ? undefined : num;
    }

    /** @private */
    _syncStatusCondition(cond, formData) {
        if (formData["inspector.statusId"] !== undefined) cond.statusId = formData["inspector.statusId"];
        if (formData["inspector.customStatus"] !== undefined) cond.customStatus = formData["inspector.customStatus"];
        if (formData["inspector.operator"] !== undefined) cond.operator = formData["inspector.operator"];

        // A test is kept while the condition is set to "not applied", but hidden (the card only
        // shows it for "applied") and ignored by the automation and the summary, as there is no
        // Active Effect to read. Switching back to "applied" brings it back as it was. Its fields
        // aren't in the form while hidden, so this sync leaves it untouched then.
        if (cond.test) this._syncValueComparison(cond.test, formData, CONDITION_TEST_SYNC_PREFIX);
    }

    /** @private */
    _syncEventCondition(cond, formData) {
        const newEventId = formData["inspector.eventId"] ?? cond.eventId;

        if (cond.eventId !== newEventId) {
            this._resetEventCondition(cond, newEventId);
        }

        cond.eventId = newEventId;
        if (formData["inspector.operator"] !== undefined) cond.operator = formData["inspector.operator"];

        this._syncEventProperties(cond, formData);
    }

    /**
     * Safely clears irrelevant properties and applies explicit UX defaults when switching event types.
     * @private
     */
    _resetEventCondition(cond, newEventId) {
        // 1. Wipe the slate clean to prevent phantom data
        cond.value = null;
        cond.regionId = "";
        cond.startTime = "";
        cond.endTime = "";
        cond.weatherId = "";
        cond.customWeather = "";
        cond.startAngle = null;
        cond.endAngle = null;

        // 2. Apply explicit UX defaults using a mapped dictionary to prevent branching
        const defaultStates = {
            elevation: { operator: "gt", value: 0 },
            darkness: { operator: "gt", value: 0.5 },
            time: { operator: "active", startTime: "06:00", endTime: "18:00" },
            facing: { operator: "active", startAngle: 0, endAngle: 0 },
        };

        const targetState = defaultStates[newEventId] || { operator: "active" };
        Object.assign(cond, targetState);
    }

    /**
     * Helper to safely assign a property only if it contains valid data.
     * @private
     */
    _assignIfValid(target, key, value) {
        if (value !== undefined && value !== "") {
            target[key] = value;
        }
    }

    /** @private */
    _syncEventProperties(cond, formData) {
        const handlers = {
            elevation: () => this._assignIfValid(cond, "value", formData["inspector.value"]),
            darkness: () => this._assignIfValid(cond, "value", formData["inspector.value"]),
            region: () => this._assignIfValid(cond, "regionId", formData["inspector.regionId"]),
            time: () => {
                this._assignIfValid(cond, "startTime", formData["inspector.startTime"]);
                this._assignIfValid(cond, "endTime", formData["inspector.endTime"]);
            },
            weather: () => {
                this._assignIfValid(cond, "weatherId", formData["inspector.weatherId"]);
                this._assignIfValid(cond, "customWeather", formData["inspector.customWeather"]);
            },
            facing: () => {
                this._assignIfValid(cond, "startAngle", formData["inspector.startAngle"]);
                this._assignIfValid(cond, "endAngle", formData["inspector.endAngle"]);
            },
        };

        // Execute the correct handler if it exists
        if (handlers[cond.eventId]) {
            handlers[cond.eventId]();
        }
    }

    async _onSave(event) {
        event.preventDefault();
        if (this._warnIfTokenizerOpen()) return;

        try {
            const payload = this._prepareSaveData();
            if (!payload.label) return ui.notifications.warn(game.i18n.localize("VISAGE.Notifications.LabelRequired"));

            const audienceProblem = this._audienceSaveProblem(payload);
            if (audienceProblem) return ui.notifications.warn(audienceProblem);

            // Validate TMFX JSON Payloads
            for (const effect of payload.changes.effects || []) {
                if (effect.type === "tmfx" && effect.tmfxPayload) {
                    try {
                        const parsed = JSON.parse(effect.tmfxPayload);
                        if (typeof parsed !== "object") throw new Error("Payload must be an object or array.");
                    } catch (err) {
                        console.error(`Visage | Invalid TMFX payload for effect '${effect.label}':`, err);
                        return ui.notifications.error(game.i18n.format("VISAGE.Notifications.TmfxInvalidPayload", { label: effect.label }));
                    }
                }
            }

            // Save the data
            await VisageData.save(payload, this.isLocal ? this.actor : null);

            ui.notifications.info(game.i18n.format(this.visageId ? "VISAGE.Notifications.Updated" : "VISAGE.Notifications.Created", { name: payload.label }));
            this.close();
        } catch (err) {
            ui.notifications.error(err.message, { permanent: true });
            console.warn("Visage | Validation Blocked Save:", err.message);
        }
    }

    _markDirty() {
        if (!this._isReady) return;

        if (!this.isDirty) {
            this.isDirty = true;
            this.element.querySelector(".visage-save")?.classList.add("dirty");
        }
    }

    /**
     * Clears every design setting after asking for confirmation: unticks every Token appearance
     * property, switches off and resets the Dynamic Ring and Light Source, and removes every
     * effect. The label, category, tags, sharing, mode and automation are kept. Nothing is saved
     * until the user presses Save.
     */
    async _onResetSettings() {
        const confirmed = await foundry.applications.api.DialogV2.confirm({
            window: { title: game.i18n.localize("VISAGE.Editor.Reset.ConfirmTitle") },
            content: `<p>${game.i18n.localize("VISAGE.Editor.Reset.ConfirmContent")}</p>`,
            modal: true,
        });
        if (!confirmed) return;

        // Read the form first, so the fields that are kept (label, category, tags and so on)
        // carry their current values through the re-render
        const data = this._prepareSaveData();
        data.changes = {};

        this._mediaController?.stopAll();
        this._effects = [];
        this._ringData = defaultRingData();
        this._lightData = defaultLightData();
        this._rmuData = defaultRmuData();
        this._editingRing = false;
        this._editingLight = false;
        this._activeEffectId = null;

        this._preservedData = data;
        this._keepPreservedData = true;
        this._markDirty();
        this.render();
        ui.notifications.info(game.i18n.localize("VISAGE.Notifications.SettingsReset"));
    }

    /**
     * Clears one layer or one Token appearance section, from the clear button next to its copy
     * button. Token appearance properties are unticked; the Dynamic Ring and Light Source go back
     * to their default settings and are switched off. Other layers are left alone.
     *
     * @param {PointerEvent} event - The click.
     * @param {HTMLElement} target - The clear button, with data-layer and optionally data-section.
     */
    _onClearSettings(event, target) {
        event.preventDefault();

        const data = this._prepareSaveData();
        const layer = target.dataset.layer;
        if (layer === LAYERS.RING) {
            this._ringData = defaultRingData();
        } else if (layer === LAYERS.LIGHT) {
            this._lightData = defaultLightData();
            this._rmuData = defaultRmuData();
        } else {
            VisageTokenCopy.clearAppearance(data.changes, target.dataset.section || null);
        }

        this._preservedData = data;
        this._keepPreservedData = true;
        this._markDirty();
        this.render();
    }

    // ==========================================
    // 4. ACTION HANDLERS (UI Interactions)
    // ==========================================

    _onToggleField(event, target) {
        const fieldName = target.dataset.target;
        let group, inputs;

        if (fieldName === "datGroup") {
            group = target.closest(".visage-fieldset");
            inputs = group.querySelectorAll('[data-group="datGroup"] input, [data-group="datGroup"] select');
        } else {
            group = target.closest(".form-group");
            // A slider row with an editable number chip leaves its slider unnamed (the number is
            // the form field), so the row's slider is matched by class as well as by name
            inputs = fieldName === "anchor" ? group.querySelectorAll('[name="anchorX"], [name="anchorY"]') : group.querySelectorAll(`[name="${fieldName}"], ${VisageRangeDisplay.SLIDER_SELECTOR}`);
        }

        // Apply the disabled state
        inputs.forEach((input) => (input.disabled = !target.checked));

        // A slider row shows a dash in its value chip while it inherits from the stack
        if (group?.matches(VisageRangeDisplay.WRAPPER_SELECTOR)) VisageRangeDisplay.refresh(group);

        // Handle file picker buttons if they exist
        const button = group?.querySelector("button.file-picker-button");
        if (button) button.disabled = !target.checked;

        this._markDirty();
        this._updatePreview();
        this._refreshOverrideSummaries();
    }

    /**
     * Updates the section counts and chips in the Token settings, and the number of changes
     * shown on the Token row of the Layers list.
     * @private
     */
    _refreshOverrideSummaries() {
        const tokenPanel = this.element.querySelector('.visage-layer-settings[data-layer="token"]');
        if (!tokenPanel) return;

        this._sections.refresh(tokenPanel);

        const count = VisageSettingsSections.countOverrides(tokenPanel);
        const label = this.element.querySelector(".visage-token-override-count");
        if (label) {
            label.textContent = count ? game.i18n.format("VISAGE.Editor.Layers.Changes", { count }) : game.i18n.localize("VISAGE.Editor.Layers.NoChanges");
        }
    }

    /**
     * Rewrites the automation "In words" sentence from the editor's current automation data.
     * @private
     */
    _refreshAutomationSummary() {
        const summary = this.element.querySelector(".visage-automation-summary-text");
        if (summary) summary.textContent = VisageAutomationText.describe(this._automationData);
    }

    /**
     * Reads the Audience view's fields into the audience rule: null for everyone, or a region
     * rule whose region is the name typed (null, for any attached region, when it's empty). The
     * fields are then taken out of the form data, so they don't reach the Visage's changes.
     * @param {Object} formData
     * @private
     */
    _syncAudienceState(formData) {
        if (formData.audienceKind === undefined) return;
        if (formData.audienceKind === VisageAudience.KINDS.REGION) {
            const name = typeof formData.audienceRegion === "string" ? formData.audienceRegion.trim() : "";
            this._audienceData = { kind: VisageAudience.KINDS.REGION, region: name || null };
        } else {
            this._audienceData = null;
        }
        delete formData.audienceKind;
        delete formData.audienceRegion;
    }

    /**
     * What the Audience view shows for a Visage: the rule, the heading and "In words" that read it
     * back, one row for each kind of change the Visage makes (shown, or left out for everyone),
     * and why the rule can't be kept, if it can't.
     *
     * @param {Object} changes - The Visage's changes.
     * @param {string} mode - "identity" or "overlay".
     * @param {Object|null} [rule] - The audience rule; the editor's own by default.
     * @returns {Object}
     * @private
     */
    _audienceContext(changes, mode, rule = this._audienceData) {
        const audience = VisageAudience.normalise(rule);
        const isRegion = audience?.kind === VisageAudience.KINDS.REGION;
        const region = isRegion ? audience.region : null;
        const which = !isRegion ? "Everyone" : region ? "Named" : "Any";
        const group = (key) => game.i18n.localize(`VISAGE.Audience.Group.${key}`);
        const list = (keys) => keys.map(group).join(", ");

        return {
            isIdentity: mode === "identity",
            isRegion,
            region: region ?? "",
            heading: game.i18n.format(`VISAGE.Audience.Editor.Heading${which}`, { region }),
            words: game.i18n.format(`VISAGE.Audience.Editor.Words${which}`, { region }),
            rows: this._audienceRows(changes),
            problem: isRegion && !VisageAudience.canShow(changes) ? game.i18n.localize("VISAGE.Audience.Editor.NothingToShow") : null,
            groups: game.i18n.format("VISAGE.Audience.Editor.Groups", { shown: list(VisageAudience.GROUPS.shown), leftOut: list(VisageAudience.GROUPS.leftOut) }),
        };
    }

    /**
     * One row for each kind of change a Visage makes, those an audience can show first. Effects,
     * sounds and Token Magic FX filters name the ones switched on.
     * @param {Object} changes
     * @returns {{text: string, leftOut: boolean}[]}
     * @private
     */
    _audienceRows(changes) {
        const { shown, leftOut } = VisageAudience.split(changes);
        const effectNames = { effects: "visual", sounds: "audio", filters: "tmfx" };
        const part = (key) => {
            const label = game.i18n.localize(`VISAGE.Audience.Group.${key}`);
            const type = effectNames[key];
            if (!type) return label;
            const names = (changes.effects ?? []).filter((effect) => effect?.type === type && !effect.disabled).map((effect) => effect.label).filter(Boolean);
            return names.length ? game.i18n.format("VISAGE.Audience.Editor.Detail", { part: label, names: names.join(", ") }) : label;
        };
        return [
            ...shown.map((key) => ({ text: part(key), leftOut: false })),
            ...leftOut.map((key) => ({ text: game.i18n.format("VISAGE.Audience.Editor.LeftOutRow", { part: part(key) }), leftOut: true })),
        ];
    }

    /**
     * Names of regions offered for the region field, each once and in name order. A region
     * audience only looks at the regions attached to the token wearing the Visage, so a local
     * Visage (worn by its own token) is offered only the regions attached to the editor's token.
     * That also keeps a player from learning what is attached to other tokens. A global Visage
     * can be worn by any token, so the GM is offered the viewed scene's regions attached to any
     * token.
     * @returns {string[]}
     * @private
     */
    _regionSuggestions() {
        const attachedId = (region) => {
            const token = region.attachment?.token;
            return (typeof token === "string" ? token : token?.id) ?? null;
        };
        const regions = [...(canvas.scene?.regions ?? [])].filter((region) => {
            if (!region.name) return false;
            const bearer = attachedId(region);
            return this.isLocal ? Boolean(this.tokenId) && bearer === this.tokenId : Boolean(bearer);
        });
        return [...new Set(regions.map((region) => region.name))].sort((a, b) => a.localeCompare(b));
    }

    /**
     * Brings the Audience view in line with the form without a re-render (so the region field
     * keeps its focus): the heading, "In words", the region field, the list of changes and the
     * problem note, and the View switch's Audience button, which an identity can't choose. An
     * identity open in the Audience view goes back to the Design view.
     * @param {Object} [data] - The Visage as it would be saved.
     * @private
     */
    _refreshAudience(data = this._prepareSaveData()) {
        const panel = this.element?.querySelector(".visage-audience");
        if (!panel) return;
        const context = this._audienceContext(data.changes ?? {}, data.mode);

        panel.querySelector(".visage-audience-heading").textContent = context.heading;
        panel.querySelector(".visage-audience-words-text").textContent = context.words;
        panel.querySelector(".visage-audience-region").hidden = !context.isRegion;
        for (const option of panel.querySelectorAll(".visage-audience-option")) {
            option.classList.toggle("is-chosen", Boolean(option.querySelector("input")?.checked));
        }

        const rows = context.rows.map((row) => {
            const item = document.createElement("li");
            item.className = row.leftOut ? "is-left-out" : "is-shown";
            const icon = document.createElement("i");
            icon.className = `visage-icon ${row.leftOut ? "warning" : "check-circle"}`;
            const text = document.createElement("span");
            text.textContent = row.text;
            item.append(icon, text);
            return item;
        });
        if (!rows.length) {
            const empty = document.createElement("li");
            empty.className = "is-empty";
            empty.textContent = game.i18n.localize("VISAGE.Audience.Editor.NoChanges");
            rows.push(empty);
        }
        panel.querySelector(".visage-audience-change-list").replaceChildren(...rows);

        const problem = panel.querySelector(".visage-audience-problem");
        problem.hidden = !context.problem;
        problem.querySelector("span").textContent = context.problem ?? "";

        const button = this.element.querySelector('[data-action="setEditorView"][data-view="audience"]');
        if (button) {
            if (context.isIdentity) {
                button.setAttribute("aria-disabled", "true");
                button.dataset.tooltip = game.i18n.localize("VISAGE.ShowTo.IdentityNotice");
            } else {
                button.removeAttribute("aria-disabled");
                delete button.dataset.tooltip;
            }
        }
        if (context.isIdentity && this._editorView === EDITOR_VIEWS.AUDIENCE) {
            this._editorView = EDITOR_VIEWS.DESIGN;
            this._applyEditorView();
        }
    }

    /**
     * Why a Visage can't be saved with its audience rule, or null if it can: only an overlay with
     * something an audience can be shown may have a region rule (an identity is seen by everyone).
     * The rule is kept in the editor, so switching back to Overlay, or choosing Everyone, fixes it.
     * @param {Object} payload - The Visage as it would be saved.
     * @returns {string|null}
     * @private
     */
    _audienceSaveProblem(payload) {
        if (!VisageAudience.isRegion(payload)) return null;
        if (payload.mode === "identity") return game.i18n.localize("VISAGE.Audience.Editor.IdentitySave");
        if (!VisageAudience.canShow(payload.changes)) return game.i18n.localize("VISAGE.Audience.Editor.NothingSave");
        return null;
    }

    /**
     * Closes the Layers list's add menu when a click lands outside it. Bound once on the root
     * element. The menu is a details element, which otherwise stays open until its own toggle is
     * clicked again.
     * @private
     */
    _bindAddMenuDismissal() {
        this.element.addEventListener("click", (event) => {
            const menu = this.element.querySelector(".visage-add-menu[open]");
            if (menu && !menu.contains(event.target)) menu.open = false;
        });
    }

    async _onOpenFilePicker(event, target) {
        const input = target.previousElementSibling?.tagName === "BUTTON" ? target.parentElement.querySelector("input") : target.previousElementSibling;
        let source = "data";
        const browseOptions = {};

        // Dynamically determine the required file type
        const fpType = target.dataset.fileType || "imagevideo";

        // Forge Support logic
        if (typeof ForgeVTT !== "undefined" && ForgeVTT.usingTheForge) {
            browseOptions.cookieKey = true;
            if (!globalThis.ForgeAPI?.lastStatus) {
                try {
                    await globalThis.ForgeAPI.status();
                } catch {
                    /* Ignore */
                }
            }
            if (foundry.applications.apps.FilePicker.sources?.forgevtt) source = "forgevtt";
        }

        const fp = new foundry.applications.apps.FilePicker.implementation({
            type: fpType,
            current: input.value,
            activeSource: source,
            browseOptions,
            callback: (path) => {
                input.value = path;
                this._markDirty();
                input.dispatchEvent(new Event("change", { bubbles: true }));
            },
        });
        fp.render(true);
    }

    /**
     * Opens Tokenizer 2 from the Identity section heading and, when it closes, fills the Visage
     * with what was saved there: a token image fills Token image (with the ring and scale that
     * go with it), a portrait fills Portrait, so one trip can fill both. The button works whether
     * or not those fields are ticked, because saving ticks the fields it fills.
     *
     * The button sits inside the section heading, so the click's default action (opening or
     * closing the section) is prevented.
     *
     * The Visage Editor stays usable while Tokenizer 2 is open, so the form is captured only
     * after Tokenizer 2 closes, and edits made in the meantime are kept. The editor cannot be
     * closed or saved until then (see close), so the result always has a Visage to go into.
     */
    async _onOpenTokenizer(event, _target) {
        event.preventDefault();
        if (!VisageTokenizer.isAvailable || this._tokenizerBusy) return;

        const sourceImage = this._getTokenizerSeed();
        const label = this.element.querySelector('[name="label"]')?.value;

        this._setTokenizerBusy(true);
        let result;
        try {
            result = await VisageTokenizer.open({ label, sourceImage, actor: this.isLocal ? this.actor : null });
        } finally {
            this._setTokenizerBusy(false);
        }
        if (!this.rendered) return;

        const read = VisageTokenizer.readResult(result);
        if (!read) return ui.notifications.info(game.i18n.localize("VISAGE.Tokenizer.NothingSaved"));
        this._applyTokenizerResult(read);
    }

    /**
     * Writes a Tokenizer 2 result into the Visage, using the same capture-change-render steps
     * as copying from a token: the form is captured first so unsaved edits elsewhere are kept
     * and the ring data is current, then the captured data is changed and handed to the
     * re-render as is.
     * @param {object} read - From VisageTokenizer.readResult.
     * @private
     */
    _applyTokenizerResult(read) {
        const data = this._prepareSaveData();
        VisageTokenizer.applyResult(read, data.changes, this._ringData);

        this._preservedData = data;
        this._keepPreservedData = true;
        this._markDirty();
        this.render();
    }

    /**
     * The image Tokenizer 2 starts from: the Token image if it is ticked and set, otherwise the
     * Portrait if it is, otherwise none (Tokenizer 2 opens empty). An unticked field is ignored
     * because the Visage does not use its value.
     * @returns {string|null}
     * @private
     */
    _getTokenizerSeed() {
        for (const field of ["img", "portrait"]) {
            const active = this.element.querySelector(`[name="${field}_active"]`)?.checked;
            const value = this.element.querySelector(`[name="${field}"]`)?.value;
            if (active && value) return value;
        }
        return null;
    }

    /**
     * Records whether Tokenizer 2 is open, and disables the Tokenizer button while it is, so a
     * second click cannot open another one. Re-renders read the same state from the context.
     * @param {boolean} busy
     * @private
     */
    _setTokenizerBusy(busy) {
        this._tokenizerBusy = busy;
        if (!this.rendered) return;
        for (const button of this.element.querySelectorAll('button[data-action="openTokenizer"]')) button.disabled = busy;
    }

    /**
     * Warns, and returns true, while a Tokenizer 2 editor opened from here is still open.
     * Closing or saving the Visage Editor then would lose the images Tokenizer 2 is about to
     * hand back, and the GM would have to find them in Tokenizer 2's folder by hand.
     * @returns {boolean}
     * @private
     */
    _warnIfTokenizerOpen() {
        if (!this._tokenizerBusy) return false;
        ui.notifications.warn(game.i18n.localize("VISAGE.Tokenizer.StillOpen"));
        return true;
    }

    async _onOpenTimeline(_event, _target) {
        if (!this._timelineApp) {
            this._timelineApp = new VisageMediaTimeline({ editor: this });
        }

        // If it's already open, bring it to the front. Otherwise, render it.
        if (this._timelineApp.rendered) {
            this._timelineApp.bringToFront();
        } else {
            this._timelineApp.render({ force: true });
        }
    }

    // -- Sub-Editors --
    /**
     * The state of the Dynamic Ring or Light Source as its row in the layers list shows it:
     * `active` when switched on, `isOff` when switched off, `isInherited` otherwise.
     * @param {Object} data - The editor's ring or light data.
     * @returns {{active: boolean, isOff: boolean, isInherited: boolean}}
     */
    _switchRowContext(data) {
        const { ON, OFF } = VisageDataModel.SWITCH;
        const active = data?.state === ON;
        const isOff = data?.state === OFF;
        return { active, isOff, isInherited: !active && !isOff };
    }

    /**
     * The choices in the settings panel for the Dynamic Ring or Light Source, with the current
     * one marked (`isCurrent`, not `selected`, which Handlebars would take for a helper), and the
     * note for it.
     * @param {string} layer - LAYERS.RING or LAYERS.LIGHT.
     * @param {Object} data - The editor's ring or light data.
     * @returns {{layer: string, choices: Object[], note: string|null}}
     */
    _switchChoicesContext(layer, data) {
        const current = SWITCH_CHOICES.find((choice) => choice.value === data?.state) ?? SWITCH_CHOICES[0];
        return {
            layer,
            choices: SWITCH_CHOICES.map((choice) => ({ ...choice, isCurrent: choice === current })),
            note: current.note,
        };
    }

    /** Whether the Visage switches the Dynamic Ring on. */
    get _ringOn() {
        return this._ringData?.state === VisageDataModel.SWITCH.ON;
    }

    /** Whether the Visage switches the Light Source on. */
    get _lightOn() {
        return this._lightData?.state === VisageDataModel.SWITCH.ON;
    }

    _onEditRing() {
        this._selectLayer(LAYERS.RING);
    }

    /**
     * Sets what the Visage does to the token's Dynamic Ring or Light Source (the button's
     * data-layer): inherit it, switch it on with the panel's settings, or switch it off. The
     * settings are kept whichever is chosen, so choosing On again brings them back.
     */
    _onSetSwitchState(_event, target) {
        const data = { [LAYERS.RING]: this._ringData, [LAYERS.LIGHT]: this._lightData }[target.dataset.layer];
        const state = target.dataset.state;
        if (!data || !Object.values(VisageDataModel.SWITCH).includes(state) || data.state === state) return;
        data.state = state;
        this._markDirty();
        this._updatePreview();
        this.render();
    }

    _onEditLight() {
        this._selectLayer(LAYERS.LIGHT);
    }

    _onSelectToken() {
        this._selectLayer(LAYERS.TOKEN);
    }

    /**
     * Switches the workstation between the Design view (layers, stage and settings), the
     * Automation view (automation and stage) and the Audience view. Only classes change, without
     * a re-render: every view stays in the form, so nothing needs rebuilding. Audience can't be
     * chosen for an identity (its button says why).
     */
    _onSetEditorView(event, target) {
        if (target.getAttribute("aria-disabled") === "true") return;
        const view = Object.values(EDITOR_VIEWS).includes(target.dataset.view) ? target.dataset.view : EDITOR_VIEWS.DESIGN;
        if (view === this._editorView) return;

        this._editorView = view;
        this._applyEditorView();
        if (view === EDITOR_VIEWS.AUDIENCE) this._refreshAudience();

        // Switching views doesn't re-render, but a status condition added or changed in
        // Automation changes the effects a radius path reads from
        if (view === EDITOR_VIEWS.DESIGN) this._refreshRadiusSample();
    }

    /**
     * Brings the container class and the view switch buttons in line with _editorView.
     * @private
     */
    _applyEditorView() {
        const container = this.element.querySelector(".visage-editor-container");
        for (const view of Object.values(EDITOR_VIEWS)) container?.classList.toggle(`mode-${view}`, view === this._editorView);

        for (const button of this.element.querySelectorAll('[data-action="setEditorView"]')) {
            const isCurrent = button.dataset.view === this._editorView;
            button.classList.toggle("active", isCurrent);
            button.setAttribute("aria-pressed", String(isCurrent));
        }
    }

    /**
     * The token the "Copy from token" buttons read. The local editor uses its own token (or the
     * actor's prototype token when opened from the actor). The global editor has no token of its
     * own, so it uses the token selected on the canvas, and only when exactly one is selected, so
     * it is never ambiguous which token is copied.
     *
     * @returns {TokenDocument|null}
     * @private
     */
    _getCopySourceToken() {
        if (this.isLocal) {
            return canvas.tokens?.get(this.tokenId)?.document ?? this.actor?.prototypeToken ?? null;
        }
        const controlled = canvas.tokens?.controlled ?? [];
        return controlled.length === 1 ? controlled[0].document : null;
    }

    /**
     * Copies the token's current appearance into one layer (Token appearance, Dynamic Ring or
     * Light Source) or one Token appearance section, as chosen by the button's data-layer and
     * data-section.
     *
     * The form is captured first, so unsaved edits elsewhere are kept and the editor's in-memory
     * ring and light data are up to date before the copy changes them. The captured data is then
     * changed and handed to the re-render as is.
     *
     * Section buttons sit inside the section heading, so the click's default action (opening or
     * closing the section) is prevented.
     */
    _onCopyFromToken(event, target) {
        event.preventDefault();

        const tokenDoc = this._getCopySourceToken();
        if (!tokenDoc) return ui.notifications.warn(game.i18n.localize("VISAGE.Editor.Copy.NoToken"));

        const source = VisageTokenCopy.readToken(tokenDoc);
        if (!source) return;

        const data = this._prepareSaveData();
        const layer = target.dataset.layer;
        if (layer === LAYERS.RING) {
            VisageTokenCopy.copyRing(source, this._ringData);
        } else if (layer === LAYERS.LIGHT) {
            VisageTokenCopy.copyLight(source, this._lightData);
            VisageTokenCopy.copyRmu(source, this._rmuData);
        } else {
            VisageTokenCopy.copyAppearance(source, data.changes, target.dataset.section || null);
        }

        this._preservedData = data;
        this._keepPreservedData = true;
        this._markDirty();
        this.render();
        ui.notifications.info(game.i18n.format("VISAGE.Editor.Copy.Done", { name: tokenDoc.name }));
    }

    /**
     * Enables or disables the copy buttons, and sets their tooltips, to match whether there is a
     * token to copy from. They are marked with aria-disabled rather than disabled so their
     * tooltip still shows and explains what to do.
     * @private
     */
    _refreshCopyButtons() {
        if (!this.rendered) return;
        const available = !!this._getCopySourceToken();
        for (const button of this.element.querySelectorAll('[data-action="copyFromToken"]')) {
            button.setAttribute("aria-disabled", String(!available));
            button.dataset.tooltip = game.i18n.localize(available ? button.dataset.copyHint : "VISAGE.Editor.Copy.NoToken");
        }
    }

    /** Collapses every section in the settings panel, or expands them all if all are collapsed. */
    _onToggleAllSections(event, target) {
        const panel = target.closest(".visage-layer-settings");
        if (panel) this._sections.toggleAll(panel);
    }

    /**
     * Switches automation on or off with the power toggle in the automation header. The rule
     * itself stays editable either way.
     */
    _onToggleAutomation() {
        if (!this._automationData) return;
        this._automationData.enabled = !this._automationData.enabled;
        this._markDirty();
        this.render();
    }

    _onToggleLogic(event, target) {
        this._automationData.logic = target.dataset.value;
        this._markDirty();
        this.render();
    }

    _onAddCondition(event, target) {
        const type = target.dataset.type;
        const newCondition = {
            id: foundry.utils.randomID(16),
            type: type,
        };

        if (type === "attribute") {
            Object.assign(newCondition, {
                path: "",
                dataType: "number",
                operator: "lte",
                value: 0,
                mode: "percent",
                denominatorPath: "",
            });
        } else if (type === "status") {
            Object.assign(newCondition, { statusId: "", operator: "active" });
        } else if (type === "event") {
            Object.assign(newCondition, {
                eventId: "combat",
                operator: "active",
            });
        }

        this._automationData.conditions.push(newCondition);
        this._editorView = EDITOR_VIEWS.AUTOMATION;

        this._markDirty();
        this.render();
    }

    _onDeleteCondition(event, target) {
        const id = target.closest("[data-condition-id]")?.dataset.conditionId;
        if (!id) return;

        this._automationData.conditions = this._automationData.conditions.filter((c) => c.id !== id);
        this._markDirty();
        this.render();
    }

    /**
     * Opens the attribute picker for the path field named by the button's data-target (the
     * automation's attribute condition by default). A button can also say where its field reads
     * from (data-sources, such as "effect,actor") and which type of value it needs
     * (data-value-type); without them the picker lists the actor's system data as before.
     */
    _onOpenAttributePicker(event, target) {
        const sources = (target.dataset.sources ?? "").split(",").filter(Boolean);
        const sample = sources.length > 0 ? this._radiusSample() : null;
        const referenceActor = sample?.actor ?? this._attributeReferenceActor();
        if (!referenceActor) return;

        // Determine which input field to fill (defaults to inspector.path if none provided)
        const targetInputName = target.dataset.target || "inspector.path";

        new VisageAttributePicker({
            actor: referenceActor,
            isLocal: this.isLocal,
            sources,
            valueType: target.dataset.valueType,
            preferredEffects: sample?.effects ?? [],
            hasStatusCondition: this._statusConditions().length > 0,
            onSelect: (path) => this._fillPathField(targetInputName, path),
        }).render(true);
    }

    /**
     * Opens the attribute picker for a status condition's test (its path or its "of" path, named
     * by the button's data-target). It browses the Active Effects of the selected token's actor
     * (otherwise the Visage's own, or a stand-in, see _attributeReferenceActor), with the ones
     * this condition matches first, and fills in a bare path: the test is always read inside the
     * Active Effect the condition matched.
     */
    _onOpenEffectTestPicker(event, target) {
        const condition = this._conditionFor(target);
        if (!condition) return;
        const actor = this._sampleActor() ?? this._attributeReferenceActor();
        if (!actor) return;

        new VisageAttributePicker({
            actor,
            isLocal: this.isLocal,
            matchedEffectTest: true,
            // Matched by status alone: the effects that fail the test are the ones worth browsing too
            preferredEffects: VisageDataPaths.matchingEffects(actor, condition),
            onSelect: (path) => this._fillPathField(target.dataset.target, path),
        }).render(true);
    }

    /**
     * Puts a path chosen in the attribute picker into its field, and tells the form it changed,
     * so the preview and the automation sentence follow as if it had been typed.
     *
     * @param {string} fieldName - The field's name.
     * @param {string} path - The chosen path.
     * @private
     */
    _fillPathField(fieldName, path) {
        const pathInput = this.element.querySelector(`input[name="${fieldName}"]`);
        if (!pathInput) return;
        pathInput.value = path;
        pathInput.dispatchEvent(new Event("input", { bubbles: true }));
        pathInput.dispatchEvent(new Event("change", { bubbles: true }));
    }

    /**
     * The actor whose values the attribute picker lists when there's no better sample: the Visage's
     * own actor, otherwise the selected token's, a player's character, or any actor (the GM is told
     * which stands in). Null, with a warning, in a world with no actors.
     * @returns {Actor|null}
     * @private
     */
    _attributeReferenceActor() {
        if (this.actor) return this.actor;

        const referenceActor = canvas.tokens.controlled[0]?.actor ?? game.actors.find((a) => a.hasPlayerOwner) ?? game.actors.contents[0];
        if (!referenceActor) {
            ui.notifications.warn(game.i18n.localize("VISAGE.Notifications.Error.NoActorForAttributes"));
            return null;
        }

        ui.notifications.info(game.i18n.format("VISAGE.Notifications.AttributeProxy", { name: referenceActor.name }));
        return referenceActor;
    }

    _onToggleCondition(event, target) {
        const id = target.closest("[data-condition-id]")?.dataset.conditionId;
        const condition = this._automationData.conditions.find((c) => c.id === id);

        if (condition) {
            condition.disabled = !condition.disabled;
            this._markDirty();
            this.render();
        }
    }

    /**
     * Adds a test on the matched Active Effect to a status condition (see defaultConditionTest).
     * Re-renders, as the test brings its own fields.
     */
    _onAddConditionTest(event, target) {
        const condition = this._conditionFor(target);
        if (condition?.type !== "status") return;
        condition.test = defaultConditionTest();
        this._markDirty();
        this.render();
    }

    /** Removes a status condition's test, so the condition is met whenever the status is applied. */
    _onRemoveConditionTest(event, target) {
        const condition = this._conditionFor(target);
        if (!condition) return;
        condition.test = null;
        this._markDirty();
        this.render();
    }

    /**
     * The automation condition whose card holds an element.
     * @param {HTMLElement} element - An element inside a condition card.
     * @returns {object|undefined}
     * @private
     */
    _conditionFor(element) {
        const id = element.closest("[data-condition-id]")?.dataset.conditionId;
        return this._automationData.conditions.find((c) => c.id === id);
    }

    // -- Effects & Audio --
    _onAddVisual() {
        const newEffect = {
            id: foundry.utils.randomID(16),
            type: "visual",
            label: game.i18n.localize("VISAGE.Editor.Effects.NewVisual"),
            path: "",
            // Core Visuals
            scale: 1,
            opacity: 1,
            blendMode: "normal",
            tint: null,
            // Rotation
            rotation: 0,
            rotationRandom: false,
            bindRotation: true,
            // Size (by scale, or by a radius read from game data)
            sizeMode: "scale",
            radius: null,
            radiusPath: null,
            fitArt: true,
            // Position
            bindToSprite: true,
            offsetX: 0,
            offsetY: 0,
            // Lifecycle
            zOrder: "above",
            loop: true,
            disabled: false,
            delay: 0,
        };

        this._effects.push(newEffect);
        this._markDirty();
        this._selectLayer(LAYERS.EFFECT, newEffect.id);
    }

    _onAddAudio() {
        const newEffect = {
            id: foundry.utils.randomID(16),
            type: "audio",
            label: game.i18n.localize("VISAGE.Editor.Effects.NewAudio"),
            path: "",
            opacity: 0.8,
            loop: true,
            disabled: false,
            delay: 0,
            fadeIn: 0,
            fadeOut: 0,
        };
        this._effects.push(newEffect);
        this._markDirty();
        this._selectLayer(LAYERS.EFFECT, newEffect.id);
    }

    _onAddTmfx() {
        const newEffect = {
            id: foundry.utils.randomID(16),
            type: "tmfx",
            label: game.i18n.localize("VISAGE.Editor.Effects.NewTmfx"),
            tmfxPreset: "",
            tmfxPayload: "",
            delay: 0,
            disabled: false,
        };
        this._effects.push(newEffect);
        this._markDirty();
        this._selectLayer(LAYERS.EFFECT, newEffect.id);
    }

    _onFormatTmfxPayload(_event, _target) {
        const textarea = this.element.querySelector('textarea[name="effectTmfxPayload"]');
        if (!textarea?.value.trim()) return;

        try {
            const rawValue = textarea.value.trim();

            // Delegate the complex string parsing
            const extractedString = this._extractJsonPayload(rawValue);

            const evaluated = new Function("return " + extractedString)();

            textarea.value = JSON.stringify(evaluated, null, 2);
            textarea.dispatchEvent(new Event("input", { bubbles: true }));

            ui.notifications.info(game.i18n.localize("VISAGE.Notifications.TmfxFormatSuccess"));
        } catch (err) {
            ui.notifications.error(game.i18n.localize("VISAGE.Notifications.TmfxFormatError"));
            console.warn("Visage | Auto-Format Error:", err);
        }
    }

    /**
     * Extracts a JSON array or object string from a larger text block by matching brackets.
     * @private
     */
    _extractJsonPayload(rawValue) {
        const startMatch = rawValue.match(/[[{]/);
        if (!startMatch) return rawValue;

        const startIdx = startMatch.index;
        const openChar = rawValue[startIdx];
        const closeChar = openChar === "[" ? "]" : "}";

        // The shared memory object for our sub-workers
        const state = { count: 0, inString: false, stringChar: null };

        for (let i = startIdx; i < rawValue.length; i++) {
            const char = rawValue[i];
            const prevChar = i > 0 ? rawValue[i - 1] : "";

            this._updateStringState(char, prevChar, state);
            this._updateBracketCount(char, openChar, closeChar, state);

            // Return immediately once the matching closing bracket is found
            if (state.count === 0 && !state.inString) {
                return rawValue.substring(startIdx, i + 1);
            }
        }

        return rawValue;
    }

    /**
     * Tracks whether the parser is currently inside a string literal.
     * @private
     */
    _updateStringState(char, prevChar, state) {
        // Ignore escaped quotes (e.g. \")
        if (prevChar === "\\") return;

        if (['"', "'", "`"].includes(char)) {
            if (!state.inString) {
                state.inString = true;
                state.stringChar = char;
            } else if (state.stringChar === char) {
                state.inString = false;
                state.stringChar = null;
            }
        }
    }

    /**
     * Adjusts the bracket depth count, ignoring characters inside strings.
     * @private
     */
    _updateBracketCount(char, openChar, closeChar, state) {
        if (state.inString) return;

        if (char === openChar) state.count++;
        else if (char === closeChar) state.count--;
    }

    _onAddMacro() {
        const newEffect = {
            id: foundry.utils.randomID(16),
            type: "macro",
            label: game.i18n.localize("VISAGE.Editor.Effects.NewMacro"),
            uuid: "", // The Foundry UUID of the macro
            delay: 0,
            disabled: false,
        };
        this._effects.push(newEffect);
        this._markDirty();
        this._selectLayer(LAYERS.EFFECT, newEffect.id);
    }

    async _onDropMacro(uuid) {
        // Fetch the macro document to get its real name
        const macroDoc = await fromUuid(uuid);
        if (!macroDoc) return;

        // PRESERVE DOM STATE: Capture any unsaved text input before forcing a re-render
        this._preservedData = this._prepareSaveData();

        const newEffect = {
            id: foundry.utils.randomID(16),
            type: "macro",
            label: macroDoc.name,
            uuid: uuid,
            delay: 0,
            disabled: false,
        };

        this._effects.push(newEffect);
        this._markDirty();
        this._selectLayer(LAYERS.EFFECT, newEffect.id);

        ui.notifications.info(`Visage | Added Macro: ${macroDoc.name}`);
    }

    /**
     * The effect a layer row or settings header control belongs to. Controls carry the effect id
     * in data-effect-id; anything inside a layer row can also find it on the row.
     * @private
     */
    _getEffectFromTarget(target) {
        const id = target.dataset.effectId || target.closest("[data-id]")?.dataset.id;
        return this._effects.find((e) => e.id === id) ?? null;
    }

    _onEditEffect(event, target) {
        const effect = this._getEffectFromTarget(target);
        if (effect) this._selectLayer(LAYERS.EFFECT, effect.id);
    }

    _onToggleEffect(event, target) {
        const effect = this._getEffectFromTarget(target);
        if (effect) {
            effect.disabled = !effect.disabled;
            this._markDirty();
            this.render();
        }
    }

    _onToggleLoop(event, target) {
        const effect = this._getEffectFromTarget(target);
        if (effect) {
            effect.loop = !(effect.loop ?? true);
            this._markDirty();
            this.render();
        }
    }

    async _onDeleteEffect(event, target) {
        const id = this._getEffectFromTarget(target)?.id;
        if (!id) return;
        const confirm = await foundry.applications.api.DialogV2.confirm({
            window: {
                title: game.i18n.localize("VISAGE.Dialog.Destroy.Title"),
            },
            content: `<p>${game.i18n.localize("VISAGE.Dialog.Destroy.Content")}</p>`,
            modal: true,
        });
        if (!confirm) return;

        this._effects = this._effects.filter((e) => e.id !== id);
        if (this._activeEffectId === id) this._activeEffectId = null;

        // Let Media Controller handle killing the sound explicitly if deleted
        if (this._mediaController.audioPreviews.has(id)) {
            this._mediaController._stopSound(this._mediaController.audioPreviews.get(id));
            this._mediaController.audioPreviews.delete(id);
        }

        this._markDirty();
        this.render();
    }

    /**
     * Plays the preview again from the start, with a new pick for everything that picks from
     * several files: effects (see _previewFile), sounds (which pick as they restart, see
     * VisageMediaController.syncAudio), and the token image, portrait and ring subject wildcards
     * (see _previewImage). Between replays the preview keeps its picks, so nothing changes file
     * while the Visage is being edited.
     */
    _onReplayPreview(event, target) {
        target.querySelector("i")?.animate([{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }], { duration: 500 });
        this._previewPicks?.clear();
        this._imagePicks?.clear();
        this._mediaController.stopAll();
        this._updatePreview();
    }

    _onOpenSequencerDatabase() {
        if (VisageUtilities.hasSequencer) {
            new Sequencer.DatabaseViewer().render(true);
            ui.notifications.info(game.i18n.localize("VISAGE.Editor.Effects.DatabaseInstructions"));
        } else ui.notifications.warn(game.i18n.localize("VISAGE.Editor.Effects.DependencyTitle"));
    }

    // ==========================================
    // 5. LIVE PREVIEW & DOM INJECTION
    // ==========================================

    async _updatePreview() {
        const fullState = this._prepareSaveData();
        const changes = fullState.changes;

        // 1. Fast DOM Updates (Inspector Text)
        this._fastUpdateInspectorDOM(changes);

        // 2. Generate Template Data
        const previewData = await this._buildPreviewTemplateData(changes);

        // 3. Render and Inject HTML
        const html = await foundry.applications.handlebars.renderTemplate("modules/visage/templates/parts/visage-preview.hbs", previewData);
        this._injectPreviewHTML(html, previewData.imgTransform, previewData.ringTransform, previewData.originStyle, changes);

        // 4. Update UI Badges & Audio
        const context = await this._presentationContext({ changes });
        this._updateUIBadges(context.meta, changes);
        this._mediaController.syncAudio(this._effects || [], this.rendered);

        // The file a radius effect previews can change with its path or the selected token
        this._refreshArtFit();
    }

    _fastUpdateInspectorDOM(changes) {
        this._fastUpdateLightDOM(changes);
        this._fastUpdateEffectDOM();
    }

    /**
     * Generates the dynamic metadata string for an effect card based on its type.
     * @private
     */
    _getEffectMetaText(effect) {
        switch (effect.type) {
            case "audio":
                return `${game.i18n.localize("VISAGE.Editor.Effects.Volume")}: ${Math.round((effect.opacity ?? 1) * 100)}%`;
            case "macro":
                return effect.uuid || game.i18n.localize("VISAGE.Editor.Effects.NoUUID");
            case "tmfx":
                return effect.tmfxPreset || game.i18n.localize("VISAGE.Editor.Effects.TmfxPreset");
            default:
                // Visual. Above or below the token is shown by the row's group, so only the scale here.
                return `${Math.round((effect.scale ?? 1) * PERCENT)}%`;
        }
    }

    /** @private */
    _fastUpdateLightDOM(changes) {
        if (!changes.light) return;

        this._lightData = { ...this._lightData, ...changes.light };
        if (!this._lightOn) return;

        const row = this.element.querySelector('.visage-layer[data-layer="light"]');
        const meta = row?.querySelector(".visage-layer-meta");
        if (meta) meta.textContent = `${this._lightData.dim} / ${this._lightData.bright}`;
        const dot = row?.querySelector(".visage-color-dot");
        if (dot) dot.style.backgroundColor = this._lightData.color;
    }

    /** @private */
    _fastUpdateEffectDOM() {
        if (!this._activeEffectId || !this._effects) return;

        const activeEffect = this._effects.find((e) => e.id === this._activeEffectId);
        if (!activeEffect) return;

        const row = this.element.querySelector(`.visage-layer[data-id="${activeEffect.id}"]`);
        if (row) {
            const nameEl = row.querySelector(".visage-layer-name");
            if (nameEl) nameEl.textContent = activeEffect.label;

            const metaEl = row.querySelector(".visage-layer-meta");
            if (metaEl) metaEl.textContent = this._getEffectMetaText(activeEffect);
        }

        // The settings header shows the effect's label as its title
        const title = this.element.querySelector('.visage-layer-settings:not([data-layer="token"]) .visage-settings-title');
        if (title && activeEffect.label) title.textContent = activeEffect.label;
    }

    async _buildPreviewTemplateData(changes) {
        // Transformations Math
        const ringEnabled = changes.ring?.state === VisageDataModel.SWITCH.ON;
        const globalScale = changes.scale || 1;
        const subjectScale = ringEnabled && changes.ring.subject?.texture ? Number.parseFloat(changes.ring.subject.scale) || 1 : 1;
        const flipX = !!changes.mirrorX;
        const flipY = !!changes.mirrorY;
        const anchorX = changes.texture?.anchorX ?? 0.5;
        const anchorY = changes.texture?.anchorY ?? 0.5;

        // Capture absolute visual scale for offset distance calculation
        const tScaleX = Math.abs(globalScale * subjectScale);
        const tScaleY = Math.abs(globalScale * subjectScale);

        const translateX = anchorX * 100;
        const translateY = anchorY * 100;
        const originStyle = `${translateX}% ${translateY}%`;
        const imgScaleX = globalScale * subjectScale * (flipX ? -1 : 1);
        const imgScaleY = globalScale * subjectScale * (flipY ? -1 : 1);
        const imgTransform = `translate(-${translateX}%, -${translateY}%) scale(${imgScaleX}, ${imgScaleY})`;
        const ringTransform = `translate(-${translateX}%, -${translateY}%) scale(${globalScale * 0.75})`;

        // The token's size in squares, which effects sized by radius are drawn relative to
        this._previewTokenSize = Math.max(Number(changes.width) || 1, Number(changes.height) || 1);

        // Visual Stack Sorting
        const activeVisuals = (this._effects || []).filter((e) => !e.disabled && e.type === "visual" && e.path);
        const tintedEffects = activeVisuals.filter((e) => e.tint).map((e) => ({ id: e.id, tint: e.tint }));

        await this._pickPatternFiles(activeVisuals.filter((e) => VisageArtFit.isFilePattern(e.path)));

        const mapEffectPreview = (e) => {
            const base = this._mediaController.prepareEffectStyle(e);

            // Each effect previews the file kept for it (see _previewFile), so a path naming
            // several files doesn't change file on every redraw
            const file = this._previewFile(e);
            if (file) {
                base.resolvedPath = file;
                base.isVideo = VisageUtilities.isVideo(file);
            }

            // Pass the absolute scales down into the calculator
            const positionCss = this._calculateEffectPreviewStyle(e, anchorX, anchorY, flipX, flipY, tScaleX, tScaleY);
            base.style = `${base.style || ""} ${positionCss}`.trim();

            if (e.tint) base.style += ` filter: url(#tint-${e.id});`;
            return base;
        };

        const effectsBelow = activeVisuals.filter((e) => e.zOrder === "below").map(mapEffectPreview);
        const effectsAbove = activeVisuals.filter((e) => e.zOrder === "above").map(mapEffectPreview);

        // A dashed ring at the selected radius effect's radius, so the art's edge can be compared
        // with it. Its size is a percentage of the token's width, as the effects' sizes are.
        const selectedEffect = this._editingRing || this._editingLight ? null : activeVisuals.find((e) => e.id === this._activeEffectId);
        const ringDiameter = VisageDataPaths.readsRadius(selectedEffect) ? this._previewRadiusDiameter(selectedEffect) : null;
        const radiusRing = ringDiameter === null ? null : { size: (ringDiameter / this._previewTokenSize) * 100 };

        // Path Resolution & Context. If it is an unresolved wildcard, pass an empty string so the CSS fallback triggers naturally to prevent 404s.
        const context = await this._presentationContext({ changes });
        const safeImg = context.isWildcard && context.resolvedPath.includes("*") ? "" : context.resolvedPath;

        // Lighting Math
        const lData = changes.light || {};
        const lMax = Math.max(lData.dim || 0, lData.bright || 0);
        const sizeRatio = lMax > 0 ? (lMax * 2) / (canvas.scene?.grid?.distance || 5) / (changes.width || 1) : 1;
        const brightPct = lMax > 0 ? ((lData.bright || 0) / lMax) * 100 : 0;

        return {
            img: safeImg,
            resolvedPath: safeImg,
            name: changes.name,
            hasCheckerboard: true,
            alpha: changes.alpha ?? 1,
            isVideo: context.isVideo,
            hasRing: context.meta.hasRing,
            hasInvisibility: context.meta.hasInvisibility,
            hasPulse: context.meta.hasPulse,
            hasGradient: context.meta.hasGradient,
            hasWave: context.meta.hasWave,
            ringColor: context.meta.ringColor,
            ringBkg: context.meta.ringBkg,
            hasLight: lData.state === VisageDataModel.SWITCH.ON,
            lightColor: lData.luminosity < 0 ? "#000000" : lData.color || "#ffffff",
            lightAlpha: Math.min(1, (lData.alpha ?? 0.5) * (Math.abs(lData.luminosity ?? 0.5) * 2)),
            lightDim: lData.dim,
            lightBright: lData.bright,
            lightSizePct: sizeRatio * 100,
            lightBrightPct: brightPct,
            lightAngle: lData.angle ?? 360,
            lightRotation: flipY ? 0 : 180,
            lightAnimType: lData.animation?.type || "",
            lightAnimDuration: Math.max(0.5, (11 - (lData.animation?.speed ?? 5)) * 0.35) + "s",
            lightAnimIntensity: (lData.animation?.intensity ?? 5) / 10,
            forceFlipX: context.isFlippedX,
            forceFlipY: context.isFlippedY,
            wrapperClass: "visage-preview-content stage-mode",
            effectsBelow,
            effectsAbove,
            radiusRing,
            originStyle,
            imgTransform,
            ringTransform,
            tintedEffects,
        };
    }

    _injectPreviewHTML(html, imgTransform, ringTransform, originStyle, changes) {
        const stage = this.element.querySelector(".visage-live-preview-stage");
        if (!stage) return;

        // Overwrite only the target box, leaving controls untouched
        const target = stage.querySelector(".preview-injection-target");
        if (target) target.innerHTML = html;

        // Fast-update the overlay text
        const overlay = stage.querySelector(".stage-overlay-name");
        if (overlay) overlay.textContent = changes.name || "";

        // Apply Transforms
        const newImg = target?.querySelector(".visage-preview-img, .visage-preview-video, .fallback-icon");
        if (newImg) {
            newImg.style.transform = imgTransform;
            newImg.style.transformOrigin = originStyle;
            newImg.style.left = "50%";
            newImg.style.top = "50%";
        }

        const ringEl = target?.querySelector(".visage-ring-preview");
        if (ringEl) {
            ringEl.style.width = "100%";
            ringEl.style.height = "100%";
            ringEl.style.transform = ringTransform;
            ringEl.style.transformOrigin = originStyle;
            ringEl.style.left = "50%";
            ringEl.style.top = "50%";
            ringEl.style.position = "absolute";
        }

        // Apply grid dimension variables
        const newContent = target?.querySelector(".visage-preview-content.stage-mode");
        if (newContent) {
            newContent.style.setProperty("--visage-dim-w", changes.width || 1);
            newContent.style.setProperty("--visage-dim-h", changes.height || 1);
        }

        this._applyStageTransform();
        this._bindDynamicListeners(); // Re-bind mouse events on new HTML
    }

    _updateUIBadges(meta, _changes) {
        if (!meta?.slots) return;
        const el = this.element;

        const updateSlot = (selector, slotData) => {
            const container = el.querySelector(selector);
            if (!container) return;
            container.classList.toggle("inactive", !slotData.active);
            const valueSpan = container.querySelector(".meta-value");
            if (valueSpan && slotData.val !== undefined) valueSpan.textContent = slotData.val;
        };

        updateSlot(".meta-item:has(.visage-icon.scale)", meta.slots.scale);
        updateSlot(".meta-item:has(.visage-icon.dimensions)", meta.slots.dim);
        updateSlot(".meta-item:has(.visage-icon.lock)", meta.slots.lock);
        updateSlot(".meta-item:has(.visage-icon.wildcard)", meta.slots.wildcard);

        const dispContainer = el.querySelector(".meta-item.disposition-item");
        if (dispContainer && meta.slots.disposition) {
            dispContainer.classList.toggle("inactive", meta.slots.disposition.class === "none");

            const textSpan = dispContainer.querySelector(".visage-disposition-text");
            if (textSpan) {
                textSpan.textContent = meta.slots.disposition.val;
                textSpan.className = "visage-disposition-text";
                if (meta.slots.disposition.class) textSpan.classList.add(meta.slots.disposition.class);
            }
        }

        const updateMirrorBadge = (type, slotData) => {
            const container = el.querySelector(`.mirror-sub-slot.${type}`);
            if (container && slotData) {
                container.classList.toggle("inactive", !slotData.active);
                const img = container.querySelector("img");
                if (img) {
                    if (slotData.src) img.src = slotData.src;
                    if (slotData.cls !== undefined) img.className = `visage-icon-nav ${slotData.cls}`;
                }

                // Whether this axis is flipped, as well as whether it is set at all
                const state = container.querySelector(".visage-mirror-state");
                if (state) {
                    state.textContent = slotData.state ?? "";
                    state.classList.toggle("flipped", !!slotData.flipped);
                }
            }
        };

        updateMirrorBadge("horizontal", meta.slots.flipH);
        updateMirrorBadge("vertical", meta.slots.flipV);
    }

    // -- Viewport Controls --
    _applyStageTransform() {
        const content = this.element.querySelector(".visage-preview-content.stage-mode");
        if (content) content.style.transform = `translate(${this._viewState.x}px, ${this._viewState.y}px) scale(${this._viewState.scale})`;
    }
    _onZoomIn() {
        this._viewState.scale = Math.min(this._viewState.scale + 0.25, 5);
        this._applyStageTransform();
    }
    _onZoomOut() {
        this._viewState.scale = Math.max(this._viewState.scale - 0.25, 0.1);
        this._applyStageTransform();
    }
    _onResetZoom() {
        this._viewState.scale = 1;
        this._viewState.x = 0;
        this._viewState.y = 0;
        this._applyStageTransform();
    }
    _onToggleGrid(event, target) {
        this._showGrid = !this._showGrid;
        const stage = this.element.querySelector(".visage-live-preview-stage");
        if (stage) stage.classList.toggle("show-grid", this._showGrid);
        const icon = target.querySelector("i");
        if (icon) icon.className = this._showGrid ? "visage-icon grid-off" : "visage-icon grid-on";
    }

    // ==========================================
    // 6. ISOLATED SUB-SYSTEMS & BINDINGS
    // ==========================================

    _bindTagInput() {
        const container = this.element.querySelector(".visage-tag-container");
        if (!container) return;
        const input = container.querySelector(".visage-tag-input");
        const hidden = container.querySelector("input[name='tags']");
        const pillsDiv = container.querySelector(".visage-tag-pills");

        // 1. Add the isInit flag
        const update = (isInit = false) => {
            hidden.value = Array.from(pillsDiv.querySelectorAll(".visage-tag-pill"))
                .map((p) => p.dataset.tag)
                .join(",");

            // Only mark dirty if this was a user action
            if (!isInit) this._markDirty();
        };

        // 2. Add the isInit flag here
        const add = (text, isInit = false) => {
            const clean = text.trim();
            if (
                !clean ||
                Array.from(pillsDiv.querySelectorAll(".visage-tag-pill"))
                    .map((p) => p.dataset.tag.toLowerCase())
                    .includes(clean.toLowerCase())
            )
                return;
            const pill = document.createElement("span");
            pill.className = "visage-tag-pill";
            pill.dataset.tag = clean;
            pill.innerHTML = `${clean} <i class="fas fa-times"></i>`;
            pill.querySelector("i").addEventListener("click", () => {
                pill.remove();
                update();
            });
            pillsDiv.appendChild(pill);

            // 3. Pass the flag down
            update(isInit);
        };

        // 4. Pass 'true' during initial load
        if (hidden.value) hidden.value.split(",").forEach(add);

        input.addEventListener("keydown", (ev) => {
            if (["Enter", ",", "Tab"].includes(ev.key)) {
                ev.preventDefault();
                add(input.value);
                input.value = "";
            } else if (ev.key === "Backspace" && !input.value) {
                pillsDiv.lastElementChild?.remove();
                update();
            }
        });
        input.addEventListener("blur", () => {
            if (input.value.trim()) {
                add(input.value);
                input.value = "";
            }
            container.classList.remove("focused");
        });
        container.addEventListener("click", (e) => {
            if (e.target === container || e.target === pillsDiv) input.focus();
        });
    }

    _bindStaticListeners() {
        const stage = this.element.querySelector(".visage-live-preview-stage");
        if (stage)
            stage.addEventListener(
                "wheel",
                (e) => {
                    e.preventDefault();
                    this._viewState.scale = Math.min(Math.max(this._viewState.scale - Math.sign(e.deltaY) * 0.1, 0.1), 5);
                    this._applyStageTransform();
                },
                { passive: false },
            );
    }

    _bindDynamicListeners() {
        const content = this.element.querySelector(".visage-preview-content.stage-mode");
        if (!content) return;
        content.onmousedown = (e) => {
            if (e.button !== 0 && e.button !== 1) return;
            e.preventDefault();
            this._viewState.isDragging = true;
            this._viewState.lastX = e.clientX;
            this._viewState.lastY = e.clientY;
            content.style.cursor = "grabbing";
        };
        if (!this._dragBound) {
            globalThis.addEventListener("mousemove", (e) => {
                if (!this._viewState.isDragging) return;
                this._viewState.x += e.clientX - this._viewState.lastX;
                this._viewState.y += e.clientY - this._viewState.lastY;
                this._viewState.lastX = e.clientX;
                this._viewState.lastY = e.clientY;
                this._applyStageTransform();
            });
            globalThis.addEventListener("mouseup", () => {
                if (this._viewState.isDragging) {
                    this._viewState.isDragging = false;
                    const c = this.element.querySelector(".visage-preview-content.stage-mode");
                    if (c) c.style.cursor = "grab";
                }
            });
            this._dragBound = true;
        }
    }

    /**
     * Restores a slider to its default value when it is double-clicked. The default comes from
     * the slider's data-default attribute (set through the visage-range partial's default
     * parameter), so each slider declares its own; a slider with no default is left alone.
     *
     * A bubbling "input" event is dispatched rather than updating anything directly, so the reset
     * takes exactly the same path as dragging the slider: the editor's root listener marks the
     * form dirty and refreshes the preview, and VisageRangeDisplay updates the value chip, the
     * track fill and any editable number chip (which in turn notifies the form change handler).
     *
     * @param {HTMLInputElement} slider - The double-clicked range input.
     */
    _resetSliderDefault(slider) {
        const defaultValue = slider.dataset.default;
        if (slider.disabled || defaultValue === undefined || defaultValue === "") return;

        slider.value = defaultValue;
        slider.dispatchEvent(new Event("input", { bubbles: true }));
    }

    /**
     * The status each status condition has saved, so the status lists can keep showing it (see
     * _getStatusEffectOptions).
     * @returns {string[]}
     * @private
     */
    _savedStatusIds() {
        return (this._automationData?.conditions ?? []).filter((condition) => condition.type === "status" && condition.statusId).map((condition) => condition.statusId);
    }

    /**
     * The options of a status condition's status list: the system's statuses, then the Active
     * Effects on the sample actor (the selected token's, otherwise the Visage's own, see
     * _sampleActor), then any value in `keep` not already listed.
     *
     * `keep` matters because a status list only shows a value it has an option for. A status
     * chosen from a token's Active Effects drops out of the list when that token is deselected
     * (or the Active Effect ends), and the list would then show "Custom or None" and save that,
     * losing the choice. Keeping the saved value as an option prevents that.
     *
     * @param {string[]} [keep=[]] - Values that must stay in the list (saved or currently shown).
     * @returns {Array<{value: string, label: string}>}
     * @private
     */
    _getStatusEffectOptions(keep = []) {
        // Safely extract effects whether the system defines them as an Array or an Object
        const rawEffects = Array.isArray(CONFIG.statusEffects) ? CONFIG.statusEffects : Object.values(CONFIG.statusEffects || {});

        // Format and localise, falling back to legacy 'label' or raw 'id' if 'name' is missing
        const effects = rawEffects.map((s) => ({
            value: s.id,
            label: game.i18n.localize(s.name || s.label || s.id),
        }));

        const isListed = (value) => effects.some((existing) => existing.value.toLowerCase() === value.toLowerCase());

        // Add every Active Effect applied to the sample actor (none for a global Visage with no
        // token selected). appliedEffects includes the ones carried by the actor's items.
        for (const effect of this._sampleActor()?.appliedEffects ?? []) {
            const name = effect.name || effect.label;
            if (name && !isListed(name)) {
                effects.push({ value: name, label: game.i18n.format("VISAGE.Editor.Triggers.ActiveOnActor", { name }) });
            }
        }

        // Keep saved and shown values, so the list never loses a choice (see above)
        for (const value of keep) {
            if (value && !isListed(value)) effects.push({ value, label: value });
        }

        // Sort alphabetically by the localized label for better UX
        effects.sort((a, b) => a.label.localeCompare(b.label));
        return effects;
    }

    _getWeatherOptions() {
        const effects = [];
        // Extract weather types from the global configuration
        for (const [key, config] of Object.entries(CONFIG.weatherEffects || {})) {
            const label = game.i18n.localize(config.label || config.name || key);
            effects.push({ value: key, label: label });
        }
        effects.sort((a, b) => a.label.localeCompare(b.label));
        return effects;
    }

    _getLightAnimationOptions() {
        return {
            "": game.i18n.localize("VISAGE.LightAnim.None"),
            torch: game.i18n.localize("VISAGE.LightAnim.Torch"),
            pulse: game.i18n.localize("VISAGE.LightAnim.Pulse"),
            chroma: game.i18n.localize("VISAGE.LightAnim.Chroma"),
            wave: game.i18n.localize("VISAGE.LightAnim.Wave"),
            fog: game.i18n.localize("VISAGE.LightAnim.Fog"),
            sunburst: game.i18n.localize("VISAGE.LightAnim.Sunburst"),
            dome: game.i18n.localize("VISAGE.LightAnim.Dome"),
            emanation: game.i18n.localize("VISAGE.LightAnim.Emanation"),
            hexa: game.i18n.localize("VISAGE.LightAnim.Hexa"),
            ghost: game.i18n.localize("VISAGE.LightAnim.Ghost"),
            energy: game.i18n.localize("VISAGE.LightAnim.Energy"),
            hole: game.i18n.localize("VISAGE.LightAnim.Hole"),
            vortex: game.i18n.localize("VISAGE.LightAnim.Vortex"),
            witchwave: game.i18n.localize("VISAGE.LightAnim.Witchwave"),
            rainbowswirl: game.i18n.localize("VISAGE.LightAnim.RainbowSwirl"),
            radialrainbow: game.i18n.localize("VISAGE.LightAnim.RadialRainbow"),
            fairy: game.i18n.localize("VISAGE.LightAnim.Fairy"),
            grid: game.i18n.localize("VISAGE.LightAnim.Grid"),
            starlight: game.i18n.localize("VISAGE.LightAnim.Starlight"),
            revolving: game.i18n.localize("VISAGE.LightAnim.Revolving"),
            siren: game.i18n.localize("VISAGE.LightAnim.Siren"),
            smokepatch: game.i18n.localize("VISAGE.LightAnim.SmokePatch"),
        };
    }

    _getEasingChoices() {
        const easings = [
            "easeInSine",
            "easeOutSine",
            "easeInOutSine",
            "easeInQuad",
            "easeOutQuad",
            "easeInOutQuad",
            "easeInCubic",
            "easeOutCubic",
            "easeInOutCubic",
            "easeInQuart",
            "easeOutQuart",
            "easeInOutQuart",
            "easeInQuint",
            "easeOutQuint",
            "easeInOutQuint",
            "easeInExpo",
            "easeOutExpo",
            "easeInOutExpo",
            "easeInCirc",
            "easeOutCirc",
            "easeInOutCirc",
            "easeInBack",
            "easeOutBack",
            "easeInOutBack",
            "easeInElastic",
            "easeOutElastic",
            "easeInOutElastic",
            "easeInBounce",
            "easeOutBounce",
            "easeInOutBounce",
        ];
        // Convert array to an object { "easeInSine": "easeInSine" } for selectOptions
        return easings.reduce((acc, ease) => {
            acc[ease] = ease;
            return acc;
        }, {});
    }

    _getLocalizedLightAnim() {
        const animType = this._lightData?.animation?.type || "";
        const animKey = `VISAGE.LightAnim.${animType.charAt(0).toUpperCase() + animType.slice(1)}`;
        let localizedAnim = animType && game.i18n.has(animKey) ? game.i18n.localize(animKey) : animType;
        return localizedAnim.replace(" (*)", "");
    }

    /**
     * Approximates Sequencer's native offset logic into raw CSS
     * to render the visual effect accurately in the HTML preview stage.
     * @private
     */
    _calculateEffectPreviewStyle(effect, tAnchorX, tAnchorY, flipX, flipY, tScaleX = 1, tScaleY = 1) {
        // A radius is measured from the token's centre and doesn't follow its image (as on the canvas)
        const isRadius = VisageDataPaths.readsRadius(effect);
        const scale = isRadius ? this._previewRadiusScale(effect) : (effect.scale ?? 1);
        const rotation = effect.rotation || 0;
        const bindToSprite = !isRadius && (effect.bindToSprite ?? true);

        const offsetX = effect.offsetX ?? 0;
        const offsetY = effect.offsetY ?? 0;

        let topPct = 50;
        let leftPct = 50;

        // 1. Global Anchor Correction: Tracks the texture's native shift.
        // NEVER mirrored, but multiplied by the texture scale.
        if (bindToSprite) {
            leftPct += (0.5 - tAnchorX) * 100 * tScaleX;
            topPct += (0.5 - tAnchorY) * 100 * tScaleY;
        }

        // 2. Local User Offset: Mirrors with the token so it stays on the correct shoulder.
        if (offsetX !== 0) leftPct += offsetX * 100 * (flipX ? -1 : 1);
        if (offsetY !== 0) topPct += offsetY * 100 * (flipY ? -1 : 1);

        return `position: absolute; margin: 0; top: ${topPct}%; left: ${leftPct}%; transform: translate(-50%, -50%) rotate(${rotation}deg) scale(${scale});`;
    }

    _getFitOptions() {
        return {
            contain: game.i18n.localize("VISAGE.Fit.Contain"),
            cover: game.i18n.localize("VISAGE.Fit.Cover"),
            fill: game.i18n.localize("VISAGE.Fit.Fill"),
            width: game.i18n.localize("VISAGE.Fit.Width"),
            height: game.i18n.localize("VISAGE.Fit.Height"),
        };
    }
}
