/**
 * Incoming calls on our own WebSocket, without Plivo's browser phone. receiveCalls uses it when the login has a
 * `line_url`. An answered call is then a startBrowserCall, as an outgoing one, so a refresh costs half a second.
 *
 * Importing this file touches no browser object.
 */
import { startBrowserCall } from "./index.js";

const RENEW_EARLY_SECONDS = 60; // ask for a new login this long before the old one ends
const LAST_WAIT_SECONDS = 30; // a broken line comes back after 1, 2, 4 … seconds, and at most this
const TONE_LOCK = "ai-calling-ringtone"; // only one tab is heard
const TONE_SECONDS = 3;

/**
 * Play the ringtone until the returned function is called. A tab that may not play sound (the person never clicked in
 * it) does not take the lock, so another tab is heard. Without sound, the call still shows.
 */
function startRingtone() {
	let free = () => {};
	let isOver = false;
	try {
		const context = new AudioContext();
		const rate = context.sampleRate;
		const buffer = context.createBuffer(1, TONE_SECONDS * rate, rate);
		const samples = buffer.getChannelData(0);
		for (let i = 0; i < rate; i++) {
			const at = i / rate;
			if (at < 0.4 || at >= 0.6) samples[i] = 0.1 * Math.sin(2 * Math.PI * 440 * at) * (1 + Math.sin(2 * Math.PI * 25 * at));
		}
		const play = () => {
			if (isOver) return;
			const source = new AudioBufferSourceNode(context, { buffer, loop: true }); // no timer: a hidden tab slows those down
			source.connect(context.destination);
			source.start();
			return new Promise((resolve) => { free = resolve; });
		};
		context.resume().then(() => (navigator.locks ? navigator.locks.request(TONE_LOCK, play) : play())).catch(() => {});
		return () => {
			isOver = true;
			free();
			context.close().catch(() => {});
		};
	} catch {
		return () => {};
	}
}

/**
 * Wait for calls on the line of one staff member, until stop(). Every tab has its own line, and all of them ring.
 *
 * @internal
 * @param {object} options
 * @param {{line_url: string, expires_in: number}} options.login The address is secret.
 * @param {() => Promise<object>} options.getLogin As for receiveCalls.
 * @param {(event: string, info: object) => void} options.onEvent As for receiveCalls.
 * @param {Function} [options.startBrowserCall] Only a test gives another one.
 */
export function openLine({ login, getLogin, onEvent, startBrowserCall: startSound = startBrowserCall }) {
	let address = login.line_url;
	let socket;
	let wait = 1;
	let retryTimer;
	let renewTimer;
	let isReady = false;
	let isStopped = false;
	/** The call that rings: {id, info, endTone}. */
	let current = null;
	/** Who waits for the sound of `current`: {resolve, reject}. */
	let asked = null;
	/** The talk of answer(): {info, line}. accept() leaves the talk to the page. */
	let talk = null;
	let declined = ""; // the last call that was declined here, if the server did not hear it

	const send = (message) => {
		if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
	};
	/** The call does not ring here any more. `event`: what the page hears, if anything. */
	const finish = (event) => {
		const { info, endTone } = current;
		const waiting = asked;
		current = asked = null;
		endTone();
		if (event) onEvent(event, info);
		waiting?.reject(new Error("The call is over."));
	};
	const refuse = (id) => {
		declined = id;
		send({ event: "decline", id });
	};
	const ring = ({ id, call = "", phone = "" }) => {
		if (current?.id === id) return asked && send({ event: "answer", id }); // the line was broken meanwhile
		if (current || talk || id === declined) return refuse(id);
		current = { id, info: { call, phone }, endTone: startRingtone() };
		onEvent("ringing", current.info);
	};
	const handlers = {
		ping: () => send({ event: "pong" }),
		/** The line is open. These calls ring now, and no other. */
		calls: ({ calls }) => {
			wait = 1;
			if (current && !calls.some(({ id }) => id === current.id)) finish("ended");
			for (const one of calls) ring(one);
			if (isReady) return;
			isReady = true;
			onEvent("ready", {});
		},
		ringing: ring,
		stopped: ({ id, reason }) => { if (id === current?.id) finish(reason === "moved" ? "moved" : "ended"); },
		answered: ({ id, ws_url: sound }) => {
			if (id !== current?.id || !asked) return;
			const { resolve } = asked;
			asked = null;
			finish();
			resolve(sound);
		},
	};

	/** Tell the page that it gets no calls now. */
	const fail = (error) => {
		isReady = false;
		onEvent("error", { error });
	};
	const retry = () => {
		clearTimeout(retryTimer);
		retryTimer = setTimeout(open, wait * 1000);
		wait = Math.min(wait * 2, LAST_WAIT_SECONDS);
	};
	/** Open the line, with a new login if the old one is of no use. */
	async function open() {
		if (!address) {
			try {
				const next = await getLogin();
				if (!next?.line_url) throw new Error("getLogin gave no line_url.");
				if (isStopped) return;
				address = next.line_url;
				renewAfter(next.expires_in);
			} catch (error) {
				if (isStopped) return;
				fail(String(error?.message ?? error));
				return retry();
			}
		}
		const own = socket = new WebSocket(address);
		let isOpen = false;
		own.onopen = () => { isOpen = true; };
		own.onmessage = ({ data }) => {
			if (own !== socket) return;
			let message;
			try {
				message = JSON.parse(data);
			} catch {
				return; // one broken message must not end a call
			}
			if (Object.hasOwn(handlers, message?.event)) handlers[message.event](message);
		};
		own.onclose = () => {
			if (own !== socket || isStopped) return;
			if (!isOpen) { // the server is away, or the login is over
				address = "";
				fail("The line for calls is broken.");
			}
			retry();
		};
	}
	function renewAfter(seconds) {
		clearTimeout(renewTimer);
		renewTimer = setTimeout(renew, Math.max(seconds - RENEW_EARLY_SECONDS, LAST_WAIT_SECONDS) * 1000);
	}
	/** Change to a new login. The server takes the short break for a refresh. */
	function renew() {
		if (current) { // it must not miss the answer
			renewTimer = setTimeout(renew, 10_000);
			return;
		}
		const old = socket;
		socket = null;
		old?.close();
		clearTimeout(retryTimer);
		address = "";
		open();
	}

	const decline = () => {
		if (!current) return;
		refuse(current.id);
		finish("ended");
	};
	const accept = () => new Promise((resolve, reject) => {
		if (!current) return reject(new Error("The call is over."));
		asked = { resolve, reject };
		current.endTone();
		send({ event: "answer", id: current.id });
	});

	open();
	renewAfter(login.expires_in);

	return {
		/** Take the call that rings, and get the secret address of its sound. Rejects when it is over or taken. */
		accept,
		/** Answer the call that rings, with the sound in this page. The microphone comes first. */
		answer: async () => {
			if (!current || talk) return;
			const own = talk = { info: current.info, line: null };
			try {
				own.line = await startSound({
					getAddress: accept,
					onEvent: (event) => {
						if (talk !== own) return;
						if (event !== "connected") talk = null;
						onEvent(event === "connected" ? "connected" : "ended", own.info);
					},
				});
			} catch (error) {
				talk = null;
				if (current) onEvent("error", { error: String(error?.message ?? error) }); // it still rings
			}
		},
		decline,
		hangUp: () => (talk?.line ? talk.line.hangUp() : decline()),
		setMuted: (isMuted) => talk?.line?.setMuted(isMuted),
		stop: () => {
			if (isStopped) return;
			if (talk?.line) talk.line.hangUp();
			decline();
			isStopped = true;
			clearTimeout(retryTimer);
			clearTimeout(renewTimer);
			socket?.close();
		},
	};
}
