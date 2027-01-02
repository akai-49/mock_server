/**
 * The server side of the Calls page. It uses the AI Calling API as an outside application does: the browser talks to
 * this server, and only this server calls the MSuite site, with its API key.
 *
 * `handleCalls` answers this computer only (hosted.js is for Vercel), and calls only the numbers in ALLOWED_PHONES, if there are any. The webhook route is the exception: it
 * also answers through a tunnel, and accepts signed messages only.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { cleanPhone, isE164 } from "../otp_login_check/practice.js";
import { HERE, isFromOurPage, isJson, isLocal, parseObject, readBytes, readPhones } from "../otp_login_check/server.js";

const API = "/api/method/ai_calling.ai_calling.api_v1.";
const SITE_TIMEOUT_SECONDS = 40; // a staff call passes the site, the provider and the voice backend
const MAX_SITE_TIMEOUT_SECONDS = 55; // less than maxDuration in api/[...path].js
const READ_EVERY_SECONDS = 3;
const MAX_READ_EVERY_SECONDS = 60;
const MAX_BODY_BYTES = 64 * 1024; // 30 questions with their descriptions
const MAX_NOTE_FILE_BYTES = 3 * 1024 * 1024; // Vercel takes requests up to 4.5 MB, and base64 adds a third
const MAX_WEBHOOK_AGE_MS = 5 * 60_000;
const WEBHOOKS_KEPT = 50;
const STAFF_ID = "test-lab"; // the staff member's ID in this application, if CALL_STAFF_ID is not set
const START_FIELDS = ["mode", "phone", "name", "external_ref", "idempotency_key"];

/** The routes that read from the API as they are: the API method of each. */
const READS = { "GET get": "get_call", "GET recording": "get_recording_url", "GET notes": "get_notes", "GET note-file": "get_note_file" };
/** The routes that change a note: the API method, and the fields that the page may send. */
const NOTE_ROUTES = {
	"POST note": ["save_note", ["call", "note_ref", "text", "title", "tags", "remind_at"]],
	"POST note-delete": ["delete_note", ["call", "note_ref"]],
	"POST note-file": ["add_note_file", ["call", "note_ref", "file_name", "content"]],
	"POST note-file-delete": ["delete_note_file", ["call", "note_ref", "file"]],
};

/** An answer in the shape of the API's own errors. */
export function refusal(status, code, detail, field) {
	return { status, body: { accepted: false, code, detail, ...(field && { field }) } };
}

/** The answer to a route that is not there. */
export const NOTHING = refusal(404, "NOT_FOUND", "There is nothing here.");

/**
 * Read the settings.
 *
 * @param {Record<string, string | undefined>} env Environment.
 * @param {string} [place] Where a person changes the settings, for the messages.
 * @returns {object|null} The settings; null when CALL_SITE_URL is not set, which means that the page is not in use.
 * @throws {Error} Names the setting that is missing or wrong.
 */
export function readCallConfig(env, place = "calling_check/.env, then restart the lab") {
	const address = (env.CALL_SITE_URL ?? "").trim();
	if (!address) return null;
	/** A setting that must have a value. */
	const required = (name) => {
		const value = (env[name] ?? "").trim();
		if (!value) throw new Error(`Set ${name} in ${place}.`);
		return value;
	};
	/** A whole number of seconds, from 1 to `most`. */
	const seconds = (name, normal, most) => {
		const value = Number((env[name] ?? "").trim() || normal);
		if (!Number.isInteger(value) || value < 1 || value > most) throw new Error(`${name} must be a whole number from 1 to ${most}.`);
		return value;
	};
	const siteUrl = URL.canParse(address) ? new URL(address) : null;
	const isSafe = siteUrl?.protocol === "https:" || (siteUrl?.protocol === "http:" && isLocal(siteUrl.hostname));
	if (!isSafe || siteUrl.username || siteUrl.password) {
		throw new Error("CALL_SITE_URL must start with https://, or be a site on this computer.");
	}
	const fromNumber = cleanPhone(required("CALL_FROM_NUMBER"));
	if (!isE164(fromNumber)) throw new Error("CALL_FROM_NUMBER must have a plus and a country code.");
	const allowedPhones = readPhones(env.ALLOWED_PHONES ?? "");
	if (!allowedPhones) {
		throw new Error("ALLOWED_PHONES must be numbers with a plus and a country code, separated by commas.");
	}
	return {
		siteUrl,
		apiKey: required("CALL_API_KEY"),
		apiSecret: required("CALL_API_SECRET"),
		fromNumber,
		assistant: (env.CALL_ASSISTANT ?? "").trim(),
		allowedPhones,
		webhookSecret: (env.CALL_WEBHOOK_SECRET ?? "").trim(),
		staffId: (env.CALL_STAFF_ID ?? "").trim() || STAFF_ID,
		timeoutMs: 1000 * seconds("CALL_SITE_TIMEOUT_SECONDS", SITE_TIMEOUT_SECONDS, MAX_SITE_TIMEOUT_SECONDS),
		readEverySeconds: seconds("CALL_READ_EVERY_SECONDS", READ_EVERY_SECONDS, MAX_READ_EVERY_SECONDS),
		place,
		webhooks: [],
	};
}

/** Send one request to the site. Resolves to its status and text; rejects if there is no answer. */
function send({ siteUrl, apiKey, apiSecret }, method, path, fields, signal) {
	const isPlain = siteUrl.protocol === "http:";
	return new Promise((resolve, reject) => {
		const request = (isPlain ? http : https).request(
			{
				host: isPlain ? HERE : siteUrl.hostname, // plain http never leaves this computer
				port: siteUrl.port || undefined,
				path,
				method,
				headers: {
					host: siteUrl.host, // tells Frappe which site
					authorization: `token ${apiKey}:${apiSecret}`,
					accept: "application/json",
					...(fields && { "content-type": "application/json" }),
				},
				signal,
			},
			(response) => {
				let text = "";
				response.setEncoding("utf8");
				response.on("data", (part) => (text += part));
				response.on("end", () => resolve({ status: response.statusCode, text }));
				response.on("error", reject);
			},
		);
		request.on("error", reject);
		request.end(fields && JSON.stringify(fields));
	});
}

/**
 * Call one method of the API.
 *
 * @param {object} config Settings.
 * @param {"GET"|"POST"} method HTTP method.
 * @param {string} name API method, with its query.
 * @param {object} [fields] JSON body.
 * @returns {Promise<{status: number, body: object}>} The API's own answer, or 502 NO_ANSWER when there is none.
 */
async function askSite(config, method, name, fields) {
	const signal = AbortSignal.timeout(config.timeoutMs);
	let answer;
	try {
		answer = await send(config, method, API + name, fields, signal);
	} catch {
		return refusal(502, "NO_ANSWER", signal.aborted ? "The site took too long." : "The site can't be reached.");
	}
	const message = parseObject(Buffer.from(answer.text))?.message;
	if (message && typeof message === "object") return { status: answer.status, body: message };
	const why = [401, 403].includes(answer.status) ? "The API key, its secret or its role is wrong." : "Is this the right site?";
	return refusal(502, "NO_ANSWER", `The site answered ${answer.status} without a reply of the API. ${why}`);
}

/** Why a typed number can't be called, or null. An empty ALLOWED_PHONES sets no limit. */
function phoneProblem(config, field, phone) {
	if (!isE164(phone)) return refusal(400, "PHONE_INVALID", "Type the number with a plus and the country code, such as +91.", field);
	if (!config.allowedPhones.size || config.allowedPhones.has(phone)) return null;
	return refusal(403, "PHONE_NOT_ALLOWED", `ALLOWED_PHONES doesn't have this number. Add it, or empty that setting to call any number. It is in ${config.place}.`, field);
}

/** Start a call to the typed number. The number that calls and the assistant come from the settings. */
function startCall(config, fields) {
	const { mode, questions } = fields;
	const [phone, agentPhone] = [fields.phone, fields.agent_phone].map((typed) => (typeof typed === "string" ? cleanPhone(typed) : ""));
	const problem = phoneProblem(config, "phone", phone) ?? (mode === "staff_phone" ? phoneProblem(config, "agent_phone", agentPhone) : null);
	if (problem) return problem;
	if (mode === "staff_phone" && phone === agentPhone) {
		return refusal(400, "SAME_PHONE", "The staff member and the person need two different phones.", "agent_phone");
	}
	const byMode = mode === "ai" ? { assistant: config.assistant, questions } : { agent_ref: config.staffId };
	if (mode === "staff_phone") byMode.agent_phone = agentPhone;
	const common = Object.fromEntries(START_FIELDS.map((name) => [name, fields[name]]));
	return askSite(config, "POST", "start_call", { ...common, phone, from_number: config.fromNumber, ...byMode });
}

/** A login for the browser of the staff member, to receive calls: the address of our own line, or a token for Plivo's phone from an older site. */
async function getLogin(config) {
	const answer = await askSite(config, "POST", "get_phone_login", { agent_ref: config.staffId, number: config.fromNumber, can_rejoin: true, line: true });
	const { token, line_url, expires_in, can_rejoin } = answer.body;
	return token || line_url ? { status: 200, body: { token, line_url, expires_in, can_rejoin } } : answer;
}

/** Save the staff member's personal phone, which rings when nobody answers in the browser. An empty text removes it. */
function saveStaff(config, { phone: typed }) {
	const isEmpty = typeof typed === "string" && !typed.trim();
	const phone = typeof typed === "string" ? cleanPhone(typed) : "";
	const problem = isEmpty ? null : phoneProblem(config, "phone", phone);
	return problem ?? askSite(config, "POST", "save_staff", { agent_ref: config.staffId, phone });
}

/** Change a note. It belongs to the staff member of the settings. */
function changeNote(config, route, fields) {
	const [method, names] = NOTE_ROUTES[route];
	const sent = Object.fromEntries(names.map((name) => [name, fields[name]])); // JSON leaves out what the page did not send
	return askSite(config, "POST", method, method === "save_note" ? { ...sent, agent_ref: config.staffId } : sent);
}

/** Whether a webhook message is from MSuite and new: section 7 of the API guide. */
function isFromMsuite(secret, timestamp = "", rawBody, signature = "") {
	if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp)) > MAX_WEBHOOK_AGE_MS) return false;
	const expected = Buffer.from(createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex"));
	const given = Buffer.from(signature);
	return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Keep a webhook message for the page. */
async function takeWebhook(config, request) {
	const rawBody = await readBytes(request, MAX_BODY_BYTES);
	const { "x-msuite-timestamp": timestamp, "x-msuite-signature": signature } = request.headers;
	if (!rawBody || !isFromMsuite(config.webhookSecret, timestamp, rawBody, signature)) {
		return refusal(401, "BAD_SIGNATURE", "The signature is wrong or the message is old.");
	}
	config.webhooks.unshift({ ...parseObject(rawBody), received_at: new Date().toISOString() });
	config.webhooks.length = Math.min(config.webhooks.length, WEBHOOKS_KEPT);
	return { status: 200, body: { success: true } };
}

/** What the page may know. Never the key or a secret. */
function describe(config) {
	return {
		configured: true,
		site: config.siteUrl.host,
		is_real: config.siteUrl.protocol === "https:", // plain http is a site on this computer
		from_number: config.fromNumber,
		staff_id: config.staffId,
		phones: [...config.allowedPhones],
		can_ask_ai: Boolean(config.assistant),
		has_webhook: Boolean(config.webhookSecret),
		read_every_seconds: config.readEverySeconds,
	};
}

/**
 * Answer a request of the page itself. The caller has checked that the page may ask.
 *
 * @param {object} config Settings from `readCallConfig`.
 * @param {{route: string, query: URLSearchParams, headers: object, readFields: (maxBytes?: number) => Promise<object|null>}} request
 *   `route` is the method and the path after /api/calls/, such as "POST start".
 * @returns {Promise<{status: number, body: object}>} The answer.
 */
export async function answerRoute(config, { route, query, headers, readFields }) {
	if (route === "GET config") return { status: 200, body: describe(config) };
	if (route === "GET webhooks") return { status: 200, body: { webhooks: config.webhooks } };
	if (route === "GET due-notes") return askSite(config, "GET", `get_due_notes?${new URLSearchParams({ agent_ref: config.staffId })}`);
	if (Object.hasOwn(READS, route)) return askSite(config, "GET", `${READS[route]}?${query}`);
	const isNote = Object.hasOwn(NOTE_ROUTES, route);
	if (!isNote && !["POST start", "POST cancel", "POST login", "POST staff"].includes(route)) return NOTHING;
	if (!isJson({ headers })) return refusal(403, "FORBIDDEN", "Send JSON.");
	const fields = await readFields(route === "POST note-file" ? Math.ceil((MAX_NOTE_FILE_BYTES * 4) / 3) + MAX_BODY_BYTES : undefined);
	if (!fields || typeof fields !== "object" || Array.isArray(fields)) return refusal(400, "BAD_REQUEST", "Send a JSON object.");
	if (isNote) return changeNote(config, route, fields);
	if (route === "POST start") return startCall(config, fields);
	if (route === "POST login") return getLogin(config);
	if (route === "POST staff") return saveStaff(config, fields);
	return askSite(config, "POST", "cancel_call", { call: fields.call });
}

/**
 * Answer a request under /api/calls/ of the local lab.
 *
 * @param {object|null} config Settings from `readCallConfig`.
 * @param {http.IncomingMessage} request The request.
 * @returns {Promise<{status: number, body: object}>} The answer.
 */
export async function handleCalls(config, request) {
	const url = new URL(request.url, "http://localhost");
	const isWebhook = request.method === "POST" && url.pathname === "/api/calls/webhook";
	if (isWebhook && config?.webhookSecret) return takeWebhook(config, request);
	if (isWebhook) return NOTHING;
	if (!isFromOurPage(request)) return refusal(403, "FORBIDDEN", "Only the lab's own page, on this computer, may ask.");
	const route = `${request.method} ${url.pathname.slice("/api/calls/".length)}`;
	if (!config) return route === "GET config" ? { status: 200, body: { configured: false } } : NOTHING;
	const readFields = async (maxBytes = MAX_BODY_BYTES) => parseObject(await readBytes(request, maxBytes));
	return answerRoute(config, { route, query: url.searchParams, headers: request.headers, readFields });
}
