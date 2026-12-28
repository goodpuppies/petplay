import { DEFAULT_CONFIG, measure, sanitizeConfig, tintFor, TintEasing } from "./ambient.ts";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}
/** A BGRA picture of `count` pixels. */
const picture = (count: number, pixel: (i: number) => [number, number, number]) =>
  Uint8Array.from(Array.from({ length: count }, (_, i) => {
    const [r, g, b] = pixel(i);
    return [b, g, r, 255];
  }).flat());

Deno.test("black gives the minimum, white the full brightness, neon in the dark more than black", () => {
  const at = (pixels: Uint8Array) => tintFor(DEFAULT_CONFIG, measure(pixels))[0];
  assert(at(picture(100, () => [0, 0, 0])) === DEFAULT_CONFIG.minimum, "black");
  assert(at(picture(100, () => [255, 255, 255])) === 1, "white");
  const neon = at(picture(100, (i) => i < 15 ? [255, 255, 255] : [0, 0, 0]));
  assert(neon > 0.5 && neon < 1, `neon ${neon}`);
});

Deno.test("bias shifts a dim world both ways, within the minimum and the full brightness", () => {
  const at = (bias: number, grey: number) =>
    tintFor({ ...DEFAULT_CONFIG, bias }, measure(picture(4, () => [grey, grey, grey])))[0];
  assert(at(-0.2, 70) < at(0, 70) && at(0, 70) < at(0.2, 70), "dim");
  assert(at(-0.5, 0) === DEFAULT_CONFIG.minimum && at(0.5, 255) === 1, "limits");
  assert(sanitizeConfig({ bias: -3 }).bias === -0.5 && sanitizeConfig({}).bias === 0, "settings");
});

Deno.test("colour is followed only when asked, and never brightens", () => {
  const red = measure(picture(100, () => [200, 20, 20]));
  const [r, g, b] = tintFor(DEFAULT_CONFIG, red);
  assert(r === g && g === b, "grey by default");
  const tinted = tintFor({ ...DEFAULT_CONFIG, matchColor: true }, red);
  assert(tinted[0] === r && tinted[1] < r && tinted[2] < r, `red cast ${tinted}`);
});

Deno.test("no game, or not automatic: the set brightness", () => {
  assert(tintFor({ ...DEFAULT_CONFIG, brightness: 0.8 }, null)[0] === 0.8, "no game");
  const dark = measure(picture(4, () => [0, 0, 0]));
  assert(tintFor({ ...DEFAULT_CONFIG, automatic: false }, dark)[0] === 1, "manual");
});

Deno.test("easing takes about four seconds, settles, and ignores wobble", () => {
  const easing = new TintEasing();
  easing.aim([0.4, 0.4, 0.4]);
  for (let i = 0; i < 40; i++) easing.step(100);
  assert(Math.abs(easing.current[0] - 0.4) < 0.02, `after 4 s: ${easing.current[0]}`);
  for (let i = 0; i < 40; i++) easing.step(100);
  assert(easing.current[0] === 0.4 && !easing.step(100), "settles");
  easing.aim([0.41, 0.41, 0.41]);
  assert(!easing.step(100), "wobble ignored");
});

Deno.test("broken settings fall back, and cannot black PetPlay out", () => {
  assert(sanitizeConfig("x").minimum === DEFAULT_CONFIG.minimum, "default");
  assert(sanitizeConfig({ brightness: 0 }).brightness === 0.1, "floor");
});
