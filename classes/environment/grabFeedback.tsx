/**
 * Grab feedback: a lock where a denied grab landed, while someone else holds the display.
 * (Shrinking a display small enough to delete it is GrabBox's own dismiss indicator.)
 *
 * State lives in a module store keyed by display id, so grab `apply` callbacks can set it without
 * React state, and the badge is its own component (a fresh mount: adding one never changes the
 * hook order of an already mounted display view during a hot patch).
 */
import React from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useFrame } from "@react-three/fiber/webgpu";
import type { HandleState } from "@pmndrs/handle";
import { ViewerFacingBadge } from "./grabbox.tsx";
import { COLOR } from "./ui/tokens.ts";
import { participantColor } from "./sharedPointers.tsx";

type Anchor = { object: THREE.Object3D; local: THREE.Vector3 };

const locks = new Map<string, Anchor & { holderName: string | null }>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/**
 * Where a grab started, in `target`'s local space, so the lock stays on the spot the hand or
 * laser grabbed even while the holder keeps moving the display. Call on `state.first`.
 */
export function grabAnchor(
  state: HandleState<unknown>,
  target: import("three").Object3D,
): Anchor {
  const object = target as unknown as THREE.Object3D;
  const point = (state.event as { point?: THREE.Vector3 } | undefined)?.point;
  const world = point
    ? new THREE.Vector3(point.x, point.y, point.z)
    : object.getWorldPosition(new THREE.Vector3());
  return { object, local: object.worldToLocal(world) };
}

/**
 * Show the lock at `anchor` (a denied grab) with the holder's name when known, or clear it with
 * `null` (the grab ended).
 */
export function setGrabLock(id: string, anchor: Anchor | null, holderName?: string | null): void {
  const current = locks.get(id);
  if (anchor) {
    if (current?.object === anchor.object && current.local === anchor.local &&
      current.holderName === (holderName ?? null)) return;
    locks.set(id, { ...anchor, holderName: holderName ?? null });
  } else if (!locks.delete(id)) return;
  for (const listener of listeners) listener();
}

const worldPoint = new THREE.Vector3();

/** The lock at a denied grab's anchor for display `id`. Render anywhere under the scene. */
export function GrabLockBadge({ id }: { id: string }) {
  const anchor = React.useSyncExternalStore(subscribe, () => locks.get(id));
  if (!anchor) return null;
  return <AnchoredLock anchor={anchor} />;
}

function AnchoredLock({ anchor }: { anchor: Anchor & { holderName: string | null } }) {
  const group = React.useRef<THREE.Group>(null);
  useFrame(() => {
    const object = group.current;
    if (!object?.parent) return;
    anchor.object.localToWorld(worldPoint.copy(anchor.local));
    object.position.copy(object.parent.worldToLocal(worldPoint));
  });
  return (
    <group ref={group}>
      <ViewerFacingBadge
        icon="lock"
        color="#ffffff"
        background={COLOR.ground}
        sizePixels={80}
        lift={0.05}
        label={anchor.holderName}
        labelColor={anchor.holderName ? participantColor(anchor.holderName) : undefined}
      />
    </group>
  );
}
