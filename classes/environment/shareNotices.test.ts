import { assertEquals } from "@std/assert";
import { shareNotice } from "./shareNotices.ts";
import type { WorkspaceOutput } from "./workspaceDisplays.ts";

Deno.test("a shared screen without a place in the world is announced as a feed", () => {
  const output: WorkspaceOutput = {
    id: "household:Lottie:0",
    name: "Lottie1",
    priority: -1,
    logicalX: 0,
    logicalY: 0,
    logicalWidth: 1920,
    logicalHeight: 1080,
    crop: { x: 0, y: 0, width: 1, height: 1 },
    household: { desktop: "Lottie:0", provider: "householdDesktops@a", peer: "Lottie" },
  };
  const feed = "Lottie is sharing a screen: pick it as a display's feed";
  const pose = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], updatedAt: 0 };
  const placed = { ...output, worldPose: pose } as WorkspaceOutput;
  assertEquals(shareNotice(placed, true), "Lottie is sharing a screen");
  assertEquals(shareNotice(placed, false), feed);
  assertEquals(shareNotice(output, true), feed);
  const own = { desktop: "cachyos", provider: "householdDesktops@a" };
  assertEquals(shareNotice({ ...output, household: own }, true), null);
});
