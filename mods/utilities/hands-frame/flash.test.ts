import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import * as THREE from "three";
import {
  AROUND,
  beginShot,
  between,
  endShot,
  lookAt,
  type PendingShot,
  pendingShot,
  type Rectangle,
  sheetIsUp,
  windowRectangle,
  writeAround,
} from "./flash.ts";

const rectangle = (x: number, width: number): Rectangle => ({
  position: new THREE.Vector3(x, 0, 0),
  quaternion: new THREE.Quaternion(),
  width,
  height: 1,
  radius: 0,
});
const shot = (taken: number): PendingShot => ({
  at: 0,
  taken,
  from: rectangle(0, 1),
  to: rectangle(2, 3),
});

Deno.test("nothing jumps from the trigger to the window, whenever that opens", () => {
  for (const opens of [100, 460, 2000]) {
    beginShot(shot(1));
    let last = lookAt(pendingShot(0)!, 0);
    assertEquals([last.flash, last.sheet, last.moved], [1, 0, 0]);
    let now = 0;
    for (; pendingShot(now); now += 8) {
      if (now >= opens) endShot(1, now);
      const look = lookAt(pendingShot(now)!, now);
      for (const key of ["flash", "sheet", "lines", "white", "moved"] as const) {
        assert(Math.abs(look[key] - last[key]) < 0.09, `${key} at ${now}`);
      }
      if (sheetIsUp(1, now) && look.lines === 1) assertAlmostEquals(look.sheet, 1, 1e-3);
      last = look;
    }
    assert(last.sheet < 0.01, "it has faded away");
    assert(now > opens && now < Math.max(opens, 450) + 600);
  }
});

Deno.test("an earlier shot that ends late leaves the next one alone", () => {
  beginShot(shot(10));
  beginShot(shot(11));
  endShot(10, 50);
  assertEquals(pendingShot(5000)?.endedAt, undefined);
  assertEquals(pendingShot(60_000), null, "nothing waits for ever");
});

Deno.test("the sheet ends with the window's shape, as the eye sees it", () => {
  const place = {
    position: [0, 0, -1],
    quaternion: [0, 0, 0, 1],
    distance: 1,
    width: 0.6,
    height: 0.4,
  } as const;
  const { position, width, height, radius } = windowRectangle(place);
  // 14 around the picture, and 12 + 52 each for the exposure and the buttons under it.
  assertAlmostEquals(width / -position.z, 0.628);
  assertAlmostEquals(height / -position.z, 0.556);
  assertAlmostEquals((position.y + height / 2) / -position.z, 0.214);
  assert(radius > 0 && position.z > -1);
  assertEquals(between(rectangle(0, 1), rectangle(2, 3), 0.5, rectangle(0, 0)).width, 2);
});

Deno.test("the points go around the rectangle, square or round", () => {
  for (const radius of [0, 0.1]) {
    const out = new Float32Array(AROUND * 3);
    writeAround(out, 0, 2, 1, radius);
    let area = 0;
    for (let i = 0; i < AROUND; i++) {
      const a = i * 3, b = (i + 1) % AROUND * 3;
      area += (out[a] * out[b + 1] - out[b] * out[a + 1]) / 2;
    }
    assertAlmostEquals(area, 2 - (4 - Math.PI) * radius ** 2, 1e-3);
  }
});
