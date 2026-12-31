/**
 * Pure ESM parser and builder for the AI Calling website widget snippet.
 * Safe to run in both browser ES modules and `node --test`.
 */

const WIDGET_SCRIPT_PATH_SUFFIX = "/widget/v1/widget.js";
const DATA_ATTR_NAME_RE = /^data-[a-z0-9._-]+$/;
const NGROK_FREE_SUFFIXES = [".ngrok-free.dev", ".ngrok-free.app"];

/**
 * Check whether a hostname belongs to a free ngrok tunnel domain.
 *
 * @param {string} hostname Hostname without port or scheme.
 * @returns {boolean} True when the hostname ends with `.ngrok-free.dev` or `.ngrok-free.app`.
 */
export function isFreeNgrokHost(hostname) {
	if (typeof hostname !== "string" || !hostname) return false;
	const lower = hostname.toLowerCase();
	return NGROK_FREE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * Validate and parse an optional origin override (`http:` or `https:` origin only).
 *
 * @param {string} rawOrigin User-provided replacement origin string.
 * @returns {{ ok: true, origin: string, hostname: string } | { ok: false, error: string }} Validation result.
 */
function parseOriginOverride(rawOrigin) {
	let parsed;
	try {
		parsed = new URL(rawOrigin);
	} catch {
		return { ok: false, error: "The other address must start with http:// or https://." };
	}
	if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
		return { ok: false, error: "The other address must start with http:// or https://." };
	}
	return { ok: true, origin: parsed.origin, hostname: parsed.hostname };
}

/**
 * Parse a pasted MSuite website widget snippet using `DOMParser` without inserting it as HTML.
 * Accepts one `<script>` tag with an `http:`/`https:` `src` ending in `/widget/v1/widget.js`
 * and a non-empty `data-widget-key`, optionally replacing only the `src` origin.
 *
 * @param {unknown} rawSnippet Pasted HTML snippet text.
 * @param {unknown} [rawOriginOverride] Optional replacement origin (for example a local backend).
 * @param {{ DOMParser?: typeof DOMParser }} [options] Optional dependencies for non-browser tests.
 * @returns {{
 *   ok: true,
 *   src: string,
 *   codeOrigin: string,
 *   effectiveOrigin: string,
 *   dataAttributes: Array<[string, string]>,
 *   widgetKey: string,
 *   isNgrokCode: boolean,
 *   isNgrokEffective: boolean,
 * } | {
 *   ok: false,
 *   error: string,
 *   field: "code" | "origin",
 * }} Parsed widget descriptor or a clear validation error.
 * @throws {Error} When no `DOMParser` implementation is available.
 */
export function parseWidgetSnippet(rawSnippet, rawOriginOverride = "", options = {}) {
	if (typeof rawSnippet !== "string" || !rawSnippet.trim()) {
		return { ok: false, error: "Paste the widget code from MSuite first.", field: "code" };
	}

	const Parser = options.DOMParser || globalThis.DOMParser;
	if (typeof Parser !== "function") {
		throw new Error("DOMParser is required to parse the widget snippet.");
	}

	const doc = new Parser().parseFromString(rawSnippet, "text/html");
	const scripts = Array.from(doc.querySelectorAll("script"));
	if (scripts.length === 0) {
		return { ok: false, error: "No <script> tag was found in the pasted code.", field: "code" };
	}
	if (scripts.length > 1) {
		return {
			ok: false,
			error: `Paste only one <script> tag (found ${scripts.length}).`,
			field: "code",
		};
	}

	const scriptEl = scripts[0];
	const rawSrc = scriptEl.getAttribute("src");
	if (!rawSrc || !rawSrc.trim()) {
		const inlineText = (scriptEl.textContent || "").trim();
		return {
			ok: false,
			error: inlineText
				? 'Inline scripts are not allowed. Paste the <script src="..."> tag from MSuite.'
				: "The <script> tag is missing a src address.",
			field: "code",
		};
	}

	let srcUrl;
	try {
		srcUrl = new URL(rawSrc.trim());
	} catch {
		return { ok: false, error: "The script src must be a full http:// or https:// address.", field: "code" };
	}
	if ((srcUrl.protocol !== "http:" && srcUrl.protocol !== "https:") || !srcUrl.hostname) {
		return { ok: false, error: "The script src must start with http:// or https://.", field: "code" };
	}
	if (!srcUrl.pathname.endsWith(WIDGET_SCRIPT_PATH_SUFFIX)) {
		return {
			ok: false,
			error: `The script src path must end with ${WIDGET_SCRIPT_PATH_SUFFIX}.`,
			field: "code",
		};
	}

	const rawKey = scriptEl.getAttribute("data-widget-key");
	const widgetKey = typeof rawKey === "string" ? rawKey.trim() : "";
	if (!widgetKey) {
		return {
			ok: false,
			error: "The <script> tag must have a non-empty data-widget-key attribute.",
			field: "code",
		};
	}

	const attrMap = new Map();
	for (const attr of Array.from(scriptEl.attributes || [])) {
		const name = String(attr.name || "").toLowerCase();
		if (DATA_ATTR_NAME_RE.test(name) && !attrMap.has(name)) {
			attrMap.set(name, String(attr.value ?? ""));
		}
	}

	const trimmedOverride = typeof rawOriginOverride === "string" ? rawOriginOverride.trim() : "";
	let effectiveOrigin = srcUrl.origin;
	let effectiveHostname = srcUrl.hostname;
	if (trimmedOverride) {
		const override = parseOriginOverride(trimmedOverride);
		if (!override.ok) {
			return { ok: false, error: override.error, field: "origin" };
		}
		effectiveOrigin = override.origin;
		effectiveHostname = override.hostname;
	}

	const finalSrc = `${effectiveOrigin}${srcUrl.pathname}${srcUrl.search}${srcUrl.hash}`;
	return {
		ok: true,
		src: finalSrc,
		codeOrigin: srcUrl.origin,
		effectiveOrigin,
		dataAttributes: Array.from(attrMap.entries()),
		widgetKey,
		isNgrokCode: isFreeNgrokHost(srcUrl.hostname),
		isNgrokEffective: isFreeNgrokHost(effectiveHostname),
	};
}

/**
 * Create a new `<script>` element containing only `src` and the parsed `data-*` attributes.
 *
 * @param {{ createElement: (tag: string) => HTMLScriptElement }} doc Document factory.
 * @param {{ src: string, dataAttributes: Array<[string, string]> }} parsed Result from `parseWidgetSnippet`.
 * @returns {HTMLScriptElement} Newly created script element ready to append.
 */
export function buildWidgetScriptElement(doc, parsed) {
	const script = doc.createElement("script");
	script.src = parsed.src;
	for (const [name, value] of parsed.dataAttributes) {
		if (DATA_ATTR_NAME_RE.test(name)) {
			script.setAttribute(name, value);
		}
	}
	return script;
}
