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
                        enabled: new BooleanField({ initial: false, label: "VISAGE.GlobalEditor.RingEnable" }),
                        colors: new SchemaField({
                            ring: new ColorField({ required: false, nullable: true, initial: null, label: "VISAGE.RingConfig.RingColor" }),
                            background: new ColorField({ required: false, nullable: true, initial: null, label: "VISAGE.RingConfig.BackgroundColor" }),
                        }),
                        subject: new SchemaField({
                            texture: new StringField({ required: false, nullable: true, initial: null, label: "VISAGE.RingConfig.SubjectTexture" }),
                            scale: new NumberField({ initial: 1, label: "VISAGE.RingConfig.SubjectScale" }),
                        }),
                        effects: new NumberField({ initial: 0, integer: true, label: "VISAGE.RingConfig.Effects.Label" }),
                    },
                    { required: false, nullable: true, label: "VISAGE.Editor.Tabs.Ring" },
                ),

                light: new ObjectField({ initial: {}, label: "VISAGE.Editor.Light.SettingsTitle" }),
                portrait: new StringField({ required: false, nullable: true, label: "VISAGE.GlobalEditor.ActorPortrait" }),

                // CUSTOM VISAGE PROPERTIES:
                scale: new NumberField({ min: 0.01, required: false, nullable: true, label: "VISAGE.Config.List.Scale" }),
                mirrorX: new BooleanField({ required: false, nullable: true, label: "VISAGE.Mirror.Label.Horizontal" }),
                mirrorY: new BooleanField({ required: false, nullable: true, label: "VISAGE.Mirror.Label.Vertical" }),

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
}
