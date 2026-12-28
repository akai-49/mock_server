import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HERE, handleOtp, practiceConfig, readConfig } from "./otp_login_check/server.js";
import { handleCalls, readCallConfig } from "./calling_check/server.js";
import { dispatchApiRoute } from "./routes.js";
import { dispatchWebhookRoute, MAX_BODY_BYTES as WEBHOOK_MAX_BODY_BYTES } from "./webhook.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const DEFAULT_PORT = 4321;
const MAX_BODY_BYTES = 1024 * 1024;

const MIME_TYPES = {
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".woff2": "font/woff2",
};

/**
 * Send a JSON HTTP response.
 *
 * @param {http.ServerResponse} res Response stream.
 * @param {number} status HTTP status code.
 * @param {unknown} data JSON-serializable payload.
 */
function sendJson(res, status, data) {
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(data));
}

/**
 * Read and parse a JSON request body with size protection.
 *
 * @param {http.IncomingMessage} req Incoming request.
 * @returns {Promise<Record<string, unknown>>} Parsed JSON object.
 */
async function readJsonBody(req) {
	const chunks = [];
	let totalBytes = 0;

	for await (const chunk of req) {
		totalBytes += chunk.length;
		if (totalBytes > MAX_BODY_BYTES) {
			throw new Error("Request body exceeds 1 MB limit.");
		}
		chunks.push(chunk);
	}

	const text = Buffer.concat(chunks).toString("utf8").trim();
	if (!text) return {};
	const parsed = JSON.parse(text);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Request body must be a JSON object.");
	}
	return parsed;
}

/**
 * Extract client IP and user agent from request headers/socket.
 *
 * @param {http.IncomingMessage} req Incoming HTTP request.
 * @returns {{ clientIp: string, userAgent: string }} Technical user_data context.
 */
function extractClientContext(req) {
	const forwarded = req.headers["x-forwarded-for"];
	const rawIp =
		typeof forwarded === "string" && forwarded.trim()
			? forwarded.split(",")[0].trim()
			: req.socket?.remoteAddress || "";
	const clientIp = rawIp.startsWith("::ffff:") ? rawIp.slice(7) : rawIp;
	const userAgent =
		typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "";
	return { clientIp, userAgent };
}

/**
 * Resolve and serve static files inside `public/` safely.
 *
 * @param {string} reqPath URL pathname.
 * @param {http.ServerResponse} res HTTP response stream.
 */
function serveStatic(reqPath, res) {
	const cleanPath = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
	const resolved = path.resolve(PUBLIC_DIR, cleanPath);
	if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== path.join(PUBLIC_DIR, "index.html")) {
		sendJson(res, 403, { error: "Forbidden" });
		return;
	}

	fs.readFile(resolved, (err, content) => {
		if (err) {
			sendJson(res, 404, { error: "Not found" });
			return;
		}
		const ext = path.extname(resolved).toLowerCase();
		res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
		res.end(content);
	});
}

/**
 * Read raw request body bytes from a Node HTTP request while enforcing `maxBodyBytes`.
 * Checks `Content-Length` first and stops reading at `maxBodyBytes + 1` without buffering the rest.
 *
 * @param {http.IncomingMessage} req Incoming request.
 * @param {number} [maxBodyBytes] Maximum allowed body size in bytes.
 * @returns {Promise<{ rawBody: Buffer, oversized: boolean, bodyBytes: number }>} Body read result.
 */
export async function readRawRequestBytes(req, maxBodyBytes = WEBHOOK_MAX_BODY_BYTES) {
	const contentLength = Number(req.headers?.["content-length"]);
	if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
		return { rawBody: Buffer.alloc(0), oversized: true, bodyBytes: contentLength };
	}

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
	return { rawBody: Buffer.concat(chunks), oversized: false, bodyBytes: totalBytes };
}

/**
 * Handle HTTP requests for static assets, `/hook/*` capture, and `/api/*` endpoints.
 *
 * @param {http.IncomingMessage} req Incoming request.
 * @param {http.ServerResponse} res Response stream.
 */
export async function handleRequest(req, res) {
	const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
	const query = Object.fromEntries(url.searchParams.entries());

	if (url.pathname.startsWith("/hook/")) {
		const { rawBody, oversized, bodyBytes } = await readRawRequestBytes(req);
		const hookResult = await dispatchWebhookRoute({
			method: req.method,
			pathname: url.pathname,
			query,
			headers: req.headers,
			rawBody,
			oversized,
			oversizedBytes: oversized ? bodyBytes : undefined,
			canDropSocket: true,
		});
		if (hookResult?.dropConnection) {
			req.socket?.destroy();
			res.socket?.destroy();
			return;
		}
		res.writeHead(hookResult.status, hookResult.headers);
		res.end(hookResult.rawBody);
		return;
	}

	if (url.pathname.startsWith("/api/")) {
		const { clientIp, userAgent } = extractClientContext(req);
		const result = await dispatchApiRoute({
			method: req.method,
			pathname: url.pathname,
			query,
			readBody: () => readJsonBody(req),
			clientIp,
			userAgent,
			// Only the Audience scenarios token; webhook routes keep their defaults.
			env: {
				META_CAPI_ACCESS_TOKEN: process.env.META_CAPI_ACCESS_TOKEN,
				META_CAPI_ALLOWED_DATASET_IDS: process.env.META_CAPI_ALLOWED_DATASET_IDS,
			},
		});
		sendJson(res, result.status, result.data);
		return;
	}

	if (req.method === "GET") {
		serveStatic(url.pathname, res);
		return;
	}

	sendJson(res, 405, { error: "Method not allowed" });
}

/**
 * Create the local lab: every tool, the OTP codes routes and the calling routes. A hosted copy answers OTP codes with
 * practice codes only. Its calling routes are in calling_check/hosted.js.
 *
 * @param {object} otpConfig Settings from `otpSettings`.
 * @param {object|null} [callConfig] Settings from `readCallConfig`. Without them, the Calls page says how to set it up.
 * @returns {http.Server} Server that is not listening yet.
 */
export function createLabServer(otpConfig, callConfig = null) {
	return http.createServer(async (req, res) => {
		try {
			if (req.url.startsWith("/api/otp/")) {
				const { status, body } = await handleOtp(otpConfig, req);
				res.setHeader("Cache-Control", "no-store");
				sendJson(res, status, body);
				return;
			}
			if (req.url.startsWith("/api/calls/")) {
				const { status, body } = await handleCalls(callConfig, req);
				res.setHeader("Cache-Control", "no-store");
				sendJson(res, status, body);
				return;
			}
			// a page in a frame of another site could trick a person into sending a code or starting a call
			if (/^\/(otp|calls)\.html(\?|$)/i.test(req.url)) res.setHeader("X-Frame-Options", "DENY");
			await handleRequest(req, res);
		} catch {
			// for example a Host header that is not a host: refuse it, and keep the lab running
			if (res.headersSent) res.destroy();
			else sendJson(res, 400, { error: "Bad request" });
		}
	});
}

/**
 * Read from the command line which codes the OTP page sends, and where the lab listens.
 *
 * @param {string[]} args Arguments. `--real-codes` sends real messages, with the settings in otp_login_check/.env.
 * @param {Record<string, string | undefined>} env Environment.
 * @returns {Promise<{ config: object, port: number, host?: string }>} No host means every network of this computer.
 */
export async function otpSettings(args, env) {
	if (args.includes("--real-codes")) {
		const config = readConfig(env);
		return { config, port: config.port, host: HERE };
	}
	return { config: await practiceConfig(), port: Number(env.PORT) || DEFAULT_PORT };
}

/** Start the lab from the command line. */
async function main() {
	const { config, port, host } = await otpSettings(process.argv.slice(2), process.env);
	const callConfig = readCallConfig(process.env);
	const server = createLabServer(config, callConfig);
	server.on("error", (err) => {
		console.error(err.code === "EADDRINUSE" ? `Port ${port} is in use.` : err.message);
		process.exit(1);
	});
	// with an API key in the lab, nobody else on the network may reach it
	server.listen({ port, host: callConfig ? HERE : host }, () => {
		console.log(`MSuite Test Lab: http://localhost:${port}`);
		console.log(
			config.mode === "real"
				? `OTP codes: real messages, through ${config.authUrl.host}, to ${config.allowedPhones.size} allowed number(s).`
				: "OTP codes: practice. Nothing is sent. For real codes: npm run otp",
		);
		if (callConfig) console.log(`Calls: through ${callConfig.siteUrl.host}, to ${callConfig.allowedPhones.size ? `${callConfig.allowedPhones.size} allowed number(s)` : "any number"}.`);
	});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((err) => {
		console.error(err.message);
		process.exit(1);
	});
}

export default handleRequest;
