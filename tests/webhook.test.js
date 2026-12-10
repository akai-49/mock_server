import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { createMemoryStore, createUpstashStore, validateBucketId } from "../store.js";
import { dispatchWebhookRoute, MAX_BODY_BYTES, summarizeDuplicates } from "../webhook.js";
import { dispatchApiRoute } from "../routes.js";
import { readRawRequestBytes } from "../server.js";
import worker from "../worker.js";
import vercelHandler from "../api/[...path].js";

/**
 * Compute hex HMAC-SHA256 signature matching MSuite's signing scheme.
 *
 * @param {string} secret Signing secret.
 * @param {string} timestamp Timestamp header value.
 * @param {Buffer|string} rawBody Raw request body bytes.
 * @returns {string} Lowercase hex digest.
 */
function signPayload(secret, timestamp, rawBody) {
	const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, "utf8");
	const msg = Buffer.concat([Buffer.from(`${timestamp}.`, "utf8"), bodyBuf]);
	return crypto.createHmac("sha256", secret).update(msg).digest("hex");
}

test("validateBucketId enforces ^[A-Za-z0-9_-]{8,64}$", () => {
	assert.equal(validateBucketId("abc12345"), "abc12345");
	assert.equal(validateBucketId("team_bucket-01"), "team_bucket-01");
	assert.throws(() => validateBucketId("short"), /Invalid bucket id/);
	assert.throws(() => validateBucketId("bad/slash"), /Invalid bucket id/);
	assert.throws(() => validateBucketId("bad space 123"), /Invalid bucket id/);
	assert.throws(() => validateBucketId("a".repeat(65)), /Invalid bucket id/);
});

test("memory store supports push, list, clear, config, and atomic consumeFail", async () => {
	const store = createMemoryStore({ maxRequestsPerBucket: 3, ttlSeconds: 60 });
	const bucket = "mem_bucket_01";

	await store.pushRequest(bucket, { id: "1", method: "POST" });
	await store.pushRequest(bucket, { id: "2", method: "PUT" });
	await store.pushRequest(bucket, { id: "3", method: "GET" });
	await store.pushRequest(bucket, { id: "4", method: "DELETE" });

	const listed = await store.listRequests(bucket, 10);
	assert.equal(listed.length, 3);
	assert.equal(listed[0].id, "4");
	assert.equal(listed[2].id, "2");

	await store.setConfig(bucket, { replyStatus: 202, failNext: 2, secret: "s3cr3t" });
	const cfg = await store.getConfig(bucket);
	assert.equal(cfg.replyStatus, 202);
	assert.equal(cfg.failNext, 2);
	assert.equal(cfg.secret, "s3cr3t");

	assert.equal(await store.consumeFail(bucket), true);
	assert.equal(await store.consumeFail(bucket), true);
	assert.equal(await store.consumeFail(bucket), false);

	await store.clearRequests(bucket);
	assert.deepEqual(await store.listRequests(bucket, 10), []);
});

test("capture accepts any method and preserves exact raw body bytes", async () => {
	const store = createMemoryStore();
	const bucket = "raw_bucket_01";
	const rawText = '{ "a" : 1 ,  "b" : "keep-spaces" }';

	const res = await dispatchWebhookRoute({
		method: "PATCH",
		pathname: `/hook/${bucket}/orders/42`,
		query: { retry: "1" },
		headers: { "content-type": "application/json", "x-msuite-test": "true" },
		rawBody: Buffer.from(rawText, "utf8"),
		store,
	});

	assert.equal(res.status, 200);
	const list = await store.listRequests(bucket, 10);
	assert.equal(list.length, 1);
	assert.equal(list[0].method, "PATCH");
	assert.equal(list[0].path, `/hook/${bucket}/orders/42`);
	assert.deepEqual(list[0].query, { retry: "1" });
	assert.equal(list[0].rawBody, rawText);
	assert.deepEqual(list[0].parsedJson, { a: 1, b: "keep-spaces" });
	assert.equal(list[0].verdict.testMode, true);
	assert.equal(list[0].verdict.signature, "not-checked");
});

test("HMAC verification handles valid, invalid, missing, and non-ASCII body", async () => {
	const store = createMemoryStore();
	const bucket = "hmac_bucket_01";
	const secret = "whsec_test_secret_123";
	await store.setConfig(bucket, { secret });

	const ts = String(Math.floor(Date.now() / 1000));
	const nonAsciiBody = Buffer.from('{"msg":"héllo 🚀 日本語"}', "utf8");
	const validSig = signPayload(secret, ts, nonAsciiBody);

	await dispatchWebhookRoute({
		method: "POST",
		pathname: `/hook/${bucket}`,
		headers: {
			"x-msuite-timestamp": ts,
			"x-msuite-signature": validSig,
			"x-msuite-idempotency-key": "deliv-1",
		},
		rawBody: nonAsciiBody,
		store,
	});

	await dispatchWebhookRoute({
		method: "POST",
		pathname: `/hook/${bucket}`,
		headers: {
			"x-msuite-timestamp": ts,
			"x-msuite-signature": "0".repeat(64),
		},
		rawBody: nonAsciiBody,
		store,
	});

	await dispatchWebhookRoute({
		method: "POST",
		pathname: `/hook/${bucket}`,
		headers: {
			"x-msuite-timestamp": ts,
		},
		rawBody: nonAsciiBody,
		store,
	});

	const list = await store.listRequests(bucket, 10);
	assert.equal(list.length, 3);
	assert.equal(list[0].verdict.signature, "missing");
	assert.equal(list[1].verdict.signature, "invalid");
	assert.equal(list[2].verdict.signature, "valid");
	assert.equal(list[2].verdict.idempotencyKey, "deliv-1");
	assert.equal(typeof list[2].verdict.timestampSkewMs, "number");
	assert.equal(JSON.stringify(list).includes(secret), false);
});

test("duplicate flagging groups by idempotency key and marks count > 1", async () => {
	const store = createMemoryStore();
	const bucket = "dup_bucket_01";

	for (const key of ["k-once", "k-dup", "k-dup"]) {
		await dispatchWebhookRoute({
			method: "POST",
			pathname: `/hook/${bucket}`,
			headers: { "x-msuite-idempotency-key": key },
			rawBody: Buffer.from("{}"),
			store,
		});
	}

	const list = await store.listRequests(bucket, 10);
	const summary = summarizeDuplicates(list);
	const dupEntry = summary.find((d) => d.key === "k-dup");
	const onceEntry = summary.find((d) => d.key === "k-once");

	assert.equal(dupEntry.count, 2);
	assert.equal(dupEntry.duplicate, true);
	assert.equal(onceEntry.count, 1);
	assert.equal(onceEntry.duplicate, false);
});

test("fail_next returns 503 N times then resumes normal replyStatus", async () => {
	const store = createMemoryStore();
	const bucket = "fail_bucket_01";
	await store.setConfig(bucket, { replyStatus: 201, replyBody: '{"accepted":true}', failNext: 2 });

	const r1 = await dispatchWebhookRoute({ method: "POST", pathname: `/hook/${bucket}`, headers: {}, rawBody: Buffer.from("{}"), store });
	const r2 = await dispatchWebhookRoute({ method: "POST", pathname: `/hook/${bucket}`, headers: {}, rawBody: Buffer.from("{}"), store });
	const r3 = await dispatchWebhookRoute({ method: "POST", pathname: `/hook/${bucket}`, headers: {}, rawBody: Buffer.from("{}"), store });

	assert.equal(r1.status, 503);
	assert.equal(r2.status, 503);
	assert.equal(r3.status, 201);
	assert.equal(r3.rawBody, '{"accepted":true}');
});

test("invalid bucket id returns 400 on capture and API routes", async () => {
	const store = createMemoryStore();
	const cap = await dispatchWebhookRoute({
		method: "POST",
		pathname: "/hook/bad",
		headers: {},
		rawBody: Buffer.from("{}"),
		store,
	});
	assert.equal(cap.status, 400);

	const api = await dispatchApiRoute({
		method: "GET",
		pathname: "/api/webhook/requests",
		query: { bucket: "bad!" },
		readBody: async () => ({}),
		store,
	});
	assert.equal(api.status, 400);
});

test("capture over MAX_BODY_BYTES returns 413 and stores a marker", async () => {
	const store = createMemoryStore();
	const bucket = "cap_bucket_01";
	const bigBody = Buffer.alloc(128, "x");

	const res = await dispatchWebhookRoute({
		method: "POST",
		pathname: `/hook/${bucket}`,
		headers: { "content-type": "text/plain" },
		rawBody: bigBody,
		store,
		maxBodyBytes: 64,
	});

	assert.equal(res.status, 413);
	const list = await store.listRequests(bucket, 10);
	assert.equal(list.length, 1);
	assert.equal(list[0].oversized, true);
	assert.equal(list[0].bodyBytes, 128);
});

test("POST /api/webhook/send rejects loopback, private hosts, and non-http(s) with 400", async () => {
	for (const badUrl of [
		"http://127.0.0.1:8000/hook",
		"http://localhost:8000/hook",
		"http://[::1]:8000/hook",
		"http://10.0.0.5/hook",
		"http://192.168.1.10/hook",
		"ftp://example.com/hook",
	]) {
		const res = await dispatchApiRoute({
			method: "POST",
			pathname: "/api/webhook/send",
			readBody: async () => ({
				url: badUrl,
				authMode: "signature",
				secret: "sec",
				payload: { ok: true },
			}),
		});
		assert.equal(res.status, 400, `Expected 400 for ${badUrl}`);
	}
});

test("Upstash store sends pipeline commands with LTRIM, EXPIRE TTL, and token only in Authorization header", async () => {
	const calls = [];
	const secretToken = "upstash_secret_token_xyz";
	const mockFetch = async (url, opts) => {
		calls.push({ url, opts });
		const cmds = JSON.parse(opts.body);
		const results = cmds.map((cmd) => {
			if (cmd[0] === "LRANGE") return { result: [JSON.stringify({ id: "r1" })] };
			if (cmd[0] === "DECR") return { result: 0 };
			return { result: "OK" };
		});
		return {
			ok: true,
			status: 200,
			json: async () => results,
		};
	};

	const store = createUpstashStore({
		url: "https://example.upstash.io",
		token: secretToken,
		maxRequestsPerBucket: 200,
		ttlSeconds: 86400,
		fetchFn: mockFetch,
	});

	await store.pushRequest("upstash_b01", { id: "r1", method: "POST" });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, "https://example.upstash.io/pipeline");
	assert.equal(calls[0].opts.headers.Authorization, `Bearer ${secretToken}`);
	assert.equal(calls[0].url.includes(secretToken), false);
	assert.equal(calls[0].opts.body.includes(secretToken), false);

	const pushCmds = JSON.parse(calls[0].opts.body);
	assert.equal(pushCmds[0][0], "LPUSH");
	assert.deepEqual(pushCmds[1], ["LTRIM", "wh:req:upstash_b01", 0, 199]);
	assert.deepEqual(pushCmds[2], ["EXPIRE", "wh:req:upstash_b01", 86400]);

	const items = await store.listRequests("upstash_b01", 50);
	assert.deepEqual(items, [{ id: "r1" }]);

	const consumed = await store.consumeFail("upstash_b01");
	assert.equal(consumed, true);
});

test("worker and vercel handler route /hook/<bucket> to webhook capture", async () => {
	const mockEnv = {
		ASSETS: { async fetch() { return new Response("static"); } },
	};
	const wRes = await worker.fetch(
		new Request("https://example.workers.dev/hook/worker_b01/sub", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: '{"hello":"worker"}',
		}),
		mockEnv,
	);
	assert.equal(wRes.status, 200);

	const vRes = {
		statusCode: 200,
		headers: {},
		bodyText: "",
		setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
		end(str) { this.bodyText = str; },
	};
	await vercelHandler(
		{
			method: "POST",
			url: "/hook/vercel_b01",
			headers: { host: "example.vercel.app", "content-type": "application/json" },
			body: '{"hello":"vercel"}',
		},
		vRes,
	);
	assert.equal(vRes.statusCode, 200);
});

test("POST /api/webhook/send blocks public hostnames resolving to private/metadata IPs and mixed answers", async () => {
	const cases = [
		[{ address: "127.0.0.1", family: 4 }],
		[{ address: "169.254.169.254", family: 4 }],
		[
			{ address: "93.184.216.34", family: 4 },
			{ address: "10.0.0.1", family: 4 },
		],
		[{ address: "::ffff:127.0.0.1", family: 6 }],
		[{ address: "fe80::1", family: 6 }],
		[{ address: "fd00:ec2::254", family: 6 }],
	];

	for (const answers of cases) {
		let fetchCalled = false;
		const res = await dispatchApiRoute({
			method: "POST",
			pathname: "/api/webhook/send",
			readBody: async () => ({
				url: "https://public.example.com/hook",
				authMode: "signature",
				secret: "sec",
				payload: { ok: true },
			}),
			dnsLookupFn: async () => answers,
			fetchFn: async () => {
				fetchCalled = true;
				return new Response("ok", { status: 200 });
			},
		});
		assert.equal(res.status, 400, `Expected 400 for DNS answers ${JSON.stringify(answers)}`);
		assert.equal(fetchCalled, false);
	}
});

test("POST /api/webhook/send uses redirect: manual and does not follow 302 to a private IP", async () => {
	const fetchCalls = [];
	const res = await dispatchApiRoute({
		method: "POST",
		pathname: "/api/webhook/send",
		readBody: async () => ({
			url: "https://public.example.com/hook",
			authMode: "signature",
			secret: "sec",
			payload: { ok: true },
		}),
		dnsLookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
		fetchFn: async (targetUrl, opts) => {
			fetchCalls.push({ targetUrl, opts });
			return new Response("Found", {
				status: 302,
				headers: { location: "http://127.0.0.1:8080/internal" },
			});
		},
	});

	assert.equal(res.status, 200);
	assert.equal(res.data.ok, false);
	assert.equal(res.data.status, 302);
	assert.equal(fetchCalls.length, 1);
	assert.equal(fetchCalls[0].opts.redirect, "manual");
});

test("readRawRequestBytes, worker, and vercelHandler enforce body cap while streaming and store 413 marker", async () => {
	let chunksYielded = 0;
	const chunkSize = 1024;
	const maxCap = 2048;
	const fakeReq = {
		headers: {},
		async *[Symbol.asyncIterator]() {
			for (let i = 0; i < 10; i += 1) {
				chunksYielded += 1;
				yield Buffer.alloc(chunkSize, "a");
			}
		},
	};

	const streamed = await readRawRequestBytes(fakeReq, maxCap);
	assert.equal(streamed.oversized, true);
	assert.ok(streamed.bodyBytes > maxCap);
	assert.equal(chunksYielded, 3, "Should stop reading immediately after exceeding maxBodyBytes");

	let clYielded = false;
	const clReq = {
		headers: { "content-length": String(maxCap + 100) },
		async *[Symbol.asyncIterator]() {
			clYielded = true;
			yield Buffer.alloc(10);
		},
	};
	const clResult = await readRawRequestBytes(clReq, maxCap);
	assert.equal(clResult.oversized, true);
	assert.equal(clYielded, false, "Should reject via Content-Length without reading stream");

	const streamChunk = new Uint8Array(64 * 1024).fill(65);
	let workerChunks = 0;
	const bodyStream = new ReadableStream({
		pull(controller) {
			workerChunks += 1;
			if (workerChunks <= 10) {
				controller.enqueue(streamChunk);
			} else {
				controller.close();
			}
		},
	});

	const wRes = await worker.fetch(
		new Request("https://example.workers.dev/hook/stream_cap_01", {
			method: "POST",
			headers: { "Content-Type": "application/octet-stream" },
			body: bodyStream,
			duplex: "half",
		}),
		{ ASSETS: { async fetch() { return new Response("static"); } } },
	);
	assert.equal(wRes.status, 413);
	assert.ok(workerChunks < 10, `Expected worker to stop reading stream early, read ${workerChunks} chunks`);

	const listRes = await dispatchApiRoute({
		method: "GET",
		pathname: "/api/webhook/requests",
		query: { bucket: "stream_cap_01" },
		readBody: async () => ({}),
	});
	assert.equal(listRes.status, 200);
	assert.equal(listRes.data.requests[0].oversized, true);
	assert.ok(listRes.data.requests[0].bodyBytes > MAX_BODY_BYTES);
});
