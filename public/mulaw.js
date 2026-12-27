/** G.711 mu-law, the sound of a phone call: one byte for each sample. Samples in the page are floats from -1 to 1. */
const BIAS = 0x84;
const MAX_SAMPLE = 32635;
const FULL_SCALE = 32768;

/** Samples to mu-law bytes. Louder than full scale is cut. */
export function encode(samples) {
	return Uint8Array.from(samples, (sample) => {
		const sign = sample < 0 ? 0x80 : 0;
		const level = Math.min(MAX_SAMPLE, Math.round(Math.abs(sample) * FULL_SCALE)) + BIAS;
		const exponent = 24 - Math.clz32(level); // the highest bit, from 7 to 14, as 0 to 7
		return ~(sign | (exponent << 4) | ((level >> (exponent + 3)) & 0x0f)) & 0xff;
	});
}

/** Mu-law bytes to samples. */
export function decode(bytes) {
	return Float32Array.from(bytes, (byte) => {
		const value = ~byte & 0xff;
		const level = ((((value & 0x0f) << 3) + BIAS) << ((value >> 4) & 0x07)) - BIAS;
		return (value & 0x80 ? -level : level) / FULL_SCALE;
	});
}
