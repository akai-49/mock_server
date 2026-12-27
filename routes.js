import {
	DEFAULT_API_VERSION,
	buildCapiEvent,
	buildCapiPayload,
	sendToMetaCapi,
	VALID_DATASET_ID_RE,
} from "./capi.js";
import { answerPractice } from "./otp_login_check/practice.js";
import { AUDIENCE_SCENARIOS } from "./public/audience-scenarios.js";
import { buildScenarioEvents } from "./scenarios.js";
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
 * Send (or with `dryRun`, only build) every audience scenario event to one dataset as a single CAPI batch.
 * Never adds `test_event_code`: Meta does not use test events for audiences. Never echoes the token.
 *
 * Body: `{ datasetId, accessToken?, siteUrl, runId?, dryRun? }`. Without a body token, the server's
 * `env.META_CAPI_ACCESS_TOKEN` is used only for datasets listed in `env.META_CAPI_ALLOWED_DATASET_IDS`
 * (comma-separated), so a hosted copy cannot spend it on any dataset. `runId` defaults to a new
 * base-36 time stamp. `dryRun` must be a boolean when given.
 *
 * @param {object} params Route parameters (see `dispatchApiRoute`).
 * @returns {Promise<{ status: number, data: unknown }>} 200 dry run / sent, 400 bad input, 405,
 *   or 502 when Meta refuses or cannot be reached.
 */
async function dispatchAudienceScenarios({ method, readBody, clientIp, userAgent, sendFn, env = {} }) {
	if (method !== "POST") {
		return { status: 405, data: { ok: false, error: "Method not allowed" } };
	}
	try {
		const body = (await readBody()) || {};
		const datasetId = typeof body.datasetId === "string" ? body.datasetId.trim() : "";
		if (!VALID_DATASET_ID_RE.test(datasetId)) {
			throw new Error("datasetId must be a numeric Meta Dataset / Pixel ID.");
		}
		if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
			throw new Error("dryRun must be true or false.");
		}
		const runId = (typeof body.runId === "string" && body.runId.trim() ? body.runId.trim() : Date.now().toString(36)).toLowerCase();
		const built = buildScenarioEvents({ runId, siteUrl: body.siteUrl, clientIp, userAgent });
		const payload = buildCapiPayload({ events: built.map((item) => item.event) });
		const scenarios = AUDIENCE_SCENARIOS.map(({ key, target, expect, events }) => ({
			key,
			target,
			expect,
			events: events.map((e) => e.name),
		}));
		if (body.dryRun === true) {
			return { status: 200, data: { ok: true, dryRun: true, runId, datasetId, scenarios, payload } };
		}
		const allowedForEnvToken = String(env.META_CAPI_ALLOWED_DATASET_IDS || "")
			.split(",")
			.map((id) => id.trim())
			.includes(datasetId);
		const accessToken =
			(typeof body.accessToken === "string" && body.accessToken.trim()) ||
			(allowedForEnvToken ? env.META_CAPI_ACCESS_TOKEN : "") ||
			"";
		if (!accessToken) {
			throw new Error(
				"An access token is required: paste one, or set META_CAPI_ACCESS_TOKEN and list this dataset in META_CAPI_ALLOWED_DATASET_IDS.",
			);
		}
		let result;
		try {
			result = await sendFn({ datasetId, accessToken, apiVersion: body.apiVersion || DEFAULT_API_VERSION, payload });
		} catch (err) {
			return { status: 502, data: { ok: false, runId, datasetId, error: `Could not reach Meta: ${err.message}` } };
		}
		return {
			status: result.ok ? 200 : 502,
			data: { ok: result.ok, dryRun: false, runId, datasetId, scenarios, eventCount: payload.data.length, status: result.status, response: result.response },
		};
	} catch (err) {
		return { status: 400, data: { ok: false, error: err.message } };
	}
}

/**
 * Dispatch shared `/api/*` routes for both the local Node server and Cloudflare Worker.
 * Returns `null` for non-API paths so the caller can serve static assets.
 *
 * @param {object} params Route invocation parameters. `answerOtp` answers `/api/otp/*`; without it, codes are practice. `answerCalls` answers `/api/calls/*`; without it, there are no such routes.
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
	answerOtp = answerPractice,
	answerCalls,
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

	// hosted copies only: the local server answers these itself, before it comes here
	if (pathname.startsWith("/api/otp/")) {
		const { status, body } = await answerOtp({ method, pathname, readBody, clientIp });
		return { status, data: body };
	}

	if (answerCalls && pathname.startsWith("/api/calls/")) {
		const { status, body } = await answerCalls({ method, pathname, query, readBody });
		return { status, data: body };
	}

	if (pathname.startsWith("/api/webhook/")) {
		try {
			return await dispatchWebhookApiRoute({ method, pathname, query, readBody, store, env, fetchFn, dnsLookupFn });
		} catch (err) {
			return { status: err.statusCode || 400, data: { ok: false, error: err.message } };
		}
	}

	if (pathname === "/api/capi/audience-scenarios") {
		return dispatchAudienceScenarios({ method, readBody, clientIp, userAgent, sendFn, env });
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
