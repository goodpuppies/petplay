import { assertEquals } from "@std/assert";
import { FrameDropRecorder } from "./frameDropRecorder.ts";

Deno.test("FrameDropRecorder ignores healthy frames and records drops with cause classification", () => {
  let heap = 50 * 1024 * 1024;
  let contextCalls = 0;
  const recorder = new FrameDropRecorder({
    capacity: 8,
    readHeap: () => heap,
    readContext: () => {
      contextCalls++;
      return { windowLayerVisible: true, toolEditMode: false, activeSprings: 2 };
    },
  });

  const budget = 1000 / 90; // 11.11 ms
  // 100 healthy frames — zero context calls, zero drops.
  for (let i = 0; i < 100; i++) {
    const dropped = recorder.recordFrame(i, 11.2, 1.1, budget, 1000 + i * 11);
    assertEquals(dropped, false);
  }
  assertEquals(contextCalls, 0);
  assertEquals(recorder.summary(10, 2200).dropsTotal, 0);

  // 1. Slow r3f update drop
  assertEquals(recorder.recordFrame(101, 22.0, 12.5, budget, 3000), true);
  // 2. Event-loop / React commit stall (r3f fast, long gap)
  assertEquals(recorder.recordFrame(102, 28.0, 1.2, budget, 3100), true);
  // 3. GC pause (heap drops by 4 MB across the stall)
  heap -= 4 * 1024 * 1024;
  assertEquals(recorder.recordFrame(103, 25.0, 1.5, budget, 3200), true);

  assertEquals(contextCalls, 3);
  const snap = recorder.summary(10, 4000);
  assertEquals(snap.dropsTotal, 3);
  assertEquals(snap.dropsLast60s, 3);
  assertEquals(snap.byCause["slow-r3f-update"], 1);
  assertEquals(snap.byCause["event-loop-or-commit-stall"], 1);
  assertEquals(snap.byCause["gc-likely"], 1);
  // Newest first
  assertEquals(snap.recent[0].cause, "gc-likely");
  assertEquals(snap.recent[1].cause, "event-loop-or-commit-stall");
  assertEquals(snap.recent[2].cause, "slow-r3f-update");
});

Deno.test("FrameDropRecorder wraps ring buffer and ages out dropsLast60s", () => {
  const recorder = new FrameDropRecorder({ capacity: 4, readHeap: () => null });
  const budget = 1000 / 90;
  // 6 drops at t = 10s..15s (overflows capacity 4)
  for (let i = 0; i < 6; i++) {
    recorder.recordFrame(i, 30, 2, budget, 10_000 + i * 1000);
  }
  const at20s = recorder.summary(10, 20_000);
  assertEquals(at20s.dropsTotal, 6);
  assertEquals(at20s.recent.length, 4);
  assertEquals(at20s.recent[0].seq, 6);
  assertEquals(at20s.dropsLast60s, 4);

  // At t = 80s all 4 buffered events are older than 60s
  const at80s = recorder.summary(10, 80_000);
  assertEquals(at80s.dropsLast60s, 0);
});
