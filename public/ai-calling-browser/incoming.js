/**
 * Incoming calls in a web page: it rings, and your staff member answers here. See section 8 of the AI Calling API guide.
 *
 * Importing this file touches no browser object, so that a server can also import it. The Plivo SDK is loaded by
 * receiveCalls only.
 */
const RENEW_EARLY_SECONDS = 60; // sign in again this long before the login ends
const RETRY_SECONDS = 30; // after a login that failed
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
 * calls. The others wait, and one of them takes over when it closes.
 *
 * @param {object} options
 * @param {() => Promise<{token: string, expires_in: number}>} options.getLogin Asks YOUR server for get_phone_login.
 *   It runs again before each login ends. The token is secret: do not log or save it.
 * @param {(event: "ready"|"waiting"|"ringing"|"connected"|"ended"|"error", info: {call?: string, phone?: string, error?: string}) => void} options.onEvent
 *   After each `ringing` comes exactly one `ended`, with or without `connected` before it.
 * @param {Function} [options.Plivo] The class of plivo-browser-sdk, when your page has no bundler and loads that file itself.
 * @returns {Promise<{answer: () => void, decline: () => void, hangUp: () => void, canRejoin: () => boolean, setMuted: (isMuted: boolean) => void, stop: () => void}>}
 * @throws When there is no microphone. Nobody was signed in.
 */
export async function receiveCalls({ getLogin, onEvent, Plivo }) {
	await checkMicrophone();
	let client;
	/** The call that rings or runs: {id, info, isConnected}. */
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
	const waiting = new AbortController();

	/** Sign in at a later time. There is only one such time. */
	const signInAfter = (seconds) => {
		clearTimeout(timer);
		timer = setTimeout(renew, seconds * 1000);
	};
	/** Tell the page about a login that failed, and try again later. */
	const fail = (error) => {
		if (isStopped) return;
		isReady = false;
		onEvent("error", { error: String(error?.message ?? error ?? "") });
		signInAfter(RETRY_SECONDS);
	};
	/** End the call once, tell the page, and do the renewal that waited for this. */
	const finish = () => {
		if (!current) return;
		const { info } = current;
		current = null;
		onEvent("ended", info);
		if (isRenewalDue) renew();
	};
	/** Whether there is a call now. If so, finish() signs in again after it. */
	const isInCall = () => (isRenewalDue = Boolean(current));
	/** Load the Plivo SDK and follow its events. */
	const makeClient = async (closeProtection) => {
		const Sdk = Plivo ?? (await import("plivo-browser-sdk")).default;
		const made = new Sdk({ debug: "ERROR", permOnClick: true, allowMultipleIncomingCalls: false, closeProtection }).client;
		made.on("onLogin", () => {
			isSigningIn = false;
			if (isReady || isStopped) return; // a renewal is no news
			isReady = true;
			onEvent("ready", {});
		});
		made.on("onLoginFailed", (error) => {
			isSigningIn = false;
			fail(error);
		});
		made.on("onConnectionChange", ({ state } = {}) => {
			if (state === "disconnected") isOffline = !isSigningIn;
			else if (state === "connected" && isOffline) {
				isOffline = false;
				renew();
			}
		});
		made.on("onIncomingCall", (_from, headers, call) => {
			if (isStopped || current) return; // the SDK itself declines a second call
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
		if (isStopped) return;
		if (isInCall()) return;
		try {
			const { token, expires_in: seconds, can_rejoin: isRejoining } = await getLogin();
			if (!token || !(seconds > 0)) throw new Error("getLogin gave no token and expires_in.");
			canRejoin = Boolean(isRejoining);
			client ??= await makeClient(!canRejoin);
			if (isStopped || isInCall()) return; // a call can have come meanwhile
			isSigningIn = true;
			if (client.loginWithAccessToken(token) === false) isSigningIn = false; // no event comes
			signInAfter(Math.max(seconds - RENEW_EARLY_SECONDS, RETRY_SECONDS));
		} catch (error) {
			fail(error);
		}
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
		hangUp();
		clearTimeout(timer);
		window.removeEventListener("pagehide", signOut);
		signOut();
		waiting.abort();
		release();
	};
	/** Hold the tab lock and stay signed in until stop(). */
	const hold = () => {
		if (isStopped) return;
		renew();
		return new Promise((resolve) => { release = resolve; });
	};

	window.addEventListener("pagehide", signOut);
	const { locks } = navigator;
	if (!locks) hold();
	else {
		locks.request(TAB_LOCK, { ifAvailable: true }, (lock) => {
			if (lock) return hold();
			onEvent("waiting", {});
			locks.request(TAB_LOCK, { signal: waiting.signal }, hold).catch(() => {}); // aborted by stop()
		});
	}

	return {
		answer: () => { if (current && !current.isConnected) client.answer(current.id); },
		decline: () => { if (current && !current.isConnected) hangUp(); },
		hangUp,
		canRejoin: () => canRejoin,
		setMuted: (isMuted) => {
			if (!current?.isConnected) return;
			if (isMuted) client.mute();
			else client.unmute();
		},
		stop,
	};
}
