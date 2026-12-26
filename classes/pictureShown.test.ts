import { assertEquals } from "@std/assert";
import { rendererShows } from "./pictureShown.ts";

Deno.test("the picture shows once this renderer has published with a headset connected", () => {
  const status = { id: "r2", running: true, publishedFrames: 5 };
  assertEquals(rendererShows("r2", status), true);
  assertEquals(rendererShows("r2", { ...status, session: { runtime: "WiVRn" } }), true);
  assertEquals(rendererShows("r2", null), false);
  assertEquals(rendererShows("r2", { ...status, publishedFrames: 0 }), false);
  assertEquals(rendererShows("r2", { ...status, session: null }), false, "headset gone");
  assertEquals(rendererShows("r2", { ...status, id: "r1" }), false, "the one before");
});
