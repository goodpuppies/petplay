/** Full similarity conversion: placement, orientation and physical scale use the same frame. */
import { Matrix4, Object3D, Quaternion, Vector3 } from "three/webgpu";
import type { DisplayPose } from "./displayDelegate.ts";
export function poseMatrix(pose: DisplayPose): Matrix4 {
  return new Matrix4().compose(
    new Vector3(...pose.position),
    new Quaternion(...pose.orientation),
    new Vector3(...pose.scale),
  );
}
export function matrixPose(matrix: Matrix4): DisplayPose {
  const position = new Vector3(), orientation = new Quaternion(), scale = new Vector3();
  matrix.decompose(position, orientation, scale);
  return {
    position: position.toArray(),
    orientation: orientation.toArray(),
    scale: scale.toArray(),
  };
}
/** Within what rounding and a trip through another frame change. */
export function samePose(a: DisplayPose, b: DisplayPose): boolean {
  const near = (x: readonly number[], y: readonly number[], by: number) =>
    x.every((value, i) => Math.abs(value - y[i]) <= by);
  const turn = Math.abs(a.orientation.reduce((sum, value, i) => sum + value * b.orientation[i], 0));
  return near(a.position, b.position, 1e-3) && near(a.scale, b.scale, 1e-3) && turn > 1 - 1e-6;
}
export function readWorldPose(target: Object3D, worldToTracking: Matrix4): DisplayPose {
  target.updateWorldMatrix(true, false);
  return matrixPose(worldToTracking.clone().invert().multiply(target.matrixWorld));
}
export function presentWorldPose(
  target: Object3D,
  pose: DisplayPose,
  worldToTracking: Matrix4,
): void {
  const matrix = worldToTracking.clone().multiply(poseMatrix(pose));
  if (target.parent) {
    target.parent.updateWorldMatrix(true, false);
    matrix.premultiply(target.parent.matrixWorld.clone().invert());
  }
  matrix.decompose(target.position, target.quaternion, target.scale);
  target.updateMatrix();
}
