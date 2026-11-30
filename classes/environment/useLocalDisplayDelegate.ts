/** First local scene adapter. Pose is in the target's parent frame; no remote publication yet. */
import React from "react";
import type { HandleState, HandleStore } from "@pmndrs/handle";
import type { Object3D } from "three";
import { Display, type DisplayInteraction } from "../sharedScene/display.ts";
import { createOwnedDisplayDelegate, type DisplayPose } from "../sharedScene/displayDelegate.ts";

function readPose(target: Object3D): DisplayPose {
  return {
    position: target.position.toArray() as DisplayPose["position"],
    orientation: target.quaternion.toArray() as DisplayPose["orientation"],
    scale: target.scale.toArray() as DisplayPose["scale"],
  };
}
function present(target: Object3D, display: Display): void {
  const pose = display.pose();
  target.position.fromArray(pose.position);
  target.quaternion.fromArray(pose.orientation);
  target.scale.fromArray(pose.scale);
  target.updateMatrix();
}

export function useLocalDisplayDelegate(
  enabled: boolean,
  id: string,
  transformIdentity: unknown,
  targetRef: React.RefObject<import("three/webgpu").Object3D | null>,
  storeRef: React.RefObject<HandleStore<unknown> | null>,
  apply: (state: HandleState<unknown>, target: Object3D) => void,
): { apply: typeof apply; interaction: DisplayInteraction | null; actorId: string | null } {
  const displayRef = React.useRef<Display | null>(null);
  const [actorId, setActorId] = React.useState<string | null>(null);
  const [interaction, setInteraction] = React.useState<DisplayInteraction | null>(null);
  React.useLayoutEffect(() => {
    const target = targetRef.current;
    if (!enabled || !target) {
      setInteraction(null);
      setActorId(null);
      return;
    }
    const delegate = createOwnedDisplayDelegate(id, readPose(target as unknown as Object3D));
    const display = new Display(delegate);
    displayRef.current = display;
    setActorId(delegate.actorId);
    target.userData.sharedSceneDelegate = delegate.actorId;
    const notify = () => {
      const state = display.state();
      setInteraction((current) =>
        current?.phase === state.phase && current.holder === state.holder &&
          current.error === state.error
          ? current
          : state
      );
      target.userData.sharedSceneInteraction = state.phase;
      present(target as unknown as Object3D, display);
    };
    const unsubscribe = display.subscribe(notify);
    notify();
    return () => {
      unsubscribe();
      displayRef.current = null;
      delete target.userData.sharedSceneDelegate;
      delete target.userData.sharedSceneInteraction;
      void display.dispose().catch((error) =>
        console.error("[shared-scene] display disposal:", error)
      );
    };
    // Graph edits (including snapping) recreate this unpublished local proof from its new pose.
  }, [enabled, id, transformIdentity, targetRef]);

  const delegateApply = React.useCallback((state: HandleState<unknown>, target: Object3D) => {
    const display = displayRef.current;
    if (!enabled) {
      apply(state, target);
      return;
    }
    if (!display) return;
    if (state.first) {
      void display.beginGrab().then((result) => {
        if (result.ok && displayRef.current === display) {
          // Movement starts from the current hand/target relationship, not the pre-grant one.
          storeRef.current?.save();
        }
      }).catch((error) => console.error("[shared-scene] grab:", error));
    }
    if (display.state().phase === "grabbed") {
      apply(state, target);
      const pose = readPose(target);
      display.updateGrab(pose);
      if (state.last) display.endGrab(pose);
    } else {
      present(target, display);
      if (state.last) display.endGrab();
    }
  }, [enabled, apply, storeRef]);
  return { apply: delegateApply, interaction, actorId };
}
