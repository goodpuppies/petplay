import { assertEquals } from "@std/assert";
import { ANDROID_ASSET, androidUpdate } from "./androidUpdate.ts";
import type { GitHubRelease } from "./updater.ts";

const release = (tag: string, assets = [ANDROID_ASSET, "SHA256SUMS"]): GitHubRelease => ({
  tag_name: tag,
  html_url: "",
  prerelease: true,
  assets: assets.map((name) => ({ name, browser_download_url: "", size: 1 })),
});

Deno.test("android updates: the newest complete android release, and no desktop ones", () => {
  const releases = [
    release("v0.9.0"),
    release("android-v0.1.10"),
    release("android-v0.1.9"),
    release("android-v0.2.0", [ANDROID_ASSET]),
    release("build-main-123"),
  ];
  assertEquals(androidUpdate("0.1.0", releases)?.tag, "android-v0.1.10");
  assertEquals(androidUpdate("0.1.10", releases), null);
  assertEquals(androidUpdate("0.3.0", releases), null);
});
