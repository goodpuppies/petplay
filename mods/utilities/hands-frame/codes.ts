/** QR and other 2D codes in a picture, and the links in them. */
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";

export type Code = {
  text: string;
  /** The link it is, or null for any other text. Only web links: others can start programs. */
  link: string | null;
};

const MOST = 4;

let ready: Promise<unknown> | null = null;

/** The package would fetch its WebAssembly from the internet; it is here already. */
function prepare(): Promise<unknown> {
  return ready ??= (async () => {
    const file = new URL(import.meta.resolve("zxing-wasm/reader/zxing_reader.wasm"));
    const wasmBinary = (await Deno.readFile(file)).buffer;
    await prepareZXingModule({ overrides: { wasmBinary }, fireImmediately: true });
  })();
}

export function webLink(text: string): string | null {
  try {
    const url = new URL(text.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/** What a link leads to, site first, as the browser will have it: no look-alike letters or names. */
export function linkLabel(link: string): string {
  const { host, pathname, search } = new URL(link);
  return host + (pathname === "/" ? "" : pathname) + search;
}

/** The codes in an RGBA picture. */
export async function findCodes(pixels: Uint8Array, width: number, height: number): Promise<Code[]> {
  await prepare();
  const data = new Uint8ClampedArray(pixels.buffer as ArrayBuffer, pixels.byteOffset, pixels.length);
  const found = await readBarcodes({ data, width, height } as ImageData, {
    formats: ["QRCode", "DataMatrix", "Aztec"],
    tryHarder: true,
    maxNumberOfSymbols: MOST,
  });
  const texts = new Set(found.filter((code) => code.isValid && code.text).map((code) => code.text));
  return [...texts].map((text) => ({ text, link: webLink(text) }));
}
