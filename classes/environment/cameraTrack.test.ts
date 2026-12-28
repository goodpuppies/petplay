import { assertAlmostEquals, assertEquals } from "@std/assert";
import { type CameraSample, CameraTrack } from "./cameraTrack.ts";

const sample = (at: number, x: number, shot = 0): CameraSample => ({
  at,
  shot,
  position: [x, 0, 0],
  quaternion: [0, 0, 0, 1],
  fovYDeg: 40,
});

Deno.test("a video frame gets the camera of its own time", () => {
  const track = new CameraTrack();
  assertEquals(track.sample(0), null);
  track.push(sample(10, 1));
  track.push(sample(20, 2));
  assertAlmostEquals(track.sample(15)!.position[0], 1.5);
  assertEquals(track.sample(5)!.position[0], 1, "before the first");
  assertEquals(track.sample(30)!.position[0], 2, "after the last");
});

Deno.test("nothing is blended across a cut", () => {
  const track = new CameraTrack();
  track.push(sample(10, 1, 0));
  track.push(sample(20, 100, 1));
  assertEquals(track.sample(19)!.position[0], 1);
  assertEquals(track.sample(20)!.position[0], 100);
});

Deno.test("a turn takes the short way", () => {
  const track = new CameraTrack();
  track.push(sample(0, 0));
  track.push({ ...sample(10, 0), quaternion: [0, 0, 0, -1] });
  assertAlmostEquals(Math.abs(track.sample(5)!.quaternion[3]), 1);
});

Deno.test("old samples are let go", () => {
  const track = new CameraTrack();
  for (let at = 0; at < 5000; at += 10) track.push(sample(at, at));
  assertEquals(track.sample(0)!.position[0] >= 3900, true);
  assertAlmostEquals(track.sample(4505)!.position[0], 4505);
});
