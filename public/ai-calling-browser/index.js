/**
 * The sound of a staff call in a web page. See section 6 of the AI Calling API guide.
 *
 * Importing this file touches no browser object, so that a server can also import it.
 */
const PHONE_RATE = 8000;
const LEAD_SECONDS = 0.1; // sound arrives unevenly: play it this much later
const MAX_LATE_SECONDS = 0.5; // after a slow network, drop old sound: a talk needs the present
const LEAVING_MS = 2000; // a socket that closes this soon after beforeunload was closed by the browser, for the next page

const BIAS = 0x84;
const MAX_LEVEL = 32635;
const FULL_SCALE = 32768;

/**
 * Samples to G.711 mu-law, the sound of a phone line: one byte for each sample.
 *
 * @internal
 * @param {Float32Array} samples From -1 to 1. Louder than that is cut.
 * @returns {Uint8Array}
 */
export function encode(samples) {
	return Uint8Array.from(samples, (sample) => {
		const sign = sample < 0 ? 0x80 : 0;
		const level = Math.min(MAX_LEVEL, Math.round(Math.abs(sample) * FULL_SCALE)) + BIAS;
		const exponent = 24 - Math.clz32(level); // the highest bit, from 7 to 14, as 0 to 7
		return ~(sign | (exponent << 4) | ((level >> (exponent + 3)) & 0x0f)) & 0xff;
	});
}

/**
 * Mu-law bytes to samples from -1 to 1.
 *
 * @internal
 * @param {Uint8Array} bytes
 * @returns {Float32Array}
 */
export function decode(bytes) {
	return Float32Array.from(bytes, (byte) => {
		const value = ~byte & 0xff;
		const level = ((((value & 0x0f) << 3) + BIAS) << ((value >> 4) & 0x07)) - BIAS;
		return (value & 0x80 ? -level : level) / FULL_SCALE;
	});
}

/**
 * The microphone worklet, as text: a package cannot know the address of its own files on the customer's site.
 * It averages the samples of the browser's rate down to 8000 Hz, and posts pieces of 20 ms.
 *
 * @internal
 */
export const MIC_WORKLET = `/** Changes the microphone to the rate of a phone line, and posts pieces of 20 ms. */
const PIECE = 160;
const STEP = sampleRate / ${PHONE_RATE};

registerProcessor("call-mic", class extends AudioWorkletProcessor {
	constructor() {
		super();
		this.piece = new Float32Array(PIECE);
		this.filled = 0;
		this.sum = 0;
		this.count = 0;
		this.position = 0; // the part of a sample that is left goes to the next one: no drift at 44100 Hz
	}

	/** Collect the first channel. Returns true to stay alive. */
	process([input]) {
		for (const sample of input[0] ?? []) {
			this.sum += sample;
			this.count++;
			this.position++;
			if (this.position < STEP) continue;
			this.position -= STEP;
			this.piece[this.filled++] = this.sum / this.count;
			this.sum = this.count = 0;
			if (this.filled < PIECE) continue;
			this.port.postMessage(this.piece.slice());
			this.filled = 0;
		}
		return true;
	}
});
`;

/**
 * Get the microphone, the loudspeaker and the worklet ready. Nobody is called yet, so a failure here costs nothing.
 *
 * @param {string} [workletUrl] Address of mic-worklet.js. Without it, a blob: address is used.
 * @returns {Promise<{track: MediaStreamTrack, source: MediaStreamAudioSourceNode, node: AudioWorkletNode, speaker: AudioContext, contexts: AudioContext[], close: () => void}>}
 * @throws When the browser gives no microphone or does not load the worklet.
 */
async function openSound(workletUrl) {
	if (!navigator.mediaDevices) throw new Error("The browser gives a microphone only to a page with HTTPS.");
	const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
	const contexts = [];
	/** Let go of the microphone and the loudspeaker. */
	const close = () => {
		for (const track of stream.getTracks()) track.stop();
		for (const context of contexts) context.close();
	};
	try {
		// Firefox connects a microphone only to a context of its own rate. The loudspeaker has no such limit.
		const input = new AudioContext();
		contexts.push(input);
		const speaker = new AudioContext({ sampleRate: PHONE_RATE });
		contexts.push(speaker);
		for (const context of contexts) context.resume().catch(() => {}); // refused only when the sound is already closed
		const address = workletUrl ?? URL.createObjectURL(new Blob([MIC_WORKLET], { type: "text/javascript" }));
		try {
			await input.audioWorklet.addModule(address);
		} finally {
			if (!workletUrl) URL.revokeObjectURL(address);
		}
		const node = new AudioWorkletNode(input, "call-mic", { numberOfOutputs: 0 });
		return { track: stream.getAudioTracks()[0], source: input.createMediaStreamSource(stream), node, speaker, contexts, close };
	} catch (error) {
		close();
		throw error;
	}
}

/**
 * Make the function that plays the pieces of the other person one after the other.
 *
 * @param {AudioContext} speaker
 * @returns {(samples: Float32Array) => void}
 */
function makePlayer(speaker) {
	let playAt = 0;
	return (samples) => {
		if (playAt < speaker.currentTime) playAt = speaker.currentTime + LEAD_SECONDS;
		if (playAt - speaker.currentTime > MAX_LATE_SECONDS) return;
		const buffer = speaker.createBuffer(1, samples.length, PHONE_RATE);
		buffer.copyToChannel(samples, 0);
		const piece = new AudioBufferSourceNode(speaker, { buffer });
		piece.connect(speaker.destination);
		piece.start(playAt);
		playAt += buffer.duration;
	};
}

/** Read one message: `{event, samples}`. A broken message gives an empty object, because it must not end a call. */
function readMessage(data) {
	try {
		const { event, payload } = JSON.parse(data);
		if (event !== "media") return { event };
		const samples = decode(Uint8Array.from(atob(payload), (char) => char.charCodeAt(0)));
		return samples.length ? { event, samples } : {};
	} catch {
		return {};
	}
}

/**
 * Start a call in this page. The microphone comes first, so a refusal calls nobody.
 *
 * @param {object} options
 * @param {() => Promise<string>} options.getAddress Asks YOUR server to start the call. Returns the `ws_url`, which is
 *   secret: do not log or save it.
 * @param {(event: "connected"|"ended"|"lost") => void} [options.onEvent] `connected` comes at most once. Then exactly
 *   one of `ended` and `lost` comes. After `lost`, send `cancel_call` from your server.
 * @param {string} [options.workletUrl] Address of mic-worklet.js on your site, when your Content-Security-Policy
 *   forbids blob: scripts.
 * @param {boolean} [options.rejoin] A page that closes holds the call for some seconds and does not end it. The next
 *   page starts with the same address. The widget does this for you.
 * @returns {Promise<{hangUp: () => void, setMuted: (isMuted: boolean) => void, isBlocked: () => boolean, resume: () => Promise<void>}>}
 * @throws When there is no microphone (nobody was called), or when `getAddress` fails or gives no address.
 */
export async function startBrowserCall({ getAddress, onEvent = () => {}, workletUrl, rejoin = false }) {
	const sound = await openSound(workletUrl);
	let socket;
	try {
		const address = await getAddress();
		// a browser also accepts a relative address, and would connect to the page's own site
		if (!/^wss?:\/\/\S+$/.test(address)) throw new Error("getAddress gave no ws:// or wss:// address.");
		socket = new WebSocket(address);
	} catch (error) {
		sound.close();
		throw error;
	}
	const play = makePlayer(sound.speaker);
	let isConnected = false;
	let isOver = false;
	let leavingAt = 0;

	/** Let go of the page and the sound, once. */
	const release = () => {
		isOver = true;
		window.removeEventListener("pagehide", leave);
		window.removeEventListener("beforeunload", beforeLeave);
		sound.close();
	};
	/** End the sound once, and tell the page. */
	const finish = (event) => {
		if (isOver) return;
		release();
		onEvent(event);
	};
	/** Ask the backend to end the phone call. */
	const sendHangup = () => {
		if (socket.readyState === WebSocket.OPEN) socket.send('{"event":"hangup"}');
		socket.close();
	};
	/** End the phone call and the sound. A socket that still connects sends it when it opens. */
	const end = (event) => {
		if (isOver) return;
		if (socket.readyState === WebSocket.CONNECTING) socket.addEventListener("open", sendHangup);
		else sendHangup();
		finish(event);
	};
	const hangUp = () => end("ended");
	/** Say that the call must wait for the next page: a line that only breaks ends it. If the page stays, it does nothing. */
	const askToHold = () => {
		if (socket.readyState === WebSocket.OPEN) socket.send('{"event":"hold"}');
	};
	/** The page closes. The call waits for the next one. */
	const hold = () => {
		if (isOver) return;
		askToHold();
		socket.close();
		release();
	};
	const leave = rejoin ? hold : hangUp;
	/** The page closes, or asks whether it may. */
	const holdEarly = () => {
		leavingAt = Date.now();
		askToHold();
	};
	/** Let the browser ask before the page closes: that ends the call. */
	const askFirst = (event) => event.preventDefault();
	const beforeLeave = rejoin ? holdEarly : askFirst; // Firefox closes the socket before pagehide

	socket.addEventListener("message", ({ data }) => {
		if (isOver) return;
		const { event, samples } = readMessage(data);
		if (event === "ended") {
			socket.close();
			return finish("ended");
		}
		if (samples) play(samples);
		// a page that joins late gets no "connected": the first sound means the same
		if (isConnected || !(samples || event === "connected")) return;
		isConnected = true;
		onEvent("connected");
	});
	socket.addEventListener("close", () => {
		const isLeaving = Date.now() - leavingAt < LEAVING_MS;
		if (isLeaving) setTimeout(() => finish("lost"), LEAVING_MS); // only a page that stays gets here
		else finish("lost");
	});
	window.addEventListener("pagehide", leave);
	window.addEventListener("beforeunload", beforeLeave);
	sound.track.addEventListener("ended", () => end("lost"));
	sound.node.port.onmessage = ({ data }) => {
		if (socket.readyState !== WebSocket.OPEN) return;
		socket.send(JSON.stringify({ event: "media", payload: btoa(String.fromCharCode(...encode(data))) }));
	};
	sound.source.connect(sound.node);
	if (sound.track.readyState === "ended") end("lost");

	return {
		hangUp,
		setMuted: (isMuted) => {
			sound.track.enabled = !isMuted;
		},
		isBlocked: () => sound.contexts.some(({ state }) => state === "suspended"),
		resume: async () => {
			await Promise.all(sound.contexts.map((context) => context.state === "suspended" && context.resume()));
		},
	};
}
