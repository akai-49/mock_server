/**
 * The phone as a small widget that floats in your page. It starts calls, receives calls, and joins its call again after a
 * refresh of the page. See section 6 of the AI Calling API guide.
 *
 * `createPhone` is the phone, and `mountPhone` draws it. Importing this file touches no browser object.
 */
import { receiveCalls } from "./incoming.js";
import { startBrowserCall } from "./index.js";

/** What a refresh must keep, in this tab only: `{receives, call}`. An outgoing `call` has its secret address, until the call ends. */
const SAVED = "ai-calling-phone";
const PLACE = "ai-calling-phone-place"; // where the person put the widget: {left, top, isSmall}
const LOCK = "ai-calling-call-"; // + call ID. A copy of the tab also copies its storage
const LOCK_WAIT_MS = 3000; // the browser frees the lock of the old page a moment after the refresh
const SOUND_WAIT_MS = 500;
const RING_AGAIN_MS = 20_000; // an incoming call rings again within this time, or it is over
const LEAVING_MS = 2000; // the end of a call this soon after beforeunload comes from the closing page
const NO_MICROPHONE = "The browser gave no microphone. Allow it for this page, then try again.";

/** Read an object of this tab's storage. Broken or no storage gives an empty one. */
function read(key) {
	try {
		return JSON.parse(sessionStorage.getItem(key)) ?? {};
	} catch {
		return {};
	}
}

/** Write an object to this tab's storage. Without storage, only a refresh loses it. */
function write(key, value) {
	try {
		sessionStorage.setItem(key, JSON.stringify(value));
	} catch { /* full or forbidden */ }
}

/** The API's answer without the secret address. */
const withoutSecret = ({ ws_url: _secret, ...answer }) => answer;

/** An answer of our own, in the form of the API's. */
const refusal = (code, detail) => ({ accepted: false, code, detail });

/**
 * The phone, without its picture. One call at a time.
 *
 * @internal
 * @param {object} options As for mountPhone, and `onState`: gets the state to draw after each change.
 * @param {object} [lines] What carries the sound. Only a test gives others.
 */
export function createPhone({ startCall, getLogin, cancelCall, onEvent = () => {}, onState = () => {}, workletUrl, loadPlivo }, lines = { startBrowserCall, receiveCalls }) {
	/** The call that starts, rings or runs: {direction, call, phone, name, since}. `since`: when the talk began. */
	let call = null;
	/** The sound of the call, or null while there is none. */
	let line = null;
	/** What receives calls, or null. */
	let incoming = null;
	let isAsking = false; // for the microphone, to receive calls
	let isDropped = false; // hung up before the call has a line
	let isDeclining = false; // a call that came in during another one, or that was hung up already
	let hungUp = ""; // the last incoming call that was hung up here: its next ring was on its way
	let leavingAt = 0;
	let ringTimer;
	let freeLock = () => {};
	let state = { phase: "idle", who: "", since: 0, isMuted: false, isReceiving: false, canReceive: Boolean(getLogin), text: "", isBad: false };

	/** Change what the widget shows. */
	const show = (change) => {
		state = { ...state, ...change };
		onState(state);
	};
	/** What the page may know of the call. */
	const info = ({ direction, call: id, phone, name }) => ({ direction, call: id, phone, name });
	const keep = (change) => write(SAVED, { ...read(SAVED), ...change });
	/** Keep something of an outgoing call for a refresh. */
	const keepInCall = (change) => {
		const { call: before } = read(SAVED);
		if (before) keep({ call: { ...before, ...change } });
	};
	const phaseOf = ({ since }) => (since ? "talking" : "calling");

	/** Begin a call here. */
	const open = (made, phase) => {
		call = made;
		isDropped = false;
		show({ phase, who: made.name || made.phone || "Unknown number", since: made.since, isMuted: Boolean(made.isMuted), text: "", isBad: false });
	};
	/** The call is over here. Without an event, the page hears nothing. */
	const close = (event, text = "", isBad = false) => {
		const over = call;
		call = line = null;
		clearTimeout(ringTimer);
		keep({ call: undefined });
		freeLock();
		show({ phase: "idle", who: "", since: 0, isMuted: false, text, isBad });
		if (event) onEvent(event, info(over));
	};
	/** The other person is there. */
	const connected = () => {
		if (call.since) return; // the first sound after a refresh
		call.since = Date.now();
		keepInCall({ since: call.since });
		show({ phase: "talking", since: call.since });
		onEvent("connected", info(call));
	};
	/** Ask your server to end the other person's side. */
	const cancel = async ({ call: id }) => {
		try {
			if (id) await cancelCall?.({ call: id });
		} catch { /* the voice backend ends the call later */ }
	};
	/** Wait for the ring that brings an incoming call back. In the phase "rejoining", it is answered then. */
	const awaitRing = (phase = "rejoining") => {
		line = null;
		show({ phase, text: "", isBad: false });
		clearTimeout(ringTimer);
		ringTimer = setTimeout(() => close("ended", "The call ended."), RING_AGAIN_MS);
	};

	/** Be the only tab that has this call. False when another tab has it. */
	const lock = (id) => new Promise((resolve) => {
		if (!navigator.locks) return resolve(true);
		navigator.locks.request(LOCK + id, { signal: AbortSignal.timeout(LOCK_WAIT_MS) }, () => {
			resolve(true);
			return new Promise((free) => { freeLock = free; });
		}).catch(() => resolve(false));
	});

	/** Open the sound of the outgoing call, and follow it. */
	const connect = async (getAddress) => {
		const own = call;
		const made = await lines.startBrowserCall({
			getAddress,
			workletUrl,
			rejoin: true,
			onEvent: (event) => {
				if (call !== own) return;
				if (event === "connected") connected();
				else if (event === "lost") {
					cancel(own);
					close("lost", "The sound connection was lost, so the call ends.", true);
				}
				else close("ended", "The call ended.");
			},
		});
		if (call !== own) return;
		line = made;
		if (state.isMuted) line.setMuted(true);
	};

	/** Join the call of the page before the refresh again. */
	const rejoin = async (address) => {
		show({ phase: "rejoining", text: "", isBad: false });
		const own = call;
		try {
			await connect(async () => address);
		} catch {
			if (call === own) show({ phase: "blocked", text: NO_MICROPHONE, isBad: true });
			return;
		}
		if (line) await unblock();
	};
	/** Show the call when it has sound, or the button that asks for it. */
	const unblock = async () => {
		const own = line;
		if (own.isBlocked()) await Promise.race([own.resume(), new Promise((resolve) => setTimeout(resolve, SOUND_WAIT_MS))]);
		if (line === own) show({ phase: own.isBlocked() ? "blocked" : phaseOf(call), text: "", isBad: false });
	};

	const onIncoming = (event, { call: id = "", phone = "", error }) => {
		const isIncoming = call?.direction === "incoming";
		if (event === "ringing") {
			if (isIncoming && !line && id === call.call) {
				line = incoming;
				if (state.phase === "rejoining") incoming.answer();
				else clearTimeout(ringTimer);
				return;
			}
			if (call || (id && id === hungUp)) { // the next person rings then
				isDeclining = true;
				incoming.decline();
				isDeclining = false;
				return;
			}
			open({ direction: "incoming", call: id, phone, name: "", since: 0 }, "ringing");
			line = incoming;
			if (id && incoming.canRejoin()) {
				keep({ call: { ...call } });
				lock(id);
			}
			return onEvent("ringing", info(call));
		}
		if (event === "ended") {
			if (isDeclining || !isIncoming) return;
			const isLeaving = incoming.canRejoin() && call.call && Date.now() - leavingAt < LEAVING_MS;
			if (isLeaving && state.phase !== "rejoining") awaitRing(state.phase === "ringing" ? "ringing" : "rejoining");
			else if (state.phase === "rejoining") line = null; // it rings once more
			else close("ended", "The call ended.");
			return;
		}
		if (event === "connected") {
			if (!isIncoming) return;
			clearTimeout(ringTimer);
			if (call.since) {
				if (state.isMuted) line.setMuted(true);
				show({ phase: "talking" });
				return onEvent("rejoined", info(call));
			}
			return connected();
		}
		const words = {
			ready: "",
			waiting: "Another tab receives the calls. This one takes over when you close it.",
			error: `The login failed, and the phone tries again. ${error}`,
		};
		show({ text: words[event], isBad: event === "error" });
		onEvent(event, event === "error" ? { error } : {});
	};
	/** Receive calls in this page, also after a refresh. It asks for the microphone. */
	const receive = async () => {
		if (!getLogin || incoming || isAsking) return;
		isAsking = true;
		try {
			incoming = await lines.receiveCalls({ getLogin, onEvent: onIncoming, Plivo: await loadPlivo?.() });
			keep({ receives: true });
			show({ isReceiving: true, text: "", isBad: false });
		} catch (error) {
			show({ text: error?.name === "NotAllowedError" ? NO_MICROPHONE : String(error?.message ?? error), isBad: true });
		}
		isAsking = false;
	};
	const stopReceiving = () => {
		incoming?.stop();
		incoming = null;
		keep({ receives: undefined });
		show({ isReceiving: false, text: "", isBad: false });
	};

	const phone = {
		/** Start a call. Never throws: gives the API's answer without its secret, or a refusal in the same form. */
		call: async (request) => {
			if (call) return refusal("BUSY", "The phone has a call already. Hang up first.");
			open({ direction: "outgoing", call: "", phone: request.phone ?? "", name: request.name ?? "", since: 0 }, "starting");
			let answer = null;
			let isAsked = false;
			try {
				await connect(async () => {
					isAsked = true;
					answer = (await startCall(request)) ?? refusal("UNAVAILABLE", "The call did not start.");
					call.call = answer.call ?? "";
					if (!answer.ws_url) throw new Error("no sound");
					await lock(call.call);
					keep({ call: { ...call, ws_url: answer.ws_url } });
					onEvent("calling", info(call));
					return answer.ws_url;
				});
			} catch (error) {
				if (answer?.ws_url || answer?.accepted) {
					cancel(call);
					close("lost", "This call has no sound, so it ends.", true);
				} else {
					if (!isAsked) answer = refusal("NO_MICROPHONE", `${NO_MICROPHONE} Nobody was called.`);
					answer ??= refusal("UNAVAILABLE", error?.message || "The call did not start.");
					close("", answer.detail || "The call did not start.", true);
				}
				return withoutSecret(answer);
			}
			if (line && isDropped) line.hangUp();
			else if (line) show({ phase: phaseOf(call) });
			return withoutSecret(answer);
		},
		answer: () => {
			if (state.phase !== "ringing") return;
			if (line) incoming.answer();
			else awaitRing(); // after a refresh: it is answered when it rings here again
		},
		/** End the call, or decline the one that rings. */
		hangUp: () => {
			if (!call) return;
			if (state.phase === "ringing" && line) incoming.decline();
			else if (state.phase === "ringing") { // after a refresh: it is declined when it rings here again
				hungUp = call.call;
				close("ended");
			}
			else if (call.direction === "incoming") {
				hungUp = call.call;
				if (!line || incoming.canRejoin()) cancel(call); // else it would ring here again
				if (line && state.phase === "talking") line.hangUp();
				else close("ended", "The call ended.");
			} else if (line) line.hangUp();
			else if (state.phase === "starting") {
				isDropped = true;
				show({ text: "The call ends as soon as it has started." });
			} else { // a refresh without a microphone: only your server can end it now
				cancel(call);
				close("lost", "The call ends.");
			}
		},
		setMuted: (isMuted) => {
			if (!line) return;
			line.setMuted(isMuted);
			keepInCall({ isMuted });
			show({ isMuted });
		},
		/** Continue the call after a refresh, from a click. */
		resume: () => (line ? unblock() : call && rejoin(read(SAVED).call?.ws_url)),
		/** The browser brought the page back from its cache, where the sound of the call was closed. */
		wake: () => {
			if (incoming) { // it signed out when the page closed
				incoming.stop();
				incoming = null;
				receive();
			}
			if (call?.direction !== "outgoing") return;
			const { ws_url: address } = read(SAVED).call ?? {};
			if (address) rejoin(address);
			else close("ended", "The call ended.");
		},
		/** The page closes, or asks whether it may. */
		leave: () => { leavingAt = Date.now(); },
		receive,
		stopReceiving,
		remove: () => {
			phone.hangUp();
			stopReceiving();
		},
	};

	/** Bring back what the page had before a refresh. */
	const restore = async () => {
		const { call: before, receives } = read(SAVED);
		if (before?.direction === "incoming") {
			const phase = before.since ? "rejoining" : "ringing";
			open(before, phase);
			if (await lock(before.call)) {
				awaitRing(phase);
				if (!before.since) onEvent("ringing", info(call));
			} else close("");
		} else if (before?.ws_url) {
			const { ws_url: address, ...own } = before;
			open(own, "rejoining");
			if (await lock(own.call)) {
				onEvent("rejoined", info(call));
				await rejoin(address);
			} else close("");
		}
		if (receives) await receive();
	};
	show({});
	restore();
	return phone;
}

const LINES = {
	idle: "No call",
	starting: "Starting the call…",
	calling: "Calling…",
	ringing: "Calls you",
	talking: "In a call",
	rejoining: "Joining the call again. If the browser asks, allow the microphone.",
	blocked: "The other person is still there. Select Continue the call.",
};

const STYLE = `
:host { position: fixed; right: 16px; bottom: 16px; z-index: 2147483000; width: min(300px, calc(100vw - 32px));
	--ink: var(--phone-ink, light-dark(#14212b, #eef3f6)); --back: var(--phone-back, light-dark(#ffffff, #17232c));
	--soft: var(--phone-soft, light-dark(#53636f, #a9bac5)); --edge: var(--phone-edge, light-dark(#8596a2, #6f8492));
	--act: var(--phone-act, light-dark(#0a5fae, #83c2ff)); --on-act: var(--phone-on-act, light-dark(#ffffff, #06233f));
	--good: var(--phone-good, light-dark(#0b6b3f, #7fdcae)); --on-good: var(--phone-on-good, light-dark(#ffffff, #052e1b));
	--bad: var(--phone-bad, light-dark(#b3261e, #ffb0a5)); --on-bad: var(--phone-on-bad, light-dark(#ffffff, #4a0d08)); }
@media (max-width: 480px) { :host { width: calc(100vw - 32px); } }
:host([hidden]), [hidden] { display: none !important; }
* { box-sizing: border-box; margin: 0; }
section { background: var(--back); color: var(--ink); border: 1px solid var(--edge); border-radius: 12px;
	box-shadow: 0 8px 28px rgb(0 0 0 / .28); font-size: 15px; line-height: 1.4; }
header { display: flex; align-items: center; gap: 8px; padding: 6px 6px 6px 14px; cursor: grab; touch-action: none; user-select: none; -webkit-user-select: none; }
header.moves { cursor: grabbing; }
h2 { flex: 1; min-width: 0; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
time { color: var(--soft); font-variant-numeric: tabular-nums; }
.body { padding: 4px 14px 14px; display: grid; gap: 10px; }
.line { color: var(--soft); }
.news { overflow-wrap: anywhere; }
.news.bad { color: var(--bad); }
.news:empty { display: none; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; }
button { flex: 1 1 auto; min-height: 44px; padding: 0 14px; border: 1px solid var(--edge); border-radius: 8px; background: transparent;
	color: inherit; font: inherit; font-weight: 600; cursor: pointer; }
button:hover { border-color: var(--ink); }
button:focus-visible { outline: 3px solid var(--act); outline-offset: 2px; }
button[aria-pressed="true"] { background: var(--ink); color: var(--back); }
.small { flex: none; width: 44px; padding: 0; border-color: transparent; }
.small svg { width: 18px; height: 18px; display: block; margin: auto; fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; }
.small[aria-expanded="false"] svg { transform: rotate(180deg); }
.answer { background: var(--good); border-color: var(--good); color: var(--on-good); }
.end { background: var(--bad); border-color: var(--bad); color: var(--on-bad); }
.go { background: var(--act); border-color: var(--act); color: var(--on-act); }
`;

const MARKUP = `
<section aria-label="Phone">
<header><h2></h2><time hidden></time><button type="button" class="small" aria-expanded="true" aria-controls="body"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button></header>
<div id="body" class="body">
<p class="line" role="status"></p>
<p class="news" role="alert"></p>
<div class="actions">
<button type="button" class="answer">Answer</button>
<button type="button" class="go resume">Continue the call</button>
<button type="button" class="mute" aria-pressed="false">Mute</button>
<button type="button" class="end">Hang up</button>
<button type="button" class="receive">Receive calls</button>
</div>
</div>
</section>`;

/** Seconds as 0:07, 12:30 or 1:02:03. */
export function clock(seconds) {
	const all = Math.max(0, Math.floor(seconds));
	const [hours, minutes, rest] = [Math.floor(all / 3600), Math.floor(all / 60) % 60, all % 60];
	const two = (number) => String(number).padStart(2, "0");
	return hours ? `${hours}:${two(minutes)}:${two(rest)}` : `${minutes}:${two(rest)}`;
}

/** Let the person drag the widget by its head, and keep it inside the page. Returns what puts it back inside. */
function makeMovable(host, handle, keepPlace) {
	const place = (left, top) => {
		const { width, height } = host.getBoundingClientRect();
		const inside = (value, room) => `${Math.max(0, Math.min(value, room))}px`;
		Object.assign(host.style, { left: inside(left, document.documentElement.clientWidth - width), top: inside(top, window.innerHeight - height), right: "auto", bottom: "auto" });
	};
	handle.addEventListener("pointerdown", (event) => {
		if (event.button || event.target.closest("button")) return;
		const { left, top } = host.getBoundingClientRect();
		const { clientX, clientY } = event;
		const move = (now) => place(left + now.clientX - clientX, top + now.clientY - clientY);
		const stop = () => {
			handle.classList.remove("moves");
			handle.removeEventListener("pointermove", move);
			if (host.style.left) keepPlace({ left: parseFloat(host.style.left), top: parseFloat(host.style.top) });
		};
		handle.classList.add("moves");
		handle.setPointerCapture(event.pointerId);
		handle.addEventListener("pointermove", move);
		handle.addEventListener("lostpointercapture", stop, { once: true });
	});
	return (left, top) => {
		if (Number.isFinite(left) && Number.isFinite(top)) place(left, top);
	};
}

/**
 * Put the phone in your page. Call it once, when the page loads: after a refresh it joins its call again.
 *
 * @param {object} options
 * @param {(request: object) => Promise<object>} options.startCall Asks YOUR server for `start_call` with `mode`
 *   `staff_browser`. Returns the whole answer of the API. Its `ws_url` is secret: do not log it.
 * @param {() => Promise<{token: string, expires_in: number, can_rejoin?: boolean}>} [options.getLogin] Asks YOUR server
 *   for `get_phone_login`, with `can_rejoin` true. Then an incoming call comes back after a refresh.
 *   Without it, the phone receives no calls.
 * @param {(info: {call: string}) => Promise<unknown>} [options.cancelCall] Asks YOUR server for `cancel_call`, when the
 *   sound broke or the person hangs up an incoming call.
 * @param {(event: string, info: object) => void} [options.onEvent] What happens to a call.
 * @param {string} [options.workletUrl] Address of mic-worklet.js, when your Content-Security-Policy forbids blob: scripts.
 * @param {() => Promise<Function>} [options.loadPlivo] Gives the class of `plivo-browser-sdk`, for a page without a bundler.
 * @returns {{call: (request: object) => Promise<object>, hangUp: () => void, remove: () => void}}
 */
export function mountPhone(options) {
	const host = document.createElement("div");
	const root = host.attachShadow({ mode: "open" });
	root.innerHTML = MARKUP; // no text from outside: the names come later, as text
	const sheet = new CSSStyleSheet(); // a Content-Security-Policy that forbids <style> allows this
	sheet.replaceSync(STYLE);
	root.adoptedStyleSheets = [sheet];
	const $ = (selector) => root.querySelector(selector);
	const [title, time, small, body, line, news] = ["h2", "time", ".small", ".body", ".line", ".news"].map($);
	const [answer, resume, mute, end, receive] = [".answer", ".resume", ".mute", ".end", ".receive"].map($);
	/** Write a text only when it is another one: a screen reader reads each write. */
	const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
	let state = {};
	let isSmall = read(PLACE).isSmall ?? true;
	const keepPlace = (change) => write(PLACE, { ...read(PLACE), ...change });
	const putBack = makeMovable(host, $("header"), keepPlace);

	const tick = () => {
		time.hidden = !state.since;
		if (state.since) time.textContent = clock((Date.now() - state.since) / 1000);
	};
	const setSmall = (value) => {
		isSmall = value;
		body.hidden = isSmall;
		small.setAttribute("aria-expanded", String(!isSmall));
		small.setAttribute("aria-label", isSmall ? "Open the phone" : "Make the phone small");
	};
	const draw = (next) => {
		const isNew = state.phase !== next.phase;
		const hadFocus = root.activeElement;
		state = next;
		const { phase, isReceiving, canReceive, isMuted } = state;
		const isIdle = phase === "idle";
		setText(title, isIdle ? (isReceiving ? "Ready for calls" : "Phone") : state.who);
		setText(line, isIdle && isReceiving ? "Calls ring here." : LINES[phase]);
		setText(news, state.text);
		news.classList.toggle("bad", state.isBad);
		answer.hidden = phase !== "ringing";
		resume.hidden = phase !== "blocked";
		mute.hidden = !["calling", "talking"].includes(phase);
		mute.setAttribute("aria-pressed", String(isMuted));
		setText(mute, isMuted ? "Unmute" : "Mute");
		end.hidden = isIdle;
		setText(end, phase === "ringing" ? "Decline" : "Hang up");
		receive.hidden = !isIdle || !canReceive;
		setText(receive, isReceiving ? "Stop receiving calls" : "Receive calls");
		tick();
		if (isNew && !isIdle || state.isBad) setSmall(false);
		if (hadFocus?.hidden) (phase === "talking" ? end : small).focus();
	};
	const phone = createPhone({ ...options, onState: draw });
	window.addEventListener("beforeunload", phone.leave); // before the one of the Plivo SDK, which ends its side there

	small.addEventListener("click", () => {
		setSmall(!isSmall);
		keepPlace({ isSmall });
	});
	answer.addEventListener("click", phone.answer);
	resume.addEventListener("click", phone.resume);
	mute.addEventListener("click", () => phone.setMuted(!state.isMuted));
	end.addEventListener("click", phone.hangUp);
	receive.addEventListener("click", () => (state.isReceiving ? phone.stopReceiving() : phone.receive()));
	const onResize = () => {
		const { left, top } = read(PLACE);
		putBack(left, top);
	};
	const observer = new ResizeObserver(onResize); // an open widget is higher
	observer.observe(host);
	const onShow = ({ persisted }) => persisted && phone.wake();
	window.addEventListener("resize", onResize);
	window.addEventListener("pageshow", onShow);
	const timer = setInterval(tick, 1000);
	document.body.append(host);
	setSmall(isSmall && state.phase === "idle");

	return {
		call: phone.call,
		hangUp: phone.hangUp,
		/** Take the phone away. It ends the call and receives no more calls. */
		remove: () => {
			phone.remove();
			clearInterval(timer);
			observer.disconnect();
			window.removeEventListener("resize", onResize);
			window.removeEventListener("pageshow", onShow);
			window.removeEventListener("beforeunload", phone.leave);
			host.remove();
		},
	};
}
