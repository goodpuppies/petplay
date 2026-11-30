import { Matrix4 } from "three/webgpu";
import { getVRCOriginMatrixElements, isVRCOriginKnown } from "../webxrShadowScene.ts";
/** No identity fallback: an unknown world transform must not publish a tracking-space pose. */
export function sharedSceneOrigin(): Matrix4 | null {
  return isVRCOriginKnown() ? new Matrix4().fromArray(getVRCOriginMatrixElements()) : null;
}
