/**
 * The Calls page: start a call through the AI Calling API, follow it, cancel it. It talks to the lab's own server,
 * which has the API key.
 */
import { closeMicrophone, connectSound, openMicrophone } from "./call-sound.js";
import { initShell } from "./shell.js";

const $ = (id) => document.getElementById(id);
const SAVED_KEY = "lab-call"; // the request of the open call: a reload must not lose its key
const PASSWORD_KEY = "lab-calls-password"; // of a hosted copy, for this tab only
const KEY_LENGTH = 60;
const FINAL = ["Completed", "No Answer", "Busy", "Failed", "Do Not Call", "Cancelled"];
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
 * Ask the lab's server. A hosted copy needs the page's password: when it is refused, the page asks for it again.
 *
 * @param {string} path Route under /api/calls/, with its query.
 * @param {object} [fields] JSON body. With it, the request is a POST.
 * @returns {Promise<{status: number, body: object}>} The answer; code LAB_STOPPED when there is none.
 */
async function ask(path, fields) {
	const password = sessionStorage.getItem(PASSWORD_KEY);
	try {
		const response = await fetch(`/api/calls/${path}`, {
			method: fields ? "POST" : "GET",
			headers: {
				...(fields && { "content-type": "application/json" }),
				...(password && { "x-lab-password": encodeURIComponent(password) }), // a header takes plain letters only
			},
			body: fields && JSON.stringify(fields),
		});
		const body = await response.json();
		if (body.code === "PASSWORD_WRONG") showLock(body.detail);
		return { status: response.status, body };
	} catch {
		return { status: 0, body: { code: "LAB_STOPPED", detail: "The lab isn't answering. Is it still running?" } };
	}
}

/** Ask for the password of a hosted copy. `problem` says why the last one was refused. */
function showLock(problem = "") {
	sessionStorage.removeItem(PASSWORD_KEY);
	$("calls").hidden = true;
	$("locked").hidden = false;
	$("password-error").textContent = problem;
	$("password").setAttribute("aria-invalid", String(Boolean(problem)));
	$("password").focus();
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
	if ($("calls").hidden) return; // the password was refused: reading goes on after the next one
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

/** Connect the sound of a call in the browser. */
function joinSound(address, audio) {
	const words = { connected: "The person answered. Talk now.", ended: "The call ended.", lost: "The sound connection was lost." };
	hangUpSound = connectSound(address, audio, (event) => {
		if (event !== "connected") hangUpSound = null;
		say(words[event], event === "lost");
	});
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
	let audio = null;
	try {
		if (current.request.mode === "staff_browser") audio = await openMicrophone();
	} catch {
		isBusy = false;
		button.removeAttribute("aria-busy");
		current = null;
		say("The browser gave no microphone, so nobody was called. Allow it for this page, then try again.", true);
		return;
	}
	sessionStorage.setItem(SAVED_KEY, JSON.stringify(current.request));
	const { status, body } = await ask("start", current.request);
	isBusy = false;
	button.removeAttribute("aria-busy");
	addReply("Start", body.accepted ? "Accepted" : (body.code ?? "Refused"), Boolean(body.accepted), body.accepted ? `Call ${body.call} is ${body.status}.` : (body.detail ?? `Status ${status}`));
	if (body.accepted && body.ws_url && audio) joinSound(body.ws_url, audio);
	else if (audio) closeMicrophone(audio);
	if (body.accepted) {
		Object.assign(current, { id: body.call, state: { status: body.status } });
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
		return;
	}
	showCall();
	$("current-title").focus();
}

/** Make a new call from the form. */
function startCall() {
	if (isBusy) return;
	const kind = mode();
	if (!$("ref").value.trim()) {
		$("ref").setAttribute("aria-invalid", "true");
		$("ref").focus();
		say("Type your record: the API needs it.", true);
		return;
	}
	$("ref").removeAttribute("aria-invalid");
	const request = {
		mode: kind,
		phone: $("phone").value,
		name: $("name").value.trim(),
		external_ref: $("ref").value.trim(),
		idempotency_key: crypto.randomUUID(),
	};
	if (kind === "ai") request.questions = typedQuestions();
	if (kind === "staff_phone") request.agent_phone = $("agent-phone").value;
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

/** Show the fields of the chosen kind of call. */
function showFields() {
	$("mode-hint").textContent = HINTS[mode()];
	$("agent-field").hidden = mode() !== "staff_phone";
	$("questions-field").hidden = mode() !== "ai";
}

/** Read the settings, draw the page, and pick up a call that was open before a reload. */
async function start() {
	lab = (await ask("config")).body;
	if (lab.code === "PASSWORD_WRONG") return;
	if (lab.needs_password) return showLock();
	$("locked").hidden = true;
	$("calls").hidden = !lab.configured;
	$("unavailable").hidden = Boolean(lab.configured);
	$("problem").hidden = !lab.problem;
	$("problem").textContent = lab.problem ?? "";
	if (!lab.configured) return;
	$("mode-note").textContent = `Calls go through ${lab.site}, from ${lab.from_number}.${lab.is_real ? " These are real calls: phones ring, and each call costs money." : ""}`;
	for (const id of ["phone", "agent-phone"]) $(id).replaceChildren(...lab.phones.map((phone) => new Option(phone, phone)));
	$("agent-phone").selectedIndex = lab.phones.length - 1; // not the person who is called
	if (!lab.phones.length) say(`Add numbers to ALLOWED_PHONES in ${lab.settings_in}, then restart or redeploy the lab.`, true);
	$("call").disabled = !lab.phones.length;
	if (!lab.can_ask_ai) {
		document.querySelector("[value=ai]").disabled = true;
		document.querySelector("[value=staff_phone]").checked = true;
	}
	showFields();
	const saved = sessionStorage.getItem(SAVED_KEY);
	if (saved) {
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
$("clear").addEventListener("click", () => {
	$("replies").replaceChildren();
	showIfEmpty();
});
$("unlock").addEventListener("submit", (event) => {
	event.preventDefault();
	const password = $("password").value.trim();
	$("password").value = "";
	if (!password) return showLock("Type the password.");
	sessionStorage.setItem(PASSWORD_KEY, password);
	start();
});
initShell("calls");
start();
