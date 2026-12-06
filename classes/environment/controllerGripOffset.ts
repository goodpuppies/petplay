// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import * as iwerModule from "../../submodules/threewebxrwebgpudeno/submodules/iwer/packages/iwer/build/iwer.module.js";

type GripLayout = Partial<Record<"left" | "right", { gripOffsetMatrix?: ArrayLike<number> }>>;

const layout = (iwerModule.metaQuest3 as { controllerConfig?: { layout?: GripLayout } })
  .controllerConfig?.layout;

/**
 * IWER's controller target-ray-to-grip offset: the transform from target-ray space to grip space
 * that controllers get and that the native renderer's `${hand}-hand` anchor applies
 * (see `resolveControllerDeviceFrame` in `petplay/webxr.ts`). Identity if the layout has none.
 */
export function controllerGripOffset(hand: "left" | "right"): THREE.Matrix4 {
  const offset = layout?.[hand]?.gripOffsetMatrix;
  return offset ? new THREE.Matrix4().fromArray(Array.from(offset)) : new THREE.Matrix4();
}
