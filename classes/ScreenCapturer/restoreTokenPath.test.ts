import { assertEquals } from "@std/assert";
import {
  parsePortalAppIdFromCgroup,
  screencastRestoreTokenPath,
} from "./restoreTokenPath.ts";

Deno.test("parsePortalAppIdFromCgroup distinguishes SteamVR from lab/systemd services", () => {
  assertEquals(
    parsePortalAppIdFromCgroup(
      "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-steam@6dcf161677be4dfbb3cdd8a9cb38063e.service\n",
    ),
    "steam",
  );
  assertEquals(
    parsePortalAppIdFromCgroup(
      "0::/user.slice/user-1000.slice/user@1000.service/app.slice/petplay-steamvr.service\n",
    ),
    null,
  );
  assertEquals(
    parsePortalAppIdFromCgroup(
      "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.kde.konsole-12345.scope\n",
    ),
    "org.kde.konsole",
  );
  assertEquals(
    parsePortalAppIdFromCgroup(
      "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-gnome-firefox@autostart.service\n",
    ),
    "firefox",
  );
});

Deno.test("screencastRestoreTokenPath separates tokens by portal app_id", () => {
  assertEquals(
    screencastRestoreTokenPath({ configDirectory: "/cfg", portalAppId: null }),
    "/cfg/screencast-restore-token",
  );
  assertEquals(
    screencastRestoreTokenPath({ configDirectory: "/cfg", portalAppId: "steam" }),
    "/cfg/screencast-restore-token-steam",
  );
  assertEquals(
    screencastRestoreTokenPath({
      configDirectory: "/cfg",
      nestedPlasma: true,
      portalAppId: "steam",
    }),
    "/cfg/screencast-restore-token-plasma-steam",
  );
});
