/**
 * Visage appearance suite.
 *
 * Runs inside a Foundry world as a Game Master, after tests/lib/browser-helpers.js and the system
 * profile. It applies, stacks, removes and reverts each appearance property Visage controls (light,
 * scale, mirroring, anchors, dynamic rings, disposition, opacity, rotation lock, depth, portraits,
 * wildcard textures and ring subjects, and identity switching) and checks what the token shows at
 * each step. The Dynamic Ring and Light Source are checked in each of their three states (inherited,
 * switched on and switched off), on a token with its own ring and light, including layers saved in
 * the shape used before 5.15.
 *
 * Every scenario records the token's appearance before it starts and checks, after a final revert,
 * that the token is back to exactly that. A property that is not restored therefore fails the
 * scenario even when the scenario never set it.
 *
 * It also covers game systems resizing a token while a Visage is active (using the profile's
 * creature size), and PF2e's link between token size and actor size.
 *
 * Fixtures come from kit.tokenSuiteFixtures; everything is removed afterwards.
 */
(() => {
    const kit = globalThis.VisageTestKit;
    if (!kit) throw new Error("Load tests/lib/browser-helpers.js before this suite.");
    const { MODULE_ID, SIZE } = kit;

    const BASE_SIZE = 2;
    const SHRUNK_SIZE = 1;
    const TINY_SIZE = 0.5;
    const DEPTH = 3;
    const SCALE = 2;
    const FADED_ALPHA = 0.5;
    const SECRET_DISPOSITION = -2;
    const ANCHOR = { anchorX: 0.2, anchorY: 0.3 };

    const LIGHT = { dim: 20, bright: 10, color: "#ff8800" };
    const INACTIVE_LIGHT_DIM = 40;
    const RING = { ring: "#ff0000", background: "#000000", effects: 2, subjectScale: 1.2 };

    /** The token's own ring and light, for the scenarios that need a token with them. */
    const BASE_SUBJECT_TEXTURE = "icons/svg/skull.svg";
    const BASE_RING = { enabled: true, colors: { ring: "#00ff00", background: "#0000ff" }, effects: 1, subject: { texture: BASE_SUBJECT_TEXTURE, scale: 1.5 } };
    const BASE_LIGHT = { dim: 30, bright: 15, color: "#00ffff" };
    const BASE_RMU_ILLUMINATION = "2";
    const RMU_NO_ILLUMINATION = "-1";
    const RMU_MODULE_ID = "rmu-lighting-vision";

    /** Core Foundry icons, present in every installation. */
    const BASE_TEXTURE = "icons/svg/mystery-man.svg";
    const DISGUISE_TEXTURE = "icons/svg/cowled.svg";
    const SECOND_IDENTITY_TEXTURE = "icons/svg/sun.svg";
    const PORTRAIT = "icons/svg/aura.svg";

    /** Matches the core dice icons (d4-grey.svg to d20-grey.svg), so a wildcard has several real files to choose from. */
    const WILDCARD_TEXTURE = "icons/svg/d*-grey.svg";
    const WILDCARD_MATCH = /icons\/svg\/d\d+-grey\.svg$/;

    const FIXTURE_ACTOR_NAME = "Visage Test Appearance Actor";
    const SIZE_ACTOR_NAME = "Visage Test Size Actor";
    const FIXTURE_TOKEN_NAME = "Visage Test Token";

    /** How long a system may take to resize a token after the actor's size changes. */
    const SYSTEM_RESIZE_TIMEOUT_MS = 3000;

    /** How long to wait before checking that something has not changed. */
    const QUIET_PERIOD_MS = 500;

    const BASE_TOKEN = { name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), "texture.src": BASE_TEXTURE };

    const lightChanges = (active, dim, bright, color) => ({
        light: { active, dim, bright, color, alpha: 0.5, angle: 360, luminosity: 0.5, priority: 0, animation: { type: "", speed: 5, intensity: 5 } },
    });

    /** Fixed ids (Foundry ids are 16 letters or digits), so a rerun replaces rather than duplicates. */
    const IDS = {
        disguise: "VisageTestDisgui",
        identityB: "VisageTestIdentB",
        light: "VisageTestLightO",
        inactiveLight: "VisageTestLightX",
        scale: "VisageTestScale2",
        mirrorX: "VisageTestMirrrX",
        mirrorY: "VisageTestMirrrY",
        anchor: "VisageTestAnchor",
        ring: "VisageTestRingOv",
        disposition: "VisageTestDispos",
        fade: "VisageTestFadeOv",
        lockRotation: "VisageTestLockRt",
        depth: "VisageTestDepth3",
        wildcard: "VisageTestWildcd",
        ringWildcard: "VisageTestRingWc",
        portrait: "VisageTestPortrt",
        tiny: "VisageTestTinyOv",
        ringOn: "VisageTestRingSt",
        ringOff: "VisageTestRingOf",
        lightOff: "VisageTestLightF",
    };

    const FIXTURE_VISAGES = [
        { id: IDS.disguise, scope: "local", label: "Test Disguise", mode: "identity", changes: { ...SIZE(SHRUNK_SIZE), texture: { src: DISGUISE_TEXTURE } } },
        { id: IDS.identityB, scope: "local", label: "Test Second Identity", mode: "identity", changes: { texture: { src: SECOND_IDENTITY_TEXTURE } } },
        { id: IDS.light, scope: "local", label: "Test Light", mode: "overlay", changes: lightChanges(true, LIGHT.dim, LIGHT.bright, LIGHT.color) },
        { id: IDS.inactiveLight, scope: "local", label: "Test Inactive Light", mode: "overlay", changes: lightChanges(false, INACTIVE_LIGHT_DIM, 0, "#ffffff") },
        { id: IDS.scale, scope: "local", label: "Test Scale", mode: "overlay", changes: { scale: SCALE } },
        { id: IDS.mirrorX, scope: "local", label: "Test Mirror X", mode: "overlay", changes: { mirrorX: true } },
        { id: IDS.mirrorY, scope: "local", label: "Test Mirror Y", mode: "overlay", changes: { mirrorY: true } },
        { id: IDS.anchor, scope: "local", label: "Test Anchor", mode: "overlay", changes: { texture: { ...ANCHOR } } },
        {
            id: IDS.ring,
            scope: "local",
            label: "Test Ring",
            mode: "overlay",
            changes: { ring: { enabled: true, colors: { ring: RING.ring, background: RING.background }, effects: RING.effects, subject: { texture: "", scale: RING.subjectScale } } },
        },
        { id: IDS.disposition, scope: "local", label: "Test Disposition", mode: "overlay", changes: { disposition: SECRET_DISPOSITION } },
        { id: IDS.fade, scope: "local", label: "Test Fade", mode: "overlay", changes: { alpha: FADED_ALPHA } },
        { id: IDS.lockRotation, scope: "local", label: "Test Rotation Lock", mode: "overlay", changes: { lockRotation: true } },
        { id: IDS.depth, scope: "local", label: "Test Depth", mode: "overlay", changes: { depth: DEPTH } },
        { id: IDS.wildcard, scope: "local", label: "Test Wildcard", mode: "overlay", changes: { texture: { src: WILDCARD_TEXTURE } } },
        {
            id: IDS.ringWildcard,
            scope: "local",
            label: "Test Ring Wildcard",
            mode: "overlay",
            changes: { ring: { enabled: true, colors: { ring: RING.ring, background: RING.background }, effects: RING.effects, subject: { texture: WILDCARD_TEXTURE, scale: RING.subjectScale } } },
        },
        { id: IDS.portrait, scope: "local", label: "Test Portrait", mode: "overlay", changes: { portrait: PORTRAIT } },
        // The ring and light in the current shape (`state`); Test Ring and Test Light above use the
        // shape saved before 5.15, which the data model converts when the Visage is loaded
        {
            id: IDS.ringOn,
            scope: "local",
            label: "Test Ring On",
            mode: "overlay",
            changes: { ring: { state: "on", colors: { ring: RING.ring, background: RING.background }, effects: RING.effects, subject: { texture: "", scale: RING.subjectScale } } },
        },
        { id: IDS.ringOff, scope: "local", label: "Test Ring Off", mode: "overlay", changes: { ring: { state: "off" } } },
        { id: IDS.lightOff, scope: "local", label: "Test Light Off", mode: "overlay", changes: { light: { state: "off" } } },
        // Global, so it can be applied to the size tests' own actors as well as the fixture actor
        { id: IDS.tiny, scope: "global", label: "Visage Test Tiny", mode: "overlay", changes: SIZE(TINY_SIZE) },
    ];

    const fixtures = kit.tokenSuiteFixtures({
        actorName: FIXTURE_ACTOR_NAME,
        prototypeToken: { name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), texture: { src: BASE_TEXTURE }, actorLink: false },
        baseToken: BASE_TOKEN,
        visages: FIXTURE_VISAGES,
        extraActorNames: [SIZE_ACTOR_NAME],
    });

    // ======================================================================
    // Checks
    // ======================================================================

    const doc = (token) => token.document;

    /** Polls a named value of the token until it satisfies the check. */
    const expectValue = (token, label, read, matches) => kit.expectEventually(label, () => matches(read(doc(token))), () => read(doc(token)));

    const expectEqual = (token, label, read, expected) => expectValue(token, `${label} to be ${kit.describe(expected)}`, read, (value) => value === expected);

    const expectClose = (token, label, read, expected) => expectValue(token, `${label} to be ${expected}`, read, (value) => kit.closeTo(value, expected));

    /** Reverts everything and checks the token is back to the appearance recorded at the start. */
    async function revertAndExpect(token, original) {
        await kit.api().revert(token.id);
        await kit.expectAppearance(token, original);
        await kit.expectCleanStack(token);
    }

    const worldActorOf = (token) => game.actors.get(doc(token).actorId);

    /** Gives the token a ring (with a subject texture) and a light of its own, before any Visage. */
    async function giveOwnRingAndLight(token) {
        await doc(token).update({ ring: BASE_RING, light: BASE_LIGHT });
        await expectEqual(token, "the token's own ring", (d) => d.ring.enabled, true);
        await expectEqual(token, "the token's own light", (d) => d.light.dim, BASE_LIGHT.dim);
    }

    const ringSubject = (d) => d.ring.subject?.texture || null;

    /** Replaces one layer of the token's stored stack with the shape Visage saved before 5.15. */
    async function storeLayerInOldShape(token, layerId) {
        const stack = foundry.utils.deepClone(doc(token).getFlag(MODULE_ID, "activeStack") ?? []);
        const layer = stack.find((entry) => entry.id === layerId);
        if (!layer?.changes?.ring) throw new Error(`The stack has no ring layer ${layerId}: ${kit.describe(stack)}`);
        const enabled = layer.changes.ring.state === "on";
        delete layer.changes.ring.state;
        layer.changes.ring.enabled = enabled;
        await doc(token).update({ [`flags.${MODULE_ID}.activeStack`]: stack }, { visageUpdate: true });
        await kit.expectEventually(
            "the stored layer to be in the old shape",
            () => doc(token).getFlag(MODULE_ID, "activeStack")?.find((entry) => entry.id === layerId)?.changes?.ring?.enabled === true,
            () => doc(token).getFlag(MODULE_ID, "activeStack"),
        );
    }

    const storedRing = (token, layerId) => doc(token).getFlag(MODULE_ID, "activeStack")?.find((entry) => entry.id === layerId)?.changes?.ring;

    const sizeOf = (tokenDoc) => ({ width: tokenDoc.width, height: tokenDoc.height });

    const sameSize = (a, b) => a.width === b.width && a.height === b.height;

    const pf2eFlags = (tokenDoc) => ({ linkToActorSize: tokenDoc.getFlag("pf2e", "linkToActorSize"), autoscale: tokenDoc.getFlag("pf2e", "autoscale") });

    function requirePf2e() {
        if (game.system.id !== "pf2e") kit.skip("PF2e only.");
    }

    /** Runs fn with Visage's allowSystemOverrides setting set to value, then restores the setting. */
    async function withSystemOverrides(value, fn) {
        const previous = game.settings.get(MODULE_ID, "allowSystemOverrides");
        await game.settings.set(MODULE_ID, "allowSystemOverrides", value);
        try {
            await fn();
        } finally {
            await game.settings.set(MODULE_ID, "allowSystemOverrides", previous);
        }
    }

    /**
     * Links a PF2e token's size and scale to its actor, as a token placed from the sidebar is
     * normally set up, and waits for the system to settle the token's size.
     */
    async function linkPf2eToken(token) {
        await doc(token).update({ "flags.pf2e.linkToActorSize": true, "flags.pf2e.autoscale": true });
        await expectValue(token, "the PF2e size link to be on", pf2eFlags, (flags) => flags.linkToActorSize === true && flags.autoscale === true);
        await kit.sleep(QUIET_PERIOD_MS);
    }

    // ======================================================================
    // Creature size changes made by the system
    // ======================================================================

    /**
     * Waits until the token's size has stopped changing: two reads a quiet period apart agree.
     * A system can resize a token in more than one update, so the first change seen is not
     * necessarily the size the system settles on.
     */
    async function settledSize(token) {
        const deadline = performance.now() + SYSTEM_RESIZE_TIMEOUT_MS;
        let previous = sizeOf(doc(token));
        while (performance.now() <= deadline) {
            await kit.sleep(QUIET_PERIOD_MS);
            const current = sizeOf(doc(token));
            if (sameSize(current, previous)) return current;
            previous = current;
        }
        return previous;
    }

    /** Changes the actor's creature size and reports whether the system resized the token. */
    async function systemResizes(actor, token, sizePath, value) {
        const before = sizeOf(doc(token));
        await actor.update({ [sizePath]: value });
        try {
            await kit.expectEventually("the system to resize the token", () => !sameSize(sizeOf(doc(token)), before), () => sizeOf(doc(token)), {
                timeout: SYSTEM_RESIZE_TIMEOUT_MS,
            });
            return true;
        } catch {
            return false;
        }
    }

    /**
     * What decides the token's size, for a failure message: its stored size beside the size it is
     * shown at (PF2e works out a linked token's size while preparing its data, and never stores
     * it), PF2e's size link flags stored and as prepared, the creature's size, the link flags
     * Visage's snapshot recorded, and Visage's system overrides setting.
     */
    function sizeFacts(token, actor, sizePath) {
        const tokenDoc = doc(token);
        const snapshotFlags = tokenDoc.getFlag(MODULE_ID, "originalState")?.flags ?? null;
        return {
            stored: { width: tokenDoc._source.width, height: tokenDoc._source.height },
            shown: sizeOf(tokenDoc),
            storedFlags: tokenDoc._source.flags?.pf2e ?? null,
            preparedFlags: tokenDoc.flags?.pf2e ?? null,
            creatureSize: foundry.utils.getProperty(actor, sizePath),
            snapshotFlags,
            stack: (tokenDoc.getFlag(MODULE_ID, "activeStack") ?? []).map((layer) => layer.id),
            systemOverrides: game.settings.get(MODULE_ID, "allowSystemOverrides"),
            linkedCopy: linkedCopyFacts(tokenDoc),
        };
    }

    /**
     * The size a temporary, unsaved copy of the token with PF2e's size link on comes out at (what
     * Visage asks PF2e for when it switches the link back on), as made and after preparing its
     * data explicitly. Reports the error instead if the copy can't be made.
     */
    function linkedCopyFacts(tokenDoc) {
        try {
            const copy = tokenDoc.clone({ width: 1, height: 1, flags: { pf2e: { linkToActorSize: true, autoscale: true } } }, { keepId: true });
            const asMade = { width: copy.width, height: copy.height };
            copy.prepareData();
            return { asMade, prepared: { width: copy.width, height: copy.height }, flags: copy.flags?.pf2e ?? null, actorSize: copy.actor?.size ?? null };
        } catch (error) {
            return { error: String(error?.message ?? error) };
        }
    }

    async function creatureSizeScenario(scene) {
        const size = kit.profile().size;
        if (!size) kit.skip("The system profile gives no creature size to change.");

        const actor = await kit.createActor({ name: SIZE_ACTOR_NAME, img: BASE_TEXTURE });
        let token = null;
        try {
            token = await kit.createToken(scene, actor, { linked: true });
            const originalSize = foundry.utils.getProperty(actor.toObject(), size.path);
            const startSize = sizeOf(doc(token));

            // Find out what the system does on its own, without a Visage
            if (!(await systemResizes(actor, token, size.path, size.larger))) {
                kit.skip(`${game.system.id} does not resize tokens when the creature's size changes.`);
            }
            const grownSize = await settledSize(token);
            await actor.update({ [size.path]: originalSize });
            await expectValue(token, `the token to return to ${kit.describe(startSize)}`, sizeOf, (value) => sameSize(value, startSize));

            // Now the same change while a Visage overrides the size
            const beforeVisage = sizeFacts(token, actor, size.path);
            await kit.applyVisage(token, IDS.tiny);
            await kit.expectSize(token, TINY_SIZE);
            await actor.update({ [size.path]: size.larger });
            await kit.sleep(QUIET_PERIOD_MS);
            await kit.expectSize(token, TINY_SIZE, "the token (still showing the Visage)");
            const withVisage = sizeFacts(token, actor, size.path);

            await kit.removeVisage(token, IDS.tiny);
            await kit.expectEventually(
                `the token to take the system's new size ${kit.describe(grownSize)}`,
                () => sameSize(sizeOf(doc(token)), grownSize),
                () => ({ beforeVisage, withVisage, afterRemoval: sizeFacts(token, actor, size.path) }),
            );
        } finally {
            await kit.deleteToken(scene, token);
            await actor.delete();
        }
    }

    // ======================================================================
    // Scenarios
    // ======================================================================

    /**
     * Each scenario receives a fresh, unlinked 2x2x2 token with the base texture (set `linked: true`
     * for an actor-linked token, or `noToken: true` to build its own).
     */
    const SCENARIOS = [
        {
            name: "A light overlay lights the token and removing it restores the original light",
            async run(token) {
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.light);
                await expectEqual(token, "the light's dim radius", (d) => d.light.dim, LIGHT.dim);
                await expectEqual(token, "the light's bright radius", (d) => d.light.bright, LIGHT.bright);
                await expectEqual(token, "the light's colour", (d) => kit.colourOf(d.light.color), LIGHT.color);
                await kit.removeVisage(token, IDS.light);
                await kit.expectAppearance(token, original);
            },
        },
        {
            name: "A light overlay on top of an identity keeps the identity's appearance",
            async run(token) {
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.disguise);
                await kit.applyVisage(token, IDS.light);
                await expectEqual(token, "the light's dim radius", (d) => d.light.dim, LIGHT.dim);
                await kit.expectTexture(token, DISGUISE_TEXTURE);
                await kit.expectSize(token, SHRUNK_SIZE);
                await kit.removeVisage(token, IDS.light);
                await expectEqual(token, "the light's dim radius", (d) => d.light.dim, original.light.dim);
                await kit.expectTexture(token, DISGUISE_TEXTURE);
                await revertAndExpect(token, original);
            },
        },
        {
            name: "An inactive light overlay leaves the light underneath showing",
            async run(token) {
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.light);
                await kit.applyVisage(token, IDS.inactiveLight);
                await kit.sleep(QUIET_PERIOD_MS);
                await expectEqual(token, "the light's dim radius", (d) => d.light.dim, LIGHT.dim);
                await revertAndExpect(token, original);
            },
        },
        {
            name: "A scale overlay scales both axes and is restored",
            async run(token) {
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.scale);
                await expectClose(token, "the horizontal scale", (d) => Math.abs(d.texture.scaleX), SCALE);
                await expectClose(token, "the vertical scale", (d) => Math.abs(d.texture.scaleY), SCALE);
                await revertAndExpect(token, original);
            },
        },
        {
            name: "Mirroring flips one axis at a time without changing the scale",
            async run(token) {
                const original = kit.appearanceOf(doc(token));
                const { scaleX, scaleY } = original.texture;
                await kit.applyVisage(token, IDS.mirrorX);
                await expectClose(token, "the horizontal scale", (d) => d.texture.scaleX, -Math.abs(scaleX));
                await expectClose(token, "the vertical scale", (d) => d.texture.scaleY, scaleY);
                await kit.applyVisage(token, IDS.mirrorY);
                await expectClose(token, "the vertical scale", (d) => d.texture.scaleY, -Math.abs(scaleY));
                await kit.removeVisage(token, IDS.mirrorX);
                await expectClose(token, "the horizontal scale", (d) => d.texture.scaleX, Math.abs(scaleX));
                await revertAndExpect(token, original);
            },
        },
        {
            name: "Stacked mirror and scale overlays keep the direction and size separate",
            async run(token) {
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.scale);
                await kit.applyVisage(token, IDS.mirrorX);
                await expectClose(token, "the horizontal scale", (d) => d.texture.scaleX, -SCALE);
                await expectClose(token, "the vertical scale", (d) => d.texture.scaleY, SCALE);
                await kit.removeVisage(token, IDS.scale);
                await expectClose(token, "the horizontal scale", (d) => d.texture.scaleX, -Math.abs(original.texture.scaleX));
                await revertAndExpect(token, original);
            },
        },
        {
            name: "Anchor offsets apply, and mirroring inverts them",
            async run(token) {
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.anchor);
                await expectClose(token, "the horizontal anchor", (d) => d.texture.anchorX, ANCHOR.anchorX);
                await expectClose(token, "the vertical anchor", (d) => d.texture.anchorY, ANCHOR.anchorY);
                // A mirrored texture keeps its anchor inside the token by inverting it on that axis
                await kit.applyVisage(token, IDS.mirrorX);
                await expectClose(token, "the horizontal anchor", (d) => d.texture.anchorX, 1 - ANCHOR.anchorX);
                await expectClose(token, "the vertical anchor", (d) => d.texture.anchorY, ANCHOR.anchorY);
                await revertAndExpect(token, original);
            },
        },
        {
            name: "A dynamic ring overlay applies its ring and is removed",
            async run(token) {
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.ring);
                await expectEqual(token, "the ring", (d) => d.ring.enabled, true);
                await expectEqual(token, "the ring colour", (d) => kit.colourOf(d.ring.colors?.ring), RING.ring);
                await expectEqual(token, "the ring effects", (d) => d.ring.effects, RING.effects);
                await expectClose(token, "the ring subject scale", (d) => d.ring.subject?.scale, RING.subjectScale);
                await kit.removeVisage(token, IDS.ring);
                await kit.expectAppearance(token, original);
            },
        },
        {
            name: "A Visage that inherits the ring and light keeps the token's own, subject texture included",
            async run(token) {
                await giveOwnRingAndLight(token);
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.disguise);
                await kit.expectTexture(token, DISGUISE_TEXTURE);
                await expectEqual(token, "the ring", (d) => d.ring.enabled, true);
                await expectEqual(token, "the ring's subject texture", ringSubject, BASE_SUBJECT_TEXTURE);
                await expectClose(token, "the ring's subject scale", (d) => d.ring.subject?.scale, BASE_RING.subject.scale);
                await expectEqual(token, "the light's dim radius", (d) => d.light.dim, BASE_LIGHT.dim);
                await revertAndExpect(token, original);
                await expectEqual(token, "the ring's subject texture", ringSubject, BASE_SUBJECT_TEXTURE);
            },
        },
        {
            name: "A ring switched on replaces every setting of the token's own ring",
            async run(token) {
                await giveOwnRingAndLight(token);
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.ringOn);
                await expectEqual(token, "the ring colour", (d) => kit.colourOf(d.ring.colors?.ring), RING.ring);
                await expectEqual(token, "the ring effects", (d) => d.ring.effects, RING.effects);
                await expectEqual(token, "the ring's subject texture", ringSubject, null);
                await expectClose(token, "the ring's subject scale", (d) => d.ring.subject?.scale, RING.subjectScale);
                await revertAndExpect(token, original);
                await expectEqual(token, "the ring's subject texture", ringSubject, BASE_SUBJECT_TEXTURE);
            },
        },
        {
            name: "A ring switched off removes the token's own ring and every setting, and is restored",
            async run(token) {
                await giveOwnRingAndLight(token);
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.ringOff);
                await expectEqual(token, "the ring", (d) => d.ring.enabled, false);
                await expectEqual(token, "the ring's subject texture", ringSubject, null);
                await expectEqual(token, "the light's dim radius", (d) => d.light.dim, BASE_LIGHT.dim);
                await kit.removeVisage(token, IDS.ringOff);
                await kit.expectAppearance(token, original);
                await expectEqual(token, "the ring's subject texture", ringSubject, BASE_SUBJECT_TEXTURE);
            },
        },
        {
            name: "The highest layer decides the ring: off above on, and on above off",
            async run(token) {
                await giveOwnRingAndLight(token);
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.ringOn);
                await kit.applyVisage(token, IDS.ringOff);
                await expectEqual(token, "the ring (off above on)", (d) => d.ring.enabled, false);
                await kit.removeVisage(token, IDS.ringOn);
                await kit.applyVisage(token, IDS.ringOn);
                await expectEqual(token, "the ring (on above off)", (d) => d.ring.enabled, true);
                await expectEqual(token, "the ring colour", (d) => kit.colourOf(d.ring.colors?.ring), RING.ring);
                await revertAndExpect(token, original);
            },
        },
        {
            name: "A light switched off removes the token's own light, and the highest layer decides",
            async run(token) {
                // With Lighting and Vision for RMU active, a token's light is set from the
                // module's flags: removing Visage's RMU bypass flag makes the module set the
                // native light again, so a native light without RMU flags isn't restored. The RMU
                // test below covers a light switched off in that world.
                if (game.modules.get(RMU_MODULE_ID)?.active) kit.skip("Lighting and Vision for RMU manages the token's native light here.");
                await giveOwnRingAndLight(token);
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.lightOff);
                await expectEqual(token, "the light's dim radius", (d) => d.light.dim, 0);
                await expectEqual(token, "the light's bright radius", (d) => d.light.bright, 0);
                await expectEqual(token, "the ring", (d) => d.ring.enabled, true);
                await kit.applyVisage(token, IDS.light);
                await expectEqual(token, "the light's dim radius (on above off)", (d) => d.light.dim, LIGHT.dim);
                await kit.removeVisage(token, IDS.lightOff);
                await kit.applyVisage(token, IDS.lightOff);
                await expectEqual(token, "the light's dim radius (off above on)", (d) => d.light.dim, 0);
                await kit.removeVisage(token, IDS.lightOff);
                await expectEqual(token, "the light's dim radius", (d) => d.light.dim, LIGHT.dim);
                await revertAndExpect(token, original);
            },
        },
        {
            name: "A ring layer stored on a token in the shape used before 5.15 still composes, and is stored in the new shape",
            async run(token) {
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.ringOn);
                await storeLayerInOldShape(token, IDS.ringOn);
                // Any change to the stack composes the token again from every layer
                await kit.applyVisage(token, IDS.scale);
                await expectClose(token, "the horizontal scale", (d) => Math.abs(d.texture.scaleX), SCALE);
                await expectEqual(token, "the ring", (d) => d.ring.enabled, true);
                await expectEqual(token, "the ring colour", (d) => kit.colourOf(d.ring.colors?.ring), RING.ring);
                await kit.expectEventually(
                    "the layer to be stored with state on and without the old switch",
                    () => storedRing(token, IDS.ringOn)?.state === "on" && !("enabled" in (storedRing(token, IDS.ringOn) ?? {})),
                    () => storedRing(token, IDS.ringOn),
                );
                await revertAndExpect(token, original);
            },
        },
        {
            name: "A light switched off removes an RMU light as well",
            async run(token) {
                if (!game.modules.get(RMU_MODULE_ID)?.active) kit.skip("Lighting and Vision for RMU isn't active.");
                await doc(token).update({ [`flags.${RMU_MODULE_ID}.baseIllumination`]: BASE_RMU_ILLUMINATION });
                const rmuIllumination = (d) => d.getFlag(RMU_MODULE_ID, "baseIllumination") ?? null;
                await expectEqual(token, "the token's own RMU light", rmuIllumination, BASE_RMU_ILLUMINATION);
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.lightOff);
                await expectEqual(token, "the RMU light", rmuIllumination, RMU_NO_ILLUMINATION);
                await revertAndExpect(token, original);
                await expectEqual(token, "the token's own RMU light", rmuIllumination, BASE_RMU_ILLUMINATION);
            },
        },
        {
            name: "Disposition, opacity and rotation lock apply together and are restored",
            async run(token) {
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.disposition);
                await kit.applyVisage(token, IDS.fade);
                await kit.applyVisage(token, IDS.lockRotation);
                await expectEqual(token, "the disposition", (d) => d.disposition, SECRET_DISPOSITION);
                await expectEqual(token, "the opacity", (d) => d.alpha, FADED_ALPHA);
                await expectEqual(token, "the rotation lock", (d) => d.lockRotation, true);
                await revertAndExpect(token, original);
            },
        },
        {
            name: "A depth overlay changes depth without changing width or height",
            async run(token) {
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.depth);
                await expectEqual(token, "the depth", (d) => d.depth, DEPTH);
                await expectEqual(token, "the width", (d) => d.width, BASE_SIZE);
                await expectEqual(token, "the height", (d) => d.height, BASE_SIZE);
                await kit.removeVisage(token, IDS.depth);
                await kit.expectAppearance(token, original);
            },
        },
        {
            name: "Switching identity keeps the overlays above it",
            async run(token) {
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.disguise);
                await kit.applyVisage(token, IDS.fade);
                await kit.applyVisage(token, IDS.identityB);
                await expectEqual(token, "the identity", (d) => d.getFlag(MODULE_ID, "identity"), IDS.identityB);
                await expectValue(token, "the stack to hold the overlay but not the old identity", (d) => (d.getFlag(MODULE_ID, "activeStack") ?? []).map((l) => l.id), (ids) => ids.includes(IDS.fade) && !ids.includes(IDS.disguise));
                await kit.expectTexture(token, SECOND_IDENTITY_TEXTURE);
                await expectEqual(token, "the opacity", (d) => d.alpha, FADED_ALPHA);
                // The second identity sets no size, so the old identity's 1x1 must not linger
                await kit.expectSize(token, BASE_SIZE);
                await revertAndExpect(token, original);
            },
        },
        {
            name: "A wildcard texture resolves to one matching file and is restored",
            async run(token) {
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.wildcard);
                await expectValue(token, `the texture to be one file matching ${WILDCARD_TEXTURE}`, (d) => d.texture.src, (src) => WILDCARD_MATCH.test(src) && !src.includes("*"));
                await kit.removeVisage(token, IDS.wildcard);
                await kit.expectAppearance(token, original);
            },
        },
        {
            name: "A wildcard ring subject resolves to one matching file and is restored",
            async run(token) {
                const original = kit.appearanceOf(doc(token));
                await kit.applyVisage(token, IDS.ringWildcard);
                await expectValue(token, `the ring subject to be one file matching ${WILDCARD_TEXTURE}`, (d) => d.ring.subject?.texture, (src) => WILDCARD_MATCH.test(src ?? "") && !src.includes("*"));
                await kit.removeVisage(token, IDS.ringWildcard);
                await kit.expectAppearance(token, original);
            },
        },
        {
            name: "A portrait override changes a linked actor's image and is restored",
            linked: true,
            async run(token) {
                const actor = worldActorOf(token);
                const originalImage = actor.img;
                await kit.applyVisage(token, IDS.portrait);
                await kit.expectEventually(`the actor's image to be ${PORTRAIT}`, () => kit.showsTexture(actor.img, PORTRAIT), () => actor.img);
                await kit.removeVisage(token, IDS.portrait);
                await kit.expectEventually(`the actor's image to be ${originalImage}`, () => actor.img === originalImage, () => actor.img);
            },
        },
        {
            name: "A portrait override on an unlinked token leaves the world actor's image alone",
            async run(token) {
                const actor = worldActorOf(token);
                const originalImage = actor.img;
                await kit.applyVisage(token, IDS.portrait);
                await kit.sleep(QUIET_PERIOD_MS);
                kit.check(actor.img === originalImage, `The world actor's image changed to ${actor.img}.`);
                await kit.removeVisage(token, IDS.portrait);
                kit.check(actor.img === originalImage, `The world actor's image is ${actor.img} after removal.`);
            },
        },
        {
            name: "A creature size change from the system while a size Visage is active applies when the Visage is removed",
            noToken: true,
            // While a size Visage is active, Visage turns off PF2e's link between token size and
            // creature size, so the system's resize doesn't reach the token. When the Visage is
            // removed, the token must take the creature's new size, not the size it had before.
            run: (_token, { scene }) => creatureSizeScenario(scene),
        },
        {
            name: "PF2e: a size Visage unlinks the token from actor size and relinks it afterwards",
            async run(token) {
                requirePf2e();
                await withSystemOverrides(true, async () => {
                    await linkPf2eToken(token);
                    const original = kit.appearanceOf(doc(token));
                    const linkedSize = sizeOf(doc(token));
                    await kit.applyVisage(token, IDS.tiny);
                    await expectValue(token, "the PF2e size link to be off", pf2eFlags, (f) => f.linkToActorSize === false && f.autoscale === false);
                    await kit.removeVisage(token, IDS.tiny);
                    await expectValue(token, "the PF2e size link to be on again", pf2eFlags, (f) => f.linkToActorSize === true && f.autoscale === true);
                    // The creature's size hasn't changed, so the token is back at the size PF2e gave it
                    await expectValue(token, `the token to be back at ${kit.describe(linkedSize)}`, sizeOf, (value) => sameSize(value, linkedSize));
                    await kit.applyVisage(token, IDS.scale);
                    await expectValue(token, "the PF2e size link to be off for a scale change", pf2eFlags, (f) => f.linkToActorSize === false && f.autoscale === false);
                    await revertAndExpect(token, original);
                    await expectValue(token, "the PF2e size link to be on after revert", pf2eFlags, (f) => f.linkToActorSize === true && f.autoscale === true);
                });
            },
        },
        {
            name: "PF2e: with system overrides off, a size Visage leaves the size link alone",
            async run(token) {
                requirePf2e();
                await withSystemOverrides(false, async () => {
                    await linkPf2eToken(token);
                    await kit.applyVisage(token, IDS.tiny);
                    await kit.sleep(QUIET_PERIOD_MS);
                    const flags = pf2eFlags(doc(token));
                    kit.check(flags.linkToActorSize === true && flags.autoscale === true, `The PF2e size link changed: ${kit.describe(flags)}.`);
                    await kit.api().revert(token.id);
                    await kit.expectCleanStack(token);
                });
            },
        },
    ];

    const suite = { title: "Appearance", needsCanvas: true, tests: SCENARIOS, ...fixtures };

    globalThis.VisageAppearanceSuite = {
        title: suite.title,
        tests: SCENARIOS.map((scenario) => scenario.name),
        run: (options) => kit.runSuite(suite, options),
    };

    // The automated runner sets this flag before injecting the file and calls run() itself.
    if (!globalThis.VISAGE_TEST_RUNNER) globalThis.VisageAppearanceSuite.run().then((report) => kit.printReport(suite.title, report));
})();
