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
export function zoomFor({ halfWidth, halfHeight }: Omit<HandsView, "quaternion">): number {
  const needed = Math.max(halfHeight, halfWidth / ASPECT);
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
  return { pose, zoom: zoomFor(view), halfWidth, halfHeight };
}

/** What was in the frame, from the middle of the photo. */
export function cropToFrame(
  { data, width, height }: Pixels,
  { zoom, halfWidth, halfHeight }: Omit<VrchatShot, "pose" | "focus">,
): Pixels {
  const pixels = height / 2 / halfHeightAt(zoom);
  const side = (half: number, all: number) =>
    Math.min(all, Math.max(1, Math.round(2 * half * pixels)));
  const w = side(halfWidth, width), h = side(halfHeight, height);
  if (w === width && h === height) return { data, width, height };
  const left = (width - w) >> 1, top = (height - h) >> 1;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const from = ((top + y) * width + left) * 4;
    out.set(data.subarray(from, from + w * 4), y * w * 4);
  }
  return { data: out, width: w, height: h };
}
