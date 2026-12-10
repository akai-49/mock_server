import { dispatchApiRoute } from "../routes.js";
import { dispatchWebhookRoute } from "../webhook.js";

export const config = {
	maxDuration: 15,
};

/**
 * Read raw request body bytes from a Vercel Node request.
 *
 * @param {import("http").IncomingMessage & { body?: any, rawBody?: Buffer }} req Incoming request.
 * @returns {Promise<Buffer>} Raw body buffer.
 */
async function readRawBody(req) {
	if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
	if (Buffer.isBuffer(req.body)) return req.body;
	if (typeof req.body === "string") return Buffer.from(req.body, "utf8");
	if (req.readable && !req.readableEnded && typeof req[Symbol.asyncIterator] === "function") {
		const chunks = [];
		for await (const chunk of req) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		if (chunks.length > 0) return Buffer.concat(chunks);
	}
	if (req.body && typeof req.body === "object") {
		return Buffer.from(JSON.stringify(req.body), "utf8");
	}
	return Buffer.alloc(0);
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
		const rawBody = await readRawBody(req);
		const hookResult = await dispatchWebhookRoute({
			method,
			pathname,
			query,
			headers: req.headers,
			rawBody,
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
	});

	if (!result) {
		res.statusCode = 404;
		res.setHeader("Content-Type", "application/json");
		if (typeof res.json === "function") {
			return res.json({ ok: false, error: "API route not found" });
		}
		return res.end(JSON.stringify({ ok: false, error: "API route not found" }));
	}

	res.statusCode = result.status;
	res.setHeader("Content-Type", "application/json");
	if (typeof res.json === "function") {
		return res.json(result.data);
	}
	return res.end(JSON.stringify(result.data));
}
