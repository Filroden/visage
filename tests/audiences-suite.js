/**
 * Visage audiences suite.
 *
 * Runs inside a Foundry world as a Game Master, after tests/lib/browser-helpers.js and the system
 * profile, with a second browser session joined as a player (the automated runner opens it; see
 * kit.runAsPlayer). Run as a macro, without that session, the player's scenarios are skipped.
 *
 * An overlay can be shown to only some tokens, or to everyone except some (its audience). The
 * scenarios check, through the API:
 * - that the token's document shows only what everyone sees: an "only these tokens" layer isn't
 *   composed, and an "everyone except" layer is;
 * - that a layer with an audience leaves its size and portrait out, for everyone, and that they
 *   come back when the layer is shown to everyone again;
 * - that an identity, and a Visage that only changes what every token shares, can't have an
 *   audience;
 * - the forms the API takes an audience in (ids, documents, canvas tokens, the user's targets),
 *   and that applying a Visage again keeps its audience unless told otherwise;
 * - that a player can set audiences on tokens they own, not on others, and not when the GM has
 *   turned that off (on the player's client and on the GM's, which writes the change);
 * - that each client shows the layers its user's tokens can see: the player's view follows the
 *   tokens they control (or, with none, the tokens with sight they own, not ones they only
 *   observe), the GM sees the
 *   public appearance until controlling a token, and changing control writes nothing;
 * - that the canvas nameplate and the combat tracker agree with the view;
 * - that no write from the player's client saves what only the player sees, while a real change
 *   from that client is still saved;
 * - that a layer's effects and sounds with an audience are played by each client as its own
 *   copies, only while the layer is shown there (following control, and switching the layer off
 *   and on), with none for the GM when it isn't shown to them, also when a player applies it;
 * - that after a canvas reload a client plays only the layers with an audience shown to it;
 * - that giving an applied layer an audience ends its shared copies and each client plays its
 *   own where it's shown, and that showing it to everyone again does the reverse;
 * - that a region layer (a Visage whose rule shows it inside a region attached to the bearer) is
 *   shown to the player only while a token they look through is inside such a region named by
 *   the rule, as tokens move, as regions are created, moved, renamed or deleted, and not for a
 *   region of the same name attached to another token; that moving tokens writes nothing to the
 *   bearer; and that a GM with nothing controlled sees every region layer;
 * - that a region layer's effects and sounds are played as the player's own copies only while a
 *   token they look through is inside the bearer's region (as it moves, and as the region moves
 *   or is deleted), also after the player's canvas reloads, and by a GM with nothing controlled;
 * - that the API takes region audiences (`{ region: name }`, `{ region: true }`, the stored form),
 *   refuses malformed ones, and lets an audience given to apply replace a Visage's own rule; that
 *   a Visage's rule on an identity, or on a Visage with nothing to show, is refused rather than
 *   shown to everyone; that a player may apply a Visage's own rule with audiences turned off, but
 *   not choose a region audience; and that a status applying a Visage with a region rule through
 *   automation shows it to the player only inside the bearer's region.
 *
 * Effects are counted with Sequencer (each kind of copy by its origin), and sounds through Visage's
 * own record of what it is playing, so a browser that hasn't allowed audio still counts. Without
 * Sequencer, only the sounds are checked.
 *
 * Token Config doesn't open in the player's headless session, so saving it with a layer showing,
 * and its preview showing the stored appearance, are checked by hand, as is the dynamic ring.
 *
 * The fixture actor is owned by the player, so they own every scenario's token. A second token of
 * the same actor (the "other" token) is the token audiences name. The test scene is activated for
 * the run, so the player's canvas shows it, and the scene that was active before is activated
 * again afterwards.
 */
(() => {
    const kit = globalThis.VisageTestKit;
    if (!kit) throw new Error("Load tests/lib/browser-helpers.js before this suite.");
    const { MODULE_ID, SIZE } = kit;

    const BASE_SIZE = 2;
    const SHRUNK_SIZE = 1;
    const MARK_ALPHA = 0.5;
    const MIXED_ALPHA = 0.4;
    const MARK_NAME = "Visage Test Seen Name";

    const BASE_TEXTURE = "icons/svg/mystery-man.svg";
    const SUN_TEXTURE = "icons/svg/sun.svg";
    const IDENTITY_TEXTURE = "icons/svg/cowled.svg";
    const PORTRAIT = "icons/svg/book.svg";

    const FIXTURE_ACTOR_NAME = "Visage Test Audience Actor";
    const FIXTURE_TOKEN_NAME = "Visage Test Audience Token";
    const UNOWNED_ACTOR_NAME = "Visage Test Audience Unowned";

    /** How long to wait before checking that something has not changed. */
    const QUIET_PERIOD_MS = 1000;

    /** Below the stack writer's 5-second wait, so a reply this fast came from the GM's client. */
    const GM_REPLY_LIMIT_MS = 4000;

    /** Fixed ids (Foundry ids are 16 letters or digits), so a rerun replaces rather than duplicates. */
    const IDS = {
        mark: "VisageTestAuMark",
        sun: "VisageTestAuSun1",
        mixed: "VisageTestAuMixd",
        lightOnly: "VisageTestAuLght",
        identity: "VisageTestAuIdnt",
        glow: "VisageTestAuGlow",
        hum: "VisageTestAuHum1",
        aura: "VisageTestAuAura",
        auraGlow: "VisageTestAuAuGl",
        auraIdentity: "VisageTestAuAuId",
        auraLight: "VisageTestAuAuLt",
        auraAuto: "VisageTestAuAuAt",
    };

    /**
     * The system's status (from the system profile) that makes the automation apply the automated
     * aura. Some systems (PF2e) don't create a plain named Active Effect on an actor.
     */
    const AUTO_STATUS_ID = kit.profile().statusId ?? null;

    /** The region the aura Visage's rule names, and another name for regions it doesn't. */
    const AURA_REGION = "Visage Test Aura";
    const OTHER_REGION = "Visage Test Elsewhere";

    /**
     * Rectangles on the test scene (grid squares of 100). Fixture tokens are 2 squares and start
     * at (200, 200), so NEAR covers their centre; FAR is clear of it, and FAR_SPOT puts a token's
     * centre inside FAR.
     */
    const NEAR = { x: 100, y: 100, width: 400, height: 400 };
    const FAR = { x: 1500, y: 1000, width: 400, height: 400 };
    const FAR_SPOT = { x: 1600, y: 1100 };

    /** Core images and sounds that Sequencer and Foundry's audio can play. */
    const GLOW_IMAGE = "icons/svg/aura.svg";
    const HUM_IMAGE = "icons/svg/light.svg";
    const GLOW_SOUND = "sounds/notify.wav";
    const HUM_SOUND = "sounds/dice.wav";

    /** Sequencer and sounds start asynchronously (textures and files have to load). */
    const EFFECT_TIMEOUT_MS = 8000;

    /** A looping visual effect and a looping sound, as a Visage's effects list holds them. */
    const effectsOf = (key, image, sound) => [
        { id: `${key}Visual`, type: "visual", label: `Test ${key} visual`, path: image, loop: true, disabled: false, delay: 0 },
        { id: `${key}Sound`, type: "audio", label: `Test ${key} sound`, path: sound, loop: true, opacity: 0.6, disabled: false, delay: 0 },
    ];

    const FIXTURE_VISAGES = [
        { id: IDS.mark, scope: "local", label: "Test Audience Mark", mode: "overlay", changes: { alpha: MARK_ALPHA, name: MARK_NAME } },
        { id: IDS.sun, scope: "local", label: "Test Audience Sun", mode: "overlay", changes: { texture: { src: SUN_TEXTURE } } },
        { id: IDS.mixed, scope: "local", label: "Test Audience Mixed", mode: "overlay", changes: { alpha: MIXED_ALPHA, ...SIZE(SHRUNK_SIZE), portrait: PORTRAIT } },
        { id: IDS.lightOnly, scope: "local", label: "Test Audience Light", mode: "overlay", changes: { light: { state: "on", dim: 10, bright: 5 } } },
        { id: IDS.identity, scope: "local", label: "Test Audience Identity", mode: "identity", changes: { texture: { src: IDENTITY_TEXTURE } } },
        { id: IDS.glow, scope: "local", label: "Test Audience Glow", mode: "overlay", changes: { effects: effectsOf("glow", GLOW_IMAGE, GLOW_SOUND) } },
        { id: IDS.hum, scope: "local", label: "Test Audience Hum", mode: "overlay", changes: { effects: effectsOf("hum", HUM_IMAGE, HUM_SOUND) } },
        { id: IDS.aura, scope: "local", label: "Test Audience Aura", mode: "overlay", audience: { kind: "region", region: AURA_REGION }, changes: { alpha: MARK_ALPHA, name: MARK_NAME } },
        { id: IDS.auraGlow, scope: "local", label: "Test Audience Aura Glow", mode: "overlay", audience: { kind: "region", region: AURA_REGION }, changes: { effects: effectsOf("auraGlow", GLOW_IMAGE, GLOW_SOUND) } },
        { id: IDS.auraIdentity, scope: "local", label: "Test Audience Aura Identity", mode: "identity", audience: { kind: "region", region: AURA_REGION }, changes: { texture: { src: IDENTITY_TEXTURE } } },
        { id: IDS.auraLight, scope: "local", label: "Test Audience Aura Light", mode: "overlay", audience: { kind: "region", region: AURA_REGION }, changes: { light: { state: "on", dim: 10, bright: 5 } } },
        {
            id: IDS.auraAuto,
            scope: "local",
            label: "Test Audience Automated Aura",
            mode: "overlay",
            audience: { kind: "region", region: AURA_REGION },
            changes: { alpha: MARK_ALPHA, name: MARK_NAME },
            automation: {
                enabled: true,
                logic: "AND",
                onEnter: { action: "apply", priority: 0 },
                onExit: { action: "remove", priority: 0 },
                conditions: [{ id: "condition0", disabled: false, type: "status", operator: "active", statusId: AUTO_STATUS_ID }],
            },
        },
    ];

    const fixtures = kit.tokenSuiteFixtures({
        actorName: FIXTURE_ACTOR_NAME,
        prototypeToken: { name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), texture: { src: BASE_TEXTURE }, actorLink: false },
        baseToken: { name: FIXTURE_TOKEN_NAME, ...SIZE(BASE_SIZE), "texture.src": BASE_TEXTURE, alpha: 1 },
        visages: FIXTURE_VISAGES,
        extraActorNames: [UNOWNED_ACTOR_NAME],
        activateScene: true,
    });

    // ======================================================================
    // Fixtures
    // ======================================================================

    async function beforeAll() {
        const player = await kit.runAsPlayer(() => ({ id: game.user.id, name: game.user.name, isGM: game.user.isGM })).catch(() => null);
        if (player?.isGM) kit.check(false, `The player session joined as ${player.name}, who is a GM. Set FOUNDRY_PLAYER to a player user.`);
        const context = await fixtures.beforeAll();
        if (player) {
            await context.actor.update({ [`ownership.${player.id}`]: foundry.CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER });
            await kit.runAsPlayer(({ sceneId }) => globalThis.VisageTestKit.showScene(sceneId), { sceneId: context.scene.id });
        }
        return { ...context, player };
    }

    /** Every scenario gets the fixture token and a second token of the same actor for audiences to name. */
    async function beforeEach(scenario, context) {
        const token = await fixtures.beforeEach(scenario, context);
        const other = await kit.createToken(context.scene, context.actor, { base: { name: `${FIXTURE_TOKEN_NAME} Other` } });
        return { token, other };
    }

    /** Things a scenario changes outside its tokens, put back when it ends. */
    const restorers = [];

    async function afterEach(tokens, context) {
        while (restorers.length) {
            await Promise.resolve(restorers.pop()()).catch((error) => console.error(`${MODULE_ID} | audience test clean-up failed`, error));
        }
        await kit.deleteToken(context.scene, tokens?.other);
        await fixtures.afterEach(tokens?.token, context);
    }

    const afterAll = (context) => fixtures.afterAll(context);

    // ======================================================================
    // Checks
    // ======================================================================

    const api = () => kit.api();

    const stackOf = (token) => token.document.getFlag(MODULE_ID, "activeStack") ?? [];

    const layerOf = (token, id) => stackOf(token).find((layer) => layer.id === id) ?? null;

    const audienceSummary = (token) => stackOf(token).map((layer) => ({ id: layer.id, audience: layer.audience ?? null }));

    const only = (...tokens) => ({ kind: "only", tokens: tokens.map((token) => token.id).sort() });
    const except = (...tokens) => ({ kind: "except", tokens: tokens.map((token) => token.id).sort() });

    const expectAudience = (token, id, expected, when) =>
        kit.expectEventually(`${id} to have the audience ${kit.describe(expected)} ${when}`, () => kit.describe(api().getAudience(token.id, id)) === kit.describe(expected), () => audienceSummary(token));

    const expectAlpha = (token, alpha, when) => kit.expectEventually(`the token's opacity to be ${alpha} ${when}`, () => kit.closeTo(token.document.alpha, alpha), () => token.document.alpha);

    const expectPortrait = (token, path, when) => kit.expectEventually(`the portrait to be ${path} ${when}`, () => kit.showsTexture(token.actor?.img, path), () => token.actor?.img);

    function expectRefused(result, action) {
        kit.check(result === false, `Expected Visage to refuse ${action} (return false); it returned ${kit.describe(result)}.`);
    }

    /** After a refused action, checks over a quiet period that the stack and its audiences didn't change. */
    async function expectUnchanged(token, before, after) {
        await kit.sleep(QUIET_PERIOD_MS);
        const now = audienceSummary(token);
        kit.check(kit.describe(now) === kit.describe(before), `Expected the stack to be unchanged ${after}; it was ${kit.describe(before)} and is now ${kit.describe(now)}.`);
    }

    /** The stack writer tests need this session to be the GM who writes (no other GM connected). */
    function requireActiveGM() {
        if (!game.users.activeGM?.isSelf) kit.skip(`${game.users.activeGM?.name} is the active GM, not this session's ${game.user.name}. Log the other GM out.`);
    }

    // ======================================================================
    // Acting as the player
    // ======================================================================

    /** Calls one of Visage's API methods as the player, on the player's copy of the token. */
    const playerCalls = (token, method, ...args) =>
        kit.runAsPlayer(
            async ({ tokenId, method: name, args: sent }) => {
                const playerKit = globalThis.VisageTestKit;
                const playerToken = await playerKit.drawnToken(tokenId);
                const result = await playerKit.api()[name](playerToken.id, ...sent);
                return result ?? null;
            },
            { tokenId: token.id, method, args },
        );

    /**
     * Sends a change straight to the stack writer the player's browser is running (see the
     * players suite), skipping the player's own checks, and returns the reply and how long it took.
     */
    const playerSendsChange = (token, change, payload) =>
        kit.runAsPlayer(
            async ({ sceneId, tokenId, change: name, payload: sent }) => {
                const running = (path) => globalThis.VisageTestKit.importModuleFile(path);
                const { VisageStackWriter } = await running("src/core/visage-stack-writer.js");
                const { VisageSocket } = await running("src/core/visage-socket.js");
                if (!VisageSocket._handlers.has("stack.request")) throw new Error("The test imported a second copy of Visage's stack writer, not the one the player's browser is running.");
                const tokenDoc = game.scenes.get(sceneId)?.tokens.get(tokenId);
                const started = performance.now();
                const result = await VisageStackWriter.change(tokenDoc, name, sent);
                return { result, ms: Math.round(performance.now() - started) };
            },
            { sceneId: token.document.parent.id, tokenId: token.id, change, payload },
        );

    function expectRefusedByGM(sent, what) {
        kit.check(sent.ms < GM_REPLY_LIMIT_MS, `The reply to ${what} took ${sent.ms}ms, so it may not have come from the GM's client.`);
        kit.check(sent.result?.ok === false, `Expected the GM to refuse ${what}; the reply was ${kit.describe(sent.result)}.`);
    }

    /** Waits until the player's client has the GM's change to a world setting. */
    const playerSeesSetting = (key, value) =>
        kit.runAsPlayer(
            ({ moduleId, settingKey, expected }) =>
                globalThis.VisageTestKit.expectEventually(`the player to see ${settingKey} = ${expected}`, () => game.settings.get(moduleId, settingKey) === expected, () => game.settings.get(moduleId, settingKey)),
            { moduleId: MODULE_ID, settingKey: key, expected: value },
        );

    async function withSetting(key, value, run) {
        const original = game.settings.get(MODULE_ID, key);
        restorers.push(async () => {
            await game.settings.set(MODULE_ID, key, original);
            await playerSeesSetting(key, original);
        });
        await game.settings.set(MODULE_ID, key, value);
        await playerSeesSetting(key, value);
        await run();
    }

    // ======================================================================
    // Each client's view
    // ======================================================================

    /** A third token of the fixture actor, with sight, for the player to look through. */
    async function createViewer(context, name, sight) {
        const viewer = await kit.createToken(context.scene, context.actor, { base: { name, "sight.enabled": sight } });
        restorers.push(() => kit.deleteToken(context.scene, viewer));
        return viewer;
    }

    /** Puts the bearer in an active combat, so the tracker's row can be checked. */
    async function startCombat(context, bearer) {
        const combat = await CONFIG.Combat.documentClass.create({ scene: context.scene.id, active: true });
        restorers.push(() => combat.delete());
        await combat.createEmbeddedDocuments("Combatant", [{ tokenId: bearer.id, sceneId: context.scene.id, actorId: bearer.actor?.id }]);
        return combat;
    }

    /**
     * On one client (this one, or the player's): optionally controls exactly the given tokens
     * (an empty list releases them all), then waits until the bearer's prepared data, nameplate,
     * combatant and isVisibleHere agree that the mark is shown or hidden on that client.
     * @returns {Promise<Object>} What that client shows.
     */
    async function viewOnThisClient({ bearerId, control, shown, layerId, shownAlpha, shownName, drawn = [] }) {
        const k = globalThis.VisageTestKit;
        const token = await k.drawnToken(bearerId);
        // A token can be given to its owner's control as it is drawn, so control is changed after
        for (const id of drawn) await k.drawnToken(id);
        if (control) {
            canvas.tokens.releaseAll();
            for (const id of control) (await k.drawnToken(id)).control({ releaseOthers: false });
        }
        const doc = token.document;
        const combatantName = () => game.combat?.combatants.find((c) => c.tokenId === bearerId)?.name ?? null;
        const state = () => ({
            alpha: doc.alpha,
            name: doc.name,
            nameplate: token.nameplate?.text ?? null,
            combatant: combatantName(),
            shownHere: k.api().isVisibleHere(bearerId, layerId),
            controlled: canvas.tokens.controlled.map((t) => t.id),
            controlledNames: canvas.tokens.controlled.map((t) => t.name),
        });
        const agrees = () => {
            const now = state();
            const appearance = shown ? k.closeTo(now.alpha, shownAlpha) && now.name === shownName : k.closeTo(now.alpha, doc._source.alpha) && now.name === doc._source.name;
            return appearance && now.shownHere === shown && (now.nameplate === null || now.nameplate === now.name) && (now.combatant === null || now.combatant === now.name);
        };
        await k.expectEventually(`${game.user.name}'s view to ${shown ? "show" : "hide"} the layer`, agrees, state);
        return state();
    }

    /**
     * The ids of the test scene's tokens, for a player's client to wait until it has drawn them
     * before changing control: Foundry or a system can give a token to its owner's control as it
     * is drawn, which would undo a release made before.
     */
    const sceneTokenIds = () => canvas.scene.tokens.map((doc) => doc.id);

    // ======================================================================
    // Regions
    // ======================================================================

    /**
     * Creates a region attached to a token, with one rectangle, and deletes it when the scenario
     * ends (if it still exists).
     * @returns {Promise<RegionDocument>}
     */
    async function createRegion(context, { name, rect, attachedTo }) {
        const [region] = await context.scene.createEmbeddedDocuments("Region", [{ name, shapes: [{ type: "rectangle", ...rect }], attachment: { token: attachedTo.id } }]);
        restorers.push(async () => {
            if (context.scene.regions.has(region.id)) await context.scene.deleteEmbeddedDocuments("Region", [region.id]);
        });
        return region;
    }

    /** Moves a token through core movement (or a plain update), without animation, and waits for it. */
    async function moveTo(token, { x, y }) {
        const doc = token.document;
        if (typeof doc.move === "function") await doc.move({ x, y }, { animate: false });
        else await doc.update({ x, y }, { animate: false });
        await kit.expectEventually(`${doc.name} to reach (${x}, ${y})`, () => doc.x === x && doc.y === y, () => ({ x: doc.x, y: doc.y }));
    }

    /**
     * As viewOnThisClient for the aura layer, run as the player, with nothing controlled, so the
     * player looks through the tokens with sight they own (see lookThroughOther). Control is
     * released at every check: a system can give a player control of a token on its own.
     */
    const playerAuraView = (bearer, options) => kit.runAsPlayer(viewOnThisClient, { bearerId: bearer.id, layerId: IDS.aura, shownAlpha: MARK_ALPHA, shownName: MARK_NAME, control: [], drawn: sceneTokenIds(), ...options });

    /** As viewOnThisClient for the aura layer, on the GM's client. */
    const gmAuraView = (bearer, options) => viewOnThisClient({ bearerId: bearer.id, layerId: IDS.aura, shownAlpha: MARK_ALPHA, shownName: MARK_NAME, ...options });

    /** As viewOnThisClient, run as the player. */
    const playerView = (bearer, options) => kit.runAsPlayer(viewOnThisClient, { bearerId: bearer.id, layerId: IDS.mark, shownAlpha: MARK_ALPHA, shownName: MARK_NAME, drawn: sceneTokenIds(), ...options });

    /** As viewOnThisClient, on the GM's client. */
    const gmView = (bearer, options) => viewOnThisClient({ bearerId: bearer.id, layerId: IDS.mark, shownAlpha: MARK_ALPHA, shownName: MARK_NAME, ...options });

    /** Counts this (GM) client's updateToken hooks for a token while a function runs. */
    async function countUpdates(token, run) {
        let updates = 0;
        const id = Hooks.on("updateToken", (doc) => {
            if (doc.id === token.id) updates++;
        });
        try {
            await run();
            await kit.sleep(QUIET_PERIOD_MS);
        } finally {
            Hooks.off("updateToken", id);
        }
        return updates;
    }

    function requirePlayer(context) {
        if (!context.player) kit.skip("Player tests need the test runner (npm test), which joins a second session as the player.");
    }

    // ======================================================================
    // Effects and sounds
    // ======================================================================

    /**
     * On one client (this one, or the player's): how it plays a layer's effects and sounds. `own`
     * counts its own copies of the layer's effects (origin `visage-local-<layer>`, played on that
     * client only) and `shared` the copies played for everyone (origin `<layer>`); both are null
     * without Sequencer. `ownSound` and `sharedSound` say whether Visage is playing the layer's
     * sounds there, under each kind of copy (read from Visage's own record, so a browser that
     * hasn't allowed audio still counts). Written to run as player code too.
     */
    async function playbackHere({ bearerId, layerId }) {
        const k = globalThis.VisageTestKit;
        const token = await k.drawnToken(bearerId);
        const { VisageSequencer } = await k.importModuleFile("src/integrations/visage-sequencer.js");
        if (VisageSequencer._canvasReady !== true) throw new Error("The test imported a second copy of Visage's Sequencer module, not the one this browser is running.");
        const ownTag = `visage-local-${layerId}`;
        const count = (origin) => (game.modules.get("sequencer")?.active ? Sequencer.EffectManager.getEffects({ object: token, origin }).length : null);
        return {
            own: count(ownTag),
            shared: count(layerId),
            ownSound: VisageSequencer._activeSounds.has(`${bearerId}-${ownTag}`),
            sharedSound: VisageSequencer._activeSounds.has(`${bearerId}-visage-mask-${layerId}`),
            shownHere: k.api().isVisibleHere(bearerId, layerId),
            controlled: canvas.tokens.controlled.map((t) => t.name),
        };
    }

    /**
     * Waits until a client plays a layer as expected, then checks it still does after a quiet
     * period (so a copy that only shows for a moment, or a second copy, doesn't pass). Counts are
     * left out of the check without Sequencer.
     * @param {"GM"|"player"} who
     * @param {Token} bearer
     * @param {string} layerId
     * @param {{own?: number, shared?: number, ownSound?: boolean, sharedSound?: boolean}} expected
     * @param {string} when
     */
    async function expectPlayback(who, bearer, layerId, expected, when) {
        const args = { bearerId: bearer.id, layerId };
        const read = () => (who === "player" ? kit.runAsPlayer(playbackHere, args) : playbackHere(args));
        const matches = (now) => Object.entries(expected).every(([key, value]) => now[key] === null || now[key] === value);

        const deadline = performance.now() + EFFECT_TIMEOUT_MS;
        let now = await read();
        while (!matches(now) && performance.now() < deadline) {
            await kit.sleep(250);
            now = await read();
        }
        kit.check(matches(now), `Expected the ${who}'s client to play ${layerId} as ${kit.describe(expected)} ${when}; it plays ${kit.describe(now)}.`);
        await kit.sleep(QUIET_PERIOD_MS);
        now = await read();
        kit.check(matches(now), `Expected the ${who}'s client to keep playing ${layerId} as ${kit.describe(expected)} ${when}; it now plays ${kit.describe(now)}.`);
    }

    const PLAYS_OWN = { own: 1, shared: 0, ownSound: true, sharedSound: false };
    const PLAYS_SHARED = { own: 0, shared: 1, ownSound: false, sharedSound: true };
    const PLAYS_NOTHING = { own: 0, shared: 0, ownSound: false, sharedSound: false };

    /** The player controls exactly these tokens (none releases them all). */
    const playerControls = (ids) =>
        kit.runAsPlayer(
            async ({ control, drawn }) => {
                const k = globalThis.VisageTestKit;
                for (const id of drawn) await k.drawnToken(id);
                canvas.tokens.releaseAll();
                for (const id of control) (await k.drawnToken(id)).control({ releaseOthers: false });
                return canvas.tokens.controlled.map((token) => token.id);
            },
            { control: ids, drawn: sceneTokenIds() },
        );

    /**
     * Sight for the effects scenarios: with nothing controlled, the player looks through the other
     * token only (the bearer and any character have no sight).
     */
    async function lookThroughOther(token, other) {
        await token.document.update({ "sight.enabled": false });
        await other.document.update({ "sight.enabled": true });
        canvas.tokens.releaseAll();
    }

    // ======================================================================
    // Scenarios
    // ======================================================================

    const TESTS = [
        {
            name: "The token shows only what everyone sees: an \"only\" layer isn't composed, an \"everyone except\" layer is",
            async run({ token, other }) {
                kit.check((await api().apply(token.id, IDS.mark, { audience: { only: [other.id] } })) === true, "Expected the GM's apply with an audience to succeed.");
                await expectAudience(token, IDS.mark, only(other), "after applying it");
                await kit.sleep(QUIET_PERIOD_MS);
                kit.check(kit.closeTo(token.document.alpha, 1) && token.document.name === FIXTURE_TOKEN_NAME, `An "only" layer shouldn't reach the token's document; it shows opacity ${token.document.alpha} and the name ${token.document.name}.`);

                kit.check((await api().apply(token.id, IDS.sun, { audience: { except: [other.id] } })) === true, "Expected the second apply to succeed.");
                await kit.expectTexture(token, SUN_TEXTURE);
                kit.check(kit.closeTo(token.document.alpha, 1), `Composing the "everyone except" layer shouldn't bring in the "only" layer; the opacity is ${token.document.alpha}.`);

                kit.check((await api().setAudience(token.id, IDS.mark, null)) === true, "Expected showing the layer to everyone to succeed.");
                await expectAlpha(token, MARK_ALPHA, "once the layer is shown to everyone");
                await kit.expectEventually("the name to be the layer's", () => token.document.name === MARK_NAME, () => token.document.name);
                kit.check(!("audience" in layerOf(token, IDS.mark)), `A layer shown to everyone should be stored without an audience; it is ${kit.describe(layerOf(token, IDS.mark))}.`);
            },
        },
        {
            name: "A layer with an audience leaves its size and portrait out for everyone, and they come back when it's shown to everyone",
            async run({ token, other }) {
                const originalPortrait = token.actor?.img;
                kit.check((await api().apply(token.id, IDS.mixed, { audience: { except: [other.id] } })) === true, "Expected the apply with an audience to succeed.");
                await expectAlpha(token, MIXED_ALPHA, "from the \"everyone except\" layer");
                await kit.sleep(QUIET_PERIOD_MS);
                kit.check(kit.hasSize(kit.dimensions(token.document), BASE_SIZE), `The layer's size should be left out; the token is ${kit.describe(kit.dimensions(token.document))}.`);
                kit.check(token.actor?.img === originalPortrait, `The layer's portrait should be left out; the portrait is ${token.actor?.img}.`);

                kit.check((await api().setAudience(token.id, IDS.mixed, null)) === true, "Expected showing the layer to everyone to succeed.");
                await kit.expectSize(token, SHRUNK_SIZE);
                await expectPortrait(token, PORTRAIT, "once the layer is shown to everyone");

                kit.check((await api().setAudience(token.id, IDS.mixed, { only: [other.id] })) === true, "Expected giving the layer an \"only\" audience to succeed.");
                await kit.expectSize(token, BASE_SIZE);
                await expectAlpha(token, 1, "once the layer is shown only to the other token");
                await kit.expectEventually("the original portrait to be back", () => token.actor?.img === originalPortrait, () => token.actor?.img);
            },
        },
        {
            name: "An identity, and a Visage that only changes what every token shares, can't have an audience",
            async run({ token, other }) {
                const audience = { only: [other.id] };
                expectRefused(await api().apply(token.id, IDS.identity, { audience }), "an identity applied with an audience");
                expectRefused(await api().apply(token.id, IDS.lightOnly, { audience }), "a Visage that only changes the light, applied with an audience");
                await expectUnchanged(token, [], "after the refused applies");

                await kit.applyVisage(token, IDS.identity);
                await kit.applyVisage(token, IDS.lightOnly);
                const before = audienceSummary(token);
                expectRefused(await api().setAudience(token.id, IDS.identity, audience), "an audience on the token's identity");
                expectRefused(await api().setAudience(token.id, IDS.lightOnly, audience), "an audience on a Visage that only changes the light");
                await expectUnchanged(token, before, "after the refused audiences");

                kit.check((await api().setAudience(token.id, IDS.identity, null)) === true, "Showing an identity to everyone (which it already is) should be allowed.");
            },
        },
        {
            name: "An audience can name tokens by id, document, canvas token or the user's targets, and anything else is refused",
            async run({ token, other }) {
                other.setTarget(true, { releaseOthers: true, groupSelection: false });
                restorers.push(() => other.setTarget(false, { releaseOthers: true, groupSelection: false }));

                kit.check((await api().apply(token.id, IDS.mark, { audience: { only: "targets" } })) === true, "Expected an apply for the targeted tokens to succeed.");
                await expectAudience(token, IDS.mark, only(other), "for the targeted tokens");

                kit.check((await api().setAudience(token.id, IDS.mark, { except: [other.document] })) === true, "Expected an audience naming a TokenDocument to succeed.");
                await expectAudience(token, IDS.mark, except(other), "naming a TokenDocument");
                kit.check((await api().setAudience(token.id, IDS.mark, { only: [other, other.id] })) === true, "Expected an audience naming a canvas token (and its id again) to succeed.");
                await expectAudience(token, IDS.mark, only(other), "naming a canvas token");

                const before = audienceSummary(token);
                expectRefused(await api().setAudience(token.id, IDS.mark, { only: ["VisageTestNoTokn"] }), "an id that isn't a token on the scene");
                expectRefused(await api().setAudience(token.id, IDS.mark, { only: [other.id], except: [other.id] }), "an audience that is both only and except");
                expectRefused(await api().setAudience(token.id, IDS.mark, "some tokens"), "an audience that isn't one");
                await expectUnchanged(token, before, "after the refused audiences");

                kit.check((await api().setAudience(token.id, IDS.mark, { except: [] })) === true, "Expected \"everyone except nobody\" to be accepted.");
                await expectAudience(token, IDS.mark, null, "for everyone except nobody");
            },
        },
        {
            name: "Applying a Visage again keeps its audience, and applying it with audience null shows it to everyone",
            async run({ token, other }) {
                kit.check((await api().apply(token.id, IDS.mark, { audience: { only: [other.id] } })) === true, "Expected the first apply to succeed.");
                await expectAudience(token, IDS.mark, only(other), "after the first apply");

                await kit.applyVisage(token, IDS.mark);
                await kit.sleep(QUIET_PERIOD_MS);
                kit.check(kit.describe(api().getAudience(token.id, IDS.mark)) === kit.describe(only(other)), `Applying the Visage again should keep its audience; it is ${kit.describe(api().getAudience(token.id, IDS.mark))}.`);
                kit.check(kit.closeTo(token.document.alpha, 1), `The layer should still be hidden from the token's document; the opacity is ${token.document.alpha}.`);

                kit.check((await api().apply(token.id, IDS.mark, { audience: null })) === true, "Expected the apply with audience null to succeed.");
                await expectAudience(token, IDS.mark, null, "after applying it with audience null");
                await expectAlpha(token, MARK_ALPHA, "once the layer is shown to everyone");
            },
        },
        {
            name: "A player sets audiences on tokens they own, not on others, and not when the GM has turned it off",
            async run({ token, other }, context) {
                requireActiveGM();
                if (!context.player) kit.skip("Player tests need the test runner (npm test), which joins a second session as the player.");

                const applied = await playerCalls(token, "apply", IDS.mark, { audience: { only: [other.id] } });
                if (applied !== true) {
                    const playerSaw = await kit.runAsPlayer(() => globalThis.VisageTestKit.recentProblems().slice(-5));
                    const gmSaw = kit.recentProblems().slice(-5);
                    kit.check(false, `Expected the player's apply with an audience to succeed; it returned ${kit.describe(applied)}. The player's recent console problems: ${playerSaw.join(" | ") || "none"}. The GM's: ${gmSaw.join(" | ") || "none"}.`);
                }
                await expectAudience(token, IDS.mark, only(other), "after the player's apply");
                kit.check((await playerCalls(token, "setAudience", IDS.mark, { except: [other.id] })) === true, "Expected the player's setAudience to succeed.");
                await expectAudience(token, IDS.mark, except(other), "after the player's setAudience");

                const actor = await kit.createActor({ name: UNOWNED_ACTOR_NAME });
                const unowned = await kit.createToken(context.scene, actor);
                restorers.push(async () => {
                    await kit.deleteToken(context.scene, unowned);
                    await actor.delete();
                });
                // The writer refuses a token the sender doesn't own before it looks at the layer
                if (!unowned.document.testUserPermission(game.users.get(context.player.id), "OWNER")) {
                    expectRefusedByGM(await playerSendsChange(unowned, "setAudience", { layerId: IDS.mark, audience: only(other) }), "an audience on a token the player doesn't own");
                }

                await withSetting("playerAudiences", false, async () => {
                    const before = audienceSummary(token);
                    expectRefused(await playerCalls(token, "setAudience", IDS.mark, { only: [other.id] }), "the player's setAudience with audiences turned off");
                    expectRefused(await playerCalls(token, "apply", IDS.sun, { audience: { only: [other.id] } }), "the player's apply with an audience, with audiences turned off");
                    expectRefusedByGM(await playerSendsChange(token, "setAudience", { layerId: IDS.mark, audience: only(other) }), "the player's audience sent straight to the writer, with audiences turned off");
                    expectRefused(await playerCalls(token, "apply", IDS.mark, { audience: null }), "the player's apply showing an overlay with an audience to everyone, with audiences turned off");
                    const toEveryone = { ...foundry.utils.deepClone(layerOf(token, IDS.mark)), audience: null };
                    expectRefusedByGM(await playerSendsChange(token, "apply", { layer: toEveryone }), "a layer with an audience shown to everyone, sent straight to the writer");
                    await expectUnchanged(token, before, "with audiences turned off for players");
                });
            },
        },
        {
            name: "The player's view follows the tokens they control, or with none, the tokens with sight they own, and writes nothing",
            async run({ token, other }, context) {
                requirePlayer(context);
                await token.document.update({ "sight.enabled": false });
                await other.document.update({ "sight.enabled": true });
                const character = await createViewer(context, `${FIXTURE_TOKEN_NAME} Character`, true);
                await startCombat(context, token);
                kit.check((await api().apply(token.id, IDS.mark, { audience: { only: [other.id] } })) === true, "Expected the GM's apply to succeed.");

                const updates = await countUpdates(token, async () => {
                    await playerView(token, { control: [], shown: true });
                    await playerView(token, { control: [character.id], shown: false });
                    await playerView(token, { control: [other.id], shown: true });
                    await playerView(token, { control: [character.id, other.id], shown: true });
                    await playerView(token, { control: [character.id], shown: false });
                    await playerView(token, { control: [], shown: true });
                });
                kit.check(updates === 0, `Changing which tokens the player controls should write nothing; the GM's client saw ${updates} updates of the token.`);

                await other.document.update({ "sight.enabled": false });
                await playerView(token, { shown: false });
                await gmView(token, { control: [], shown: false });
                kit.check(kit.closeTo(token.document._source.alpha, 1) && token.document._source.name === FIXTURE_TOKEN_NAME, "The token's stored appearance should be the public one.");
            },
        },
        {
            name: "With nothing controlled, the player doesn't look through a token they only observe",
            async run({ token, other }, context) {
                requirePlayer(context);
                const watched = await kit.createActor({ name: `${FIXTURE_TOKEN_NAME} Watched` });
                restorers.push(() => watched.delete());
                await watched.update({ [`ownership.${context.player.id}`]: foundry.CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER });
                const observed = await kit.createToken(context.scene, watched, { base: { name: `${FIXTURE_TOKEN_NAME} Watched`, "sight.enabled": true } });
                restorers.push(() => kit.deleteToken(context.scene, observed));
                await token.document.update({ "sight.enabled": false });
                await other.document.update({ "sight.enabled": true });
                kit.check((await api().apply(token.id, IDS.mark, { audience: { only: [observed.id] } })) === true, "Expected the GM's apply to succeed.");

                await playerView(token, { control: [other.id], shown: false });
                await playerView(token, { control: [], shown: false });
                await gmView(token, { control: [observed.id], shown: true });
                await gmView(token, { control: [], shown: false });
            },
        },
        {
            name: "The GM sees the public appearance until controlling a token, and then sees through it",
            async run({ token, other }, context) {
                const character = await createViewer(context, `${FIXTURE_TOKEN_NAME} Character`, true);
                kit.check((await api().apply(token.id, IDS.mark, { audience: { only: [other.id] } })) === true, "Expected the apply to succeed.");
                kit.check((await api().apply(token.id, IDS.sun, { audience: { except: [character.id] } })) === true, "Expected the second apply to succeed.");

                // The image is written in a second update, once it has loaded
                await gmView(token, { control: [], shown: false });
                await kit.expectTexture(token, SUN_TEXTURE);
                await gmView(token, { control: [other.id], shown: true });
                await gmView(token, { control: [character.id], shown: false });
                await kit.expectEventually("the excluded token's view to drop the \"everyone except\" layer", () => kit.showsTexture(token.document.texture.src, BASE_TEXTURE), () => token.document.texture.src);
                kit.check(kit.showsTexture(token.document._source.texture.src, SUN_TEXTURE), `The stored image should stay the public one; it is ${token.document._source.texture.src}.`);
                await gmView(token, { control: [], shown: false });
                await kit.expectTexture(token, SUN_TEXTURE);
            },
        },
        {
            name: "Nothing the player's client writes saves what only the player sees, and a real change is still saved",
            async run({ token, other }, context) {
                requirePlayer(context);
                kit.check((await api().apply(token.id, IDS.mark, { audience: { only: [other.id] } })) === true, "Expected the GM's apply to succeed.");
                await playerView(token, { control: [other.id], shown: true });

                const writes = await kit.runAsPlayer(
                    async ({ bearerId, sunId }) => {
                        const k = globalThis.VisageTestKit;
                        const token = await k.drawnToken(bearerId);
                        const doc = token.document;
                        const done = [];
                        const step = async (name, act) => {
                            await act();
                            done.push(name);
                        };
                        await step("an echo of what the player sees", () => doc.update({ name: doc.name, alpha: doc.alpha, "texture.src": doc.texture.src }));
                        await step("a nested echo", () => doc.update({ texture: { src: doc.texture.src }, ring: { subject: { texture: doc.ring.subject.texture } } }));
                        await step("toObject() written back", () => doc.update(doc.toObject(), { diff: false }));
                        await step("a flag", () => doc.setFlag("world", "visageAudienceTest", 1));
                        await step("a move", () => doc.update({ x: doc._source.x + canvas.grid.size }));
                        await step("a rotation", () => doc.update({ rotation: 90 }));
                        await step("a Visage applied and removed", async () => {
                            await k.api().apply(bearerId, sunId);
                            await k.api().remove(bearerId, sunId);
                        });
                        await step("Visage's compose on the player's client", async () => {
                            const { VisageComposer } = await k.importModuleFile("src/core/visage-composer.js");
                            await VisageComposer.compose(doc);
                        });
                        return { done, prepared: { name: doc.name, alpha: doc.alpha } };
                    },
                    { bearerId: token.id, sunId: IDS.sun },
                );
                await kit.sleep(QUIET_PERIOD_MS);
                const stored = token.document._source;
                kit.check(stored.name === FIXTURE_TOKEN_NAME && kit.closeTo(stored.alpha, 1), `After ${writes.done.join(", ")}, the stored token should still have its own name and opacity; it has ${kit.describe({ name: stored.name, alpha: stored.alpha })}.`);
                kit.check(writes.prepared.name === MARK_NAME && kit.closeTo(writes.prepared.alpha, MARK_ALPHA), `The player should still see the layer; they see ${kit.describe(writes.prepared)}.`);
                const originalState = token.document.getFlag(MODULE_ID, "originalState");
                kit.check(originalState?.name === FIXTURE_TOKEN_NAME && kit.closeTo(originalState?.alpha ?? 1, 1), `Visage's record of the token's own appearance should be untouched; it is ${kit.describe({ name: originalState?.name, alpha: originalState?.alpha })}.`);

                await kit.runAsPlayer(async ({ bearerId }) => canvas.scene.tokens.get(bearerId).update({ alpha: 0.9, name: "Visage Test Renamed" }), { bearerId: token.id });
                await kit.expectEventually("the player's real change to be saved", () => kit.closeTo(token.document._source.alpha, 0.9) && token.document._source.name === "Visage Test Renamed", () => ({ alpha: token.document._source.alpha, name: token.document._source.name }));
                await playerView(token, { shown: true });
            },
        },
        {
            name: "A region layer is shown to the player only while a token they look through is inside the bearer's region",
            async run({ token, other }, context) {
                requirePlayer(context);
                await lookThroughOther(token, other);
                await createRegion(context, { name: AURA_REGION, rect: FAR, attachedTo: token });
                await kit.applyVisage(token, IDS.aura);
                await expectAudience(token, IDS.aura, { kind: "region", region: AURA_REGION }, "from the Visage's rule");

                await playerAuraView(token, { shown: false });
                const updates = await countUpdates(token, async () => {
                    await moveTo(other, FAR_SPOT);
                    await playerAuraView(token, { shown: true });
                    await moveTo(other, { x: 200, y: 200 });
                    await playerAuraView(token, { shown: false });
                });
                kit.check(updates === 0, `Expected tokens moving in and out of the region to write nothing to the token wearing the layer; it was updated ${updates} times.`);

                await gmAuraView(token, { control: [], shown: true });
                await gmAuraView(token, { control: [other.id], shown: false });
                await moveTo(other, FAR_SPOT);
                await gmAuraView(token, { control: [other.id], shown: true });
                await gmAuraView(token, { control: [], shown: true });
            },
        },
        {
            name: "A region layer follows regions created over, moved onto, moved off and deleted from a token that doesn't move",
            async run({ token, other }, context) {
                requirePlayer(context);
                await lookThroughOther(token, other);
                await kit.applyVisage(token, IDS.aura);
                await playerAuraView(token, { shown: false });

                const region = await createRegion(context, { name: AURA_REGION, rect: NEAR, attachedTo: token });
                await playerAuraView(token, { shown: true });
                await region.update({ shapes: [{ type: "rectangle", ...FAR }] });
                await playerAuraView(token, { shown: false });
                await region.update({ shapes: [{ type: "rectangle", ...NEAR }] });
                await playerAuraView(token, { shown: true });
                await context.scene.deleteEmbeddedDocuments("Region", [region.id]);
                await playerAuraView(token, { shown: false });
            },
        },
        {
            name: "A region layer follows its rule's region name, and ignores regions attached to other tokens",
            async run({ token, other }, context) {
                requirePlayer(context);
                await lookThroughOther(token, other);
                const elsewhere = await createViewer(context, `${FIXTURE_TOKEN_NAME} Elsewhere`, false);
                await createRegion(context, { name: AURA_REGION, rect: NEAR, attachedTo: elsewhere });
                const region = await createRegion(context, { name: OTHER_REGION, rect: NEAR, attachedTo: token });
                await kit.applyVisage(token, IDS.aura);
                await playerAuraView(token, { shown: false });

                await region.update({ name: AURA_REGION });
                await playerAuraView(token, { shown: true });
                await region.update({ name: OTHER_REGION });
                await playerAuraView(token, { shown: false });
            },
        },
        {
            name: "A region layer's effects and sounds play for the player only while a token they look through is inside the bearer's region",
            async run({ token, other }, context) {
                requirePlayer(context);
                await lookThroughOther(token, other);
                // Released before every check of the player's playback (see playerAuraView)
                const playerPlays = async (expected, when) => {
                    await playerControls([]);
                    await expectPlayback("player", token, IDS.auraGlow, expected, when);
                };
                const region = await createRegion(context, { name: AURA_REGION, rect: FAR, attachedTo: token });
                await kit.applyVisage(token, IDS.auraGlow);

                await playerPlays(PLAYS_NOTHING, "with the token they look through outside the region");
                await expectPlayback("GM", token, IDS.auraGlow, PLAYS_OWN, "with nothing controlled");

                await moveTo(other, FAR_SPOT);
                await playerPlays(PLAYS_OWN, "once the token they look through moved into the region");
                await moveTo(other, { x: 200, y: 200 });
                await playerPlays(PLAYS_NOTHING, "once it moved out again");

                await region.update({ shapes: [{ type: "rectangle", ...NEAR }] });
                await playerPlays(PLAYS_OWN, "once the region moved onto the token they look through");
                await context.scene.deleteEmbeddedDocuments("Region", [region.id]);
                await playerPlays(PLAYS_NOTHING, "once the region was deleted");
                await expectPlayback("GM", token, IDS.auraGlow, PLAYS_OWN, "with nothing controlled, after the region was deleted");

                await kit.removeVisage(token, IDS.auraGlow);
                await expectPlayback("GM", token, IDS.auraGlow, PLAYS_NOTHING, "after the layer was removed");
            },
        },
        {
            name: "After the player's canvas reloads inside the bearer's region, the player plays the region layer's effects and sounds",
            async run({ token, other }, context) {
                requirePlayer(context);
                await lookThroughOther(token, other);
                await createRegion(context, { name: AURA_REGION, rect: NEAR, attachedTo: token });
                await kit.applyVisage(token, IDS.auraGlow);
                await playerControls([]);
                await expectPlayback("player", token, IDS.auraGlow, PLAYS_OWN, "before the reload");

                await kit.runAsPlayer(
                    async ({ sceneId }) => {
                        await canvas.draw();
                        await globalThis.VisageTestKit.showScene(sceneId);
                        await globalThis.VisageTestKit.waitForCanvasSettled();
                    },
                    { sceneId: context.scene.id },
                );
                await playerControls([]);
                await expectPlayback("player", token, IDS.auraGlow, PLAYS_OWN, "after the player's canvas reloaded inside the region");

                await moveTo(other, FAR_SPOT);
                await playerControls([]);
                await expectPlayback("player", token, IDS.auraGlow, PLAYS_NOTHING, "once the token they look through left the region");
            },
        },
        {
            name: "The API takes region audiences, refuses malformed ones, and an audience given to apply replaces a Visage's rule",
            async run({ token, other }) {
                const region = (name = null) => ({ kind: "region", region: name });
                kit.check((await api().apply(token.id, IDS.mark, { audience: { region: AURA_REGION } })) === true, "Expected an apply with { region: name } to succeed.");
                await expectAudience(token, IDS.mark, region(AURA_REGION), "after applying it with a region name");
                kit.check((await api().setAudience(token.id, IDS.mark, { region: true })) === true, "Expected setAudience with { region: true } to succeed.");
                await expectAudience(token, IDS.mark, region(), "for any region");
                kit.check((await api().setAudience(token.id, IDS.mark, { kind: "region", region: ` ${AURA_REGION} ` })) === true, "Expected setAudience with the stored form to succeed.");
                await expectAudience(token, IDS.mark, region(AURA_REGION), "from the stored form");

                const before = audienceSummary(token);
                for (const bad of [{ region: "" }, { region: 5 }, { region: false }, { region: AURA_REGION, only: [other.id] }, { kind: "region", region: ["Aura"] }]) {
                    expectRefused(await api().setAudience(token.id, IDS.mark, bad), `the audience ${kit.describe(bad)}`);
                }
                await expectUnchanged(token, before, "after malformed region audiences");

                kit.check((await api().apply(token.id, IDS.aura, { audience: null })) === true, "Expected an apply showing a Visage with a rule to everyone to succeed.");
                await expectAudience(token, IDS.aura, null, "when the apply gave everyone in place of the Visage's rule");
                kit.check((await api().apply(token.id, IDS.aura, { audience: { only: [other.id] } })) === true, "Expected an apply with a token audience in place of the Visage's rule to succeed.");
                await expectAudience(token, IDS.aura, only(other), "when the apply gave a token audience");
                kit.check((await api().apply(token.id, IDS.aura)) === true, "Expected applying the Visage again without an audience to succeed.");
                await expectAudience(token, IDS.aura, region(AURA_REGION), "when it was applied again without one (its rule)");
            },
        },
        {
            name: "A Visage's region rule is refused on an identity and on a Visage with nothing to show, not shown to everyone",
            async run({ token }) {
                const before = audienceSummary(token);
                expectRefused(await api().apply(token.id, IDS.auraIdentity), "an identity with a region rule");
                expectRefused(await api().apply(token.id, IDS.auraLight), "a Visage with a region rule that only changes light");
                await expectUnchanged(token, before, "after the refused applies");
                kit.check(!layerOf(token, IDS.auraIdentity) && !layerOf(token, IDS.auraLight), "Neither Visage should be on the token.");

                kit.check((await api().apply(token.id, IDS.auraLight, { audience: null })) === true, "Expected the light-only Visage to apply when shown to everyone instead.");
                await expectAudience(token, IDS.auraLight, null, "when shown to everyone instead");
            },
        },
        {
            name: "A player may apply a Visage's own region rule with audiences turned off, but not choose a region audience or show it to everyone",
            async run({ token }, context) {
                requireActiveGM();
                requirePlayer(context);
                await withSetting("playerAudiences", false, async () => {
                    kit.check((await playerCalls(token, "apply", IDS.aura)) === true, "Expected the player to apply a Visage with its own region rule.");
                    await expectAudience(token, IDS.aura, { kind: "region", region: AURA_REGION }, "after the player applied it");
                    kit.check((await playerCalls(token, "setAudience", IDS.aura, { region: AURA_REGION })) === true, "Expected the player to set the Visage's own rule again.");

                    const before = audienceSummary(token);
                    expectRefused(await playerCalls(token, "apply", IDS.mark, { audience: { region: AURA_REGION } }), "the player's apply with a region audience it chose");
                    expectRefused(await playerCalls(token, "setAudience", IDS.aura, { region: OTHER_REGION }), "the player's setAudience with a region other than the Visage's rule");
                    expectRefusedByGM(await playerSendsChange(token, "setAudience", { layerId: IDS.aura, audience: { kind: "region", region: OTHER_REGION } }), "a region audience sent straight to the writer");
                    expectRefused(await playerCalls(token, "apply", IDS.aura, { audience: null }), "the player's apply showing the Visage with a region rule to everyone");
                    const toEveryone = { ...foundry.utils.deepClone(layerOf(token, IDS.aura)), audience: null };
                    expectRefusedByGM(await playerSendsChange(token, "apply", { layer: toEveryone }), "a layer with a region rule shown to everyone, sent straight to the writer");
                    await expectUnchanged(token, before, "with audiences turned off for players");
                });
            },
        },
        {
            name: "A status applies a Visage with a region rule through automation, which the player sees only inside the bearer's region",
            async run({ token, other }, context) {
                requireActiveGM();
                requirePlayer(context);
                if (!AUTO_STATUS_ID) kit.skip("The system profile has no status id.");
                await lookThroughOther(token, other);
                await createRegion(context, { name: AURA_REGION, rect: FAR, attachedTo: token });
                const actor = token.actor;
                await actor.toggleStatusEffect(AUTO_STATUS_ID, { active: true });
                restorers.push(async () => {
                    if (token.document.parent?.tokens.has(token.id)) await actor.toggleStatusEffect(AUTO_STATUS_ID, { active: false });
                });
                await kit.expectEventually("the automation to apply the aura", () => Boolean(layerOf(token, IDS.auraAuto)), () => audienceSummary(token));
                await expectAudience(token, IDS.auraAuto, { kind: "region", region: AURA_REGION }, "from the Visage's rule, applied by the automation");

                const auraView = (options) => kit.runAsPlayer(viewOnThisClient, { bearerId: token.id, layerId: IDS.auraAuto, shownAlpha: MARK_ALPHA, shownName: MARK_NAME, control: [], drawn: sceneTokenIds(), ...options });
                await auraView({ shown: false });
                await moveTo(other, FAR_SPOT);
                await auraView({ shown: true });

                await actor.toggleStatusEffect(AUTO_STATUS_ID, { active: false });
                await kit.expectEventually("the automation to remove the aura", () => !layerOf(token, IDS.auraAuto), () => audienceSummary(token));
                await auraView({ shown: false });
            },
        },
        {
            name: "A layer's effects and sounds with an audience play only where it's shown, and follow the player's control",
            async run({ token, other }, context) {
                requirePlayer(context);
                await lookThroughOther(token, other);
                const character = await createViewer(context, `${FIXTURE_TOKEN_NAME} Character`, false);
                await playerControls([]);
                kit.check((await api().apply(token.id, IDS.glow, { audience: { only: [other.id] } })) === true, "Expected the GM's apply to succeed.");

                await expectPlayback("player", token, IDS.glow, PLAYS_OWN, "looking through the other token");
                await expectPlayback("GM", token, IDS.glow, PLAYS_NOTHING, "with nothing controlled");

                await playerControls([character.id]);
                await expectPlayback("player", token, IDS.glow, PLAYS_NOTHING, "controlling a token outside the audience");
                await playerControls([other.id]);
                await expectPlayback("player", token, IDS.glow, PLAYS_OWN, "controlling the other token");

                other.control({ releaseOthers: true });
                await expectPlayback("GM", token, IDS.glow, PLAYS_OWN, "controlling the other token");
                canvas.tokens.releaseAll();
                await expectPlayback("GM", token, IDS.glow, PLAYS_NOTHING, "with nothing controlled again");

                await api().toggleLayer(token.id, IDS.glow);
                await expectPlayback("player", token, IDS.glow, PLAYS_NOTHING, "with the layer switched off");
                await api().toggleLayer(token.id, IDS.glow);
                await expectPlayback("player", token, IDS.glow, PLAYS_OWN, "with the layer switched on again");

                await kit.removeVisage(token, IDS.glow);
                await expectPlayback("player", token, IDS.glow, PLAYS_NOTHING, "after the GM removed the layer");
            },
        },
        {
            name: "After its canvas reloads, a client plays only the layers with an audience shown to it",
            async run({ token, other }, context) {
                requirePlayer(context);
                await lookThroughOther(token, other);
                const character = await createViewer(context, `${FIXTURE_TOKEN_NAME} Character`, false);
                await playerControls([]);
                kit.check((await api().apply(token.id, IDS.glow, { audience: { only: [other.id] } })) === true, "Expected the first apply to succeed.");
                kit.check((await api().apply(token.id, IDS.hum, { audience: { only: [character.id] } })) === true, "Expected the second apply to succeed.");
                await expectPlayback("player", token, IDS.glow, PLAYS_OWN, "before the reload");
                await expectPlayback("player", token, IDS.hum, PLAYS_NOTHING, "before the reload");

                // A player joining or changing scene redraws their canvas, which restores Visage's effects
                await kit.runAsPlayer(
                    async ({ sceneId }) => {
                        await canvas.draw();
                        await globalThis.VisageTestKit.showScene(sceneId);
                        await globalThis.VisageTestKit.waitForCanvasSettled();
                    },
                    { sceneId: context.scene.id },
                );
                await expectPlayback("player", token, IDS.glow, PLAYS_OWN, "after the player's canvas reloaded");
                await expectPlayback("player", token, IDS.hum, PLAYS_NOTHING, "after the player's canvas reloaded");

                await canvas.draw();
                await kit.waitForScene(context.scene.id);
                await kit.waitForCanvasSettled();
                const redrawn = await kit.drawnToken(token.id);
                await expectPlayback("GM", redrawn, IDS.glow, PLAYS_NOTHING, "after the GM's canvas reloaded");
                await expectPlayback("GM", redrawn, IDS.hum, PLAYS_NOTHING, "after the GM's canvas reloaded");
            },
        },
        {
            name: "Giving an applied layer an audience moves its effects to each client's own copies, and showing it to everyone moves them back",
            async run({ token, other }, context) {
                requirePlayer(context);
                await lookThroughOther(token, other);
                await playerControls([]);
                await kit.applyVisage(token, IDS.glow);
                await expectPlayback("player", token, IDS.glow, PLAYS_SHARED, "with the layer shown to everyone");
                await expectPlayback("GM", token, IDS.glow, PLAYS_SHARED, "with the layer shown to everyone");

                kit.check((await api().setAudience(token.id, IDS.glow, { only: [other.id] })) === true, "Expected giving the layer an audience to succeed.");
                await expectPlayback("player", token, IDS.glow, PLAYS_OWN, "once the layer is shown only to the other token");
                await expectPlayback("GM", token, IDS.glow, PLAYS_NOTHING, "once the layer is shown only to the other token");

                kit.check((await api().setAudience(token.id, IDS.glow, null)) === true, "Expected showing the layer to everyone again to succeed.");
                await expectPlayback("player", token, IDS.glow, PLAYS_SHARED, "once the layer is shown to everyone again");
                await expectPlayback("GM", token, IDS.glow, PLAYS_SHARED, "once the layer is shown to everyone again");
            },
        },
        {
            name: "A player's apply with an audience plays the player's own copies, and none for the GM",
            async run({ token, other }, context) {
                requireActiveGM();
                requirePlayer(context);
                await lookThroughOther(token, other);
                await playerControls([]);
                kit.check((await playerCalls(token, "apply", IDS.glow, { audience: { only: [other.id] } })) === true, "Expected the player's apply with an audience to succeed.");
                await expectAudience(token, IDS.glow, only(other), "after the player's apply");
                await expectPlayback("player", token, IDS.glow, PLAYS_OWN, "after the player's apply");
                await expectPlayback("GM", token, IDS.glow, PLAYS_NOTHING, "after the player's apply");

                kit.check((await playerCalls(token, "remove", IDS.glow)) === true, "Expected the player's remove to succeed.");
                await expectPlayback("player", token, IDS.glow, PLAYS_NOTHING, "after the player's remove");
            },
        },
    ];

    const suite = { title: "Audiences", needsCanvas: true, tests: TESTS, beforeAll, beforeEach, afterEach, afterAll };

    globalThis.VisageAudiencesSuite = {
        title: suite.title,
        tests: TESTS.map((test) => test.name),
        run: (options) => kit.runSuite(suite, options),
    };

    // The automated runner sets this flag before injecting the file and calls run() itself.
    if (!globalThis.VISAGE_TEST_RUNNER) globalThis.VisageAudiencesSuite.run().then((report) => kit.printReport(suite.title, report));
})();
