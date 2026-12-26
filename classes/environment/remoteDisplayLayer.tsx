/**
 * Screens other people share in the instance, where they put them. Each can be moved by anyone they
 * trust, plays its machine's sound at its own volume, takes mouse and keyboard if its owner allows
 * it, and can be closed for this viewer only.
 *
 * Without a position in the world nothing is shown or received here; the same screens are listed
 * as feeds then (`petplay/householdDesktops.ts`).
 */
import React from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useFrame } from "@react-three/fiber/webgpu";
import { defaultApply, type HandleState, type HandleStore } from "@pmndrs/handle";
import {
  DisplayInstance,
  type DisplayInstanceProps,
  type DisplayMouseSink,
} from "./displayInstance/logic.tsx";
import { DisplayMedia } from "../sharedScene/displayMedia.ts";
import { presentWorldPose, readWorldPose } from "../sharedScene/worldPose.ts";
import { sharedSceneOrigin } from "./sharedSceneOrigin.ts";
import { remoteDisplayEntries, subscribeRemoteDisplayScene } from "./remoteDisplayScene.ts";
import type { RemoteDisplayEntry } from "../sharedScene/remoteDisplays.ts";
import { Container } from "../../submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { Icon } from "./ui/icons.tsx";
import { Text } from "./ui/text.tsx";
import { Cell, Grid } from "./ui/grid.tsx";
import { GridSlider } from "./ui/gridControls.tsx";
import { COLOR, INNER_GAP, unitSpan } from "./ui/tokens.ts";
import { grabAnchor, GrabLockBadge, setGrabLock } from "./grabFeedback.tsx";
import { RemotePointers, reportSharedPointer } from "./sharedPointers.tsx";
import { PostMan } from "../../submodules/stageforge/mod.ts";
import type { WorkspaceOutput } from "./workspaceDisplays.ts";
import { feedOfSharedScreen } from "./remoteDisplayFeeds.ts";
import { useDisplayMouseSink, useFeedInput } from "./displayInput.ts";
import { setSharedSoundVolume, useSharedSoundVolume } from "./sharedSound.ts";
import { controllerHandOfPointerState } from "./mainController.ts";
import type { DirectOpenVrInputSource } from "../directOpenVrInputSource.ts";

type MouseButtonForPointer = DisplayInstanceProps["mouseButtonForPointer"];

const WHOLE = { x: 0, y: 0, width: 1, height: 1 };
const MEDIA_RETRY_MS = 5000;
/** Smaller than the display menus: it is on every shared screen all the time. */
const BAR_PIXEL_SIZE = 0.0008;

function RemotePanel({ entry, outputs, shownFeeds, inputSource, onClose }: {
  entry: RemoteDisplayEntry;
  outputs: readonly WorkspaceOutput[];
  shownFeeds: ReadonlySet<string>;
  inputSource?: DirectOpenVrInputSource;
  onClose: () => void;
}) {
  const display = entry.display!;
  const target = React.useRef<THREE.Group>(null);
  const store = React.useRef<HandleStore<unknown>>(null);
  const elsewhereRef = React.useRef(false);
  const [phase, setPhase] = React.useState(display.state().phase);
  React.useEffect(() => display.subscribe(() => setPhase(display.state().phase)), [display]);
  const [placed, setPlaced] = React.useState(() => sharedSceneOrigin() !== null);
  useFrame(() => {
    if ((sharedSceneOrigin() !== null) !== placed) setPlaced(!placed);
    const object = target.current;
    if (!object) return;
    const origin = sharedSceneOrigin();
    object.visible = !!origin && !elsewhereRef.current;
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
  const [attempt, setAttempt] = React.useState(0);
  const feed = feedOfSharedScreen(outputs, content);
  const elsewhere = feed != null && shownFeeds.has(feed.id);
  const live = placed && !elsewhere;
  React.useEffect(() => {
    if (content?.kind !== "video" || !live) return;
    let active = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const receiver = new DisplayMedia(display.delegate);
    void receiver.start().then(() => {
      if (!active) return;
      setMedia(receiver);
      setMediaError(null);
    })
      .catch((error) => {
        if (!active) return;
        console.error("[shared-scene] video:", error);
        setMediaError("No picture, trying again");
        retry = setTimeout(() => setAttempt((n) => n + 1), MEDIA_RETRY_MS);
      });
    return () => {
      active = false;
      if (retry) clearTimeout(retry);
      setMedia(null);
      void receiver.dispose().catch(console.error);
    };
  }, [display, live, attempt]);
  const household = feed?.household;
  const { provider, source, sound } = household ?? {};
  const panelId = `instance:${display.delegate.actorId}`;
  React.useEffect(() => {
    if (!live || !provider || !source || !sound) return;
    const post = (type: string) => {
      try {
        PostMan.PostMessage({ target: provider, type, payload: { source, panel: panelId } });
      } catch { /* the provider is shutting down */ }
    };
    post("HOLDSOUND");
    return () => post("RELEASESOUND");
  }, [live, provider, source, sound, panelId]);
  const volume = useSharedSoundVolume(sound);
  const input = useFeedInput(panelId, household, live ? household?.control : undefined, feed);
  // Never this machine's own desktop.
  const onMouse = useDisplayMouseSink(panelId, input, NO_MOUSE, WHOLE);
  const mouseButtonForPointer = React.useCallback(
    (event: Parameters<NonNullable<MouseButtonForPointer>>[0]) => {
      const hand = controllerHandOfPointerState(event.pointerState);
      return hand == null ? undefined : inputSource?.getDesktopMouseButton(hand);
    },
    [inputSource],
  );
  elsewhereRef.current = elsewhere;
  const width = content?.widthMeters ?? 1, height = content?.heightMeters ?? 0.56;
  const centerY = content?.kind === "video" ? (height - 0.5) / 2 : 0;
  const name = content?.name ?? entry.object.id;
  const title = household?.peer ? `${household.peer} · ${name}` : name;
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
        position={[0, centerY, 0]}
        aspect={width / height}
        height={height}
        displayOverlayHostActor={media?.actor}
        virtualDisplayId={panelId}
        workspaceCrop={media?.crop}
        virtualDisplayName={name}
        videoFeed={media?.actor
          ? { feed: panelId, crop: media.crop, opacity: 1 }
          : null}
        onMouse={input ? onMouse : undefined}
        mouseDomain={household?.control ?? panelId}
        mouseButtonForPointer={mouseButtonForPointer}
        onDismiss={onClose}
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
        <group position={[0, -height / 2 - 0.06, 0.03]} userData={{ sharedScreenBar: true }}>
          <Grid
            cols={sound ? 7 : 4}
            rows={1}
            width={unitSpan(sound ? 7 : 4)}
            height={unitSpan(1) * 0.7}
            gap={INNER_GAP}
            padding={INNER_GAP}
            radius={28}
            pixelSize={BAR_PIXEL_SIZE}
          >
            <Cell col={0} row={0} colSpan={3} flexDirection="row" gap={8} paddingX={12}>
              {phase === "locked" && <Icon name="lock" size={24} />}
              <Text color={COLOR.ink} fontSize={18}>
                {mediaError ?? (content?.kind === "video" && !media ? `${title}: loading` : title)}
              </Text>
            </Cell>
            {sound && provider
              ? (
                <Cell col={3} row={0} colSpan={3} shape="round">
                  <GridSlider
                    label="Volume"
                    value={volume}
                    min={0}
                    max={1}
                    step={0.05}
                    formatValue={(v) => v === 0 ? "Muted" : `${Math.round(v * 100)}%`}
                    onChange={(next) => setSharedSoundVolume(provider, sound, next)}
                  />
                </Cell>
              )
              : null}
            <Cell
              col={sound ? 6 : 3}
              row={0}
              shape="round"
              surface="outline"
              onClick={onClose}
            >
              <Text color={COLOR.ink} fontSize={18}>Close</Text>
            </Cell>
          </Grid>
        </group>
      </DisplayInstance>
    </group>
  );
}
const NO_MOUSE: DisplayMouseSink = () => {};

export function RemoteDisplayLayer({ outputs, shownFeeds, inputSource }: {
  /** Others' feeds: where a shared screen's sound and input come from. */
  outputs: readonly WorkspaceOutput[];
  /** Feeds the user's own displays show; those screens don't also show in the world. */
  shownFeeds: ReadonlySet<string>;
  inputSource?: DirectOpenVrInputSource;
}) {
  const entries = React.useSyncExternalStore(subscribeRemoteDisplayScene, remoteDisplayEntries);
  // Closed until its owner shares it again; it stays in the list of feeds.
  const [closed, setClosed] = React.useState<ReadonlySet<string>>(new Set());
  React.useEffect(() => {
    setClosed((current) => {
      const kept = [...current].filter((key) => entries.some((entry) => entry.key === key));
      return kept.length === current.size ? current : new Set(kept);
    });
  }, [entries]);
  return (
    <group userData={{ remoteSharedDisplayLayer: true }}>
      {entries.filter((entry) => entry.display && !closed.has(entry.key)).map((entry) => (
        <RemotePanel
          key={`${entry.key}:${entry.object.delegate}`}
          entry={entry}
          outputs={outputs}
          shownFeeds={shownFeeds}
          inputSource={inputSource}
          onClose={() => setClosed((current) => new Set([...current, entry.key]))}
        />
      ))}
    </group>
  );
}
