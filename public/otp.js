/**
 * The OTP codes page: ask for a code, enter it, signed in. It talks to the lab's own server, which talks to auth.
 */
import { initShell, setStrip } from "./shell.js";

const $ = (id) => document.getElementById(id);
const CHANNELS = { whatsapp: "WhatsApp", sms: "SMS" };
const REPLY_COLUMNS = ["Time", "Call", "Status", "Took", "Result"];
const CLOCK_MS = 1000;

/** The code that is waiting: `{phone, channel, password, shown, at}`. It is checked with the channel and password it was sent with. */
let sent = null;
let isBusy = false;
/** What the server says about its codes: `{mode, practice_code, auth, real_codes, real_codes_off}`. */
let lab = {};

/** "1 second", "24 seconds", "3 minutes": the time since `start`, by the clock, so a sleeping tab stays right. */
function timeSince(start) {
	const seconds = Math.max(0, Math.round((Date.now() - start) / 1000));
	const [count, unit] = seconds < 90 ? [seconds, "second"] : [Math.round(seconds / 60), "minute"];
	return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** Show one step, and put the keyboard where it continues. */
function showStep(step, focus) {
	for (const id of ["ask", "check", "done"]) $(id).hidden = id !== step;
	$(focus).focus();
}

/** Show an error under a field, or clear it with an empty text. */
function setError(field, text) {
	$(`${field}-error`).textContent = text;
	if (text) $(field).setAttribute("aria-invalid", "true");
	else $(field).removeAttribute("aria-invalid");
}

/** Say where the code went, and how long ago. */
function showSentTo() {
	if (sent) $("sent-to").textContent = `Sent by ${CHANNELS[sent.channel]} to ${sent.shown}, ${timeSince(sent.at)} ago.`;
}

/** Add one reply to the table, newest first. */
function addReply(call, status, reply, ms) {
	const row = $("reply-rows").insertRow(0);
	const values = [new Date().toLocaleTimeString(), call, status || "None", `${ms} ms`, ""];
	values.forEach((value, i) => {
		const cell = row.insertCell();
		cell.textContent = value;
		cell.dataset.label = REPLY_COLUMNS[i];
	});
	const result = document.createElement("div");
	const outcome = document.createElement("strong");
	outcome.className = reply.success ? "good" : "bad";
	outcome.textContent = reply.success ? "OK" : reply.error_code;
	result.append(outcome);
	if (!reply.success) {
		const why = document.createElement("small");
		why.textContent = reply.message;
		result.append(why);
	}
	row.lastElementChild.append(result);
	$("replies").hidden = false;
	$("no-replies").hidden = true;
}

/**
 * Post to our server. Only one call runs at a time.
 *
 * @param {"send"|"verify"} action Route under /api/otp/.
 * @param {object} fields What to send.
 * @param {HTMLButtonElement} button The button that was pressed. It says what happens until the reply is there.
 * @returns {Promise<object|null>} The reply; null if another call is still running.
 */
async function post(action, fields, button) {
	if (isBusy) return null;
	isBusy = true;
	const label = button.textContent;
	button.textContent = action === "send" ? "Sending…" : "Checking…";
	button.setAttribute("aria-busy", "true");
	$("news").textContent = "";
	const started = performance.now();
	let status = 0;
	let reply;
	try {
		const response = await fetch(`/api/otp/${action}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(fields),
		});
		status = response.status;
		reply = await response.json();
	} catch {
		reply = { success: false, error_code: "LAB_STOPPED", message: "The lab isn't answering. Is it still running?" };
	}
	button.textContent = label;
	button.removeAttribute("aria-busy");
	isBusy = false;
	addReply(action === "send" ? "Send" : "Verify", status, reply, Math.round(performance.now() - started));
	return reply;
}

/** Ask for a code. If that fails, a code that was sent before still works, so its step stays as it is. */
async function send(phone, channel, password, button) {
	const isFirst = !sent;
	for (const name of ["phone", "password", "code"]) setError(name, "");
	const reply = await post("send", { phone, channel, password }, button);
	if (!reply) return;
	if (!reply.success) {
		const isPassword = ["PASSWORD_WRONG", "REAL_CODES_OFF"].includes(reply.error_code);
		const field = !isFirst ? "code" : isPassword ? "password" : "phone";
		setError(field, reply.message);
		$(field).focus();
		return;
	}
	sent = { phone, channel, password, shown: reply.masked_phone || "your number", at: Date.now() };
	$("code").value = "";
	$("other").textContent = `Send by ${CHANNELS[otherChannel()]} instead`;
	showSentTo();
	showStep("check", "code");
	if (!isFirst) $("news").textContent = `A new code was sent by ${CHANNELS[channel]}.`;
}

/** The channel that the waiting code did not go to. */
function otherChannel() {
	return sent.channel === "sms" ? "whatsapp" : "sms";
}

/** Check the typed code. */
async function verify() {
	setError("code", "");
	const { phone, channel, password } = sent;
	const reply = await post("verify", { phone, channel, password, code: $("code").value.trim() }, $("verify"));
	if (!reply) return;
	if (!reply.success) {
		setError("code", reply.message);
		$("code").select();
		return;
	}
	$("done-number").textContent = sent.shown;
	$("done-channel").textContent = CHANNELS[sent.channel];
	$("done-time").textContent = timeSince(sent.at);
	sent = null;
	showStep("done", "done-title");
}

/** Go back to the number. */
function startAgain() {
	if (isBusy) return;
	sent = null;
	$("news").textContent = "";
	for (const name of ["phone", "password", "code"]) setError(name, "");
	showStep("ask", "phone");
}

/** Say in the strip what the next code will be. On a hosted copy, a password changes it from practice to real. */
function showMode() {
	const auth = lab.mode === "real" ? lab.auth : $("password").value.trim() && lab.real_codes;
	if (auth) setStrip(true, "Sends for real.", `Codes go to phones through ${auth}.`);
	else if (lab.mode === "practice") setStrip(false, "Practice.", `Nothing is sent. The code is ${lab.practice_code}. ${lab.real_codes_off ? `Real codes are off: ${lab.real_codes_off}` : ""}`);
	else setStrip(false, "Sends nothing.", "OTP codes don't work through this address.");
}

/** Ask the server which codes it sends. A hosted copy gives practice codes, and a tunnel to this computer gets a refusal. */
async function start() {
	initShell("otp");
	try {
		lab = await (await fetch("/api/otp/status")).json();
	} catch {
		// no lab server: answered below
	}
	showMode();
	$("real").hidden = !lab.real_codes;
	$("otp").hidden = !lab.mode;
	$("unavailable").hidden = Boolean(lab.mode);
}

$("ask").addEventListener("submit", (event) => {
	event.preventDefault();
	send($("phone").value, document.querySelector("[name=channel]:checked").value, $("password").value, $("send"));
});
$("check").addEventListener("submit", (event) => {
	event.preventDefault();
	verify();
});
$("again").addEventListener("click", () => send(sent.phone, sent.channel, sent.password, $("again")));
$("other").addEventListener("click", () => send(sent.phone, otherChannel(), sent.password, $("other")));
for (const id of ["change", "restart"]) $(id).addEventListener("click", startAgain);
$("password").addEventListener("input", showMode);
setInterval(showSentTo, CLOCK_MS);
start();
