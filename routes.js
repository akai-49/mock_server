import {
	DEFAULT_API_VERSION,
	buildCapiEvent,
	buildCapiPayload,
	sendToMetaCapi,
} from "./capi.js";
import { getStore, MAX_REQUESTS_PER_BUCKET, validateBucketId } from "./store.js";
import { sendInboundWebhook, summarizeDuplicates } from "./webhook.js";

/**
 * Project a stored bucket config into the public API response shape (never exposing the secret).
 *
 * @param {object} cfg Normalized bucket configuration.
 * @returns {object} Public config view.
 */
function toPublicConfig(cfg) {
	return {
		replyStatus: cfg.replyStatus,
		delaySeconds: cfg.delaySeconds,
		replyBody: cfg.replyBody,
		failNext: cfg.failNext,
		dropNext: cfg.dropNext,
		hasSecret: Boolean(cfg.secret),
	};
}

/**
 * Dispatch Webhook Lab `/api/webhook/*` management and sender routes.
 *
 * @param {object} params Route parameters.
 * @returns {Promise<{ status: number, data: unknown }>} JSON response descriptor.
 */
async function dispatchWebhookApiRoute({ method, pathname, query = {}, readBody, store, env = {}, fetchFn = fetch, dnsLookupFn }) {
	const activeStore = store || getStore(env);

	if (pathname === "/api/webhook/requests") {
		if (method === "GET") {
			const bucket = validateBucketId(query.bucket);
			const limit = query.limit ? Number(query.limit) : undefined;
			const requests = await activeStore.listRequests(bucket, limit);
			const duplicates = summarizeDuplicates(requests);
			return {
				status: 200,
				data: {
					ok: true,
					bucket,
					requests,
					duplicates,
					maxRequestsPerBucket: MAX_REQUESTS_PER_BUCKET,
				},
			};
		}
		if (method === "DELETE") {
			const bucket = validateBucketId(query.bucket);
			await activeStore.clearRequests(bucket);
			return { status: 200, data: { ok: true, bucket } };
		}
		if (method === "POST") {
			const body = await readBody();
			const bucket = validateBucketId(query.bucket || body.bucket);
			const record = body.record && typeof body.record === "object" ? body.record : body;
			await activeStore.pushRequest(bucket, record);
			return { status: 201, data: { ok: true, bucket } };
		}
		return { status: 405, data: { ok: false, error: "Method not allowed" } };
	}

	if (pathname === "/api/webhook/config") {
		if (method === "GET") {
			const bucket = validateBucketId(query.bucket);
			const cfg = await activeStore.getConfig(bucket);
			return { status: 200, data: { ok: true, bucket, config: toPublicConfig(cfg) } };
		}
		if (method === "POST") {
			const body = await readBody();
			const bucket = validateBucketId(query.bucket || body.bucket);
			const saved = await activeStore.setConfig(bucket, body);
			return { status: 200, data: { ok: true, bucket, config: toPublicConfig(saved) } };
		}
		return { status: 405, data: { ok: false, error: "Method not allowed" } };
	}

	if (pathname === "/api/webhook/send") {
		if (method !== "POST") {
			return { status: 405, data: { ok: false, error: "Method not allowed" } };
		}
		const body = await readBody();
		const result = await sendInboundWebhook({
			url: body.url,
			authMode: body.authMode,
			secret: body.secret,
			payload: body.payload,
			deliveryId: body.deliveryId,
			fetchFn,
			dnsLookupFn,
		});
		return { status: 200, data: result };
	}

	return { status: 404, data: { ok: false, error: "API route not found" } };
}

/**
 * Dispatch shared `/api/*` routes for both the local Node server and Cloudflare Worker.
 * Returns `null` for non-API paths so the caller can serve static assets.
 *
 * @param {object} params Route invocation parameters.
 * @returns {Promise<{ status: number, data: unknown } | null>} JSON response descriptor or null.
 */
export async function dispatchApiRoute({
	method,
	pathname,
	query = {},
	readBody,
	clientIp = "",
	userAgent = "",
	sendFn = sendToMetaCapi,
	store,
	env = {},
	fetchFn = fetch,
	dnsLookupFn,
}) {
	if (!pathname.startsWith("/api/")) {
		return null;
	}

	if (pathname === "/api/health") {
		if (method !== "GET") {
			return { status: 405, data: { ok: false, error: "Method not allowed" } };
		}
		return { status: 200, data: { ok: true, service: "meta-capi-test-site" } };
	}

	if (pathname.startsWith("/api/webhook/")) {
		try {
			return await dispatchWebhookApiRoute({ method, pathname, query, readBody, store, env, fetchFn, dnsLookupFn });
		} catch (err) {
			return { status: err.statusCode || 400, data: { ok: false, error: err.message } };
		}
	}

	const postRoutes = new Set(["/api/capi/send", "/api/capi/batch", "/api/form-submit"]);
	if (!postRoutes.has(pathname)) {
		return { status: 404, data: { ok: false, error: "API route not found" } };
	}

	if (method !== "POST") {
		return { status: 405, data: { ok: false, error: "Method not allowed" } };
	}

	let body;
	try {
		body = await readBody();
	} catch (err) {
		return { status: 400, data: { ok: false, error: err.message } };
	}

	try {
		if (pathname === "/api/capi/send") {
			const event = buildCapiEvent({
				eventName: body.eventName,
				eventId: body.eventId,
				eventTime: body.eventTime,
				eventSourceUrl: body.eventSourceUrl,
				actionSource: body.actionSource,
				userData: body.userData,
				customData: body.customData,
				optOut: body.optOut,
				clientIp,
				userAgent,
			});
			const payload = buildCapiPayload({
				events: [event],
				testEventCode: body.testEventCode,
			});
			const result = await sendFn({
				datasetId: body.datasetId,
				accessToken: body.accessToken,
				apiVersion: body.apiVersion || DEFAULT_API_VERSION,
				payload,
			});
			return { status: result.ok ? 200 : 502, data: result };
		}

		if (pathname === "/api/capi/batch") {
			if (!Array.isArray(body.events) || body.events.length === 0) {
				return { status: 400, data: { ok: false, error: "events array is required." } };
			}
			const builtEvents = body.events.map((item) =>
				buildCapiEvent({
					eventName: item?.eventName,
					eventId: item?.eventId,
					eventTime: item?.eventTime,
					eventSourceUrl: item?.eventSourceUrl,
					actionSource: item?.actionSource,
					userData: item?.userData,
					customData: item?.customData,
					optOut: item?.optOut,
					clientIp,
					userAgent,
				}),
			);
			const payload = buildCapiPayload({
				events: builtEvents,
				testEventCode: body.testEventCode,
			});
			const result = await sendFn({
				datasetId: body.datasetId,
				accessToken: body.accessToken,
				apiVersion: body.apiVersion || DEFAULT_API_VERSION,
				payload,
			});
			return { status: result.ok ? 200 : 502, data: result };
		}

		if (pathname === "/api/form-submit") {
			const submissionRecord = {
				receivedAt: new Date().toISOString(),
				eventName: body.eventName || "Lead",
				eventId: body.eventId || null,
				fields: body.formFields || {},
			};

			if (!body.sendCapi) {
				return { status: 200, data: { ok: true, submission: submissionRecord, capi: null } };
			}

			const event = buildCapiEvent({
				eventName: body.eventName || "Lead",
				eventId: body.eventId,
				eventSourceUrl: body.eventSourceUrl,
				actionSource: body.actionSource || "website",
				userData: body.userData,
				customData: body.customData,
				clientIp,
				userAgent,
			});
			const payload = buildCapiPayload({
				events: [event],
				testEventCode: body.testEventCode,
			});
			const capiResult = await sendFn({
				datasetId: body.datasetId,
				accessToken: body.accessToken,
				apiVersion: body.apiVersion || DEFAULT_API_VERSION,
				payload,
			});
			return {
				status: capiResult.ok ? 200 : 502,
				data: {
					ok: capiResult.ok,
					submission: submissionRecord,
					capi: capiResult,
				},
			};
		}

		return { status: 404, data: { ok: false, error: "API route not found" } };
	} catch (err) {
		return { status: 400, data: { ok: false, error: err.message } };
	}
}
