import { dispatchApiRoute } from "./routes.js";
import { dispatchWebhookRoute, MAX_BODY_BYTES as WEBHOOK_MAX_BODY_BYTES } from "./webhook.js";

const MAX_BODY_BYTES = 1024 * 1024;

/**
 * Read raw request body bytes from a Fetch `Request` while enforcing `maxBodyBytes`.
 * Checks `Content-Length` first and cancels reading at `maxBodyBytes + 1`.
 *
 * @param {Request} request Incoming Worker request.
 * @param {number} [maxBodyBytes] Maximum allowed body size in bytes.
 * @returns {Promise<{ rawBody: Uint8Array, oversized: boolean, bodyBytes: number }>}
 */
async function readWorkerHookBytes(request, maxBodyBytes = WEBHOOK_MAX_BODY_BYTES) {
	const clHeader = request.headers.get("content-length");
	const contentLength = clHeader !== null ? Number(clHeader) : NaN;
	if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
		return { rawBody: new Uint8Array(0), oversized: true, bodyBytes: contentLength };
	}

	if (!request.body) {
		return { rawBody: new Uint8Array(0), oversized: false, bodyBytes: 0 };
	}

	const reader = request.body.getReader();
	const chunks = [];
	let totalBytes = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			totalBytes += value.byteLength;
			if (totalBytes > maxBodyBytes) {
				await reader.cancel().catch(() => {});
				return { rawBody: new Uint8Array(0), oversized: true, bodyBytes: totalBytes };
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	const combined = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { rawBody: combined, oversized: false, bodyBytes: totalBytes };
}

/**
 * Read and parse a JSON body from a Fetch `Request` with a 1 MB limit.
 *
 * @param {Request} request Incoming Worker request.
 * @returns {Promise<Record<string, unknown>>} Parsed JSON object.
 */
async function readWorkerJsonBody(request) {
	const contentLength = Number(request.headers.get("content-length") || 0);
	if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
		throw new Error("Request body exceeds 1 MB limit.");
	}

	const text = (await request.text()).trim();
	if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
		throw new Error("Request body exceeds 1 MB limit.");
	}
	if (!text) return {};

	const parsed = JSON.parse(text);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Request body must be a JSON object.");
	}
	return parsed;
}

/**
 * Cloudflare Worker entrypoint handling `/api/*` CAPI routes and delegating
 * static pages/assets to the Workers Static Assets `ASSETS` binding.
 */
export default {
	/**
	 * Handle incoming HTTP requests on Cloudflare Workers.
	 *
	 * @param {Request} request Incoming HTTP request.
	 * @param {{ ASSETS: { fetch: (req: Request) => Promise<Response> } }} env Worker bindings.
	 * @returns {Promise<Response>} HTTP response.
	 */
	async fetch(request, env) {
		const url = new URL(request.url);
		const query = Object.fromEntries(url.searchParams.entries());

		if (url.pathname.startsWith("/hook/")) {
			const { rawBody, oversized, bodyBytes } = await readWorkerHookBytes(request);
			const headers = Object.fromEntries(request.headers.entries());
			const hookResult = await dispatchWebhookRoute({
				method: request.method,
				pathname: url.pathname,
				query,
				headers,
				rawBody,
				oversized,
				oversizedBytes: oversized ? bodyBytes : undefined,
				canDropSocket: false,
				env,
			});
			return new Response(hookResult.rawBody, {
				status: hookResult.status,
				headers: hookResult.headers,
			});
		}

		if (url.pathname.startsWith("/api/")) {
			const forwarded = request.headers.get("x-forwarded-for");
			const clientIp =
				request.headers.get("cf-connecting-ip") ||
				(forwarded ? forwarded.split(",")[0].trim() : "") ||
				"";
			const userAgent = request.headers.get("user-agent") || "";

			const result = await dispatchApiRoute({
				method: request.method,
				pathname: url.pathname,
				query,
				readBody: () => readWorkerJsonBody(request),
				clientIp,
				userAgent,
				env,
			});

			if (result.status >= 500) {
				console.error(
					JSON.stringify({
						message: "capi_route_upstream_error",
						path: url.pathname,
						status: result.status,
					}),
				);
			} else {
				console.log(
					JSON.stringify({
						message: "capi_route_handled",
						method: request.method,
						path: url.pathname,
						status: result.status,
					}),
				);
			}

			return Response.json(result.data, { status: result.status });
		}

		if (env?.ASSETS?.fetch) {
			return env.ASSETS.fetch(request);
		}

		return new Response("Static assets binding is not configured.", { status: 500 });
	},
};
