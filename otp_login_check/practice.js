/**
 * Practice codes: the answers of auth's codes API, with nothing sent to anyone. Used by the fake auth, and by the
 * hosted copies of the lab, which have no other way to answer. It needs nothing from Node.js.
 *
 * Numbers that fail on purpose: one ending in 429 is limited, one ending in 503 finds the provider down.
 */
export const PRACTICE_CODE = "246810";
const E164 = /^\+[1-9][0-9]{7,14}$/;
const CHANNELS = ["sms", "whatsapp"];
const ACTIONS = { "/api/otp/send": "send_code", "/api/otp/verify": "verify_code" };

/** A number without the spaces, dashes and brackets people type. */
export function cleanPhone(raw) {
  return raw.replace(/[\s()-]/g, "");
}

/** Whether a number is a plus, the country code and the number. */
export function isE164(phone) {
  return E164.test(phone);
}

/** A refusal in the shape auth gives it. */
export function refusal(status, errorCode, message) {
  return { status, body: { status: "error", success: false, error_code: errorCode, message } };
}

/**
 * Answer "send_code" or "verify_code" as auth would. `waiting`, a Set, remembers which numbers have a code, so that
 * a code works once; without it, the right code always works.
 */
export function answerAsAuth(action, { phone, channel = "sms", code: typed }, { code, waiting }) {
  if (!isE164(phone ?? "")) {
    return refusal(400, "PHONE_INVALID", "Send the number as E.164: a plus, the country code and the number.");
  }
  if (!CHANNELS.includes(channel)) {
    return refusal(400, "CHANNEL_INVALID", `Channel must be one of: ${CHANNELS.join(", ")}.`);
  }
  if (phone.endsWith("429")) {
    return refusal(429, "CODE_LIMITED", "Too many codes for this number. Try again later.");
  }
  if (phone.endsWith("503")) {
    return refusal(503, "CODE_PROVIDER_UNAVAILABLE", "Codes can't be sent right now.");
  }
  const entry = `${channel}:${phone}`;
  if (action === "send_code") {
    waiting?.add(entry);
    const masked = `${phone.slice(0, 2)}******${phone.slice(-5)}`;
    return { status: 200, body: { status: "success", success: true, masked_phone: masked, channel } };
  }
  if (typed !== code || (waiting && !waiting.delete(entry))) {
    return refusal(401, "CODE_INVALID", "This code isn't right, or it has expired.");
  }
  return { status: 200, body: { status: "success", success: true, verified: true } };
}

/** The text fields that a call must have, or a refusal: `{fields}` or `{refused}`. The number comes back clean. */
export function readFields(action, body) {
  const names = action === "send_code" ? ["phone", "channel"] : ["phone", "code", "channel"];
  if (!body || !names.every((name) => typeof body[name] === "string")) {
    return { refused: refusal(400, "BAD_REQUEST", `Send JSON text for: ${names.join(", ")}.`) };
  }
  const fields = Object.fromEntries(names.map((name) => [name, body[name]]));
  fields.phone = cleanPhone(fields.phone);
  if (!isE164(fields.phone)) {
    return { refused: refusal(400, "PHONE_INVALID", "Type the number with a plus and the country code, such as +91.") };
  }
  return { fields };
}

/**
 * Answer a request under /api/otp/ in a hosted copy. It never calls an auth. It remembers nothing, because the next
 * request can reach another copy of the function. Resolves to `{status, body}`.
 */
export async function answerPractice({ method, pathname, readBody }) {
  if (method === "GET" && pathname === "/api/otp/status") {
    return { status: 200, body: { mode: "practice", practice_code: PRACTICE_CODE } };
  }
  if (method !== "POST" || !Object.hasOwn(ACTIONS, pathname)) return refusal(404, "NOT_FOUND", "There is nothing here.");
  const action = ACTIONS[pathname];
  const { fields, refused } = readFields(action, await readBody().catch(() => null));
  return refused ?? answerAsAuth(action, fields, { code: PRACTICE_CODE });
}
