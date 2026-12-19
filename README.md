# Visage

![Latest Version](https://img.shields.io/badge/Version-6.0.0-blue)
![Foundry Version](https://img.shields.io/badge/Foundry_VTT-v14-orange)
![License](https://img.shields.io/badge/License-MIT-yellow)
![System Agnostic](https://img.shields.io/badge/System-Agnostic-green)
![RTL Support](https://img.shields.io/badge/RTL-Supported-green)
![Download Count](https://img.shields.io/github/downloads/Filroden/visage/visage.zip)
![Download Count](https://img.shields.io/github/downloads/Filroden/visage/latest/visage.zip)
![Last Commit](https://img.shields.io/github/last-commit/Filroden/visage)
![Issues](https://img.shields.io/github/issues/Filroden/visage)

## Welcome to Visage

**Visage is the ultimate non-destructive token appearance module with an optional automation engine.** It gives your tokens an "infinite wardrobe," allowing GMs and players to instantly transform characters with "Identities" and stackable "Overlays." By treating token art as a dynamic, persistent narrative tool, Visage brings your game's evolving story directly onto the canvas.

Please install the correct version of the module:

- **v4.x is compatible with v13 of FoundryVTT:** This version is no longer maintained. Its last release, v4.6.3, remains available to install for v13.
- **v5.x is compatible with v14 of FoundryVTT.**

![Visage](https://raw.githubusercontent.com/wiki/Filroden/visage/images/apply_visages.gif)

### The Brass Tacks

In mechanical terms, **Visage is a robust token property manager**. Instead of manually opening the Token Configuration window during a game to change a token's image, size, disposition, dynamic ring, or light source, you save those settings into a package called a "Visage". And with the *Sequencer* module installed, you can also add visual and audio effects to your Visages.

You can then apply, stack, and remove these property overrides instantly via a slick UI or automatically via the built-in background Watcher. Because Visage caches the token's original database values, you can layer incredibly complex combinations of visual changes and Sequencer effects, knowing you can safely revert to the base token with a single click.

### The Core Philosophy: Non-Destructive Layering

Visage works by taking a "snapshot" of your token's true base form. You can then apply Visages on top of it in two ways:

- **Identities:** This places the Visage underneath the stack of Overlay Visages, making it ideal for establishing a new Identity. Perfect for Wild Shape, Polymorph, disguises, illusions or alternate outfits or poses.
- **Overlays:** Layers the Visage on top of the active Identity (or base token) where it can combine with other Overlay Visages. Perfect for adding a sneak effect, status conditions, magical auras, or flying animations.

Because Visage is non-destructive, you can stack as many overlays as you want. When the spell ends or the disguise is dropped, simply click "Revert," and your token instantly returns to its original state.

### Why use Visage? (The Infinite Wardrobe)

While other modules focus on transient animations (a sword swinging or a fireball flying), Visage focuses on **persistent visual states**. If you have the token art, Visage gives you the power to automate the narrative:

- **Costumes, Disguises and Illusions:** Your Rogue doesn't just have one token. They have their standard gear, a stolen city guard uniform for infiltration, and a noble's outfit for the royal gala.
- **Poses & Stances:** A boss monster starts as a "dormant" stone statue. When combat begins, they swap to a "combat-ready" pose with weapons drawn. When their HP drops below 50%, they instantly transform into a bloodied feral form.
- **Health & Conditions:** Tokens dynamically reflect the brutality of combat. Apply battered, bruised, or bloody textures as a character takes damage, or add a sickly green hue when poisoned.
- **Lycanthropy & Shapeshifting:** Druids can seamlessly shift between animal forms, completely changing their token image and size on the canvas while keeping their character sheet intact.

### Key Features

- **The Automation Engine:** Stop manually applying effects! Configure Visage to listen in the background and automatically apply visuals when conditions are met. Trigger Visages based on:
  - **Attributes:** e.g., Apply a bloody portrait when HP drops below 50%. Built with a  searchable Attribute Picker that works with any game system.
  - **Status Effects:** e.g., Apply a glowing forcefield when the "Mage Armour" effect is present, or test a value on the effect too, such as only while its level is at least 3.
  - **Game Events:** React to Scene Darkness, Global Illumination, elevation changes, Region entry/exit, Combat states or even the token being targeted.
- **Integrated Media Pipeline:** Visage seamlessly hooks into the **[Sequencer](https://foundryvtt.com/packages/sequencer)** and **[Token Magic FX](https://foundryvtt.com/packages/tokenmagic)** modules. Bind images, particle animations, looping sound effects, and WebGL shaders to your Visages with pinpoint cardinal alignment, offsets, and colour tinting. Size an effect by a radius on the scene, even one read from the status effect that triggered it, for auras that match the rules. While the Visage stays applied, the aura grows or shrinks with that value. When the Visage is removed, the audio, visuals, and filters clean themselves up automatically.
- **Dynamic Token Ring Support:** Fully supports Foundry's Dynamic Token Rings. Override subject textures, background colours, and toggle ring effects (Pulse, Wave, Invisibility) on the fly, or remove the token's own ring (or light) entirely.
- **Global & Local Libraries:** GMs can build a "Global Library" of universal effects to use across the world. Set some of these Visages to "public" and they become visible for players to use. Players have a "Local Library" tied to their specific character sheet for their personal transformations. GMs can create local Visages for players and set them to "locked" (cannot be edited by the player) or "hidden" (cannot be seen by the player unless applied by the GM to their token).
- **Quick Visages:** Define a default image folder in your game settings to unlock the **Quick Visage** feature. The Selector HUD will automatically display any images from that folder (and its sub-folders) that match the token's name, allowing you to create a new Identity from a selected image and apply it immediately.

### The Interface

Visage was built with User Experience in mind, offering three distinct tools:

1. **The Visage Library:** The central hub for browsing, filtering, and organising Visages. GMs manage the world's "Global Library," while players manage their personal "Local Library."

   ![Visage Local Library](https://raw.githubusercontent.com/wiki/Filroden/visage/images/local_library.png)

2. **The Visage Editor:** A powerful workstation to build Visages. A Layers list shows everything the Visage contains, a live preview stage shows the token's appearance and effects before you ever save or apply them, and the settings of the selected layer sit alongside. Automation rules are written as plain sentences in their own view.

   ![Visage Global Editor](https://raw.githubusercontent.com/wiki/Filroden/visage/images/global_editor.png)

3. **The Selector HUD:** A transient quick-menu that appears next to a token on the canvas. It allows players to quickly swap their active Visages, toggle visibility, reorder their active stack via drag-and-drop and create **Quick Visages**. The HUD includes a **Pin toggle**, allowing you to switch it from a floating panel to a standard, resizable window.

   ![Visage Selector HUD](https://raw.githubusercontent.com/wiki/Filroden/visage/images/visage_selector_hud.png)

> **Note:** The UI colour theme shows whether you have a Global or Local Library or Visage Editor open. Global libraries and editors are shown in blue; local libraries and editors are shown in gold.

### Compatibility and Interaction with Other Modules

Visage is built with a "Dynamic Pass-Through" architecture, meaning it plays nicely with other modules that alter the same appearance properties of the token as Visage (e.g., size, scale, or lighting).

However, Visage acts as the ultimate visual authority for the properties it controls. If a conflict occurs, active Visages always win.

- **If an active Visage controls a property:** (e.g., a "Giant" mask changes the token size to 3). If another module tries to shrink the token, the token will visually remain at width 3. The new size is safely saved in the background, but the Visage mask takes visual priority. When the Visage is removed, the token will correctly reveal its new, shrunken size.

- **If an active Visage ignores a property:** (e.g., a "Ghost" mask that only changes opacity). If another module changes the token's size, Visage will let that size change pass through to the canvas while keeping the token transparent.

If a token's appearance does not update the way you would expect when a spell or macro is used, check if an active Visage is suppressing the change. Simply remove or toggle the visibility of the Visage to reveal the token's true base state.

## Documentation and How-To Guides

Visage is a powerful tool with a lot of depth. For full tutorials, macro API documentation, and setup guides, **[please visit the Visage Wiki](https://github.com/Filroden/visage/wiki)**.

## Troubleshooting and Bug Reports

If you encounter an issue, please use the **Export Diagnostic Log** button located in the Visage module settings. This will download a JSON file containing your environment details and token state, which you can attach to your bug report to help me fix it faster.

## Recommended Modules

To get the absolute most out of Visage, I highly recommend installing the following modules:

- **[Sequencer](https://foundryvtt.com/packages/sequencer)**: Required if you wish to attach visual or audio effects to a Visage.
- **[Token Magic FX](https://foundryvtt.com/packages/tokenmagic)**: Allows you to attach advanced WebGL filters and shader presets to your Visages.
- **[JB2A - Jules & Ben's Animated Assets](https://foundryvtt.com/packages/JB2A_DnD5e)**: Provides a massive library of visual assets pre-registered into the Sequencer Database.
- **[PSFX - Peri's Sound Effects](https://foundryvtt.com/packages/psfx)**: The audio equivalent to JB2A. Amazing sound effects perfectly formatted for VTT use.
- **[FA Nexus](https://foundryvtt.com/packages/fa-nexus)**: An in-game asset browser for Forgotten Adventures' extensive top-down token library.
- **[Tokenizer 2](https://foundryvtt.com/packages/tokenizer-2)**: Make token images and portraits (with frames, masks and Dynamic Ring support) straight from the Visage Editor. The saved images go into the Visage automatically.

## Translations

Currently, this module officially supports English and French.

I rely on community contributions to support other languages. If you are a native speaker and would like to translate the module or verify an existing draft, I would love your help. You can find baseline language files for many languages in the main branch in the `languages` folder. Once a language is fully verified by a native speaker, I will include it in the next official release.

## Licence

Software and associated documentation files in this repository are covered by an [MIT Licence](LICENSE.md).

Visage also includes the following third-party icons and fonts. Each is kept in its own folder together with its licence, and that licence covers every file in the folder.

| Dependency | Folder | Licence file | Licence |
| :--- | :--- | :--- | :--- |
| [Google Material Design icons](https://fonts.google.com/icons) (the interface icons) | [`icons/`](icons/) | [`icons-licence.md`](icons/icons-licence.md) | Apache 2.0 |
| [Atkinson Hyperlegible](https://github.com/googlefonts/atkinson-hyperlegible) (the interface font; Latin and Latin Extended, weights 400 and 700, upright and italic) | [`fonts/atkinson-hyperlegible/`](fonts/atkinson-hyperlegible/) | [`OFL.txt`](fonts/atkinson-hyperlegible/OFL.txt) | SIL Open Font License 1.1 |
| [Sora](https://github.com/sora-xor/sora-font) (titles; Latin and Latin Extended, weights 400, 600 and 700) | [`fonts/sora/`](fonts/sora/) | [`OFL.txt`](fonts/sora/OFL.txt) | SIL Open Font License 1.1 |
| [Barlow Semi Condensed](https://github.com/jpt/barlow) (values and readouts; Latin and Latin Extended, weights 400, 500, 600 and 700, italic in 400 and 700) | [`fonts/barlow-semi-condensed/`](fonts/barlow-semi-condensed/) | [`OFL.txt`](fonts/barlow-semi-condensed/OFL.txt) | SIL Open Font License 1.1 |
