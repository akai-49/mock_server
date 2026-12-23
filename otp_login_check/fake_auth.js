/**
 * A stand-in for the `auth` app's codes API (auth.api.v1.codes). It answers with the same replies and statuses, and
 * sends nothing to anyone.
 *
 * Numbers that fail on purpose: one ending in 429 is limited, one ending in 503 finds the provider down.
 */
import http from "node:http";

const METHOD = "/api/method/auth.api.v1.codes.";
const E164 = /^\+[1-9][0-9]{7,14}$/;
const CHANNELS = ["sms", "whatsapp"];

/** A refusal in the shape auth gives it. */
function refusal(status, errorCode, message) {
  return { status, message: { status: "error", success: false, error_code: errorCode, message } };
}

/** The JSON a request carries, or null if it is none. */
async function readJson(request) {
  request.setEncoding("utf8");
  let text = "";
  try {
    for await (const part of request) text += part;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Make the fake auth. `code` is the one every number gets; the key and secret are the only ones it accepts.
 * The server's `sent` lists what would have been sent: `{phone, channel}`.
 */
export function createFakeAuth({ code, apiKey, apiSecret }) {
  const waiting = new Set();
  const sent = [];

  /** The answer to one call, as auth would give it. */
  function answer(action, { phone, channel = "sms", code: typed }) {
    if (!E164.test(phone ?? "")) {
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
      waiting.add(entry);
      sent.push({ phone, channel });
      const masked = `${phone.slice(0, 2)}******${phone.slice(-5)}`;
      return { status: 200, message: { status: "success", success: true, masked_phone: masked } };
    }
    if (typed !== code || !waiting.delete(entry)) {
      return refusal(401, "CODE_INVALID", "This code isn't right, or it has expired.");
    }
    return { status: 200, message: { status: "success", success: true, verified: true } };
  }

  const server = http.createServer(async (request, response) => {
    /** Send `body` as JSON. */
    const reply = (status, body) =>
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const body = await readJson(request);
    const action = request.url.startsWith(METHOD) ? request.url.slice(METHOD.length) : "";
    if (request.method !== "POST" || !["send_code", "verify_code"].includes(action)) {
      return reply(404, { exc_type: "DoesNotExistError" });
    }
    if (request.headers.authorization !== `token ${apiKey}:${apiSecret}`) {
      return reply(401, { exc_type: "AuthenticationError" });
    }
    const { status, message } = answer(action, body ?? {});
    return reply(status, { message });
  });
  server.sent = sent;
  return server;
}
