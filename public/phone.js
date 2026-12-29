/**
 * The phone window of the Calls page: the sound of each call is here, so a refresh of that page ends no call.
 *
 * It takes the commands `{action: "call", request}` and `{action: "hangUp"}`, and reports:
 * - `state` {text, isBad, call, phone}: one line for the Calls page. `call` and `phone`: the incoming call, while there is one.
 * - `started` {key, status, body}: the API's answer to a start. Never with the `ws_url`.
 * - `failed` {key, text}: nobody was called.
 * - `received` {call}: an incoming call is over.
 */
import { receiveCalls } from "./ai-calling-browser-incoming.js";
import { servePhone } from "./ai-calling-browser-window.js";
import { startBrowserCall } from "./ai-calling-browser.js";
import { ask } from "./calls-api.js";

const $ = (id) => document.getElementById(id);
const NO_MICROPHONE = "The browser gave no microphone. Allow it for the phone window, then try again.";

/** What the server says about its settings. */
let lab = {};
/** The call that was started here, or null. */
let outgoing = null;
let isStarting = false;
/** What receives the incoming calls, or null. */
let incoming = null;
/** The incoming call that rings or runs: `{call, phone}`. */
let ringing = {};

const desk = servePhone({
	onCommand: ({ action, request }) => {
		if (action === "call") startCall(request);
		if (action === "hangUp") outgoing?.hangUp();
	},
});

/** Say something in this window, and on the Calls page. `id` is the place here. */
function say(id, text, isBad = false) {
	$(id).textContent = text;
	$(id).dataset.type = isBad ? "error" : "";
	desk.report("state", { text, isBad, ...ringing });
}

/** Turn a microphone off or on, and show it on its button. */
function setMuted(button, call, isMuted) {
	call?.setMuted(isMuted);
	button.setAttribute("aria-pressed", String(isMuted));
	button.textContent = isMuted ? "Unmute" : "Mute";
}

/** Whether a mute button is on. */
const isPressed = (button) => button.getAttribute("aria-pressed") === "true";

/** Start a call with the sound in this window. The Calls page gets the API's answer. */
async function startCall(request) {
	const key = request.idempotency_key;
	if (outgoing || isStarting) return desk.report("failed", { key, text: "The phone window has a call already. Hang up first." });
	isStarting = true;
	let isOver = false; // "lost" can come before startBrowserCall returns
	let reply = null;
	/** Give the Calls page the API's answer, without the secret address. */
	const reportStart = () => {
		const { ws_url: _secret, ...body } = reply.body;
		desk.report("started", { key, status: reply.status, body });
	};
	const words = { connected: "The person answered. Talk now.", ended: "The call ended.", lost: "The sound connection was lost, so the call is cancelled." };
	try {
		const call = await startBrowserCall({
			getAddress: async () => {
				reply = await ask("start", request);
				return reply.body.ws_url;
			},
			onEvent: (event) => {
				if (event === "lost") ask("cancel", { call: reply.body.call }); // the person can still be on the line
				if (event !== "connected") {
					isOver = true;
					outgoing = null;
					$("outgoing").hidden = true;
				}
				say("outgoing-news", words[event], event === "lost");
			},
			workletUrl: "/mic-worklet.js", // the policy of this page forbids blob:
		});
		if (!isOver) {
			outgoing = call;
			$("outgoing").hidden = false;
			setMuted($("outgoing-mute"), call, false);
		}
		reportStart(); // before the state: a refreshed page hears only the last report
		if (!isOver) say("outgoing-news", `Calling ${request.phone}…`);
	} catch {
		if (reply) reportStart();
		const text = reply ? "This call has no sound. Hang up on the Calls page, then start a new one." : `${NO_MICROPHONE} Nobody was called.`;
		if (!reply || reply.body.accepted) say("outgoing-news", text, true);
		if (!reply) desk.report("failed", { key, text });
	}
	isStarting = false;
}

/** Load the Plivo SDK once. It is a big file, so only a window that receives calls loads it. */
function loadPlivo() {
	return new Promise((resolve, reject) => {
		if (window.Plivo) return resolve(window.Plivo);
		const script = Object.assign(document.createElement("script"), { src: "/plivobrowsersdk.js" });
		script.onload = () => resolve(window.Plivo);
		script.onerror = () => reject(new Error("The Plivo SDK did not load."));
		document.head.append(script);
	});
}

/** Get a login for this browser. The token stays in memory. */
async function getLogin() {
	const { status, body } = await ask("login", {});
	if (status !== 200) throw new Error(body.detail ?? `Status ${status}`);
	return body;
}

/** Show the buttons of a call that rings, or of one that runs. */
function showRing(isConnected) {
	$("ring").hidden = false;
	$("answer").hidden = $("decline").hidden = isConnected;
	$("mute").hidden = $("hang-up").hidden = !isConnected;
	setMuted($("mute"), incoming, false);
	if (isConnected) $("hang-up").focus();
}

/** Show an event of the incoming calls. */
function onIncoming(event, { call, phone, error }) {
	const who = phone || "an unknown number";
	const ready = `Calls to ${lab.from_number} ring in the phone window.`;
	if (event === "ready") say("incoming-news", ready);
	if (event === "waiting") say("incoming-news", "Another tab receives the calls. This window takes over when you close it.");
	if (event === "error") say("incoming-news", `The login failed, and the phone tries again. ${error}`, true);
	if (event === "ringing") {
		ringing = { call, phone };
		$("ring-text").textContent = `Call from ${who}`;
		showRing(false);
		say("incoming-news", `Call from ${who}. Answer it in the phone window.`);
	}
	if (event === "connected") {
		$("ring-text").textContent = `You talk to ${who}`;
		showRing(true);
		say("incoming-news", `You talk to ${who}.`);
	}
	if (event === "ended") {
		ringing = {};
		if ($("ring").contains(document.activeElement)) $("receive").focus();
		$("ring").hidden = true;
		$("ring-text").textContent = "";
		if (call) desk.report("received", { call });
		say("incoming-news", `The call ended. ${ready}`);
	}
}

/** Start to receive calls in this window, or stop. */
async function toggleReceiving() {
	const button = $("receive");
	if (button.hasAttribute("aria-busy")) return;
	if (incoming) {
		incoming.stop();
		incoming = null;
		button.textContent = "Receive calls";
		return say("incoming-news", "The phone window doesn't receive calls now.");
	}
	button.setAttribute("aria-busy", "true");
	say("incoming-news", "Signing in…");
	try {
		incoming = await receiveCalls({ getLogin, onEvent: onIncoming, Plivo: await loadPlivo() });
		button.textContent = "Stop receiving calls";
	} catch (error) {
		say("incoming-news", error instanceof DOMException ? NO_MICROPHONE : error.message, true); // its own text can be empty
	}
	button.removeAttribute("aria-busy");
}

$("outgoing-mute").addEventListener("click", ({ target }) => setMuted(target, outgoing, !isPressed(target)));
$("outgoing-hang-up").addEventListener("click", () => outgoing?.hangUp());
$("receive").addEventListener("click", toggleReceiving);
$("answer").addEventListener("click", () => incoming.answer());
$("decline").addEventListener("click", () => incoming.decline());
$("hang-up").addEventListener("click", () => incoming.hangUp());
$("mute").addEventListener("click", ({ target }) => setMuted(target, incoming, !isPressed(target)));

lab = (await ask("config")).body;
$("phone").hidden = !lab.configured;
$("unavailable").hidden = Boolean(lab.configured);
