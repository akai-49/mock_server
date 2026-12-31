/**
 * The Website widget page: save, parse, and run the AI Calling widget snippet safely.
 */
import { initShell } from "./shell.js";
import { buildWidgetScriptElement, parseWidgetSnippet } from "./widget-snippet.js";

const STORAGE_SCRIPT_KEY = "ai_calling_widget_script";
const STORAGE_ORIGIN_KEY = "ai_calling_widget_origin";
const COPY_RESET_MS = 1500;

const $ = (id) => document.getElementById(id);

let hasInjectedWidget = false;
let copyTimer = null;

/**
 * Read a key from `localStorage`, returning an empty string if storage is blocked.
 *
 * @param {string} key Storage key.
 * @returns {string} Stored string or empty string.
 */
function readStorage(key) {
	try {
		return localStorage.getItem(key) || "";
	} catch {
		return "";
	}
}

/**
 * Write or remove a key in `localStorage`, ignoring storage errors in restricted browsers.
 *
 * @param {string} key Storage key.
 * @param {string} value Value to save; empty string removes the key.
 */
function writeStorage(key, value) {
	try {
		if (value) localStorage.setItem(key, value);
		else localStorage.removeItem(key);
	} catch {
		// storage is blocked: the choice lasts until the page closes
	}
}

/**
 * Copy text to the clipboard with a fallback for non-HTTPS local pages.
 *
 * @param {string} text Text to copy.
 * @returns {Promise<void>}
 */
async function copyText(text) {
	if (navigator.clipboard?.writeText) {
		await navigator.clipboard.writeText(text);
		return;
	}
	const temp = document.createElement("textarea");
	temp.value = text;
	temp.style.position = "fixed";
	temp.style.opacity = "0";
	document.body.appendChild(temp);
	temp.select();
	document.execCommand("copy");
	document.body.removeChild(temp);
}

/**
 * Show feedback under the widget form and mark any invalid input.
 *
 * @param {string} text Message text; empty clears the message.
 * @param {"error"|"success"|""} [type] Feedback style.
 * @param {"code"|"origin"|""} [invalidField] Which field to mark invalid.
 */
function setNews(text, type = "", invalidField = "") {
	$("news").textContent = text;
	$("news").dataset.type = type;
	$("widget-code").setAttribute("aria-invalid", String(invalidField === "code"));
	$("script-origin").setAttribute("aria-invalid", String(invalidField === "origin"));
	if (invalidField === "code") $("widget-code").focus();
	else if (invalidField === "origin") $("script-origin").focus();
}

/**
 * Update the Status facts panel on the right side of the page.
 *
 * @param {string} status Human-readable widget state.
 * @param {string} [origin] Effective script origin.
 * @param {string} [widgetKey] Active widget key.
 */
function setStatusFacts(status, origin = "—", widgetKey = "—") {
	$("widget-status").textContent = status;
	$("widget-host").textContent = origin;
	$("widget-key").textContent = widgetKey;
}

/**
 * Show or hide the free ngrok warning before a script runs.
 *
 * @param {ReturnType<typeof parseWidgetSnippet>|null} parsed Parsed snippet result.
 */
function updateNgrokWarning(parsed) {
	const box = $("ngrok-warning");
	if (parsed && parsed.ok && parsed.isNgrokEffective) {
		box.textContent =
			"A free ngrok address sends browsers a warning page instead of the script, so the widget button does not appear. " +
			"The \"Load the script from another address\" field above helps you load it from another host, such as the AI calling backend on this computer.";
		box.className = "hint bad";
		box.hidden = false;
		return;
	}
	if (parsed && parsed.ok && parsed.isNgrokCode && !parsed.isNgrokEffective) {
		box.textContent = `The pasted code uses a free ngrok address, which sends browsers a warning page. Loading from ${parsed.effectiveOrigin} instead.`;
		box.className = "hint";
		box.hidden = false;
		return;
	}
	box.textContent = "";
	box.hidden = true;
}

/**
 * Check the current form inputs and refresh the ngrok warning before running.
 */
function previewNgrokWarning() {
	const rawCode = $("widget-code").value;
	if (!rawCode.trim()) {
		updateNgrokWarning(null);
		return;
	}
	updateNgrokWarning(parseWidgetSnippet(rawCode, $("script-origin").value));
}

/**
 * Create and append the parsed widget `<script>` element and report load or error state.
 *
 * @param {Extract<ReturnType<typeof parseWidgetSnippet>, { ok: true }>} parsed Validated widget config.
 */
function mountParsedWidget(parsed) {
	updateNgrokWarning(parsed);
	setStatusFacts("Loading…", parsed.effectiveOrigin, parsed.widgetKey);
	setNews(
		parsed.isNgrokEffective
			? "Loading the widget script. Note: a free ngrok address sends browsers a warning page, so the button may not appear."
			: "",
	);

	const scriptEl = buildWidgetScriptElement(document, parsed);
	scriptEl.addEventListener("load", () => {
		setStatusFacts("Loaded", parsed.effectiveOrigin, parsed.widgetKey);
		if (parsed.isNgrokEffective) {
			setNews(
				"The request finished, but a free ngrok address sends browsers a warning page instead of the script, so the button does not appear. Use \"Load the script from another address\" above.",
				"error",
			);
		} else {
			setNews("Widget script loaded.", "success");
		}
	});
	scriptEl.addEventListener("error", () => {
		setStatusFacts("Failed to load", parsed.effectiveOrigin, parsed.widgetKey);
		if (parsed.isNgrokEffective) {
			setNews(
				`Could not load the widget script from ${parsed.effectiveOrigin}. A free ngrok address sends browsers a warning page, so the button does not appear. Use "Load the script from another address" above.`,
				"error",
			);
		} else {
			setNews(
				`Could not load the widget script from ${parsed.effectiveOrigin}. Check the address and that the backend is running.`,
				"error",
			);
		}
	});

	hasInjectedWidget = true;
	document.body.appendChild(scriptEl);
}

/**
 * Validate the current inputs, save them in `localStorage`, and run or reload.
 *
 * @param {SubmitEvent} event Form submit event.
 */
function onApplySubmit(event) {
	event.preventDefault();
	const rawCode = $("widget-code").value;
	const rawOrigin = $("script-origin").value;
	const parsed = parseWidgetSnippet(rawCode, rawOrigin);
	if (!parsed.ok) {
		updateNgrokWarning(null);
		setNews(parsed.error, "error", parsed.field);
		return;
	}

	writeStorage(STORAGE_SCRIPT_KEY, rawCode.trim());
	writeStorage(STORAGE_ORIGIN_KEY, rawOrigin.trim());

	if (hasInjectedWidget) {
		window.location.reload();
		return;
	}
	mountParsedWidget(parsed);
}

/**
 * Remove the saved widget snippet and origin override, reloading if a widget already ran.
 */
function onRemoveClick() {
	writeStorage(STORAGE_SCRIPT_KEY, "");
	writeStorage(STORAGE_ORIGIN_KEY, "");
	$("widget-code").value = "";
	$("script-origin").value = "";
	updateNgrokWarning(null);

	if (hasInjectedWidget || document.querySelector("[data-voice-widget]")) {
		window.location.reload();
		return;
	}
	setStatusFacts("Not set");
	setNews("Widget removed.");
}

/**
 * Copy `location.origin` to the clipboard and briefly update the Copy button text.
 */
async function onCopyOriginClick() {
	const button = $("copy-origin");
	const origin = window.location.origin;
	try {
		await copyText(origin);
		button.textContent = "Copied";
		clearTimeout(copyTimer);
		copyTimer = setTimeout(() => {
			button.textContent = "Copy";
		}, COPY_RESET_MS);
	} catch {
		setNews(`Copy failed. Copy this address manually: ${origin}`, "error");
	}
}

/**
 * Initialize the Website widget page, restore any saved snippet, and wire form controls.
 */
function initWidgetPage() {
	initShell("widget");
	$("page-origin").value = window.location.origin;

	$("copy-origin").addEventListener("click", onCopyOriginClick);
	$("widget-form").addEventListener("submit", onApplySubmit);
	$("remove-widget").addEventListener("click", onRemoveClick);
	$("widget-code").addEventListener("input", previewNgrokWarning);
	$("script-origin").addEventListener("input", previewNgrokWarning);

	const savedCode = readStorage(STORAGE_SCRIPT_KEY);
	const savedOrigin = readStorage(STORAGE_ORIGIN_KEY);
	if (savedOrigin) $("script-origin").value = savedOrigin;
	if (savedCode) {
		$("widget-code").value = savedCode;
		const parsed = parseWidgetSnippet(savedCode, savedOrigin);
		if (!parsed.ok) {
			setStatusFacts("Invalid code");
			setNews(parsed.error, "error", parsed.field);
			return;
		}
		mountParsedWidget(parsed);
	}
}

initWidgetPage();
