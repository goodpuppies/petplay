import { assertEquals } from "@std/assert";
import { resolveFeatureFlags } from "./featureFlags.ts";

Deno.test("feature flags: all on in a checkout", () => {
  const flags = resolveFeatureFlags({ args: [], release: false });
  assertEquals(Object.values(flags).every(Boolean), true);
});

Deno.test("feature flags: all off in release builds", () => {
  const flags = resolveFeatureFlags({ args: [], release: true });
  assertEquals(Object.values(flags).some(Boolean), false);
});

Deno.test("feature flags: a release build turns on one flag by its argument", () => {
  const flags = resolveFeatureFlags({ args: ["--dev-camera"], release: true });
  assertEquals(flags.camera, true);
  assertEquals(flags.handTracking, false);
});

Deno.test("feature flags: --dev-allflags turns every flag on in a release build", () => {
  const flags = resolveFeatureFlags({ args: ["--dev-allflags"], release: true });
  assertEquals(Object.values(flags).every(Boolean), true);
});

Deno.test("feature flags: --dev-noflags shows the release view, single flags still win", () => {
  const flags = resolveFeatureFlags({
    args: ["--dev-noflags", "--dev-handtrack"],
    release: false,
  });
  assertEquals(flags.camera, false);
  assertEquals(flags.handTracking, true);
});
