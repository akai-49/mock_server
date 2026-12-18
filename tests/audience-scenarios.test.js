import assert from "node:assert/strict";
import test from "node:test";
import { AUDIENCE_SCENARIOS } from "../public/audience-scenarios.js";
import { buildScenarioEvents } from "../scenarios.js";
import { dispatchApiRoute } from "../routes.js";

const NOW = 1_800_000_000;
const ROUTE = "/api/capi/audience-scenarios";

function build(overrides = {}) {
	return buildScenarioEvents({ runId: "r1", siteUrl: "https://shop.example.com/", nowSeconds: NOW, ...overrides });
}

function eventsOf(key, events = build()) {
	return events.filter((e) => e.scenarioKey === key);
}

function callRoute(body, { sendFn, env } = {}) {
	return dispatchApiRoute({
		method: "POST",
		pathname: ROUTE,
		readBody: async () => body,
		clientIp: "203.0.113.7",
		userAgent: "scenario-test-agent",
		sendFn,
		env,
	});
}

test("every scenario has a unique key, a target audience, an expectation and at least one event", () => {
	const keys = AUDIENCE_SCENARIOS.map((s) => s.key);
	assert.equal(new Set(keys).size, keys.length);
	for (const s of AUDIENCE_SCENARIOS) {
		assert.match(s.key, /^[a-z0-9_]+$/);
		assert.ok(s.target.trim());
		assert.ok(["in", "out"].includes(s.expect), s.key);
		assert.ok(s.events.length > 0, s.key);
	}
});

test("every live test audience has an in case, and every rule with a limit has an out case", () => {
	const byTarget = {};
	for (const s of AUDIENCE_SCENARIOS) (byTarget[s.target] ||= new Set()).add(s.expect);
	for (const target of [
		"All website visitors 30d", "Pages containing pricing", "Event ViewContent",
		"Event AddToCart min 2 times", "Event AddToCart excl Purchase", "Event ViewContent content filters",
		"Event Lead intent high+medium", "Template saas_plan_selected_no_trial", "Template saas_trial_no_payment",
		"Template saas_pricing_3x_no_plan", "Template uni_application_no_submission",
		"Template uni_course_viewed_no_application", "Template uni_shortlisted_no_application",
	]) {
		assert.ok(byTarget[target]?.has("in"), `${target} needs an in case`);
		if (target !== "All website visitors 30d" && target !== "Event ViewContent") {
			assert.ok(byTarget[target]?.has("out"), `${target} needs an out case`);
		}
	}
});

test("one visitor per scenario: same hashed email and external_id on all its events, different across scenarios", () => {
	const events = build();
	const ids = new Set();
	for (const s of AUDIENCE_SCENARIOS) {
		const own = eventsOf(s.key, events);
		assert.equal(own.length, s.events.length, s.key);
		const em = new Set(own.map((e) => e.event.user_data.em[0]));
		const ext = new Set(own.map((e) => e.event.user_data.external_id[0]));
		assert.equal(em.size, 1);
		assert.equal(ext.size, 1);
		ids.add([...ext][0]);
	}
	assert.equal(ids.size, AUDIENCE_SCENARIOS.length);
});

test("a new run id makes new visitors, so reruns never mix with older runs", () => {
	const a = build({ runId: "r1" })[0].event.user_data.external_id[0];
	const b = build({ runId: "r2" })[0].event.user_data.external_id[0];
	assert.notEqual(a, b);
});

test("events carry the fields the rules match: url, content filters, intent tier", () => {
	const pricing = eventsOf("pricing_page_visitor")[0].event;
	assert.equal(pricing.event_name, "PageView");
	assert.equal(pricing.event_source_url, "https://shop.example.com/pricing?plan=pro");
	assert.equal(pricing.action_source, "website");

	const content = eventsOf("content_filters_match")[0].event.custom_data;
	assert.equal(content.content_category, "courses");
	assert.equal(content.content_type, "product");
	assert.deepEqual(content.content_ids, ["SKU-1"]);

	assert.equal(eventsOf("lead_intent_high")[0].event.custom_data.intent_tier, "high");
	assert.equal(eventsOf("lead_intent_low")[0].event.custom_data.intent_tier, "low");
	assert.equal(eventsOf("pricing_3x_match").filter((e) => e.event.custom_data?.content_category === "pricing").length, 3);
	assert.equal(eventsOf("pricing_3x_only_twice").length, 2);
});

test("event times are in the past, within the last hour, in order, with unique event ids", () => {
	const events = build();
	const ids = new Set(events.map((e) => e.event.event_id));
	assert.equal(ids.size, events.length);
	for (const s of AUDIENCE_SCENARIOS) {
		const times = eventsOf(s.key, events).map((e) => e.event.event_time);
		for (const t of times) assert.ok(t <= NOW && t > NOW - 3600, `${s.key} ${t}`);
		assert.deepEqual(times, [...times].sort((x, y) => x - y), s.key);
	}
});

test("exclusion scenarios send the excluded event after the included one", () => {
	const names = eventsOf("addtocart_then_purchase").map((e) => e.event.event_name);
	assert.deepEqual(names, ["AddToCart", "Purchase"]);
});

test("bad input: empty run id, bad site url and non-http url are refused", () => {
	assert.throws(() => build({ runId: "  " }), /runId/);
	assert.throws(() => build({ runId: "a b/<x>" }), /runId/);
	assert.throws(() => build({ siteUrl: "not a url" }), /siteUrl/);
	assert.throws(() => build({ siteUrl: "javascript:alert(1)" }), /siteUrl/);
});

test("route dry run returns the payload and calls nothing, with no test_event_code", async () => {
	let called = false;
	const res = await callRoute(
		{ datasetId: "1617830606784520", runId: "r1", siteUrl: "https://shop.example.com", dryRun: true },
		{ sendFn: async () => { called = true; } },
	);
	assert.equal(res.status, 200);
	assert.equal(called, false);
	assert.equal(res.data.dryRun, true);
	assert.equal(res.data.payload.test_event_code, undefined);
	assert.equal(res.data.payload.data.length, build().length);
	assert.equal(res.data.scenarios.length, AUDIENCE_SCENARIOS.length);
	assert.equal(res.data.payload.data[0].user_data.client_user_agent, "scenario-test-agent");
});

test("route send posts one batch with the body token, and never echoes the token", async () => {
	let sent;
	const res = await callRoute(
		{ datasetId: "1617830606784520", accessToken: "SECRET-TOKEN", runId: "r1", siteUrl: "https://shop.example.com" },
		{ sendFn: async (args) => { sent = args; return { ok: true, status: 200, response: { events_received: args.payload.data.length } }; } },
	);
	assert.equal(res.status, 200);
	assert.equal(sent.datasetId, "1617830606784520");
	assert.equal(sent.accessToken, "SECRET-TOKEN");
	assert.equal(sent.payload.test_event_code, undefined);
	assert.equal(res.data.response.events_received, build().length);
	assert.ok(!JSON.stringify(res.data).includes("SECRET-TOKEN"));
});

test("route uses META_CAPI_ACCESS_TOKEN only for datasets in META_CAPI_ALLOWED_DATASET_IDS", async () => {
	let token;
	const ok = async (a) => { token = a.accessToken; return { ok: true, status: 200, response: {} }; };
	const body = { datasetId: "1617830606784520", runId: "r1", siteUrl: "https://shop.example.com" };
	await callRoute(body, { sendFn: ok, env: { META_CAPI_ACCESS_TOKEN: "ENV-TOKEN", META_CAPI_ALLOWED_DATASET_IDS: "111111, 1617830606784520" } });
	assert.equal(token, "ENV-TOKEN");

	for (const env of [{ META_CAPI_ACCESS_TOKEN: "ENV-TOKEN" }, { META_CAPI_ACCESS_TOKEN: "ENV-TOKEN", META_CAPI_ALLOWED_DATASET_IDS: "999999" }]) {
		let spent = false;
		const res = await callRoute(body, { sendFn: async () => { spent = true; return { ok: true, status: 200, response: {} }; }, env });
		assert.equal(spent, false);
		assert.equal(res.status, 400);
		assert.match(res.data.error, /token/i);
	}
});

test("a non-boolean dryRun is refused, never treated as a real send", async () => {
	for (const dryRun of ["true", 1, "yes", null]) {
		const res = await callRoute(
			{ datasetId: "1617830606784520", accessToken: "T", runId: "r1", siteUrl: "https://shop.example.com", dryRun },
			{ sendFn: async () => assert.fail("must not send") },
		);
		assert.equal(res.status, 400, String(dryRun));
		assert.match(res.data.error, /dryRun/);
	}
});

test("a network failure while sending is a 502, not a 400", async () => {
	const res = await callRoute(
		{ datasetId: "1617830606784520", accessToken: "T", runId: "r1", siteUrl: "https://shop.example.com" },
		{ sendFn: async () => { throw new Error("ECONNRESET"); } },
	);
	assert.equal(res.status, 502);
	assert.ok(!JSON.stringify(res.data).includes("\"T\""));
});

test("every event has a client_user_agent, even when the request sends none", () => {
	for (const e of build({ userAgent: "" })) assert.ok(e.event.user_data.client_user_agent, e.scenarioKey);
});

test("run ids are lower-cased, so R1 and r1 are the same visitors and event ids", () => {
	const upper = build({ runId: "R1" });
	const lower = build({ runId: "r1" });
	assert.equal(upper[0].event.event_id, lower[0].event.event_id);
});

test("the last event of every visitor is in the past, whatever the event count", () => {
	const events = build({ nowSeconds: NOW });
	assert.ok(events.every((e) => e.event.event_time < NOW));
	assert.throws(() => build({ nowSeconds: 0 }), /nowSeconds/);
});

test("route refuses a send with no token, a bad dataset id, or a bad url, and reports Meta errors as 502", async () => {
	const base = { datasetId: "1617830606784520", runId: "r1", siteUrl: "https://shop.example.com" };
	const noToken = await callRoute(base, { sendFn: async () => assert.fail("must not send") });
	assert.equal(noToken.status, 400);
	assert.match(noToken.data.error, /token/i);

	const badDs = await callRoute({ ...base, datasetId: "12ab", dryRun: true });
	assert.equal(badDs.status, 400);
	assert.match(badDs.data.error, /dataset/i);

	const badUrl = await callRoute({ ...base, siteUrl: "ftp://x", dryRun: true });
	assert.equal(badUrl.status, 400);

	const metaFail = await callRoute({ ...base, accessToken: "T" }, { sendFn: async () => ({ ok: false, status: 400, response: { error: { message: "bad" } } }) });
	assert.equal(metaFail.status, 502);
});

test("route only accepts POST", async () => {
	const res = await dispatchApiRoute({ method: "GET", pathname: ROUTE, readBody: async () => ({}) });
	assert.equal(res.status, 405);
});

test("Send needs a second click within the window; nothing is sent on the first click", async () => {
	const { createSendGuard, SEND_CONFIRM_WINDOW_MS } = await import("../public/audience-lab.js");
	let t = 1000;
	const guard = createSendGuard(SEND_CONFIRM_WINDOW_MS, () => t);
	assert.equal(guard.press(), false, "first click only arms");
	assert.equal(guard.armed, true);
	t += SEND_CONFIRM_WINDOW_MS;
	assert.equal(guard.press(), true, "second click inside the window sends");
	assert.equal(guard.armed, false, "sending disarms");

	assert.equal(guard.press(), false);
	t += SEND_CONFIRM_WINDOW_MS + 1;
	assert.equal(guard.press(), false, "a late second click arms again instead of sending");
	guard.reset();
	assert.equal(guard.armed, false);
	assert.equal(guard.press(), false, "after reset the next click only arms");
});
