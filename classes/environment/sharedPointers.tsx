/**
 * Shared lasers: this participant's laser on a shared display is sent to the others through the
 * display's delegate, and theirs are drawn here as a beam, a cursor and a name label in a colour
 * derived from the name (so everyone sees the same person in the same colour).
 *
 * Positions travel in the display's own frame (`frame`: the object whose world pose is the display
 * pose), so a cursor lands on the same content for everyone whatever their origin alignment.
 */
import React from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useFrame } from "@react-three/fiber/webgpu";
import type { DisplayDelegate, Vec3 } from "../sharedScene/displayDelegate.ts";
import { Container } from "../../submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { ViewerFacing } from "./grabbox.tsx";
import { Text } from "./ui/text.tsx";
import { COLOR } from "./ui/tokens.ts";
import { useSetting } from "../settings.ts";
import { PETPLAY_RENDER_PROPS_KEY, type PetplayRenderProps } from "../renderProps.ts";

/** A stable, distinct colour per participant name: FNV-1a hash to a hue, fixed saturation/lightness. */
export function participantColor(name: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const hue = (hash >>> 0) % 360;
  return `#${new THREE.Color().setHSL(hue / 360, 0.8, 0.6).getHexString()}`;
}

/** At most this often per display (ms); a leave is always sent at once. */
const POINTER_SEND_MS = 33;
const lastSent = new WeakMap<DisplayDelegate, number>();
const sentPointer = new WeakSet<DisplayDelegate>();

type LaserEvent = {
  pointerType: string;
  point: { x: number; y: number; z: number };
  pointerPosition?: { x: number; y: number; z: number };
};

/** Laser-like pointers only: a squeeze/touch grab is shown by the panel moving, not a cursor. */
const SHARED_POINTER_TYPES = new Set(["ray", "screen-mouse", "mouse"]);

/**
 * Report this participant's laser on `delegate`'s display from a pointer event (move), or `null`
 * when it leaves. `frame` is the object whose world pose is the display pose.
 */
export function reportSharedPointer(
  delegate: DisplayDelegate | null | undefined,
  frame: import("three").Object3D | null | undefined,
  event: LaserEvent | null,
): void {
  if (!delegate) return;
  if (!event || !frame) {
    if (sentPointer.delete(delegate)) delegate.pointer(null);
    return;
  }
  if (!SHARED_POINTER_TYPES.has(event.pointerType)) return;
  const now = performance.now();
  if (now - (lastSent.get(delegate) ?? -Infinity) < POINTER_SEND_MS) return;
  lastSent.set(delegate, now);
  sentPointer.add(delegate);
  const object = frame as unknown as THREE.Object3D;
  const at = object.worldToLocal(new THREE.Vector3(event.point.x, event.point.y, event.point.z));
  const from = event.pointerPosition
    ? object.worldToLocal(
      new THREE.Vector3(event.pointerPosition.x, event.pointerPosition.y, event.pointerPosition.z),
    )
    : null;
  delegate.pointer(at.toArray() as Vec3, from ? from.toArray() as Vec3 : null);
}

/** Every other participant's laser on `delegate`'s display. Render anywhere under the scene. */
export function RemotePointers(
  { delegate, frameRef }: {
    delegate: DisplayDelegate;
    frameRef: React.RefObject<import("three").Object3D | null>;
  },
) {
  const key = React.useSyncExternalStore(
    React.useCallback((listener: () => void) => delegate.subscribePointers(listener), [delegate]),
    () => delegate.pointers().map((pointer) => `${pointer.id}\u0000${pointer.name}`).join("\n"),
  );
  if (!key) return null;
  return (
    <>
      {key.split("\n").map((entry) => {
        const [id, name] = entry.split("\u0000");
        return (
          <RemotePointer key={id} id={id} name={name} delegate={delegate} frameRef={frameRef} />
        );
      })}
    </>
  );
}

/**
 * Like the local laser (petplayXrController.tsx): in native overlay mode the eye image is a
 * projection layer that SteamVR draws behind every quad, the panels included, so the beam and
 * cursor are promoted to pointer quads; in the eye pass they draw over UI.
 */
const POINTER_RENDER_PROPS: PetplayRenderProps = { overlayRole: "pointer" };
const POINTER_USER_DATA = {
  raythreeHudOverUi: true,
  [PETPLAY_RENDER_PROPS_KEY]: POINTER_RENDER_PROPS,
};
/** Pointer updates arrive at up to 30 Hz; ease toward each over about this long (s). */
const POINTER_SMOOTHING_S = 0.05;
const BEAM_RADIUS = 0.0025;
const CURSOR_RADIUS = 0.012;
// Shapes the native pointer quads recognise (nativeOverlayPanels.ts `nativePointerQuad`): a beam is
// long along local Z (a unit box scaled to width x width x length, like the local laser), a
// cursor is flat (a disc; the quad turns it to face the head).
const beamGeometry = new THREE.BoxGeometry(1, 1, 1);
const cursorGeometry = new THREE.CircleGeometry(1, 20);
const BEAM_AXIS = new THREE.Vector3(0, 0, 1);
const scratch = {
  at: new THREE.Vector3(),
  from: new THREE.Vector3(),
  mid: new THREE.Vector3(),
  direction: new THREE.Vector3(),
  quaternion: new THREE.Quaternion(),
  scale: new THREE.Vector3(),
  world: new THREE.Matrix4(),
  parentInverse: new THREE.Matrix4(),
};

/** Place `object` (a direct child of its parent) at a world transform. */
function setWorld(
  object: THREE.Object3D,
  position: THREE.Vector3,
  quaternion: THREE.Quaternion,
  scale: THREE.Vector3,
): void {
  const parent = object.parent;
  if (!parent) return;
  scratch.world.compose(position, quaternion, scale);
  scratch.parentInverse.copy(parent.matrixWorld).invert();
  scratch.world.premultiply(scratch.parentInverse);
  scratch.world.decompose(object.position, object.quaternion, object.scale);
}

function RemotePointer(
  { id, name, delegate, frameRef }: {
    id: string;
    name: string;
    delegate: DisplayDelegate;
    frameRef: React.RefObject<import("three").Object3D | null>;
  },
) {
  const color = participantColor(name);
  const material = React.useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.85,
        toneMapped: false,
        depthWrite: false,
      }),
    [color],
  );
  React.useEffect(() => () => material.dispose(), [material]);
  const beam = React.useRef<THREE.Mesh>(null);
  const cursor = React.useRef<THREE.Mesh>(null);
  const label = React.useRef<THREE.Group>(null);
  const showName = useSetting("sharedPointerNames");
  // Smoothed hit point and ray origin in the display frame; null until the pointer first shows.
  const smoothed = React.useRef<{ at: THREE.Vector3; from: THREE.Vector3 | null } | null>(null);
  useFrame((_state, delta) => {
    const frame = frameRef.current as unknown as THREE.Object3D | null;
    const pointer = delegate.pointers().find((candidate) => candidate.id === id);
    const visible = !!frame && !!pointer;
    for (const object of [beam.current, cursor.current, label.current]) {
      if (object) object.visible = visible;
    }
    if (!frame || !pointer || !beam.current || !cursor.current || !label.current) {
      smoothed.current = null;
      return;
    }
    const alpha = 1 - Math.exp(-Math.max(0, delta) / POINTER_SMOOTHING_S);
    const target = scratch.from.set(...pointer.at);
    if (!smoothed.current) {
      smoothed.current = {
        at: target.clone(),
        from: pointer.from ? new THREE.Vector3(...pointer.from) : null,
      };
    } else {
      smoothed.current.at.lerp(target, alpha);
      if (!pointer.from) smoothed.current.from = null;
      else if (!smoothed.current.from) smoothed.current.from = new THREE.Vector3(...pointer.from);
      else smoothed.current.from.lerp(target.set(...pointer.from), alpha);
    }
    const local = smoothed.current;
    frame.updateWorldMatrix(true, false);
    frame.localToWorld(scratch.at.copy(local.at));
    cursor.current.parent?.updateWorldMatrix(true, false);
    setWorld(
      cursor.current,
      scratch.at,
      scratch.quaternion.identity(),
      scratch.scale.setScalar(CURSOR_RADIUS),
    );
    setWorld(
      label.current,
      scratch.mid.copy(scratch.at).add(scratch.direction.set(0, 0.04, 0)),
      scratch.quaternion.identity(),
      scratch.scale.setScalar(1),
    );
    if (!local.from) {
      beam.current.visible = false;
      return;
    }
    frame.localToWorld(scratch.from.copy(local.from));
    scratch.direction.subVectors(scratch.at, scratch.from);
    const length = scratch.direction.length();
    if (length < 1e-4) {
      beam.current.visible = false;
      return;
    }
    scratch.mid.addVectors(scratch.at, scratch.from).multiplyScalar(0.5);
    scratch.quaternion.setFromUnitVectors(BEAM_AXIS, scratch.direction.normalize());
    setWorld(
      beam.current,
      scratch.mid,
      scratch.quaternion,
      scratch.scale.set(BEAM_RADIUS * 2, BEAM_RADIUS * 2, length),
    );
  });
  return (
    <group userData={{ sharedPointer: id, sharedPointerName: name }}>
      <mesh
        ref={beam}
        geometry={beamGeometry}
        material={material}
        raycast={() => {}}
        userData={POINTER_USER_DATA}
      />
      <mesh
        ref={cursor}
        geometry={cursorGeometry}
        material={material}
        raycast={() => {}}
        userData={POINTER_USER_DATA}
      />
      <group ref={label}>
        {showName && (
          <ViewerFacing tag="pointer-name">
            <Container
              pixelSize={0.001}
              paddingX={10}
              paddingY={4}
              borderRadius={10}
              backgroundColor={COLOR.ground}
              backgroundOpacity={0.6}
              {...({ pointerEvents: "none" } as Record<string, unknown>)}
            >
              <Text fontSize={22} color={color}>{name}</Text>
            </Container>
          </ViewerFacing>
        )}
      </group>
    </group>
  );
}
