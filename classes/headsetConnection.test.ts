import { assertEquals } from "@std/assert";
import { isWirelessHeadset } from "./headsetConnection.ts";

Deno.test("a streamed headset is wireless; a wired or lighthouse one is not", () => {
  const wireless = (trackingSystem: string | null, deviceIsWireless: boolean) =>
    isWirelessHeadset({ trackingSystem, deviceIsWireless });
  assertEquals(wireless("oculus", true), true); // Quest 3 over Steam Link
  assertEquals(wireless("oculus", false), false);
  assertEquals(wireless("lighthouse", false), false);
  assertEquals(wireless("lighthouse", true), false); // Vive wireless adapter
});
