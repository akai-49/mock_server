/**
 * The OTP codes page: ask for a code, enter it, signed in. It talks to the lab's own server, which talks to auth.
 */
import { initShell } from "./shell.js";

const $ = (id) => document.getElementById(id);
const CHANNELS = { whatsapp: "WhatsApp", sms: "SMS" };
const STEPS = ["ask", "check", "done"];
const CODE_LENGTH = 6;
const WAIT_SECONDS = 30; // before the same number gets another code
const LONGEST_MS = 5000; // a call this long fills its bar
const CLOCK_MS = 1000;
/** What a refusal means for the person testing. An error code that isn't here shows its message alone. */
const RESULTS = {
	CODE_INVALID: "Code refused",
	CODE_LIMITED: "Limit reached",
	CODE_PROVIDER_UNAVAILABLE: "Not sent",
	CODE_PROVIDER_NOT_CONFIGURED: "Not set up",
	AUTH_UNREACHABLE: "No answer from auth",
	LAB_STOPPED: "No answer from the lab",
	PASSWORD_WRONG: "Wrong password",
	PHONE_INVALID: "Number not valid",
	PHONE_NOT_ALLOWED: "Number not allowed",
};

/** The code that is waiting: `{phone, asked, channel, password, shown, at}`. `asked` is the channel that we named, and
 * `channel` the one that took it: the site can choose another. A code is checked with what it was asked for. */
let sent = null;
/** When each number last got a code, so that going back doesn't skip the wait. */
const lastSent = new Map();
let isBusy = false;
/** What the server says about its codes: `{mode, practice_code, auth, limits, real_codes, real_codes_off}`. */
let lab = {};

/** "1 second", "24 seconds", "3 minutes": the time since `start`, by the clock, so a sleeping tab stays right. */
function timeSince(start) {
	const seconds = Math.max(0, Math.round((Date.now() - start) / 1000));
	const [count, unit] = seconds < 90 ? [seconds, "second"] : [Math.round(seconds / 60), "minute"];
	return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** Seconds until this number may have another code. 0: now. */
function secondsLeft(phone) {
	return Math.max(0, Math.ceil(WAIT_SECONDS - (Date.now() - (lastSent.get(phone) ?? 0)) / 1000));
}

/** The number to send: the chosen country and the typed number without its leading zeros, unless it has its own plus. */
function typedPhone() {
	const typed = $("phone").value.replace(/[\s()-]/g, "");
	return !typed || typed.startsWith("+") ? typed : $("country").value + typed.replace(/^0+/, "");
}

/** Show one step, and put the keyboard where it continues. */
function showStep(step, focus) {
	const at = STEPS.indexOf(step);
	for (const id of STEPS) $(id).hidden = id !== step;
	[...$("steps").children].forEach((item, i) => {
		item.classList.toggle("is-reached", i <= at);
		if (i === at) item.setAttribute("aria-current", "step");
		else item.removeAttribute("aria-current");
	});
	if (focus) $(focus).focus();
}

/** Show an error under a field, or clear it with an empty text. */
function setError(field, text) {
	$(`${field}-error`).textContent = text;
	if (text) $(field).setAttribute("aria-invalid", "true");
	else $(field).removeAttribute("aria-invalid");
}

/** Clear every error. */
function clearErrors() {
	for (const name of ["phone", "password", "code"]) setError(name, "");
}

/** Say where the code went and how long ago, and offer another one when the wait is over. Runs each second. */
function showClock() {
	if (!sent) return;
	$("sent-to").textContent = `Sent by ${CHANNELS[sent.channel]} to ${sent.shown}, ${timeSince(sent.at)} ago.`;
	const left = secondsLeft(sent.phone);
	const wait = left ? `Send again in ${left} s` : "";
	if ($("wait").textContent !== wait) $("wait").textContent = wait;
	$("wait").hidden = !left;
	$("again").hidden = left > 0;
	$("other").hidden = left > 0 || sent.channel !== sent.asked; // the site picks the channel: asking for another changes nothing
}

/** Add one reply to the list, newest first. */
function addReply(call, status, reply, ms) {
	const item = document.createElement("li");
	item.className = "reply";
	/** An element with a text. */
	const make = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
	const result = make("b", reply.success ? "Accepted" : (RESULTS[reply.error_code] ?? "Refused"));
	result.className = reply.success ? "good" : "bad";
	const head = make("div", "");
	head.className = "reply-head";
	head.append(make("strong", call), result, make("span", `${status || "No status"} at ${new Date().toLocaleTimeString()}`));
	const bar = document.createElement("i");
	bar.className = result.className;
	bar.style.setProperty("--took", `${Math.min(100, (ms / LONGEST_MS) * 100)}%`);
	const time = make("div", "");
	time.className = "reply-time";
	time.append(bar, `${(ms / 1000).toFixed(1)} s`);
	const why = call === "Send" ? `${CHANNELS[reply.channel] ?? "auth"} took the message.` : "The number is proved.";
	item.append(head, make("p", reply.success ? why : `${reply.error_code}: ${reply.message}`), time);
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
async function send(phone, asked, password, button) {
	const isFirst = !sent;
	clearErrors();
	const left = secondsLeft(phone);
	const problem = !phone ? "Type the mobile number." : left ? `This number just got a code. Wait ${left} seconds.` : "";
	if (problem) {
		setError(isFirst ? "phone" : "code", problem);
		$(isFirst ? "phone" : "code").focus();
		return;
	}
	const reply = await post("send", { phone, channel: asked, password }, button);
	if (!reply) return;
	if (!reply.success) {
		const isPassword = ["PASSWORD_WRONG", "REAL_CODES_OFF"].includes(reply.error_code);
		const field = !isFirst ? "code" : isPassword ? "password" : "phone";
		setError(field, reply.message);
		$(field).focus();
		return;
	}
	const channel = Object.hasOwn(CHANNELS, reply.channel) ? reply.channel : asked;
	sent = { phone, asked, channel, password, shown: reply.masked_phone || "your number", at: Date.now() };
	lastSent.set(phone, sent.at);
	$("code").value = "";
	$("other").textContent = `Send by ${CHANNELS[asked === "sms" ? "whatsapp" : "sms"]} instead`;
	$("sent-note").textContent = channel === asked ? "" : `You asked for ${CHANNELS[asked]}. This site sends every code by ${CHANNELS[channel]}.`;
	showClock();
	showStep("check", "code");
	if (!isFirst) $("news").textContent = `A new code was sent by ${CHANNELS[channel]}.`;
}

/** Check the typed code. */
async function verify() {
	setError("code", "");
	const { phone, asked, password } = sent;
	const code = $("code").value;
	if (code.length < CODE_LENGTH) {
		setError("code", `Type all ${CODE_LENGTH} digits.`);
		$("code").focus();
		return;
	}
	const reply = await post("verify", { phone, channel: asked, password, code }, $("verify"));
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
	clearErrors();
	showStep("ask", "phone");
}

/** Say when the codes are practice codes, and which code to type. Real codes need no note. */
function showMode() {
	const isReal = lab.mode === "real" || ($("password").value.trim() && lab.real_codes);
	const off = lab.real_codes_off ? ` Real codes are off: ${lab.real_codes_off}` : "";
	$("mode-note").textContent = isReal ? "" : `Practice: nothing is sent. The code is ${lab.practice_code}.${off}`;
	$("mode-note").hidden = Boolean(isReal);
}

/** Ask the server which codes it sends. A hosted copy can give practice codes, and a tunnel to this computer gets a refusal. */
async function start() {
	initShell("otp");
	try {
		lab = await (await fetch("/api/otp/status")).json();
	} catch {
		// no lab server: answered below
	}
	const works = Boolean(lab.mode);
	$("otp").hidden = !works;
	$("unavailable").hidden = works;
	if (!works) return;
	showMode();
	$("real").hidden = !lab.real_codes;
	if (lab.limits) {
		const { phone, visitor, total } = lab.limits;
		$("limits").textContent = `Limits: ${phone} codes an hour for each number, ${visitor} for each visitor, ${total} a day for the page.`;
		$("limits").hidden = false;
	}
	showStep("ask");
}

$("ask").addEventListener("submit", (event) => {
	event.preventDefault();
	send(typedPhone(), document.querySelector("[name=channel]:checked").value, $("password").value, $("send"));
});
$("check").addEventListener("submit", (event) => {
	event.preventDefault();
	verify();
});
$("code").addEventListener("input", () => {
	$("code").value = $("code").value.replace(/\D/g, "").slice(0, CODE_LENGTH); // a pasted "246 810" is a code too
});
$("again").addEventListener("click", () => send(sent.phone, sent.asked, sent.password, $("again")));
$("other").addEventListener("click", () => send(sent.phone, sent.asked === "sms" ? "whatsapp" : "sms", sent.password, $("other")));
for (const id of ["change", "restart"]) $(id).addEventListener("click", startAgain);
$("clear").addEventListener("click", () => {
	$("replies").replaceChildren();
	showIfEmpty();
});
$("password").addEventListener("input", showMode);
setInterval(showClock, CLOCK_MS);
start();
