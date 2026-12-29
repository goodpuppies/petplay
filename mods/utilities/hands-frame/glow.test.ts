import { assert, assertEquals } from "@std/assert";
import { glowInk, glowOpacity, stepGlow } from "./glow.ts";

const bright = (hex: string) => parseInt(hex.slice(1, 3), 16) / 255;

Deno.test("a button lights up and fades without a jump, also when turned around", () => {
  let progress = 0, last = 0, lastInk = 1, most = 0;
  for (let ms = 0; ms < 2000; ms += 8) {
    progress = stepGlow(progress, ms < 600 || (ms > 800 && ms < 1000), 8);
    const opacity = glowOpacity(progress), ink = bright(glowInk(progress));
    assert(Math.abs(opacity - last) < 0.07, `the colour at ${ms}`);
    assert(Math.abs(ink - lastInk) < 0.07, `the label at ${ms}`);
    [last, lastInk, most] = [opacity, ink, Math.max(most, opacity)];
  }
  assertEquals([most, last, lastInk], [1, 0, 1]);
});

Deno.test("slow frames delay the glow and do not make it jump", () => {
  let progress = 0;
  for (const ms of [8, 350, 50, 120, 8, 350]) {
    const next = stepGlow(progress, true, ms);
    assert(glowOpacity(next) - glowOpacity(progress) < 0.1);
    progress = next;
  }
});
