import { assert, assertEquals } from "@std/assert";
import { PostalService } from "../../submodules/stageforge/mod.ts";

Deno.test({
  name: "the OpenVR actor survives missing runtime libraries and keeps accepting init retries",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    // Never initialize the user's real runtime, even when SteamVR is live during development.
    Deno.env.set("PETPLAY_OPENVR_LIBRARY", "/nonexistent-petplay-openvr-library");
    const postal = new PostalService();
    PostalService.performanceLoggingActive = false;
    const actor = await postal.add("../../petplay/OpenVR.ts", import.meta.url);
    try {
      const first = await postal.PostMessage(
        { target: actor, type: "TRYINIT", payload: null },
        true,
      ) as { ready: boolean; initAttempts: number; initError: string | null };
      const second = await postal.PostMessage(
        { target: actor, type: "TRYINIT", payload: null },
        true,
      ) as typeof first;
      assertEquals(first.ready, false);
      assertEquals(second.ready, false);
      assert(second.initAttempts > first.initAttempts);
      assert(second.initError != null);
    } finally {
      await postal.shutdown(actor, { bestEffort: true });
    }
  },
});
