/**
 * Stand-in for the provider and the AI calling voice backend, for a local MSuite site. It places no call.
 *
 * It answers as they do, and then reports a made-up call to the site: it rings, they talk, it ends. The last digit of
 * the called number picks the end: 1 nobody answers, 2 busy, any other they talk. In a browser call you hear yourself.
 *
 * Settings: VOICE_STUB_PORT, CALL_SITE_URL, PROVIDER_KEY and PROVIDER_SECRET. Without CALL_SITE_URL it only answers.
 * The site's Provider URL is http://127.0.0.1:<port>. GET /requests shows what the site sent.
 */
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseObject, readBytes } from "./otp_login_check/server.js";

const HOST = "127.0.0.1";
const MAX_BODY_BYTES = 1024 * 1024;
const STEP_MS = 3000; // each part of a made-up call
const REQUESTS_KEPT = 100;
const RELAY_PATH = "/api/method/msuite.api.v1.ai_calling_relay.call";
const SITE_API = "/api/method/ai_calling.ai_calling.";
const RECIPIENT = "doctype.ai_calling_broadcast.ai_calling_broadcast.update_broadcast_recipient";
const ENDS = { 1: "No Answer", 2: "Busy" };
const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"; // RFC 6455

/** Pause between two parts of a call. */
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** One text or close frame to a browser: never masked, and never longer than 65535 bytes. */
function frame(text, opcode = 1) {
	const data = Buffer.from(text);
	const head = data.length < 126 ? [0x80 | opcode, data.length] : [0x80 | opcode, 126, data.length >> 8, data.length & 0xff];
	return Buffer.concat([Buffer.from(head), data]);
}

/**
 * Take the whole frames out of the bytes that a browser sent.
 *
 * @param {Buffer} bytes What has arrived.
 * @returns {{ frames: {opcode: number, text: string}[], rest: Buffer }} The frames, and the start of the next one.
 */
function readFrames(bytes) {
	const frames = [];
	let rest = bytes;
	while (rest.length >= 6) {
		const short = rest[1] & 0x7f;
		if (short === 127) return { frames: [{ opcode: 8, text: "" }], rest }; // 64 KB or more: no phone sound
		const start = short === 126 ? 4 : 2;
		const length = short === 126 ? rest.readUInt16BE(2) : short;
		if (rest.length < start + 4 + length) break;
		const mask = rest.subarray(start, start + 4);
		const data = Buffer.from(rest.subarray(start + 4, start + 4 + length)).map((byte, i) => byte ^ mask[i % 4]);
		frames.push({ opcode: rest[0] & 0x0f, text: data.toString("utf8") });
		rest = rest.subarray(start + 4 + length);
	}
	return { frames, rest };
}

/**
 * Create the stand-in.
 *
 * @param {object} [options]
 * @param {URL|null} [options.siteUrl] The site that gets the reports. Without it, nothing is reported.
 * @param {string} [options.providerKey] Provider key in MSuite Settings of the site.
 * @param {string} [options.providerSecret] Its secret.
 * @param {number} [options.stepMs] How long each part of a call takes.
 * @returns {http.Server} Server that is not listening yet.
 */
export function createVoiceStub({ siteUrl = null, providerKey = "", providerSecret = "", stepMs = STEP_MS } = {}) {
	const received = [];
	const broadcasts = new Map(); // ID: whether it was stopped
	const calls = new Map(); // open staff calls by ID: {token, socket, startedAt, isOver}

	/** Tell the site something, as the voice backend does. Returns its answer; undefined when it refused. */
	async function report(method, fields) {
		if (!siteUrl) return undefined;
		return new Promise((resolve) => {
			const request = http.request(
				{
					host: HOST, port: siteUrl.port || 80, path: SITE_API + method, method: "POST",
					headers: {
						host: siteUrl.host, "content-type": "application/json",
						"x-msuite-provider-key": providerKey, "x-msuite-provider-secret": providerSecret,
					},
				},
				async (response) => {
					const answer = parseObject(await readBytes(response, MAX_BODY_BYTES));
					if (response.statusCode !== 200) console.error(`The site refused ${method}: ${response.statusCode}`);
					resolve(response.statusCode === 200 ? answer?.message : undefined);
				},
			);
			request.on("error", (error) => {
				console.error(`The site did not take ${method}: ${error.code}`);
				resolve(undefined);
			});
			request.end(JSON.stringify(fields));
		});
	}

	/** Report one AI call from start to end. */
	async function playAiCall(broadcast, recipient) {
		await wait(stepMs);
		if (broadcasts.get(broadcast.broadcast_id)) return;
		await report(RECIPIENT, { recipient: recipient.name, status: "Calling", attempt_count: 1 });
		await wait(stepMs);
		const end = ENDS[recipient.phone.at(-1)];
		if (!end) {
			await report("call_logging.create_call_log", {
				call_id: crypto.randomUUID(),
				assistant: broadcast.assistant,
				caller_number: recipient.phone,
				did_number: broadcast.phone_number,
				call_direction: "Outbound",
				call_status: "Answered",
				duration: Math.ceil(stepMs / 1000),
				broadcast: broadcast.broadcast_id,
				summary: "Practice call. Nobody was called.",
				key_data_points: (broadcast.info_fields_to_collect ?? []).map(({ label }) => `${label}: practice answer`).join("\n"),
			});
		}
		await report(RECIPIENT, { recipient: recipient.name, status: end ?? "Completed", attempt_count: 1 });
	}

	/** End a staff call, once: tell the browser and the site. */
	async function endStaffCall(id, status) {
		const call = calls.get(id);
		if (!call || call.isOver) return;
		call.isOver = true;
		if (call.socket?.writable) call.socket.end(Buffer.concat([frame('{"event":"ended"}'), frame("", 8)]));
		const duration = call.startedAt ? Math.round((Date.now() - call.startedAt) / 1000) : 0;
		await report("call_logging.update_human_call", { call_id: id, status, duration });
	}

	/** Report one staff call from start to end. A browser call goes on until somebody hangs up. */
	async function playStaffCall(id, phone, inBrowser) {
		const call = calls.get(id);
		for (const status of inBrowser ? ["Customer Ringing"] : ["Rep Ringing", "Customer Ringing"]) {
			if (call.isOver) return;
			await report("call_logging.update_human_call", { call_id: id, status });
			await wait(stepMs);
		}
		const end = ENDS[phone.at(-1)];
		if (end) return endStaffCall(id, end);
		if (call.isOver) return;
		call.startedAt = Date.now();
		await report("call_logging.update_human_call", { call_id: id, status: "Active" });
		if (call.socket?.writable) call.socket.write(frame('{"event":"connected"}'));
		if (inBrowser) return;
		await wait(stepMs);
		await endStaffCall(id, "Completed");
	}

	/** Start a staff call. The site has its record before it gets the answer, as with the real backend. */
	async function startStaffCall(body, inBrowser) {
		const id = (await report("call_logging.create_human_call", {
			lead: body.lead ?? "",
			agent: body.agent ?? "",
			agent_phone: inBrowser ? body.from_number : body.agent_phone,
			customer_phone: body.customer_phone,
		})) ?? crypto.randomUUID();
		const token = crypto.randomUUID();
		calls.set(id, { token, socket: null, startedAt: 0, isOver: false });
		if (siteUrl) playStaffCall(id, String(body.customer_phone), inBrowser);
		if (!inBrowser) return { human_call_id: id, status: "Rep Ringing" };
		const address = `ws://${HOST}:${server.address().port}/ws/browser-client/${id}?token=${token}`;
		return { call_id: id, status: "Customer Ringing", client_token: token, ws_url: address };
	}

	/** Hang up: the call was completed if they talked. */
	const hangUp = (id) => {
		endStaffCall(id, calls.get(id)?.startedAt ? "Completed" : "Cancelled");
		return { status: "ok" };
	};

	/** Each backend route: method, path, and the answer. */
	const routes = [
		["GET", /^\/health$/, () => ({ status: "ok" })],
		["GET", /^\/requests$/, () => received],
		[
			"POST",
			/^\/broadcast\/queue$/,
			(_match, body) => {
				if (!broadcasts.has(body.broadcast_id)) {
					broadcasts.set(body.broadcast_id, false); // like the real one, it takes a broadcast once
					if (siteUrl) for (const recipient of body.recipients ?? []) playAiCall(body, recipient);
				}
				return { status: "queued", broadcast_id: body.broadcast_id };
			},
		],
		[
			"POST",
			/^\/broadcast\/([^/]+)\/stop$/,
			([, id]) => {
				broadcasts.set(id, true);
				return { status: "stopped" };
			},
		],
		["POST", /^\/human-call\/start$/, (_match, body) => startStaffCall(body, false)],
		["POST", /^\/human-call\/([^/]+)\/hangup$/, ([, id]) => hangUp(id)],
		["POST", /^\/browser-call\/start$/, (_match, body) => startStaffCall(body, true)],
		["POST", /^\/browser-call\/hangup$/, (_match, body) => hangUp(body.call_id)],
	];

	/** The backend's answer to one request, or null when there is no such route. */
	async function answer(method, pathname, body) {
		const route = routes.find(([verb, pattern]) => verb === method && pattern.test(pathname));
		if (!route) return null;
		if (method === "POST") {
			received.push({ path: pathname, body });
			if (received.length > REQUESTS_KEPT) received.shift();
		}
		return route[2](pathname.match(route[1]), body);
	}

	const server = http.createServer(async (req, res) => {
		const reply = (status, data) => {
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(JSON.stringify(data));
		};
		const { pathname } = new URL(req.url, `http://${HOST}`);
		const body = req.method === "POST" ? parseObject(await readBytes(req, MAX_BODY_BYTES)) : {};
		if (!body) return reply(400, { detail: "Send a JSON object" });
		if (pathname !== RELAY_PATH) {
			const data = await answer(req.method, pathname, body);
			return data ? reply(200, data) : reply(404, { detail: "Not Found" });
		}
		// the site asks the provider, and the provider asks the backend
		const data = await answer(body.method ?? "POST", String(body.path), body.json ?? {});
		reply(200, {
			message: data ? { status: "success", data } : { status: "error", error_code: "NOT_FOUND", message: "Not Found" },
		});
	});

	// the sound connection of a browser call
	server.on("upgrade", (req, socket) => {
		socket.on("error", () => socket.destroy());
		const url = new URL(req.url, `http://${HOST}`);
		const id = url.pathname.match(/^\/ws\/browser-client\/([^/]+)$/)?.[1];
		const call = calls.get(id);
		const key = req.headers["sec-websocket-key"];
		if (!call || !key || call.isOver || url.searchParams.get("token") !== call.token) {
			socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
			return;
		}
		const accept = crypto.createHash("sha1").update(key + WEBSOCKET_GUID).digest("base64");
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
		call.socket = socket;
		if (call.startedAt) socket.write(frame('{"event":"connected"}'));
		let waiting = Buffer.alloc(0);
		socket.on("data", (part) => {
			const { frames, rest } = readFrames(Buffer.concat([waiting, part]));
			waiting = rest;
			for (const { opcode, text } of frames) {
				const event = opcode === 1 ? parseObject(Buffer.from(text)) : null;
				if (opcode === 8 || event?.event === "hangup") hangUp(id);
				else if (event?.event === "media" && call.startedAt && socket.writable) socket.write(frame(text)); // an echo
			}
		});
		socket.on("close", () => hangUp(id));
	});
	return server;
}

/** Start the stand-in from the command line. */
function main() {
	const { VOICE_STUB_PORT, CALL_SITE_URL, PROVIDER_KEY, PROVIDER_SECRET } = process.env;
	const port = Number(VOICE_STUB_PORT);
	const siteUrl = CALL_SITE_URL ? new URL(CALL_SITE_URL) : null;
	if (!port) throw new Error("Set VOICE_STUB_PORT, for example: VOICE_STUB_PORT=8007 node voice-backend-stub.js");
	if (siteUrl && siteUrl.protocol !== "http:") throw new Error("The stand-in is only for a site on this computer.");
	const server = createVoiceStub({ siteUrl, providerKey: PROVIDER_KEY, providerSecret: PROVIDER_SECRET });
	server.on("error", (error) => {
		console.error(error.message);
		process.exit(1);
	});
	server.listen(port, HOST, () => {
		console.log(`Voice backend stand-in: http://${HOST}:${port}. It calls nobody.`);
		console.log(siteUrl ? `It reports made-up calls to ${siteUrl.host}.` : "It reports nothing: CALL_SITE_URL is not set.");
	});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		main();
	} catch (error) {
		console.error(error.message);
		process.exit(1);
	}
}
