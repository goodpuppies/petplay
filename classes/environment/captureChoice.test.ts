import { assertEquals } from "@std/assert";
import { capturedOutputs, captureChoiceOf } from "./captureChoice.ts";
import { resolveDisplayFeedProvider } from "./remoteDisplayFeeds.ts";
import { workspaceOutputsFromKscreen } from "./workspaceDisplays.ts";

const display = (id: number, name: string, x: number, width = 1920, height = 1080) => ({
  id,
  name,
  enabled: true,
  connected: true,
  priority: 10 - id,
  pos: { x, y: 0 },
  size: { width, height },
  scale: 1,
  rotation: 1,
});
/** Two alike side by side. */
const twins = workspaceOutputsFromKscreen({
  outputs: [display(1, "DP-1", 0), display(2, "DP-2", 1920)],
});
const single = workspaceOutputsFromKscreen({ outputs: [display(1, "DP-1", 0)] });

Deno.test("KDE's full workspace has only a size", () => {
  assertEquals(captureChoiceOf({ size: [3840, 1080], sourceType: 1 }, twins), {});
});

Deno.test("one display is told from its twin by name or position", () => {
  const picked = { size: [1920, 1080] as [number, number], sourceType: 1 };
  assertEquals(captureChoiceOf({ ...picked, name: "DP-2" }, twins), { display: "2" });
  assertEquals(captureChoiceOf({ ...picked, position: [1920, 0] }, twins), { display: "2" });
  assertEquals(captureChoiceOf({ ...picked, position: [0, 0] }, single), { display: "1" });
});

Deno.test("a fractional scale may round the size", () => {
  const outputs = workspaceOutputsFromKscreen({
    outputs: [{ ...display(1, "DP-1", 0, 2560, 1440), scale: 1.35 }, display(2, "DP-2", 1896)],
  });
  assertEquals(
    captureChoiceOf({ position: [0, 0], size: [1896, 1067], sourceType: 1 }, outputs),
    { display: "1" },
  );
});

Deno.test("windows and regions are refused", () => {
  assertEquals(captureChoiceOf({ sourceType: 2 }, twins), null);
  assertEquals(captureChoiceOf({ sourceType: 2, size: [1920, 1080] }, []), null);
  assertEquals(captureChoiceOf({ size: [800, 600], sourceType: 1 }, twins), null);
  assertEquals(captureChoiceOf({ size: [800, 600], sourceType: 1 }, single), null);
});

Deno.test("a portal that says little is taken as before", () => {
  assertEquals(captureChoiceOf({}, twins), {});
  assertEquals(captureChoiceOf({ size: [2560, 1440], sourceType: 1 }, []), { size: [2560, 1440] });
});

Deno.test("one captured display fills its own, and the mouse stays on it", () => {
  const [first, second] = capturedOutputs(twins, { display: "2" });
  assertEquals(first.notCaptured, true);
  assertEquals(resolveDisplayFeedProvider(first, "host"), { actor: null, acceptsMouse: false });
  assertEquals(second.crop, { x: 0, y: 0, width: 1, height: 1 });
  assertEquals(second.desktopRegion, { x: 0.5, y: 0, width: 0.5, height: 1 });
  assertEquals(resolveDisplayFeedProvider(second, "host"), { actor: "host", acceptsMouse: true });
});

Deno.test("the full workspace and an unplugged display change nothing", () => {
  assertEquals(capturedOutputs(twins, {}), twins);
  assertEquals(capturedOutputs(twins, { display: "9" }), twins);
});

Deno.test("the picture's size shapes a display nothing else is known about", () => {
  const [output] = capturedOutputs(single, { size: [2560, 1440] });
  assertEquals([output.logicalWidth, output.logicalHeight], [2560, 1440]);
});
