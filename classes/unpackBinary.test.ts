import { assert, assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { unpackBinary } from "./unpackBinary.ts";

Deno.test("each build unpacks its own helper, and earlier ones are removed", () => {
  const tmp = Deno.makeTempDirSync({ prefix: "petplay-unpack-" });
  try {
    const source = join(tmp, "embedded");
    const dir = join(tmp, "out");
    Deno.mkdirSync(dir);
    // What releases before this one left behind, and files that are not ours.
    for (const old of ["petplay-media", "petplay-media.exe", "petplay-media.exe.12.new", "other"]) {
      Deno.writeTextFileSync(join(dir, old), "old");
    }
    Deno.writeTextFileSync(source, "first");
    const first = unpackBinary({ source, dir, name: "petplay-media", build: "aaaa" });
    assertEquals(Deno.readTextFileSync(first), "first");
    assertEquals(
      [...Deno.readDirSync(dir)].map((e) => join(dir, e.name)).sort(),
      [
        join(dir, "other"),
        first,
      ].sort(),
    );
    const { mtime } = Deno.statSync(first);
    assertEquals(unpackBinary({ source, dir, name: "petplay-media", build: "aaaa" }), first);
    assertEquals(Deno.statSync(first).mtime, mtime);

    Deno.writeTextFileSync(source, "other");
    const second = unpackBinary({ source, dir, name: "petplay-media", build: "bbbb" });
    assert(second !== first);
    assertEquals(Deno.readTextFileSync(second), "other");
    assertThrows(() => Deno.statSync(first), Deno.errors.NotFound);
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("a helper that cannot be unpacked is not tried again every second", () => {
  const tmp = Deno.makeTempDirSync({ prefix: "petplay-unpack-" });
  try {
    const source = join(tmp, "embedded");
    const dir = join(tmp, "out");
    Deno.writeTextFileSync(source, "helper");
    Deno.writeTextFileSync(dir, "a file where the folder should be");
    const options = { source, dir, name: "petplay-media", build: "aaaa" };
    const now = Date.now();
    assertThrows(() => unpackBinary(options, now));
    Deno.removeSync(dir);
    assertThrows(() => unpackBinary(options, now + 1_000));
    assertEquals(Deno.readTextFileSync(unpackBinary(options, now + 61_000)), "helper");
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("a file that could not be deleted then goes on a later start, without an update", () => {
  const tmp = Deno.makeTempDirSync({ prefix: "petplay-unpack-" });
  try {
    const source = join(tmp, "embedded");
    const dir = join(tmp, "out");
    Deno.writeTextFileSync(source, "helper");
    Deno.mkdirSync(dir);
    const current = join(dir, `petplay-media-cccc-6${Deno.build.os === "windows" ? ".exe" : ""}`);
    Deno.writeTextFileSync(current, "helper");
    Deno.writeTextFileSync(join(dir, "petplay-media.exe"), "old");
    assertEquals(unpackBinary({ source, dir, name: "petplay-media", build: "cccc" }), current);
    assertEquals([...Deno.readDirSync(dir)].map((e) => join(dir, e.name)), [current]);
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});
