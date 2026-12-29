import assert from "node:assert/strict";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, mock, test } from "node:test";
import vercel from "../api/[...path].js";
import { dispatchApiRoute } from "../routes.js";

const PHONE = "+12025550103";
const SETTINGS = {
	CALL_SITE_URL: "https://client.example.com",
	CALL_API_KEY: "test-key-abc",
	CALL_API_SECRET: "test-secret-xyz",
	CALL_FROM_NUMBER: "+12025550100",
	CALL_ASSISTANT: "asst1",
	ALLOWED_PHONES: `${PHONE},+12025550104`,
	CALL_STAFF_ID: "",
	CALL_SITE_TIMEOUT_SECONDS: "",
	CALL_READ_EVERY_SECONDS: "",
};
const START = { mode: "ai", phone: PHONE, external_ref: "APP-1", idempotency_key: "k1" };
const ROUTES = [["GET", "webhooks"], ["GET", "get?call=c1"], ["GET", "recording?call=c1"], ["POST", "start", START], ["POST", "cancel", { call: "c1" }], ["POST", "login", {}], ["POST", "staff", { phone: "" }],
	["GET", "notes?call=c1"], ["GET", "due-notes"], ["GET", "note-file?call=c1&note_ref=n1&file=f1"], ["POST", "note", { call: "c1", note_ref: "n1", text: "t" }],
	["POST", "note-delete", { call: "c1", note_ref: "n1" }], ["POST", "note-file", { call: "c1", note_ref: "n1", file_name: "a.txt", content: "QQ==" }], ["POST", "note-file-delete", { call: "c1", note_ref: "n1", file: "f1" }]];
const open = [];

afterEach(async () => {
	mock.restoreAll();
	for (const server of open.splice(0)) {
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
	}
});

/** Put a fake site behind https, at a public address. Returns the requests that the site gets. */
async function setUp({ reply = '{"message":{"accepted":true,"call":"c1","status":"Queued"}}', address = "93.184.216.34" } = {}) {
	const seen = [];
	const site = http.createServer(async (req, res) => {
		let text = "";
		for await (const part of req) text += part;
		seen.push({ method: req.method, url: req.url, host: req.headers.host, auth: req.headers.authorization, body: text && JSON.parse(text) });
		if (reply) res.end(reply);
	});
	await new Promise((done) => site.listen(0, "127.0.0.1", done));
	open.push(site);
	const { port } = site.address();
	mock.method(dns, "lookup", async () => [{ address, family: 4 }]);
	syncBuiltinESMExports(); // webhook.js reads the named export
	mock.method(https, "request", (options, done) => http.request({ ...options, host: "127.0.0.1", port }, done));
	return seen;
}

/** Ask the Vercel function, as its own page does. */
async function ask(method, path, { body, cookie, headers = {} } = {}) {
	const answer = { headers: {} };
	const response = {
		setHeader: (name, value) => (answer.headers[name.toLowerCase()] = value),
		json: (data) => Object.assign(answer, { status: response.statusCode, body: JSON.parse(JSON.stringify(data)) }),
	};
	const sent = { host: "lab.example.com", ...(cookie && { cookie }), ...(body !== undefined && { "content-type": "application/json" }), ...headers };
	await vercel({ method, url: `/api/calls/${path}`, headers: sent, body }, response);
	return answer;
}

/** Save settings and return the answer, with the cookie as the browser sends it back. */
async function save(changes = {}, cookie) {
	const answer = await ask("POST", "settings", { body: { ...SETTINGS, ...changes }, cookie });
	return { ...answer, cookie: answer.headers["set-cookie"]?.split(";")[0] };
}

test("without settings, the page is asked for them and nothing else works", async () => {
	const seen = await setUp();
	for (const cookie of [undefined, "other=1", "__Secure-lab-calls=nonsense", "__Secure-lab-calls=", "__Secure-lab-calls=W10", "__Secure-lab-calls=eyJDQUxMX1NJVEVfVVJMIjoxfQ"]) {
		assert.deepEqual((await ask("GET", "config", { cookie })).body, { configured: false, needs_settings: true }, cookie);
		for (const [method, path, body] of ROUTES) assert.equal((await ask(method, path, { body, cookie })).status, 404, path);
	}
	assert.equal(seen.length, 0);
});

test("the settings are kept in a cookie that no script can read", async () => {
	await setUp();
	const { status, body, headers } = await save();
	assert.deepEqual([status, body.success], [200, true]);
	const cookie = headers["set-cookie"];
	for (const part of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/api/calls/"]) assert.ok(cookie.includes(`; ${part}`), part);
	assert.match(cookie, /; Max-Age=604800/);
	assert.equal(headers["cache-control"], "no-store");
});

test("the page gets every setting back except the key and the secret", async () => {
	await setUp();
	const { cookie } = await save({ CALL_READ_EVERY_SECONDS: "7", CALL_STAFF_ID: "desk-1", extra: "x" });
	const { body } = await ask("GET", "config", { cookie });
	assert.deepEqual([body.configured, body.site, body.is_real, body.phones.length, body.read_every_seconds, body.has_webhook], [true, "client.example.com", true, 2, 7, false]);
	const { CALL_API_KEY, CALL_API_SECRET, ...shown } = SETTINGS;
	assert.deepEqual(body.settings, { ...shown, CALL_READ_EVERY_SECONDS: "7", CALL_STAFF_ID: "desk-1" });
	for (const [method, path, fields] of [["GET", "config"], ...ROUTES]) {
		const text = JSON.stringify(await ask(method, path, { body: fields, cookie }));
		assert.ok(!text.includes(CALL_API_KEY) && !text.includes(CALL_API_SECRET), path);
	}
});

test("a call starts with the number and assistant of the settings", async () => {
	const seen = await setUp();
	const { cookie } = await save();
	const { status, body } = await ask("POST", "start", { cookie: `a=b; ${cookie}; c=d`, body: { ...START, from_number: "+12025550199", assistant: "other" } });
	assert.deepEqual([status, body.call], [200, "c1"]);
	const [request] = seen;
	assert.deepEqual([request.host, request.auth], ["client.example.com", "token test-key-abc:test-secret-xyz"]);
	assert.equal(request.url, "/api/method/ai_calling.ai_calling.api_v1.start_call");
	assert.deepEqual([request.body.from_number, request.body.assistant, request.body.phone], ["+12025550100", "asst1", PHONE]);
});

test("reading, cancelling and the recording go to the API", async () => {
	const seen = await setUp();
	const { cookie } = await save();
	await ask("GET", "get?idempotency_key=k%201", { cookie });
	await ask("GET", "recording?call=c1", { cookie });
	await ask("POST", "cancel", { body: { call: "c1" }, cookie });
	assert.deepEqual(seen.map(({ method, url }) => `${method} ${url.split("api_v1.")[1]}`), ["GET get_call?idempotency_key=k+1", "GET get_recording_url?call=c1", "POST cancel_call"]);
});

test("every route of the notes reaches the API, with the staff ID of the settings", async () => {
	const seen = await setUp();
	const { cookie } = await save({ CALL_STAFF_ID: "desk-1" });
	for (const [method, path, body] of ROUTES.slice(7)) assert.equal((await ask(method, path, { body, cookie })).status, 200, path);
	assert.deepEqual(seen.map(({ url }) => url.split("api_v1.")[1].split("?")[0]), ["get_notes", "get_due_notes", "get_note_file", "save_note", "delete_note", "add_note_file", "delete_note_file"]);
	assert.ok(seen[1].url.endsWith("agent_ref=desk-1"));
	assert.equal(seen[3].body.agent_ref, "desk-1");
});

test("a phone outside the list, or a wrong body, is refused before the site is asked", async () => {
	const seen = await setUp();
	const { cookie } = await save();
	for (const change of [{ phone: "+12025550999" }, { mode: "staff_phone", agent_phone: "+12025550999" }]) {
		const { status, body } = await ask("POST", "start", { body: { ...START, ...change }, cookie });
		assert.deepEqual([status, body.code], [403, "PHONE_NOT_ALLOWED"]);
		assert.match(body.detail, /Only these phones can be called/);
	}
	assert.equal((await ask("POST", "start", { body: START, cookie, headers: { "content-type": "text/plain" } })).status, 403);
	for (const body of ["[1]", "nonsense", "null"]) assert.equal((await ask("POST", "start", { body, cookie })).status, 400, body);
	assert.equal(seen.length, 0);
});

test("without a list of phones any number can be called", async () => {
	const seen = await setUp();
	const { status, cookie } = await save({ ALLOWED_PHONES: "" });
	assert.equal(status, 200);
	assert.equal((await ask("POST", "start", { body: { ...START, phone: "+1 202 555 0999" }, cookie })).status, 200);
	assert.equal(seen[0].body.phone, "+12025550999");
});

test("a wrong setting is refused and named, and nothing is saved", async () => {
	await setUp();
	const cases = {
		CALL_SITE_URL: ["", "http://client.example.com", "http://site.localhost:8001", "nonsense", "https://u:p@example.com", "https://localhost", "https://10.0.0.1", 5],
		CALL_API_KEY: ["", "a\r\nb", "é"],
		CALL_API_SECRET: [" ", "a b"],
		CALL_FROM_NUMBER: ["", "12345"],
		ALLOWED_PHONES: ["nonsense"],
		CALL_SITE_TIMEOUT_SECONDS: ["0", "56", "x"],
		CALL_READ_EVERY_SECONDS: ["0", "61", "1.5"],
	};
	for (const [name, values] of Object.entries(cases)) {
		for (const value of values) {
			const { status, body, headers } = await save({ [name]: value });
			assert.deepEqual([status, body.code, body.field], [400, "BAD_SETTING", name], `${name}=${value}`);
			assert.doesNotMatch(body.detail, /[A-Z]_[A-Z]/, "the name on the form, not of the setting");
			assert.equal(headers["set-cookie"], undefined);
		}
	}
	const { body } = await save({ CALL_STAFF_ID: "x".repeat(4000) });
	assert.equal(body.code, "BAD_SETTING", "a browser drops a cookie over 4 KB");
	assert.equal((await ask("POST", "settings", { body: SETTINGS, headers: { "content-type": "text/plain" } })).status, 403);
	for (const wrong of ["[1]", "nonsense", "null"]) assert.equal((await ask("POST", "settings", { body: wrong })).status, 400);
});

test("a name that leads to a private address is refused, also after saving", async () => {
	const seen = await setUp({ address: "10.0.0.5" });
	const { status, body } = await save();
	assert.deepEqual([status, body.field], [400, "CALL_SITE_URL"]);
	mock.restoreAll();
	await setUp();
	const { cookie } = await save();
	mock.restoreAll();
	await setUp({ address: "169.254.169.254" });
	assert.equal((await ask("GET", "get?call=c1", { cookie })).body.code, "NO_ANSWER");
	assert.equal(seen.length, 0);
});

test("an edit keeps the key and secret, but only for the same site", async () => {
	const seen = await setUp();
	const first = await save();
	const empty = { CALL_API_KEY: "", CALL_API_SECRET: "" };
	const second = await save({ ...empty, CALL_ASSISTANT: "asst2" }, first.cookie);
	await ask("POST", "start", { body: START, cookie: second.cookie });
	assert.deepEqual([seen[0].auth, seen[0].body.assistant], ["token test-key-abc:test-secret-xyz", "asst2"]);
	const other = await save({ ...empty, CALL_SITE_URL: "https://other.example.com" }, first.cookie);
	assert.deepEqual([other.status, other.body.field], [400, "CALL_API_KEY"]);
});

test("forgetting deletes the cookie", async () => {
	await setUp();
	const { cookie } = await save();
	const { status, headers } = await ask("POST", "forget", { body: {}, cookie });
	assert.equal(status, 200);
	assert.match(headers["set-cookie"], /^__Secure-lab-calls=;.*Max-Age=0/);
});

test("the staff ID and the time limit come from the settings, and a site that is off gives a clear message", async () => {
	const seen = await setUp();
	const { cookie } = await save({ CALL_STAFF_ID: "desk-1" });
	await ask("POST", "start", { body: { ...START, mode: "staff_browser" }, cookie });
	assert.equal(seen[0].body.agent_ref, "desk-1");
	mock.restoreAll();
	await setUp({ reply: "" });
	const slow = await save({ CALL_SITE_TIMEOUT_SECONDS: "1" });
	assert.equal((await ask("GET", "get?call=c1", { cookie: slow.cookie })).body.detail, "The site took too long.");
	mock.restoreAll();
	await setUp({ reply: "<html>The endpoint is offline</html>" });
	assert.deepEqual((await ask("GET", "get?call=c1", { cookie })).status, 502);
});

test("the Cloudflare copy has no calling routes", async () => {
	const { status, data } = await dispatchApiRoute({ method: "GET", pathname: "/api/calls/config", readBody: async () => ({}) });
	assert.equal(status, 404);
	assert.ok(!data.needs_settings);
});
