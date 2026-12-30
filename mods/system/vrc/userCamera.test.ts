import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { hostPath, nextPhoto, photoInLog, UserCamera } from "./userCamera.ts";

const shot = {
  pose: { position: [1, 2, 3], rotationDeg: [10, 20, 0] },
  zoom: 60,
} as const;
const camera = (more: Record<string, unknown[]> = {}, path: string | null = "/p.png") => {
  const sent: [string, ...unknown[]][] = [];
  const state: Record<string, unknown[]> = {
    Mode: [1],
    Pose: [5, 6, 7, 0, 90, 0],
    Zoom: [45],
    Flying: [false],
    LocalPlayer: [true],
    LookAtMe: [false],
    SmoothMovement: [true],
    ...more,
  };
  const io = {
    read: () => Promise.resolve(state),
    send: (name: string, args: unknown[]) =>
      void sent.push([name, ...args.map((arg) => (arg as { value?: unknown })?.value ?? arg)]),
    nextPhoto: () => Promise.resolve(path),
  };
  return { sent, camera: new UserCamera(io, 0) };
};
const take = (it: UserCamera, last: typeof shot.pose | null = null) =>
  it.take(shot as never, last as never);

Deno.test("a photo from the pose, and then everything as it was", async () => {
  const { sent, camera: it } = camera();
  assertEquals(await take(it), { ok: true, path: "/p.png" });
  assertEquals(sent, [
    ["SmoothMovement", false],
    ["LocalPlayer", false],
    ["Zoom", 60],
    ["Pose", 1, 2, 3, 10, 20, 0],
    ["Capture", true],
    ["Pose", 5, 6, 7, 0, 90, 0],
    ["Flying", false],
    ["Zoom", 45],
    ["SmoothMovement", true],
    ["LocalPlayer", true],
  ]);
});

Deno.test("a closed camera, or one in another mode, is left alone", async () => {
  for (const mode of [0, 2]) {
    const { sent, camera: it } = camera({ Mode: [mode] });
    assertEquals(await it.ready(), false);
    assertEquals((await take(it)).ok, false);
    assertEquals(sent, []);
  }
});

Deno.test("the camera goes back also when no photo came, by the last pose if VRChat has none", async () => {
  const { sent, camera: it } = camera({ Pose: [0, 0, 0, 0, 0, 0], Zoom: ["NaN"] }, null);
  assertEquals(
    (await take(it, { position: [9, 9, 9], rotationDeg: [1, 1, 1] } as never)).ok,
    false,
  );
  assertEquals(sent.filter(([name]) => name === "Pose").at(-1), ["Pose", 9, 9, 9, 1, 1, 1]);
  assertEquals(
    sent.filter(([name]) => name === "Zoom").length,
    1,
    "an unknown zoom is not put back",
  );
});

Deno.test("the photo's file is found from the log", async () => {
  const line = "2026.12.30 Log - [VRC Camera] Took screenshot to: " +
    "C:\\users\\steamuser\\Pictures\\VRChat\\2026-12\\VRChat_2026-12-30_1920x1080.png\n";
  const inside = "users/steamuser/Pictures/VRChat/2026-12/VRChat_2026-12-30_1920x1080.png";
  assertEquals(
    hostPath(photoInLog(line)!, "/x/pfx/drive_c/a", "linux"),
    `/x/pfx/drive_c/${inside}`,
  );
  assertEquals(hostPath("Z:\\mnt\\a.png", "/x/pfx/drive_c/a", "linux"), "/mnt/a.png");
  assertEquals(photoInLog("Loading C:\\Program Files\\other.png"), null);
  if (Deno.build.os === "windows") return;

  const dir = await Deno.makeTempDir();
  try {
    const data = `${dir}/drive_c/data`;
    const path = `${dir}/drive_c/${inside}`;
    await Deno.mkdir(data, { recursive: true });
    await Deno.mkdir(join(path, ".."), { recursive: true });
    const log = `${data}/output_log_1.txt`;
    await Deno.writeTextFile(log, line);
    const old = await nextPhoto(data, 60);
    assertEquals(old, null, "a photo from before does not count");
    const found = nextPhoto(data, 2000);
    await Deno.writeTextFile(log, line, { append: true });
    const end = [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
    await Deno.writeFile(path, new Uint8Array(200));
    await new Promise((done) => setTimeout(done, 60));
    await Deno.writeFile(path, new Uint8Array([...new Uint8Array(200), ...end]));
    assertEquals(await found, path);
    assertEquals((await Deno.stat(path)).size, 208, "not before it was complete");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
