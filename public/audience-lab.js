import { AUDIENCE_SCENARIOS } from "./audience-scenarios.js";

/** Same rule as the server: a Meta dataset / Pixel ID is 5-30 digits. */
const DATASET_ID_RE = /^\d{5,30}$/;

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
 * Sending posts real events to Meta, so it asks for confirmation first.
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
		if (
			!dryRun &&
			!window.confirm(
				`Send ${eventCount} real events for ${AUDIENCE_SCENARIOS.length} made-up visitors to dataset ${datasetId}? They appear in the dataset's event history.`,
			)
		) {
			return;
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
