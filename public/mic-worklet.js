/* Copy of ai-calling-browser 0.1.0. Do not edit: see calling_check/README.md. */
/** Changes the microphone to the rate of a phone line, and posts pieces of 20 ms. */
const PIECE = 160;
const STEP = sampleRate / 8000;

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
