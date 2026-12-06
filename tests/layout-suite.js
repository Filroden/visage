/**
 * Visage layout suite.
 *
 * Runs inside a Foundry world as a Game Master, after tests/lib/browser-helpers.js and the system
 * profile. It opens each of Visage's windows in the states a user sees (every layer and view of the
 * Editor, the pickers and timeline it opens, the library, the Selector HUD, the module settings and
 * the sample importer), and checks that every piece of interface text fits its box: nothing cut
 * off by its container, nothing spilling out of its window, no select or placeholder too narrow
 * for its text.
 *
 * It looks for no particular element: each check asks the same question of every element on
 * screen, so a redesign changes what is checked without breaking the suite. Only the steps that
 * open each panel know the Editor's structure.
 *
 * The automated runner runs it in several passes (`--suite layout`), each with a different
 * interface language, Foundry font scale (core.uiConfig) or page direction (right to left),
 * reloading between them, and saves a screenshot of each window to design/test-results/. Run by
 * hand, it checks the current language, font scale and direction only, with no screenshots.
 *
 * A failed check lists each piece of text that doesn't fit: the text, the localisation key it
 * comes from (when it matches one exactly, or up to its first placeholder), where it is, and by
 * how many pixels it overflows.
 */
(() => {
    const kit = globalThis.VisageTestKit;
    const MODULE_ID = "visage";

    // ======================================================================
    // Settings
    // ======================================================================

    /** Pixels of overflow ignored, so sub-pixel rounding isn't reported. */
    const SLACK_PX = 1;

    /**
     * How much taller than its box a clipped element's text may be, in lines, before a line counts
     * as cut off. A single line in a box with overflow hidden (as an ellipsis needs) often measures
     * a pixel or two taller than the box because of the font's descenders, which loses no text.
     */
    const CLIPPED_LINE_FRACTION = 0.5;

    /** The line height browsers use for "line-height: normal", in ems. */
    const NORMAL_LINE_HEIGHT_EM = 1.2;

    /**
     * The room a select's arrow takes, in ems of its own font, on top of its padding. Foundry draws
     * the arrow as a background image inside the padding on some themes and beside it on others,
     * so this allows for the larger.
     */
    const SELECT_ARROW_EM = 1.2;

    /** How many problems a failed check lists before summarising the rest. */
    const MAX_LISTED = 15;

    /** How long a window (or the control that opens it) may take to appear. */
    const OPEN_TIMEOUT_MS = 10000;

    /** Time for a window to finish drawing after it opens or a control is clicked. */
    const SETTLE_MS = 250;

    /** Text shown in a report is cut to this many characters. */
    const SHOWN_TEXT_LENGTH = 70;

    /**
     * Elements whose truncation is deliberate (a long name shortened with an ellipsis, for
     * example). Text inside any of these is not checked.
     */
    const ALLOWED_TRUNCATION = [
        // The attribute picker's paths come from the system's data, not from Visage's strings, and
        // long ones are shortened with an ellipsis
        ".visage-attribute-list .path",
        // The current value beside each path is data too, and long values are shortened the same way
        ".visage-attribute-list .current-value",
    ];

    /** Parts of a window that aren't interface text: the preview stage draws the Visage itself. */
    const NOT_INTERFACE_TEXT = [".visage-preview-content", "svg", "canvas", "video"];

    const FIXTURE_ACTOR_NAME = "Visage Test Layout Actor";
    const LOCAL_ID = "VisageTestLayoutL";
    const GLOBAL_ID = "VisageTestLayoutG";

    /** The effects in the fixture Visage, one of each kind, so the Editor can show each one's settings. */
    const EFFECT_IDS = {
        visual: "layoutVisual0001",
        radius: "layoutRadius0001",
        audio: "layoutAudio00001",
        tmfx: "layoutTmfx000001",
        macro: "layoutMacro00001",
    };

    // ======================================================================
    // The fixture Visage: one of everything the Editor can show
    // ======================================================================

    const effects = () => [
        { id: EFFECT_IDS.visual, type: "visual", label: "Layout visual", path: "icons/svg/aura.svg", zOrder: "above", scale: 1, fadeIn: 500, fadeOut: 500, loop: true },
        { id: EFFECT_IDS.radius, type: "visual", label: "Layout radius", path: "icons/svg/aura.svg", zOrder: "below", sizeMode: "radius", radius: 10, radiusPath: "@effect.flags.world.radius", fitArt: true },
        { id: EFFECT_IDS.audio, type: "audio", label: "Layout sound", path: "sounds/dice.wav", opacity: 0, loop: false },
        { id: EFFECT_IDS.tmfx, type: "tmfx", label: "Layout filter", tmfxPreset: null, tmfxPayload: "" },
        { id: EFFECT_IDS.macro, type: "macro", label: "Layout macro", uuid: null },
    ];

    const condition = (id, data) => ({ id, disabled: false, ...data });

    /** Every kind of condition row, including a status condition with a test on its Status Effect. */
    function conditions() {
        const statusId = CONFIG.statusEffects?.[0]?.id ?? "";
        return [
            condition("layoutCondAttr01", { type: "attribute", path: "system.attributes.hp.value", dataType: "number", operator: "lte", value: 50, mode: "percent", denominatorPath: "" }),
            condition("layoutCondStat01", {
                type: "status",
                statusId,
                operator: "active",
                test: { path: "flags.world.level", dataType: "number", operator: "gte", value: 3, mode: "absolute", denominatorPath: "" },
            }),
            condition("layoutCondStat02", { type: "status", statusId: "", customStatus: "Blessed", operator: "inactive" }),
            condition("layoutCondCmbt01", { type: "event", eventId: "combat", operator: "active" }),
            condition("layoutCondElev01", { type: "event", eventId: "elevation", operator: "gte", value: 10 }),
            condition("layoutCondFace01", { type: "event", eventId: "facing", operator: "active", startAngle: 45, endAngle: 135 }),
            condition("layoutCondDark01", { type: "event", eventId: "darkness", operator: "gte", value: 0.5 }),
            condition("layoutCondGlob01", { type: "event", eventId: "globalLight", operator: "active" }),
            condition("layoutCondRegn01", { type: "event", eventId: "region", operator: "active", regionId: "Layout region" }),
            condition("layoutCondTarg01", { type: "event", eventId: "targeted", operator: "active" }),
            condition("layoutCondTime01", { type: "event", eventId: "time", operator: "active", startTime: "20:00", endTime: "06:00" }),
            condition("layoutCondWthr01", { type: "event", eventId: "weather", operator: "active", weatherId: "rain" }),
            condition("layoutCondVisi01", { type: "event", eventId: "visibility", operator: "active" }),
        ];
    }

    const fixtureChanges = () => ({
        name: "Layout",
        scale: 1.2,
        alpha: 0.8,
        texture: { src: "icons/svg/mystery-man.svg" },
        ring: { enabled: true, colors: { ring: "#ff9900", background: "#003366" }, subject: { texture: "icons/svg/cowled.svg", scale: 1 }, effects: 2 },
        light: { active: true, dim: 4, bright: 2, color: "#ff9900", alpha: 0.5, angle: 360, luminosity: 0.5, animation: { type: "torch", speed: 5, intensity: 5 } },
        effects: effects(),
    });

    const fixtureVisage = (id, scope) => ({
        id,
        scope,
        label: "Layout",
        mode: "identity",
        changes: fixtureChanges(),
        automation: { enabled: true, logic: "AND", conditions: conditions() },
    });

    const fixtures = kit.tokenSuiteFixtures({
        actorName: FIXTURE_ACTOR_NAME,
        prototypeToken: { name: "Layout", texture: { src: "icons/svg/mystery-man.svg" }, actorLink: false },
        baseToken: {},
        visages: [fixtureVisage(LOCAL_ID, "local"), fixtureVisage(GLOBAL_ID, "global")],
        activateScene: true,
    });

    // ======================================================================
    // Finding text that doesn't fit
    // ======================================================================

    const isShown = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";

    const textNodesOf = (el) => [...el.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim());

    const isClipping = (value) => value !== "visible";

    /** The box an element's text is drawn in, from its own text nodes (not its children's). */
    function ownTextRect(el) {
        const range = document.createRange();
        let rect = null;
        for (const node of textNodesOf(el)) {
            range.selectNodeContents(node);
            for (const part of range.getClientRects()) {
                rect = rect ? { left: Math.min(rect.left, part.left), right: Math.max(rect.right, part.right), top: Math.min(rect.top, part.top), bottom: Math.max(rect.bottom, part.bottom) } : part;
            }
        }
        return rect;
    }

    const scrolls = (value) => value === "auto" || value === "scroll";

    /**
     * The nearest ancestor that cuts off what spills out of it, or the window itself, and whether
     * it scrolls up and down. Text below the visible part of a scrolling panel is still readable
     * (the user scrolls to it), so only text escaping a box that doesn't scroll that way is lost.
     */
    function clippingBox(el, root) {
        for (let parent = el.parentElement; parent && parent !== root; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            if (isClipping(style.overflowX) || isClipping(style.overflowY)) return { rect: parent.getBoundingClientRect(), scrollsDown: scrolls(style.overflowY) };
        }
        return { rect: root.getBoundingClientRect(), scrollsDown: true };
    }

    /** How wide a piece of text is in an element's own font. */
    function measureText(el, text) {
        measureText.canvas ??= document.createElement("canvas");
        const context = measureText.canvas.getContext("2d");
        const style = getComputedStyle(el);
        context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        return context.measureText(text).width;
    }

    const horizontalPadding = (style) => Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight);

    /** The height of one line of an element's text, in pixels. */
    function lineHeightOf(style) {
        const height = Number.parseFloat(style.lineHeight);
        return Number.isFinite(height) ? height : Number.parseFloat(style.fontSize) * NORMAL_LINE_HEIGHT_EM;
    }

    /** Text whose own box cuts it off (an ellipsis, or overflow hidden or scrolling). */
    function clippedByOwnBox(el, style) {
        if (style.display === "inline" || !textNodesOf(el).length) return 0;
        const across = isClipping(style.overflowX) ? el.scrollWidth - el.clientWidth : 0;
        const down = isClipping(style.overflowY) && !scrolls(style.overflowY) ? el.scrollHeight - el.clientHeight : 0;
        return Math.max(across, down > lineHeightOf(style) * CLIPPED_LINE_FRACTION ? down : 0);
    }

    /**
     * Text with no part inside the box that clips it is hidden on purpose rather than cut off: a
     * closed sliding panel, for example, keeps its content in the page but outside its clipped
     * area. Such text is left for the check of the view where it is shown.
     */
    const isWhollyOutside = (text, box) => text.left >= box.right || text.right <= box.left || text.top >= box.bottom || text.bottom <= box.top;

    /** Text drawn beyond the box that clips it (so its end is hidden) or outside the window. */
    function escapesItsBox(el, root) {
        const text = ownTextRect(el);
        if (!text) return 0;
        const { rect: box, scrollsDown } = clippingBox(el, root);
        if (isWhollyOutside(text, box)) return 0;
        const across = Math.max(text.right - box.right, box.left - text.left);
        if (scrollsDown) return across;
        return Math.max(across, text.bottom - box.bottom, box.top - text.top);
    }

    /**
     * A select narrower than the text of the option it shows (plus its padding and arrow).
     *
     * A select at its natural width is as wide as its widest option, arrow included, as the
     * browser draws it, so it can't cut off the option it shows; the estimate below is only used
     * when the select has been made narrower than that. Its natural width is read by lifting the
     * select's width limits for a moment (an estimate of the arrow is a pixel or two out wherever
     * the theme draws the arrow differently).
     */
    function selectShortfall(el, style) {
        const option = el.selectedOptions?.[0];
        if (!option?.textContent.trim()) return 0;
        if (el.offsetWidth >= naturalWidthOf(el) - SLACK_PX) return 0;
        const arrow = SELECT_ARROW_EM * Number.parseFloat(style.fontSize);
        return measureText(el, option.textContent.trim()) + horizontalPadding(style) + arrow - el.clientWidth;
    }

    /** The width an element takes when nothing limits it, restoring its own styles afterwards. */
    function naturalWidthOf(el) {
        const saved = el.getAttribute("style");
        el.style.setProperty("width", "auto", "important");
        el.style.setProperty("min-width", "0", "important");
        el.style.setProperty("max-width", "none", "important");
        el.style.setProperty("flex", "none", "important");
        const width = el.offsetWidth;
        if (saved === null) el.removeAttribute("style");
        else el.setAttribute("style", saved);
        return width;
    }

    /**
     * An input too narrow for what it shows. A value is measured by the browser itself (an input
     * scrolls its value, so text that doesn't fit makes it wider than the box); a placeholder
     * doesn't scroll, so its width is measured in the input's font.
     */
    function inputShortfall(el, style) {
        if (el.value) return el.scrollWidth - el.clientWidth;
        if (!el.placeholder) return 0;
        return measureText(el, el.placeholder) + horizontalPadding(style) - el.clientWidth;
    }

    /** The text a problem is reported with: what the user would read in that element. */
    function shownText(el) {
        if (el.tagName === "SELECT") return el.selectedOptions?.[0]?.textContent.trim() ?? "";
        if (el.tagName === "INPUT") return el.value || el.placeholder;
        return textNodesOf(el)
            .map((node) => node.textContent.trim())
            .join(" ");
    }

    /** Which kind of shortfall an element can have, and how many pixels it is short by. */
    function shortfallOf(el, root) {
        const style = getComputedStyle(el);
        if (el.tagName === "SELECT") return { kind: "select too narrow", px: selectShortfall(el, style) };
        if (el.tagName === "INPUT" && ["text", "number", "search", ""].includes(el.type)) return { kind: "input too narrow", px: inputShortfall(el, style) };
        const clipped = clippedByOwnBox(el, style);
        if (clipped > SLACK_PX) return { kind: "cut off by its box", px: clipped };
        return { kind: "spills out of its container", px: escapesItsBox(el, root) };
    }

    const isExcluded = (el) => [...ALLOWED_TRUNCATION, ...NOT_INTERFACE_TEXT].some((selector) => el.closest(selector));

    /** A short path to an element within its window, for finding it again. */
    function whereIs(el, root) {
        const parts = [];
        for (let node = el; node && node !== root && parts.length < 4; node = node.parentElement) {
            const classes = [...node.classList].filter((name) => !["active", "selected", "open"].includes(name)).slice(0, 2);
            parts.unshift(node.id ? `#${node.id}` : `${node.tagName.toLowerCase()}${classes.map((name) => `.${name}`).join("")}`);
        }
        return parts.join(" > ");
    }

    /**
     * The localisation key a piece of text comes from: an exact match, or else the key whose text
     * up to its first placeholder starts the text. Keys from any module can match; Visage's are
     * preferred.
     */
    function keyFor(text) {
        keyFor.byText ??= buildKeyIndex();
        if (keyFor.byText.exact.has(text)) return keyFor.byText.exact.get(text);
        const prefix = keyFor.byText.prefixes.find(([start]) => text.startsWith(start));
        return prefix?.[1] ?? null;
    }

    function buildKeyIndex() {
        const flat = foundry.utils.flattenObject(game.i18n.translations ?? {});
        const exact = new Map();
        const prefixes = [];
        const keys = Object.keys(flat).sort((a, b) => Number(b.startsWith("VISAGE.")) - Number(a.startsWith("VISAGE.")));
        for (const key of keys) {
            const value = flat[key];
            if (typeof value !== "string") continue;
            if (!exact.has(value.trim())) exact.set(value.trim(), key);
            const start = value.split("{")[0].trim();
            if (value.includes("{") && start.length >= 8) prefixes.push([start, key]);
        }
        return { exact, prefixes };
    }

    /**
     * Every piece of interface text in a window that doesn't fit, innermost element first, one
     * entry per piece of text.
     * @param {HTMLElement} root - The window.
     * @returns {Array<{text: string, key: string|null, where: string, kind: string, px: number}>}
     */
    function findOverflows(root) {
        const problems = [];
        const seen = new Set();
        for (const el of root.querySelectorAll("*")) {
            if (!isShown(el) || isExcluded(el)) continue;
            const { kind, px } = shortfallOf(el, root);
            if (!(px > SLACK_PX)) continue;

            const text = shownText(el).replaceAll(/\s+/g, " ").trim();
            if (!text || seen.has(`${kind}|${text}`)) continue;
            seen.add(`${kind}|${text}`);
            problems.push({ text: text.slice(0, SHOWN_TEXT_LENGTH), key: keyFor(text), where: whereIs(el, root), kind, px: Math.round(px) });
        }
        return problems;
    }

    // ======================================================================
    // Opening windows and checking them
    // ======================================================================

    const settle = () => kit.sleep(SETTLE_MS);

    // ======================================================================
    // Timings: where each check spends its time, and what it leaves behind
    // ======================================================================

    /** Moments in the current check, from performance.now(). Reset by the suite's beforeEach. */
    let timing = {};

    const mark = (moment) => {
        timing[moment] = performance.now();
    };

    /** Seconds between two marks, or a dash when the check never reached the second one. */
    function span(from, to) {
        if (timing[from] === undefined || timing[to] === undefined) return "-";
        return `${((timing[to] - timing[from]) / 1000).toFixed(1)}s`;
    }

    /**
     * What is still on the page after a check has cleaned up. Each count should stay flat from one
     * check to the next; one that climbs is something the checks open and never close.
     */
    function leftovers() {
        const windows = [...foundry.applications.instances.values()].filter((app) => app.rendered).length;
        const sounds = game.audio?.playing?.size ?? 0;
        const effects = globalThis.Sequencer?.EffectManager?.effects?.length ?? 0;
        const ticker = canvas.app?.ticker?.count ?? 0;
        return `windows ${windows}, elements ${document.getElementsByTagName("*").length}, tokens ${canvas.tokens?.placeables.length ?? 0}, sounds ${sounds}, effects ${effects}, ticker ${ticker}`;
    }

    /** One line per check: setup, opening the window, the screenshot, the scan, and clean-up. */
    async function logTiming() {
        mark("done");
        const phases = [
            `setup ${span("started", "ready")}`,
            `open ${span("ready", "opened")}`,
            `screenshot ${span("opened", "shot")}`,
            `scan ${span("shot", "scanned")}`,
            `clean-up ${span("cleanup", "done")}`,
            `total ${span("started", "done")}`,
        ];
        const line = `${timing.name}: ${phases.join(", ")} | ${leftovers()}`;
        console.debug(`${MODULE_ID} | ${line}`);
        await globalThis.visageLayoutLog?.(line);
    }

    async function waitForElement(selector, what) {
        await kit.expectEventually(`${what} to be open`, () => document.querySelector(selector), () => null, { timeout: OPEN_TIMEOUT_MS });
        await settle();
        return document.querySelector(selector);
    }

    /** Clicks a control and lets the window redraw. */
    async function click(root, selector, what) {
        const control = root.querySelector(selector);
        if (!control) throw new Error(`Couldn't find ${what} (${selector}) to open.`);
        control.click();
        await settle();
    }

    /**
     * Checks a window, saves its screenshot when the runner offers it, and fails with the list of
     * problems if anything doesn't fit.
     */
    async function checkWindow(name, selector) {
        const root = document.querySelector(selector);
        if (!root) throw new Error(`The window to check (${selector}) isn't open.`);
        mark("opened");
        // Foundry's notices (such as the headless browser's warning about hardware acceleration)
        // sit over the top of the windows, so they're cleared to keep the screenshots readable
        ui.notifications?.clear?.();
        const { x, y, width, height } = root.getBoundingClientRect();
        await globalThis.visageLayoutScreenshot?.(name, { x, y, width, height });
        mark("shot");

        const problems = findOverflows(root);
        mark("scanned");
        if (!problems.length) return;
        const listed = problems.slice(0, MAX_LISTED).map((p) => `"${p.text}" (${p.key ?? "no key found"}) at ${p.where}: ${p.kind}, ${p.px}px over`);
        if (problems.length > MAX_LISTED) listed.push(`and ${problems.length - MAX_LISTED} more`);
        throw new Error(`${problems.length} piece(s) of text don't fit:\n          ${listed.join("\n          ")}`);
    }

    /** Closes every window the checks open, and the token HUD. */
    async function closeWindows() {
        for (const app of [...foundry.applications.instances.values()]) {
            if (app.id?.startsWith("visage") || app.id === "settings-config") await app.close({ animate: false }).catch(() => {});
        }
        canvas.tokens?.hud?.close?.();
        await settle();
    }

    async function openEditor(token) {
        new (kit.api().Editor)({ visageId: LOCAL_ID, actorId: token.actor.id, tokenId: token.id }).render(true);
        await waitForElement("#visage-editor .visage-layers-list", "the Editor");
        return document.querySelector("#visage-editor");
    }

    /** Opens the Editor and selects a layer by clicking its row. */
    async function editorOnLayer(token, selector, what) {
        const editor = await openEditor(token);
        await click(editor, selector, what);
        return editor;
    }

    async function editorInAutomation(token) {
        const editor = await openEditor(token);
        await click(editor, '[data-action="setEditorView"][data-view="automation"]', "the Automation view");
        return editor;
    }

    const effectRow = (id) => `[data-action="editEffect"][data-effect-id="${id}"]`;

    async function openGallery(options) {
        new (kit.api().Gallery)(options).render(true);
        return waitForElement("#visage-gallery", "the library");
    }

    /**
     * Clicks the token HUD's Visage button once the HUD is showing it for the token.
     *
     * A token is drawn again when it changes (the fixture token is still settling after it is
     * created), which replaces its placeable object and closes the HUD bound to the old one. The
     * token is therefore looked up afresh on every try, and the HUD bound to it again whenever it is
     * closed or showing an older object; the button is clicked as soon as it is found, before
     * another redraw can replace it.
     */
    function clickHudButton(tokenId) {
        const token = canvas.tokens.get(tokenId);
        const hud = canvas.tokens.hud;
        if (!token) return false;
        const showsToken = hud.rendered && hud.object === token;
        const button = showsToken ? document.querySelector("#token-hud .visage-button") : null;
        if (button) {
            button.click();
            return true;
        }
        if (showsToken) return false;
        // The HUD only opens on the active layer, and an earlier check (the library's token
        // manager, for example) may have left another layer active
        if (!canvas.tokens.active) canvas.tokens.activate();
        if (!token.controlled) token.control({ releaseOthers: true });
        try {
            Promise.resolve(hud.bind(token)).catch((err) => {
                hudBindError = err?.message ?? String(err);
            });
        } catch (err) {
            hudBindError = err?.message ?? String(err);
        }
        return false;
    }

    /** The last error opening the token HUD threw, if any, for the failure message. */
    let hudBindError = null;

    /** What the token HUD is showing, for the failure message when its button never appears. */
    function hudState(tokenId) {
        const hud = canvas.tokens.hud;
        const token = canvas.tokens.get(tokenId);
        return {
            tokenOnCanvas: Boolean(token),
            controlled: token?.controlled ?? false,
            hudRendered: hud.rendered,
            hudShowsThisToken: Boolean(token) && hud.object === token,
            visageButton: Boolean(document.querySelector("#token-hud .visage-button")),
            tokensLayerActive: canvas.tokens.active,
            hudElement: Boolean(document.getElementById("token-hud")),
            bindError: hudBindError,
        };
    }

    /** How long to try the token HUD's button before opening the Selector HUD directly. */
    const HUD_BUTTON_TIMEOUT_MS = 5000;

    /** Where the Selector HUD opens when it's opened directly (as the HUD button places it, in pixels). */
    const DIRECT_SELECTOR_POSITION = { top: 80, left: 80 };

    /**
     * Opens the Selector HUD for a token, as a user does: through the Visage button on the token
     * HUD. In the headless browser at the largest font scale, Foundry's token HUD sometimes doesn't
     * render at all (no element and no error, while the token is selected and its layer active),
     * though it works by hand at that scale; the Selector HUD is then opened directly, the way the
     * button opens it, since its layout is what this suite checks.
     */
    async function openSelector(token) {
        hudBindError = null;
        const selectorSelector = `#visage-selector-${token.actor.id}-${token.id}`;
        try {
            await kit.expectEventually("the token HUD's Visage button to be clicked", () => clickHudButton(token.id), () => hudState(token.id), { timeout: HUD_BUTTON_TIMEOUT_MS });
        } catch (err) {
            console.warn(`${MODULE_ID} | layout suite: opening the Selector HUD directly, as the token HUD didn't open:`, err.message);
            const { VisageSelector } = await kit.importModuleFile("src/apps/visage-selector.js");
            new VisageSelector({
                actorId: token.actor.id,
                tokenId: token.id,
                sceneId: canvas.scene.id,
                id: selectorSelector.slice(1),
                uiPosition: DIRECT_SELECTOR_POSITION,
            }).render(true);
        }
        return waitForElement(selectorSelector, "the Selector HUD");
    }

    /** Opens Foundry's settings at Visage's tab. Skips when the tab can't be found. */
    async function openSettings() {
        const SettingsConfig = foundry.applications?.settings?.SettingsConfig;
        if (!SettingsConfig) kit.skip("Foundry's settings window class isn't where this check expects it.");
        new SettingsConfig().render(true);
        const app = await waitForElement("#settings-config", "the settings window");
        const tab = app.querySelector(`[data-tab="${MODULE_ID}"]`);
        if (!tab) kit.skip("The settings window has no Visage tab to open.");
        tab.click();
        await settle();
    }

    async function openSamples() {
        const menu = game.settings.menus.get(`${MODULE_ID}.sampleManager`);
        if (!menu) kit.skip("The sample importer isn't registered.");
        new menu.type().render(true);
        return waitForElement("#visage-samples", "the sample importer");
    }

    // ======================================================================
    // Checks
    // ======================================================================

    const CHECKS = [
        {
            name: "Editor: token appearance",
            async run(token) {
                await editorOnLayer(token, '[data-action="selectToken"]', "the token layer");
                await checkWindow("editor-token", "#visage-editor");
            },
        },
        {
            name: "Editor: dynamic ring",
            async run(token) {
                await editorOnLayer(token, '[data-action="editRing"]', "the ring layer");
                await checkWindow("editor-ring", "#visage-editor");
            },
        },
        {
            name: "Editor: light source",
            async run(token) {
                await editorOnLayer(token, '[data-action="editLight"]', "the light layer");
                await checkWindow("editor-light", "#visage-editor");
            },
        },
        {
            name: "Editor: dynamic ring switched off",
            async run(token) {
                const editor = await editorOnLayer(token, '[data-action="editRing"]', "the ring layer");
                await click(editor, '[data-action="setSwitchState"][data-layer="ring"][data-state="off"]', "the ring's Off choice");
                await checkWindow("editor-ring-off", "#visage-editor");
            },
        },
        {
            name: "Editor: light source inherited",
            async run(token) {
                const editor = await editorOnLayer(token, '[data-action="editLight"]', "the light layer");
                await click(editor, '[data-action="setSwitchState"][data-layer="light"][data-state="inherit"]', "the light's Inherit choice");
                await checkWindow("editor-light-inherited", "#visage-editor");
            },
        },
        {
            name: "Editor: visual effect",
            async run(token) {
                await editorOnLayer(token, effectRow(EFFECT_IDS.visual), "the visual effect");
                await checkWindow("editor-visual", "#visage-editor");
            },
        },
        {
            name: "Editor: effect sized by radius",
            async run(token) {
                await editorOnLayer(token, effectRow(EFFECT_IDS.radius), "the radius effect");
                await checkWindow("editor-radius", "#visage-editor");
            },
        },
        {
            name: "Editor: sound",
            async run(token) {
                await editorOnLayer(token, effectRow(EFFECT_IDS.audio), "the sound");
                await checkWindow("editor-sound", "#visage-editor");
            },
        },
        {
            name: "Editor: TokenMagic filter",
            async run(token) {
                await editorOnLayer(token, effectRow(EFFECT_IDS.tmfx), "the filter");
                await checkWindow("editor-tmfx", "#visage-editor");
            },
        },
        {
            name: "Editor: macro",
            async run(token) {
                await editorOnLayer(token, effectRow(EFFECT_IDS.macro), "the macro");
                await checkWindow("editor-macro", "#visage-editor");
            },
        },
        {
            name: "Editor: automation, with every kind of condition",
            async run(token) {
                await editorInAutomation(token);
                await checkWindow("editor-automation", "#visage-editor");
            },
        },
        {
            name: "Editor: effect timeline",
            async run(token) {
                const editor = await openEditor(token);
                await click(editor, '[data-action="openTimeline"]', "the timeline");
                await waitForElement("#visage-media-timeline", "the timeline");
                await checkWindow("timeline", "#visage-media-timeline");
            },
        },
        {
            name: "Attribute picker: an attribute condition",
            async run(token) {
                const editor = await editorInAutomation(token);
                await click(editor, '[data-action="openAttributePicker"]', "the attribute picker");
                await waitForElement("#visage-attribute-picker", "the attribute picker");
                await checkWindow("picker-attribute", "#visage-attribute-picker");
            },
        },
        {
            name: "Attribute picker: a status condition's test",
            async run(token) {
                const editor = await editorInAutomation(token);
                await click(editor, '[data-action="openEffectTestPicker"]', "the Status Effect test picker");
                await waitForElement("#visage-attribute-picker", "the attribute picker");
                await checkWindow("picker-status-test", "#visage-attribute-picker");
            },
        },
        {
            name: "Library: global",
            async run() {
                await openGallery({});
                await checkWindow("library-global", "#visage-gallery");
            },
        },
        {
            name: "Library: local, for the token's actor",
            async run(token) {
                await openGallery({ actorId: token.actor.id, tokenId: token.id, sceneId: token.document.parent.id });
                await checkWindow("library-local", "#visage-gallery");
            },
        },
        {
            name: "Library: token manager",
            async run() {
                const gallery = await openGallery({});
                await click(gallery, '[data-action="toggleTokenPanel"]', "the token manager");
                await checkWindow("library-tokens", "#visage-gallery");
            },
        },
        {
            name: "Library: recycle bin",
            async run() {
                const gallery = await openGallery({});
                await click(gallery, '[data-action="toggleBin"][data-mode="bin"]', "the recycle bin");
                await checkWindow("library-bin", "#visage-gallery");
            },
        },
        {
            name: "Selector HUD",
            async run(token) {
                await kit.applyVisage(token, LOCAL_ID);
                const selector = await openSelector(token);
                await checkWindow("selector", `#${selector.id}`);
            },
        },
        {
            name: "Module settings",
            async run() {
                await openSettings();
                await checkWindow("settings", "#settings-config");
            },
        },
        {
            name: "Sample importer",
            async run() {
                await openSamples();
                await checkWindow("samples", "#visage-samples");
            },
        },
    ];

    const passLabel = (pass) => (pass ? ` (${pass.language}, font ${pass.font}${pass.rtl ? ", right to left" : ""})` : "");

    const suite = {
        needsCanvas: true,
        tests: CHECKS,
        beforeAll: fixtures.beforeAll,
        async beforeEach(check, context) {
            timing = { name: check.name };
            mark("started");
            const token = await fixtures.beforeEach(check, context);
            mark("ready");
            return token;
        },
        async afterEach(token, context) {
            mark("cleanup");
            await closeWindows();
            await fixtures.afterEach(token, context);
            await logTiming();
        },
        async afterAll(context) {
            await closeWindows();
            await fixtures.afterAll(context);
        },
    };

    globalThis.VisageLayoutSuite = {
        title: "Layout",
        tests: CHECKS.map((check) => check.name),
        async run({ only = "", pass = null } = {}) {
            // A world opens paused, and the pause banner sits across the middle of the screen,
            // over any window there. Only this client is unpaused (nothing is broadcast), and each
            // pass reloads the page, so the world itself is left as it was.
            if (game.paused) game.togglePause(false);
            const report = await kit.runSuite(suite, { only });
            return { ...report, title: `Layout${passLabel(pass)}` };
        },
    };

    // The automated runner sets this flag before injecting the file and calls run() itself.
    if (!globalThis.VISAGE_TEST_RUNNER) globalThis.VisageLayoutSuite.run().then((report) => kit.printReport("Layout", report));
})();
