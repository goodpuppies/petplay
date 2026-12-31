/**
 * Takes a photo with VRChat's own camera from a given place, and then puts it beside the view, as
 * VRChat does not tell where it was (`/usercamera/Pose` reads as zeros). VRChat lets
 * other programs control its camera only while the user has it open, and has no way to open it.
 */
import { join } from "@std/path";
import type { VrcWorldCameraPose } from "../../../classes/vrcCameraCalibration.ts";
import type { OscOutboundArg } from "../../../classes/oscQuery/osc.ts";
import { vrchatDataDir } from "../../../classes/vrchatDepth/vrchatScale.ts";
import { wait } from "../../../classes/utils.ts";

export type CameraFocus = {
  /** `/usercamera/FocalDistance`, in metres. */
  distance: number;
  /** `/usercamera/Aperture`, an f-number. */
  aperture: number;
};
export type UserCameraShot = {
  /** The photo is level, whatever its roll. */
  pose: VrcWorldCameraPose;
  /** `/usercamera/Zoom`: a focal length in mm. */
  zoom: number;
  /** VRChat uses it while the camera's focus is on Manual, which programs cannot set. It stays. */
  focus?: CameraFocus;
};
export type UserCameraPhoto = { ok: true; path: string } | { ok: false; error: string };

export type UserCameraIo = {
  /** What VRChat says about its camera, by name; null when it does not answer. */
  read: () => Promise<Record<string, unknown[]> | null>;
  send: (name: string, args: OscOutboundArg[]) => void;
  /** Resolves with the photo's file once it is complete, or null. Called before the photo. */
  nextPhoto: () => Promise<string | null>;
};

const PHOTO = 1;
/** VRChat's own values, which it reports as NaN until they were changed once. */
const DEFAULTS = { Zoom: 45, FocalDistance: 1.5, Aperture: 15 };
/** VRChat moves the camera and draws from there. */
const SETTLE_MS = 350;
/**
 * The camera stays this long after it was told to take the photo: VRChat took up to about 230 ms
 * (its photos' names have the time). The file comes a second later, without the camera's help.
 */
const SHUTTER_MS = 400;
/** The pose is sent this often meanwhile: once was not enough for a camera that a hand had moved. */
const REPEAT_MS = 30;
/** Flying is turned off at most this often after a photo. */
const STOP_TRIES = 8;
/** Where the camera is left, from where the photo was taken, in metres: right, up and ahead. */
const BESIDE = [0.3, -0.3, 0.5] as const;
/**
 * During the photo. The others would turn or move the camera away from the pose, or put the user in
 * front of it. VRChat ignores the pose's roll: the camera keeps its own, unless it is levelled.
 */
const DURING: Record<string, boolean> = {
  LookAtMe: false,
  SmoothMovement: false,
  AutoLevelRoll: true,
  AutoLevelPitch: false,
  LocalPlayer: false,
};

const float = (value: number): OscOutboundArg => ({ type: "f", value });
const floats = ({ position, rotationDeg }: VrcWorldCameraPose) =>
  [...position, ...rotationDeg].map(float);

/** Out of the view, looking the same way and level. */
export function besideView({ position, rotationDeg }: VrcWorldCameraPose): VrcWorldCameraPose {
  const yaw = rotationDeg[1] * Math.PI / 180;
  const [x, y, z] = position, [right, up, ahead] = BESIDE;
  const sin = Math.sin(yaw), cos = Math.cos(yaw);
  return {
    position: [x + right * cos + ahead * sin, y + up, z - right * sin + ahead * cos],
    rotationDeg: [0, rotationDeg[1], 0],
  };
}

function setting(read: Record<string, unknown[]>, name: keyof typeof DEFAULTS): number {
  const value = read[name]?.[0];
  return typeof value === "number" && Number.isFinite(value) ? value : DEFAULTS[name];
}

export class UserCamera {
  private busy = false;
  constructor(
    private io: UserCameraIo,
    private settleMs = SETTLE_MS,
    private shutterMs = SHUTTER_MS,
  ) {}

  /** Null while the camera is not open for photos. */
  async focus(): Promise<CameraFocus | null> {
    const now = await this.io.read().catch(() => null);
    if (now?.Mode?.[0] !== PHOTO) return null;
    return { distance: setting(now, "FocalDistance"), aperture: setting(now, "Aperture") };
  }

  /** Keeps the camera at a place for a while. */
  private async hold(pose: VrcWorldCameraPose, ms: number): Promise<void> {
    const until = performance.now() + ms;
    do {
      this.io.send("Pose", floats(pose));
      await wait(Math.min(REPEAT_MS, ms));
    } while (performance.now() < until);
  }

  /**
   * Moving the camera turns flying on, and the sticks then fly it instead of walking. VRChat can get
   * to the last move after this, when it draws slowly, so it is asked whether it worked.
   */
  private async stopFlying(): Promise<void> {
    for (let i = 0; i < STOP_TRIES; i++) {
      await wait(this.settleMs / 3);
      this.io.send("Flying", [false]);
      await wait(this.settleMs / 3);
      const now = await this.io.read().catch(() => null);
      if (now?.Flying?.[0] !== true) return;
    }
  }

  /**
   * While the camera flies, the sticks move it instead of the user: `onFree` runs once that is over,
   * before the photo's file is there, and also when there is no photo.
   */
  async take(
    { pose, zoom, focus }: UserCameraShot,
    onFree: () => void = () => {},
  ): Promise<UserCameraPhoto> {
    if (this.busy) return { ok: false, error: "the last photo is not done yet" };
    this.busy = true;
    try {
      const { io } = this;
      const before = await io.read().catch(() => null);
      if (before?.Mode?.[0] !== PHOTO) return { ok: false, error: "VRChat's camera is not open" };
      // One that was held upright would take an upright photo.
      const upright = before.OrientationIsLandscape?.[0] === false;
      let photo: Promise<string | null>;
      const changed = Object.entries(DURING).filter(([name, on]) => before[name]?.[0] === !on);
      try {
        for (const [name, on] of changed) io.send(name, [on]);
        if (upright) io.send("OrientationIsLandscape", [true]);
        io.send("Zoom", [float(zoom)]);
        if (focus) {
          io.send("FocalDistance", [float(focus.distance)]);
          io.send("Aperture", [float(focus.aperture)]);
        }
        io.send("Flying", [true]);
        await this.hold(pose, this.settleMs);
        photo = io.nextPhoto();
        io.send("Capture", [true]);
        await this.hold(pose, this.shutterMs);
      } finally {
        await this.hold(besideView(pose), this.settleMs / 3);
        await this.stopFlying();
        io.send("Zoom", [float(setting(before, "Zoom"))]);
        if (upright) io.send("OrientationIsLandscape", [false]);
        for (const [name, on] of changed) io.send(name, [!on]);
        onFree();
      }
      const path = await photo;
      return path ? { ok: true, path } : { ok: false, error: "VRChat took no photo" };
    } finally {
      this.busy = false;
    }
  }
}

/** `/usercamera` from VRChat's OSCQuery server. */
export async function readUserCamera(port: number): Promise<Record<string, unknown[]> | null> {
  const response = await fetch(`http://127.0.0.1:${port}/usercamera`, {
    signal: AbortSignal.timeout(1_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const { CONTENTS } = await response.json() as {
    CONTENTS?: Record<string, { VALUE?: unknown[] }>;
  };
  return Object.fromEntries(
    Object.entries(CONTENTS ?? {}).map(([name, { VALUE }]) => [name, VALUE ?? []]),
  );
}

/** The last photo that a part of VRChat's log names, as VRChat writes the path. */
export function photoInLog(text: string): string | null {
  return [...text.matchAll(/[A-Za-z]:[\\/][^\r\n"<>|]*?VRChat_[^\r\n"<>|\\/]*?\.png/g)].at(-1)
    ?.[0] ??
    null;
}

/** Where a path of VRChat's is for PetPlay: on Linux inside Proton's prefix. */
export function hostPath(path: string, dataDir: string, os = Deno.build.os): string {
  if (os === "windows") return path;
  const rest = path.slice(2).replaceAll("\\", "/");
  if (/^z:/i.test(path)) return rest;
  const prefix = dataDir.slice(0, dataDir.indexOf("/drive_c/"));
  return /^c:/i.test(path)
    ? `${prefix}/drive_c${rest}`
    : `${prefix}/dosdevices/${path.slice(0, 2).toLowerCase()}${rest}`;
}

const PHOTO_TIMEOUT_MS = 8_000;
/** The end of every PNG file. */
const PNG_END = [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];

async function isComplete(path: string): Promise<boolean> {
  try {
    using file = await Deno.open(path);
    const { size } = await file.stat();
    if (size < 100) return false;
    await file.seek(size - PNG_END.length, Deno.SeekMode.Start);
    const end = new Uint8Array(PNG_END.length);
    return await file.read(end) === end.length && end.every((byte, i) => byte === PNG_END[i]);
  } catch {
    return false;
  }
}

/** The next photo that VRChat writes to its log from now on. */
export async function nextPhoto(
  dataDir = vrchatDataDir(),
  timeoutMs = PHOTO_TIMEOUT_MS,
): Promise<string | null> {
  if (!dataDir) return null;
  const deadline = Date.now() + timeoutMs;
  const name = [...Deno.readDirSync(dataDir)].map((entry) => entry.name)
    .filter((entry) => entry.startsWith("output_log_")).sort().at(-1);
  if (!name) return null;
  using file = Deno.openSync(join(dataDir, name));
  file.seekSync(0, Deno.SeekMode.End);
  const decoder = new TextDecoder();
  const buffer = new Uint8Array(64 * 1024);
  let text = "";
  let path: string | null = null;
  while (Date.now() < deadline) {
    if (!path) {
      for (let read = file.readSync(buffer); read; read = file.readSync(buffer)) {
        text = (text + decoder.decode(buffer.subarray(0, read), { stream: true })).slice(
          -buffer.length,
        );
      }
      const found = photoInLog(text);
      if (found) path = hostPath(found, dataDir);
    }
    if (path && await isComplete(path)) return path;
    await wait(20);
  }
  return null;
}
