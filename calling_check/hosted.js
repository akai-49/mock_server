/**
 * The Calls page on Vercel. The page is public, so every calling route needs the page's password, and only the numbers
 * in ALLOWED_PHONES can be called. All settings are environment variables of the Vercel project.
 *
 * The Cloudflare copy doesn't use this file, so it can't start calls.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { parseObject } from "../otp_login_check/server.js";
import { answerRoute, NOTHING, readCallConfig, refusal } from "./server.js";

const MIN_PASSWORD_LENGTH = 16; // the page is public, and nothing counts the wrong tries
const PLACE = "Vercel";
const SETTINGS = ["CALL_SITE_URL", "CALL_API_KEY", "CALL_API_SECRET", "CALL_FROM_NUMBER", "ALLOWED_PHONES", "CALL_PAGE_PASSWORD"];

/**
 * Answer a request under /api/calls/ of the hosted lab.
 *
 * @param {{method: string, pathname: string, query: object, headers: object, readBody: () => Promise<unknown>}} request The request.
 * @param {Record<string, string | undefined>} env The settings.
 * @returns {Promise<{status: number, body: object}>} The answer. A real start calls a phone.
 */
export async function answerHostedCalls({ method, pathname, query, headers, readBody }, env) {
	const route = `${method} ${pathname.slice("/api/calls/".length)}`;
	const { config, password, problem } = readHostedConfig(env);
	if (!config) return route === "GET config" ? { status: 200, body: { configured: false, problem } } : NOTHING;
	const typed = headers["x-lab-password"];
	if (!isSame(typed, password)) {
		if (route === "GET config" && !typed) return { status: 200, body: { configured: true, needs_password: true } };
		return refusal(401, "PASSWORD_WRONG", "This password isn't right.");
	}
	const readFields = async () => {
		const body = await readBody().catch(() => null);
		return typeof body === "string" ? parseObject(Buffer.from(body)) : body;
	};
	return answerRoute(config, { route, query: new URLSearchParams(query), headers, readFields });
}

/** The settings as `{config, password}`, or `{problem}` that names the one to correct. Neither, if none is set. */
function readHostedConfig(env) {
	const valueOf = (name) => (env[name] ?? "").trim();
	if (!SETTINGS.some(valueOf)) return {};
	const missing = SETTINGS.filter((name) => !valueOf(name));
	if (missing.length) return { problem: `Set ${missing.join(", ")} in ${PLACE}, then redeploy.` };
	const password = valueOf("CALL_PAGE_PASSWORD");
	if (password.length < MIN_PASSWORD_LENGTH) {
		return { problem: `CALL_PAGE_PASSWORD must have at least ${MIN_PASSWORD_LENGTH} characters.` };
	}
	try {
		const config = readCallConfig(env, PLACE);
		if (config.siteUrl.protocol !== "https:") return { problem: "CALL_SITE_URL must start with https://." };
		// copies of the function share no memory, so webhook messages belong on the Receive page
		return { config: { ...config, webhookSecret: "" }, password };
	} catch (error) {
		return { problem: error.message };
	}
}

/** Compare the typed password, which the page sends URL-encoded, in the same time whatever it is. */
function isSame(typed, password) {
	const digest = (text) => createHash("sha256").update(text).digest();
	return typeof typed === "string" && timingSafeEqual(digest(typed), digest(encodeURIComponent(password)));
}
