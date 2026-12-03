import { VisageUtilities } from "../utils/visage-utilities.js";

/**
 * How many frames of an animation are sampled when measuring it, spread evenly across its length.
 * An animation's visible edge moves as it plays (an aura pulsing outwards), so one frame isn't
 * enough: each pixel is taken at its strongest across the sampled frames.
 */
const SAMPLE_FRAMES = 8;

/**
 * The longest side, in pixels, of the copy the art is drawn into for measuring. The measurement
 * only needs to be accurate to about a percent of the frame, so a small copy keeps the decode and
 * the pixel scan fast.
 */
const SAMPLE_SIZE = 128;

/**
 * The alpha (0 to 255) a pixel needs before it counts as visible. Video compression leaves faint
 * noise in areas meant to be fully transparent, which would otherwise read as the edge of the art.
 */
const ALPHA_THRESHOLD = 8;

/**
 * The share of the art's visible weight that lies inside its measured edge. Each pixel is weighted
 * by the square of its opacity, so solid parts count far more than faint ones. The furthest
 * visible pixel is not used as the edge, because art is often surrounded by faint haze, a soft
 * glow or a few stray specks that the eye doesn't read as part of its shape, and any one of them
 * would push the edge outwards; squaring keeps a wide, faint haze from doing the same. With this
 * share, a solid disc measures at 97.5% of its true edge and a ring just inside its outer edge.
 */
const VISIBLE_SHARE = 0.95;

/** How long measuring one file may take before it is abandoned and treated as unmeasurable. */
const MEASURE_TIMEOUT_MS = 8000;

/** The offset basis and prime of the 32-bit FNV-1a hash (see _hashIndex). */
const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/**
 * Picks and measures the art of effects sized by radius.
 *
 * **Picking.** A Sequencer database path can name a whole group of files, of which one is played.
 * For an effect sized by radius, Visage picks the file itself and stores it on the applied layer,
 * so every client, every restore and every refresh of the layer draws the same file. The pick is
 * deterministic: it is made from a hash of the token, the Visage and the effect, so the same token
 * always gets the same file for the same effect (even after the layer is removed and applied
 * again), while different tokens still get different files from the group.
 *
 * **Measuring.** Sequencer sizes an effect by its whole frame, but most art doesn't reach the edge
 * of its frame (an aura's glow, or a ring drawn at half the frame's width). Measuring finds the
 * edge of the art (see VISIBLE_SHARE) as a fraction of the half-frame, so the frame can be scaled
 * up until that edge sits on the radius. Each file is measured once per session and the result is
 * cached, as decoding an animation takes a moment.
 */
export class VisageArtFit {
    /** Measurements by file: a promise of the fill, or of null when the file can't be measured. */
    static _measurements = new Map();

    /** Finished measurements by file, for reading without waiting (see peek). */
    static _results = new Map();

    /**
     * The seed a file is picked with: the token, the Visage and the effect it belongs to.
     * @param {string} tokenId
     * @param {string} visageId
     * @param {string} effectId
     * @returns {string}
     */
    static seed(tokenId, visageId, effectId) {
        return `${tokenId ?? ""}|${visageId ?? ""}|${effectId ?? ""}`;
    }

    /**
     * Whether a path is a file pattern (a wildcard such as `folder/aura-*.webm`). Sequencer picks
     * the file for a pattern itself, so Visage can't know which file will play and can't measure it.
     * @param {string} path
     * @returns {boolean}
     */
    static isFilePattern(path) {
        if (!path?.includes("/")) return false;
        const clean = VisageUtilities.cleanPath(path);
        return clean.includes("*") || clean.includes("?");
    }

    /**
     * The files an effect's path can play, sorted so every client lists them in the same order: the
     * file itself for a file path, every file under it for a Sequencer database path, and none for
     * a file pattern or a database path that doesn't exist.
     * @param {string} path
     * @returns {string[]}
     */
    static candidates(path) {
        if (!path || typeof path !== "string") return [];
        if (path.includes("/")) return this.isFilePattern(path) ? [] : [path];
        if (!VisageUtilities.hasSequencer || !Sequencer.Database.entryExists(path)) return [];

        const files = Sequencer.Database.getAllFileEntries(path);
        if (!Array.isArray(files)) return [];
        return [...new Set(files.filter((file) => typeof file === "string"))].sort();
    }

    /**
     * The file an effect plays for a seed (see seed), or null when its path names no file Visage can
     * pick (see candidates).
     * @param {string} path
     * @param {string} seed
     * @returns {string|null}
     */
    static pickFile(path, seed) {
        const files = this.candidates(path);
        if (files.length === 0) return null;
        return files[this._hashIndex(seed, files.length)];
    }

    /**
     * How far out a file's art reaches: the distance from the centre to its edge (the circle
     * holding VISIBLE_SHARE of its visible weight), as a fraction of half the frame (1 is the
     * frame's edge, 0.5 halfway). Width and height are measured separately, because a non-square
     * frame is drawn square when it is sized by radius. Art that fills the frame's corners can
     * measure above 1.
     *
     * Resolves to null when the file can't be measured (it can't be loaded or read, nothing in it
     * is visible, or measuring took too long). The result is cached by file for the session.
     * @param {string} file
     * @returns {Promise<number|null>}
     */
    static measure(file) {
        if (!this._measurements.has(file)) {
            const measuring = this._measureWithin(file).then((fill) => {
                this._results.set(file, fill);
                return fill;
            });
            this._measurements.set(file, measuring);
        }
        return this._measurements.get(file);
    }

    /**
     * A file's finished measurement, without waiting for it.
     * @param {string} file
     * @returns {{measured: boolean, fill: number|null}}
     */
    static peek(file) {
        if (!this._results.has(file)) return { measured: false, fill: null };
        return { measured: true, fill: this._results.get(file) };
    }

    /**
     * Forgets a file's measurement, so the next request measures it again (for art that has been
     * replaced on the server since it was measured).
     * @param {string} file
     */
    static forget(file) {
        this._measurements.delete(file);
        this._results.delete(file);
    }

    // ==========================================
    // MEASURING
    // ==========================================

    /** @private */
    static async _measureWithin(file) {
        let timer;
        const timeout = new Promise((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`took longer than ${MEASURE_TIMEOUT_MS} ms`)), MEASURE_TIMEOUT_MS);
        });
        try {
            const fill = await Promise.race([this._measureFile(file), timeout]);
            return fill > 0 ? fill : null;
        } catch (err) {
            console.warn(`Visage | Couldn't measure the art in "${file}": ${err?.message ?? err}`);
            return null;
        } finally {
            clearTimeout(timer);
        }
    }

    /** @private */
    static _measureFile(file) {
        return VisageUtilities.isVideo(file) ? this._measureVideo(file) : this._measureImage(file);
    }

    /**
     * Measures a still image: it is drawn once.
     * @private
     */
    static async _measureImage(file) {
        const image = new Image();
        image.crossOrigin = "anonymous";
        image.src = file;
        await image.decode();

        const sampler = this._sampler(image.naturalWidth, image.naturalHeight);
        sampler.add(image);
        return sampler.edge();
    }

    /**
     * Measures an animation: it is drawn at several points across its length (see SAMPLE_FRAMES),
     * with each pixel taken at its strongest across them. A video whose length isn't known (some
     * files don't record it) is measured from its first frame only.
     * @private
     */
    static async _measureVideo(file) {
        const video = document.createElement("video");
        video.crossOrigin = "anonymous";
        video.muted = true;
        video.preload = "auto";
        video.playsInline = true;
        video.src = file;

        try {
            await this._nextEvent(video, "loadeddata");
            const sampler = this._sampler(video.videoWidth, video.videoHeight);
            const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
            if (duration === 0) {
                sampler.add(video);
                return sampler.edge();
            }

            for (let frame = 0; frame < SAMPLE_FRAMES; frame++) {
                video.currentTime = ((frame + 0.5) / SAMPLE_FRAMES) * duration;
                await this._nextEvent(video, "seeked");
                sampler.add(video);
            }
            return sampler.edge();
        } finally {
            // Releases the decoder and the file
            video.removeAttribute("src");
            video.load();
        }
    }

    /**
     * Waits for an element's next event of a type, failing if the element reports an error first.
     * @private
     */
    static _nextEvent(element, type) {
        return new Promise((resolve, reject) => {
            const done = (callback) => (event) => {
                element.removeEventListener(type, onEvent);
                element.removeEventListener("error", onError);
                callback(event);
            };
            const onEvent = done(resolve);
            const onError = done(() => reject(new Error("the file couldn't be loaded")));
            element.addEventListener(type, onEvent);
            element.addEventListener("error", onError);
        });
    }

    /**
     * A small canvas the art is drawn into. add(source) draws one frame and keeps each pixel's
     * strongest opacity so far; edge() then gives how far out the art reaches (see measure).
     * @param {number} width - The art's own width in pixels.
     * @param {number} height - The art's own height in pixels.
     * @private
     */
    static _sampler(width, height) {
        if (!(width > 0) || !(height > 0)) throw new Error("the file has no size");
        const ratio = Math.min(1, SAMPLE_SIZE / Math.max(width, height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(width * ratio));
        canvas.height = Math.max(1, Math.round(height * ratio));
        const context = canvas.getContext("2d", { willReadFrequently: true });
        const strongest = new Uint8ClampedArray(canvas.width * canvas.height);

        return {
            add: (source) => {
                context.clearRect(0, 0, canvas.width, canvas.height);
                context.drawImage(source, 0, 0, canvas.width, canvas.height);
                // Throws for art from another server that doesn't allow it to be read, which is
                // reported as unmeasurable
                const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
                for (let i = 0; i < strongest.length; i++) strongest[i] = Math.max(strongest[i], data[i * 4 + 3]);
            },
            edge: () => this._edgeOf(strongest, canvas.width, canvas.height),
        };
    }

    /**
     * The distance from the centre within which VISIBLE_SHARE of the art's visible weight lies,
     * with the horizontal distance measured in half-widths and the vertical in half-heights. Each
     * pixel is taken at its centre and weighted by the square of its opacity (see VISIBLE_SHARE);
     * pixels at or below ALPHA_THRESHOLD are left out as compression noise. 0 when nothing is
     * visible.
     * @param {Uint8ClampedArray} alpha - One opacity (0 to 255) per pixel.
     * @param {number} width
     * @param {number} height
     * @returns {number}
     * @private
     */
    static _edgeOf(alpha, width, height) {
        const pixels = this._visiblePixels(alpha, width, height).sort((a, b) => a.distance - b.distance);
        const total = pixels.reduce((sum, pixel) => sum + pixel.weight, 0);
        if (total === 0) return 0;

        let inside = 0;
        for (const pixel of pixels) {
            inside += pixel.weight;
            if (inside >= total * VISIBLE_SHARE) return pixel.distance;
        }
        return pixels.at(-1).distance;
    }

    /**
     * The visible pixels, each with its distance from the centre (as for _edgeOf) and its weight
     * (its opacity, from 0 to 1, squared).
     * @returns {{distance: number, weight: number}[]}
     * @private
     */
    static _visiblePixels(alpha, width, height) {
        const halfWidth = width / 2;
        const halfHeight = height / 2;
        const pixels = [];

        for (let y = 0; y < height; y++) {
            const dy = (y + 0.5 - halfHeight) / halfHeight;
            for (let x = 0; x < width; x++) {
                const opacity = alpha[y * width + x];
                if (opacity <= ALPHA_THRESHOLD) continue;
                const dx = (x + 0.5 - halfWidth) / halfWidth;
                pixels.push({ distance: Math.hypot(dx, dy), weight: (opacity / 255) ** 2 });
            }
        }
        return pixels;
    }

    /**
     * An index from 0 to length - 1 chosen by a seed: the 32-bit FNV-1a hash of the seed, modulo
     * the length. It only needs to spread seeds across the files and give every client the same
     * answer; it isn't meant to be unpredictable.
     * @private
     */
    static _hashIndex(seed, length) {
        let hash = FNV_OFFSET_BASIS;
        for (let i = 0; i < seed.length; i++) {
            hash ^= seed.charCodeAt(i);
            hash = Math.imul(hash, FNV_PRIME) >>> 0;
        }
        return hash % length;
    }
}
