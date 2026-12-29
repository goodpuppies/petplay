import { assertEquals } from "@std/assert";
import { DesktopFrameShmReader, DesktopFrameShmWriter } from "./desktopFrameShm.ts";

Deno.test({
  name: "a desktop larger than two 4K displays gets through, and an old picture does not",
  ignore: Deno.build.os !== "linux",
  fn: async () => {
    const path = await Deno.makeTempFile({ dir: "/dev/shm", prefix: "petplay-test-" });
    const writer = new DesktopFrameShmWriter(path);
    const reader = new DesktopFrameShmReader(path);
    try {
      writer.reset();
      // A reader opens the file at most every 500 ms, counted from the process's start.
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, 600 - performance.now())));
      assertEquals(reader.pollFrame(), null);
      // 5120x2520 (PP-FA5ZAB): 49 MiB.
      const [width, height] = [5120, 2520];
      const pixels = new Uint8Array(width * height * 4);
      pixels[pixels.length - 1] = 7;
      for (let i = 0; i < 2; i++) {
        assertEquals(writer.writeFrame(pixels, width, height), true);
        const frame = reader.pollFrame();
        assertEquals([frame?.width, frame?.height], [width, height]);
        assertEquals(frame?.pixels.at(-1), 7);
      }
      const nextRun = new DesktopFrameShmWriter(path);
      nextRun.reset();
      const nextReader = new DesktopFrameShmReader(path);
      assertEquals(nextReader.pollFrame(), null);
      nextRun.close();
      nextReader.close();
    } finally {
      writer.close();
      reader.close();
      await Deno.remove(path);
    }
  },
});

Deno.test({
  name: "a single look at the desktop is no steady reader, and still gets its frame",
  ignore: Deno.build.os !== "linux",
  fn: () => {
    const path = Deno.makeTempFileSync({ dir: "/dev/shm" });
    const writer = new DesktopFrameShmWriter(path);
    const reader = new DesktopFrameShmReader(path);
    try {
      writer.reset();
      const pixels = new Uint8Array([1, 2, 3, 4]);
      assertEquals(writer.writeFrame(pixels, 1, 1), false);
      assertEquals(writer.writeFrame(pixels, 1, 1, true), true);
      assertEquals([...reader.pollFrame(false)!.pixels], [1, 2, 3, 4]);
      assertEquals(writer.consumerActive(), false);
      writer.expectReader();
      assertEquals(writer.writeFrame(pixels, 1, 1), true);
    } finally {
      reader.close();
      writer.close();
      Deno.removeSync(path);
    }
  },
});
