/** The sound of a call in the browser: microphone and loudspeaker over the call's WebSocket. See AI Calling API, section 6. */
import { decode, encode } from "./mulaw.js";

const PHONE_RATE = 8000;
const LEAD_SECONDS = 0.1; // sound arrives unevenly: play it this much later

/**
 * Ask for the microphone. Do this before the call starts, so that a refusal calls nobody.
 *
 * @returns {Promise<{context: AudioContext, mic: MediaStream}>} What `connectSound` needs. The browser changes the
 *   sound to the rate of a phone line and back.
 * @throws {DOMException} When the person or the browser refuses.
 */
export async function openMicrophone() {
	const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
	const context = new AudioContext({ sampleRate: PHONE_RATE });
	return { context, mic };
}

/** Let go of the microphone and the loudspeaker. */
export function closeMicrophone({ context, mic }) {
	for (const track of mic.getTracks()) track.stop();
	if (context.state !== "closed") context.close();
}

/**
 * Connect the sound of a call.
 *
 * @param {string} address The call's `ws_url`. It is secret: never show or log it.
 * @param {{context: AudioContext, mic: MediaStream}} audio From `openMicrophone`. Closed when the call ends.
 * @param {(event: "connected"|"ended"|"lost") => void} onEvent Told when the person answers, the call ends, or the
 *   connection breaks.
 * @returns {() => void} Hangs up.
 */
export function connectSound(address, audio, onEvent) {
	const { context, mic } = audio;
	const socket = new WebSocket(address);
	let playAt = 0;
	let isOver = false;

	/** End the sound once. */
	const finish = (event) => {
		if (isOver) return;
		isOver = true;
		closeMicrophone(audio);
		socket.close();
		onEvent(event);
	};
	/** Play one piece after the piece before it. */
	const play = (payload) => {
		const samples = decode(Uint8Array.from(atob(payload), (char) => char.charCodeAt(0)));
		if (!samples.length) return;
		const buffer = context.createBuffer(1, samples.length, PHONE_RATE);
		buffer.copyToChannel(samples, 0);
		const source = new AudioBufferSourceNode(context, { buffer });
		source.connect(context.destination);
		if (playAt < context.currentTime) playAt = context.currentTime + LEAD_SECONDS;
		source.start(playAt);
		playAt += buffer.duration;
	};
	/** Send the microphone. */
	const listen = async () => {
		await context.audioWorklet.addModule("/call-mic.js");
		const node = new AudioWorkletNode(context, "call-mic", { numberOfOutputs: 0 });
		node.port.onmessage = ({ data }) => {
			if (socket.readyState !== WebSocket.OPEN) return;
			socket.send(JSON.stringify({ event: "media", payload: btoa(String.fromCharCode(...encode(data))) }));
		};
		context.createMediaStreamSource(mic).connect(node);
	};

	socket.addEventListener("message", ({ data }) => {
		const message = JSON.parse(data);
		if (message.event === "media") play(message.payload);
		else if (message.event === "connected") onEvent("connected");
		else if (message.event === "ended") finish("ended");
	});
	socket.addEventListener("close", () => finish("lost"));
	listen().catch(() => finish("lost"));
	return () => {
		if (socket.readyState === WebSocket.OPEN) socket.send('{"event":"hangup"}');
		else finish("ended");
	};
}
