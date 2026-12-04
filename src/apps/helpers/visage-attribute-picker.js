import { VisageUtilities } from "../../utils/visage-utilities.js";
import { VisageDataPaths } from "../../core/visage-data-paths.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

/**
 * Where the picker can list values from, and the path prefix a value chosen from each is given
 * (see VisageDataPaths.PREFIXES), so the chosen path is read from the same place.
 */
const SOURCES = Object.freeze({
    effect: { prefix: VisageDataPaths.PREFIXES.effect, roots: ["flags", "system"] },
    actor: { prefix: VisageDataPaths.PREFIXES.actor, roots: ["system", "flags"] },
});

/**
 * Lists the values on an actor (or one of its active effects) for a path field to read from.
 *
 * Opened without `sources`, it lists the actor's `system` data with bare paths and every listable
 * type, as the automation's attribute conditions expect. Opened with `sources` (for a field such as
 * an effect's radius path), it offers a choice of where to read from, lists only values of
 * `valueType`, and gives each path the prefix of its source (`@effect.` or `@actor.`).
 *
 * Opened with `matchedEffectTest` (for a status condition's test), it lists the values of the
 * actor's Active Effects only, with the ones the condition matches first, every listable type,
 * and bare paths: the test is always read inside the Active Effect its condition matched, so a
 * prefix would say nothing.
 */
export class VisageAttributePicker extends HandlebarsApplicationMixin(ApplicationV2) {
    /**
     * @param {Object} options
     * @param {Actor} options.actor - The actor whose values are listed.
     * @param {Function} options.onSelect - Called with the chosen path.
     * @param {boolean} [options.isLocal=false] - Use the local Visage theme.
     * @param {string[]} [options.sources] - Where values can be read from ("effect", "actor"), in
     *   the order offered. The first is selected.
     * @param {string} [options.valueType] - Only list values of this type (see
     *   VisageDataPaths.listFields).
     * @param {ActiveEffect[]} [options.preferredEffects] - Effects to list first and select first
     *   (the effects the Visage's status condition matches on this actor).
     * @param {boolean} [options.hasStatusCondition=true] - Whether the Visage has a status
     *   condition. Without one, nothing triggers it, so an `@effect.` path is never read; the
     *   picker says so while an effect is being browsed.
     * @param {boolean} [options.matchedEffectTest=false] - The path is a status condition's test:
     *   list Active Effects only, and fill in the path without a prefix. `sources` is ignored,
     *   and `preferredEffects` should be the effects that condition matches.
     */
    constructor(options = {}) {
        super(options);
        this.actor = options.actor;
        this.onSelect = options.onSelect;
        this.isLocal = options.isLocal ?? false;
        this.matchedEffectTest = options.matchedEffectTest ?? false;
        this.sources = this.matchedEffectTest ? ["effect"] : (options.sources ?? []).filter((source) => SOURCES[source]);
        this.valueType = options.valueType;
        this.preferredEffects = options.preferredEffects ?? [];
        this.hasStatusCondition = options.hasStatusCondition ?? true;
        this.source = this.sources[0] ?? null;
        this.effectUuid = null;
        this._query = "";
    }

    static DEFAULT_OPTIONS = {
        tag: "div",
        id: "visage-attribute-picker",
        classes: ["visage", "visage-attribute-picker-app"],
        window: {
            title: "VISAGE.Editor.Triggers.AttributePicker",
            icon: "visage-icon attribute-picker ",
            resizable: true,
        },
        position: { width: 400, height: 500 },
        actions: {
            selectAttribute: VisageAttributePicker.prototype._onSelectAttribute,
        },
    };

    static PARTS = {
        picker: {
            template: "modules/visage/templates/helpers/visage-attribute-picker.hbs",
            scrollable: [".visage-attribute-list"],
        },
    };

    async _prepareContext() {
        if (!this.actor) return { attributes: [], isEmpty: true, emptyText: game.i18n.localize("VISAGE.AttributePicker.Empty") };
        if (this.sources.length === 0) return this._listContext(this._withTypeLabels(VisageDataPaths.listFields(this.actor, { roots: ["system"] })));

        const effects = this._effectOptions();
        const effect = this.source === "effect" ? this._selectedEffect(effects) : null;
        const fields = this._sourceFields(effect);
        const context = this._listContext(this._withTypeLabels(fields));

        if (this.source === "effect" && effects.length === 0) {
            context.emptyText = game.i18n.format("VISAGE.AttributePicker.NoEffects", { actor: this.actor.name });
        }

        return {
            ...context,
            hasSources: true,
            // A choice of one would only be noise (a status condition's test reads Active Effects only)
            showSourceToggle: this.sources.length > 1,
            sourceOptions: this.sources.map((source) => ({ value: source, label: game.i18n.localize(`VISAGE.AttributePicker.Source.${source}`), isChecked: source === this.source })),
            showEffects: this.source === "effect" && effects.length > 0,
            effectOptions: effects.map((option) => ({ ...option, isSelected: option.uuid === effect?.uuid })),
            sampleText: this._sampleText(effect),
            conditionWarning: this.source === "effect" && !this.hasStatusCondition ? game.i18n.localize("VISAGE.AttributePicker.NoStatusCondition") : "",
        };
    }

    /**
     * The values listed for the selected source: the selected effect's (none if the actor has no
     * effects) or the actor's, filtered by valueType, with the source's path prefix (none for a
     * status condition's test, see the constructor).
     * @private
     */
    _sourceFields(effect) {
        const { prefix, roots } = SOURCES[this.source];
        const document = this.source === "effect" ? effect : this.actor;
        if (!document) return [];
        return VisageDataPaths.listFields(document, { roots, prefix: this.matchedEffectTest ? "" : prefix, type: this.valueType });
    }

    /**
     * The actor's active effects that can be browsed: the preferred ones (see the constructor)
     * first, then the rest by name. An effect carried by an item is labelled with the item too, as
     * some systems give several items an effect of the same name.
     * @returns {Array<{uuid: string, label: string, effect: ActiveEffect}>}
     * @private
     */
    _effectOptions() {
        // appliedEffects includes effects carried by the actor's items, as the automation reads them
        const effects = Array.from(this.actor.appliedEffects ?? this.actor.effects ?? []);
        const preferred = new Set(this.preferredEffects.map((effect) => effect.uuid));
        // A test's preferred effects are the ones its own condition matches, not the Visage's in general
        const matchesKey = this.matchedEffectTest ? "VISAGE.AttributePicker.EffectMatchesCondition" : "VISAGE.AttributePicker.EffectMatches";
        const label = (effect) => {
            const name = effect.parent?.documentName === "Item" ? `${effect.name} (${effect.parent.name})` : effect.name;
            return preferred.has(effect.uuid) ? game.i18n.format(matchesKey, { name }) : name;
        };

        return effects
            .map((effect) => ({ uuid: effect.uuid, label: label(effect), effect, preferred: preferred.has(effect.uuid) }))
            .sort((a, b) => Number(b.preferred) - Number(a.preferred) || a.label.localeCompare(b.label));
    }

    /**
     * The effect being browsed: the one chosen, or the first listed (a preferred one, if any).
     * @private
     */
    _selectedEffect(options) {
        const chosen = options.find((option) => option.uuid === this.effectUuid) ?? options[0] ?? null;
        this.effectUuid = chosen?.uuid ?? null;
        return chosen?.effect ?? null;
    }

    /**
     * The line saying where the listed values come from. For an effect, it also explains that a
     * chosen path is read from whichever effect triggers the Visage (or, for a status condition's
     * test, whichever matches that condition), not only this one.
     * @private
     */
    _sampleText(effect) {
        let text = "";
        if (this.source === "actor") text = game.i18n.format("VISAGE.AttributePicker.FromActor", { actor: this.actor.name });
        else if (effect) text = game.i18n.format(this.matchedEffectTest ? "VISAGE.AttributePicker.FromMatchedEffect" : "VISAGE.AttributePicker.FromEffect", { effect: effect.name, actor: this.actor.name });
        if (text && this.valueType === "number") text += ` ${game.i18n.localize("VISAGE.AttributePicker.NumbersOnly")}`;
        return text;
    }

    /** @private */
    _withTypeLabels(fields) {
        return fields.map((field) => ({
            ...field,
            // Capitalise the first letter to match the en.json keys (e.g., "TypeNumber")
            typeLabel: game.i18n.localize(`VISAGE.Editor.Triggers.Type${field.type.charAt(0).toUpperCase() + field.type.slice(1)}`),
        }));
    }

    /** @private */
    _listContext(attributes) {
        return { attributes, isEmpty: attributes.length === 0, emptyText: game.i18n.localize("VISAGE.AttributePicker.Empty") };
    }

    _onRender(_context, _options) {
        VisageUtilities.applyVisageTheme(this.element, this.isLocal);
        this._bindSourceControls();
        this._bindSearch();
    }

    /**
     * The source toggle and the effect list re-render the picker with the new choice. They are
     * replaced on every render, so binding them here doesn't add a second listener.
     * @private
     */
    _bindSourceControls() {
        this.element.querySelector(".visage-picker-source")?.addEventListener("change", (event) => {
            if (event.target.name === "pickerSource") this.source = event.target.value;
            else if (event.target.name === "pickerEffect") this.effectUuid = event.target.value;
            else return;
            this.render();
        });
    }

    /**
     * Filters the listed paths as the search bar is typed in. The query is kept, so it still
     * applies after a change of source re-renders the list.
     * @private
     */
    _bindSearch() {
        const searchInput = this.element.querySelector(".visage-attribute-search");
        if (!searchInput) return;

        searchInput.value = this._query;
        this._applySearch();
        searchInput.addEventListener("input", (event) => {
            this._query = event.target.value;
            this._applySearch();
        });

        // Focus the search bar, so typing can start straight away
        searchInput.focus();
    }

    /** @private */
    _applySearch() {
        const query = this._query.trim().toLowerCase();
        let visibleCount = 0;
        for (const item of this.element.querySelectorAll(".attribute-item")) {
            const visible = item.dataset.path.toLowerCase().includes(query);
            item.hidden = !visible;
            if (visible) visibleCount++;
        }

        const emptyState = this.element.querySelector(".empty-state-dynamic");
        if (emptyState) emptyState.hidden = visibleCount > 0;
    }

    _onSelectAttribute(event, target) {
        const path = target.closest(".attribute-item").dataset.path;
        if (this.onSelect) {
            this.onSelect(path);
        }
        this.close();
    }
}
