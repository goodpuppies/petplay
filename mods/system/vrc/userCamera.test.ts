import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { besideView, hostPath, nextPhoto, photoInLog, UserCamera } from "./userCamera.ts";

const shot = {
  pose: { position: [1, 2, 3], rotationDeg: [10, 20, 0] },
  zoom: 60,
} as const;
let onSend: ((name: string, value: unknown) => void) | null = null;
const camera = (more: Record<string, unknown[]> = {}, path: string | null = "/p.png") => {
  const sent: [string, ...unknown[]][] = [];
  const state: Record<string, unknown[]> = {
    Mode: [1],
    Zoom: [45],
    Flying: [false],
    LocalPlayer: [true],
    LookAtMe: [false],
    SmoothMovement: [true],
    AutoLevelRoll: [false],
    ...more,
  };
  const io = {
    read: () => Promise.resolve(state),
    send: (name: string, args: unknown[]) => {
      const values = args.map((arg) => (arg as { value?: unknown })?.value ?? arg);
      sent.push([name, ...values]);
      onSend?.(name, values[0]);
    },
    nextPhoto: () => Promise.resolve(path),
  };
  return { sent, state, camera: new UserCamera(io, 0, 0) };
};
const take = (it: UserCamera) => it.take(shot as never);
const { position, rotationDeg } = besideView(shot.pose as never);
const beside = [...position, ...rotationDeg];

Deno.test("a photo from the pose, then beside the view, and everything else as it was", async () => {
  const { sent, camera: it } = camera();
  assertEquals(await take(it), { ok: true, path: "/p.png" });
  assertEquals(sent, [
    ["SmoothMovement", false],
    ["AutoLevelRoll", true],
    ["LocalPlayer", false],
    ["Zoom", 60],
    ["Flying", true],
    ["Pose", 1, 2, 3, 10, 20, 0],
    ["Capture", true],
    ["Pose", 1, 2, 3, 10, 20, 0],
    ["Pose", ...beside],
    ["Flying", false],
    ["Zoom", 45],
    ["SmoothMovement", true],
    ["AutoLevelRoll", false],
    ["LocalPlayer", true],
  ]);
});

Deno.test("a closed camera, or one in another mode, is left alone", async () => {
  for (const mode of [0, 2]) {
    const { sent, camera: it } = camera({ Mode: [mode] });
    assertEquals(await it.focus(), null);
    assertEquals((await take(it)).ok, false);
    assertEquals(sent, []);
  }
});

Deno.test("the camera leaves the view also when no photo came", async () => {
  const { sent, camera: it } = camera({ Zoom: ["NaN"] }, null);
  assertEquals(
    (await take(it)).ok,
    false,
  );
  assertEquals(sent.filter(([name]) => name === "Pose").at(-1), ["Pose", ...beside]);
  assertEquals(sent.filter(([name]) => name === "Zoom").at(-1), ["Zoom", 45], "VRChat's own");
});

Deno.test("the focus is set before the photo and stays, and an upright camera is turned", async () => {
  const { sent, camera: it } = camera({ OrientationIsLandscape: [false], Aperture: [4] });
  assertEquals(await it.focus(), { distance: 1.5, aperture: 4 });
  await it.take({ ...shot, focus: { distance: 3, aperture: 2 } } as never);
  const names = ["OrientationIsLandscape", "FocalDistance", "Aperture", "Capture"];
  assertEquals(sent.filter(([name]) => names.includes(name)), [
    ["OrientationIsLandscape", true],
    ["FocalDistance", 3],
    ["Aperture", 2],
    ["Capture", true],
    ["OrientationIsLandscape", false],
  ]);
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

Deno.test("beside the view is right of it, lower and ahead, whichever way it looks", () => {
  const near = (yaw: number) =>
    besideView({ position: [0, 2, 0], rotationDeg: [40, yaw, 10] }).position.map((n) =>
      Math.round(n * 100) / 100 + 0
    );
  assertEquals(near(0), [0.3, 1.7, 0.5]);
  assertEquals(near(90), [0.5, 1.7, -0.3]);
});

Deno.test("flying ends off, also when VRChat is slow to move the camera", async () => {
  const { sent, camera: it, state } = camera();
  // Off does nothing until VRChat has got to the last move, which turned flying on.
  let offs = 0;
  onSend = (name, on) => {
    if (name === "Flying" && on === false && ++offs >= 3) state.Flying = [false];
    if (name === "Pose") state.Flying = [true];
  };
  try {
    assertEquals((await take(it)).ok, true);
  } finally {
    onSend = null;
  }
  assertEquals(state.Flying, [false]);
  assertEquals(sent.filter(([name, on]) => name === "Flying" && on === false).length, 3);
});

Deno.test("the camera is free before the photo's file is there, and never flies after that", async () => {
  const { sent, state } = camera();
  const file = Promise.withResolvers<string | null>();
  const it = new UserCamera(
    {
      read: () => Promise.resolve(state),
      send: (name, args) => void sent.push([name, ...args]),
      nextPhoto: () => file.promise,
    },
    0,
    0,
  );
  const free = Promise.withResolvers<void>();
  const photo = it.take(shot as never, free.resolve);
  await free.promise;
  const before = sent.length;
  assertEquals(sent.filter(([name]) => name === "Flying").at(-1), ["Flying", false]);
  file.resolve("/p.png");
  assertEquals(await photo, { ok: true, path: "/p.png" });
  assertEquals(sent.length, before);
});
