import crypto from "node:crypto";
import net from "node:net";
import { MAX_DELAY_SECONDS, getStore, validateBucketId } from "./store.js";

export const MAX_BODY_BYTES =
	Number(process.env.WEBHOOK_MAX_BODY_BYTES || process.env.MAX_BODY_BYTES) || 256 * 1024;
export const SENDER_TIMEOUT_MS = Number(process.env.SENDER_TIMEOUT_MS) || 10000;
export const SENDER_ALLOWED_HOSTS = (process.env.SENDER_ALLOWED_HOSTS || "")
	.split(",")
	.map((s) => s.trim().toLowerCase())
	.filter(Boolean);

/**
 * Normalize raw headers object so all keys are lowercase strings.
 *
 * @param {Record<string, string | string[] | undefined>} rawHeaders Incoming headers.
 * @returns {Record<string, string>} Lowercase header map.
 */
export function normalizeHeaders(rawHeaders = {}) {
	const out = {};
	for (const [k, v] of Object.entries(rawHeaders)) {
		if (v === undefined) continue;
		out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
	}
	return out;
}

/**
 * Coerce a raw body input (Buffer, Uint8Array, or string) into a Node Buffer.
 *
 * @param {Buffer|Uint8Array|string|undefined} rawBody Raw request body.
 * @returns {Buffer} Body bytes.
 */
function toBodyBuffer(rawBody) {
	if (Buffer.isBuffer(rawBody)) return rawBody;
	if (rawBody instanceof Uint8Array) return Buffer.from(rawBody);
	return Buffer.from(String(rawBody || ""), "utf8");
}

/**
 * Build a JSON hook response descriptor.
 *
 * @param {number} status HTTP status code.
 * @param {unknown} payload JSON-serializable body.
 * @returns {{ status: number, headers: Record<string, string>, rawBody: string }}
 */
function jsonHookResponse(status, payload) {
	return {
		status,
		headers: { "Content-Type": "application/json; charset=utf-8" },
		rawBody: JSON.stringify(payload),
	};
}

/**
 * Create an Error with an attached HTTP status code.
 *
 * @param {string} message Error message.
 * @param {number} [statusCode] HTTP status code.
 * @returns {Error}
 */
function httpError(message, statusCode = 400) {
	const err = new Error(message);
	err.statusCode = statusCode;
	return err;
}

/**
 * Compute hex HMAC-SHA256 for `${timestamp}.${rawBody}` using raw body bytes.
 *
 * @param {string} secret Signing secret.
 * @param {string} timestamp Timestamp string.
 * @param {Buffer|Uint8Array|string} rawBody Raw request body.
 * @returns {string} Lowercase hex digest.
 */
export function computeHmacSignature(secret, timestamp, rawBody) {
	const bodyBuf = toBodyBuffer(rawBody);
	const prefix = Buffer.from(`${timestamp || ""}.`, "utf8");
	return crypto.createHmac("sha256", secret).update(Buffer.concat([prefix, bodyBuf])).digest("hex");
}

/**
 * Verify `X-MSuite-Signature` against `${X-MSuite-Timestamp}.${rawBody}` using `crypto.timingSafeEqual`.
 *
 * @param {object} params Verification inputs.
 * @param {string} params.secret Bucket signing secret.
 * @param {string} params.timestamp Value of `X-MSuite-Timestamp`.
 * @param {string} params.signature Value of `X-MSuite-Signature`.
 * @param {Buffer|Uint8Array|string} params.rawBody Raw request body bytes.
 * @returns {"not-checked"|"missing"|"valid"|"invalid"} Signature verdict.
 */
export function verifyMSuiteSignature({ secret, timestamp, signature, rawBody }) {
	if (!secret) return "not-checked";
	if (!signature || typeof signature !== "string" || !signature.trim()) return "missing";

	const expectedHex = computeHmacSignature(secret, timestamp || "", rawBody);
	const actualHex = signature.trim().toLowerCase();
	const expectedBuf = Buffer.from(expectedHex, "utf8");
	const actualBuf = Buffer.from(actualHex, "utf8");

	if (expectedBuf.length !== actualBuf.length) {
		return "invalid";
	}
	return crypto.timingSafeEqual(expectedBuf, actualBuf) ? "valid" : "invalid";
}

/**
 * Compute timestamp skew in milliseconds (`nowMs - parsedTimestampMs`).
 * Supports Unix seconds, Unix milliseconds, and ISO-8601 strings.
 *
 * @param {string|undefined} timestamp Raw timestamp header value.
 * @param {number} [nowMs] Current epoch time in ms.
 * @returns {number|null} Skew in ms or null if missing/unparseable.
 */
export function computeTimestampSkewMs(timestamp, nowMs = Date.now()) {
	if (!timestamp || typeof timestamp !== "string") return null;
	const trimmed = timestamp.trim();
	if (!trimmed) return null;

	let tsMs = NaN;
	if (/^\d+$/.test(trimmed)) {
		const num = Number(trimmed);
		tsMs = num < 1e12 ? num * 1000 : num;
	} else {
		tsMs = Date.parse(trimmed);
	}
	if (!Number.isFinite(tsMs)) return null;
	return Math.round(nowMs - tsMs);
}

/**
 * Group captured requests by `X-MSuite-Idempotency-Key` and flag duplicates (count > 1).
 *
 * @param {Array<object>} requests Captured request records.
 * @returns {Array<{ key: string, count: number, duplicate: boolean, ids: string[], latestTime: string }>}
 */
export function summarizeDuplicates(requests = []) {
	const groups = new Map();
	for (const req of requests) {
		const key = req?.verdict?.idempotencyKey;
		if (!key) continue;
		const existing = groups.get(key) || {
			key,
			count: 0,
			duplicate: false,
			ids: [],
			latestTime: req.time || "",
		};
		existing.count += 1;
		existing.duplicate = existing.count > 1;
		if (req.id) existing.ids.push(req.id);
		groups.set(key, existing);
	}
	return Array.from(groups.values());
}

/**
 * Extract bucket id from a `/hook/<bucket>[/...]` pathname.
 *
 * @param {string} pathname Request URL pathname.
 * @returns {string|null} Bucket id or null if path is not `/hook/...`.
 */
export function extractBucketFromHookPath(pathname) {
	if (!pathname.startsWith("/hook/")) return null;
	const rest = pathname.slice("/hook/".length);
	const slashIdx = rest.indexOf("/");
	return slashIdx === -1 ? rest : rest.slice(0, slashIdx);
}

/**
 * Try parsing a UTF-8 body string as JSON, returning null if invalid or empty.
 *
 * @param {string} text Raw UTF-8 text.
 * @returns {unknown|null} Parsed JSON value or null.
 */
function tryParseJson(text) {
	const trimmed = text.trim();
	if (!trimmed) return null;
	try {
		return JSON.parse(trimmed);
	} catch {
		return null;
	}
}

/**
 * Handle `/hook/<bucket>[/...]` capture requests across Node, Vercel, and Cloudflare Workers.
 *
 * @param {object} params Capture parameters.
 * @param {string} params.method HTTP method.
 * @param {string} params.pathname URL pathname.
 * @param {Record<string, string>} [params.query] Query parameters.
 * @param {Record<string, string | string[] | undefined>} [params.headers] Request headers.
 * @param {Buffer|Uint8Array|string} [params.rawBody] Raw request body bytes.
 * @param {object} [params.store] Storage backend.
 * @param {number} [params.maxBodyBytes] Max allowed body size in bytes.
 * @param {boolean} [params.oversized] Whether a streaming reader already detected an oversized body.
 * @param {number} [params.oversizedBytes] Byte count observed when streaming stopped.
 * @param {boolean} [params.canDropSocket] Whether runtime supports raw socket destruction.
 * @param {Record<string, string | undefined>} [params.env] Optional env bindings.
 * @returns {Promise<{ status: number, headers: Record<string, string>, rawBody: string, dropConnection?: boolean } | null>}
 */
export async function dispatchWebhookRoute({
	method,
	pathname,
	query = {},
	headers = {},
	rawBody = Buffer.alloc(0),
	store,
	maxBodyBytes = MAX_BODY_BYTES,
	oversized = false,
	oversizedBytes,
	canDropSocket = false,
	env = {},
}) {
	const rawBucket = extractBucketFromHookPath(pathname);
	if (rawBucket === null) return null;

	let bucket;
	try {
		bucket = validateBucketId(rawBucket);
	} catch (err) {
		return jsonHookResponse(400, { ok: false, error: err.message });
	}

	const activeStore = store || getStore(env);
	const normHeaders = normalizeHeaders(headers);
	const bodyBuf = toBodyBuffer(rawBody);

	const cfg = await activeStore.getConfig(bucket);
	const nowMs = Date.now();
	const tsHeader = normHeaders["x-msuite-timestamp"] || "";
	const sigHeader = normHeaders["x-msuite-signature"] || "";
	const idempotencyKey = normHeaders["x-msuite-idempotency-key"] || null;
	const testMode = String(normHeaders["x-msuite-test"] || "").toLowerCase() === "true";

	const observedBytes =
		typeof oversizedBytes === "number" && Number.isFinite(oversizedBytes)
			? oversizedBytes
			: bodyBuf.byteLength;

	if (oversized || bodyBuf.byteLength > maxBodyBytes) {
		const markerRecord = {
			id: crypto.randomUUID(),
			time: new Date(nowMs).toISOString(),
			method: String(method || "GET").toUpperCase(),
			path: pathname,
			query,
			headers: normHeaders,
			rawBody: "",
			bodyBytes: observedBytes,
			oversized: true,
			parsedJson: null,
			verdict: {
				signature: "not-checked",
				timestampSkewMs: computeTimestampSkewMs(tsHeader, nowMs),
				testMode,
				idempotencyKey,
			},
		};
		await activeStore.pushRequest(bucket, markerRecord);
		return jsonHookResponse(413, {
			ok: false,
			error: `Payload exceeds ${maxBodyBytes} byte limit.`,
			maxBodyBytes,
		});
	}

	const rawText = bodyBuf.toString("utf8");
	const record = {
		id: crypto.randomUUID(),
		time: new Date(nowMs).toISOString(),
		method: String(method || "GET").toUpperCase(),
		path: pathname,
		query,
		headers: normHeaders,
		rawBody: rawText,
		bodyBytes: bodyBuf.byteLength,
		oversized: false,
		parsedJson: tryParseJson(rawText),
		verdict: {
			signature: verifyMSuiteSignature({
				secret: cfg.secret,
				timestamp: tsHeader,
				signature: sigHeader,
				rawBody: bodyBuf,
			}),
			timestampSkewMs: computeTimestampSkewMs(tsHeader, nowMs),
			testMode,
			idempotencyKey,
		},
	};

	await activeStore.pushRequest(bucket, record);

	if (await activeStore.consumeDrop(bucket)) {
		if (canDropSocket) {
			return { status: 0, headers: {}, rawBody: "", dropConnection: true };
		}
		return jsonHookResponse(504, {
			ok: false,
			dropped: true,
			error: "Runtime does not support raw socket drop; returned 504 instead.",
		});
	}

	if (await activeStore.consumeFail(bucket)) {
		return jsonHookResponse(503, { ok: false, error: "Simulated 503 failure (fail_next)." });
	}

	const delaySeconds = Math.min(Math.max(0, Number(cfg.delaySeconds) || 0), MAX_DELAY_SECONDS);
	if (delaySeconds > 0) {
		await new Promise((resolve) => setTimeout(resolve, delaySeconds * 1000));
	}

	const replyBody = typeof cfg.replyBody === "string" ? cfg.replyBody : '{"ok":true}';
	const isJsonReply = tryParseJson(replyBody) !== null;
	return {
		status: cfg.replyStatus || 200,
		headers: {
			"Content-Type": isJsonReply ? "application/json; charset=utf-8" : "text/plain; charset=utf-8",
		},
		rawBody: replyBody,
	};
}

/**
 * Check whether an IPv4 address string falls in loopback, private, or link-local ranges.
 *
 * @param {string} ip IPv4 address.
 * @returns {boolean} True if private or reserved.
 */
function isPrivateIpv4(ip) {
	const parts = ip.split(".").map(Number);
	if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
		return true;
	}
	const [a, b] = parts;
	if (a === 0 || a === 10 || a === 127) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 168) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	return false;
}

/**
 * Expand an IPv6 address into 8 lowercase 4-hex-digit groups, handling `::` and embedded IPv4.
 *
 * @param {string} ip Raw IPv6 string.
 * @returns {number[] | null} Array of 8 16-bit group integers or null if invalid.
 */
function parseIpv6Groups(ip) {
	let work = ip.toLowerCase();
	const zoneIdx = work.indexOf("%");
	if (zoneIdx !== -1) work = work.slice(0, zoneIdx);

	const lastColon = work.lastIndexOf(":");
	if (lastColon !== -1 && work.slice(lastColon + 1).includes(".")) {
		const ipv4Part = work.slice(lastColon + 1);
		const octets = ipv4Part.split(".").map(Number);
		if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
			return null;
		}
		const hi = ((octets[0] << 8) | octets[1]).toString(16);
		const lo = ((octets[2] << 8) | octets[3]).toString(16);
		work = `${work.slice(0, lastColon)}:${hi}:${lo}`;
	}

	const halves = work.split("::");
	if (halves.length > 2) return null;

	const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
	const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
	const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
	if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

	const full = [...left, ...Array(missing).fill("0"), ...right];
	if (full.length !== 8) return null;

	const groups = full.map((g) => Number.parseInt(g, 16));
	if (groups.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
	return groups;
}

/**
 * Check whether an IPv6 address is loopback, unspecified, link-local, ULA, or IPv4-mapped private.
 *
 * @param {string} ip IPv6 address string.
 * @returns {boolean} True if blocked.
 */
function isPrivateIpv6(ip) {
	const groups = parseIpv6Groups(ip);
	if (!groups) return true;
	const isZeroPrefix = groups.slice(0, 7).every((g) => g === 0);
	if (isZeroPrefix && (groups[7] === 0 || groups[7] === 1)) return true;

	// IPv4-mapped IPv6 (::ffff:0:0/96)
	if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
		const ipv4 = [
			(groups[6] >> 8) & 0xff,
			groups[6] & 0xff,
			(groups[7] >> 8) & 0xff,
			groups[7] & 0xff,
		].join(".");
		return isPrivateIpv4(ipv4);
	}

	const first = groups[0];
	// ULA fc00::/7
	if ((first & 0xfe00) === 0xfc00) return true;
	// Link-local fe80::/10
	if ((first & 0xffc0) === 0xfe80) return true;
	return false;
}

/**
 * Check whether a hostname is a loopback, private IP, or local domain.
 *
 * @param {string} hostname URL hostname (without brackets for IPv6).
 * @returns {boolean} True if blocked by SSRF guard.
 */
export function isBlockedHost(hostname) {
	const clean = String(hostname || "")
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "");
	if (!clean) return true;
	if (
		clean === "localhost" ||
		clean.endsWith(".localhost") ||
		clean.endsWith(".local") ||
		clean.endsWith(".internal")
	) {
		return true;
	}
	const ipVer = net.isIP(clean);
	if (ipVer === 4) return isPrivateIpv4(clean);
	if (ipVer === 6) return isPrivateIpv6(clean);
	return false;
}

let cachedDnsLookup;

/**
 * Lazily resolve Node's `dns.lookup` when available (returns null in runtimes without DNS support).
 *
 * @returns {Promise<((hostname: string, opts: { all: true }) => Promise<Array<{ address: string, family: number }>>) | null>}
 */
async function getDefaultDnsLookup() {
	if (cachedDnsLookup !== undefined) return cachedDnsLookup;
	try {
		const dns = await import("node:dns/promises");
		if (typeof dns.lookup === "function") {
			cachedDnsLookup = (hostname, opts) => dns.lookup(hostname, opts);
			return cachedDnsLookup;
		}
	} catch {
		// Runtime does not expose node:dns/promises (e.g., Cloudflare Workers)
	}
	cachedDnsLookup = null;
	return null;
}

/**
 * Resolve a hostname via DNS and reject if any returned IP is private, loopback, link-local, CGNAT, unspecified, or metadata.
 *
 * @param {string} hostname Target hostname.
 * @param {(hostname: string, opts: { all: true }) => Promise<Array<{ address: string, family?: number }>>} [dnsLookupFn] Optional DNS lookup function.
 * @returns {Promise<void>}
 */
export async function assertPublicDnsResolution(hostname, dnsLookupFn) {
	const clean = String(hostname || "")
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "");
	if (net.isIP(clean) !== 0) return;

	const lookup = dnsLookupFn || (await getDefaultDnsLookup());
	if (!lookup) return;

	let answers;
	try {
		answers = await lookup(clean, { all: true });
	} catch (err) {
		if (String(err?.message || "").toLowerCase().includes("not implemented")) {
			return;
		}
		throw httpError(`Failed to resolve target host ${hostname}.`, 400);
	}

	if (!Array.isArray(answers) || answers.length === 0) {
		throw httpError(`Target host ${hostname} did not resolve to any IP address.`, 400);
	}

	for (const entry of answers) {
		const addr = typeof entry === "string" ? entry : entry?.address;
		if (!addr || isBlockedHost(addr)) {
			throw httpError("Target host resolved to a blocked private, loopback, or metadata IP.", 400);
		}
	}
}

/**
 * Validate an outbound webhook target URL against protocol, SSRF, and optional allow-list rules.
 *
 * @param {string} rawUrl Target URL.
 * @param {string[]} [allowedHosts] Optional host allow-list.
 * @returns {URL} Validated URL object.
 * @throws {Error} With `statusCode = 400` if invalid or blocked.
 */
export function validateOutboundUrl(rawUrl, allowedHosts = SENDER_ALLOWED_HOSTS) {
	let parsed;
	try {
		parsed = new URL(String(rawUrl || ""));
	} catch {
		throw httpError("Invalid target URL.");
	}

	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw httpError("Only http:// and https:// URLs are allowed.");
	}

	if (isBlockedHost(parsed.hostname)) {
		throw httpError("Private, loopback, and local hostnames are blocked.");
	}

	if (Array.isArray(allowedHosts) && allowedHosts.length > 0) {
		const hostLower = parsed.hostname.toLowerCase();
		if (!allowedHosts.includes(hostLower)) {
			throw httpError(`Host ${parsed.hostname} is not in SENDER_ALLOWED_HOSTS.`);
		}
	}

	return parsed;
}

/**
 * Send a signed or Bearer-authenticated inbound webhook POST server-side.
 *
 * @param {object} params Inbound send parameters.
 * @param {string} params.url Target public URL.
 * @param {"signature"|"bearer"} [params.authMode] Auth mode.
 * @param {string} [params.secret] Signing secret or Bearer token (never logged/returned).
 * @param {unknown} params.payload JSON payload object or raw JSON string.
 * @param {string} [params.deliveryId] Optional `X-MSuite-Idempotency-Key`.
 * @param {typeof fetch} [params.fetchFn] Fetch implementation.
 * @param {(hostname: string, opts: { all: true }) => Promise<Array<{ address: string, family?: number }>>} [params.dnsLookupFn] Optional DNS lookup override.
 * @param {string[]} [params.allowedHosts] Optional host allow-list.
 * @returns {Promise<{ ok: boolean, status: number, body: string, durationMs: number }>}
 */
export async function sendInboundWebhook({
	url,
	authMode = "signature",
	secret = "",
	payload,
	deliveryId = "",
	fetchFn = fetch,
	dnsLookupFn,
	allowedHosts = SENDER_ALLOWED_HOSTS,
}) {
	const parsedUrl = validateOutboundUrl(url, allowedHosts);
	await assertPublicDnsResolution(parsedUrl.hostname, dnsLookupFn);

	let rawBody;
	if (typeof payload === "string") {
		JSON.parse(payload);
		rawBody = payload;
	} else {
		rawBody = JSON.stringify(payload ?? {});
	}

	const headers = {
		"Content-Type": "application/json",
	};
	if (deliveryId && String(deliveryId).trim()) {
		headers["X-MSuite-Idempotency-Key"] = String(deliveryId).trim();
	}

	if (authMode === "bearer") {
		if (secret) {
			headers.Authorization = `Bearer ${secret}`;
		}
	} else {
		const ts = String(Math.floor(Date.now() / 1000));
		headers["X-MSuite-Timestamp"] = ts;
		if (secret) {
			headers["X-MSuite-Signature"] = computeHmacSignature(secret, ts, rawBody);
		}
	}

	const start = Date.now();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), SENDER_TIMEOUT_MS);

	try {
		const res = await fetchFn(parsedUrl.toString(), {
			method: "POST",
			headers,
			body: rawBody,
			redirect: "manual",
			signal: controller.signal,
		});
		const bodyText = await res.text();
		return {
			ok: res.ok,
			status: res.status,
			body: bodyText,
			durationMs: Date.now() - start,
		};
	} finally {
		clearTimeout(timer);
	}
}
