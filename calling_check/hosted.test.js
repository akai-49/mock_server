import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { afterEach, mock, test } from "node:test";
import vercel from "../api/[...path].js";
import { dispatchApiRoute } from "../routes.js";

const PASSWORD = "a-long-test-password-é";
const PHONE = "+12025550103";
const ENV = {
	CALL_SITE_URL: "https://client.example.com",
	CALL_API_KEY: "test-key-abc",
	CALL_API_SECRET: "test-secret-xyz",
	CALL_FROM_NUMBER: "+12025550100",
	CALL_ASSISTANT: "asst1",
	ALLOWED_PHONES: `${PHONE},+12025550104`,
	CALL_PAGE_PASSWORD: PASSWORD,
	CALL_WEBHOOK_SECRET: "hook-secret",
};
const START = { mode: "ai", phone: PHONE, external_ref: "APP-1", idempotency_key: "k1" };
const ROUTES = [["GET", "config"], ["GET", "webhooks"], ["GET", "get?call=c1"], ["GET", "recording?call=c1"], ["POST", "start", START], ["POST", "cancel", { call: "c1" }]];
const realEnv = { ...process.env };
const open = [];

afterEach(async () => {
	mock.restoreAll();
	process.env = { ...realEnv };
	for (const server of open.splice(0)) {
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
	}
});

/** Put a fake site behind https, and give the function these settings. Returns the requests that the site gets. */
async function setUp(env = {}, reply = '{"message":{"accepted":true,"call":"c1","status":"Queued"}}') {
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
	mock.method(https, "request", (options, done) => http.request({ ...options, host: "127.0.0.1", port }, done));
	process.env = { ...realEnv, ...ENV, ...env };
	return seen;
}

/** Ask the Vercel function, as its own page does. */
async function ask(method, path, { body, password = PASSWORD, headers = {} } = {}) {
	const sent = {};
	const answer = { headers: {} };
	const response = {
		setHeader: (name, value) => (answer.headers[name.toLowerCase()] = value),
		json: (data) => Object.assign(answer, { status: response.statusCode, body: JSON.parse(JSON.stringify(data)) }),
	};
	if (password) sent["x-lab-password"] = encodeURIComponent(password);
	if (body !== undefined) sent["content-type"] = "application/json";
	await vercel({ method, url: `/api/calls/${path}`, headers: { host: "lab.example.com", ...sent, ...headers }, body }, response);
	return answer;
}

test("without the right password, no route works and nothing is shown", async () => {
	const seen = await setUp();
	for (const [method, path, body] of ROUTES) {
		for (const password of ["wrong", PASSWORD.toUpperCase(), `${PASSWORD}x`, " "]) {
			const { status, body: said } = await ask(method, path, { body, password });
			assert.deepEqual([status, said.code], [401, "PASSWORD_WRONG"], `${path} ${password}`);
		}
	}
	for (const [method, path, body] of ROUTES.slice(1)) assert.equal((await ask(method, path, { body, password: "" })).status, 401, path);
	const first = await ask("GET", "config", { password: "" });
	assert.deepEqual([first.status, first.body], [200, { configured: true, needs_password: true }]);
	assert.equal(first.headers["cache-control"], "no-store");
	assert.equal(seen.length, 0);
});

test("a password header that is not valid text is refused, not a crash", async () => {
	await setUp();
	assert.equal((await ask("GET", "get", { password: "", headers: { "x-lab-password": "%E0%A4%A" } })).status, 401);
	assert.equal((await ask("GET", "get", { password: "", headers: { "x-lab-password": ["a", "b"] } })).status, 401);
});

test("with the password, a call starts with the number and assistant of the settings", async () => {
	const seen = await setUp();
	const { status, body } = await ask("POST", "start", { body: { ...START, from_number: "+12025550199", assistant: "other" } });
	assert.deepEqual([status, body.call], [200, "c1"]);
	const [request] = seen;
	assert.equal(request.host, "client.example.com");
	assert.equal(request.auth, "token test-key-abc:test-secret-xyz");
	assert.equal(request.url, "/api/method/ai_calling.ai_calling.api_v1.start_call");
	assert.deepEqual([request.body.from_number, request.body.assistant, request.body.phone], ["+12025550100", "asst1", PHONE]);
});

test("reading, cancelling and the recording go to the API", async () => {
	const seen = await setUp();
	await ask("GET", "get?idempotency_key=k%201");
	await ask("GET", "recording?call=c1");
	await ask("POST", "cancel", { body: { call: "c1" } });
	assert.deepEqual(seen.map(({ method, url }) => `${method} ${url.split("api_v1.")[1]}`), ["GET get_call?idempotency_key=k+1", "GET get_recording_url?call=c1", "POST cancel_call"]);
});

test("a phone outside the list is refused before the site is asked", async () => {
	const seen = await setUp();
	for (const change of [{ phone: "+12025550999" }, { phone: "" }, { phone: [PHONE] }, { mode: "staff_phone", agent_phone: "+12025550999" }]) {
		const { status, body } = await ask("POST", "start", { body: { ...START, ...change } });
		assert.deepEqual([status, body.code], [403, "PHONE_NOT_ALLOWED"]);
		assert.match(body.detail, /in Vercel/);
	}
	assert.equal(seen.length, 0);
});

test("a body that is not a JSON object is refused", async () => {
	const seen = await setUp();
	assert.equal((await ask("POST", "start", { body: START, headers: { "content-type": "text/plain" } })).status, 403);
	for (const body of ["[1]", "nonsense", "null"]) assert.equal((await ask("POST", "start", { body })).status, 400, body);
	assert.equal((await ask("POST", "start", { body: "" })).body.code, "PHONE_NOT_ALLOWED");
	assert.equal(seen.length, 0);
});

test("the settings that the page gets, and no secret in any answer", async () => {
	await setUp({ CALL_READ_EVERY_SECONDS: "7", CALL_STAFF_ID: "desk-1" });
	const { body } = await ask("GET", "config");
	assert.deepEqual([body.site, body.is_real, body.from_number, body.phones.length, body.read_every_seconds, body.settings_in], ["client.example.com", true, "+12025550100", 2, 7, "Vercel"]);
	assert.equal(body.has_webhook, false, "copies of the function share no memory");
	for (const [method, path, fields] of ROUTES) {
		const text = JSON.stringify(await ask(method, path, { body: fields }));
		for (const secret of [ENV.CALL_API_KEY, ENV.CALL_API_SECRET, PASSWORD, ENV.CALL_WEBHOOK_SECRET]) assert.ok(!text.includes(secret), path);
	}
});

test("the staff ID and the time limit come from the settings", async () => {
	const seen = await setUp({ CALL_STAFF_ID: "desk-1" });
	await ask("POST", "start", { body: { ...START, mode: "staff_browser" } });
	assert.equal(seen[0].body.agent_ref, "desk-1");
	mock.restoreAll();
	await setUp({ CALL_SITE_TIMEOUT_SECONDS: "1" }, "");
	const { status, body } = await ask("GET", "get?call=c1");
	assert.deepEqual([status, body.code, body.detail], [502, "NO_ANSWER", "The site took too long."]);
});

test("a tunnel that is off gives a clear message", async () => {
	await setUp({}, "<html>The endpoint is offline</html>");
	const { status, body } = await ask("GET", "get?call=c1");
	assert.deepEqual([status, body.code], [502, "NO_ANSWER"]);
});

test("a missing or wrong setting turns calls off and is named, without its value", async () => {
	const cases = {
		CALL_SITE_URL: ["", "http://client.example.com", "http://site.localhost:8001", "nonsense"],
		CALL_API_KEY: [""],
		CALL_API_SECRET: [" "],
		CALL_FROM_NUMBER: ["", "12345"],
		ALLOWED_PHONES: ["", "nonsense"],
		CALL_PAGE_PASSWORD: ["", "fifteen-chars-x"],
		CALL_SITE_TIMEOUT_SECONDS: ["0", "56", "x"],
		CALL_READ_EVERY_SECONDS: ["0", "61", "1.5"],
	};
	for (const [name, values] of Object.entries(cases)) {
		for (const value of values) {
			const seen = await setUp({ [name]: value });
			const { status, body } = await ask("GET", "config", { password: "" });
			assert.deepEqual([status, body.configured], [200, false], `${name}=${value}`);
			assert.ok(body.problem.includes(name), `${name}=${value}: ${body.problem}`);
			if (value.length > 3) assert.ok(!body.problem.includes(value), name);
			assert.equal((await ask("POST", "start", { body: START })).status, 404);
			assert.equal(seen.length, 0);
			mock.restoreAll();
		}
	}
});

test("a copy with no settings only says that calls are not set up", async () => {
	await setUp(Object.fromEntries(Object.keys(ENV).map((name) => [name, ""])));
	assert.deepEqual((await ask("GET", "config", { password: "" })).body, { configured: false });
});

test("the Cloudflare copy has no calling routes", async () => {
	const { status, data } = await dispatchApiRoute({ method: "GET", pathname: "/api/calls/config", readBody: async () => ({}), env: ENV });
	assert.equal(status, 404);
	assert.ok(!data.configured);
});
