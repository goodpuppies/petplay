/**
 * The notices, fixed to the head near a corner of the view. Each is a panel of its own, so SteamVR
 * moves it with the head (`renderTrackingAnchor`) and its flight redraws nothing.
 */
import React, { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import * as THREE from "three/webgpu";
import { createPortal, useFrame, useThree } from "@react-three/fiber/webgpu";
import { useSpatialAudio } from "@petplay/classes/environment/spatialAudio.tsx";
import type { Corner } from "./config.ts";
import { boxSize, NoticeBox, useLines } from "./look.tsx";
import { NoticeMotion } from "./motion.ts";
import type { Notice } from "./notices.ts";
import { cueFor } from "./sounds.ts";
import { getConfig, notices, setPlayer, subscribeConfig } from "./store.ts";

/** Metres to the panel, and metres per UI pixel there. */
const DISTANCE = 1;
const PIXEL_SIZE = 0.00084;
/** Where the stack's outer corner is, off the middle of the view: inside every headset's lenses. */
const YAW = THREE.MathUtils.degToRad(27);
const PITCH_DOWN = THREE.MathUtils.degToRad(17);
const PITCH_UP = THREE.MathUtils.degToRad(14);
const GAP = 5;

type Placed = { group: THREE.Group; width: number; height: number; motion: NoticeMotion };

export function headCamera(
  state: { camera: unknown; renderer: unknown },
): THREE.Camera {
  const xr = (state.renderer as {
    xr?: { isPresenting?: boolean; getCamera?: () => THREE.Camera };
  }).xr;
  return xr?.isPresenting && xr.getCamera ? xr.getCamera() : state.camera as THREE.Camera;
}

/** Where the stack starts, facing the eyes. */
export function cornerPose(
  corner: Corner,
): { position: [number, number, number]; rotation: [number, number, number, "YXZ"] } {
  const yaw = corner.endsWith("right") ? YAW : -YAW;
  const pitch = corner.startsWith("top") ? PITCH_UP : -PITCH_DOWN;
  return {
    position: [
      DISTANCE * Math.sin(yaw) * Math.cos(pitch),
      DISTANCE * Math.sin(pitch),
      -DISTANCE * Math.cos(yaw) * Math.cos(pitch),
    ],
    rotation: [pitch, -yaw, 0, "YXZ"],
  };
}

export function Hud() {
  const list = useSyncExternalStore(notices.subscribe, notices.get, notices.get);
  const config = useSyncExternalStore(subscribeConfig, getConfig, getConfig);
  const scene = useThree((state) => state.scene);
  const audio = useSpatialAudio();
  const head = useRef<THREE.Group>(null);
  const stack = useRef<THREE.Group>(null);
  const placed = useRef(new Map<number, Placed>());
  const inverse = useRef(new THREE.Matrix4());
  const pose = useMemo(() => cornerPose(config.corner), [config.corner]);

  useEffect(() => {
    setPlayer((kind) =>
      audio?.playAtObject(cueFor(kind), stack.current, undefined, getConfig().volume)
    );
    return () => setPlayer(null);
  }, [audio]);

  useFrame((state, delta) => {
    const group = head.current;
    if (!group) return;
    const camera = headCamera(state);
    camera.updateWorldMatrix(true, false);
    if (group.parent) inverse.current.copy(group.parent.matrixWorld).invert();
    group.matrix.copy(inverse.current).multiply(camera.matrixWorld);

    const now = performance.now();
    notices.tick(now);
    const out = config.corner.endsWith("right") ? 1 : -1;
    const up = config.corner.startsWith("top") ? -1 : 1;
    let height = 0;
    for (const notice of notices.get()) {
      const item = placed.current.get(notice.key);
      if (!item) continue;
      item.motion.step(delta, height, notice.expiresAt - now);
      const [x, y] = item.motion.at();
      // The column's outer edge is at x = 0, its first notice's edge at y = 0.
      item.group.position.set(
        out * (x - item.width / 2) * PIXEL_SIZE,
        up * (y + item.height / 2) * PIXEL_SIZE,
        0,
      );
      item.group.visible = true;
      height += item.height + GAP;
    }
    group.updateMatrixWorld(true);
  }, { enabled: list.length > 0 });

  if (!config.hud) return null;
  return createPortal(
    <group
      ref={head}
      matrixAutoUpdate={false}
      userData={{ renderTrackingAnchor: "head", hudMessages: true }}
    >
      <group ref={stack} position={pose.position} rotation={pose.rotation} scale={config.size}>
        {list.map((notice) => (
          <NoticeItem key={notice.key} notice={notice} placed={placed.current} />
        ))}
      </group>
    </group>,
    scene,
  );
}

function NoticeItem({ notice, placed }: { notice: Notice; placed: Map<number, Placed> }) {
  const group = useRef<THREE.Group>(null);
  const text = notice.count > 1 ? `${notice.text} (x${notice.count})` : notice.text;
  const content = useLines(text);
  const [width, height] = content
    ? boxSize(content, { progress: notice.progress !== undefined })
    : [0, 0];

  // The motion outlives a change of text, so an updated notice stays where it is.
  useEffect(() => {
    if (!group.current || width === 0) return;
    const item = placed.get(notice.key);
    if (item) Object.assign(item, { width, height });
    else {
      placed.set(notice.key, {
        group: group.current,
        width,
        height,
        motion: new NoticeMotion(width),
      });
    }
  }, [placed, notice.key, width, height]);
  useEffect(() => () => void placed.delete(notice.key), [placed, notice.key]);

  // Hidden until the first frame has placed it.
  return (
    <group ref={group} visible={false}>
      {content && (
        <NoticeBox
          content={content}
          kind={notice.kind}
          icon={notice.icon}
          progress={notice.progress}
          pixelSize={PIXEL_SIZE}
        />
      )}
    </group>
  );
}
