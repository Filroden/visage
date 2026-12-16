/**
 * @file Handles the integration with the Foundry VTT Token HUD.
 * Injects the Visage control button into the standard Token HUD and opens the Selector beside it.
 * Opening, toggling and permissions live in `VisageSelector.open`, which other modules reach through the API.
 * @module visage
 */

import { VisageSelector } from "./visage-selector.js";

/**
 * Hook handler for `renderTokenHUD`.
 * Injects the Visage control button into the left column of the HUD and binds the click listener.
 * @param {TokenHUD} app - The TokenHUD application instance.
 * @param {HTMLElement} html - The HTML element of the HUD.
 * @param {Object} data - The data context used to render the HUD.
 */
export async function handleTokenHUD(app, html, _data) {
    // 1. Prevention & Permissions
    // Avoid duplicate buttons if the hook fires multiple times (which can happen during rapid updates).
    if (html.querySelector(".visage-button")) return;

    const token = app.object;
    // The same rule the API uses. A token without an actor still gets the button, which explains why it can't open.
    if (!VisageSelector.isPermitted(token?.document)) return;

    // 2. Render Button
    const isOrphan = !token.actor;
    const title = isOrphan ? game.i18n.localize("VISAGE.Warnings.OrphanedToken") : game.i18n.localize("VISAGE.Title");

    const buttonHtml = `
        <div class="control-icon visage-button" title="${title}">
            <img src="modules/visage/icons/domino_mask.svg" alt="${title}" class="visage-icon">
        </div>
    `;

    // Inject into the left column (standard location for combat/attribute controls)
    const colLeft = html.querySelector(".col.left");
    if (!colLeft) return;

    colLeft.insertAdjacentHTML("beforeend", buttonHtml);
    const button = colLeft.querySelector(".visage-button");

    // 3. Bind Event Listeners
    button?.addEventListener("click", () => {
        VisageSelector.open(token, { position: positionBesideHud(button) });
    });
}

/**
 * Places the Selector beside the token HUD. When it opens to the right, it clears the HUD's right
 * column rather than the button, so it doesn't cover the HUD.
 * @param {HTMLElement} button - The Visage button in the HUD's left column.
 * @returns {{left?: number, right?: number, top?: number, bottom?: number}}
 */
function positionBesideHud(button) {
    const buttonRect = button.getBoundingClientRect();
    const hudElement = document.getElementById("token-hud");
    const rightCol = hudElement?.querySelector(".col.right");
    const farRight = (rightCol ?? hudElement)?.getBoundingClientRect().right ?? buttonRect.right;
    return VisageSelector.positionBeside(buttonRect, farRight);
}
