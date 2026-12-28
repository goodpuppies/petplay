import { assertEquals } from "@std/assert";
import { AvatarGps, type GpsLook } from "./avatarGps.ts";

const LOADING: GpsLook = { position: false, listed: null };
const NONE: GpsLook = { position: false, listed: false };
const NO_FIX: GpsLook = { position: false, listed: true };
const FIX: GpsLook = { position: true, listed: true };

/** Looks every 2 s; returns what was told and when. */
function run(gps: AvatarGps, from: number, looks: GpsLook[]) {
  const told: [number, string][] = [];
  looks.forEach((look, i) => {
    const now = from + (i + 1) * 2_000;
    const answer = gps.look(now, look);
    if (answer) told.push([now, answer]);
  });
  return told;
}
const times = (n: number, look: GpsLook) => Array<GpsLook>(n).fill(look);

Deno.test("avatar GPS: nothing before VRChat is connected, then told once", () => {
  const gps = new AvatarGps();
  assertEquals(run(gps, 0, times(5, FIX)), []);
  gps.connected(0);
  assertEquals(run(gps, 0, times(5, FIX)), [[2_000, "works"]]);
  assertEquals(gps.looking, false);
});

Deno.test("avatar GPS: an avatar that is loading is not one without a GPS", () => {
  const gps = new AvatarGps();
  gps.connected(0);
  assertEquals(run(gps, 0, [...times(10, LOADING), NONE, NONE, FIX]), [[26_000, "works"]]);
  const without = new AvatarGps();
  without.connected(0);
  assertEquals(run(without, 0, times(20, NONE)), [[8_000, "missing"]]);
});

Deno.test("avatar GPS: one that sends nothing, and then does", () => {
  const gps = new AvatarGps();
  gps.connected(0);
  assertEquals(run(gps, 0, [...times(8, NO_FIX), FIX]), [[12_000, "silent"], [18_000, "works"]]);
});

Deno.test("avatar GPS: a new avatar is news only if the answer changes; a new connection always", () => {
  const gps = new AvatarGps();
  gps.connected(0);
  run(gps, 0, [FIX]);
  gps.avatarChanged(10_000);
  assertEquals(run(gps, 10_000, [FIX]), []);
  gps.avatarChanged(20_000);
  assertEquals(run(gps, 20_000, times(5, NONE)), [[28_000, "missing"]]);
  gps.avatarChanged(40_000);
  assertEquals(run(gps, 40_000, [FIX]), [[42_000, "works"]]);
  gps.disconnected();
  assertEquals(run(gps, 50_000, [FIX]), []);
  gps.connected(60_000);
  assertEquals(run(gps, 60_000, [FIX]), [[62_000, "works"]]);
});
