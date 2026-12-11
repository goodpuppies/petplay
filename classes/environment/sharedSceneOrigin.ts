import { Matrix4 } from "three/webgpu";
import { getWorldOriginMatrixElements, isWorldOriginKnown } from "../webxrShadowScene.ts";
/** No identity fallback: an unknown world transform must not publish a tracking-space pose. */
export function sharedSceneOrigin(): Matrix4 | null {
  return isWorldOriginKnown() ? new Matrix4().fromArray(getWorldOriginMatrixElements()) : null;
}
