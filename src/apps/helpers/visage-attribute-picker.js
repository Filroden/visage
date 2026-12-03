import { VisageUtilities } from "../../utils/visage-utilities.js";
import { VisageDataPaths } from "../../core/visage-data-paths.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

export class VisageAttributePicker extends HandlebarsApplicationMixin(ApplicationV2) {
    constructor(options = {}) {
        super(options);
        this.actor = options.actor;
        this.onSelect = options.onSelect;
        this.isLocal = options.isLocal ?? false;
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
        if (!this.actor) return { attributes: [] };

        // The listing rules (which values are offered, and how paths are written) are shared
        // with the rest of Visage's path reading
        const attributes = VisageDataPaths.listFields(this.actor, { roots: ["system"] }).map((field) => ({
            ...field,
            // Capitalise the first letter to match the en.json keys (e.g., "TypeNumber")
            typeLabel: game.i18n.localize(`VISAGE.Editor.Triggers.Type${field.type.charAt(0).toUpperCase() + field.type.slice(1)}`),
        }));

        return {
            attributes,
            isEmpty: attributes.length === 0,
        };
    }

    _onRender(_context, _options) {
        VisageUtilities.applyVisageTheme(this.element, this.isLocal);

        // Bind the live search bar using pure DOM manipulation
        const searchInput = this.element.querySelector(".visage-attribute-search");
        const items = this.element.querySelectorAll(".attribute-item");
        const emptyState = this.element.querySelector(".empty-state-dynamic");

        if (searchInput) {
            searchInput.addEventListener("input", (e) => {
                const query = e.target.value.trim().toLowerCase();
                let visibleCount = 0;

                // Loop through all items and hide/show them based on the query
                items.forEach((item) => {
                    const path = item.dataset.path.toLowerCase();
                    if (path.includes(query)) {
                        item.style.display = "flex"; // Match the CSS display type
                        visibleCount++;
                    } else {
                        item.style.display = "none";
                    }
                });

                // Toggle the empty state message if no results match
                if (emptyState) {
                    emptyState.style.display = visibleCount === 0 ? "block" : "none";
                }
            });

            // Auto-focus the search bar when the window opens
            searchInput.focus();
        }
    }

    _onSelectAttribute(event, target) {
        const path = target.closest(".attribute-item").dataset.path;
        if (this.onSelect) {
            this.onSelect(path);
        }
        this.close();
    }
}
