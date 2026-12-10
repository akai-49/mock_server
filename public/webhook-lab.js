import {
	DEFAULT_FIELD_MAP,
	extractMention,
	groupByUser,
	safeHttpUrl,
	summarize,
	toCsv,
} from "./mentions.js";

const BUCKET_STORAGE_KEY = "wh_lab_bucket_id";
const FIELD_MAP_STORAGE_PREFIX = "wh_lab_mentions_field_map_";
const LEGACY_SECRET_STORAGE_PREFIX = "wh_lab_secret_";
const POLL_INTERVAL_MS = 3000;
const BUCKET_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Remove any legacy `wh_lab_secret_*` entries from localStorage so secrets stay in memory only.
 */
function purgeLegacySecretStorage() {
	const keysToRemove = [];
	for (let i = 0; i < localStorage.length; i += 1) {
		const key = localStorage.key(i);
		if (key && key.startsWith(LEGACY_SECRET_STORAGE_PREFIX)) {
			keysToRemove.push(key);
		}
	}
	for (const key of keysToRemove) {
		localStorage.removeItem(key);
	}
}

/**
 * Escape HTML special characters for safe DOM insertion.
 *
 * @param {unknown} value Raw value.
 * @returns {string} Escaped string.
 */
function esc(value) {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/**
 * Generate a short URL-safe bucket id from `crypto.randomUUID()`.
 *
 * @returns {string} 16-character alphanumeric bucket identifier.
 */
function generateBucketId() {
	const uuid = typeof crypto?.randomUUID === "function"
		? crypto.randomUUID()
		: `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
	return uuid.replace(/-/g, "").slice(0, 16);
}

/**
 * Compute hex HMAC-SHA256 in the browser using WebCrypto (`crypto.subtle`).
 *
 * @param {string} secret Signing secret.
 * @param {string} timestamp Timestamp string.
 * @param {string} rawBody Raw JSON body string.
 * @returns {Promise<string>} Lowercase hex digest.
 */
async function computeBrowserHmacHex(secret, timestamp, rawBody) {
	if (!secret || !globalThis.crypto?.subtle) return "";
	const enc = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		enc.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${rawBody}`));
	return Array.from(new Uint8Array(sig))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/**
 * Shell-escape a string inside single quotes for curl command previews.
 *
 * @param {string} str Raw string.
 * @returns {string} Safely quoted string.
 */
function shellQuote(str) {
	return `'${String(str).replace(/'/g, "'\\''")}'`;
}

/**
 * Copy text to clipboard with a fallback for non-HTTPS local contexts.
 *
 * @param {string} text Text to copy.
 * @returns {Promise<void>}
 */
async function copyText(text) {
	if (navigator.clipboard?.writeText) {
		await navigator.clipboard.writeText(text);
		return;
	}
	const ta = document.createElement("textarea");
	ta.value = text;
	ta.style.position = "fixed";
	ta.style.opacity = "0";
	document.body.appendChild(ta);
	ta.select();
	document.execCommand("copy");
	document.body.removeChild(ta);
}

/**
 * Initialize Webhook Receiver, Inbound Sender, and Mentions tabs with shared bucket state.
 */
export function initWebhookLab() {
	purgeLegacySecretStorage();

	let initialBucket = localStorage.getItem(BUCKET_STORAGE_KEY);
	if (!initialBucket || !BUCKET_ID_RE.test(initialBucket)) {
		initialBucket = generateBucketId();
		localStorage.setItem(BUCKET_STORAGE_KEY, initialBucket);
	}

	const listeners = new Set();
	const sharedState = {
		bucketId: initialBucket,
		paused: false,
		requestsCache: [],
		duplicates: [],
		maxRequestsPerBucket: null,
		loading: false,
		errorMessage: "",
		subscribe(fn) {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		notify() {
			for (const fn of listeners) fn(sharedState);
		},
		setBucketId(nextId) {
			sharedState.bucketId = nextId;
			localStorage.setItem(BUCKET_STORAGE_KEY, nextId);
			sharedState.requestsCache = [];
			sharedState.duplicates = [];
			sharedState.errorMessage = "";
			sharedState.notify();
		},
		togglePaused() {
			sharedState.paused = !sharedState.paused;
			sharedState.notify();
			return sharedState.paused;
		},
		async fetchRequests({ showLoading = false } = {}) {
			if (sharedState.loading) return;
			sharedState.loading = true;
			if (showLoading) {
				sharedState.errorMessage = "";
				sharedState.notify();
			}
			try {
				const res = await fetch(`/api/webhook/requests?bucket=${encodeURIComponent(sharedState.bucketId)}`);
				const data = await res.json();
				if (!res.ok) {
					throw new Error(data.error || `HTTP ${res.status}`);
				}
				sharedState.requestsCache = Array.isArray(data.requests) ? data.requests : [];
				sharedState.duplicates = Array.isArray(data.duplicates) ? data.duplicates : [];
				if (typeof data.maxRequestsPerBucket === "number") {
					sharedState.maxRequestsPerBucket = data.maxRequestsPerBucket;
				}
				sharedState.errorMessage = "";
			} catch (err) {
				sharedState.errorMessage = err.message;
			} finally {
				sharedState.loading = false;
				sharedState.notify();
			}
		},
		async clearRequests() {
			const res = await fetch(`/api/webhook/requests?bucket=${encodeURIComponent(sharedState.bucketId)}`, {
				method: "DELETE",
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			sharedState.requestsCache = [];
			sharedState.duplicates = [];
			sharedState.errorMessage = "";
			sharedState.notify();
		},
	};

	initReceiverTab(sharedState);
	initInboundSenderTab();
	initMentionsTab(sharedState);

	const receiverPanel = document.getElementById("webhook-receiver-tab");
	const mentionsPanel = document.getElementById("mentions-tab");

	sharedState.fetchRequests({ showLoading: true });
	setInterval(() => {
		if (sharedState.paused) return;
		const receiverActive = receiverPanel && !receiverPanel.hidden;
		const mentionsActive = mentionsPanel && !mentionsPanel.hidden;
		if (receiverActive || mentionsActive) {
			sharedState.fetchRequests();
		}
	}, POLL_INTERVAL_MS);
}

/**
 * Initialize the Webhook Receiver tab: bucket lifecycle, config form, polling, and detail view.
 *
 * @param {object} sharedState Shared bucket and request polling state.
 */
function initReceiverTab(sharedState) {
	const bucketLabel = document.getElementById("wh-bucket-id-label");
	const captureUrlInput = document.getElementById("wh-capture-url");
	const copyUrlBtn = document.getElementById("wh-copy-url");
	const newBucketBtn = document.getElementById("wh-new-bucket");
	const urlFeedback = document.getElementById("wh-url-feedback");

	const cfgStatus = document.getElementById("wh-cfg-status");
	const cfgDelay = document.getElementById("wh-cfg-delay");
	const cfgFailNext = document.getElementById("wh-cfg-fail-next");
	const cfgDropNext = document.getElementById("wh-cfg-drop-next");
	const cfgSecret = document.getElementById("wh-cfg-secret");
	const cfgSecretHint = document.getElementById("wh-cfg-secret-hint");
	const cfgBody = document.getElementById("wh-cfg-body");
	const saveCfgBtn = document.getElementById("wh-save-config");
	const cfgFeedback = document.getElementById("wh-config-feedback");

	const reqCountBadge = document.getElementById("wh-req-count");
	const reqsStatus = document.getElementById("wh-reqs-status");
	const togglePollBtn = document.getElementById("wh-toggle-poll");
	const refreshReqsBtn = document.getElementById("wh-refresh-reqs");
	const clearReqsBtn = document.getElementById("wh-clear-reqs");
	const dupBox = document.getElementById("wh-duplicates-box");
	const dupList = document.getElementById("wh-duplicates-list");
	const reqListEl = document.getElementById("wh-req-list");
	const reqDetailEl = document.getElementById("wh-req-detail");

	if (!bucketLabel || !captureUrlInput || !reqListEl) return;

	let selectedId = null;
	let inMemorySecret = "";
	let secretEdited = false;
	let serverHasSecret = false;

	/**
	 * Update the signing secret input placeholder and hint from server `hasSecret` state.
	 */
	function updateSecretHint() {
		if (!cfgSecret) return;
		if (serverHasSecret) {
			cfgSecret.placeholder = "Secret is set on server (enter new value to replace)";
			if (cfgSecretHint) {
				cfgSecretHint.textContent = "Secret is set on server (kept in memory only when edited).";
			}
		} else {
			cfgSecret.placeholder = "Optional HMAC-SHA256 secret";
			if (cfgSecretHint) {
				cfgSecretHint.textContent = "";
			}
		}
	}

	/**
	 * Render current bucket ID, capture URL, and in-memory secret field.
	 */
	function renderBucketMeta() {
		bucketLabel.textContent = sharedState.bucketId;
		captureUrlInput.value = `${window.location.origin}/hook/${sharedState.bucketId}`;
		cfgSecret.value = inMemorySecret;
		updateSecretHint();
	}

	/**
	 * Map signature verdict to a badge CSS class.
	 *
	 * @param {string} sig Verdict string.
	 * @returns {string} CSS class name.
	 */
	function sigBadgeClass(sig) {
		if (sig === "valid") return "wh-badge-valid";
		if (sig === "invalid") return "wh-badge-invalid";
		if (sig === "missing") return "wh-badge-warn";
		return "badge-subtle";
	}

	/**
	 * Render the detail panel for the currently selected request.
	 *
	 * @param {object|null} req Selected request record.
	 */
	function renderDetail(req) {
		if (!req) {
			reqDetailEl.innerHTML = `
				<div class="empty-state">
					<p>Select a request</p>
					<small>Click or press Enter on any captured request to view its verdict, headers, and body.</small>
				</div>
			`;
			return;
		}

		const prettyBody = req.parsedJson !== null
			? JSON.stringify(req.parsedJson, null, 2)
			: (req.rawBody || "(empty body)");

		reqDetailEl.innerHTML = `
			<div class="wh-detail-section">
				<h4>Verdict &amp; Metadata</h4>
				<div class="wh-req-badges">
					<span class="badge ${sigBadgeClass(req.verdict?.signature)}">sig: ${esc(req.verdict?.signature || "not-checked")}</span>
					<span class="badge badge-subtle">skew: ${req.verdict?.timestampSkewMs ?? "n/a"} ms</span>
					<span class="badge badge-subtle">test: ${req.verdict?.testMode ? "true" : "false"}</span>
					${req.verdict?.idempotencyKey ? `<span class="badge badge-accent">key: ${esc(req.verdict.idempotencyKey)}</span>` : ""}
					${req.oversized ? `<span class="badge wh-badge-invalid">413 OVERSIZED (${esc(req.bodyBytes)} B)</span>` : ""}
				</div>
			</div>
			<div class="wh-detail-section">
				<h4>Request</h4>
				<pre class="wh-pre">${esc(req.method)} ${esc(req.path)} (${esc(req.bodyBytes)} bytes)\nTime: ${esc(req.time)}\nQuery: ${esc(JSON.stringify(req.query || {}))}</pre>
			</div>
			<div class="wh-detail-section">
				<h4>Headers</h4>
				<pre class="wh-pre">${esc(JSON.stringify(req.headers || {}, null, 2))}</pre>
			</div>
			<div class="wh-detail-section">
				<h4>Body ${req.parsedJson !== null ? "(Pretty JSON)" : "(Raw)"}</h4>
				<pre class="wh-pre">${esc(prettyBody)}</pre>
			</div>
		`;
	}

	/**
	 * Render the duplicate idempotency key summary chips.
	 *
	 * @param {Array<{ key: string, count: number, duplicate: boolean }>} duplicates Summary list.
	 */
	function renderDuplicates(duplicates = []) {
		if (!duplicates.length) {
			dupBox.hidden = true;
			dupList.innerHTML = "";
			return;
		}
		dupBox.hidden = false;
		dupList.innerHTML = duplicates
			.map((d) => `
				<span class="wh-dup-chip ${d.duplicate ? "is-duplicate" : ""}">
					<code>${esc(d.key)}</code>
					<span>&times;${esc(d.count)}</span>
					<strong>${d.duplicate ? "DUPLICATE" : "ONCE"}</strong>
				</span>
			`)
			.join("");
	}

	/**
	 * Render the captured request list (newest first).
	 */
	function renderRequests() {
		const requestsCache = sharedState.requestsCache;
		reqCountBadge.textContent = String(requestsCache.length);
		if (!requestsCache.length) {
			reqListEl.innerHTML = `
				<div class="empty-state">
					<p>No webhook requests captured yet.</p>
					<small>Send a request to the capture URL above to inspect headers, body, and HMAC verdict.</small>
				</div>
			`;
			renderDetail(null);
			return;
		}

		if (!selectedId || !requestsCache.some((r) => r.id === selectedId)) {
			selectedId = requestsCache[0].id;
		}

		reqListEl.innerHTML = requestsCache
			.map((r) => {
				const isSel = r.id === selectedId;
				const timeStr = r.time ? new Date(r.time).toLocaleTimeString() : "";
				return `
					<button
						type="button"
						class="wh-req-item ${isSel ? "is-selected" : ""}"
						role="option"
						aria-selected="${isSel}"
						tabindex="${isSel ? "0" : "-1"}"
						data-req-id="${esc(r.id)}"
					>
						<div class="wh-req-item-top">
							<strong>${esc(r.method)} ${esc(r.path)}</strong>
							<small class="text-muted">${esc(timeStr)}</small>
						</div>
						<div class="wh-req-badges">
							<span class="badge ${sigBadgeClass(r.verdict?.signature)}">${esc(r.verdict?.signature || "not-checked")}</span>
							${r.verdict?.testMode ? '<span class="badge badge-accent">TEST</span>' : ""}
							${r.oversized ? '<span class="badge wh-badge-invalid">413</span>' : ""}
						</div>
					</button>
				`;
			})
			.join("");

		for (const btn of reqListEl.querySelectorAll(".wh-req-item")) {
			btn.addEventListener("click", () => {
				selectedId = btn.dataset.reqId;
				renderRequests();
			});
		}

		const selectedReq = requestsCache.find((r) => r.id === selectedId) || null;
		renderDetail(selectedReq);
	}

	/**
	 * Fetch bucket configuration from `/api/webhook/config`.
	 */
	async function loadConfig() {
		try {
			const res = await fetch(`/api/webhook/config?bucket=${encodeURIComponent(sharedState.bucketId)}`);
			const data = await res.json();
			if (res.ok && data.config) {
				cfgStatus.value = String(data.config.replyStatus ?? 200);
				cfgDelay.value = String(data.config.delaySeconds ?? 0);
				cfgFailNext.value = String(data.config.failNext ?? 0);
				cfgDropNext.value = String(data.config.dropNext ?? 0);
				cfgBody.value = data.config.replyBody ?? '{"ok":true}';
				serverHasSecret = Boolean(data.config.hasSecret);
				updateSecretHint();
			}
		} catch {
			// Ignore transient load error on init
		}
	}

	copyUrlBtn?.addEventListener("click", async () => {
		await copyText(captureUrlInput.value);
		urlFeedback.textContent = "Capture URL copied to clipboard.";
	});

	newBucketBtn?.addEventListener("click", () => {
		const nextId = generateBucketId();
		selectedId = null;
		inMemorySecret = "";
		secretEdited = false;
		serverHasSecret = false;
		sharedState.setBucketId(nextId);
		loadConfig();
		sharedState.fetchRequests({ showLoading: true });
		urlFeedback.textContent = `Created new bucket: ${nextId}`;
	});

	cfgSecret?.addEventListener("input", () => {
		secretEdited = true;
		inMemorySecret = cfgSecret.value;
	});

	reqListEl.addEventListener("keydown", (event) => {
		const key = event.key;
		if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") {
			return;
		}
		const items = Array.from(reqListEl.querySelectorAll(".wh-req-item"));
		if (!items.length) return;

		const currentIdx = items.indexOf(document.activeElement);
		let nextIdx = 0;
		if (key === "ArrowDown") {
			nextIdx = currentIdx < 0 ? 0 : Math.min(items.length - 1, currentIdx + 1);
		} else if (key === "ArrowUp") {
			nextIdx = currentIdx < 0 ? items.length - 1 : Math.max(0, currentIdx - 1);
		} else if (key === "Home") {
			nextIdx = 0;
		} else if (key === "End") {
			nextIdx = items.length - 1;
		}

		event.preventDefault();
		items.forEach((item, idx) => {
			item.tabIndex = idx === nextIdx ? 0 : -1;
		});
		items[nextIdx].focus();
	});

	saveCfgBtn?.addEventListener("click", async () => {
		cfgFeedback.textContent = "Saving config...";
		const payload = {
			bucket: sharedState.bucketId,
			replyStatus: Number(cfgStatus.value) || 200,
			delaySeconds: Number(cfgDelay.value) || 0,
			failNext: Number(cfgFailNext.value) || 0,
			dropNext: Number(cfgDropNext.value) || 0,
			replyBody: cfgBody.value,
		};
		if (secretEdited) {
			payload.secret = cfgSecret.value;
			inMemorySecret = cfgSecret.value;
		}
		try {
			const res = await fetch(`/api/webhook/config?bucket=${encodeURIComponent(sharedState.bucketId)}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			});
			const data = await res.json();
			if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
			serverHasSecret = Boolean(data.config.hasSecret);
			secretEdited = false;
			updateSecretHint();
			cfgFeedback.textContent = `Config saved (status ${data.config.replyStatus}, fail_next ${data.config.failNext}, drop_next ${data.config.dropNext}).`;
		} catch (err) {
			cfgFeedback.textContent = `Save failed: ${err.message}`;
		}
	});

	togglePollBtn?.addEventListener("click", () => {
		const paused = sharedState.togglePaused();
		reqsStatus.textContent = paused ? "Polling paused." : "Polling resumed.";
	});

	refreshReqsBtn?.addEventListener("click", () => sharedState.fetchRequests({ showLoading: true }));

	clearReqsBtn?.addEventListener("click", async () => {
		try {
			selectedId = null;
			await sharedState.clearRequests();
			reqsStatus.textContent = "Bucket cleared.";
		} catch (err) {
			reqsStatus.textContent = `Clear failed: ${err.message}`;
		}
	});

	sharedState.subscribe(() => {
		renderBucketMeta();
		if (togglePollBtn) {
			togglePollBtn.textContent = sharedState.paused ? "Resume" : "Pause";
		}
		if (sharedState.loading && sharedState.requestsCache.length === 0) {
			reqsStatus.textContent = "Loading captured requests...";
		} else if (sharedState.errorMessage) {
			reqsStatus.textContent = `Error loading requests: ${sharedState.errorMessage}`;
		} else if (reqsStatus.textContent.startsWith("Loading") || reqsStatus.textContent.startsWith("Error")) {
			reqsStatus.textContent = "";
		}
		renderDuplicates(sharedState.duplicates);
		renderRequests();
	});

	renderBucketMeta();
	loadConfig();
}

/**
 * Initialize the Inbound Sender tab: payload validation, server-side send, and local curl preview.
 */
function initInboundSenderTab() {
	const urlInput = document.getElementById("inb-url");
	const authModeSelect = document.getElementById("inb-auth-mode");
	const secretInput = document.getElementById("inb-secret");
	const deliveryIdInput = document.getElementById("inb-delivery-id");
	const genIdBtn = document.getElementById("inb-gen-id");
	const repeatInput = document.getElementById("inb-repeat-count");
	const idModeSelect = document.getElementById("inb-id-mode");
	const payloadInput = document.getElementById("inb-payload");
	const sendBtn = document.getElementById("inb-send-btn");
	const copyCurlBtn = document.getElementById("inb-copy-curl");
	const feedbackEl = document.getElementById("inb-feedback");
	const curlPreview = document.getElementById("inb-curl-preview");
	const responsesEl = document.getElementById("inb-responses");
	const respCountBadge = document.getElementById("inb-resp-count");
	const clearRespBtn = document.getElementById("inb-clear-resp");

	if (!urlInput || !payloadInput || !sendBtn) return;

	const responseHistory = [];
	let curlPreviewSeq = 0;

	/**
	 * Render the list of inbound send responses.
	 */
	function renderResponses() {
		respCountBadge.textContent = String(responseHistory.length);
		if (!responseHistory.length) {
			responsesEl.innerHTML = `
				<div class="empty-state">
					<p>No requests sent yet.</p>
					<small>Configure the target URL and click Send Webhook.</small>
				</div>
			`;
			return;
		}

		responsesEl.innerHTML = responseHistory
			.map((r) => `
				<div class="wh-resp-card">
					<div class="wh-req-item-top">
						<span class="badge ${r.ok ? "wh-badge-valid" : "wh-badge-invalid"}">HTTP ${esc(r.status)}</span>
						<small class="text-muted">${esc(r.durationMs)} ms &bull; deliveryId: <code>${esc(r.deliveryId || "none")}</code></small>
					</div>
					<pre class="wh-pre wh-mt-sm">${esc(r.body || r.error || "(empty response)")}</pre>
				</div>
			`)
			.join("");
	}

	/**
	 * Build and display the locally-signed `curl` command using WebCrypto.
	 */
	async function updateCurlPreview() {
		const seq = ++curlPreviewSeq;
		const target = urlInput.value.trim() || "https://your-msuite.example.com/api/webhooks/inbound";
		const mode = authModeSelect.value;
		const secret = secretInput.value;
		const deliveryId = deliveryIdInput.value.trim();
		const rawBody = payloadInput.value;

		const headerFlags = [`-H 'Content-Type: application/json'`];
		if (deliveryId) {
			headerFlags.push(`-H ${shellQuote(`X-MSuite-Idempotency-Key: ${deliveryId}`)}`);
		}

		if (mode === "bearer") {
			if (secret) {
				headerFlags.push(`-H ${shellQuote(`Authorization: Bearer ${secret}`)}`);
			}
		} else {
			const ts = String(Math.floor(Date.now() / 1000));
			headerFlags.push(`-H ${shellQuote(`X-MSuite-Timestamp: ${ts}`)}`);
			if (secret) {
				const sig = await computeBrowserHmacHex(secret, ts, rawBody);
				if (seq !== curlPreviewSeq) return;
				headerFlags.push(`-H ${shellQuote(`X-MSuite-Signature: ${sig}`)}`);
			}
		}

		if (seq !== curlPreviewSeq) return;
		curlPreview.textContent = `curl -i -X POST ${shellQuote(target)} \\\n  ${headerFlags.join(" \\\n  ")} \\\n  -d ${shellQuote(rawBody)}`;
	}

	for (const el of [urlInput, authModeSelect, secretInput, deliveryIdInput, payloadInput]) {
		el.addEventListener("input", () => {
			updateCurlPreview();
		});
	}

	genIdBtn?.addEventListener("click", () => {
		deliveryIdInput.value = generateBucketId();
		updateCurlPreview();
	});

	copyCurlBtn?.addEventListener("click", async () => {
		await updateCurlPreview();
		await copyText(curlPreview.textContent);
		feedbackEl.textContent = "curl command copied to clipboard.";
	});

	clearRespBtn?.addEventListener("click", () => {
		responseHistory.length = 0;
		renderResponses();
	});

	sendBtn.addEventListener("click", async () => {
		const url = urlInput.value.trim();
		if (!url) {
			feedbackEl.textContent = "Inbound URL is required.";
			return;
		}
		let parsedPayload;
		try {
			parsedPayload = JSON.parse(payloadInput.value);
		} catch (err) {
			feedbackEl.textContent = `Invalid JSON payload: ${err.message}`;
			return;
		}

		const count = Math.min(20, Math.max(1, Math.floor(Number(repeatInput.value) || 1)));
		const idMode = idModeSelect.value;
		const baseId = deliveryIdInput.value.trim() || generateBucketId();

		sendBtn.disabled = true;
		feedbackEl.textContent = `Sending ${count} request(s)...`;

		try {
			for (let i = 0; i < count; i++) {
				const deliveryId = idMode === "new" ? generateBucketId() : baseId;
				const res = await fetch("/api/webhook/send", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						url,
						authMode: authModeSelect.value,
						secret: secretInput.value,
						payload: parsedPayload,
						deliveryId,
					}),
				});
				const data = await res.json();
				if (!res.ok) {
					responseHistory.unshift({
						ok: false,
						status: res.status,
						durationMs: 0,
						deliveryId,
						body: data.error || JSON.stringify(data),
					});
				} else {
					responseHistory.unshift({
						ok: data.ok,
						status: data.status,
						durationMs: data.durationMs,
						deliveryId,
						body: data.body,
					});
				}
				renderResponses();
			}
			feedbackEl.textContent = `Completed ${count} request(s).`;
		} catch (err) {
			feedbackEl.textContent = `Send error: ${err.message}`;
		} finally {
			sendBtn.disabled = false;
		}
	});

	updateCurlPreview();
}

/**
 * Load the saved field map for a bucket from `localStorage`, falling back to `DEFAULT_FIELD_MAP`.
 *
 * @param {string} bucketId Current bucket identifier.
 * @returns {Record<string, string>} Dotted-path field map.
 */
function loadBucketFieldMap(bucketId) {
	try {
		const raw = localStorage.getItem(`${FIELD_MAP_STORAGE_PREFIX}${bucketId}`);
		if (!raw) return { ...DEFAULT_FIELD_MAP };
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { ...DEFAULT_FIELD_MAP };
		}
		const merged = { ...DEFAULT_FIELD_MAP };
		for (const key of Object.keys(DEFAULT_FIELD_MAP)) {
			if (typeof parsed[key] === "string" && parsed[key].trim()) {
				merged[key] = parsed[key].trim();
			}
		}
		return merged;
	} catch {
		return { ...DEFAULT_FIELD_MAP };
	}
}

/**
 * Save a bucket's field map to `localStorage` (non-secret configuration).
 *
 * @param {string} bucketId Current bucket identifier.
 * @param {Record<string, string>} fieldMap Dotted-path field map.
 */
function saveBucketFieldMap(bucketId, fieldMap) {
	try {
		localStorage.setItem(`${FIELD_MAP_STORAGE_PREFIX}${bucketId}`, JSON.stringify(fieldMap));
	} catch {
		// Ignore storage quota errors
	}
}

/**
 * Format an ISO or date-like timestamp string for display in the Mentions table.
 *
 * @param {string} value Timestamp string.
 * @returns {string} Formatted local date/time or fallback.
 */
function formatMentionTime(value) {
	if (!value) return "—";
	const ms = Date.parse(value);
	if (!Number.isFinite(ms)) return value;
	return new Date(ms).toLocaleString();
}

/**
 * Create a DOM element with optional class name and text content (never uses `innerHTML`).
 *
 * @param {string} tag HTML tag name.
 * @param {string} [className] Optional CSS class name.
 * @param {string} [text] Optional textContent.
 * @returns {HTMLElement} Created element.
 */
function createEl(tag, className = "", text = "") {
	const el = document.createElement(tag);
	if (className) el.className = className;
	if (text !== "") el.textContent = text;
	return el;
}

/**
 * Create an external link element using `safeHttpUrl`, or a muted `"—"` span if unsafe/empty.
 *
 * @param {string} rawUrl Candidate URL.
 * @param {string} [label] Link label text.
 * @returns {HTMLElement} Anchor or span element.
 */
function createSafeLinkEl(rawUrl, label = "View") {
	const safe = safeHttpUrl(rawUrl);
	if (!safe) {
		return createEl("span", "text-muted", "—");
	}
	const a = document.createElement("a");
	a.href = safe;
	a.target = "_blank";
	a.rel = "noopener noreferrer";
	a.className = "mnt-link";
	a.textContent = label;
	a.addEventListener("click", (e) => e.stopPropagation());
	return a;
}

/**
 * Populate a `<select>` element with dynamic options while preserving the current selection.
 *
 * @param {HTMLSelectElement} selectEl Target select element.
 * @param {string} defaultLabel Label for the empty `"all"` option.
 * @param {string[]} values Sorted unique option values.
 */
function syncSelectOptions(selectEl, defaultLabel, values) {
	if (!selectEl) return;
	const current = selectEl.value;
	const frag = document.createDocumentFragment();
	const allOpt = document.createElement("option");
	allOpt.value = "";
	allOpt.textContent = defaultLabel;
	frag.appendChild(allOpt);
	for (const val of values) {
		const opt = document.createElement("option");
		opt.value = val;
		opt.textContent = val;
		frag.appendChild(opt);
	}
	selectEl.replaceChildren(frag);
	if (values.includes(current)) {
		selectEl.value = current;
	} else {
		selectEl.value = "";
	}
}

/**
 * Initialize the Mentions tab: shared bucket state, field map, filters, summary, table, and CSV export.
 *
 * @param {object} sharedState Shared bucket and request polling state.
 */
function initMentionsTab(sharedState) {
	const bucketLabel = document.getElementById("mnt-bucket-id-label");
	const limitNoteEl = document.getElementById("mnt-limit-note");
	const captureUrlInput = document.getElementById("mnt-capture-url");
	const copyUrlBtn = document.getElementById("mnt-copy-url");
	const togglePollBtn = document.getElementById("mnt-toggle-poll");
	const refreshBtn = document.getElementById("mnt-refresh");
	const downloadCsvBtn = document.getElementById("mnt-download-csv");
	const statusEl = document.getElementById("mnt-status");

	const statTotal = document.getElementById("mnt-stat-total");
	const statUsers = document.getElementById("mnt-stat-users");
	const statTop = document.getElementById("mnt-stat-top");
	const statTypes = document.getElementById("mnt-stat-types");

	const searchInput = document.getElementById("mnt-search");
	const filterTypeSelect = document.getElementById("mnt-filter-type");
	const filterPlatformSelect = document.getElementById("mnt-filter-platform");
	const sortSelect = document.getElementById("mnt-sort");
	const includeTestCheckbox = document.getElementById("mnt-include-test");

	const fieldMapInputs = Array.from(document.querySelectorAll("[data-map-key]"));
	const saveMapBtn = document.getElementById("mnt-map-save");
	const resetMapBtn = document.getElementById("mnt-map-reset");
	const tableWrap = document.getElementById("mnt-table-wrap");

	if (!tableWrap || !captureUrlInput) return;

	let activeBucketId = sharedState.bucketId;
	let fieldMap = loadBucketFieldMap(activeBucketId);
	const expandedUsers = new Set();
	let currentGroups = [];

	/**
	 * Sync the field map form inputs with `fieldMap`.
	 */
	function renderFieldMapInputs() {
		for (const input of fieldMapInputs) {
			const key = input.dataset.mapKey;
			input.value = fieldMap[key] || DEFAULT_FIELD_MAP[key] || "";
		}
	}

	/**
	 * Sort grouped mentions according to the selected sort mode.
	 *
	 * @param {ReturnType<typeof groupByUser>} groups Grouped mentions.
	 * @param {string} sortMode `"count" | "latest" | "name"`.
	 * @returns {ReturnType<typeof groupByUser>} Sorted copy.
	 */
	function sortGroups(groups, sortMode) {
		const copy = [...groups];
		if (sortMode === "latest") {
			copy.sort((a, b) => {
				const ta = Date.parse(a.lastAt || "");
				const tb = Date.parse(b.lastAt || "");
				if (Number.isFinite(tb) && Number.isFinite(ta) && tb !== ta) {
					return tb - ta;
				}
				if (Number.isFinite(tb) !== Number.isFinite(ta)) {
					return Number.isFinite(tb) ? 1 : -1;
				}
				return b.count - a.count || a.who.localeCompare(b.who);
			});
		} else if (sortMode === "name") {
			copy.sort((a, b) => a.who.localeCompare(b.who));
		}
		return copy;
	}

	/**
	 * Build the empty-state DOM node explaining expected payload and capture URL.
	 *
	 * @param {string} captureUrl Active bucket capture URL.
	 * @param {boolean} hasRawRequests Whether the bucket has requests that were filtered out.
	 * @returns {HTMLElement} Empty state element.
	 */
	function buildEmptyState(captureUrl, hasRawRequests) {
		const box = createEl("div", "mnt-empty");
		if (hasRawRequests) {
			box.appendChild(createEl("p", "", "No matching mentions found."));
			box.appendChild(
				createEl(
					"small",
					"",
					"Try clearing filters, enabling \"Include test requests\", or adjusting Field names.",
				),
			);
			return box;
		}
		box.appendChild(createEl("p", "", "No social mentions captured yet."));
		box.appendChild(
			createEl(
				"small",
				"",
				"Expected MSuite Social Mention snapshot JSON (platform, interaction_type, username, sender_id, text, permalink, mentioned_at, dedupe_key). To send one, set the Social Mention automation's Send Webhook step to this URL:",
			),
		);
		box.appendChild(document.createElement("br"));
		box.appendChild(createEl("code", "", captureUrl));
		return box;
	}

	/**
	 * Render the Mentions summary, filter options, and expandable grouped table using `textContent`.
	 */
	function render() {
		if (sharedState.bucketId !== activeBucketId) {
			activeBucketId = sharedState.bucketId;
			fieldMap = loadBucketFieldMap(activeBucketId);
			expandedUsers.clear();
			renderFieldMapInputs();
		}

		const captureUrl = `${window.location.origin}/hook/${sharedState.bucketId}`;
		if (bucketLabel) bucketLabel.textContent = sharedState.bucketId;
		captureUrlInput.value = captureUrl;
		if (togglePollBtn) {
			togglePollBtn.textContent = sharedState.paused ? "Resume" : "Pause";
		}

		if (limitNoteEl) {
			limitNoteEl.textContent = sharedState.maxRequestsPerBucket
				? ` Showing the latest ${sharedState.maxRequestsPerBucket} requests; older ones are dropped.`
				: "";
		}

		if (sharedState.loading && sharedState.requestsCache.length === 0) {
			statusEl.textContent = "Loading mentions...";
			tableWrap.replaceChildren(createEl("div", "mnt-empty", "Loading captured requests..."));
			return;
		}

		if (sharedState.errorMessage && sharedState.requestsCache.length === 0) {
			statusEl.textContent = `Error loading requests: ${sharedState.errorMessage}`;
			tableWrap.replaceChildren(createEl("div", "mnt-empty", `Failed to load: ${sharedState.errorMessage}`));
			return;
		}

		if (sharedState.errorMessage) {
			statusEl.textContent = `Error loading requests: ${sharedState.errorMessage}`;
		} else if (statusEl.textContent.startsWith("Loading") || statusEl.textContent.startsWith("Error")) {
			statusEl.textContent = "";
		}

		const includeTest = Boolean(includeTestCheckbox?.checked);
		const extracted = sharedState.requestsCache
			.map((req) => extractMention(req, fieldMap))
			.filter((m) => m !== null && (includeTest || !m.isTest));

		const allTypes = Array.from(new Set(extracted.map((m) => m.type).filter(Boolean))).sort();
		const allPlatforms = Array.from(new Set(extracted.map((m) => m.platform).filter(Boolean))).sort();
		syncSelectOptions(filterTypeSelect, "All types", allTypes);
		syncSelectOptions(filterPlatformSelect, "All platforms", allPlatforms);

		const selectedType = filterTypeSelect?.value || "";
		const selectedPlatform = filterPlatformSelect?.value || "";
		const query = (searchInput?.value || "").trim().toLowerCase();

		const filtered = extracted.filter((m) => {
			if (selectedType && m.type !== selectedType) return false;
			if (selectedPlatform && m.platform !== selectedPlatform) return false;
			if (query) {
				const haystack = `${m.who}\n${m.whoId}\n${m.text}`.toLowerCase();
				if (!haystack.includes(query)) return false;
			}
			return true;
		});

		const grouped = groupByUser(filtered);
		currentGroups = sortGroups(grouped, sortSelect?.value || "count");
		const summary = summarize(currentGroups);

		statTotal.textContent = String(summary.totalMentions);
		statUsers.textContent = String(summary.uniqueUsers);
		statTop.textContent = summary.topUser || "—";
		const typeEntries = Object.entries(summary.byType);
		statTypes.textContent = typeEntries.length
			? typeEntries.map(([k, v]) => `${k}: ${v}`).join(", ")
			: "—";

		if (currentGroups.length === 0) {
			tableWrap.replaceChildren(buildEmptyState(captureUrl, sharedState.requestsCache.length > 0));
			return;
		}

		const table = createEl("table", "mnt-table");
		const thead = document.createElement("thead");
		const headRow = document.createElement("tr");
		for (const label of ["User", "ID", "Count", "Last Mentioned", "Types", "Platform", "Latest Link"]) {
			headRow.appendChild(createEl("th", "", label));
		}
		thead.appendChild(headRow);
		table.appendChild(thead);

		const tbody = document.createElement("tbody");

		for (const group of currentGroups) {
			const isExpanded = expandedUsers.has(group.who);
			const row = createEl("tr", "mnt-group-row");
			row.tabIndex = 0;
			row.setAttribute("aria-expanded", String(isExpanded));

			const toggleRow = () => {
				if (expandedUsers.has(group.who)) {
					expandedUsers.delete(group.who);
				} else {
					expandedUsers.add(group.who);
				}
				render();
			};

			row.addEventListener("click", toggleRow);
			row.addEventListener("keydown", (event) => {
				if (event.key === "Enter" || event.key === " ") {
					event.preventDefault();
					toggleRow();
				}
			});

			const userTd = document.createElement("td");
			const expandSpan = createEl("span", "mnt-expand-cell");
			expandSpan.appendChild(createEl("span", "mnt-caret", isExpanded ? "▾" : "▸"));
			expandSpan.appendChild(createEl("span", "", group.who));
			userTd.appendChild(expandSpan);
			row.appendChild(userTd);

			row.appendChild(createEl("td", "", group.whoId || "—"));
			row.appendChild(createEl("td", "", String(group.count)));
			row.appendChild(createEl("td", "", formatMentionTime(group.lastAt)));
			const typesText = Object.entries(group.types)
				.map(([k, v]) => `${k} (${v})`)
				.join(", ");
			row.appendChild(createEl("td", "", typesText || "—"));
			row.appendChild(createEl("td", "", group.platforms.join(", ") || "—"));

			const linkTd = document.createElement("td");
			linkTd.appendChild(createSafeLinkEl(group.latest?.link || "", "Open"));
			row.appendChild(linkTd);

			tbody.appendChild(row);

			if (isExpanded) {
				const detailRow = createEl("tr", "mnt-detail-row");
				const detailTd = document.createElement("td");
				detailTd.colSpan = 7;

				const list = createEl("ul", "mnt-mention-list");
				for (const m of group.mentions) {
					const item = createEl("li", "mnt-mention-item");
					const meta = createEl("div", "mnt-mention-meta");
					meta.appendChild(createEl("span", "badge badge-subtle", m.type || "mention"));
					if (m.platform) meta.appendChild(createEl("span", "badge badge-subtle", m.platform));
					if (m.isTest) meta.appendChild(createEl("span", "badge badge-accent", "TEST"));
					meta.appendChild(createEl("span", "", formatMentionTime(m.at)));
					if (m.link) {
						meta.appendChild(createSafeLinkEl(m.link, "Open link"));
					}
					item.appendChild(meta);
					item.appendChild(createEl("div", "mnt-mention-text", m.text || "(no text)"));
					list.appendChild(item);
				}

				detailTd.appendChild(list);
				detailRow.appendChild(detailTd);
				tbody.appendChild(detailRow);
			}
		}

		table.appendChild(tbody);
		tableWrap.replaceChildren(table);
	}

	copyUrlBtn?.addEventListener("click", async () => {
		await copyText(captureUrlInput.value);
		statusEl.textContent = "Capture URL copied to clipboard.";
	});

	togglePollBtn?.addEventListener("click", () => {
		const paused = sharedState.togglePaused();
		statusEl.textContent = paused ? "Polling paused." : "Polling resumed.";
	});

	refreshBtn?.addEventListener("click", () => sharedState.fetchRequests({ showLoading: true }));

	downloadCsvBtn?.addEventListener("click", () => {
		const csv = toCsv(currentGroups);
		const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = `mentions-${sharedState.bucketId}.csv`;
		document.body.appendChild(a);
		a.click();
		document.body.removeChild(a);
		URL.revokeObjectURL(url);
		statusEl.textContent = `Downloaded CSV (${currentGroups.length} user group(s)).`;
	});

	for (const el of [searchInput, filterTypeSelect, filterPlatformSelect, sortSelect, includeTestCheckbox]) {
		el?.addEventListener("input", render);
		el?.addEventListener("change", render);
	}

	saveMapBtn?.addEventListener("click", () => {
		const next = { ...DEFAULT_FIELD_MAP };
		for (const input of fieldMapInputs) {
			const key = input.dataset.mapKey;
			const val = input.value.trim();
			if (val) next[key] = val;
		}
		fieldMap = next;
		saveBucketFieldMap(activeBucketId, fieldMap);
		render();
		statusEl.textContent = "Field map applied and saved for this bucket.";
	});

	resetMapBtn?.addEventListener("click", () => {
		fieldMap = { ...DEFAULT_FIELD_MAP };
		saveBucketFieldMap(activeBucketId, fieldMap);
		renderFieldMapInputs();
		render();
		statusEl.textContent = "Field map reset to defaults.";
	});

	renderFieldMapInputs();
	sharedState.subscribe(render);
	render();
}
