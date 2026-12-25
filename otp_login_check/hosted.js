/**
 * The OTP codes page on Vercel: practice codes for everyone, and real codes for whoever types the page's password.
 *
 * Real codes need all five OTP_ settings. They go through one auth, over https, to the listed numbers only. The key
 * stays on the server. The Cloudflare copy doesn't use this file, so it can't send real codes.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { answerPractice, readFields, refusal } from "./practice.js";
import { askAuth, AUTH_TIMEOUT_MS, METHODS, readPhones } from "./server.js";

const NAMES = ["OTP_AUTH_URL", "OTP_AUTH_API_KEY", "OTP_AUTH_API_SECRET", "OTP_ALLOWED_PHONES", "OTP_PAGE_PASSWORD"];
const MIN_PASSWORD_LENGTH = 16; // the page is public, and nothing counts the wrong tries

/**
 * Answer a request under /api/otp/. `env` has the settings. Resolves to `{status, body}`; a real send or check calls
 * auth.
 */
export async function answerHosted({ method, pathname, readBody }, env) {
  const body = method === "POST" ? await readBody().catch(() => null) : null;
  const practice = await answerPractice({ method, pathname, readBody: async () => body });
  const { config, problem } = readHostedConfig(env);
  if (method === "GET" && pathname === "/api/otp/status") {
    const real = config ? { real_codes: config.authUrl.host } : problem ? { real_codes_off: problem } : {};
    return { status: 200, body: { ...practice.body, ...real } };
  }
  const isCall = method === "POST" && Object.hasOwn(METHODS, pathname);
  if (!isCall || !hasPassword(body)) return practice;
  if (!config) return refusal(403, "REAL_CODES_OFF", problem || "This copy has practice codes only. Clear the password.");
  if (!isSame(body.password, config.password)) return refusal(401, "PASSWORD_WRONG", "This password isn't right.");
  return askForReal(config, METHODS[pathname], body);
}

/** Check the fields and the number, then ask auth. */
async function askForReal(config, action, body) {
  const { fields, refused } = readFields(action, body);
  if (refused) return refused;
  if (!config.allowedPhones.has(fields.phone)) {
    return refusal(403, "PHONE_NOT_ALLOWED", "Add this number to OTP_ALLOWED_PHONES in Vercel, then redeploy.");
  }
  return askAuth(config, action, fields, postByHttps);
}

/** The settings as `{config}`, or `{problem}` that names the one to correct. Neither, if none is set. */
function readHostedConfig(env) {
  const [address, apiKey, apiSecret, phones, password] = NAMES.map((name) => (env[name] ?? "").trim());
  if (!(address || apiKey || apiSecret || phones || password)) return {};
  const missing = NAMES.filter((name) => !(env[name] ?? "").trim());
  if (missing.length) return { problem: `Set ${missing.join(", ")} in Vercel, then redeploy.` };
  const authUrl = URL.canParse(address) ? new URL(address) : null;
  if (authUrl?.protocol !== "https:" || authUrl.username || authUrl.password) {
    return { problem: "OTP_AUTH_URL must be a site's address that starts with https://." };
  }
  const allowedPhones = readPhones(phones);
  if (!allowedPhones?.size) {
    return { problem: "OTP_ALLOWED_PHONES must be numbers with a plus and a country code, separated by commas." };
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return { problem: `OTP_PAGE_PASSWORD must have at least ${MIN_PASSWORD_LENGTH} characters.` };
  }
  return { config: { authUrl, apiKey, apiSecret, allowedPhones, password, timeoutMs: AUTH_TIMEOUT_MS } };
}

/** Whether a password was typed. Anything but empty text counts, so that a mistake never passes as practice. */
function hasPassword(body) {
  const password = body?.password ?? "";
  return typeof password !== "string" || password.trim() !== "";
}

/** Compare a typed password in the same time, whatever it is. */
function isSame(typed, password) {
  const digest = (text) => createHash("sha256").update(text).digest();
  return typeof typed === "string" && timingSafeEqual(digest(typed.trim()), digest(password));
}

/** Post to one of auth's code methods. A redirect is not followed: it could take the key to another site. */
async function postByHttps({ authUrl, apiKey, apiSecret }, method, fields, signal) {
  const response = await fetch(new URL(`/api/method/auth.api.v1.codes.${method}`, authUrl), {
    method: "POST",
    redirect: "manual",
    headers: {
      authorization: `token ${apiKey}:${apiSecret}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify(fields),
    signal,
  });
  return { status: response.status, text: await response.text() };
}
