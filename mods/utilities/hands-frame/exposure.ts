/** Changes the exposure of a picture after it was taken. Pure: no files, no scene. */
import type { Pixels } from "./pictures.ts";

/** How far the exposure can be changed, in stops: one doubles the light. */
export const EXPOSURE = { least: -3, most: 3, step: 0.1 };

const toLinear = (c: number) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const fromLinear = (c: number) => c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;

/** What each level becomes. Brighter ones come close to white instead of all becoming it. */
export function exposureCurve(stops: number): Uint8Array {
  const gain = 2 ** stops;
  return Uint8Array.from({ length: 256 }, (_, level) => {
    const light = toLinear(level / 255);
    const lit = gain > 1 ? light * gain / (1 + light * (gain - 1)) : light * gain;
    return Math.round(fromLinear(lit) * 255);
  });
}

/** A copy with another exposure. */
export function expose({ data, width, height }: Pixels, stops: number): Pixels {
  const curve = exposureCurve(stops);
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 4) {
    out[i] = curve[data[i]!]!;
    out[i + 1] = curve[data[i + 1]!]!;
    out[i + 2] = curve[data[i + 2]!]!;
    out[i + 3] = data[i + 3]!;
  }
  return { data: out, width, height };
}
