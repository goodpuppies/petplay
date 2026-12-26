import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { decodeVrcOriginPose, encodePetPlayOriginV2RigPose } from "./codec.ts";
import { OriginSeed } from "./seed.ts";

const all = encodePetPlayOriginV2RigPose([-19.6, 65.5, 12.8], 0.75);
const moved = () =>
  Object.fromEntries(Object.entries(all).filter(([path]) => /Position[XZ]$/.test(path)));

Deno.test("origin seed: a height that never changed is read, though a pose decodes without it", () => {
  const seed = new OriginSeed();
  const values = moved();
  assertEquals(decodeVrcOriginPose(values)?.position[1], 0);
  assert(seed.needed(values));
  assert(seed.fill(values, Object.entries(all)) > 0);
  assertAlmostEquals(decodeVrcOriginPose(values)!.position[1], 65.5, 0.01);
  assertEquals(seed.needed(values), false);
});

Deno.test("origin seed: values that came over OSC are kept, and a new avatar is read again", () => {
  const seed = new OriginSeed();
  const [path] = Object.keys(moved());
  const values: Record<string, number> = { ...moved(), [path]: 0.123 };
  seed.fill(values, Object.entries(all));
  assertEquals(values[path], 0.123);
  seed.reset();
  assert(seed.needed(values));
});

Deno.test("origin seed: a list without GPS values, or while they are unset, settles nothing", () => {
  const seed = new OriginSeed();
  const values = moved();
  assertEquals(seed.fill(values, [["/avatar/parameters/VelocityX", 1]]), 0);
  assertEquals(seed.fill(values, Object.keys(all).map((path) => [path, null] as const)), 0);
  assert(seed.needed(values));
});
