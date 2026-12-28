/** The samples of a WAV in the format of `sounds/`, which is what audio cues take: 16-bit mono, 44.1 kHz. */
export function decodeWav(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let known = false;
  for (let at = 12; at + 8 <= bytes.length;) {
    const id = String.fromCharCode(...bytes.subarray(at, at + 4));
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "fmt ") {
      known = view.getUint16(body, true) === 1 && view.getUint16(body + 2, true) === 1 &&
        view.getUint32(body + 4, true) === 44_100 && view.getUint16(body + 14, true) === 16;
    } else if (id === "data") {
      if (!known) break;
      const length = Math.floor(Math.min(size, bytes.length - body) / 2);
      return Float32Array.from({ length }, (_, i) => view.getInt16(body + i * 2, true) / 32_768);
    }
    at = body + size + size % 2;
  }
  throw new Error("not a 16-bit mono WAV at 44.1 kHz");
}
