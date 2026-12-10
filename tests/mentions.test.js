import assert from "node:assert/strict";
import test from "node:test";
import { dispatchApiRoute } from "../routes.js";
import { createMemoryStore, MAX_REQUESTS_PER_BUCKET } from "../store.js";
import {
	DEFAULT_FIELD_MAP,
	extractMention,
	groupByUser,
	safeHttpUrl,
	summarize,
	toCsv,
} from "../public/mentions.js";

/**
 * Build a minimal captured webhook request record for testing.
 *
 * @param {unknown} parsedJson Parsed JSON body.
 * @param {object} [overrides] Optional top-level overrides.
 * @returns {object} Mock captured request record.
 */
function makeReq(parsedJson, overrides = {}) {
	return {
		id: overrides.id || "req-1",
		time: overrides.time || "2026-12-10T10:00:00.000Z",
		headers: overrides.headers || {},
		parsedJson,
		verdict: overrides.verdict || { testMode: false },
	};
}

test("extractMention handles snapshot as-is and all wrapped shapes", () => {
	const base = {
		platform: "instagram",
		interaction_type: "comment_mention",
		social_account: "brand_ig",
		dedupe_key: "dk-1",
		sender_id: "u-100",
		username: "alice",
		mentioned_at: "2026-12-10T09:00:00Z",
		text: "Love @brand!",
		permalink: "https://instagram.com/p/123",
	};

	const shapes = [
		base,
		{ doc: base },
		{ data: base },
		{ record: base },
		{ payload: base },
		{ message: { doc: base } },
	];

	for (const shape of shapes) {
		const m = extractMention(makeReq(shape, { id: "req-shape" }), DEFAULT_FIELD_MAP);
		assert.ok(m, `Expected mention for shape ${JSON.stringify(Object.keys(shape))}`);
		assert.equal(m.key, "dk-1");
		assert.equal(m.who, "alice");
		assert.equal(m.whoId, "u-100");
		assert.equal(m.type, "comment_mention");
		assert.equal(m.platform, "instagram");
		assert.equal(m.account, "brand_ig");
		assert.equal(m.text, "Love @brand!");
		assert.equal(m.link, "https://instagram.com/p/123");
		assert.equal(m.at, "2026-12-10T09:00:00Z");
		assert.equal(m.requestId, "req-shape");
		assert.equal(m.isTest, false);
	}
});

test("extractMention handles missing/odd types, emoji, very long text, and fallbacks", () => {
	const longText = "🎉".repeat(3000);
	const mOdd = extractMention(
		makeReq({
			username: { nested: "bad" },
			sender_id: 987654,
			interaction_type: null,
			platform: 42,
			text: longText,
			permalink: "javascript:alert(1)",
		}, { id: "req-odd" }),
		DEFAULT_FIELD_MAP,
	);

	assert.ok(mOdd);
	assert.equal(mOdd.who, "987654");
	assert.equal(mOdd.whoId, "987654");
	assert.equal(mOdd.type, "");
	assert.equal(mOdd.platform, "42");
	assert.equal(mOdd.link, "");
	assert.equal(mOdd.key, "req-odd");
	assert.ok(Array.from(mOdd.text).length <= 2000);
	assert.ok(mOdd.text.startsWith("🎉"));

	const mUnknown = extractMention(
		makeReq({
			text: "hello",
		}, { id: "req-unk" }),
		DEFAULT_FIELD_MAP,
	);
	assert.equal(mUnknown.who, "(unknown)");
	assert.equal(mUnknown.whoId, "");

	assert.equal(extractMention(makeReq({ unrelated: "value" }), DEFAULT_FIELD_MAP), null);
	assert.equal(extractMention(makeReq(null), DEFAULT_FIELD_MAP), null);
	assert.equal(extractMention(null, DEFAULT_FIELD_MAP), null);
});

test("extractMention detects test requests from verdict.testMode or X-MSuite-Test header", () => {
	const m1 = extractMention(
		makeReq({ username: "bob" }, { verdict: { testMode: true } }),
	);
	assert.equal(m1.isTest, true);

	const m2 = extractMention(
		makeReq({ username: "bob" }, { headers: { "x-msuite-test": "true" }, verdict: { testMode: false } }),
	);
	assert.equal(m2.isTest, true);

	const m3 = extractMention(
		makeReq({ username: "bob" }, { verdict: { testMode: false } }),
	);
	assert.equal(m3.isTest, false);
});

test("extractMention supports custom fieldMap with dotted paths", () => {
	const customMap = {
		username: "actor.handle",
		senderId: "actor.id",
		type: "meta.kind",
		platform: "meta.network",
		account: "target.account",
		text: "content.body",
		link: "content.url",
		at: "meta.timestamp",
		dedupeKey: "meta.event_id",
	};

	const payload = {
		actor: { handle: "carol", id: "c-9" },
		meta: { kind: "caption_mention", network: "tiktok", timestamp: "2026-12-10T11:00:00Z", event_id: "ev-9" },
		target: { account: "brand_tt" },
		content: { body: "Check this out", url: "https://tiktok.com/@carol/1" },
	};

	const m = extractMention(makeReq(payload, { id: "req-custom" }), customMap);
	assert.ok(m);
	assert.equal(m.who, "carol");
	assert.equal(m.whoId, "c-9");
	assert.equal(m.type, "caption_mention");
	assert.equal(m.platform, "tiktok");
	assert.equal(m.account, "brand_tt");
	assert.equal(m.text, "Check this out");
	assert.equal(m.link, "https://tiktok.com/@carol/1");
	assert.equal(m.at, "2026-12-10T11:00:00Z");
	assert.equal(m.key, "ev-9");
});

test("groupByUser deduplicates by key, groups, and sorts by count desc then lastAt desc", () => {
	const mentions = [
		extractMention(makeReq({ username: "alice", dedupe_key: "d1", interaction_type: "comment_mention", platform: "instagram", mentioned_at: "2026-12-10T08:00:00Z", text: "first" }, { id: "r1" })),
		extractMention(makeReq({ username: "alice", dedupe_key: "d1", interaction_type: "comment_mention", platform: "instagram", mentioned_at: "2026-12-10T08:05:00Z", text: "dup" }, { id: "r2" })),
		extractMention(makeReq({ username: "bob", dedupe_key: "d2", interaction_type: "caption_mention", platform: "facebook", mentioned_at: "2026-12-10T09:00:00Z", text: "bob1" }, { id: "r3" })),
		extractMention(makeReq({ username: "bob", dedupe_key: "d3", interaction_type: "comment_mention", platform: "instagram", mentioned_at: "2026-12-10T10:00:00Z", text: "bob2", permalink: "https://example.com/2" }, { id: "r4" })),
		extractMention(makeReq({ username: "carol", dedupe_key: "d4", interaction_type: "caption_mention", platform: "instagram", mentioned_at: "2026-12-10T11:00:00Z", text: "carol1" }, { id: "r5" })),
	];

	const groups = groupByUser(mentions);
	assert.equal(groups.length, 3);

	// bob has count 2 -> first
	assert.equal(groups[0].who, "bob");
	assert.equal(groups[0].count, 2);
	assert.equal(groups[0].firstAt, "2026-12-10T09:00:00Z");
	assert.equal(groups[0].lastAt, "2026-12-10T10:00:00Z");
	assert.deepEqual(groups[0].types, { caption_mention: 1, comment_mention: 1 });
	assert.deepEqual(groups[0].platforms, ["facebook", "instagram"]);
	assert.equal(groups[0].latest.text, "bob2");
	assert.equal(groups[0].latest.link, "https://example.com/2");

	// carol and alice both have count 1 -> carol has later lastAt
	assert.equal(groups[1].who, "carol");
	assert.equal(groups[2].who, "alice");
	assert.equal(groups[2].count, 1);

	const summary = summarize(groups);
	assert.equal(summary.totalMentions, 4);
	assert.equal(summary.uniqueUsers, 3);
	assert.equal(summary.topUser, "bob");
	assert.deepEqual(summary.byType, { caption_mention: 2, comment_mention: 2 });
});

test("toCsv escapes quotes/newlines and neutralizes formula injection", () => {
	const mentions = [
		extractMention(makeReq({
			username: "=cmd|' /C calc'!A0",
			sender_id: "+1234",
			interaction_type: "comment_mention",
			platform: "instagram",
			mentioned_at: "2026-12-10T10:00:00Z",
			text: '@evil "quoted"\nline2',
			permalink: "https://example.com/p/1",
		}, { id: "r-inj" })),
	];

	const groups = groupByUser(mentions);
	const csv = toCsv(groups);
	const lines = csv.split("\n");
	assert.ok(lines[0].includes("User"));
	assert.ok(csv.includes("'=cmd|' /C calc'!A0"));
	assert.ok(csv.includes("'+1234"));
	assert.ok(csv.includes("\"'@evil \"\"quoted\"\"\nline2\""));
});

test("safeHttpUrl allows http/https and rejects javascript/data/invalid URLs", () => {
	assert.equal(safeHttpUrl("https://instagram.com/p/abc"), "https://instagram.com/p/abc");
	assert.equal(safeHttpUrl("http://example.com/a?b=1"), "http://example.com/a?b=1");
	assert.equal(safeHttpUrl("  https://example.com/x  "), "https://example.com/x");
	assert.equal(safeHttpUrl("javascript:alert(1)"), "");
	assert.equal(safeHttpUrl("data:text/html,<script>alert(1)</script>"), "");
	assert.equal(safeHttpUrl("ftp://example.com/file"), "");
	assert.equal(safeHttpUrl("not a url"), "");
	assert.equal(safeHttpUrl(null), "");
});

test("GET /api/webhook/requests exposes maxRequestsPerBucket limit", async () => {
	const store = createMemoryStore();
	const res = await dispatchApiRoute({
		method: "GET",
		pathname: "/api/webhook/requests",
		query: { bucket: "mentions_limit_01" },
		readBody: async () => ({}),
		store,
	});
	assert.equal(res.status, 200);
	assert.equal(res.data.maxRequestsPerBucket, MAX_REQUESTS_PER_BUCKET);
});
