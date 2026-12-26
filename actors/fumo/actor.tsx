/**
 * A plush that everyone you share it with sees in the same place, and plays with together
 * (`play.ts`). `deno task actor serve actors/fumo`
 *
 * - Grip: pick it up. Let go while moving to throw it; anyone can catch it in the air.
 * - Trigger: pet it. It squishes, with hearts in the colour of whoever did it.
 * - Two people petting at the same time make it jump.
 *
 * The model is "Deepseek Fumo" by xunbile, CC-BY-4.0 (`LICENSE.txt`), with its textures baked into
 * vertex colours, 36 cm tall.
 */
import { inflateSync } from "node:zlib";
import React from "react";
import * as THREE from "three";
import { useFrame } from "@react-three/fiber/webgpu";
import { type ActorId, actorState, PostMan } from "@petplay/submodules/stageforge/mod.ts";
import { pulseForPointerEvent } from "@petplay/classes/environment/haptics.ts";
import { placeInFrontOfGaze } from "@petplay/classes/environment/gazePlacement.ts";
import type { StartedObject, StartObject } from "@petplay/classes/sceneActors/protocol.ts";
import {
  createSceneSource,
  sceneHost,
  sceneOrigin,
  WorldSpace,
} from "@petplay/classes/sceneActors/sceneSource.tsx";
import { SharedObject } from "@petplay/classes/sceneActors/sharedObject.tsx";
import {
  connectDisplayDelegate,
  createOwnedDisplayDelegate,
  type DisplayPose,
} from "@petplay/classes/sharedScene/displayDelegate.ts";
import { matrixPose, poseMatrix } from "@petplay/classes/sharedScene/worldPose.ts";
import { showSpatialMessage } from "@petplay/classes/toaster.ts";
import { SharedPlay, type Touch } from "./play.ts";

/** Deflated: vertex and index counts (u32), positions, normals (f32×3), colours (u8×3), indices. */
function readModel(): THREE.BufferGeometry {
  const raw = inflateSync(Deno.readFileSync(new URL("./fumo.bin", import.meta.url)));
  const data = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
  const [vertices, indices] = new Uint32Array(data, 0, 2);
  let at = 8;
  const take = (bytes: number) => data.slice(at, at += bytes);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.BufferAttribute(new Float32Array(take(vertices! * 12)), 3),
  );
  geometry.setAttribute(
    "normal",
    new THREE.BufferAttribute(new Float32Array(take(vertices! * 12)), 3),
  );
  geometry.setAttribute(
    "color",
    new THREE.BufferAttribute(new Uint8Array(take(vertices! * 3)), 3, true),
  );
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(take(indices! * 4)), 1));
  geometry.center();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

const model = readModel();
const size = model.boundingBox!.getSize(new THREE.Vector3());

/** Two people's touches this close together count as petting it at the same time. */
const TOGETHER_MS = 1500;
const PARTY_MS = 1100;
const HEARTS = 36;
const WORDS = ["fumo!", "yay!", "♥", "ehehe", "fumo fumo", "more!"];

const heartShape = new THREE.Shape();
heartShape.moveTo(0, -0.5);
heartShape.bezierCurveTo(-0.9, 0.1, -0.5, 0.75, 0, 0.3);
heartShape.bezierCurveTo(0.5, 0.75, 0.9, 0.1, 0, -0.5);
const heartGeometry = new THREE.ExtrudeGeometry(heartShape, {
  depth: 0.18,
  bevelEnabled: false,
  curveSegments: 6,
});

type Heart = { born: number; life: number; from: THREE.Vector3; drift: THREE.Vector3; hue: number };

/** What the plush is doing now; every copy works this out from the same touches. */
const mood = {
  squish: 0,
  squishSpeed: 0,
  partyAt: -Infinity,
  hearts: [] as Heart[],
  touches: 0,
  touchedAt: new Map<string, number>(),
};
let play: SharedPlay | null = null;
let said = 0, saidAt = -Infinity;

/** The same colour for a person on every machine. */
function hueOf(id: string): number {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return (hash % 360) / 360;
}

function addHearts(count: number, at: THREE.Vector3, hue: (i: number) => number, spread: number) {
  const now = performance.now();
  for (let i = 0; i < count; i++) {
    mood.hearts.push({
      born: now + i * 25,
      life: 900 + Math.random() * 600,
      from: at.clone(),
      drift: new THREE.Vector3(
        (Math.random() - 0.5) * spread,
        0.18 + Math.random() * 0.2,
        (Math.random() - 0.5) * spread,
      ),
      hue: hue(i),
    });
  }
  mood.hearts.splice(0, mood.hearts.length - HEARTS);
}

function onTouch({ by, mine, at }: Touch): void {
  const now = performance.now();
  mood.touches++;
  mood.squishSpeed += 9;
  addHearts(6, new THREE.Vector3(...at), () => hueOf(by), 0.25);
  const together = [...mood.touchedAt].some(([id, t]) => id !== by && now - t < TOGETHER_MS);
  mood.touchedAt.set(by, now);
  if (together && now - mood.partyAt > PARTY_MS) {
    mood.partyAt = now;
    addHearts(24, new THREE.Vector3(0, size.y * 0.3, 0), (i) => i / 24, 0.9);
  }
  if (mine) say(together ? "FUMO!!" : WORDS[said % WORDS.length]!);
  wake(3);
}

/** Only for who touched it: their copy knows where the world is at this moment. */
function say(text: string): void {
  const now = performance.now();
  if (!play || now - saidAt < 450) return;
  saidAt = now;
  said++;
  const pose = play.presentationPose();
  const at = new THREE.Vector3(...pose.position);
  at.y += size.y * 0.62 * pose.scale[1];
  const origin = sceneOrigin();
  if (origin) at.applyMatrix4(new THREE.Matrix4().fromArray(origin as number[]));
  void showSpatialMessage({
    id: `fumo-${said}`,
    group: "fumo",
    style: "chat",
    text,
    position: at.toArray(),
    seconds: 1.6,
    sound: "bubble3",
  });
}

/** Moves on a frame; false when there is nothing left to move. */
function animate(body: THREE.Group, hearts: (THREE.Mesh | null)[], dt: number): boolean {
  const now = performance.now();
  // A spring: a touch pushes it down, and it wobbles back.
  mood.squishSpeed += (-mood.squish * 260 - mood.squishSpeed * 11) * dt;
  mood.squish = Math.max(-0.4, Math.min(0.8, mood.squish + mood.squishSpeed * dt));
  const party = (now - mood.partyAt) / PARTY_MS;
  const partying = party < 1;
  const hop = partying ? Math.abs(Math.sin(party * Math.PI * 2)) * 0.22 * (1 - party * 0.5) : 0;
  body.scale.set(1 + mood.squish * 0.35, 1 - mood.squish * 0.55, 1 + mood.squish * 0.35);
  body.position.y = hop - (1 - body.scale.y) * size.y / 2;
  body.rotation.y = partying ? (1 - (1 - party) ** 3) * Math.PI * 4 : 0;
  body.rotation.z = mood.squish * 0.15;

  mood.hearts = mood.hearts.filter(({ born, life }) => now - born < life);
  hearts.forEach((mesh, i) => {
    if (!mesh) return;
    const heart = mood.hearts[i];
    const age = heart ? (now - heart.born) / heart.life : -1;
    mesh.visible = age >= 0;
    if (!heart || age < 0) return;
    mesh.position.copy(heart.from).addScaledVector(heart.drift, 1 - (1 - age) ** 2);
    mesh.rotation.y = age * 5 + i;
    mesh.scale.setScalar(0.045 * Math.sin(Math.min(1, age * 1.15 + 0.12) * Math.PI));
    (mesh.material as THREE.MeshBasicMaterial).color.setHSL(heart.hue, 0.9, 0.62);
  });
  const still = Math.abs(mood.squish) < 1e-3 && Math.abs(mood.squishSpeed) < 1e-2;
  if (still) mood.squish = mood.squishSpeed = 0;
  return !still || partying || mood.hearts.length > 0;
}

function Fumo() {
  const root = React.useRef<THREE.Group>(null);
  const body = React.useRef<THREE.Group>(null);
  const hearts = React.useRef<(THREE.Mesh | null)[]>([]);
  useFrame((_, dt) => {
    if (body.current && animate(body.current, hearts.current, Math.min(dt, 0.02))) wake(3);
  });
  const pet = (event: { point: THREE.Vector3; stopPropagation: () => void }) => {
    if (!play || !root.current || play.inMyHand()) return;
    event.stopPropagation();
    pulseForPointerEvent(event, "click");
    play.touch(root.current.worldToLocal(event.point.clone()).toArray());
  };
  // `GrabBox` leaves triggers to what is inside it.
  const touchable = {
    pointerEvents: "auto",
    pointerEventsType: { allow: "ray" },
    onPointerDown: pet,
  } as Record<string, unknown>;
  return (
    <group ref={root}>
      <group ref={body}>
        <mesh geometry={model}>
          <meshStandardMaterial
            vertexColors
            roughness={0.85}
            metalness={0}
            side={THREE.DoubleSide}
          />
        </mesh>
      </group>
      <mesh {...touchable}>
        <boxGeometry args={[size.x, size.y, size.z]} />
        {/* Both sides: a hand can be inside it. */}
        <meshBasicMaterial colorWrite={false} depthWrite={false} side={THREE.DoubleSide} />
      </mesh>
      {Array.from({ length: HEARTS }, (_, i) => (
        <mesh
          key={i}
          ref={(mesh: THREE.Mesh | null) => void (hearts.current[i] = mesh)}
          geometry={heartGeometry}
          visible={false}
        >
          <meshBasicMaterial toneMapped={false} side={THREE.DoubleSide} />
        </mesh>
      ))}
    </group>
  );
}

// The actor: the owner's plush, or a copy of someone else's (`objectActor.tsx`, with `play`).

type Snapshot = { start: StartObject; pose: DisplayPose | null };
/** Frames that cover the replay of someone else's motion. */
const FOLLOW_FRAMES = 30;

/**
 * Asks for more frames once the one that may be running is over: up to v0.0.87 a wake from inside a
 * frame starts the next one at once, hundreds a second, each of them sent to everyone.
 */
const wake = (frames: number) => queueMicrotask(() => scene.wake(frames));

let started: StartObject | null = null;
let unsubscribe: (() => void) | null = null;
const scene = createSceneSource({
  // Stays where it is in the room when the world's coordinates come or go.
  onOriginKnown: (before, after) => {
    if (play && !started?.owner) {
      void moveTo(rebase(play.snapshot().pose, before, after)).catch(console.error);
    }
  },
});

/** A pose in another frame: both matrices are frame → room. */
function rebase(pose: DisplayPose, from: number[] | null, to: number[] | null): DisplayPose {
  const matrix = poseMatrix(pose);
  if (from) matrix.premultiply(new THREE.Matrix4().fromArray(from));
  if (to) matrix.premultiply(new THREE.Matrix4().fromArray(to).invert());
  return matrixPose(matrix);
}

async function moveTo(pose: DisplayPose): Promise<boolean> {
  if (!play) return false;
  if (!(await play.beginGrab()).ok) return false;
  play.endGrab(pose);
  return true;
}

/** In reach in front of the head, facing it, upright. */
function inFront(): DisplayPose {
  const head = sceneHost()?.headPose;
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  placeInFrontOfGaze(
    new THREE.Vector3(...(head?.position ?? [0, 1.5, 0])),
    new THREE.Quaternion(...(head?.quaternion ?? [0, 0, 0, 1])),
    0.7,
    -0.25,
    position,
    quaternion,
  );
  const yaw = new THREE.Euler().setFromQuaternion(quaternion, "YXZ").y;
  quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
  const room = matrixPose(
    new THREE.Matrix4().compose(position, quaternion, new THREE.Vector3(1, 1, 1)),
  );
  return rebase(room, null, sceneOrigin() as number[] | null);
}

/** The height of this user's floor in the plush's coordinates. */
function floor(): number {
  const origin = sceneOrigin();
  return origin ? -origin[13]! / origin[5]! : 0;
}

async function connect(owner: string | null, pose: DisplayPose | null): Promise<StartedObject> {
  const delegate = owner
    ? await connectDisplayDelegate(owner as ActorId)
    : createOwnedDisplayDelegate("fumo", pose ?? inFront(), { canGrab: () => true });
  await delegate.ready;
  unsubscribe?.();
  const previous = play;
  const next = play = new SharedPlay(delegate, { halfHeight: size.y / 2, floor, onTouch });
  unsubscribe = next.subscribe(() => wake(FOLLOW_FRAMES));
  await scene.render(
    <WorldSpace>
      <SharedObject delegate={next} size={[size.x, size.y, size.z]}>
        <Fumo />
      </SharedObject>
    </WorldSpace>,
  );
  await previous?.dispose();
  return { delegate: next.actorId };
}

async function start(payload: StartObject, pose: DisplayPose | null): Promise<StartedObject> {
  started = payload;
  await scene.start(payload.webxr, payload.sourceId);
  return await connect(payload.owner, pose);
}

new PostMan(actorState({ name: "fumo" }), {
  ...scene.handlers,
  START: (payload: StartObject) => start(payload, null),
  /** The owner is another delegate now. `reconnect` false: a replacement is about to follow it. */
  SETOWNER: async (payload: { owner: string; reconnect: boolean }) => {
    if (!started) throw new Error("not started");
    started.owner = payload.owner;
    if (payload.reconnect) await connect(payload.owner, null);
    return true;
  },
  /** Puts it in front of this user. */
  BRING: () => moveTo(inFront()),
  /** For tests: pets it, as a trigger press does. */
  PET: () => play?.touch([0, size.y / 2, 0]) ?? true,
  STATUS: () => ({
    name: "fumo",
    owner: started?.owner ?? null,
    delegate: play?.actorId ?? null,
    pose: play?.snapshot().pose ?? null,
    heldBy: play?.snapshot().grab?.name ?? null,
    worldKnown: sceneOrigin() !== null,
    touches: mood.touches,
    touchedBy: [...mood.touchedAt.keys()],
    partying: performance.now() - mood.partyAt < PARTY_MS,
    scene: scene.stats(),
  }),
  __SNAPSHOT__: (): Snapshot | null =>
    started && { start: started, pose: play?.snapshot().pose ?? null },
  __RESTORE__: async (snapshot: Snapshot | null) => {
    if (snapshot) await start(snapshot.start, snapshot.pose);
    return true;
  },
  __SHUTDOWN__: () => scene.stop(),
});
