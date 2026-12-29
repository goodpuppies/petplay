/** The pictures that were taken, each in a window where its frame was, with what can be done with it. */
import React, { useEffect, useRef, useState } from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useFrame } from "@react-three/fiber/webgpu";
import { Container } from "@petplay/submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { measureMsdfTextNow } from "@petplay/submodules/threewebxrwebgpudeno/msdf-text.tsx";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";
import { GrabBox, GRABBOX_CHROME_THICKNESS } from "@petplay/classes/environment/grabbox.tsx";
import { Cell, Grid } from "@petplay/classes/environment/ui/grid.tsx";
import { Icon, type IconName } from "@petplay/classes/environment/ui/icons.tsx";
import { UiImage } from "@petplay/classes/environment/ui/image.tsx";
import { drawableText, Text } from "@petplay/classes/environment/ui/text.tsx";
import { COLOR } from "@petplay/classes/environment/ui/tokens.ts";
import { truncateTextSync } from "@petplay/classes/environment/ui/wrapText.ts";
import { onModMessage } from "@petplay/classes/mods/modMessages.ts";
import { type Code, linkLabel } from "./codes.ts";
import { appeared, endShot } from "./flash.ts";
import { type PicturePlace, PICTURES_CHANNEL, windowLayout } from "./frame.ts";

export type ShownPicture = {
  id: number;
  /** The shot's `at`. */
  taken: number;
  /** A PNG file. */
  path: string;
  width: number;
  height: number;
  place: PicturePlace;
};
export type PictureMessage =
  | { kind: "picture"; picture: ShownPicture }
  | { kind: "codes"; id: number; codes: Code[] };

/** A picture nobody keeps goes away after this long, not counting while a laser is on it. */
const SHOWN_MS = 10_000;
/** Moving the window this far keeps it. */
const MOVED = 0.02;
const DEPTH = 0.02;
const TEXT_SIZE = 18;

async function ask(type: string, payload: unknown): Promise<boolean> {
  const target = await PostMan.find("hands_frame");
  if (!target) return false;
  return await PostMan.PostMessage({ target, type, payload }, true) === true;
}

type Outcome = "ready" | "busy" | "done" | "failed";

function Action({ col, icon, text, done, run }: {
  col: number;
  icon: IconName;
  text: string;
  done: string;
  run: () => Promise<boolean>;
}) {
  const [outcome, setOutcome] = useState<Outcome>("ready");
  const press = () => {
    if (outcome === "busy") return;
    setOutcome("busy");
    run().catch(() => false).then((ok) => setOutcome(ok ? "done" : "failed"));
  };
  return (
    <Button
      col={col}
      icon={outcome === "done" ? "check" : icon}
      text={outcome === "done" ? done : outcome === "failed" ? "Failed" : text}
      onClick={press}
    />
  );
}

function Button({ col, icon, text, active = false, onClick }: {
  col: number;
  icon: IconName;
  text: string;
  active?: boolean;
  onClick: () => void;
}) {
  const ink = active ? COLOR.onAccent : COLOR.ink;
  return (
    <Cell
      col={col}
      row={0}
      surface="tile"
      active={active}
      onClick={onClick}
      flexDirection="row"
      gap={8}
    >
      <Icon name={icon} size={22} color={ink} />
      <Text color={ink} fontSize={TEXT_SIZE}>{text}</Text>
    </Cell>
  );
}

function CodeRow({ code, width, height, onOpen }: {
  code: Code;
  width: number;
  height: number;
  onOpen: () => Promise<boolean>;
}) {
  const button = 150;
  const text = truncateTextSync(
    drawableText(code.link ? linkLabel(code.link) : code.text.replace(/\s+/g, " ")),
    width - button - 24,
    (line) => measureMsdfTextNow(line, TEXT_SIZE)?.width ?? 0,
    "...",
  );
  return (
    <Container
      width={width}
      height={height}
      flexDirection="row"
      alignItems="center"
      justifyContent="space-between"
    >
      <Container pointerEvents="none" paddingLeft={8}>
        <Text color={COLOR.ink} fontSize={TEXT_SIZE}>{text}</Text>
      </Container>
      <Grid cols={1} rows={1} width={button} height={height} padding={0}>
        <Action
          col={0}
          icon={code.link ? "link" : "content_copy"}
          text={code.link ? "Open link" : "Copy text"}
          done={code.link ? "Opened" : "Copied"}
          run={onOpen}
        />
      </Grid>
    </Container>
  );
}

const up = new THREE.Vector3();

function PictureWindow({ picture, codes, onClose }: {
  picture: ShownPicture;
  codes: readonly Code[];
  onClose: () => void;
}) {
  const { id, path, place } = picture;
  const [pinned, setPinned] = useState(false);
  const openedAt = useRef(performance.now());
  const [opacity, setOpacity] = useState(0);
  const root = useRef<THREE.Group>(null);
  const hovered = useRef(false);
  const goesAt = useRef(performance.now() + SHOWN_MS);
  const start = useRef(new THREE.Vector3());
  const layout = windowLayout(place, codes.length);
  const { pixelSize } = layout;

  // The window takes over from the sheet that waited for it.
  useEffect(() => endShot(picture.taken), []);
  useEffect(() => {
    const group = root.current;
    if (!group) return;
    group.quaternion.fromArray(place.quaternion);
    up.set(0, 1, 0).applyQuaternion(group.quaternion);
    group.position.fromArray(place.position).addScaledVector(up, layout.lower);
    start.current.copy(group.position);
    group.updateMatrixWorld(true);
  }, []);
  // A code is there to be opened: the window waits for that.
  useEffect(() => {
    if (codes.length > 0) setPinned(true);
  }, [codes.length]);

  useFrame(() => {
    if (opacity < 1) setOpacity(appeared(performance.now() - openedAt.current));
    const group = root.current;
    if (!group || pinned) return;
    if (group.position.distanceTo(start.current) > MOVED) return setPinned(true);
    if (hovered.current) goesAt.current = performance.now() + SHOWN_MS;
    else if (performance.now() > goesAt.current) onClose();
  });

  const width = layout.width * pixelSize, height = layout.height * pixelSize;
  return (
    <group ref={root} userData={{ blockGameInput: true, handsFramePicture: id }}>
      <GrabBox
        manipulationTargetRef={root}
        manipulationOptions={{ triggerResize: { carryWithController: true } }}
        width={width}
        height={height}
        depth={DEPTH}
        shellRayPickable={false}
        onDismiss={onClose}
        onSpatialHoverChange={(on) => {
          hovered.current = on;
        }}
        grabFilter={(e) => e.pointerType !== "ray" && e.pointerType !== "poker"}
      >
        <group
          userData={{ bridge: { kind: "skip" } }}
          {...({ pointerEventsType: { deny: "grab" } } as Record<string, unknown>)}
        >
          <Container
            pixelSize={pixelSize}
            width={layout.width}
            height={layout.height}
            borderRadius={28}
            backgroundColor={COLOR.ground}
            backgroundOpacity={1}
            flexDirection="column"
            alignItems="center"
            justifyContent="flex-start"
            paddingTop={layout.padding}
            gap={layout.gap}
          >
            <Container
              width={layout.pictureWidth}
              height={layout.pictureHeight}
              positionType="relative"
            >
              <UiImage
                texture={`file:${path}`}
                width={layout.pictureWidth}
                height={layout.pictureHeight}
                radius={16}
                fit="stretch"
                opacity={opacity}
              />
            </Container>
            {codes.map((code, index) => (
              <CodeRow
                key={code.text}
                code={code}
                width={layout.inner}
                height={layout.row}
                onOpen={() => ask("USECODE", { id, index })}
              />
            ))}
            <Grid cols={4} rows={1} width={layout.inner} height={layout.row} padding={0} gap={8}>
              <Button
                col={0}
                icon="push_pin"
                text="Keep"
                active={pinned}
                onClick={() => {
                  goesAt.current = performance.now() + SHOWN_MS;
                  setPinned(!pinned);
                }}
              />
              <Action
                col={1}
                icon="content_copy"
                text="Copy"
                done="Copied"
                run={() => ask("COPY", id)}
              />
              <Action col={2} icon="save" text="Save" done="Saved" run={() => ask("SAVE", id)} />
              <Button col={3} icon="close" text="Close" onClick={onClose} />
            </Grid>
          </Container>
        </group>
        <mesh
          position={[0, 0, -DEPTH / 2 + GRABBOX_CHROME_THICKNESS]}
          renderOrder={-100}
          {...({ pointerEvents: "none" } as Record<string, unknown>)}
        >
          <planeGeometry args={[width, height]} />
          <meshBasicMaterial depthTest depthWrite colorWrite={false} side={THREE.DoubleSide} />
        </mesh>
      </GrabBox>
    </group>
  );
}

export function PictureWindows() {
  const [shown, setShown] = useState<{ picture: ShownPicture; codes: Code[] }[]>([]);
  useEffect(() =>
    onModMessage(PICTURES_CHANNEL, (data) => {
      const message = data as PictureMessage;
      if (message.kind === "picture") {
        setShown((all) => [...all, { picture: message.picture, codes: [] }]);
      } else {
        setShown((all) =>
          all.map((one) => one.picture.id === message.id ? { ...one, codes: message.codes } : one)
        );
      }
    }), []);
  return (
    <>
      {shown.map(({ picture, codes }) => (
        <PictureWindow
          key={picture.id}
          picture={picture}
          codes={codes}
          onClose={() => {
            setShown((all) => all.filter((one) => one.picture.id !== picture.id));
            void ask("CLOSE", picture.id);
          }}
        />
      ))}
    </>
  );
}
