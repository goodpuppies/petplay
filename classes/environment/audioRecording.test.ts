import { assertAlmostEquals, assertEquals } from "@std/assert";
import { mixRecording, type RecordedSound } from "./audioRecording.ts";

const sound = (fields: Partial<RecordedSound>): RecordedSound => ({
  at: 1000,
  stoppedAt: null,
  samples: new Float32Array(11).fill(1),
  volume: 1,
  pan: 0.5,
  rate: 1,
  ...fields,
});
const left = (mix: Float32Array) => [...mix].filter((_, i) => i % 2 === 0);

Deno.test("recorded sounds land at their time, on their side, as long as they played", () => {
  // At 1000 samples a second a sample is a millisecond.
  const mix = mixRecording([sound({ at: 1020 })], 1000, 0.05, 1000);
  assertEquals(mix.length, 100);
  assertEquals(left(mix).findIndex((s) => s !== 0), 20);
  assertEquals(left(mix).filter((s) => s !== 0).length, 10);
  assertAlmostEquals(mix[40]!, 0.6875, 1e-6);

  const right = mixRecording([sound({ pan: 1 })], 1000, 0.05, 1000);
  assertEquals([right[0], right[1]], [0, 1]);

  const played = (fields: Partial<RecordedSound>) =>
    left(mixRecording([sound(fields)], 1000, 0.05, 1000)).filter((s) => s !== 0).length;
  assertEquals(played({ stoppedAt: 1004 }), 4);
  assertEquals(played({ rate: 2 }), 5);
  assertEquals(played({ at: 995 }), 5, "started before the video");
  assertEquals(played({ at: 1045 }), 5, "cut off by its end");
});
