import { answerHostedCalls } from "../calling_check/hosted.js";
import { answerHosted } from "../otp_login_check/hosted.js";
import { dispatchApiRoute } from "../routes.js";
import { dispatchWebhookRoute, MAX_BODY_BYTES as WEBHOOK_MAX_BODY_BYTES } from "../webhook.js";

export const config = {
	maxDuration: 60, // more than MAX_SITE_TIMEOUT_SECONDS in calling_check/server.js
};

/**
 * Read raw request body bytes from a Vercel Node request while enforcing `maxBodyBytes`.
 *
 * @param {import("http").IncomingMessage & { body?: any, rawBody?: Buffer }} req Incoming request.
 * @param {number} [maxBodyBytes] Maximum allowed body size in bytes.
 * @returns {Promise<{ rawBody: Buffer, oversized: boolean, bodyBytes: number }>} Body read result.
 */
async function readRawBody(req, maxBodyBytes = WEBHOOK_MAX_BODY_BYTES) {
	const contentLength = Number(req.headers?.["content-length"]);
	if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
		return { rawBody: Buffer.alloc(0), oversized: true, bodyBytes: contentLength };
	}
	if (Buffer.isBuffer(req.rawBody)) {
		return req.rawBody.byteLength > maxBodyBytes
			? { rawBody: Buffer.alloc(0), oversized: true, bodyBytes: req.rawBody.byteLength }
			: { rawBody: req.rawBody, oversized: false, bodyBytes: req.rawBody.byteLength };
	}
	if (Buffer.isBuffer(req.body)) {
		return req.body.byteLength > maxBodyBytes
			? { rawBody: Buffer.alloc(0), oversized: true, bodyBytes: req.body.byteLength }
			: { rawBody: req.body, oversized: false, bodyBytes: req.body.byteLength };
	}
	if (typeof req.body === "string") {
		const buf = Buffer.from(req.body, "utf8");
		return buf.byteLength > maxBodyBytes
			? { rawBody: Buffer.alloc(0), oversized: true, bodyBytes: buf.byteLength }
			: { rawBody: buf, oversized: false, bodyBytes: buf.byteLength };
	}
	if (req.readable && !req.readableEnded && typeof req[Symbol.asyncIterator] === "function") {
		const chunks = [];
		let totalBytes = 0;
		for await (const chunk of req) {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			totalBytes += buf.byteLength;
			if (totalBytes > maxBodyBytes) {
				return { rawBody: Buffer.alloc(0), oversized: true, bodyBytes: totalBytes };
			}
			chunks.push(buf);
		}
		if (chunks.length > 0) {
			return { rawBody: Buffer.concat(chunks), oversized: false, bodyBytes: totalBytes };
		}
	}
	if (req.body && typeof req.body === "object") {
		const buf = Buffer.from(JSON.stringify(req.body), "utf8");
		return buf.byteLength > maxBodyBytes
			? { rawBody: Buffer.alloc(0), oversized: true, bodyBytes: buf.byteLength }
			: { rawBody: buf, oversized: false, bodyBytes: buf.byteLength };
	}
	return { rawBody: Buffer.alloc(0), oversized: false, bodyBytes: 0 };
}

/**
 * Vercel Serverless Function catch-all handler for `/api/*` and `/hook/*` routes.
 *
 * @param {import("http").IncomingMessage & { body?: any, query?: any }} req
 * @param {import("http").ServerResponse & { status: (c: number) => any, json: (d: any) => any }} res
 */
export default async function handler(req, res) {
	const host = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
	const proto = req.headers["x-forwarded-proto"] || "https";
	const url = new URL(req.url, `${proto}://${host}`);
	const pathname = url.pathname;
	const method = req.method || "GET";
	const query = Object.fromEntries(url.searchParams.entries());

	if (pathname.startsWith("/hook/")) {
		const { rawBody, oversized, bodyBytes } = await readRawBody(req);
		const hookResult = await dispatchWebhookRoute({
			method,
			pathname,
			query,
			headers: req.headers,
			rawBody,
			oversized,
			oversizedBytes: oversized ? bodyBytes : undefined,
			canDropSocket: Boolean(res.socket && typeof res.socket.destroy === "function"),
		});
		if (hookResult?.dropConnection) {
			res.socket?.destroy();
			return;
		}
		res.statusCode = hookResult.status;
		for (const [k, v] of Object.entries(hookResult.headers || {})) {
			res.setHeader(k, v);
		}
		return res.end(hookResult.rawBody);
	}

	const forwarded = req.headers["x-forwarded-for"];
	const clientIp =
		(forwarded ? (Array.isArray(forwarded) ? forwarded[0] : forwarded.split(",")[0].trim()) : "") ||
		req.headers["x-real-ip"] ||
		req.socket?.remoteAddress ||
		"";

	const userAgent = req.headers["user-agent"] || "";

	const result = await dispatchApiRoute({
		method,
		pathname,
		query,
		readBody: async () => {
			if (req.body && typeof req.body === "object") {
				return req.body;
			}
			if (typeof req.body === "string" && req.body.trim()) {
				return JSON.parse(req.body);
			}
			return {};
		},
		clientIp,
		userAgent,
		answerOtp: (request) => answerHosted(request, process.env),
		answerCalls: (request) => answerHostedCalls({ ...request, headers: req.headers }, (cookie) => res.setHeader("Set-Cookie", cookie)),
		// Only the Audience scenarios token; webhook routes keep their defaults.
		env: {
				META_CAPI_ACCESS_TOKEN: process.env.META_CAPI_ACCESS_TOKEN,
				META_CAPI_ALLOWED_DATASET_IDS: process.env.META_CAPI_ALLOWED_DATASET_IDS,
			},
	});

	if (!result) {
		res.statusCode = 404;
		res.setHeader("Content-Type", "application/json");
		if (typeof res.json === "function") {
			return res.json({ ok: false, error: "API route not found" });
		}
		return res.end(JSON.stringify({ ok: false, error: "API route not found" }));
	}

	if (pathname.startsWith("/api/calls/")) res.setHeader("Cache-Control", "no-store");
	res.statusCode = result.status;
	res.setHeader("Content-Type", "application/json");
	if (typeof res.json === "function") {
		return res.json(result.data);
	}
	return res.end(JSON.stringify(result.data));
}
