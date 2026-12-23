/**
 * The server side of the OTP codes page. It signs a person in with a code from the `auth` app, as an outside site
 * does: the browser talks to this server, and only this server calls auth.api.v1.codes, with its API key.
 *
 * It answers this computer only, calls an auth on this computer only, and sends codes only to the numbers listed in
 * ALLOWED_PHONES. Real codes send real messages; practice codes use fake_auth.js and send nothing.
 */
import { randomBytes } from "node:crypto";
import http from "node:http";
import { createFakeAuth } from "./fake_auth.js";

export const HERE = "127.0.0.1";
const DEFAULT_PORT = 8012;
const AUTH_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 4096;
const PRACTICE_CODE = "246810";
const E164 = /^\+[1-9][0-9]{7,14}$/;
const METHODS = { "/api/otp/send": "send_code", "/api/otp/verify": "verify_code" };

/** Whether a host name can only mean this computer. */
function isLocal(hostname) {
  return hostname === "localhost" || hostname === HERE || hostname.endsWith(".localhost");
}

/** A number without the spaces, dashes and brackets people type. */
function cleanPhone(raw) {
  return raw.replace(/[\s()-]/g, "");
}

/** Read the settings. Throws an Error that names the one that is missing or refused. */
export function readConfig(env) {
  /** A setting that must have a value. */
  const required = (name) => {
    const value = (env[name] ?? "").trim();
    if (!value) throw new Error(`Set ${name} in otp_login_check/.env.`);
    return value;
  };
  const address = required("AUTH_URL");
  const authUrl = URL.canParse(address) ? new URL(address) : null;
  if (authUrl?.protocol !== "http:" || !isLocal(authUrl.hostname) || authUrl.username || authUrl.password) {
    throw new Error("AUTH_URL must be an auth on this computer, such as http://flavorz.localhost:8002.");
  }
  const port = Number(env.PORT || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a port number.");
  const phones = (env.ALLOWED_PHONES ?? "").split(",").map(cleanPhone).filter(Boolean);
  if (!phones.every((phone) => E164.test(phone))) {
    throw new Error("ALLOWED_PHONES must be numbers with a plus and a country code, separated by commas.");
  }
  return {
    mode: "real",
    port,
    authUrl,
    apiKey: required("AUTH_API_KEY"),
    apiSecret: required("AUTH_API_SECRET"),
    allowedPhones: new Set(phones),
    timeoutMs: AUTH_TIMEOUT_MS,
  };
}

/** A refusal of our own, in the shape auth gives its refusals. */
function refusal(status, errorCode, message) {
  return { status, body: { status: "error", success: false, error_code: errorCode, message } };
}

/** Post to one of auth's code methods. Resolves to its status and text; rejects if it can't, or `signal` aborts. */
function postToAuth({ authUrl, apiKey, apiSecret }, method, fields, signal) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: HERE, // never another computer, whatever the name resolves to
        port: authUrl.port || 80,
        path: `/api/method/auth.api.v1.codes.${method}`,
        method: "POST",
        headers: {
          host: authUrl.host, // tells Frappe which site
          authorization: `token ${apiKey}:${apiSecret}`,
          "content-type": "application/json",
          accept: "application/json",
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
    request.end(JSON.stringify(fields));
  });
}

/** Ask auth, and give back its status and its own reply, or say why there is none. */
async function askAuth(config, method, fields) {
  const signal = AbortSignal.timeout(config.timeoutMs);
  let answer;
  try {
    answer = await postToAuth(config, method, fields, signal);
  } catch {
    const reason = signal.aborted ? "took too long; a code may still arrive" : "can't be reached";
    return refusal(502, "AUTH_UNREACHABLE", `auth ${reason}.`);
  }
  try {
    const { message } = JSON.parse(answer.text);
    if (typeof message?.success === "boolean") return { status: answer.status, body: message };
  } catch {
    // not JSON: answered below
  }
  return refusal(
    502,
    "AUTH_UNREACHABLE",
    `auth answered ${answer.status} without a codes reply. Check AUTH_URL, the API key and its role.`,
  );
}

/**
 * Whether a request comes from our own page: not from another website open in the same browser, and not through a
 * tunnel that makes the lab public to receive webhooks.
 */
function isFromOurPage({ headers }) {
  const host = headers.host ?? "";
  const url = URL.canParse(`http://${host}`) ? new URL(`http://${host}`) : null;
  return (
    Boolean(url && isLocal(url.hostname)) &&
    headers["x-forwarded-for"] === undefined &&
    (headers.origin === undefined || headers.origin === `http://${host}`)
  );
}

/** Whether a request says that it carries JSON. Another website can't say so without our permission. */
function isJson({ headers }) {
  return (headers["content-type"] ?? "").split(";")[0].trim() === "application/json";
}

/** The JSON object a request carries, or null if it is too big or isn't one. */
async function readObject(request) {
  const parts = [];
  let size = 0;
  for await (const part of request) {
    size += part.length;
    if (size <= MAX_BODY_BYTES) parts.push(part); // read to the end, so the refusal can be delivered
  }
  if (size > MAX_BODY_BYTES) return null;
  try {
    const value = JSON.parse(Buffer.concat(parts).toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Check one post and pass it to auth. */
async function passToAuth(config, method, request) {
  const body = await readObject(request);
  const names = method === "send_code" ? ["phone", "channel"] : ["phone", "code", "channel"];
  if (!body || !names.every((name) => typeof body[name] === "string")) {
    return refusal(400, "BAD_REQUEST", `Send JSON text for: ${names.join(", ")}.`);
  }
  const fields = Object.fromEntries(names.map((name) => [name, body[name]]));
  fields.phone = cleanPhone(fields.phone);
  // refused here, not by auth: auth reads some characters as spacing that we don't, which could get round the list
  if (!E164.test(fields.phone)) {
    return refusal(400, "PHONE_INVALID", "Type the number with a plus and the country code, such as +91.");
  }
  if (config.allowedPhones && !config.allowedPhones.has(fields.phone)) {
    return refusal(403, "PHONE_NOT_ALLOWED", "Add this number to ALLOWED_PHONES in .env, then restart.");
  }
  return askAuth(config, method, fields);
}

/**
 * Answer a request under /api/otp/. `config` is readConfig's or practiceConfig's; `allowedPhones` null means any
 * number, for practice only. Resolves to `{status, body}`.
 */
export async function handleOtp(config, request) {
  const forbidden = refusal(403, "FORBIDDEN", "Only the lab's own page, on this computer, may ask.");
  if (!isFromOurPage(request)) return forbidden;
  if (request.method === "GET" && request.url === "/api/otp/status") {
    const { mode, authUrl, practiceCode } = config;
    return { status: 200, body: practiceCode ? { mode, practice_code: practiceCode } : { mode, auth: authUrl.host } };
  }
  if (request.method !== "POST" || !Object.hasOwn(METHODS, request.url)) {
    return refusal(404, "NOT_FOUND", "There is nothing here.");
  }
  if (!isJson(request)) return forbidden;
  try {
    return await passToAuth(config, METHODS[request.url], request);
  } catch {
    return refusal(400, "BAD_REQUEST", "The request was cut off.");
  }
}

/** Settings for practice codes: a fake auth on a free port, which any number may use. Its server is `auth`. */
export async function practiceConfig() {
  const [apiKey, apiSecret] = [randomBytes(8).toString("hex"), randomBytes(8).toString("hex")];
  const auth = createFakeAuth({ code: PRACTICE_CODE, apiKey, apiSecret });
  await new Promise((done) => auth.listen(0, HERE, done));
  const AUTH_URL = `http://localhost:${auth.address().port}`;
  const config = readConfig({ AUTH_URL, AUTH_API_KEY: apiKey, AUTH_API_SECRET: apiSecret });
  return { ...config, mode: "practice", practiceCode: PRACTICE_CODE, allowedPhones: null, auth };
}
