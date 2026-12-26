/** The rate audio cues have. */
const RATE = 44_100;

/** An 8 or 16-bit PCM WAV as mono at the rate the audio cues have. */
export function decodeWav(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let channels = 0, rate = 0, bits = 0;
  for (let at = 12; at + 8 <= bytes.length;) {
    const id = String.fromCharCode(...bytes.subarray(at, at + 4));
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "fmt ") {
      if (view.getUint16(body, true) !== 1) throw new Error("WAV is not PCM");
      channels = view.getUint16(body + 2, true);
      rate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
    } else if (id === "data") {
      if (channels === 0 || (bits !== 8 && bits !== 16)) throw new Error(`WAV has ${bits} bits`);
      const step = bits / 8;
      const frames = Math.floor(Math.min(size, bytes.length - body) / (channels * step));
      const frame = (i: number) => {
        let sum = 0;
        for (let c = 0; c < channels; c++) {
          const p = body + (Math.min(i, frames - 1) * channels + c) * step;
          sum += bits === 8 ? (view.getUint8(p) - 128) / 128 : view.getInt16(p, true) / 32_768;
        }
        return sum / channels;
      };
      return Float32Array.from({ length: Math.floor(frames * RATE / rate) }, (_, i) => {
        const x = i * rate / RATE;
        const from = Math.floor(x);
        return frame(from) + (frame(from + 1) - frame(from)) * (x - from);
      });
    }
    at = body + size + size % 2;
  }
  throw new Error("WAV has no samples");
}
