import { assertEquals } from "@std/assert";
import { resolveFeatureFlags } from "./featureFlags.ts";

Deno.test("feature flags: all on in development", () => {
  const flags = resolveFeatureFlags({ args: [], production: false });
  assertEquals(Object.values(flags).every(Boolean), true);
});

Deno.test("feature flags: all off in release builds", () => {
  const flags = resolveFeatureFlags({ args: [], production: true });
  assertEquals(Object.values(flags).some(Boolean), false);
});

Deno.test("feature flags: a release build turns on one flag by its argument", () => {
  const flags = resolveFeatureFlags({ args: ["--dev-camera"], production: true });
  assertEquals(flags.camera, true);
  assertEquals(flags.handTracking, false);
});

Deno.test("feature flags: --dev-allflags turns every flag on in a release build", () => {
  const flags = resolveFeatureFlags({ args: ["--dev-allflags"], production: true });
  assertEquals(Object.values(flags).every(Boolean), true);
});

Deno.test("feature flags: --dev-noflags shows the release view, single flags still win", () => {
  const flags = resolveFeatureFlags({
    args: ["--dev-noflags", "--dev-handtrack"],
    production: false,
  });
  assertEquals(flags.camera, false);
  assertEquals(flags.handTracking, true);
});
