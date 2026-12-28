/**
 * The Calls page on Vercel. A person types the settings on the page. They stay in that person's browser, in a cookie
 * that no script can read, and this server stores nothing. So the public page calls nobody without someone's own API key.
 *
 * The Cloudflare copy doesn't use this file, so it can't start calls.
 */
import { isJson, parseObject } from "../otp_login_check/server.js";
import { assertPublicDnsResolution, isBlockedHost } from "../webhook.js";
import { answerRoute, NOTHING, readCallConfig, refusal } from "./server.js";

const COOKIE = "__Secure-lab-calls";
const COOKIE_DAYS = 7;
const MAX_COOKIE_LENGTH = 3800; // a browser drops a cookie over 4096 bytes, with its name and attributes
const SECRETS = ["CALL_API_KEY", "CALL_API_SECRET"];
/** The settings, with their names on the form. */
const LABELS = {
	CALL_SITE_URL: "Site address",
	CALL_API_KEY: "API key",
	CALL_API_SECRET: "API secret",
	CALL_FROM_NUMBER: "From number",
	CALL_ASSISTANT: "Assistant ID",
	ALLOWED_PHONES: "Only these phones can be called",
	CALL_STAFF_ID: "Staff ID",
	CALL_SITE_TIMEOUT_SECONDS: "Wait for the site",
	CALL_READ_EVERY_SECONDS: "Read the call every",
};
const NAMES = Object.keys(LABELS);
const OPTIONAL = ["CALL_ASSISTANT", "ALLOWED_PHONES", "CALL_STAFF_ID", "CALL_SITE_TIMEOUT_SECONDS", "CALL_READ_EVERY_SECONDS"];

/**
 * Answer a request under /api/calls/ of the hosted lab.
 *
 * @param {{method: string, pathname: string, query: object, headers: object, readBody: () => Promise<unknown>}} request The request.
 * @param {(cookie: string) => void} setCookie Sends a Set-Cookie header with the answer.
 * @returns {Promise<{status: number, body: object}>} The answer. A start calls a real phone.
 */
export async function answerHostedCalls({ method, pathname, query, headers, readBody }, setCookie) {
	const route = `${method} ${pathname.slice("/api/calls/".length)}`;
	const readFields = async () => {
		const body = await readBody().catch(() => null);
		return typeof body === "string" ? parseObject(Buffer.from(body)) : body;
	};
	const saved = readCookie(headers.cookie);
	if (["POST settings", "POST forget"].includes(route)) {
		if (!isJson({ headers })) return refusal(403, "FORBIDDEN", "Send JSON.");
		if (route === "POST settings") return saveSettings(await readFields(), saved, setCookie);
		setCookie(cookieOf("", 0));
		return { status: 200, body: { success: true } };
	}
	const { config, problem } = saved ? await check(saved) : {};
	if (route === "GET config") {
		if (!saved) return { status: 200, body: { configured: false, needs_settings: true } };
		const shown = Object.fromEntries(NAMES.filter((name) => !SECRETS.includes(name)).map((name) => [name, saved[name]]));
		if (!config) return { status: 200, body: { configured: false, needs_settings: true, settings: shown, problem: problem.body.detail } };
		const answer = await answerRoute(config, { route });
		return { ...answer, body: { ...answer.body, settings: shown } };
	}
	if (!saved) return NOTHING;
	if (!config) return refusal(502, "NO_ANSWER", problem.body.detail);
	const answer = await answerRoute(config, { route, query: new URLSearchParams(query), headers, readFields });
	return { ...answer, body: withLabels(answer.body) };
}

/** Check the typed settings and send them back as the cookie. An empty key or secret keeps the saved one of this site. */
async function saveSettings(typed, saved, setCookie) {
	if (!typed || typeof typed !== "object" || Array.isArray(typed)) return refusal(400, "BAD_REQUEST", "Send a JSON object.");
	const settings = Object.fromEntries(NAMES.map((name) => [name, String(typed[name] ?? "").trim()]));
	if (saved?.CALL_SITE_URL === settings.CALL_SITE_URL) {
		for (const name of SECRETS) settings[name] ||= saved[name];
	}
	const { problem } = await check(settings);
	if (problem) return problem;
	const value = Buffer.from(JSON.stringify(settings)).toString("base64url");
	if (value.length > MAX_COOKIE_LENGTH) return refusal(400, "BAD_SETTING", "The settings are too long. Shorten the list of phones.");
	setCookie(cookieOf(value, COOKIE_DAYS * 24 * 60 * 60));
	return { status: 200, body: { success: true } };
}

/** Read settings as `{config}`, or `{problem}`: a refusal that names the field to correct. */
async function check(settings) {
	/** A refusal about one field. */
	const wrong = (field, detail) => {
		const problem = refusal(400, "BAD_SETTING", detail);
		return { problem: { ...problem, body: { ...withLabels(problem.body), field } } };
	};
	const missing = NAMES.find((name) => !settings[name] && !OPTIONAL.includes(name));
	if (missing) return wrong(missing, `Fill in ${missing}.`);
	const unclean = SECRETS.find((name) => !/^[\x21-\x7e]+$/.test(settings[name]));
	if (unclean) return wrong(unclean, `${unclean} has a space or a letter that a key can't have.`);
	let config;
	try {
		config = readCallConfig(settings, "the settings of this page");
	} catch (error) {
		return wrong(NAMES.find((name) => error.message.includes(name)), error.message);
	}
	const { protocol, hostname } = config.siteUrl;
	const isPublic = protocol === "https:" && !isBlockedHost(hostname) && (await assertPublicDnsResolution(hostname).then(() => true, () => false));
	if (!isPublic) return wrong("CALL_SITE_URL", "CALL_SITE_URL must start with https:// and lead to a public site that exists.");
	return { config };
}

/** The same answer, with the names on the form in its text. */
function withLabels(body) {
	if (typeof body.detail !== "string") return body;
	return { ...body, detail: NAMES.reduce((text, name) => text.replaceAll(name, LABELS[name]), body.detail) };
}

/** The Set-Cookie header. Only our own page sends the cookie back, and only to the calling routes. */
function cookieOf(value, seconds) {
	return `${COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/api/calls/; Max-Age=${seconds}`;
}

/** The settings in the cookie header; null if there are none, or if they aren't ours. */
function readCookie(header = "") {
	const found = header.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`));
	const saved = found && parseObject(Buffer.from(found.slice(COOKIE.length + 1), "base64url"));
	return saved && NAMES.every((name) => typeof saved[name] === "string") ? saved : null;
}
