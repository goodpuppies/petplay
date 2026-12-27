/**
 * Lets the pointers' broad phase (`raycastBounds`/`spherecastBounds` in the vendored pointer-events)
 * skip uikit components they are nowhere near. A component's own casts test exactly this sphere
 * first, but each transforms it to world space, and spheres walk all ancestors too: with a keyboard's
 * ~450 components and three pointers per hand that was most of the scene worker's idle frame.
 *
 * A component given another cast that reaches further, or that has state, must opt out of it
 * ({@link optOutOfSpherecastBounds}).
 */
import type * as THREE from "three";
import { Component } from "../submodules/threewebxrwebgpudeno/submodules/uikit/packages/uikit/src/components/component.ts";

const bounds: PropertyDescriptor & ThisType<Component> = {
  get() {
    return this.boundingSphere;
  },
  configurable: true,
};
Object.defineProperties(Component.prototype, { raycastBounds: bounds, spherecastBounds: bounds });

/** Every sphere pointer casts against `object` on every move again, however far away it is. */
export function optOutOfSpherecastBounds(object: THREE.Object3D): void {
  Object.defineProperty(object, "spherecastBounds", { value: null, configurable: true });
}
