/** Text at places in the scene (`spatialMessages`): notices, chat lines and nameplates. */
import React, { useEffect, useRef, useSyncExternalStore } from "react";
import * as THREE from "three/webgpu";
import { useFrame } from "@react-three/fiber/webgpu";
import { Container } from "@petplay/submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { useSpatialAudio } from "@petplay/classes/environment/spatialAudio.tsx";
import {
  type SpatialMessageContribution,
  spatialMessages,
} from "@petplay/classes/mods/contributions.ts";
import { headCamera } from "./hud.tsx";
import { NoticeBox, ShadowText, useLines } from "./look.tsx";
import { cueFor } from "./sounds.ts";
import { getConfig, subscribeConfig } from "./store.ts";

const PIXEL_SIZE = 0.00117;
const NAMEPLATE_FONT_SIZE = 29;
/** Up to here text has its natural size; further away it shrinks slower than its surroundings. */
const NATURAL_DISTANCE = 1.5;
const FAR_GROWTH = 0.7;
const HIDE_DISTANCE = 40;
/** Positions often arrive slower than frames; the text eases to each over about this long (s). */
const EASE_S = 0.06;
/** A jump this long (m) is a new place, not a movement. */
const JUMP = 2;

export function SpatialMessages() {
  const messages = spatialMessages.use();
  const enabled = useSyncExternalStore(subscribeConfig, getConfig, getConfig).spatial;
  if (!enabled) return null;
  const groups = new Map<string, SpatialMessageContribution[]>();
  for (const message of messages) {
    const key = message.group ?? `message:${message.id}`;
    groups.set(key, [...groups.get(key) ?? [], message]);
  }
  return <>{[...groups].map(([key, members]) => <Stack key={key} messages={members} />)}</>;
}

const scratch = {
  target: new THREE.Vector3(),
  head: new THREE.Vector3(),
  matrix: new THREE.Matrix4(),
  up: new THREE.Vector3(0, 1, 0),
};

/** The messages at one place, the nameplate lowest and the newest line right above it. */
function Stack({ messages }: { messages: SpatialMessageContribution[] }) {
  const group = useRef<THREE.Group>(null);
  const shown = useRef(false);
  const audio = useSpatialAudio();

  useFrame((state, delta) => {
    const node = group.current;
    if (!node) return;
    // Whoever spoke last knows best where the speaker is.
    const { position } = messages[messages.length - 1]!;
    const at = typeof position === "function" ? position() : position;
    if (!at) {
      node.visible = shown.current = false;
      return;
    }
    scratch.target.set(at[0], at[1], at[2]);
    if (!shown.current || node.position.distanceTo(scratch.target) > JUMP) {
      node.position.copy(scratch.target);
    } else {
      node.position.lerp(scratch.target, 1 - Math.exp(-delta / EASE_S));
    }
    const camera = headCamera(state);
    camera.updateWorldMatrix(true, false);
    scratch.head.setFromMatrixPosition(camera.matrixWorld);
    const distance = scratch.head.distanceTo(node.position);
    node.visible = shown.current = distance < HIDE_DISTANCE && distance > 1e-3;
    // The mod's components sit at the scene's root, so local is world here.
    node.quaternion.setFromRotationMatrix(
      scratch.matrix.lookAt(scratch.head, node.position, scratch.up),
    );
    node.scale.setScalar(
      getConfig().size * Math.max(1, distance / NATURAL_DISTANCE) ** FAR_GROWTH,
    );
  });

  const noisy = messages.filter((message) => message.sound).map((message) => message.id).join("\n");
  const played = useRef(new Set<string>());
  useEffect(() => {
    const ids = new Set(noisy === "" ? [] : noisy.split("\n"));
    for (const message of messages) {
      if (!ids.has(message.id) || played.current.has(message.id)) continue;
      const at = typeof message.position === "function" ? message.position() : message.position;
      if (at) {
        void cueFor(message.kind ?? "generic", message.sound).then((cue) =>
          audio?.playAtObject(cue, group.current, at, getConfig().volume)
        );
      }
    }
    played.current = ids;
  }, [noisy, audio]);

  const lines = messages.filter((message) => message.style !== "nameplate");
  const names = messages.filter((message) => message.style === "nameplate");
  return (
    <group ref={group} visible={false} userData={{ spatialMessages: true }}>
      <Container
        pixelSize={PIXEL_SIZE}
        anchorX="center"
        anchorY="bottom"
        flexDirection="column"
        alignItems="center"
        gap={4}
        pointerEventsType={() => false}
      >
        {lines.map((message) => <Line key={message.id} message={message} />)}
        {names.map((message) => (
          <ShadowText key={message.id} color={message.color} fontSize={NAMEPLATE_FONT_SIZE}>
            {message.text}
          </ShadowText>
        ))}
      </Container>
    </group>
  );
}

function Line({ message }: { message: SpatialMessageContribution }) {
  const content = useLines(message.text);
  if (!content) return null;
  return (
    <NoticeBox
      content={content}
      color={message.color}
      icon={message.icon}
      kind={message.style === "chat" ? undefined : message.kind ?? "generic"}
    />
  );
}
