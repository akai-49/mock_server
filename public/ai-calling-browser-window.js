/* Copy of ai-calling-browser 0.3.0, window.js. Do not edit: see calling_check/README.md. */
/**
 * The phone in a window of its own, so that a refresh of your console does not end a call. See section 6 of the AI
 * Calling API guide. Your console uses connectPhone, and the page of the small window uses servePhone.
 *
 * Both pages are of the same site. Importing this file touches no browser object, so that a server can also import it.
 */
const NAME = "ai-calling-phone"; // of the window and the channel
const LOCK = "ai-calling-phone-window"; // receiveCalls holds the lock "ai-calling-phone" in the same page
const FEATURES = "popup,width=420,height=680";
const COMMAND_WAIT_MS = 15_000; // for a window that still loads. An older command could call somebody by surprise
const LAST_WORDS_MS = 100; // the lock of a closed window can be free before its last messages arrive

/** Join the channel of the two pages. Another shape of message is ignored. */
function openChannel(onMessage) {
	const channel = new BroadcastChannel(NAME);
	channel.onmessage = ({ data }) => {
		if (typeof data?.kind === "string") onMessage(data);
	};
	return channel;
}

/** Whether the window is new: it has no page yet, or it went to another site. */
function needsAddress(opened) {
	try {
		return opened.location.href === "about:blank";
	} catch {
		return true;
	}
}

/**
 * Connect your console to the phone window. Call it when the console loads, also when no phone is open.
 *
 * @param {object} options
 * @param {(event: string, info: object) => void} options.onEvent What the phone reports. After a refresh, the last
 *   report comes again. `closed` comes when the phone window closes.
 * @returns {{open: (url: string) => boolean, send: (command: object) => Promise<boolean>, close: () => void}}
 */
export function connectPhone({ onEvent }) {
	const id = crypto.randomUUID();
	/** The commands that no phone took yet: ID to {command, settle}. */
	const waiting = new Map();
	const watching = new AbortController();
	/** Whether a phone window is open, as far as we know. */
	let isThere = false;
	let isWatching = false;
	/** The phone is gone. Tell the console once. */
	const lose = () => {
		if (!isThere) return;
		isThere = false;
		onEvent("closed", {});
	};
	/** We got the lock, so no phone has it. While we hold it, no new phone starts, and the last messages arrive. */
	const onFree = async () => {
		await new Promise((resolve) => setTimeout(resolve, LAST_WORDS_MS));
		isWatching = false;
		if (!watching.signal.aborted) lose();
	};
	/** A phone is there. Wait for its lock: the browser frees it when the phone goes, also after a crash. */
	const find = () => {
		isThere = true;
		if (isWatching || !navigator.locks) return;
		isWatching = true;
		navigator.locks.request(LOCK, { mode: "shared", signal: watching.signal }, onFree).catch(() => {}); // aborted by close()
	};
	const channel = openChannel((message) => {
		if (message.kind === "gone") return lose();
		if (message.kind === "here" || message.kind === "report") find();
		if (message.kind === "report") onEvent(message.event, message.info);
		if (message.kind === "taken") waiting.get(message.id)?.settle(true);
		if (message.kind === "here") {
			if (message.last && (!message.to || message.to === id)) onEvent(...message.last);
			for (const [key, { command }] of waiting) channel.postMessage({ kind: "command", id: key, command });
		}
	});
	channel.postMessage({ kind: "hello", from: id });

	return {
		/** Open the phone window, or show the one that is there. Call it from a click. False when the browser blocked it. */
		open(url) {
			const opened = window.open("", NAME, FEATURES);
			if (!opened) return false;
			if (needsAddress(opened)) opened.location = url; // else it would load again, and end its call
			opened.focus();
			return true;
		},
		/** Give the phone a command. True when it took it, false when no phone took it in 15 seconds. */
		send(command) {
			const key = crypto.randomUUID();
			channel.postMessage({ kind: "command", id: key, command });
			return new Promise((resolve) => {
				const settle = (isTaken) => {
					clearTimeout(timer);
					waiting.delete(key);
					resolve(isTaken);
				};
				const timer = setTimeout(settle, COMMAND_WAIT_MS, false);
				waiting.set(key, { command, settle });
			});
		},
		/** Leave the phone alone. It goes on. */
		close() {
			for (const { settle } of [...waiting.values()]) settle(false);
			watching.abort();
			channel.close();
		},
	};
}

/**
 * Make this page the phone window. Only one window works at a time: another one waits, and takes over when it closes.
 *
 * @param {object} options
 * @param {(command: object) => void} options.onCommand A command of the console. Each one comes once.
 * @returns {{report: (event: string, info?: object) => void, close: () => void}} `report` tells every console, for
 *   example the events of a call. Never report a token or a `ws_url`.
 */
export function servePhone({ onCommand }) {
	const taken = new Set();
	const waiting = new AbortController();
	/** The last report, `[event, info]`, for a console that loads later. */
	let last = null;
	let channel = null;
	let isClosed = false;
	let release = () => {};

	const onMessage = ({ kind, from, id, command }) => {
		if (kind === "hello") channel.postMessage({ kind: "here", to: from, last });
		if (kind !== "command") return;
		channel.postMessage({ kind: "taken", id });
		if (taken.has(id)) return;
		taken.add(id);
		onCommand(command);
	};
	const close = () => {
		if (isClosed) return;
		isClosed = true;
		window.removeEventListener("pagehide", close);
		channel?.postMessage({ kind: "gone" });
		channel?.close();
		waiting.abort();
		release();
	};
	/** Work until close(). */
	const hold = () => {
		if (isClosed) return;
		channel = openChannel(onMessage);
		channel.postMessage({ kind: "here", last });
		return new Promise((resolve) => { release = resolve; });
	};

	window.addEventListener("pagehide", close);
	if (navigator.locks) navigator.locks.request(LOCK, { signal: waiting.signal }, hold).catch(() => {}); // aborted by close()
	else hold();

	return {
		report(event, info = {}) {
			last = [event, info];
			if (!isClosed) channel?.postMessage({ kind: "report", event, info });
		},
		close,
	};
}
