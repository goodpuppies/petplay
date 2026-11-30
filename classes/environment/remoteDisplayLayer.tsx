/** Initial remote display view: test-pattern content, real delegate placement and interaction. */
import React from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useFrame } from "@react-three/fiber/webgpu";
import { defaultApply, type HandleState, type HandleStore } from "@pmndrs/handle";
import { DisplayInstance } from "./displayInstance/logic.tsx";
import { DisplayMedia } from "../sharedScene/displayMedia.ts";
import { presentWorldPose, readWorldPose } from "../sharedScene/worldPose.ts";
import { sharedSceneOrigin } from "./sharedSceneOrigin.ts";
import { remoteDisplayEntries, subscribeRemoteDisplayScene } from "./remoteDisplayScene.ts";
import type { RemoteDisplayEntry } from "../sharedScene/remoteDisplays.ts";
import { Container } from "../../submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { Icon } from "./ui/icons.tsx";
import { Text } from "./ui/text.tsx";
import { COLOR } from "./ui/tokens.ts";
import { grabAnchor, GrabLockBadge, setGrabLock } from "./grabFeedback.tsx";
import { RemotePointers, reportSharedPointer } from "./sharedPointers.tsx";

function RemotePanel({ entry }: { entry: RemoteDisplayEntry }) {
  const display = entry.display!;
  const target = React.useRef<THREE.Group>(null);
  const store = React.useRef<HandleStore<unknown>>(null);
  const [phase, setPhase] = React.useState(display.state().phase);
  React.useEffect(() => display.subscribe(() => setPhase(display.state().phase)), [display]);
  useFrame(() => {
    const object = target.current;
    if (!object) return;
    const origin = sharedSceneOrigin();
    object.visible = !!origin;
    if (origin) presentWorldPose(object, display.pose(), origin);
  });
  const apply = React.useCallback(
    (state: HandleState<unknown>, object: import("three").Object3D) => {
      const origin = sharedSceneOrigin();
      if (!origin) return;
      const lockId = `remote:${entry.key}`;
      if (state.first) {
        const anchor = grabAnchor(state, object);
        void display.beginGrab().then((result) => {
          if (result.ok) store.current?.save();
          // Someone else holds it: show the lock where this grab landed until it ends.
          else if (result.reason === "locked" && display.state().phase === "locked") {
            setGrabLock(lockId, anchor, result.holderName);
          }
        }).catch((error) => console.error("[shared-scene] grab:", error));
      }
      if (state.last) setGrabLock(lockId, null);
      if (display.state().phase === "grabbed") {
        defaultApply(state, object);
        const pose = readWorldPose(object as unknown as THREE.Object3D, origin);
        display.updateGrab(pose);
        if (state.last) display.endGrab(pose);
      } else if (state.last) display.endGrab();
    },
    [display, entry.key],
  );
  const content = display.delegate.snapshot().content;
  const [media, setMedia] = React.useState<DisplayMedia | null>(null);
  const [mediaError, setMediaError] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (content?.kind !== "video") return;
    let active = true;
    const receiver = new DisplayMedia(display.delegate);
    void receiver.start().then(() => {
      if (active) setMedia(receiver);
    })
      .catch((error) => {
        if (active) setMediaError(String(error));
      });
    return () => {
      active = false;
      void receiver.dispose().catch(console.error);
    };
  }, [display]);
  const width = content?.widthMeters ?? 1, height = content?.heightMeters ?? 0.56;
  return (
    <group
      ref={target}
      userData={{
        remoteSharedDisplay: true,
        sharedSceneVideoActor: media?.actor ?? null,
        sharedSceneMediaError: mediaError,
        sharedObjectId: entry.object.id,
        sharedObjectManager: entry.object.manager,
        sharedSceneDelegate: display.delegate.actorId,
        sharedSceneInteraction: phase,
      }}
      // This participant's laser on the panel is shown to the others (sharedPointers.tsx).
      onPointerMove={(event: Parameters<typeof reportSharedPointer>[2] & object) =>
        reportSharedPointer(display.delegate, target.current, event)}
      onPointerLeave={() => reportSharedPointer(display.delegate, target.current, null)}
    >
      <GrabLockBadge id={`remote:${entry.key}`} />
      <RemotePointers delegate={display.delegate} frameRef={target} />
      <DisplayInstance
        position={[0, content?.kind === "video" ? (height - 0.5) / 2 : 0, 0]}
        aspect={width / height}
        height={height}
        displayOverlayHostActor={media?.actor}
        virtualDisplayId={`instance:${display.delegate.actorId}`}
        workspaceCrop={media?.crop}
        virtualDisplayName={content?.name ?? entry.object.id}
        videoFeed={media?.actor
          ? { feed: `instance:${display.delegate.actorId}`, crop: media.crop, opacity: 1 }
          : null}
        rayHitSurface={!!media?.actor}
        shellRayPickable={!media?.actor}
        depth={0.025}
        manipulationTargetRef={target}
        manipulationStoreRef={store}
        manipulationOptions={{ apply, projectRays: false, alwaysUpdate: true }}
      >
        {content?.kind !== "video" && (
          <Container
            pixelSize={0.001}
            width={1000}
            height={560}
            flexDirection="row"
            backgroundColor={COLOR.ground}
          >
            {["#3066be", "#32a287", "#e8b339", "#b64a67"].map((color) => (
              <Container key={color} width={250} height={560} backgroundColor={color} />
            ))}
          </Container>
        )}
        <group
          position={[0, 0.34, 0.03]}
          userData={{ sharedSceneLock: phase === "locked" }}
          {...({ pointerEvents: "none" } as Record<string, unknown>)}
        >
          <Container
            pixelSize={0.001}
            padding={8}
            backgroundColor={COLOR.ground}
            flexDirection="row"
            gap={8}
          >
            {phase === "locked" && <Icon name="lock" size={28} />}
            <Text fontSize={24}>
              {mediaError ??
                `Shared display: ${content?.name ?? entry.object.id}${
                  content?.kind === "video" && !media ? " — loading" : ""
                }`}
            </Text>
          </Container>
        </group>
      </DisplayInstance>
    </group>
  );
}
export function RemoteDisplayLayer() {
  const entries = React.useSyncExternalStore(subscribeRemoteDisplayScene, remoteDisplayEntries);
  return (
    <group userData={{ remoteSharedDisplayLayer: true }}>
      {entries.filter((entry) => entry.display).map((entry) => (
        <RemotePanel key={`${entry.key}:${entry.object.delegate}`} entry={entry} />
      ))}
    </group>
  );
}
