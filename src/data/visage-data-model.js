const { StringField, NumberField, BooleanField, ObjectField, ArrayField, SchemaField, DataField, ColorField } = foundry.data.fields;

/**
 * Represents the unified data structure for a Visage.
 * Acts as the single source of truth for saving, validating, and formatting
 * Visage metadata, automation rules, and visual token/actor permutations.
 *
 * @extends {foundry.abstract.DataModel}
 */
export class VisageDataModel extends foundry.abstract.DataModel {
    /**
     * What a Visage does to the token's Dynamic Ring and Light Source (`changes.ring.state`,
     * `changes.light.state`). INHERIT leaves whatever the layers beneath (or the token) set;
     * ON replaces it with the Visage's own settings, all of them; OFF removes it, with all its
     * settings. There is no partial inheritance: a setting left empty under ON is Foundry's
     * default, not the token's.
     */
    static SWITCH = Object.freeze({ INHERIT: "inherit", ON: "on", OFF: "off" });

    /** The switches `state` replaced in 5.15, by the part of `changes` they belonged to. */
    static LEGACY_SWITCH_KEYS = Object.freeze({ ring: "enabled", light: "active" });

    /**
     * The explicit whitelist of flattened properties that Visage actively intercepts
     * to maintain dynamic visual authority over third-party updates.
     */
    static CONTROLLED_KEYS = [
        "name",
        "width",
        "height",
        "depth",
        "alpha",
        "lockRotation",
        "animateTransition",
        "disposition",

        // Texture Properties
        "texture.src",
        "texture.scaleX",
        "texture.scaleY",
        "texture.anchorX",
        "texture.anchorY",
        "texture.fit",

        // Dynamic Ring Properties
        "ring.enabled",
        "ring.colors.ring",
        "ring.colors.background",
        "ring.subject.texture",
        "ring.subject.scale",
        "ring.effects",

        // Light Properties
        "light.dim",
        "light.bright",
        "light.color",
        "light.alpha",
        "light.angle",
        "light.luminosity",
        "light.priority",
        "light.animation.type",
        "light.animation.speed",
        "light.animation.intensity",

        // Third-Party Integrations
        "flags.dylans-animated-tokens.spritesheet",
        "flags.dylans-animated-tokens.sheetstyle",
        "flags.dylans-animated-tokens.separateidle",
        "flags.dylans-animated-tokens.sheetsrc",
        "flags.dylans-animated-tokens.animationframes",
        "flags.dylans-animated-tokens.noidle",
        "flags.dylans-animated-tokens.dirorder",
        "flags.dylans-animated-tokens.animlist",
        "flags.dylans-animated-tokens.unlockedanchor",
        "flags.dylans-animated-tokens.unlockedfit",
        "flags.rmu-lighting-vision.baseIllumination",
        "flags.rmu-lighting-vision.isMagical",
        "flags.rmu-lighting-vision.isUtter",
        "flags.rmu-lighting-vision.isConstant",
    ];

    // 1. Define the Unified Schema (Everything a Visage represents)
    static defineSchema() {
        return {
            // ==========================================
            // 1. ROOT PROPERTIES (Visage Metadata)
            // ==========================================
            id: new StringField({ required: false, nullable: true }),
            label: new StringField({ required: true, initial: "New Visage", label: "VISAGE.GlobalEditor.Label" }),
            category: new StringField({ required: false, nullable: true, label: "VISAGE.GlobalEditor.Category" }),
            tags: new ArrayField(new StringField(), { initial: [], label: "VISAGE.GlobalEditor.Tags" }),
            mode: new StringField({ required: true, initial: "identity", choices: ["identity", "overlay"], label: "VISAGE.GlobalEditor.Mode" }),
            public: new BooleanField({ initial: false, label: "VISAGE.GlobalEditor.Visibility" }),
            playerVisibility: new StringField({
                required: true,
                initial: "visible",
                choices: ["visible", "locked", "hidden"],
                label: "VISAGE.GlobalEditor.PlayerVisibility",
            }),
            deleted: new BooleanField({ initial: false }),
            updated: new NumberField({ required: false, nullable: true, integer: true }),
            // When a global Visage was first saved and when it was moved to the bin (the library
            // sorts by them); local Visages leave them empty
            created: new NumberField({ required: false, nullable: true, integer: true }),
            deletedAt: new NumberField({ required: false, nullable: true, integer: true }),

            automation: new SchemaField(
                {
                    enabled: new BooleanField({ initial: false, label: "VISAGE.Editor.Triggers.Enable" }),
                    logic: new StringField({ initial: "AND", choices: ["AND", "OR"], label: "VISAGE.Editor.Triggers.LogicHint" }),

                    onEnter: new SchemaField({
                        action: new StringField({ initial: "apply", choices: ["apply", "remove"] }),
                        priority: new NumberField({ initial: 0, label: "VISAGE.Editor.Triggers.Priority" }),
                    }),

                    onExit: new SchemaField({
                        action: new StringField({ initial: "remove", choices: ["apply", "remove"] }),
                        priority: new NumberField({ initial: 0, label: "VISAGE.Editor.Triggers.Priority" }),
                    }),

                    conditions: new ArrayField(
                        new SchemaField({
                            id: new StringField({ required: true, blank: false }),
                            disabled: new BooleanField({ initial: false }),
                            type: new StringField({ required: true, choices: ["attribute", "status", "event"] }),
                            operator: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.Operator" }),

                            // --- Attribute Condition Properties ---
                            path: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.DataPath" }),
                            dataType: new StringField({ required: false, nullable: true, choices: ["boolean", "string", "number"], label: "VISAGE.Editor.Triggers.DataType" }),
                            mode: new StringField({ required: false, nullable: true, choices: ["percent", "absolute"], label: "VISAGE.Editor.Triggers.Mode" }),
                            denominatorPath: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.DenominatorPath" }),
                            value: new DataField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.Value" }),

                            // --- Status Condition Properties ---
                            statusId: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.StatusId" }),
                            customStatus: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.CustomStatusName" }),
                            // An optional test on the effect the status matched, with an attribute
                            // condition's fields under their own names (the status condition uses
                            // `operator` for applied or not). Null (or no path) means no test, as
                            // in rules saved before tests existed. `value` is a DataField so it can
                            // hold text, numbers or true/false, and later a formula.
                            test: new SchemaField(
                                {
                                    path: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.DataPath" }),
                                    dataType: new StringField({ required: false, nullable: true, choices: ["boolean", "string", "number"], label: "VISAGE.Editor.Triggers.DataType" }),
                                    operator: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.Operator" }),
                                    value: new DataField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.Value" }),
                                    mode: new StringField({ required: false, nullable: true, choices: ["percent", "absolute"], label: "VISAGE.Editor.Triggers.Mode" }),
                                    denominatorPath: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.DenominatorPath" }),
                                },
                                { required: false, nullable: true, initial: null },
                            ),

                            // --- Event Condition Properties ---
                            eventId: new StringField({
                                required: false,
                                nullable: true,
                                choices: ["combat", "targeted", "facing", "elevation", "globalLight", "darkness", "region", "time", "weather", "visibility"],
                                label: "VISAGE.Editor.Triggers.EventId",
                            }),
                            startAngle: new NumberField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.AngleStart" }),
                            endAngle: new NumberField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.AngleEnd" }),
                            regionId: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.RegionId" }),
                            startTime: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.StartTime" }),
                            endTime: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.EndTime" }),
                            weatherId: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.WeatherId" }),
                            customWeather: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Triggers.CustomWeather" }),
                        }),
                        { initial: [], label: "VISAGE.Editor.Triggers.Conditions" },
                    ),
                },
                { required: false, nullable: true, label: "VISAGE.Editor.Tabs.Triggers" },
            ),

            // Who sees the Visage once applied, however it is applied (see VisageAudience). Null
            // is no rule: everyone, or whatever audience an apply chooses. A region rule shows it
            // to the tokens inside a region attached to the token wearing it, named by name or id,
            // or any such region when the name is blank or null.
            audience: new SchemaField(
                {
                    kind: new StringField({ required: true, blank: false, initial: "region", choices: ["region"] }),
                    region: new StringField({ required: false, nullable: true, initial: null }),
                },
                { required: false, nullable: true, initial: null },
            ),

            // ==========================================
            // 2. THE VISUAL PAYLOAD (The Token/Actor Changes)
            // ==========================================

            changes: new SchemaField({
                // FOUNDRY PROPERTIES:
                name: new StringField({ required: false, nullable: true, label: "VISAGE.GlobalEditor.NameOverride" }),
                width: new NumberField({ required: false, nullable: true, initial: null, min: 0, label: "VISAGE.Config.List.Width" }),
                height: new NumberField({ required: false, nullable: true, initial: null, min: 0, label: "VISAGE.Config.List.Height" }),
                depth: new NumberField({ required: false, nullable: true, initial: null, min: 0, label: "VISAGE.Config.List.DimZ" }),
                alpha: new NumberField({ required: false, nullable: true, initial: null, min: 0, max: 1, label: "VISAGE.Config.Opacity.Label" }),
                lockRotation: new BooleanField({ required: false, nullable: true, initial: null, label: "VISAGE.RotationLock.Label" }),
                animateTransition: new BooleanField({ initial: null, required: false, nullable: true, label: "VISAGE.GlobalEditor.AnimateTransition" }),
                disposition: new NumberField({
                    required: false,
                    nullable: true,
                    initial: null,
                    choices: [-2, -1, 0, 1],
                    label: "VISAGE.Disposition.Label",
                }),

                texture: new SchemaField({
                    src: new StringField({ required: false, nullable: true, label: "VISAGE.GlobalEditor.TokenImage" }),
                    anchorX: new NumberField({ required: false, nullable: true, initial: null, label: "VISAGE.Config.List.Anchor" }),
                    anchorY: new NumberField({ required: false, nullable: true, initial: null, label: "VISAGE.Config.List.Anchor" }),
                    fit: new StringField({
                        required: false,
                        nullable: true,
                        initial: null,
                        choices: ["contain", "cover", "fill", "width", "height"],
                        label: "VISAGE.Config.List.Fit",
                    }),
                }),

                ring: new SchemaField(
                    {
                        colors: new SchemaField({
                            ring: new ColorField({ required: false, nullable: true, initial: null, label: "VISAGE.RingConfig.RingColor" }),
                            background: new ColorField({ required: false, nullable: true, initial: null, label: "VISAGE.RingConfig.BackgroundColor" }),
                        }),
                        subject: new SchemaField({
                            texture: new StringField({ required: false, nullable: true, initial: null, label: "VISAGE.RingConfig.SubjectTexture" }),
                            scale: new NumberField({ initial: 1, label: "VISAGE.RingConfig.SubjectScale" }),
                        }),
                        effects: new NumberField({ initial: 0, integer: true, label: "VISAGE.RingConfig.Effects.Label" }),
                        // Listed last: the v5.15 migration adds it to stored Visages after their
                        // other ring settings, and the older migration steps compare stored and
                        // cleaned Visages as JSON, so the two must list the keys in the same order
                        state: new StringField({ initial: this.SWITCH.INHERIT, choices: Object.values(this.SWITCH), label: "VISAGE.GlobalEditor.RingEnable" }),
                    },
                    { required: false, nullable: true, label: "VISAGE.Editor.Tabs.Ring" },
                ),

                // The light's settings as Foundry stores a token's light, plus `state` (see SWITCH).
                // An ObjectField, so `state` isn't checked here: migrateData sets it, and
                // tokenLight treats anything other than ON or OFF as INHERIT.
                light: new ObjectField({ initial: {}, label: "VISAGE.Editor.Light.SettingsTitle" }),
                portrait: new StringField({ required: false, nullable: true, label: "VISAGE.GlobalEditor.ActorPortrait" }),

                // CUSTOM VISAGE PROPERTIES:
                scale: new NumberField({ min: 0.01, required: false, nullable: true, label: "VISAGE.Config.List.Scale" }),
                mirrorX: new BooleanField({ required: false, nullable: true, initial: null, label: "VISAGE.Mirror.Label.Horizontal" }),
                mirrorY: new BooleanField({ required: false, nullable: true, initial: null, label: "VISAGE.Mirror.Label.Vertical" }),

                effects: new ArrayField(
                    new SchemaField({
                        // Universal Properties
                        id: new StringField({ required: true, blank: false }),
                        type: new StringField({
                            required: true,
                            choices: ["visual", "audio", "macro", "tmfx"],
                        }),
                        label: new StringField({ required: true, initial: "New Effect", label: "VISAGE.Editor.Effects.NamePlaceholder" }),
                        disabled: new BooleanField({ initial: false }),
                        delay: new NumberField({ initial: 0, label: "VISAGE.Editor.Effects.Delay" }),

                        // Visual & Audio Properties
                        path: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Effects.Path" }),
                        scale: new NumberField({ initial: 1, nullable: true, label: "VISAGE.Config.List.Scale" }),
                        // How a visual effect is sized: by `scale` (relative to the token, the default, so
                        // effects saved before radius sizing existed keep their size) or by `radius` (a
                        // distance in the scene's units, from the token's centre). The radius can be read
                        // from game data through `radiusPath`; when the path gives no number, `radius` is
                        // used, and with neither the effect isn't played.
                        sizeMode: new StringField({ initial: "scale", required: false, choices: ["scale", "radius"], label: "VISAGE.Editor.Effects.SizeMode" }),
                        radius: new NumberField({ initial: null, required: false, nullable: true, min: 0, label: "VISAGE.Editor.Effects.Radius" }),
                        radiusPath: new StringField({ initial: null, required: false, nullable: true, label: "VISAGE.Editor.Effects.RadiusPath" }),
                        // For an effect sized by radius: whether its art is measured when it is applied and
                        // scaled so the edge of the art sits on the radius (most art doesn't reach
                        // the edge of its frame). Off, the frame's edge sits on the radius.
                        fitArt: new BooleanField({ initial: true, label: "VISAGE.Editor.Effects.FitArt" }),
                        opacity: new NumberField({ initial: 1, min: 0, max: 1, nullable: true, label: "VISAGE.Config.Opacity.Label" }),
                        bindRotation: new BooleanField({ initial: true, label: "VISAGE.Editor.Effects.BindRotation" }),
                        bindToSprite: new BooleanField({ initial: true, label: "VISAGE.Editor.Effects.BindToSprite" }),
                        offsetX: new NumberField({ initial: 0, nullable: true, label: "VISAGE.Editor.Effects.OffsetX" }),
                        offsetY: new NumberField({ initial: 0, nullable: true, label: "VISAGE.Editor.Effects.OffsetY" }),
                        rotation: new NumberField({ initial: 0, nullable: true, label: "VISAGE.Rotation.Label" }),
                        rotationRandom: new BooleanField({ initial: false }),
                        tint: new ColorField({ required: false, nullable: true, initial: null, label: "VISAGE.Editor.Effects.Tint" }),
                        zOrder: new StringField({ required: false, nullable: true, choices: ["above", "below"], label: "VISAGE.Editor.Effects.Layering" }),
                        loop: new BooleanField({ initial: true, label: "VISAGE.Editor.Effects.Loop" }),
                        fadeIn: new NumberField({ initial: 0, label: "VISAGE.Editor.Effects.FadeIn" }),
                        fadeOut: new NumberField({ initial: 0, label: "VISAGE.Editor.Effects.FadeOut" }),
                        maskToToken: new BooleanField({ initial: false, required: false, label: "VISAGE.Editor.Effects.MaskToToken" }),
                        constrainedByWalls: new BooleanField({ initial: false, required: false, label: "VISAGE.Editor.Effects.ConstrainedByWalls" }),
                        fadeEase: new StringField({ initial: null, required: false, nullable: true, label: "VISAGE.Editor.Effects.FadeEase" }),
                        scaleEase: new StringField({ initial: null, required: false, nullable: true, label: "VISAGE.Editor.Effects.ScaleEase" }),
                        scaleIn: new NumberField({ initial: null, required: false, nullable: true, label: "VISAGE.Editor.Effects.ScaleIn" }),
                        scaleInDuration: new NumberField({ initial: null, required: false, nullable: true, label: "VISAGE.Editor.Effects.ScaleInDuration" }),

                        // Macro Properties
                        uuid: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Effects.MacroUUID" }),

                        // TMFX Properties
                        tmfxPreset: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Effects.TmfxPreset" }),
                        tmfxPayload: new StringField({ required: false, nullable: true, label: "VISAGE.Editor.Effects.TmfxPayload" }),
                    }),
                    { initial: [], label: "VISAGE.Editor.Tabs.Effects" },
                ),

                // THIRD-PARTY INTEGRATION DATA
                flags: new SchemaField(
                    {
                        "dylans-animated-tokens": new SchemaField(
                            {
                                spritesheet: new BooleanField({
                                    initial: false,
                                    label: "VISAGE.Editor.DAT.SpriteSheet",
                                }),
                                sheetstyle: new StringField({
                                    initial: "dlru",
                                    label: "VISAGE.Editor.DAT.SheetStyle",
                                }),
                                separateidle: new BooleanField({
                                    initial: false,
                                    label: "VISAGE.Editor.DAT.SeparateIdle",
                                }),
                                // Prevent cleansing of implicit/inferred properties during state capture
                                sheetsrc: new StringField({
                                    required: false,
                                    nullable: true,
                                    initial: null,
                                }),
                                animationframes: new NumberField({
                                    required: false,
                                    nullable: true,
                                    initial: null,
                                    integer: true,
                                }),
                                noidle: new BooleanField({
                                    initial: false,
                                }),
                                dirorder: new ArrayField(new StringField(), {
                                    initial: null,
                                    nullable: true,
                                }),
                                animlist: new ArrayField(new ArrayField(new DataField()), {
                                    initial: null,
                                    nullable: true,
                                }),
                                unlockedanchor: new BooleanField({
                                    initial: false,
                                }),
                                unlockedfit: new BooleanField({
                                    initial: false,
                                }),
                            },
                            { required: false, nullable: true },
                        ),
                        "rmu-lighting-vision": new SchemaField(
                            {
                                baseIllumination: new StringField({ required: false, nullable: true, initial: null }),
                                isMagical: new BooleanField({ required: false, nullable: true, initial: null }),
                                isUtter: new BooleanField({ required: false, nullable: true, initial: null }),
                                isConstant: new BooleanField({ required: false, nullable: true, initial: null }),
                            },
                            { required: false, nullable: true, initial: null },
                        ),
                    },
                    { required: false, nullable: true },
                ),
            }),
        };
    }

    // ==========================================
    // 3. MIGRATION AND TOKEN DATA
    // ==========================================

    /**
     * Brings Visage data saved by an older version up to the current shape whenever a model is
     * built from it (loading, saving, applying, importing, or data passed to the API).
     * @param {Object} source - The data the model is built from.
     * @returns {Object}
     */
    static migrateData(source) {
        // The ring and light are copied before they're converted: callers often pass a shallow
        // copy of a document's live flags, whose objects must stay as stored (the world
        // migration reads them to find what still needs saving)
        const changes = source?.changes;
        if (this.hasLegacySwitches(changes)) {
            source.changes = { ...changes };
            for (const part of Object.keys(this.LEGACY_SWITCH_KEYS)) {
                if (changes[part] && typeof changes[part] === "object") source.changes[part] = { ...changes[part] };
            }
            this.migrateSwitches(source.changes);
        }
        return super.migrateData(source);
    }

    /**
     * Whether a Visage's changes still use the switches saved before 5.15: `ring.enabled` and
     * `light.active` instead of `state`.
     * @param {Object|undefined} changes - A Visage's (or a layer's) `changes`.
     * @returns {boolean}
     */
    static hasLegacySwitches(changes) {
        return Object.entries(this.LEGACY_SWITCH_KEYS).some(([part, legacyKey]) => this._isLegacy(changes?.[part], legacyKey));
    }

    /**
     * Converts the ring and light switches saved before 5.15 to `state`, in place: switched on
     * becomes ON, and anything else INHERIT, because before 5.15 a Visage could only replace the
     * ring or light, or leave it alone. The old key is removed.
     *
     * Used for Visage records (through migrateData and the world migration) and for layers
     * already applied to tokens (VisageStack), which are copies of records made when applied.
     * @param {Object|undefined} changes - A Visage's (or a layer's) `changes`, changed in place.
     * @returns {boolean} True if anything was converted.
     */
    static migrateSwitches(changes) {
        let migrated = false;
        for (const [part, legacyKey] of Object.entries(this.LEGACY_SWITCH_KEYS)) {
            if (this._migrateSwitch(changes?.[part], legacyKey)) migrated = true;
        }
        return migrated;
    }

    /** @private */
    static _isLegacy(target, legacyKey) {
        return !!target && typeof target === "object" && legacyKey in target;
    }

    /** @private */
    static _migrateSwitch(target, legacyKey) {
        if (!this._isLegacy(target, legacyKey)) return false;
        target.state ??= target[legacyKey] === true ? this.SWITCH.ON : this.SWITCH.INHERIT;
        delete target[legacyKey];
        return true;
    }

    /**
     * The token ring data a Visage's ring sets: its own settings switched on (ON), Foundry's
     * default ring switched off (OFF), or null when the Visage leaves the ring as it is.
     * Foundry switches a ring with `enabled`, which Visage data doesn't store.
     * @param {Object|undefined} ring - A Visage's `changes.ring`.
     * @returns {Object|null}
     */
    static tokenRing(ring) {
        if (ring?.state === this.SWITCH.ON) {
            const settings = foundry.utils.deepClone(ring);
            delete settings.state;
            return { ...settings, enabled: true };
        }
        if (ring?.state === this.SWITCH.OFF) {
            const defaults = foundry.documents.BaseToken.schema.getField("ring").getInitialValue({});
            return { ...defaults, enabled: false };
        }
        return null;
    }

    /**
     * The token light data a Visage's light sets: its own settings (ON), Foundry's default light,
     * which gives no light (OFF), or null when the Visage leaves the light as it is.
     * @param {Object|undefined} light - A Visage's `changes.light`.
     * @returns {Object|null}
     */
    static tokenLight(light) {
        if (light?.state === this.SWITCH.ON) {
            const settings = foundry.utils.deepClone(light);
            delete settings.state;
            return settings;
        }
        if (light?.state === this.SWITCH.OFF) return new foundry.data.LightData().toObject();
        return null;
    }
}
