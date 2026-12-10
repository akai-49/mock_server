const BUCKET_STORAGE_KEY = "wh_lab_bucket_id";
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
 * Initialize both Webhook Receiver and Inbound Sender tabs.
 */
export function initWebhookLab() {
	initReceiverTab();
	initInboundSenderTab();
}

/**
 * Initialize the Webhook Receiver tab: bucket lifecycle, config form, polling, and detail view.
 */
function initReceiverTab() {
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
	const receiverPanel = document.getElementById("webhook-receiver-tab");

	if (!bucketLabel || !captureUrlInput || !reqListEl) return;

	purgeLegacySecretStorage();

	let bucketId = localStorage.getItem(BUCKET_STORAGE_KEY);
	if (!bucketId || !BUCKET_ID_RE.test(bucketId)) {
		bucketId = generateBucketId();
		localStorage.setItem(BUCKET_STORAGE_KEY, bucketId);
	}

	let paused = false;
	let selectedId = null;
	let requestsCache = [];
	let loading = false;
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
		bucketLabel.textContent = bucketId;
		captureUrlInput.value = `${window.location.origin}/hook/${bucketId}`;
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
			const res = await fetch(`/api/webhook/config?bucket=${encodeURIComponent(bucketId)}`);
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

	/**
	 * Fetch captured requests for the current bucket from `/api/webhook/requests`.
	 *
	 * @param {{ showLoading?: boolean }} [opts] Options.
	 */
	async function fetchRequests({ showLoading = false } = {}) {
		if (loading) return;
		loading = true;
		if (showLoading) {
			reqsStatus.textContent = "Loading captured requests...";
		}
		try {
			const res = await fetch(`/api/webhook/requests?bucket=${encodeURIComponent(bucketId)}`);
			const data = await res.json();
			if (!res.ok) {
				throw new Error(data.error || `HTTP ${res.status}`);
			}
			requestsCache = Array.isArray(data.requests) ? data.requests : [];
			renderDuplicates(data.duplicates || []);
			renderRequests();
			reqsStatus.textContent = "";
		} catch (err) {
			reqsStatus.textContent = `Error loading requests: ${err.message}`;
		} finally {
			loading = false;
		}
	}

	copyUrlBtn?.addEventListener("click", async () => {
		await copyText(captureUrlInput.value);
		urlFeedback.textContent = "Capture URL copied to clipboard.";
	});

	newBucketBtn?.addEventListener("click", () => {
		bucketId = generateBucketId();
		localStorage.setItem(BUCKET_STORAGE_KEY, bucketId);
		selectedId = null;
		requestsCache = [];
		inMemorySecret = "";
		secretEdited = false;
		serverHasSecret = false;
		renderBucketMeta();
		renderDuplicates([]);
		renderRequests();
		loadConfig();
		fetchRequests({ showLoading: true });
		urlFeedback.textContent = `Created new bucket: ${bucketId}`;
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
			bucket: bucketId,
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
			const res = await fetch(`/api/webhook/config?bucket=${encodeURIComponent(bucketId)}`, {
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
		paused = !paused;
		togglePollBtn.textContent = paused ? "Resume" : "Pause";
		reqsStatus.textContent = paused ? "Polling paused." : "Polling resumed.";
	});

	refreshReqsBtn?.addEventListener("click", () => fetchRequests({ showLoading: true }));

	clearReqsBtn?.addEventListener("click", async () => {
		try {
			const res = await fetch(`/api/webhook/requests?bucket=${encodeURIComponent(bucketId)}`, {
				method: "DELETE",
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			requestsCache = [];
			selectedId = null;
			renderDuplicates([]);
			renderRequests();
			reqsStatus.textContent = "Bucket cleared.";
		} catch (err) {
			reqsStatus.textContent = `Clear failed: ${err.message}`;
		}
	});

	renderBucketMeta();
	loadConfig();
	fetchRequests({ showLoading: true });

	setInterval(() => {
		if (paused) return;
		if (receiverPanel && !receiverPanel.hidden) {
			fetchRequests();
		}
	}, POLL_INTERVAL_MS);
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
