/** Photos that VRChat's own camera takes of what is in the frame, while the user has it open. */
import * as THREE from "three";
import { cameraPoseFromWorld } from "@petplay/classes/vrchatDepth/flyCamera.ts";
import type { VrcWorldCameraPose } from "@petplay/classes/vrcCameraCalibration.ts";
import type { Focus } from "./focus.ts";
import type { HandsView } from "./frame.ts";
import type { Pixels } from "./pictures.ts";

/** The camera's place in VRChat's world, and what of its photo was in the frame. */
export type VrchatShot = {
  pose: VrcWorldCameraPose;
  /** A focal length in mm. */
  zoom: number;
  /** Half the frame's size, a metre away. */
  halfWidth: number;
  halfHeight: number;
  /** How far the frame is turned to the left in the photo, which is always level, in radians. */
  roll: number;
  /** Left as it is in VRChat without one. */
  focus?: Focus;
};

/** Of the camera's sensor, in mm (`markdown/vrchat-depth/README.md`: 84.7 degrees at 20 mm). */
const SENSOR_HEIGHT = 36.45;
const ZOOM = { least: 20, most: 150 };
/** VRChat's photos are this wide for their height. */
const ASPECT = 16 / 9;

/** Half the height that a photo shows, a metre away. */
const halfHeightAt = (zoom: number) => SENSOR_HEIGHT / 2 / zoom;

/** The focal length that has the whole frame in the photo, in mm. */
export function zoomFor(
  { halfWidth, halfHeight }: Omit<HandsView, "quaternion">,
  roll = 0,
): number {
  const cos = Math.abs(Math.cos(roll)), sin = Math.abs(Math.sin(roll));
  const needed = Math.max(
    halfWidth * sin + halfHeight * cos,
    (halfWidth * cos + halfHeight * sin) / ASPECT,
  );
  return Math.min(ZOOM.most, Math.max(ZOOM.least, SENSOR_HEIGHT / 2 / needed));
}

/** `world` is VRChat's world in the scene, with its scale; `eye` is where the frame is seen from. */
export function vrchatShot(
  world: THREE.Matrix4,
  eye: THREE.Vector3,
  view: HandsView,
): VrchatShot {
  const { quaternion, halfWidth, halfHeight } = view;
  const turned = new THREE.Quaternion();
  world.decompose(new THREE.Vector3(), turned, new THREE.Vector3());
  const position = eye.clone().applyMatrix4(world.clone().invert());
  const pose = cameraPoseFromWorld({
    position: position.toArray(),
    quaternion: turned.invert().multiply(quaternion).toArray() as [number, number, number, number],
  });
  const roll = THREE.MathUtils.degToRad(pose.rotationDeg[2]);
  return { pose, roll, zoom: zoomFor(view, roll), halfWidth, halfHeight };
}

/** Frames turned less than this are taken as level, which keeps every pixel as it was. */
const LEVEL = Math.PI / 1800;

/** What was in the frame, from the middle of the photo. */
export function cropToFrame(
  { data, width, height }: Pixels,
  { zoom, halfWidth, halfHeight, roll }: Omit<VrchatShot, "pose" | "focus">,
): Pixels {
  const pixels = height / 2 / halfHeightAt(zoom);
  const side = (half: number, all: number) =>
    Math.min(all, Math.max(1, Math.round(2 * half * pixels)));
  const w = side(halfWidth, width), h = side(halfHeight, height);
  const cos = Math.cos(roll), sin = Math.sin(roll);
  if (Math.hypot(cos - 1, sin) > LEVEL) {
    return { data: turnedCrop({ data, width, height }, w, h, cos, sin), width: w, height: h };
  }
  if (w === width && h === height) return { data, width, height };
  const left = (width - w) >> 1, top = (height - h) >> 1;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const from = ((top + y) * width + left) * 4;
    out.set(data.subarray(from, from + w * 4), y * w * 4);
  }
  return { data: out, width: w, height: h };
}

/** The middle of a picture, `w` by `h`, turned to the left; each pixel mixed from the four around it. */
function turnedCrop(
  { data, width, height }: Pixels,
  w: number,
  h: number,
  cos: number,
  sin: number,
): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  for (let y = 0, to = 0; y < h; y++) {
    const up = (h - 1) / 2 - y;
    for (let x = 0; x < w; x++, to += 4) {
      const right = x - (w - 1) / 2;
      const px = Math.min(width - 1, Math.max(0, (width - 1) / 2 + right * cos - up * sin));
      const py = Math.min(height - 1, Math.max(0, (height - 1) / 2 - right * sin - up * cos));
      const x0 = Math.floor(px), y0 = Math.floor(py), fx = px - x0, fy = py - y0;
      const a = (y0 * width + x0) * 4, b = x0 + 1 < width ? a + 4 : a;
      const down = y0 + 1 < height ? width * 4 : 0;
      for (let i = 0; i < 4; i++) {
        const top = data[a + i]! * (1 - fx) + data[b + i]! * fx;
        const bottom = data[a + down + i]! * (1 - fx) + data[b + down + i]! * fx;
        out[to + i] = Math.round(top * (1 - fy) + bottom * fy);
      }
    }
  }
  return out;
}
