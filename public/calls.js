/**
 * The Calls page: start a call through the AI Calling API, follow it, cancel it. It talks to the lab's own server,
 * which has the API key.
 */
import { receiveCalls } from "./ai-calling-browser-incoming.js";
import { startBrowserCall } from "./ai-calling-browser.js";
import { initShell } from "./shell.js";

const $ = (id) => document.getElementById(id);
const SAVED_KEY = "lab-call"; // the request of the open call: a reload must not lose its key
const KEY_LENGTH = 60;
const FINAL = ["Completed", "No Answer", "Busy", "Failed", "Do Not Call", "Cancelled"];
/** Fields of the call form: the name in the API, and the ID on the page. */
const CALL_FIELDS = { phone: "phone", agent_phone: "agent-phone", external_ref: "ref" };
const HINTS = {
	ai: "The assistant asks your questions and gives you the answers.",
	staff_phone: "The staff member's phone rings first. Then MSuite connects the person.",
	staff_browser: "You talk through this page. It asks for your microphone.",
};

/** The open call: `{request, id, state, seen}`. `request` is sent again unchanged when there was no answer. */
let current = null;
let isBusy = false;
let hangUpSound = null;
let webhooksSeen = 0;
let nextRead = 0;
/** What receives the calls of this page, or null. */
let phone = null;
/** What the server says about its settings. */
let lab = {};

/** An element with a text. */
const make = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });

/** The chosen kind of call. */
const mode = () => document.querySelector("[name=mode]:checked").value;

/** Say something under the form. `isBad` marks an error. */
function say(text, isBad = false) {
	$("news").textContent = text;
	$("news").dataset.type = isBad ? "error" : "";
}

/** Add one entry to the list, newest first. */
function addReply(title, result, isGood, detail) {
	const item = make("li", "");
	item.className = "reply";
	const head = make("div", "");
	head.className = "reply-head";
	const outcome = make("b", result);
	outcome.className = isGood ? "good" : "bad";
	head.append(make("strong", title), outcome, make("span", new Date().toLocaleTimeString()));
	item.append(head, make("p", detail));
	$("replies").prepend(item);
	showIfEmpty();
}

/** Say what the list is for while it is empty. */
function showIfEmpty() {
	const isEmpty = !$("replies").children.length;
	$("no-replies").hidden = !isEmpty;
	$("clear").hidden = isEmpty;
}

/**
 * Ask the lab's server.
 *
 * @param {string} path Route under /api/calls/, with its query.
 * @param {object} [fields] JSON body. With it, the request is a POST.
 * @returns {Promise<{status: number, body: object}>} The answer; code LAB_STOPPED when there is none.
 */
async function ask(path, fields) {
	try {
		const response = await fetch(`/api/calls/${path}`, fields && {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(fields),
		});
		return { status: response.status, body: await response.json() };
	} catch {
		return { status: 0, body: { code: "LAB_STOPPED", detail: "The lab isn't answering. Is it still running?" } };
	}
}

/** Show the settings form of a hosted copy, with the saved settings. The key and the secret never come back. */
function showSettings() {
	for (const [name, value] of Object.entries(lab.settings ?? {})) $(name).value = value;
	$("keep-key").hidden = $("forget-settings").hidden = !lab.settings;
	$("keep-settings").hidden = !lab.configured;
	$("calls").hidden = true;
	$("settings").hidden = false;
	markField(null, lab.problem);
	$("CALL_SITE_URL").focus();
}

/** Say what is wrong with the settings, and mark the field with this ID. No field and no text: nothing is wrong. */
function markField(id, problem = "") {
	$("settings-news").textContent = problem;
	$("settings-news").dataset.type = problem ? "error" : "";
	for (const input of $("settings-form").querySelectorAll("input")) input.setAttribute("aria-invalid", String(input.id === id));
	const field = id && document.getElementById(id);
	if (!field) return;
	const more = field.closest("details");
	if (more) more.open = true;
	field.focus();
}

/** Send the typed settings to the server, which keeps them in a cookie of this browser. */
async function saveSettings() {
	const button = $("save-settings");
	if (button.hasAttribute("aria-busy")) return;
	button.setAttribute("aria-busy", "true");
	const { status, body } = await ask("settings", Object.fromEntries(new FormData($("settings-form"))));
	button.removeAttribute("aria-busy");
	if (status !== 200) return markField(body.field, body.detail ?? `Status ${status}`);
	for (const name of ["CALL_API_KEY", "CALL_API_SECRET"]) $(name).value = "";
	await start();
	if (lab.configured) $("phone").focus();
	else markField(null, lab.problem ?? "This browser didn't keep the settings. Allow cookies for this page.");
}

/** Delete the settings from this browser. */
async function forgetSettings() {
	const { status, body } = await ask("forget", {});
	if (status !== 200) return markField(null, body.detail);
	$("settings-form").reset();
	await start();
}

/** The typed questions, each with a key made from its text. The number keeps the keys different. */
function typedQuestions() {
	const labels = $("questions").value.split("\n").map((line) => line.trim()).filter(Boolean);
	const slug = (label) => label.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, KEY_LENGTH);
	return labels.map((label, i) => ({ key: `${i + 1}_${slug(label)}`, label }));
}

/** Show what is known about the open call. */
function showCall() {
	const { state = {}, id, request } = current;
	const isFinal = FINAL.includes(state.status);
	const facts = [
		["Status", state.status ?? "No answer yet"],
		["Number", request.phone],
		["Your record", request.external_ref],
		["Call ID", id],
		["Length", state.duration ? `${state.duration} s` : ""],
		["Summary", state.summary],
		...(state.answers ?? []).map(({ label, answer }) => [label, answer]),
		["Problem", state.error],
	];
	$("facts").replaceChildren(...facts.filter(([, value]) => value).map(([label, value]) => {
		const row = make("div", "");
		row.append(make("dt", label), make("dd", value));
		return row;
	}));
	$("start").hidden = true;
	$("current").hidden = false;
	$("cancel").hidden = !id || isFinal;
	$("cancel").textContent = request.mode === "ai" ? "Cancel the call" : "Hang up";
	$("recording").hidden = state.status !== "Completed";
	$("again").hidden = Boolean(id || state.status);
}

/** Whether nothing more is expected. The summary of an AI call can come after its end. */
function isDone({ state, request }) {
	const waitsForResult = request.mode === "ai" && state?.status === "Completed" && !state.result_version;
	return FINAL.includes(state?.status) && !waitsForResult;
}

/** Read the open call once, and show it if it changed. */
async function readCall() {
	const call = current;
	const { status, body } = await ask(`get?${new URLSearchParams({ idempotency_key: call.request.idempotency_key })}`);
	if (current !== call) return; // a new call was started meanwhile
	const isGood = status === 200;
	const seen = JSON.stringify(isGood ? [body.status, body.result_version] : body.code);
	if (isGood) Object.assign(call, { state: body, id: body.call });
	if (seen !== call.seen) {
		call.seen = seen;
		const news = body.result_version ? `Result ${body.result_version} has arrived.` : "The call's state changed.";
		addReply("Read", isGood ? body.status : (body.code ?? "Refused"), isGood, isGood ? news : body.detail);
		if (isGood) showCall();
	}
}

/** Show webhook messages that are new. */
async function readWebhooks() {
	const { status, body } = await ask("webhooks");
	if (status !== 200) return;
	const isNew = body.webhooks.filter((message) => Date.parse(message.received_at) > webhooksSeen);
	for (const message of isNew.reverse()) {
		webhooksSeen = Date.parse(message.received_at);
		addReply("Webhook", message.status ?? "Message", true, `The signature is right. Record: ${message.external_ref || "none"}.`);
	}
}

/** Read again and again while a call is open. */
async function follow() {
	if (current && !isDone(current)) await readCall();
	if (lab.has_webhook) await readWebhooks();
	if (!lab.configured) return;
	clearTimeout(nextRead); // never two at a time
	nextRead = setTimeout(follow, 1000 * lab.read_every_seconds);
}

/** Forget the call and show the form. */
function startFresh() {
	if (isBusy) return;
	hangUpSound?.();
	current = null;
	sessionStorage.removeItem(SAVED_KEY);
	$("current").hidden = true;
	$("recording-place").hidden = true;
	$("start").hidden = false;
	say("");
	$("phone").focus();
}

/**
 * Start a call with the sound in this page.
 *
 * @param {() => Promise<object>} send Sends the start request, and gives the answer's body.
 * @throws When there is no microphone, or the answer has no address for the sound.
 */
async function startWithSound(send) {
	const words = { connected: "The person answered. Talk now.", ended: "The call ended.", lost: "The sound connection was lost, so the call is cancelled." };
	let id;
	const call = await startBrowserCall({
		getAddress: async () => {
			const body = await send();
			id = body.call;
			return body.ws_url;
		},
		onEvent: (event) => {
			if (event !== "connected") hangUpSound = null;
			say(words[event], event === "lost");
			if (event === "lost") ask("cancel", { call: id }); // the person can still be on the line
		},
		workletUrl: "/mic-worklet.js", // the policy of this page forbids blob:
	});
	hangUpSound = call.hangUp;
}

/**
 * Send the request of the open call. After no answer, the same request goes out again: its key starts no second call.
 *
 * @param {HTMLButtonElement} button The button that was pressed.
 */
async function sendStart(button) {
	if (isBusy) return;
	isBusy = true;
	button.setAttribute("aria-busy", "true");
	say("");
	let reply = null;
	let hasSound = true;
	const send = async () => {
		sessionStorage.setItem(SAVED_KEY, JSON.stringify(current.request));
		reply = await ask("start", current.request);
		return reply.body;
	};
	try {
		await (current.request.mode === "staff_browser" ? startWithSound(send) : send());
	} catch {
		hasSound = false;
	}
	if (!reply) {
		isBusy = false;
		button.removeAttribute("aria-busy");
		current = null;
		say("The browser gave no microphone, so nobody was called. Allow it for this page, then try again.", true);
		return;
	}
	const { status, body } = reply;
	isBusy = false;
	button.removeAttribute("aria-busy");
	addReply("Start", body.accepted ? "Accepted" : (body.code ?? "Refused"), Boolean(body.accepted), body.accepted ? `Call ${body.call} is ${body.status}.` : (body.detail ?? `Status ${status}`));
	if (body.accepted) {
		Object.assign(current, { id: body.call, state: { status: body.status } });
		if (!hasSound) say("This call has no sound in the page. Hang up, then start a new call.", true);
	} else if (["NO_ANSWER", "LAB_STOPPED"].includes(body.code)) {
		say("The call may have started. The same request again starts no second call.", true);
	} else if (body.code === "UNKNOWN_OUTCOME") {
		current.state = { status: "Unknown" };
		say("The call may have started. Don't call again: this page keeps reading its state.", true);
	} else {
		current = null; // refused: nobody was called, and the next try is a new call
		sessionStorage.removeItem(SAVED_KEY);
		$("current").hidden = true;
		$("start").hidden = false;
		say(body.detail ?? "The call was refused.", true);
		markCallField(body.field);
		return;
	}
	showCall();
	$("current-title").focus();
}

/** Mark the wrong field of the call form, by its name in the API, and go to it. Without a name, none is wrong. */
function markCallField(name) {
	const wrong = CALL_FIELDS[name];
	for (const id of Object.values(CALL_FIELDS)) $(id).setAttribute("aria-invalid", String(id === wrong));
	if (wrong) $(wrong).focus();
}

/** Make a new call from the form. */
function startCall() {
	if (isBusy) return;
	const kind = mode();
	const empty = [["phone", "Type the To number."], ["agent_phone", "Type the staff member's phone."], ["external_ref", "Type your record: the API needs it."]]
		.find(([name]) => (name !== "agent_phone" || kind === "staff_phone") && !$(CALL_FIELDS[name]).value.trim());
	markCallField(empty?.[0]);
	if (empty) return say(empty[1], true);
	const request = {
		mode: kind,
		phone: $("phone").value.trim(),
		name: $("name").value.trim(),
		external_ref: $("ref").value.trim(),
		idempotency_key: crypto.randomUUID(),
	};
	if (kind === "ai") request.questions = typedQuestions();
	if (kind === "staff_phone") request.agent_phone = $("agent-phone").value.trim();
	current = { request };
	sendStart($("call"));
}

/** Cancel or hang up the open call. */
async function cancelCall() {
	const { status, body } = await ask("cancel", { call: current.id });
	const isGood = status === 200;
	addReply("Cancel", isGood ? "Accepted" : (body.code ?? "Refused"), isGood, isGood ? "The call's status follows." : body.detail);
	if (isGood) hangUpSound?.();
	else say(body.detail, true);
}

/** Get a new link to the recording. */
async function getRecording() {
	const { status, body } = await ask(`recording?${new URLSearchParams({ call: current.id })}`);
	const isGood = status === 200 && /^https?:\/\//.test(body.url ?? "");
	addReply("Recording", isGood ? "Link received" : (body.code ?? "Refused"), isGood, isGood ? "Everyone who has the link can play it." : body.detail);
	$("recording-place").hidden = !isGood;
	if (isGood) $("recording-link").href = body.url;
}

/** Say something about incoming calls. `id` is the place. */
function sayIn(id, text, isBad = false) {
	$(id).textContent = text;
	$(id).dataset.type = isBad ? "error" : "";
}

/** Load the Plivo SDK once. It is a big file, so only a page that receives calls loads it. */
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
	setMuted(false);
	if (isConnected) $("hang-up").focus();
}

/** Turn the microphone off or on, and show it on the button. */
function setMuted(isMuted) {
	phone?.setMuted(isMuted);
	$("mute").setAttribute("aria-pressed", String(isMuted));
	$("mute").textContent = isMuted ? "Unmute" : "Mute";
}

/** Read an incoming call once, some seconds after its end, to show what the API says about it. */
function readIncoming(call) {
	setTimeout(async () => {
		const { status, body } = await ask(`get?${new URLSearchParams({ call })}`);
		const isGood = status === 200;
		addReply("Incoming call", isGood ? body.status : (body.code ?? "Refused"), isGood, isGood ? `Call ${call}. Answered by: ${body.agent_ref || "nobody known"}.` : body.detail);
	}, 1000 * lab.read_every_seconds);
}

/** Show an event of the incoming calls. */
function onIncoming(event, { call, phone: caller, error }) {
	const who = caller || "an unknown number";
	if (event === "ready") sayIn("incoming-news", `Calls to ${lab.from_number} ring here.`);
	if (event === "waiting") sayIn("incoming-news", "Another tab receives the calls. This one takes over when you close it.");
	if (event === "error") sayIn("incoming-news", `The login failed, and the page tries again. ${error}`, true);
	if (event === "ringing") {
		$("ring-text").textContent = `Call from ${who}`;
		showRing(false);
	}
	if (event === "connected") {
		$("ring-text").textContent = `You talk to ${who}`;
		showRing(true);
	}
	if (event === "ended") {
		if ($("ring").contains(document.activeElement)) $("receive").focus();
		$("ring").hidden = true;
		$("ring-text").textContent = "";
		if (call) readIncoming(call);
	}
}

/** Start to receive calls in this page, or stop. */
async function toggleReceiving() {
	const button = $("receive");
	if (button.hasAttribute("aria-busy")) return;
	if (phone) {
		phone.stop();
		phone = null;
		button.textContent = "Receive calls";
		return sayIn("incoming-news", "This page doesn't receive calls now.");
	}
	button.setAttribute("aria-busy", "true");
	sayIn("incoming-news", "Signing in…");
	try {
		phone = await receiveCalls({ getLogin, onEvent: onIncoming, Plivo: await loadPlivo() });
		button.textContent = "Stop receiving calls";
	} catch (error) {
		const hasNoMicrophone = error instanceof DOMException; // its text can be empty
		sayIn("incoming-news", hasNoMicrophone ? "The browser gave no microphone. Connect one and allow it for this page, then try again." : error.message, true);
	}
	button.removeAttribute("aria-busy");
}

/** Save the phone that rings when nobody answers in the browser. */
async function saveStaffPhone() {
	const button = $("save-staff");
	if (button.hasAttribute("aria-busy")) return;
	button.setAttribute("aria-busy", "true");
	const typed = $("staff-phone").value.trim();
	const { status, body } = await ask("staff", { phone: typed });
	button.removeAttribute("aria-busy");
	const isGood = status === 200;
	$("staff-phone").setAttribute("aria-invalid", String(!isGood));
	const news = typed ? `Saved. ${body.phone} rings when nobody answers in a browser.` : "Removed. No personal phone rings.";
	sayIn("staff-news", isGood ? news : (body.detail ?? `Status ${status}`), !isGood);
	if (!isGood) $("staff-phone").focus();
}

/** Show the fields of the chosen kind of call. */
function showFields() {
	$("mode-hint").textContent = HINTS[mode()];
	$("agent-field").hidden = mode() !== "staff_phone";
	$("questions-field").hidden = mode() !== "ai";
}

/** Read the settings, draw the page, and pick up a call that was open before a reload. */
async function start() {
	lab = (await ask("config")).body;
	if (lab.needs_settings) return showSettings();
	$("settings").hidden = true;
	$("calls").hidden = !lab.configured;
	$("unavailable").hidden = Boolean(lab.configured);
	if (!lab.configured) return;
	$("settings-bar").hidden = !lab.settings;
	$("mode-note").textContent = `Calls go through ${lab.site}, from ${lab.from_number}.${lab.is_real ? " These are real calls: phones ring, and each call costs money." : ""}`;
	document.querySelector("[value=ai]").disabled = !lab.can_ask_ai; // the settings can change while the page is open
	if (!lab.can_ask_ai && mode() === "ai") document.querySelector("[value=staff_phone]").checked = true;
	showFields();
	$("staff-phone-hint").textContent = `Of the staff member ${lab.staff_id}. It rings when nobody answers in a browser. Empty: removes it.`;
	const saved = sessionStorage.getItem(SAVED_KEY);
	if (saved && !current) {
		current = { request: JSON.parse(saved) };
		showCall();
	}
	follow();
}

for (const input of document.querySelectorAll("[name=mode]")) input.addEventListener("change", showFields);
$("start").addEventListener("submit", (event) => {
	event.preventDefault();
	startCall();
});
$("again").addEventListener("click", () => sendStart($("again")));
$("cancel").addEventListener("click", cancelCall);
$("recording").addEventListener("click", getRecording);
$("fresh").addEventListener("click", startFresh);
$("receive").addEventListener("click", toggleReceiving);
$("answer").addEventListener("click", () => phone.answer());
$("decline").addEventListener("click", () => phone.decline());
$("hang-up").addEventListener("click", () => phone.hangUp());
$("mute").addEventListener("click", () => setMuted($("mute").getAttribute("aria-pressed") !== "true"));
$("staff-form").addEventListener("submit", (event) => {
	event.preventDefault();
	saveStaffPhone();
});
$("clear").addEventListener("click", () => {
	$("replies").replaceChildren();
	showIfEmpty();
});
$("settings-form").addEventListener("submit", (event) => {
	event.preventDefault();
	saveSettings();
});
$("change-settings").addEventListener("click", showSettings);
$("keep-settings").addEventListener("click", start);
$("forget-settings").addEventListener("click", forgetSettings);
initShell("calls");
start();
