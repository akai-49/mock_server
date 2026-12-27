import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, test } from "node:test";
import { createVoiceStub } from "../voice-backend-stub.js";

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

/** The stub with a fake site. `reports` holds what it told the site: `[method, fields]`. */
async function start({ withSite = true } = {}) {
	const reports = [];
	const site = http.createServer(async (req, res) => {
		let text = "";
		for await (const part of req) text += part;
		reports.push([req.url.split(".").at(-1), JSON.parse(text), req.headers["x-msuite-provider-key"]]);
		res.writeHead(200, { "content-type": "application/json" });
		res.end('{"message":"log1"}');
	});
	const siteUrl = withSite ? new URL(`http://site.localhost:${await listen(site)}`) : null;
	const port = await listen(createVoiceStub({ siteUrl, providerKey: "pk", providerSecret: "ps", stepMs: 5 }));
	/** A backend request, as the site sends it through the provider. */
	const relay = async (path, json, method = "POST") => {
		const response = await fetch(`http://127.0.0.1:${port}/api/method/msuite.api.v1.ai_calling_relay.call`, {
			method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ method, path, json }),
		});
		return (await response.json()).message;
	};
	return { port, reports, relay };
}

/** Wait until `check` is true, at most a second. */
async function until(check) {
	for (let i = 0; i < 100 && !check(); i++) await new Promise((done) => setTimeout(done, 10));
	assert.ok(check(), "it did not happen");
}

const AI = { broadcast_id: "b1", phone_number: "+918000000001", recipients: [{ name: "r1", phone: "+919800099103" }], info_fields_to_collect: [{ label: "Capacity" }, { label: "Hours" }] };

test("it answers as the provider does", async () => {
	const { relay } = await start({ withSite: false });
	assert.deepEqual(await relay("/broadcast/queue", AI), { status: "success", data: { status: "queued", broadcast_id: "b1" } });
	assert.deepEqual(await relay("/health", null, "GET"), { status: "success", data: { status: "ok" } });
	const missing = await relay("/nothing", {});
	assert.deepEqual([missing.status, missing.error_code], ["error", "NOT_FOUND"]);
});

test("an AI call is reported with one answer for each question, once", async () => {
	const { relay, reports } = await start();
	await relay("/broadcast/queue", AI);
	await relay("/broadcast/queue", AI);
	await until(() => reports.length === 3);
	await new Promise((done) => setTimeout(done, 40));
	assert.deepEqual(reports.map(([method, fields]) => [method, fields.status]), [
		["update_broadcast_recipient", "Calling"], ["create_call_log", undefined], ["update_broadcast_recipient", "Completed"],
	]);
	const log = reports[1][1];
	assert.deepEqual([log.broadcast, log.did_number, log.key_data_points.split("\n").map((l) => l.split(":")[0])], ["b1", "+918000000001", ["Capacity", "Hours"]]);
	assert.equal(reports[0][2], "pk");
});

test("the last digit of the number picks the end", async () => {
	for (const [digit, end] of [["1", "No Answer"], ["2", "Busy"]]) {
		const { relay, reports } = await start();
		await relay("/broadcast/queue", { ...AI, recipients: [{ name: "r1", phone: `+91980009910${digit}` }] });
		await until(() => reports.length === 2);
		assert.equal(reports[1][1].status, end);
		const staff = await start();
		await staff.relay("/human-call/start", { customer_phone: `+91980009910${digit}`, agent_phone: "+919800099104" });
		await until(() => staff.reports.at(-1)[1].status === end);
	}
});

test("a stopped broadcast is not called", async () => {
	const { relay, reports } = await start();
	await relay("/broadcast/queue", AI);
	await relay("/broadcast/b1/stop", { hangup_active: false });
	await new Promise((done) => setTimeout(done, 40));
	assert.equal(reports.length, 0);
});

test("a staff call has its record before the answer, and ends", async () => {
	const { relay, reports } = await start();
	const reply = await relay("/human-call/start", { agent: "svc", customer_phone: "+919800099103", agent_phone: "+919800099104" });
	assert.equal(reply.data.human_call_id, "log1");
	assert.equal(reports[0][0], "create_human_call");
	await until(() => reports.at(-1)[1].status === "Completed");
	assert.deepEqual(reports.slice(1).map(([, f]) => f.status), ["Rep Ringing", "Customer Ringing", "Active", "Completed"]);
});

test("hanging up ends a staff call at once, and only once", async () => {
	const { relay, reports } = await start();
	await relay("/human-call/start", { agent: "svc", customer_phone: "+919800099103", agent_phone: "+919800099104" });
	await relay("/human-call/log1/hangup", {});
	await new Promise((done) => setTimeout(done, 60));
	assert.deepEqual(reports.filter(([, f]) => ["Completed", "Cancelled"].includes(f.status)).length, 1);
	assert.ok(["Completed", "Cancelled"].includes(reports.at(-1)[1].status));
});

test("a browser call: connected, your own sound comes back, hang up ends it", async () => {
	const { relay, reports } = await start();
	const { data } = await relay("/browser-call/start", { agent: "svc", customer_phone: "+919800099103", from_number: "+918000000001" });
	assert.match(data.ws_url, /^ws:\/\/127\.0\.0\.1:\d+\/ws\/browser-client\/log1\?token=/);
	assert.equal(reports[0][1].agent_phone, "+918000000001");
	const got = [];
	const socket = new WebSocket(data.ws_url);
	socket.onmessage = (event) => got.push(JSON.parse(event.data));
	await until(() => got.some((m) => m.event === "connected"));
	const payload = "A".repeat(216); // long enough for a 16-bit length
	socket.send(JSON.stringify({ event: "media", payload }));
	await until(() => got.some((m) => m.event === "media" && m.payload === payload));
	socket.send(JSON.stringify({ event: "hangup" }));
	await until(() => got.at(-1).event === "ended" && reports.at(-1)[1].status === "Completed");
	const refused = new WebSocket(data.ws_url.replace(/token=.*/, "token=wrong"));
	await new Promise((done) => (refused.onerror = done));
});

test("without a site it reports nothing", async () => {
	const { relay } = await start({ withSite: false });
	assert.ok((await relay("/human-call/start", { customer_phone: "+919800099103" })).data.human_call_id);
});
