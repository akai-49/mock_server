import { buildCapiEvent } from "./capi.js";
import { AUDIENCE_SCENARIOS } from "./public/audience-scenarios.js";

const RUN_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
/** Seconds before "now" of each visitor's first event; later events follow one minute apart. */
const FIRST_EVENT_AGE_SECONDS = 600;
const EVENT_GAP_SECONDS = 60;

/**
 * Build the CAPI events for every audience scenario.
 *
 * Each scenario is one made-up visitor (`aud-<runId>-<key>@example.com`, same
 * external_id) so a new `runId` never mixes with an older run's visitors.
 *
 * @param {object} params
 * @param {string} params.runId Letters, digits, `_` or `-`, at most 40 characters.
 * @param {string} params.siteUrl http(s) base URL used for `event_source_url`.
 * @param {number} [params.nowSeconds] Unix time treated as "now" (default: current time).
 * @param {string} [params.clientIp] Client IP sent as user data.
 * @param {string} [params.userAgent] Client user agent sent as user data.
 * @returns {Array<{ scenarioKey: string, event: Record<string, unknown> }>} Events in send order.
 * @throws {Error} When `runId` or `siteUrl` is invalid.
 */
export function buildScenarioEvents({ runId, siteUrl, nowSeconds = Math.floor(Date.now() / 1000), clientIp, userAgent }) {
	const cleanRunId = typeof runId === "string" ? runId.trim() : "";
	if (!RUN_ID_RE.test(cleanRunId)) {
		throw new Error("runId must be 1-40 letters, digits, '_' or '-'.");
	}
	let base;
	try {
		base = new URL(siteUrl);
	} catch {
		throw new Error("siteUrl must be a valid http(s) URL.");
	}
	if (base.protocol !== "http:" && base.protocol !== "https:") {
		throw new Error("siteUrl must be a valid http(s) URL.");
	}

	const out = [];
	for (const scenario of AUDIENCE_SCENARIOS) {
		const visitor = `aud-${cleanRunId}-${scenario.key}`;
		scenario.events.forEach((step, index) => {
			out.push({
				scenarioKey: scenario.key,
				event: buildCapiEvent({
					eventName: step.name,
					eventId: `${visitor}-${index + 1}`,
					eventTime: nowSeconds - FIRST_EVENT_AGE_SECONDS + index * EVENT_GAP_SECONDS,
					eventSourceUrl: new URL(step.path, base.origin).href,
					userData: { em: `${visitor}@example.com`, external_id: visitor },
					customData: step.customData,
					clientIp,
					userAgent,
				}),
			});
		});
	}
	return out;
}
