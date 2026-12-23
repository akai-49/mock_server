/**
 * The OTP codes page: ask for a code, enter it, signed in. It talks to the lab's own server, which talks to auth.
 */
import { initShell, setStrip } from "./shell.js";

const $ = (id) => document.getElementById(id);
const CHANNELS = { whatsapp: "WhatsApp", sms: "SMS" };
const REPLY_COLUMNS = ["Time", "Call", "Status", "Took", "Result"];
const CLOCK_MS = 1000;

/** The code that is waiting: `{phone, channel, shown, at}`. A code is checked with the channel that it went to. */
let sent = null;
let isBusy = false;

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
async function send(phone, channel, button) {
	const isFirst = !sent;
	const field = isFirst ? "phone" : "code";
	setError(field, "");
	const reply = await post("send", { phone, channel }, button);
	if (!reply) return;
	if (!reply.success) {
		setError(field, reply.message);
		$(field).focus();
		return;
	}
	sent = { phone, channel, shown: reply.masked_phone || "your number", at: Date.now() };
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
	const reply = await post("verify", { phone: sent.phone, channel: sent.channel, code: $("code").value.trim() }, $("verify"));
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
	setError("phone", "");
	setError("code", "");
	showStep("ask", "phone");
}

/** Ask the server which codes it sends. A hosted copy gives practice codes, and a tunnel to this computer gets a refusal. */
async function start() {
	initShell("otp");
	let status = {};
	try {
		status = await (await fetch("/api/otp/status")).json();
	} catch {
		// no lab server: answered below
	}
	if (status.mode === "real") setStrip(true, "Sends for real.", `Codes go to phones through ${status.auth}.`);
	else if (status.mode === "practice") setStrip(false, "Practice.", `Nothing is sent. The code is ${status.practice_code}.`);
	else setStrip(false, "Sends nothing.", "OTP codes don't work through this address.");
	$("otp").hidden = !status.mode;
	$("unavailable").hidden = Boolean(status.mode);
}

$("ask").addEventListener("submit", (event) => {
	event.preventDefault();
	send($("phone").value, document.querySelector("[name=channel]:checked").value, $("send"));
});
$("check").addEventListener("submit", (event) => {
	event.preventDefault();
	verify();
});
$("again").addEventListener("click", () => send(sent.phone, sent.channel, $("again")));
$("other").addEventListener("click", () => send(sent.phone, otherChannel(), $("other")));
for (const id of ["change", "restart"]) $(id).addEventListener("click", startAgain);
setInterval(showSentTo, CLOCK_MS);
start();
