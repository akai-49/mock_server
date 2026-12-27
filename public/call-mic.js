/** Audio worklet: passes the microphone on in pieces of 20 ms (160 samples at 8000 Hz), as a phone line sends it. */
const PIECE = 160;

registerProcessor("call-mic", class extends AudioWorkletProcessor {
	/** Start with an empty piece. */
	constructor() {
		super();
		this.piece = new Float32Array(PIECE);
		this.filled = 0;
	}

	/** Collect the first channel, and post each full piece. Returns true to stay alive. */
	process([input]) {
		for (const sample of input[0] ?? []) {
			this.piece[this.filled++] = sample;
			if (this.filled < PIECE) continue;
			this.port.postMessage(this.piece.slice());
			this.filled = 0;
		}
		return true;
	}
});
