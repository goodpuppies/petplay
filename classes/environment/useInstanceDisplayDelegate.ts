/** Published displays keep authority in this worker and exchange worldRH poses with replicas. */
import React from "react";
import { useFrame } from "@react-three/fiber/webgpu";
import type { HandleState, HandleStore } from "@pmndrs/handle";
import { type ActorId, PostMan } from "../../submodules/stageforge/mod.ts";
import type { Object3D } from "three";
import type { Object3D as SceneObject } from "three/webgpu";
import type { WorkspaceOutput } from "./workspaceDisplays.ts";
import type { DesktopDescription, FeedInfo } from "../../rdp/desktopSource.ts";
import { Display } from "../sharedScene/display.ts";
import { createOwnedDisplayDelegate } from "../sharedScene/displayDelegate.ts";
import { presentWorldPose, readWorldPose, samePose } from "../sharedScene/worldPose.ts";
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
  options: {
    /** This machine's displayShare, once it is up. */
    share: ActorId | null;
    /** Only its owner may move it. */
    locked: boolean;
    /** Keep where someone else put it down. */
    commit: (target: SceneObject) => void;
  },
) {
  const optionsRef = React.useRef(options);
  optionsRef.current = options;
  const session = React.useSyncExternalStore(subscribeRemoteDisplayScene, sharedSceneSession);
  const [known, setKnown] = React.useState(false);
  const displayRef = React.useRef<Display | null>(null);
  /** Held by a grab that began before it was published (no world position yet): that grab is ours. */
  const plainGrabRef = React.useRef(false);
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
    share: options.share,
  });
  useFrame(() => {
    if (!enabled) return;
    const origin = sharedSceneOrigin();
    if (!!origin !== known) setKnown(!!origin);
    if (origin && targetRef.current && displayRef.current && !plainGrabRef.current) {
      presentWorldPose(targetRef.current, displayRef.current.pose(), origin);
    }
  });
  React.useEffect(() => {
    const target = targetRef.current, origin = sharedSceneOrigin();
    if (
      !enabled || !known || !target || !origin || !output || !session.source || !session.manager ||
      !session.instanceId || session.withheld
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
        ...(options.share ? { share: options.share } : {}),
        ...(output.kind === "window" && output.windowId ? { windowId: output.windowId } : {}),
      },
      // Only trusted people in the instance get this far.
      canGrab: (sender) => sender === delegate.actorId || !optionsRef.current.locked,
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
        if (cancelled || sharedSceneSession().withheld) throw new Error("No longer shared");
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
    let heldByOther = false;
    const unsubscribe = display.subscribe(() => {
      refresh();
      const holder = delegate.snapshot().grab?.holder;
      if (holder && holder !== delegate.actorId) heldByOther = true;
      else if (!holder && heldByOther) {
        heldByOther = false;
        const origin = sharedSceneOrigin();
        if (!origin || !targetRef.current) return;
        presentWorldPose(targetRef.current, delegate.snapshot().pose, origin);
        optionsRef.current.commit(targetRef.current);
      }
    });
    void delegate.ready.then(() => {
      if (!cancelled) unregister = registerOwnedDisplay(id, delegate.actorId);
    }).catch((error) => console.error("[shared-scene] owner:", error));
    refresh();
    return () => {
      cancelled = true;
      unregister?.();
      unsubscribe();
      if (displayRef.current === display) displayRef.current = null;
      void display.dispose().catch((error) =>
        console.error("[shared-scene] owner cleanup:", error)
      );
    };
  }, [
    enabled,
    known,
    id,
    contentKey,
    session.manager,
    session.source,
    session.instanceId,
    session.withheld,
  ]);
  // The layout moved it (put down here, snapped, or moved by someone who sees it as a feed): tell
  // the others, instead of publishing it anew, which would restart their picture. In a layout
  // effect, before the next frame puts it back where it was published.
  React.useLayoutEffect(() => {
    const target = targetRef.current, origin = sharedSceneOrigin(), display = displayRef.current;
    if (!enabled || !target || !origin || !display || display.state().phase !== "idle") return;
    const { delegate } = display;
    const pose = readWorldPose(target, origin);
    if (samePose(pose, delegate.presentationPose())) return;
    void delegate.beginGrab().then((result) => {
      if (!result.ok) return;
      delegate.updateGrab(pose);
      delegate.endGrab(pose);
    }).catch((error) => console.error("[shared-scene] move:", error));
  }, [enabled, identity]);
  const delegatedApply = React.useCallback((state: HandleState<unknown>, target: Object3D) => {
    if (!enabled) {
      apply(state, target);
      return;
    }
    const display = displayRef.current, origin = sharedSceneOrigin();
    if (state.first) plainGrabRef.current = !display || !origin;
    if (plainGrabRef.current) {
      // Shared as a feed only: nobody else sees where it is, so nobody has to grant the move.
      if (state.last) plainGrabRef.current = false;
      apply(state, target);
      return;
    }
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
