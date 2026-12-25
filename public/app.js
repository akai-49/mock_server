import { initWebhookLab } from "./webhook-lab.js";
import { initAudienceLab } from "./audience-lab.js";
import { initPages, updatePixelStrip } from "./shell.js";

const SCRIPT_STORAGE_KEY = "meta_pixel_custom_script";
/** How long good news stays on screen. An error stays until the next action or page. */
const FEEDBACK_MS = 6000;
let feedbackTimer;

/** The groups on the Events page: a category of STANDARD_EVENTS and its title. */
export const EVENT_GROUPS = [["ecommerce", "Shop"], ["leads", "Leads and growth"], ["discovery", "Discovery"]];

export const STANDARD_EVENTS = [
	{
		name: "PageView",
		summary: "Basic website visit & page loading signal",
		category: "discovery",
		defaultCustomData: {},
	},
	{
		name: "ViewContent",
		summary: "Key product or article detail view",
		category: "ecommerce",
		defaultCustomData: { content_type: "product", content_ids: ["SKU-1001"], content_name: "Ultralight Runner", value: 129.99, currency: "USD" },
	},
	{
		name: "Search",
		summary: "Product or site catalog query execution",
		category: "discovery",
		defaultCustomData: { search_string: "running shoes", content_category: "Footwear" },
	},
	{
		name: "AddToCart",
		summary: "Items added to shopping basket",
		category: "ecommerce",
		defaultCustomData: { content_type: "product", content_ids: ["SKU-1001"], num_items: 1, value: 129.99, currency: "USD" },
	},
	{
		name: "AddToWishlist",
		summary: "Items saved for future consideration",
		category: "ecommerce",
		defaultCustomData: { content_type: "product", content_ids: ["SKU-1001"], value: 129.99, currency: "USD" },
	},
	{
		name: "InitiateCheckout",
		summary: "User started the checkout payment funnel",
		category: "ecommerce",
		defaultCustomData: { content_type: "product", content_ids: ["SKU-1001"], num_items: 1, value: 129.99, currency: "USD" },
	},
	{
		name: "AddPaymentInfo",
		summary: "Customer entered billing / credit card credentials",
		category: "ecommerce",
		defaultCustomData: { content_type: "product", content_ids: ["SKU-1001"], value: 129.99, currency: "USD" },
	},
	{
		name: "Purchase",
		summary: "Order successfully completed & paid",
		category: "ecommerce",
		defaultCustomData: { content_type: "product", content_ids: ["SKU-1001"], num_items: 1, value: 129.99, currency: "USD", order_id: "ORD-9842" },
	},
	{
		name: "Lead",
		summary: "Qualified prospect or contact form captured",
		category: "leads",
		defaultCustomData: { content_name: "Inquiry Form", value: 25.0, currency: "USD" },
	},
	{
		name: "CompleteRegistration",
		summary: "New account or profile registration verified",
		category: "leads",
		defaultCustomData: { content_name: "Member Signup", status: true, value: 0, currency: "USD" },
	},
	{
		name: "Contact",
		summary: "Inbound message or customer inquiry sent",
		category: "leads",
		defaultCustomData: { content_name: "Support Desk" },
	},
	{
		name: "CustomizeProduct",
		summary: "User configured custom attributes (color/size)",
		category: "ecommerce",
		defaultCustomData: { content_type: "product", content_ids: ["SKU-1001"] },
	},
	{
		name: "Donate",
		summary: "Non-profit or contribution transaction",
		category: "discovery",
		defaultCustomData: { value: 50.0, currency: "USD" },
	},
	{
		name: "FindLocation",
		summary: "Physical store or dealership lookup",
		category: "discovery",
		defaultCustomData: { search_string: "San Francisco Downtown" },
	},
	{
		name: "Schedule",
		summary: "Demo or consultation appointment booked",
		category: "leads",
		defaultCustomData: { content_name: "Strategy Session" },
	},
	{
		name: "StartTrial",
		summary: "Free software or service trial initiated",
		category: "leads",
		defaultCustomData: { value: 0, currency: "USD", predicted_ltv: 180.0 },
	},
	{
		name: "SubmitApplication",
		summary: "Credit, job, or partner application sent",
		category: "leads",
		defaultCustomData: { content_name: "Partner Application" },
	},
	{
		name: "Subscribe",
		summary: "Recurring subscription agreement started",
		category: "leads",
		defaultCustomData: { value: 29.0, currency: "USD", predicted_ltv: 348.0 },
	},
];

let detectedPixelId = null;
let eventCounter = 0;

const els = {
	pixelScriptInput: document.getElementById("cfg-pixel-script"),
	btnApplyScript: document.getElementById("btn-apply-script"),
	btnClearScript: document.getElementById("btn-clear-script"),
	btnSampleScript: document.getElementById("btn-sample-script"),
	scriptFeedback: document.getElementById("script-feedback"),
	pixelStatusPill: document.getElementById("pixel-status-pill"),
	fbpStatusPill: document.getElementById("fbp-status-pill"),
	fbcStatusPill: document.getElementById("fbc-status-pill"),
	logCountBadge: document.getElementById("log-count-badge"),
	eventsGrid: document.getElementById("standard-events-grid"),
	editorEventName: document.getElementById("editor-event-name"),
	editorEventKind: document.getElementById("editor-event-kind"),
	editorEventId: document.getElementById("editor-event-id"),
	editorCustomData: document.getElementById("editor-custom-data"),
	leadForm: document.getElementById("lead-test-form"),
	eventLog: document.getElementById("event-log"),
};

function getCookie(name) {
	const prefix = `${name}=`;
	for (const part of document.cookie.split(";")) {
		const trimmed = part.trim();
		if (trimmed.startsWith(prefix)) {
			return decodeURIComponent(trimmed.slice(prefix.length));
		}
	}
	return "";
}

function getFbcFromUrlOrCookie() {
	const cookieFbc = getCookie("_fbc");
	if (cookieFbc) return cookieFbc;
	const fbclid = new URLSearchParams(window.location.search).get("fbclid");
	if (fbclid) {
		return `fb.1.${Date.now()}.${fbclid}`;
	}
	return "";
}

/** Show the values of Meta's two cookies on the Pixel setup page. */
function refreshCookiePills() {
	els.fbpStatusPill.textContent = getCookie("_fbp") || "None";
	els.fbcStatusPill.textContent = getFbcFromUrlOrCookie() || "None";
}

/** @returns {boolean} Whether a Meta Pixel runs in this page. */
function isPixelRunning() {
	return typeof window.fbq === "function";
}

function generateEventId() {
	if (window.crypto?.randomUUID) {
		return window.crypto.randomUUID();
	}
	return `evt_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

function extractPixelId(codeText) {
	if (!codeText) return null;
	const initMatch = codeText.match(/fbq\s*\(\s*['"]init['"]\s*,\s*['"](\d+)['"]/i);
	if (initMatch) return initMatch[1];
	const trMatch = codeText.match(/[?&]id=(\d+)/i);
	if (trMatch) return trMatch[1];
	return null;
}

/**
 * Show whether a pixel runs: on the Pixel setup page and in the strip.
 *
 * @param {string|null} pixelId ID found in the pasted code, if any.
 */
function updatePixelStatus(pixelId = null) {
	const running = isPixelRunning();
	if (pixelId || !running) detectedPixelId = pixelId;
	els.pixelStatusPill.textContent = pixelId ? `Running, ID ${pixelId}` : running ? "Running" : "Not detected";
	updatePixelStrip(running);
}

function executeSnippet(snippet) {
	if (!snippet || !snippet.trim()) return false;
	const trimmed = snippet.trim();
	const id = extractPixelId(trimmed);

	const oldScript = document.getElementById("dynamic-meta-pixel");
	if (oldScript) oldScript.remove();

	const scriptTagMatch = trimmed.match(/<script[\s\S]*?>([\s\S]*?)<\/script>/i);
	const codeToRun = scriptTagMatch ? scriptTagMatch[1] : trimmed;

	try {
		const scriptEl = document.createElement("script");
		scriptEl.id = "dynamic-meta-pixel";
		scriptEl.textContent = codeToRun;
		document.head.appendChild(scriptEl);

		// a mistake inside the code does not throw here, so look at the result
		if (!isPixelRunning()) {
			updatePixelStatus(null);
			showFeedback("This code did not start a pixel. Check it for mistakes.", "error");
			return false;
		}
		updatePixelStatus(id);
		showFeedback(id ? `Pixel ${id} is running.` : "The pixel code is running.", "success");
		setTimeout(refreshCookiePills, 800);
		return true;
	} catch (err) {
		showFeedback(`The code failed: ${err.message}`, "error");
		return false;
	}
}

/**
 * Say how an action went, in a corner of the open Meta page.
 *
 * @param {string} msg Message.
 * @param {"info"|"success"|"error"} type Sets the color.
 */
function showFeedback(msg, type = "info") {
	els.scriptFeedback.textContent = msg;
	els.scriptFeedback.dataset.type = type;
	clearTimeout(feedbackTimer);
	if (type !== "error") feedbackTimer = setTimeout(() => (els.scriptFeedback.textContent = ""), FEEDBACK_MS);
}

function readFormUserData() {
	const fd = new FormData(els.leadForm);
	const raw = {
		fn: String(fd.get("first_name") || "").trim(),
		ln: String(fd.get("last_name") || "").trim(),
		em: String(fd.get("email") || "").trim(),
		ph: String(fd.get("phone") || "").trim(),
		ct: String(fd.get("city") || "").trim(),
		st: String(fd.get("state") || "").trim(),
		zp: String(fd.get("zip") || "").trim(),
		country: String(fd.get("country") || "").trim(),
		ge: String(fd.get("gender") || "").trim(),
		db: String(fd.get("dob") || "").trim(),
		external_id: String(fd.get("external_id") || "").trim(),
	};
	const cleaned = {};
	for (const [k, v] of Object.entries(raw)) {
		if (v) cleaned[k] = v;
	}
	return cleaned;
}

/** How often each event went out since the list was cleared. */
const sentCounts = new Map();

/** Show on an event's tile how often it was sent. An event with no tile, such as a custom one, is only counted. */
function markTile(name) {
	const tile = [...els.eventsGrid.querySelectorAll("button")].find((button) => button.dataset.event === name);
	if (!tile) return;
	const count = sentCounts.get(name) || 0;
	tile.classList.toggle("is-sent", count > 0);
	tile.querySelector(".tile-count").textContent = count ? `${count} sent` : "";
}

function appendLogEntry({ eventName, eventId, status, details, error }) {
	els.eventLog.querySelector(".empty")?.remove();

	eventCounter++;
	if (els.logCountBadge) {
		els.logCountBadge.textContent = String(eventCounter);
	}

	const isOk = !error;
	if (isOk) {
		sentCounts.set(eventName, (sentCounts.get(eventName) || 0) + 1);
		markTile(eventName);
	}
	const entry = document.createElement("div");
	entry.className = `log-item ${isOk ? "is-ok" : "is-err"}`;

	const time = new Date().toLocaleTimeString();
	const detailObj = {
		eventName,
		eventId,
		status,
		timestamp: new Date().toISOString(),
		...(details || {}),
		...(error ? { error } : {}),
	};

	entry.innerHTML = `
		<div class="log-item-head"><strong>${escapeHtml(eventName)}</strong><time>${escapeHtml(time)}</time></div>
		<p class="${isOk ? "good" : "bad"}">${escapeHtml(status || (isOk ? "Sent" : "Not sent"))}</p>
		${error ? `<p class="hint">${escapeHtml(error)}</p>` : ""}
		<p class="log-id"><code>${escapeHtml(eventId)}</code> <button type="button" class="link copy-btn">Copy ID</button></p>
		<details><summary>Details</summary><pre>${escapeHtml(JSON.stringify(detailObj, null, 2))}</pre></details>
	`;

	const copyBtn = entry.querySelector(".copy-btn");
	if (copyBtn) {
		copyBtn.addEventListener("click", () => {
			navigator.clipboard?.writeText(eventId).then(() => {
				copyBtn.textContent = "Copied";
				setTimeout(() => { copyBtn.textContent = "Copy ID"; }, 1500);
			});
		});
	}

	els.eventLog.prepend(entry);
	refreshCookiePills();
}

/** Show the text of an empty event list. */
function renderEmptyLog() {
	els.eventLog.innerHTML = '<p class="empty">Nothing yet. Send an event to see its ID and data here.</p>';
}

function escapeHtml(str) {
	return String(str)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function dispatchEvent({ eventName, eventKind = "standard", customData = {}, eventIdOverride = "" }) {
	const eventId = eventIdOverride.trim() || generateEventId();

	if (!window.fbq || typeof window.fbq !== "function") {
		appendLogEntry({
			eventName,
			eventId,
			status: "Not sent",
			error: "No pixel is running. Add your code on the Pixel setup page.",
		});
		showFeedback("Not sent. No pixel is running: add your code on the Pixel setup page.", "error");
		return;
	}

	const method = eventKind === "custom" ? "trackCustom" : "track";
	try {
		window.fbq(method, eventName, customData, { eventID: eventId });
		appendLogEntry({
			eventName,
			eventId,
			status: `fbq('${method}', '${eventName}')`,
			details: { method, eventName, customData },
		});
		showFeedback(`${eventName} sent.`, "success");
	} catch (err) {
		appendLogEntry({
			eventName,
			eventId,
			status: "Failed",
			error: err.message,
		});
	}
}

/** Draw a tile for each standard event, in groups. Pressing it sends the event with its sample data. */
function renderStandardEvents() {
	els.eventsGrid.innerHTML = EVENT_GROUPS.map(([category, label]) => {
		const events = STANDARD_EVENTS.filter((event) => event.category === category);
		const tiles = events.map((event) => `<li><button type="button" data-event="${escapeHtml(event.name)}" title="${escapeHtml(event.summary)}">${escapeHtml(event.name)}<span class="tile-count"></span></button></li>`);
		return `<div class="tile-group"><h2 id="tiles-${category}">${label}</h2><ul class="tiles" aria-labelledby="tiles-${category}">${tiles.join("")}</ul></div>`;
	}).join("");

	els.eventsGrid.addEventListener("click", (event) => {
		const name = event.target.closest("button")?.dataset.event;
		const standard = STANDARD_EVENTS.find((entry) => entry.name === name);
		if (!standard) return;
		els.editorEventName.value = standard.name;
		els.editorEventKind.value = "standard";
		els.editorCustomData.value = JSON.stringify(standard.defaultCustomData, null, 2);
		dispatchEvent({
			eventName: standard.name,
			eventKind: "standard",
			customData: standard.defaultCustomData,
			eventIdOverride: els.editorEventId.value,
		});
	});
}

function bindPresetLinks() {
	const links = document.querySelectorAll("[data-preset]");
	for (const link of links) {
		link.addEventListener("click", () => {
			const key = link.dataset.preset;
			let match;
			if (key === "purchase") match = STANDARD_EVENTS.find((e) => e.name === "Purchase");
			else if (key === "lead") match = STANDARD_EVENTS.find((e) => e.name === "Lead");
			else if (key === "view") match = STANDARD_EVENTS.find((e) => e.name === "ViewContent");

			if (match) {
				els.editorEventName.value = match.name;
				els.editorEventKind.value = "standard";
				els.editorCustomData.value = JSON.stringify(match.defaultCustomData, null, 2);
			}
		});
	}
}

function updateMicrodataPreview() {
	const id = document.getElementById("funnel-product-id").value.trim() || "SKU-NEO-PRO";
	const name = document.getElementById("funnel-product-name").value.trim() || "Ultralight Performance Runner";
	const category = document.getElementById("funnel-category").value.trim() || "Footwear / Athletics";
	const price = document.getElementById("funnel-price").value.trim() || "129.99";
	const currency = (document.getElementById("funnel-currency").value.trim() || "USD").toUpperCase();

	document.getElementById("md-id").setAttribute("content", id);
	document.getElementById("md-name").textContent = name;
	document.getElementById("md-category").textContent = category;
	document.getElementById("md-price").textContent = price;
	document.getElementById("md-currency").textContent = currency;
}

function getFunnelCustomData(eventName) {
	const productId = document.getElementById("funnel-product-id").value.trim() || "SKU-NEO-PRO";
	const productName = document.getElementById("funnel-product-name").value.trim();
	const category = document.getElementById("funnel-category").value.trim();
	const price = Number(document.getElementById("funnel-price").value) || 129.99;
	const currency = (document.getElementById("funnel-currency").value.trim() || "USD").toUpperCase();
	const qty = Math.max(1, Number(document.getElementById("funnel-qty").value) || 1);
	const search = document.getElementById("funnel-search")?.value?.trim() || "";
	const orderId = document.getElementById("funnel-order-id").value.trim() || `ORD-${Date.now()}`;

	if (eventName === "Search") {
		return {
			search_string: search || productName || "shoes",
			...(category ? { content_category: category } : {}),
		};
	}

	const data = {
		content_type: "product",
		content_ids: [productId],
		...(productName ? { content_name: productName } : {}),
		...(category ? { content_category: category } : {}),
		num_items: qty,
		value: Number((price * qty).toFixed(2)),
		currency,
	};

	if (eventName === "Purchase") {
		data.order_id = orderId;
	}
	return data;
}

function wireEvents() {
	els.btnApplyScript.addEventListener("click", () => {
		const snippet = els.pixelScriptInput.value.trim();
		if (!snippet) {
			showFeedback("Paste your Meta Pixel code first.", "error");
			return;
		}
		localStorage.setItem(SCRIPT_STORAGE_KEY, snippet);
		executeSnippet(snippet);
	});

	els.btnClearScript.addEventListener("click", () => {
		localStorage.removeItem(SCRIPT_STORAGE_KEY);
		els.pixelScriptInput.value = "";
		const oldScript = document.getElementById("dynamic-meta-pixel");
		if (oldScript) oldScript.remove();
		updatePixelStatus(null);
		showFeedback(isPixelRunning() ? "Cleared. The pixel still runs until you reload this page." : "Cleared.", "info");
	});

	if (els.btnSampleScript) {
		els.btnSampleScript.addEventListener("click", () => {
			const template = `<!-- Meta Pixel Code -->\n<script>\n!function(f,b,e,v,n,t,s)\n{if(f.fbq)return;n=f.fbq=function(){n.callMethod?\nn.callMethod.apply(n,arguments):n.queue.push(arguments)};\nif(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';\nn.queue=[];t=b.createElement(e);t.async=!0;\nt.src=v;s=b.getElementsByTagName(e)[0];\ns.parentNode.insertBefore(t,s)}(window, document,'script',\n'https://connect.facebook.net/en_US/fbevents.js');\nfbq('init', '123456789012345');\nfbq('track', 'PageView');\n<\/script>`;
			els.pixelScriptInput.value = template;
			showFeedback("Demo code is ready. Press Apply and run to start it.", "info");
		});
	}

	document.getElementById("btn-fire-all").addEventListener("click", async () => {
		if (!window.fbq) {
			showFeedback("Not sent. No pixel is running: add your code on the Pixel setup page.", "error");
			return;
		}
		showFeedback(`Sending ${STANDARD_EVENTS.length} events…`, "info");
		for (const evt of STANDARD_EVENTS) {
			dispatchEvent({
				eventName: evt.name,
				eventKind: "standard",
				customData: evt.defaultCustomData,
			});
			await new Promise((resolve) => setTimeout(resolve, 180));
		}
		showFeedback(`Sent ${STANDARD_EVENTS.length} events.`, "success");
	});

	document.getElementById("btn-fire-editor").addEventListener("click", () => {
		let parsedCustomData = {};
		const rawJson = els.editorCustomData.value.trim();
		if (rawJson) {
			try {
				parsedCustomData = JSON.parse(rawJson);
			} catch (err) {
				showFeedback(`Not sent. The custom data is not valid JSON: ${err.message}`, "error");
				return;
			}
		}
		dispatchEvent({
			eventName: els.editorEventName.value.trim(),
			eventKind: els.editorEventKind.value,
			customData: parsedCustomData,
			eventIdOverride: els.editorEventId.value,
		});
	});

	document.getElementById("btn-fire-custom").addEventListener("click", () => {
		els.editorEventKind.value = "custom";
		if (!els.editorEventName.value.trim() || STANDARD_EVENTS.some((e) => e.name === els.editorEventName.value.trim())) {
			els.editorEventName.value = "CustomMilestone";
		}
		els.editorCustomData.value = JSON.stringify({ milestone_level: 2, badge_unlocked: "pro_tester" }, null, 2);
		showFeedback("A custom event is filled in. Press Send event.", "info");
	});

	els.leadForm.addEventListener("submit", async (e) => {
		e.preventDefault();
		const fd = new FormData(els.leadForm);
		const eventName = String(fd.get("form_event_name") || "Lead");
		const eventId = generateEventId();
		const value = Number(fd.get("value"));
		const currency = String(fd.get("currency") || "").trim().toUpperCase();
		const customData = {
			content_name: "Lead Form Submission",
			...(Number.isFinite(value) && fd.get("value") !== "" ? { value } : {}),
			...(currency ? { currency } : {}),
		};

		if (window.fbq && typeof window.fbq === "function") {
			window.fbq("track", eventName, customData, { eventID: eventId });
		}

		const pixelStatus = isPixelRunning() ? `fbq('track', '${eventName}')` : "No pixel is running";
		let submitError = null;
		try {
			const formFields = Object.fromEntries(fd.entries());
			const res = await fetch("/api/form-submit", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					sendCapi: false,
					eventName,
					eventId,
					eventSourceUrl: window.location.href,
					formFields,
				}),
			});
			if (!res.ok) {
				const data = await res.json().catch(() => ({}));
				submitError = data.error || `HTTP ${res.status}`;
			}
		} catch (err) {
			submitError = err.message;
		}

		appendLogEntry({
			eventName: `Lead form: ${eventName}`,
			eventId,
			status: submitError ? "The form was not accepted" : `Form accepted. ${pixelStatus}`,
			details: {
				formEvent: eventName,
				pixelActive: Boolean(window.fbq),
				submittedFields: Object.fromEntries(fd.entries()),
			},
			error: submitError,
		});
		if (submitError) showFeedback(`The form was not accepted: ${submitError}`, "error");
		else if (isPixelRunning()) showFeedback(`Form accepted and ${eventName} sent.`, "success");
		else showFeedback(`Form accepted. ${eventName} was not sent, because no pixel is running.`);
	});

	document.getElementById("btn-sync-user-data").addEventListener("click", () => {
		if (!window.fbq || !detectedPixelId) {
			showFeedback("No pixel ID is known. Add your code on the Pixel setup page.", "error");
			return;
		}
		const userData = readFormUserData();
		window.fbq("init", detectedPixelId, userData);
		showFeedback("The pixel now uses these fields as matching data.", "success");
	});

	for (const id of ["funnel-product-id", "funnel-product-name", "funnel-category", "funnel-price", "funnel-currency"]) {
		const el = document.getElementById(id);
		if (el) el.addEventListener("input", updateMicrodataPreview);
	}

	for (const btn of document.querySelectorAll("[data-funnel-event]")) {
		btn.addEventListener("click", () => {
			const eventName = btn.dataset.funnelEvent;
			dispatchEvent({
				eventName,
				eventKind: "standard",
				customData: getFunnelCustomData(eventName),
			});
		});
	}

	document.getElementById("btn-clear-log").addEventListener("click", () => {
		renderEmptyLog();
		eventCounter = 0;
		const names = [...sentCounts.keys()];
		sentCounts.clear();
		names.forEach(markTile);
		if (els.logCountBadge) els.logCountBadge.textContent = "0";
	});

	wireArchitectureDiagram();
}

function wireArchitectureDiagram() {
	const nodeDetails = {
		dom: {
			tier: "Client Environment",
			title: "DOM User Interactions",
			desc: "User interactions (button clicks, funnel stage progress, checkout submissions) initiate the event lifecycle. Client JavaScript captures these synchronously and attaches contextual event parameters.",
			keys: "click, submit, change, DOMContentLoaded",
			window: "Immediate / Synchronous",
			cookies: "Local DOM Scope",
			privacy: "Raw Form Inputs",
		},
		pixel: {
			tier: "Client SDK",
			title: "Meta Pixel (fbevents.js / fbq)",
			desc: "Meta's official client library queues and issues fbq('track', eventName, payload, { eventID }) calls. It automatically reads and sends browser first-party cookies (_fbp and _fbc).",
			keys: "fbq('track'), fbq('trackCustom')",
			window: "Active Session",
			cookies: "_fbp, _fbc (First Party Cookie)",
			privacy: "Browser Cookie Sandboxing",
		},
		dispatch: {
			tier: "Client Pipeline",
			title: "Dual-Signal Dispatcher & Event ID Stager",
			desc: "Critical for deduplication: the client generates a cryptographic UUID v4 (event_id) and attaches the exact same event_id to both the browser fbq() call and the backend CAPI payload.",
			keys: "event_id, event_name, event_time",
			window: "Exact Match Pairing",
			cookies: "Preserves _fbp & _fbc state",
			privacy: "Zero Collision Guarantee",
		},
		"edge-ingest": {
			tier: "Cloudflare Edge",
			title: "API Endpoint Ingestion (/api/capi/send)",
			desc: "Zero-latency Cloudflare Edge Worker accepts the payload, authenticates origin security headers, parses JSON parameters, and forwards to the cryptographic normalization pipeline.",
			keys: "POST /api/capi/send, POST /api/form-submit",
			window: "< 15ms Edge Execution",
			cookies: "Header & Body Extraction",
			privacy: "Zero Client Credential Leakage",
		},
		hasher: {
			tier: "Edge Security",
			title: "PII Normalizer & SHA-256 Hasher",
			desc: "Normalizes user data according to Meta's strict rules (trim whitespace, lowercase emails, strip symbols from phone numbers) and produces standard SHA-256 hexadecimal digests.",
			keys: "em, ph, fn, ln, ct, st, zp, country",
			window: "Pre-Flight Cryptography",
			cookies: "Technical cookies kept raw",
			privacy: "One-Way Hash (Unreversible)",
		},
		enrich: {
			tier: "Edge Context",
			title: "Edge Context Enrichment",
			desc: "Extracts CF-Connecting-IP and User-Agent headers, formats timestamps in Unix epoch seconds, and appends test_event_code when testing via Meta Events Manager.",
			keys: "client_ip_address, client_user_agent",
			window: "Request-Scoped Header Context",
			cookies: "cf-connecting-ip passthrough",
			privacy: "Compliant IP Anonymization",
		},
		"capi-ingest": {
			tier: "Meta Cloud",
			title: "Meta Graph API (Conversions API)",
			desc: "Meta's enterprise endpoint graph.facebook.com/{version}/{dataset_id}/events accepts authenticated JSON payloads via Bearer tokens, providing server-level delivery reliability unaffected by ad blockers.",
			keys: "POST /{version}/{dataset_id}/events",
			window: "Direct Server-to-Server",
			cookies: "_fbp and _fbc in user_data",
			privacy: "TLS 1.3 Encrypted Transit",
		},
		dedup: {
			tier: "Focal Component",
			title: "Meta Event Deduplication Engine",
			desc: "When both Meta Pixel (client) and Conversions API (server) send the same user interaction, Meta matches them using event_name and event_id within a 48-hour window. It records one conversion and merges signals for maximum Match Quality.",
			keys: "event_name + event_id",
			window: "48-Hour Deduplication Window",
			cookies: "Matched across Browser & Server",
			privacy: "Cryptographic Single-Counting",
		},
		emq: {
			tier: "Analytics & Optimization",
			title: "Dataset Attribution & Event Match Quality",
			desc: "Events Manager computes an Event Match Quality (EMQ) score from 1 to 10 based on matched identifiers (email, phone, fbp, fbc, IP). High EMQ significantly reduces Cost Per Acquisition (CPA).",
			keys: "EMQ Score (0 - 10), Matched Rate",
			window: "Continuous Attribution Model",
			cookies: "First-Party Attribution",
			privacy: "Aggregated Event Measurement",
		},
	};

	for (const nodeEl of document.querySelectorAll(".diagram-node")) {
		const select = () => {
			const key = nodeEl.dataset.node;
			const info = nodeDetails[key];
			if (!info) return;

			for (const n of document.querySelectorAll(".diagram-node")) {
				n.classList.remove("is-selected");
			}
			nodeEl.classList.add("is-selected");

			const inspector = document.getElementById("arch-inspector-box");
			if (inspector) {
				inspector.querySelector("#arch-info-tier").textContent = info.tier;
				inspector.querySelector("#arch-info-title").textContent = info.title;
				inspector.querySelector("#arch-info-desc").textContent = info.desc;
				const facts = [["Primary keys", info.keys], ["Timing", info.window], ["Identifiers", info.cookies], ["Privacy and security", info.privacy]];
				inspector.querySelector(".arch-meta-grid").innerHTML = facts
					.map(([label, value]) => `<div><dt>${label}</dt><dd>${escapeHtml(value)}</dd></div>`)
					.join("");
			}
		};
		nodeEl.addEventListener("click", select);
		nodeEl.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			event.preventDefault();
			select();
		});
	}
}

function initOnStartup() {
	renderStandardEvents();
	renderEmptyLog();
	updatePixelStatus();
	bindPresetLinks();
	wireEvents();
	refreshCookiePills();
	updateMicrodataPreview();

	if (els.editorCustomData) {
		els.editorCustomData.value = JSON.stringify(STANDARD_EVENTS.find((e) => e.name === "Purchase").defaultCustomData, null, 2);
	}

	const headCode = document.getElementById("embedded-meta-pixel")?.textContent || "";
	const embeddedId = extractPixelId(headCode);
	if (embeddedId || (window.fbq && typeof window.fbq === "function")) {
		updatePixelStatus(embeddedId);
		showFeedback(embeddedId ? `Pixel ${embeddedId} is running, from the code in this page.` : "A pixel is running, from the code in this page.", "success");
		return;
	}

	const savedSnippet = localStorage.getItem(SCRIPT_STORAGE_KEY);
	if (savedSnippet) {
		els.pixelScriptInput.value = savedSnippet;
		executeSnippet(savedSnippet);
	}
}

const webhookLab = initWebhookLab();
initPages((page) => {
	updatePixelStrip(isPixelRunning());
	webhookLab.onPageOpen(page.id);
});
initOnStartup();
initAudienceLab();
