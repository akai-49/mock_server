/**
 * A stand-in for the `auth` app's codes API (auth.api.v1.codes). It answers with the same replies and statuses, and
 * sends nothing to anyone.
 */
import http from "node:http";
import { answerAsAuth } from "./practice.js";

const METHOD = "/api/method/auth.api.v1.codes.";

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
    const fields = body ?? {};
    const { status, body: message } = answerAsAuth(action, fields, { code, waiting });
    if (action === "send_code" && message.success) sent.push({ phone: fields.phone, channel: fields.channel ?? "sms" });
    return reply(status, { message });
  });
  server.sent = sent;
  return server;
}
