import { assert, assertEquals } from "@std/assert";
import { expose, EXPOSURE, exposureCurve } from "./exposure.ts";

Deno.test("no change of exposure leaves every level as it is", () => {
  assertEquals([...exposureCurve(0)], Array.from({ length: 256 }, (_, i) => i));
});

Deno.test("more exposure is brighter, and what differs keeps differing up to white", () => {
  let before = exposureCurve(EXPOSURE.least);
  for (let stops = EXPOSURE.least + 0.5; stops <= EXPOSURE.most; stops += 0.5) {
    const curve = exposureCurve(stops);
    curve.forEach((to, from) => {
      assert(to >= before[from]!, `${from} at ${stops}`);
      assert(from === 0 || to >= curve[from - 1]!);
    });
    before = curve;
  }
  const bright = exposureCurve(EXPOSURE.most);
  assertEquals([bright[0], bright[255]], [0, 255]);
  assert(bright[200]! < 255, "a light grey does not become white");
});

Deno.test("a stop less is half the light", () => {
  // 188 is half of the light of 255.
  assertEquals(exposureCurve(-1)[255], 188);
});

Deno.test("the picture itself stays, and what is see-through stays so", () => {
  const data = new Uint8Array([100, 0, 255, 40]);
  const { data: out, width, height } = expose({ data, width: 1, height: 1 }, 1);
  assertEquals([...data], [100, 0, 255, 40]);
  assertEquals([out[1], out[2], out[3], width, height], [0, 255, 40, 1, 1]);
  assert(out[0]! > 100);
});
