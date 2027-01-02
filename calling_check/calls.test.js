import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import http from "node:http";
import { afterEach, test } from "node:test";
import { createLabServer } from "../server.js";
import { readCallConfig } from "./server.js";

const PHONE = "+919800099103";
const KEY = "test-key-abc";
const SECRET = "test-secret-xyz";
const HOOK_SECRET = "hook-secret";
const ENV = {
	CALL_SITE_URL: "http://site.localhost:8001",
	CALL_API_KEY: KEY,
	CALL_API_SECRET: SECRET,
	CALL_FROM_NUMBER: "+918000000001",
	CALL_ASSISTANT: "asst1",
	ALLOWED_PHONES: `${PHONE}, +91 98000-99104`,
	CALL_WEBHOOK_SECRET: HOOK_SECRET,
};
const START = { mode: "ai", phone: PHONE, name: "Asha", external_ref: "APP-1", idempotency_key: "k1", questions: [{ key: "a", label: "A" }] };
const open = [];

afterEach(async () => {
	for (const server of open.splice(0)) {
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
	}
});

/** Listen on a free local port and return it. */
async function listen(server) {
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	open.push(server);
	return server.address().port;
}

/** The lab in front of a fake site. `answer(req)` gives `[status, text]`. */
async function start(answer = () => [200, '{"message":{"accepted":true,"call":"c1","status":"Queued"}}'], env = {}, timeoutMs = 2000) {
	const seen = [];
	const site = http.createServer(async (req, res) => {
		let text = "";
		for await (const part of req) text += part;
		seen.push({ method: req.method, url: req.url, host: req.headers.host, auth: req.headers.authorization, body: text && JSON.parse(text) });
		const reply = answer(req);
		if (!reply) return;
		res.writeHead(reply[0], { "content-type": "application/json" });
		res.end(reply[1]);
	});
	const sitePort = await listen(site);
	const config = { ...readCallConfig({ ...ENV, CALL_SITE_URL: `http://site.localhost:${sitePort}`, ...env }), timeoutMs };
	return { port: await listen(createLabServer({}, config)), seen, site, sitePort };
}

/** Send one request to the lab. */
function ask(port, path, { method = "GET", body, headers = {} } = {}) {
	return new Promise((resolve, reject) => {
		const payload = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
		const request = http.request(
			{ host: "127.0.0.1", port, path, method, headers: { host: `localhost:${port}`, ...(payload && { "content-type": "application/json" }), ...headers } },
			(res) => {
				let text = "";
				res.on("data", (part) => (text += part));
				res.on("end", () => resolve({ status: res.statusCode, text, body: JSON.parse(text) }));
			},
		);
		request.on("error", reject);
		request.end(payload);
	});
}

test("the settings: missing, wrong and right ones", () => {
	assert.equal(readCallConfig({}), null);
	for (const url of ["http://example.com", "ftp://site.localhost", "nonsense", "https://user:pw@example.com"]) {
		assert.throws(() => readCallConfig({ ...ENV, CALL_SITE_URL: url }), /CALL_SITE_URL/, url);
	}
	assert.equal(readCallConfig({ ...ENV, CALL_SITE_URL: "https://site.example.com" }).siteUrl.host, "site.example.com");
	for (const name of ["CALL_API_KEY", "CALL_API_SECRET", "CALL_FROM_NUMBER"]) {
		assert.throws(() => readCallConfig({ ...ENV, [name]: " " }), new RegExp(name));
	}
	assert.throws(() => readCallConfig({ ...ENV, ALLOWED_PHONES: "12345" }), /ALLOWED_PHONES/);
	assert.deepEqual([...readCallConfig(ENV).allowedPhones], [PHONE, "+919800099104"]);
	assert.equal(readCallConfig({ ...ENV, ALLOWED_PHONES: "" }).allowedPhones.size, 0);
});

test("the page learns the numbers, but never the key or a secret", async () => {
	const { port } = await start();
	const { body, text } = await ask(port, "/api/calls/config");
	assert.deepEqual(body.phones, [PHONE, "+919800099104"]);
	assert.equal(body.from_number, ENV.CALL_FROM_NUMBER);
	assert.equal(body.can_ask_ai, true);
	assert.equal(body.is_real, false);
	const real = await listen(createLabServer({}, readCallConfig({ ...ENV, CALL_SITE_URL: "https://site.example.com" })));
	assert.equal((await ask(real, "/api/calls/config")).body.is_real, true);
	for (const secret of [KEY, SECRET, HOOK_SECRET]) assert.ok(!text.includes(secret));
});

test("a lab without settings says so and calls nobody", async () => {
	const port = await listen(createLabServer({}, null));
	assert.deepEqual((await ask(port, "/api/calls/config")).body, { configured: false });
	assert.equal((await ask(port, "/api/calls/start", { method: "POST", body: START })).status, 404);
});

test("each route sends the right request to the site", async () => {
	const { port, seen, sitePort } = await start();
	const reply = await ask(port, "/api/calls/start", { method: "POST", body: { ...START, from_number: "+1", assistant: "x" } });
	assert.deepEqual([reply.status, reply.body.call], [200, "c1"]);
	await ask(port, "/api/calls/get?call=c%201");
	await ask(port, "/api/calls/get?idempotency_key=k1");
	await ask(port, "/api/calls/cancel", { method: "POST", body: { call: "c1" } });
	await ask(port, "/api/calls/recording?call=c1");
	const api = "/api/method/ai_calling.ai_calling.api_v1.";
	assert.deepEqual(seen.map((r) => `${r.method} ${r.url.replace(api, "")}`), [
		"POST start_call", "GET get_call?call=c+1", "GET get_call?idempotency_key=k1", "POST cancel_call", "GET get_recording_url?call=c1",
	]);
	assert.ok(seen.every((r) => r.auth === `token ${KEY}:${SECRET}` && r.host === `site.localhost:${sitePort}`));
	assert.deepEqual(seen[0].body, { ...START, from_number: ENV.CALL_FROM_NUMBER, assistant: "asst1" });
});

test("a staff call sends the staff side and no assistant", async () => {
	const { port, seen } = await start();
	await ask(port, "/api/calls/start", { method: "POST", body: { ...START, mode: "staff_phone", agent_phone: "+919800099104" } });
	await ask(port, "/api/calls/start", { method: "POST", body: { ...START, mode: "staff_browser" } });
	assert.deepEqual(seen.map((r) => [r.body.agent_phone, Boolean(r.body.agent_ref), r.body.assistant]), [["+919800099104", true, undefined], [undefined, true, undefined]]);
});

test("a number that is not in the list is never called", async () => {
	const { port, seen } = await start();
	for (const [field, change] of [["phone", { phone: "+919999999999" }], ["agent_phone", { mode: "staff_phone", agent_phone: "+919999999999" }]]) {
		const { status, body } = await ask(port, "/api/calls/start", { method: "POST", body: { ...START, ...change } });
		assert.deepEqual([status, body.code, body.field], [403, "PHONE_NOT_ALLOWED", field]);
	}
	assert.equal(seen.length, 0);
});

test("without a list any number can be typed, also with spaces", async () => {
	const { port, seen } = await start(undefined, { ALLOWED_PHONES: "" });
	const body = { ...START, mode: "staff_phone", phone: " +91 99999-99999 ", agent_phone: "+1 (202) 555-0199" };
	assert.equal((await ask(port, "/api/calls/start", { method: "POST", body })).status, 200);
	assert.deepEqual([seen[0].body.phone, seen[0].body.agent_phone], ["+919999999999", "+12025550199"]);
});

const LOGIN = () => [200, '{"message":{"accepted":true,"token":"phone-token","expires_in":3600,"extra":"x"}}'];

test("login gives only the token, its time and can_rejoin", async () => {
	const { port, seen } = await start(LOGIN);
	const { status, body, text } = await ask(port, "/api/calls/login", { method: "POST", body: { agent_ref: "other", number: "+1" } });
	assert.deepEqual([status, body], [200, { token: "phone-token", expires_in: 3600 }]); // an older site gives no can_rejoin
	assert.ok(seen[0].url.endsWith("api_v1.get_phone_login"));
	assert.deepEqual(seen[0].body, { agent_ref: "test-lab", number: ENV.CALL_FROM_NUMBER, can_rejoin: true, line: true });
	const newer = await start(() => [200, '{"message":{"accepted":true,"token":"t","expires_in":60,"can_rejoin":true}}']);
	assert.deepEqual((await ask(newer.port, "/api/calls/login", { method: "POST", body: {} })).body, { token: "t", expires_in: 60, can_rejoin: true });
	const onLine = await start(() => [200, '{"message":{"accepted":true,"line_url":"wss://v.test/l?token=t","expires_in":60,"can_rejoin":true}}']);
	assert.deepEqual((await ask(onLine.port, "/api/calls/login", { method: "POST", body: {} })).body, { line_url: "wss://v.test/l?token=t", expires_in: 60, can_rejoin: true });
	for (const secret of [KEY, SECRET]) assert.ok(!text.includes(secret));
});

test("a refused login keeps the reason", async () => {
	const { port } = await start(() => [503, '{"message":{"accepted":false,"code":"UNAVAILABLE","detail":"d"}}']);
	const { status, body } = await ask(port, "/api/calls/login", { method: "POST", body: {} });
	assert.deepEqual([status, body.code, body.token], [503, "UNAVAILABLE", undefined]);
});

test("login and the personal phone need the lab's own page", async () => {
	const { port, seen } = await start(LOGIN);
	for (const path of ["login", "staff"]) {
		for (const headers of [{ "x-forwarded-for": "1.2.3.4" }, { origin: "https://evil.example" }, { "content-type": "text/plain" }]) {
			assert.equal((await ask(port, `/api/calls/${path}`, { method: "POST", body: { phone: "" }, headers })).status, 403, path);
		}
		assert.equal((await ask(port, `/api/calls/${path}`)).status, 404, path);
	}
	assert.equal(seen.length, 0);
});

test("saving the personal phone sends save_staff, and an empty one removes it", async () => {
	const { port, seen } = await start();
	for (const phone of ["+91 98000-99104", "", "  "]) await ask(port, "/api/calls/staff", { method: "POST", body: { phone, agent_ref: "other" } });
	assert.ok(seen.every((r) => r.url.endsWith("api_v1.save_staff")));
	assert.deepEqual(seen.map((r) => r.body), ["+919800099104", "", ""].map((phone) => ({ agent_ref: "test-lab", phone })));
});

test("a wrong personal phone is not saved", async () => {
	const { port, seen } = await start();
	for (const [phone, status] of [["123", 400], [undefined, 400], [null, 400], [5, 400], ["+919999999999", 403]]) {
		assert.equal((await ask(port, "/api/calls/staff", { method: "POST", body: { phone } })).status, status, String(phone));
	}
	assert.equal(seen.length, 0);
});

const NOTE = { call: "c1", note_ref: "n1", text: "Wants 40 kg <b>", title: "T", tags: ["a b"], remind_at: "2027-01-05T10:00:00Z" };
const NOTE_POSTS = [
	["note", "save_note", NOTE, { agent_ref: "test-lab" }],
	["note-delete", "delete_note", { call: "c1", note_ref: "n1" }, {}],
	["note-file", "add_note_file", { call: "c1", note_ref: "n1", file_name: "a.pdf", content: "QQ==" }, {}],
	["note-file-delete", "delete_note_file", { call: "c1", note_ref: "n1", file: "f1" }, {}],
];

test("each note route sends its own fields, and the staff ID comes from the settings", async () => {
	const { port, seen } = await start();
	for (const [path, , fields] of NOTE_POSTS) {
		const { status } = await ask(port, `/api/calls/${path}`, { method: "POST", body: { ...fields, agent_ref: "other", api_user: "x" } });
		assert.equal(status, 200, path);
	}
	assert.deepEqual(seen.map((r) => [r.method, r.url.split("api_v1.")[1], r.body]), NOTE_POSTS.map(([, name, fields, more]) => ["POST", name, { ...fields, ...more }]));
	assert.ok(seen.every((r) => r.auth === `token ${KEY}:${SECRET}`));
});

test("a title, tags or reminder that is not sent stays out, and an empty one is sent", async () => {
	const { port, seen } = await start();
	await ask(port, "/api/calls/note", { method: "POST", body: { call: "c1", note_ref: "n1", text: "t" } });
	await ask(port, "/api/calls/note", { method: "POST", body: { call: "c1", note_ref: "n1", text: "t", title: "", tags: [], remind_at: "" } });
	assert.deepEqual(Object.keys(seen[0].body).sort(), ["agent_ref", "call", "note_ref", "text"]);
	assert.deepEqual([seen[1].body.title, seen[1].body.tags, seen[1].body.remind_at], ["", [], ""]);
});

test("notes, due notes and a file are read from the API", async () => {
	const { port, seen } = await start(() => [200, '{"message":{"notes":[],"has_more":false}}'], { CALL_STAFF_ID: "desk 1&x" });
	assert.deepEqual((await ask(port, "/api/calls/notes?call=c%201")).body, { notes: [], has_more: false });
	await ask(port, "/api/calls/due-notes?agent_ref=other");
	await ask(port, "/api/calls/note-file?call=c1&note_ref=n1&file=f1");
	assert.deepEqual(seen.map((r) => r.url.split("api_v1.")[1]), ["get_notes?call=c+1", "get_due_notes?agent_ref=desk+1%26x", "get_note_file?call=c1&note_ref=n1&file=f1"]);
});

test("a file of 3 MB passes, a bigger request and a long note do not", async () => {
	const { port, seen } = await start();
	const file = (bytes) => ({ call: "c1", note_ref: "n1", file_name: "a.txt", content: Buffer.alloc(bytes, "a").toString("base64") });
	assert.equal((await ask(port, "/api/calls/note-file", { method: "POST", body: file(3 * 1024 * 1024) })).status, 200);
	assert.equal(seen[0].body.content.length, 4 * 1024 * 1024);
	assert.equal((await ask(port, "/api/calls/note-file", { method: "POST", body: file(4 * 1024 * 1024) })).status, 400);
	assert.equal((await ask(port, "/api/calls/note", { method: "POST", body: { ...NOTE, text: "a".repeat(70 * 1024) } })).status, 400);
	assert.equal(seen.length, 1);
});

test("the note routes need the lab's own page", async () => {
	const { port, seen } = await start();
	for (const [path, , body] of NOTE_POSTS) {
		for (const headers of [{ "x-forwarded-for": "1.2.3.4" }, { origin: "https://evil.example" }, { "content-type": "text/plain" }]) {
			assert.equal((await ask(port, `/api/calls/${path}`, { method: "POST", body, headers })).status, 403, path);
		}
	}
	for (const path of ["notes?call=c1", "due-notes", "note-file?file=f"]) {
		assert.equal((await ask(port, `/api/calls/${path}`, { headers: { "x-forwarded-for": "1.2.3.4" } })).status, 403, path);
	}
	assert.equal(seen.length, 0);
});

test("something that is not a phone number is never called", async () => {
	for (const list of ["", ENV.ALLOWED_PHONES]) {
		const { port, seen } = await start(undefined, { ALLOWED_PHONES: list });
		const wrong = [undefined, null, "", "  ", 5, [PHONE], {}, "9800099103", "+91", "+91abc", `${PHONE},${PHONE}`, "+9198000991039999999"];
		for (const value of wrong) {
			for (const [field, change] of [["phone", { phone: value }], ["agent_phone", { mode: "staff_phone", agent_phone: value }]]) {
				const { status, body } = await ask(port, "/api/calls/start", { method: "POST", body: { ...START, ...change } });
				assert.deepEqual([status, body.code, body.field], [400, "PHONE_INVALID", field], JSON.stringify(change));
			}
		}
		assert.equal(seen.length, 0);
	}
});

test("a staff member can't be connected to their own phone", async () => {
	const { port, seen } = await start();
	const { status, body } = await ask(port, "/api/calls/start", { method: "POST", body: { ...START, mode: "staff_phone", agent_phone: `${PHONE.slice(0, 3)} ${PHONE.slice(3)}` } });
	assert.deepEqual([status, body.code, body.field], [400, "SAME_PHONE", "agent_phone"]);
	assert.equal(seen.length, 0);
});

test("a refusal of the site keeps its status and code", async () => {
	const { port } = await start(() => [409, '{"success":false,"message":{"accepted":false,"code":"CALL_IN_PROGRESS","detail":"d"}}']);
	const { status, body } = await ask(port, "/api/calls/start", { method: "POST", body: START });
	assert.deepEqual([status, body.code], [409, "CALL_IN_PROGRESS"]);
});

test("a site that gives no answer of the API", async () => {
	for (const [answer, words] of [
		[() => [403, "<html>"], /API key/], [() => [401, '{"exc_type":"AuthenticationError"}'], /API key/],
		[() => [500, "<html>"], /500/], [() => [200, '{"message":"pong"}'], /200/], [() => null, /too long/],
	]) {
		const { port } = await start(answer, {}, 200);
		const { status, body } = await ask(port, "/api/calls/get?call=c1");
		assert.deepEqual([status, body.code], [502, "NO_ANSWER"]);
		assert.match(body.detail, words);
	}
	const { port, site } = await start();
	site.closeAllConnections();
	site.close();
	assert.match((await ask(port, "/api/calls/get?call=c1")).body.detail, /can't be reached/);
});

test("only the lab's own page on this computer may ask", async () => {
	const { port, seen } = await start();
	for (const headers of [{ "x-forwarded-for": "1.2.3.4" }, { host: "lab.ngrok.app" }, { origin: "https://evil.example" }, { "content-type": "text/plain" }]) {
		assert.equal((await ask(port, "/api/calls/start", { method: "POST", body: START, headers })).status, 403, JSON.stringify(headers));
	}
	assert.equal((await ask(port, "/api/calls/config", { headers: { "x-forwarded-for": "1.2.3.4" } })).status, 403);
	assert.equal((await ask(port, "/api/calls/start", { method: "POST", body: "[1]" })).status, 400);
	assert.equal((await ask(port, "/api/calls/nothing")).status, 404);
	assert.equal(seen.length, 0);
});

test("a webhook counts only with a good and new signature, also through a tunnel", async () => {
	const { port } = await start();
	const raw = '{"call":"c1","status":"Completed","result_version":"1"}';
	/** Headers of a message signed at `at`. */
	const signed = (at, secret = HOOK_SECRET) => ({
		host: "lab.ngrok.app", "x-forwarded-for": "1.2.3.4", "x-msuite-timestamp": String(at),
		"x-msuite-signature": createHmac("sha256", secret).update(`${at}.${raw}`).digest("hex"),
	});
	const send = (headers, body = raw) => ask(port, "/api/calls/webhook", { method: "POST", body, headers });
	assert.equal((await send(signed(Date.now()))).status, 200);
	const bad = [signed(Date.now(), "other"), signed(Date.now() - 6 * 60_000), signed("abc"), { host: "lab.ngrok.app" }, { ...signed(Date.now()), "x-msuite-signature": "é" }];
	for (const headers of bad.slice(0, 4)) assert.equal((await send(headers)).status, 401);
	assert.equal((await send(signed(Date.now()), raw.replace("c1", "c2"))).status, 401);
	const { body } = await ask(port, "/api/calls/webhooks");
	assert.deepEqual(body.webhooks.map((w) => [w.call, w.status]), [["c1", "Completed"]]);
	const without = await start(undefined, { CALL_WEBHOOK_SECRET: "" });
	assert.equal((await ask(without.port, "/api/calls/webhook", { method: "POST", body: raw, headers: signed(Date.now(), "") })).status, 404);
});
