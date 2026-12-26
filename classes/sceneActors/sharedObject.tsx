/**
 * Something anyone in the instance can pick up, move and resize. Its pose is in the world and
 * belongs to one delegate (`classes/sharedScene/displayDelegate.ts`): the owner decides who holds
 * it, everyone else sees it move smoothly. Render it inside {@link WorldSpace}.
 */
import React from "react";
import * as THREE from "three";
import { useFrame } from "@react-three/fiber/webgpu";
import { defaultApply, type HandleState, type HandleStore } from "@pmndrs/handle";
import { GrabBox } from "../environment/grabbox.tsx";
import { Display } from "../sharedScene/display.ts";
import type { DisplayDelegate, DisplayPose } from "../sharedScene/displayDelegate.ts";
import { RayTarget, sceneOrigin } from "./sceneSource.tsx";

function poseOf(object: THREE.Object3D): DisplayPose {
  const { x, y, z, w } = object.quaternion.clone().normalize();
  return {
    position: object.position.toArray(),
    orientation: [x, y, z, w],
    scale: object.scale.toArray(),
  };
}

export function SharedObject({ delegate, size, children }: {
  delegate: DisplayDelegate;
  /** The box it is grabbed by, in metres, centred on its origin. */
  size: readonly [number, number, number];
  children: React.ReactNode;
}) {
  const target = React.useRef<THREE.Group>(null);
  const store = React.useRef<HandleStore<unknown>>(null);
  /** `landing`: let go, and placed where the renderer last showed it; the pose is still to send. */
  const grab = React.useRef<"none" | "held" | "landing">("none");
  const display = React.useMemo(() => new Display(delegate), [delegate]);

  useFrame(() => {
    const object = target.current;
    if (!object) return;
    // The owner's object is in its room until a world position is known; someone else's is nowhere.
    object.visible = delegate.ownerActorId === delegate.actorId || sceneOrigin() !== null;
    if (grab.current === "none") {
      const pose = display.pose();
      object.position.fromArray(pose.position);
      object.quaternion.fromArray(pose.orientation);
      object.scale.fromArray(pose.scale);
      return;
    }
    if (grab.current === "held") display.updateGrab(poseOf(object));
    else {
      grab.current = "none";
      display.endGrab(poseOf(object));
    }
  });

  const manipulation = React.useMemo(() => ({
    triggerResize: { carryWithController: true },
    apply: (state: HandleState<unknown>, object: Parameters<typeof defaultApply>[1]) => {
      if (state.first) {
        grab.current = "held";
        // It moves with the hand at once; if someone else turns out to have it, it goes back.
        const refuse = () => {
          if (grab.current !== "held") return;
          store.current?.cancel();
          grab.current = "none";
        };
        void display.beginGrab().then((result) => {
          if (!result.ok) refuse();
        }).catch((error) => {
          console.error("[shared-object] grab:", error);
          refuse();
        });
      }
      const result = defaultApply(state, object);
      if (state.last && grab.current === "held") grab.current = "landing";
      return result;
    },
  }), [display]);

  return (
    <group ref={target}>
      <RayTarget>
        <GrabBox
          width={size[0]}
          height={size[1]}
          depth={size[2]}
          shellRayPickable={false}
          manipulationTargetRef={target}
          manipulationStoreRef={store}
          manipulationOptions={manipulation}
          grabFilter={(event) => {
            const held = delegate.snapshot().grab;
            return event.pointerType === "grab" && (!held || held.holder === delegate.actorId);
          }}
        >
          <group {...({ pointerEvents: "none" } as Record<string, unknown>)}>{children}</group>
        </GrabBox>
      </RayTarget>
    </group>
  );
}
