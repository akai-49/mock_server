import { AUDIENCE_SCENARIOS } from "./audience-scenarios.js";

/** Same rule as the server: a Meta dataset / Pixel ID is 5-30 digits. */
const DATASET_ID_RE = /^\d{5,30}$/;

/** How long (ms) a first Send click stays armed, waiting for the confirming second click. */
export const SEND_CONFIRM_WINDOW_MS = 6000;

/** Label of the Send button when it is not armed. */
const SEND_LABEL = "Send to Meta";

/**
 * Two-click confirmation for a real send, used instead of `window.confirm` (browsers can block
 * that dialog, and a blocked dialog looked like a send that did nothing).
 *
 * @param {number} windowMs How long the first click stays armed.
 * @param {() => number} now Clock in ms (injectable for tests).
 * @returns {{press: () => boolean, reset: () => void, readonly armed: boolean}} `press` returns
 *   true when this click confirms the send (a second click inside the window), else arms it.
 */
export function createSendGuard(windowMs = SEND_CONFIRM_WINDOW_MS, now = Date.now) {
	let armedAt = null;
	return {
		press() {
			const t = now();
			if (armedAt !== null && t - armedAt <= windowMs) {
				armedAt = null;
				return true;
			}
			armedAt = t;
			return false;
		},
		reset() {
			armedAt = null;
		},
		get armed() {
			return armedAt !== null;
		},
	};
}

/**
 * Build a short run id from the current time, so each run makes new visitors.
 *
 * @returns {string} Base-36 time stamp.
 */
function newRunId() {
	return Date.now().toString(36);
}

/**
 * Show a message in the Audience Scenarios status banner.
 *
 * @param {HTMLElement} el Status element.
 * @param {string} msg Message text.
 * @param {"info"|"success"|"error"} type Message type (sets the color).
 */
function setStatus(el, msg, type = "info") {
	el.textContent = msg;
	el.style.color = type === "error" ? "#dc2626" : type === "success" ? "#059669" : "";
}

/**
 * Render one table row per scenario: target audience, visitor key, event names, expected result.
 * Uses text nodes only (no HTML strings).
 *
 * @param {HTMLElement} tbody Table body.
 * @param {string} runId Run id shown in the visitor column.
 */
function renderRows(tbody, runId) {
	tbody.replaceChildren(
		...AUDIENCE_SCENARIOS.map((s) => {
			const tr = document.createElement("tr");
			const cells = [s.target, `aud-${runId}-${s.key}`, s.events.map((e) => e.name).join(" → "), s.expect === "in" ? "In" : "Out"];
			cells.forEach((text, i) => {
				const td = document.createElement("td");
				td.textContent = text;
				if (i === 3) td.className = s.expect === "in" ? "aud-expect-in" : "aud-expect-out";
				tr.append(td);
			});
			return tr;
		}),
	);
}

/**
 * Wire the Audience Scenarios tab: preview (dry run) and send buttons.
 * Sending posts real events to Meta, so Send must be clicked twice (see `createSendGuard`).
 */
export function initAudienceLab() {
	const $ = (id) => document.getElementById(id);
	const datasetInput = $("aud-dataset-id");
	if (!datasetInput) return;
	const tokenInput = $("aud-token");
	const siteInput = $("aud-site-url");
	const runInput = $("aud-run-id");
	const status = $("aud-status");
	const rows = $("aud-rows");
	const buttons = [$("aud-preview"), $("aud-send")];
	const payloadDetails = $("aud-payload-details");
	const payloadPre = $("aud-payload");
	const sendButton = buttons[1];
	const sendGuard = createSendGuard();
	let disarmTimer = null;

	/** Put the Send button back to its normal, unarmed state. */
	function disarmSend() {
		sendGuard.reset();
		clearTimeout(disarmTimer);
		sendButton.textContent = SEND_LABEL;
	}

	siteInput.value = window.location.origin;
	runInput.value = newRunId();
	renderRows(rows, runInput.value);
	runInput.addEventListener("input", () => renderRows(rows, runInput.value.trim() || "…"));

	/**
	 * Call the scenario route and report the result.
	 *
	 * @param {boolean} dryRun True to only build the batch.
	 */
	async function run(dryRun) {
		payloadDetails.hidden = true;
		payloadPre.textContent = "";
		const datasetId = datasetInput.value.trim();
		if (!DATASET_ID_RE.test(datasetId)) {
			setStatus(status, "Enter a numeric Dataset ID (5-30 digits).", "error");
			datasetInput.focus();
			return;
		}
		if (!/^https?:\/\//i.test(siteInput.value.trim())) {
			setStatus(status, "Enter a site URL that starts with http:// or https://.", "error");
			siteInput.focus();
			return;
		}
		const eventCount = AUDIENCE_SCENARIOS.reduce((n, s) => n + s.events.length, 0);
		if (dryRun) {
			disarmSend();
		} else if (!sendGuard.press()) {
			const seconds = Math.round(SEND_CONFIRM_WINDOW_MS / 1000);
			sendButton.textContent = `Click again to send ${eventCount} events`;
			setStatus(
				status,
				`Not sent yet. Click Send again within ${seconds} s to send ${eventCount} real events for ${AUDIENCE_SCENARIOS.length} made-up visitors to dataset ${datasetId}. They appear in the dataset's event history.`,
			);
			clearTimeout(disarmTimer);
			disarmTimer = setTimeout(() => {
				disarmSend();
				setStatus(status, "Send cancelled (no second click). Nothing was sent.");
			}, SEND_CONFIRM_WINDOW_MS);
			return;
		} else {
			disarmSend();
		}
		buttons.forEach((b) => (b.disabled = true));
		setStatus(status, dryRun ? "Building the batch…" : "Sending to Meta…");
		try {
			const res = await fetch("/api/capi/audience-scenarios", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					datasetId,
					accessToken: tokenInput.value.trim(),
					siteUrl: siteInput.value.trim(),
					runId: runInput.value.trim(),
					dryRun,
				}),
			});
			const text = await res.text();
			let data;
			try {
				data = JSON.parse(text);
			} catch {
				setStatus(status, `Failed: HTTP ${res.status} (not a JSON reply).`, "error");
				return;
			}
			if (!data.ok) {
				const metaError = data.response?.error?.message;
				setStatus(status, `Failed: ${metaError || data.error || `HTTP ${res.status}`}`, "error");
				return;
			}
			if (dryRun) {
				setStatus(status, `Preview ready: ${data.payload.data.length} events for run ${data.runId}. Nothing was sent.`, "success");
				payloadPre.textContent = JSON.stringify(data.payload, null, 2);
				payloadDetails.hidden = false;
				return;
			}
			const received = data.response?.events_received ?? "?";
			setStatus(status, `Meta received ${received} of ${data.eventCount} events (run ${data.runId}). Next run gets new visitors.`, "success");
			runInput.value = newRunId();
			renderRows(rows, runInput.value);
		} catch (err) {
			setStatus(status, `Failed: ${err.message}`, "error");
		} finally {
			buttons.forEach((b) => (b.disabled = false));
		}
	}

	buttons[0].addEventListener("click", () => run(true));
	buttons[1].addEventListener("click", () => run(false));
}
