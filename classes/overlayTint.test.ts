import { forgetTintedOverlays, setOverlayTint, setTintedOverlayColor } from "./overlayTint.ts";

function assertEquals(actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`Expected ${e}, received ${a}`);
}

Deno.test("the tint multiplies each overlay's own colour, new overlays included", () => {
  const shown: Record<string, number[]> = {};
  const dead = new Set<bigint>();
  const api = {
    SetOverlayColor: (handle: bigint, ...color: number[]) => {
      if (dead.has(handle)) return 27;
      shown[String(handle)] = color;
      return 0;
    },
  };
  setTintedOverlayColor(api, 1n);
  setTintedOverlayColor(api, 2n, [1, 0.5, 0]);
  setOverlayTint([0.5, 0.5, 0.25]);
  assertEquals(shown, { "1": [0.5, 0.5, 0.25], "2": [0.5, 0.25, 0] });
  setTintedOverlayColor(api, 3n);
  assertEquals(shown["3"], [0.5, 0.5, 0.25]);
  dead.add(2n);
  assertEquals(setOverlayTint([1, 1, 1]), { overlays: 2 });
  assertEquals(shown["1"], [1, 1, 1]);
  forgetTintedOverlays();
});
