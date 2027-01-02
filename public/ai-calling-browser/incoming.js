/**
 * Incoming calls in a web page: it rings, and your staff member answers here. See section 8 of the AI Calling API guide.
 *
 * Importing this file touches no browser object, so that a server can also import it. The Plivo SDK is loaded by
 * receiveCalls only. When your server's login has a `line_url`, line.js receives the calls, and no Plivo SDK is loaded.
 */
import { openLine } from "./line.js";

const RENEW_EARLY_SECONDS = 60; // sign in again this long before the login ends
const RETRY_SECONDS = 30; // after a login that failed
const TAKE_OVER_SECONDS = 3; // the tab that had the calls can only refresh, and takes them back in this time
const TAB_LOCK = "ai-calling-phone"; // Plivo is reliable with one signed-in tab for each person

/** One header of the ring. The SDK gives them as X-PH-*, and the case can differ. */
function header(headers, name) {
	const key = Object.keys(headers ?? {}).find((one) => one.toLowerCase() === name);
	return key ? String(headers[key]) : "";
}

/** Ask for the microphone now, so that a refusal is seen before a customer calls. */
async function checkMicrophone() {
	if (!navigator.mediaDevices) throw new Error("The browser gives a microphone only to a page with HTTPS.");
	const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
	for (const track of stream.getTracks()) track.stop();
}

/**
 * Receive the incoming calls of your staff member in this page, until stop(). Only one tab of a browser receives
 * calls. The others wait. One of them takes over when it closes, or when you call claim() there.
 *
 * @param {object} options
 * @param {() => Promise<{token?: string, line_url?: string, expires_in: number}>} options.getLogin Asks YOUR server
 *   for get_phone_login. It runs again before each login ends. `token` and `line_url` are secret: do not log or save them.
 * @param {(event: "ready"|"waiting"|"ringing"|"connected"|"ended"|"moved"|"error", info: {call?: string, phone?: string, error?: string}) => void} options.onEvent
 *   After each `ringing` comes exactly one `ended` or `moved`. `moved`: another tab took the call that rang.
 * @param {Function} [options.Plivo] The class of plivo-browser-sdk, when your page has no bundler and loads that file itself.
 * @param {() => Promise<Function>} [options.loadPlivo] Gives that class when it is needed. `Plivo` comes first.
 * @param {boolean} [options.isFirst] Take the calls from the tab that has them.
 * @returns {Promise<{answer: () => void, decline: () => void, hangUp: () => void, claim: () => void, canRejoin: () => boolean, setMuted: (isMuted: boolean) => void, stop: () => void}>}
 * @throws When there is no microphone. Nobody was signed in.
 */
export async function receiveCalls({ getLogin, onEvent, Plivo, loadPlivo, isFirst = false }) {
	await checkMicrophone();
	/** Our own line, as soon as a login has one. Then nothing below is used. */
	let ownLine = null;
	let client;
	/** The call that rings or runs: {id, info, isConnected, isMoved}. */
	let current = null;
	let isReady = false;
	let isStopped = false;
	let isRenewalDue = false;
	let isOffline = false;
	/** An answered call rings here again after a refresh. So the browser does not ask before the page closes. */
	let canRejoin = false;
	/** Our own login is on its way. It closes the old connection first, and that is no lost network. */
	let isSigningIn = false;
	let timer;
	let release = () => {};
	let isHolder = false; // this tab receives the calls
	let isClaiming = false; // asked for the lock. A second claim would take it from ourselves
	let waiting = new AbortController();
	const { locks } = navigator;

	/** Sign in at a later time. There is only one such time. */
	const signInAfter = (seconds) => {
		clearTimeout(timer);
		timer = setTimeout(renew, seconds * 1000);
	};
	/** Tell the page about a login that failed, and try again later. */
	const fail = (error) => {
		if (isStopped || !isHolder) return;
		isReady = false;
		onEvent("error", { error: String(error?.message ?? error ?? "") });
		signInAfter(RETRY_SECONDS);
	};
	/** End the call once, tell the page, and do the renewal that waited for this. */
	const finish = () => {
		if (!current) return;
		const { info, isMoved } = current;
		current = null;
		if (!isMoved) onEvent("ended", info);
		if (!isHolder) signOut(); // another tab took over meanwhile
		else if (isRenewalDue) renew();
	};
	/** Whether there is a call now. If so, finish() signs in again after it. */
	const isInCall = () => (isRenewalDue = Boolean(current));
	/** Load the Plivo SDK and follow its events. */
	const makeClient = async (closeProtection) => {
		const Sdk = Plivo ?? (await loadPlivo?.()) ?? (await import("plivo-browser-sdk")).default;
		const made = new Sdk({ debug: "ERROR", permOnClick: true, allowMultipleIncomingCalls: false, closeProtection }).client;
		made.on("onLogin", () => {
			isSigningIn = false;
			if (!isHolder) return signOut();
			if (isReady || isStopped) return; // a renewal is no news
			isReady = true;
			onEvent("ready", {});
		});
		made.on("onLoginFailed", (error) => {
			isSigningIn = false;
			fail(error);
		});
		made.on("onConnectionChange", ({ state } = {}) => {
			if (!isHolder) return;
			if (state === "disconnected") isOffline = !isSigningIn;
			else if (state === "connected" && isOffline) {
				isOffline = false;
				renew();
			}
		});
		made.on("onIncomingCall", (_from, headers, call) => {
			if (isStopped || !isHolder || current) return; // the SDK itself declines a second call
			const phone = header(headers, "x-ph-caller");
			const isNumber = /^\d+$/.test(phone); // a hidden caller has a word here
			current = { id: call?.callUUID, info: { call: header(headers, "x-ph-call"), phone: isNumber ? `+${phone}` : "" }, isConnected: false };
			onEvent("ringing", current.info);
		});
		made.on("onCallAnswered", () => {
			if (!current || current.isConnected) return;
			current.isConnected = true;
			onEvent("connected", current.info);
		});
		for (const event of ["onIncomingCallCanceled", "onCallTerminated", "onCallFailed"]) made.on(event, finish);
		return made;
	};
	/** Get a login from your server and sign in with it. During a call it waits, because it could cut the sound. */
	async function renew() {
		if (isStopped || !isHolder) return;
		if (isInCall()) return;
		try {
			const login = await getLogin();
			if (login?.line_url) return useOwnLine(login);
			const { token, expires_in: seconds, can_rejoin: isRejoining } = login;
			if (!token || !(seconds > 0)) throw new Error("getLogin gave no token and expires_in.");
			canRejoin = Boolean(isRejoining);
			client ??= await makeClient(!canRejoin);
			if (isStopped || !isHolder || isInCall()) return; // a call can have come meanwhile
			isSigningIn = true;
			if (client.loginWithAccessToken(token) === false) isSigningIn = false; // no event comes
			signInAfter(Math.max(seconds - RENEW_EARLY_SECONDS, RETRY_SECONDS));
		} catch (error) {
			fail(error);
		}
	}
	/** Receive the calls on our own line. Every tab can do that, so the lock is for the next one. */
	function useOwnLine(login) {
		if (isStopped || !isHolder) return;
		isHolder = false;
		release();
		ownLine = openLine({ login, getLogin, onEvent });
	}
	/** Decline a call that rings, or end one that runs. */
	const hangUp = () => {
		if (!current) return;
		if (current.isConnected) client.hangup();
		else client.reject(current.id);
		finish();
	};
	const signOut = () => client?.logout();
	const stop = () => {
		if (isStopped) return;
		isStopped = true;
		ownLine?.stop();
		if (!current?.isMoved) hangUp(); // a call that moved goes on in the other tab
		clearTimeout(timer);
		window.removeEventListener("pagehide", signOut);
		signOut();
		waiting.abort();
		release();
	};
	/**
	 * Receive the calls and hold the tab lock, until stop() or until another tab claims them. `seconds`: sign in only
	 * after this time. Two sign-ins at once make Plivo ring a tab that is gone.
	 */
	const hold = (seconds) => {
		isClaiming = false;
		if (isStopped) return;
		isHolder = true;
		if (seconds) signInAfter(seconds);
		else renew();
		return new Promise((resolve) => { release = resolve; });
	};
	/** Another tab claimed the calls. A talk goes on here until its end. */
	const lose = () => {
		if (isStopped) return;
		isHolder = isReady = isOffline = false;
		clearTimeout(timer);
		if (!current) signOut();
		else if (!current.isConnected) { // it stops here when it rings there: a reject would end it
			current.isMoved = true;
			onEvent("moved", current.info);
		}
		onEvent("waiting", {});
		wait();
	};
	/** Ask the browser for the tab lock. `seconds`: as for hold(). */
	const ask = (options, seconds = 0) => {
		let isGiven = false;
		locks.request(TAB_LOCK, options, (lock) => {
			if (lock) {
				isGiven = true;
				return hold(seconds);
			}
			onEvent("waiting", {});
			wait();
		}).catch(() => isGiven && lose()); // not given: aborted by stop() or claim()
	};
	/** Take over when the tab that has the calls closes. */
	const wait = () => {
		waiting = new AbortController();
		ask({ signal: waiting.signal }, TAKE_OVER_SECONDS);
	};
	/** Take the calls from the tab that has them. */
	const claim = () => {
		if (isStopped || isHolder || isClaiming || ownLine || !locks) return;
		isClaiming = true;
		waiting.abort();
		ask({ steal: true });
	};

	window.addEventListener("pagehide", signOut);
	if (!locks) hold();
	else ask(isFirst ? { steal: true } : { ifAvailable: true });

	return {
		isOnLine: () => Boolean(ownLine),
		accept: () => ownLine.accept(),
		answer: () => { if (ownLine) ownLine.answer(); else if (current && !current.isConnected) client.answer(current.id); },
		decline: () => { if (ownLine) ownLine.decline(); else if (current && !current.isConnected) hangUp(); },
		hangUp: () => (ownLine ? ownLine.hangUp() : hangUp()),
		claim,
		canRejoin: () => canRejoin || Boolean(ownLine),
		setMuted: (isMuted) => {
			if (ownLine) return ownLine.setMuted(isMuted);
			if (!current?.isConnected) return;
			if (isMuted) client.mute();
			else client.unmute();
		},
		stop,
	};
}
