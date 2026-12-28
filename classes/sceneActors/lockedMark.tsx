/**
 * "Someone else has this": a lock with their name that floats up from the spot and fades away.
 *
 * ```tsx
 * if (!shared.set({ on: !on })) showLocked(event, shared.holder("on")?.name);
 * ```
 *
 * `runObjectActor` draws them; another actor renders one {@link LockedMarks} under its `WorldSpace`.
 */
import React from "react";
import * as THREE from "three";
import { useFrame } from "@react-three/fiber/webgpu";
import { ViewerFacingBadge } from "../environment/grabbox.tsx";
import { participantColor } from "../environment/sharedPointers.tsx";
import { COLOR } from "../environment/ui/tokens.ts";
import { wakeScene } from "./sceneSource.tsx";

const LIFE_MS = 1400;
const RISE_METERS = 0.06;
/** Trying again and again, or a slider that asks every frame, does not make a cloud of them. */
const AGAIN_MS = 700;
const MAX_MARKS = 4;
/** Redrawn this often while it fades. */
const FADE_STEPS = 12;

type Mark = { id: number; born: number; at: THREE.Vector3; name: string | null };
let marks: readonly Mark[] = [];
let lastId = 0;
const listeners = new Set<() => void>();
function update(next: readonly Mark[]): void {
  marks = next;
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** `where`: the event of the press or grab that was refused, or an object. `name`: who has it. */
export function showLocked(
  where: { point?: { x: number; y: number; z: number } } | THREE.Object3D,
  name?: string | null,
): void {
  const now = performance.now();
  const last = marks.at(-1);
  if (last && now - last.born < AGAIN_MS) return;
  const at = new THREE.Vector3();
  if ("isObject3D" in where) where.getWorldPosition(at);
  else if (where.point) at.set(where.point.x, where.point.y, where.point.z);
  else return;
  update([...marks.slice(1 - MAX_MARKS), { id: ++lastId, born: now, at, name: name ?? null }]);
  wakeScene(4);
}

/** How many are up, for tests. */
export const lockedMarks = (): number => marks.length;

/** How far it is, 0 to 1: up quickly and then slower, and fading in the second half. */
export function markAt(age: number): { rise: number; opacity: number } {
  const t = Math.max(0, Math.min(1, age));
  return { rise: 1 - (1 - t) ** 2, opacity: t < 0.5 ? 1 : 1 - (t - 0.5) * 2 };
}

export function LockedMarks() {
  const all = React.useSyncExternalStore(subscribe, () => marks);
  return <>{all.map((mark) => <LockedMark key={mark.id} mark={mark} />)}</>;
}

function LockedMark({ mark }: { mark: Mark }) {
  const group = React.useRef<THREE.Group>(null);
  /** Where it began, in the world, so that it stays there while its viewer walks. */
  const start = React.useRef<THREE.Vector3 | null>(null);
  const [opacity, setOpacity] = React.useState(1);
  useFrame(() => {
    const object = group.current;
    if (!object?.parent) return;
    start.current ??= object.parent.worldToLocal(mark.at.clone());
    const age = (performance.now() - mark.born) / LIFE_MS;
    if (age >= 1) return update(marks.filter((other) => other !== mark));
    const now = markAt(age);
    object.position.copy(start.current);
    object.position.y += now.rise * RISE_METERS;
    const step = Math.ceil(now.opacity * FADE_STEPS) / FADE_STEPS;
    if (step !== opacity) setOpacity(step);
    wakeScene(4);
  });
  return (
    <group ref={group}>
      <ViewerFacingBadge
        icon="lock"
        color={COLOR.dangerBright}
        background={COLOR.danger}
        sizePixels={80}
        lift={0.05}
        opacity={opacity}
        label={mark.name}
        labelColor={mark.name ? participantColor(mark.name) : undefined}
      />
    </group>
  );
}
