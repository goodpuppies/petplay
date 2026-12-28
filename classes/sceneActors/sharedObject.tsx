/**
 * Something anyone in the instance can pick up, move and resize. Its pose is in the world and
 * is shared state (`sharedPlace.ts`): the owner decides who holds it, everyone else sees it move
 * smoothly. Render it inside {@link WorldSpace}.
 *
 * Moving, resizing and shrinking it away are `GrabBox`'s, as for everything in PetPlay. This adds
 * what those mean between people (`docs/development/scene-actors.md`, "Shared objects"):
 * - Shrunk away by its owner it goes for everyone; by anyone else only for themselves, and it goes
 *   back to how it was for the others.
 * - Whoever tries to take it from someone's hand gets a lock with that person's name.
 * - Someone else's is hidden while the user's place in the world is not known, and they are told.
 */
import React from "react";
import * as THREE from "three";
import { useFrame } from "@react-three/fiber/webgpu";
import { defaultApply, type HandleState, type HandleStore } from "@pmndrs/handle";
import { GrabBox } from "../environment/grabbox.tsx";
import { Display } from "../sharedScene/display.ts";
import type { DisplayPose, MovableDelegate } from "../sharedScene/displayDelegate.ts";
import { showHudMessage } from "../toaster.ts";
import { dismissSceneActor } from "./dismiss.ts";
import { showLocked } from "./lockedMark.tsx";
import { setObjectHeld } from "./pressable.ts";
import { RayTarget, sceneOrigin } from "./sceneSource.tsx";

/** The world position is often a moment late, after joining or changing avatar. */
const HIDDEN_NOTICE_MS = 8000;

function poseOf(object: THREE.Object3D): DisplayPose {
  const { x, y, z, w } = object.quaternion.clone().normalize();
  return {
    position: object.position.toArray(),
    orientation: [x, y, z, w],
    scale: object.scale.toArray(),
  };
}

export function SharedObject({ delegate, size, children }: {
  /** A `SharedPlace`, or a display's delegate. */
  delegate: MovableDelegate;
  /** The box it is grabbed by, in metres, centred on its origin. */
  size: readonly [number, number, number];
  children: React.ReactNode;
}) {
  const target = React.useRef<THREE.Group>(null);
  const store = React.useRef<HandleStore<unknown>>(null);
  /**
   * `landing`: let go, and placed where the renderer last showed it; the pose is still to send.
   * `denied`: a hand is closed on it, and someone else has it.
   */
  const grab = React.useRef<"none" | "held" | "landing" | "denied">("none");
  const attempts = React.useRef(0);
  /** Where it was when this user took it. */
  const before = React.useRef<DisplayPose | null>(null);
  const dismissed = React.useRef(false);
  const hiddenNotice = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const display = React.useMemo(() => new Display(delegate), [delegate]);
  React.useEffect(() => () => {
    if (hiddenNotice.current !== null) clearTimeout(hiddenNotice.current);
    setObjectHeld(false);
  }, []);

  useFrame(() => {
    const object = target.current;
    if (!object) return;
    // The owner's object is in its room until a world position is known; someone else's is nowhere.
    const placed = delegate.ownerActorId === delegate.actorId || sceneOrigin() !== null;
    object.visible = placed && !dismissed.current;
    if (placed && hiddenNotice.current !== null) {
      clearTimeout(hiddenNotice.current);
      hiddenNotice.current = null;
    } else if (!placed && hiddenNotice.current === null) {
      hiddenNotice.current = setTimeout(() => {
        if (sceneOrigin() !== null) return;
        void showHudMessage({
          id: "shared-object-hidden",
          kind: "hint",
          text: "Something shared here is hidden: PetPlay does not know where you are in the " +
            "world. That needs OSC on in VRChat, and an avatar with PetPlay GPS",
          seconds: 12,
        });
      }, HIDDEN_NOTICE_MS);
    }
    if (grab.current === "none" || grab.current === "denied") {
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
      const target = object as unknown as THREE.Object3D;
      if (state.first) {
        const holder = delegate.snapshot().grab;
        grab.current = holder && holder.holder !== delegate.actorId ? "denied" : "held";
        if (grab.current === "denied") showLocked(state.event ?? target, holder!.name);
      }
      if (grab.current === "denied") {
        if (state.last) grab.current = "none";
        return;
      }
      if (state.first) {
        const { event } = state;
        setObjectHeld(true);
        before.current = poseOf(object as unknown as THREE.Object3D);
        // It moves with the hand at once; if someone else turns out to have it, it goes back. Two
        // hands that close in the same frame both start a grab, and only the last one counts.
        const attempt = ++attempts.current;
        const refuse = (name?: string) => {
          if (grab.current !== "held" || attempt !== attempts.current) return;
          if (name !== undefined) showLocked(event ?? target, name);
          store.current?.cancel();
          grab.current = "none";
          setObjectHeld(false);
        };
        void display.beginGrab().then((result) => {
          if (!result.ok) refuse(result.reason === "locked" ? result.holderName : undefined);
        }).catch((error) => {
          console.error("[shared-object] grab:", error);
          refuse();
        });
      }
      const result = defaultApply(state, object);
      if (state.last) setObjectHeld(false);
      if (state.last && grab.current === "held") grab.current = "landing";
      return result;
    },
  }), [delegate, display]);

  const dismiss = React.useCallback(() => {
    if (grab.current === "none" || grab.current === "denied") return;
    grab.current = "none";
    dismissed.current = true;
    // Back to how it was, for those who keep it. Without a pose it is not taken for a throw.
    if (before.current) display.updateGrab(before.current);
    display.endGrab();
    void dismissSceneActor().catch((error) => {
      console.error("[shared-object] dismiss:", error);
      return false;
    }).then((gone) => {
      if (!gone) dismissed.current = false;
    });
  }, [display]);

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
          onDismiss={dismiss}
          grabFilter={(event) => event.pointerType === "grab"}
        >
          <group {...({ pointerEvents: "none" } as Record<string, unknown>)}>{children}</group>
        </GrabBox>
      </RayTarget>
    </group>
  );
}
