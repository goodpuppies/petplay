/** Published displays keep authority in this worker and exchange worldRH poses with replicas. */
import React from "react";
import { useFrame } from "@react-three/fiber/webgpu";
import type { HandleState, HandleStore } from "@pmndrs/handle";
import { PostMan } from "../../submodules/stageforge/mod.ts";
import type { Object3D } from "three";
import type { Object3D as SceneObject } from "three/webgpu";
import type { WorkspaceOutput } from "./workspaceDisplays.ts";
import type { DesktopDescription, FeedInfo } from "../../rdp/desktopSource.ts";
import { Display } from "../sharedScene/display.ts";
import { createOwnedDisplayDelegate } from "../sharedScene/displayDelegate.ts";
import { presentWorldPose, readWorldPose } from "../sharedScene/worldPose.ts";
import { sharedSceneOrigin } from "./sharedSceneOrigin.ts";
import { grabAnchor, setGrabLock } from "./grabFeedback.tsx";
import {
  registerOwnedDisplay,
  sharedSceneSession,
  subscribeRemoteDisplayScene,
} from "./remoteDisplayScene.ts";

export function useInstanceDisplayDelegate(
  enabled: boolean,
  id: string,
  identity: unknown,
  output: WorkspaceOutput | undefined,
  crop: { x: number; y: number; width: number; height: number },
  widthMeters: number,
  heightMeters: number,
  targetRef: React.RefObject<SceneObject | null>,
  storeRef: React.RefObject<HandleStore<unknown> | null>,
  apply: (state: HandleState<unknown>, target: Object3D) => void,
) {
  const session = React.useSyncExternalStore(subscribeRemoteDisplayScene, sharedSceneSession);
  const [known, setKnown] = React.useState(false);
  const displayRef = React.useRef<Display | null>(null);
  const [, refresh] = React.useReducer((n) => n + 1, 0);
  const contentKey = JSON.stringify({
    id: output?.id,
    name: output?.name,
    kind: output?.kind,
    window: output?.windowId,
    width: output?.logicalWidth,
    height: output?.logicalHeight,
    crop,
    widthMeters,
    heightMeters,
  });
  useFrame(() => {
    if (!enabled) return;
    const origin = sharedSceneOrigin();
    if (!!origin !== known) setKnown(!!origin);
    if (origin && targetRef.current && displayRef.current) {
      presentWorldPose(targetRef.current, displayRef.current.pose(), origin);
    }
  });
  React.useEffect(() => {
    const target = targetRef.current, origin = sharedSceneOrigin();
    if (
      !enabled || !known || !target || !origin || !output || !session.source || !session.manager ||
      !session.instanceId
    ) return;
    const source = session.source;
    let cancelled = false;
    let unregister: (() => void) | undefined;
    // The delegate never exposes desktopSource's actor ID or local network listener to peers.
    const delegate = createOwnedDisplayDelegate(id, readWorldPose(target, origin), {
      content: {
        kind: "video",
        name: output.name,
        width: output.logicalWidth,
        height: output.logicalHeight,
        widthMeters,
        heightMeters,
      },
      canGrab: (sender) => sender === delegate.actorId, // View-only until an explicit participant permission UI exists.
      acquireContent: async (viewer) => {
        let which: { window: string } | { monitor: number };
        if (output.kind === "window" && output.windowId) which = { window: output.windowId };
        else {
          const description = await PostMan.PostMessage({
            target: source,
            type: "DESCRIBE",
            payload: null,
          }, true) as DesktopDescription;
          const monitor = description.screens?.find((screen) => screen.name === output.name);
          if (!monitor) throw new Error(`Monitor ${output.name} is no longer available`);
          which = { monitor: monitor.index };
        }
        const feed = await PostMan.PostMessage({
          target: source,
          type: "ACQUIRE_INSTANCE_FEED",
          payload: {
            lease: `${delegate.actorId}:${viewer}`,
            request: { ...which, host: "127.0.0.1", port: 4460, share: true },
          },
        }, true) as FeedInfo;
        if (!feed?.code) throw new Error("Capture source did not provide an Iroh share code");
        const base = output.crop;
        const selectedCrop = output.kind === "window" ? { x: 0, y: 0, width: 1, height: 1 } : {
          x: (crop.x - base.x) / base.width,
          y: (crop.y - base.y) / base.height,
          width: crop.width / base.width,
          height: crop.height / base.height,
        };
        const atlas = feed.crop ?? { x: 0, y: 0, width: 1, height: 1 };
        return {
          code: feed.code,
          crop: {
            x: atlas.x + selectedCrop.x * atlas.width,
            y: atlas.y + selectedCrop.y * atlas.height,
            width: selectedCrop.width * atlas.width,
            height: selectedCrop.height * atlas.height,
          },
        };
      },
      releaseContent: async (viewer) => {
        await PostMan.PostMessage({
          target: source,
          type: "RELEASE_INSTANCE_FEED",
          payload: { lease: `${delegate.actorId}:${viewer}` },
        }, true);
      },
    });
    const display = new Display(delegate);
    displayRef.current = display;
    target.userData.sharedSceneDelegate = delegate.actorId;
    const unsubscribe = display.subscribe(refresh);
    void delegate.ready.then(() => {
      if (!cancelled) unregister = registerOwnedDisplay(id, delegate.actorId);
    }).catch((error) => console.error("[shared-scene] owner:", error));
    refresh();
    return () => {
      cancelled = true;
      unregister?.();
      unsubscribe();
      if (displayRef.current === display) displayRef.current = null;
      delete target.userData.sharedSceneDelegate;
      void display.dispose().catch((error) =>
        console.error("[shared-scene] owner cleanup:", error)
      );
    };
  }, [
    enabled,
    known,
    id,
    identity,
    contentKey,
    session.manager,
    session.source,
    session.instanceId,
  ]);
  const delegatedApply = React.useCallback((state: HandleState<unknown>, target: Object3D) => {
    if (!enabled) {
      apply(state, target);
      return;
    }
    const display = displayRef.current, origin = sharedSceneOrigin();
    if (!display || !origin) return;
    if (state.first) {
      const anchor = grabAnchor(state, target);
      void display.beginGrab().then((result) => {
        if (result.ok && displayRef.current === display) storeRef.current?.save();
        // A remote participant holds it: show the lock where this grab landed until it ends.
        else if (!result.ok && result.reason === "locked" && display.state().phase === "locked") {
          setGrabLock(id, anchor, result.holderName);
        }
      }).catch((error) => console.error("[shared-scene] grab:", error));
    }
    if (state.last) setGrabLock(id, null);
    if (display.state().phase === "grabbed") {
      apply(state, target);
      const pose = readWorldPose(target as unknown as SceneObject, origin);
      display.updateGrab(pose);
      if (state.last) display.endGrab(pose);
    } else if (state.last) display.endGrab();
  }, [enabled, apply, storeRef, id]);
  return {
    apply: delegatedApply,
    interaction: displayRef.current?.state() ?? null,
    /** The published display's delegate, for shared lasers (sharedPointers.tsx). */
    delegate: enabled ? displayRef.current?.delegate ?? null : null,
  };
}
