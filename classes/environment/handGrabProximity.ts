// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";

const targets = new Set<THREE.Object3D>();

/** Only mounted, enabled GrabBox interaction hulls provide spatial grab evidence. */
export function registerHandGrabTarget(target: THREE.Object3D): () => void {
  targets.add(target);
  return () => { targets.delete(target); };
}

/** Reusable, allocation-free sampler; distances are in world metres, even for scaled boxes. */
export class HandGrabProximity {
  private inverse = new THREE.Matrix4();
  private local = new THREE.Vector3();
  private closest = new THREE.Vector3();

  sample(scene: THREE.Object3D, worldPoint: THREE.Vector3): number {
    let distance = Infinity;
    for (const target of targets) {
      let ancestor: THREE.Object3D | null = target;
      while (ancestor && ancestor.visible && ancestor !== scene) ancestor = ancestor.parent;
      if (ancestor !== scene || !scene.visible) continue;
      const size = target.userData.grabboxSize as readonly number[] | undefined;
      if (!size || size.length !== 3 || !size.every((v) => Number.isFinite(v) && v > 0)) continue;
      target.updateWorldMatrix(true, false);
      if (Math.abs(target.matrixWorld.determinant()) < 1e-12) continue;
      this.inverse.copy(target.matrixWorld).invert();
      this.local.copy(worldPoint).applyMatrix4(this.inverse);
      this.closest.set(
        Math.max(-size[0]! / 2, Math.min(size[0]! / 2, this.local.x)),
        Math.max(-size[1]! / 2, Math.min(size[1]! / 2, this.local.y)),
        Math.max(-size[2]! / 2, Math.min(size[2]! / 2, this.local.z)),
      ).applyMatrix4(target.matrixWorld);
      distance = Math.min(distance, this.closest.distanceTo(worldPoint));
    }
    // Full support within 2 cm of the hull; smoothly fade to zero at the near-grab radius.
    // Points inside the interaction volume count as contact too.
    const t = Math.max(0, Math.min(1, (distance - 0.02) / 0.07));
    return 1 - t * t * (3 - 2 * t);
  }
}
