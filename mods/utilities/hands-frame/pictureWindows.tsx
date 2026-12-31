/** The pictures that were taken, each in a window where its frame was, with what can be done with it. */
import React, { useEffect, useRef, useState } from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useFrame } from "@react-three/fiber/webgpu";
import { Container } from "@petplay/submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { measureMsdfTextNow } from "@petplay/submodules/threewebxrwebgpudeno/msdf-text.tsx";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";
import { GrabBox, GRABBOX_CHROME_THICKNESS } from "@petplay/classes/environment/grabbox.tsx";
import { Cell, Grid, useCellRect } from "@petplay/classes/environment/ui/grid.tsx";
import { GridSlider } from "@petplay/classes/environment/ui/gridControls.tsx";
import { Icon, type IconName } from "@petplay/classes/environment/ui/icons.tsx";
import { UiImage } from "@petplay/classes/environment/ui/image.tsx";
import { drawableText, Text } from "@petplay/classes/environment/ui/text.tsx";
import { RAY_CLICK_MS } from "@petplay/classes/environment/rayClick.ts";
import { SPRING_BOUNCY, useSpringSignal } from "@petplay/classes/environment/ui/motion.ts";
import { COLOR } from "@petplay/classes/environment/ui/tokens.ts";
import { truncateTextSync } from "@petplay/classes/environment/ui/wrapText.ts";
import { onModMessage } from "@petplay/classes/mods/modMessages.ts";
import { type Code, linkLabel } from "./codes.ts";
import { glowInk, glowOpacity, stepGlow } from "./glow.ts";
import { EXPOSURE } from "./exposure.ts";
import { endShot, sheetIsGone, sheetIsUp } from "./flash.ts";
import { type PicturePlace, PICTURES_CHANNEL, WINDOW_DEPTH, windowLayout } from "./frame.ts";

export type ShownPicture = {
  id: number;
  /** The shot's `at`. */
  taken: number;
  /** It goes on the clipboard by itself. */
  copyAutomatically?: boolean;
  /** It is saved by itself. */
  saveAutomatically?: boolean;
  /** Copying it with another exposure also saves it. */
  savesEdited?: boolean;
  /** A PNG file. */
  path: string;
  width: number;
  height: number;
  place: PicturePlace;
};
export type PictureMessage =
  | { kind: "picture"; picture: ShownPicture }
  | { kind: "codes"; id: number; codes: Code[] };

const TEXT_SIZE = 18;
/** A button that has done its work stays fully lit for this long. */
const LIT_MS = 300;
/** How hard what is on it jumps then. */
const POP = 14;
/** Close shows this long after it is pressed that holding it closes all pictures. */
const HOLD_SHOWN_MS = 250;

async function askFor(type: string, payload: unknown): Promise<unknown> {
  const target = await PostMan.find("hands_frame");
  return target && await PostMan.PostMessage({ target, type, payload }, true);
}
const ask = async (type: string, payload: unknown): Promise<boolean> =>
  await askFor(type, payload) === true;

type Outcome = "ready" | "busy" | "done" | "failed";

/**
 * `follow` is work that began without a press: the button shows it as if it had been pressed. When
 * `of`, what it is done to, changes, it is not done any more.
 */
function Action({ col, icon, text, done, run, follow, of }: {
  col: number;
  icon: IconName;
  text: string;
  done: string;
  run: () => Promise<boolean>;
  follow?: () => Promise<boolean>;
  of?: unknown;
}) {
  const [outcome, setOutcome] = useState<Outcome>("ready");
  const [lit, setLit] = useState(false);
  const [full, setFull] = useState(false);
  const pop = useSpringSignal(1, SPRING_BOUNCY);
  const doneTo = useRef(of);
  useEffect(() => {
    if (doneTo.current === of) return;
    doneTo.current = of;
    setLit(false);
    // One that is at work sees it when it is done.
    setOutcome((now) => now === "busy" ? now : "ready");
  }, [of]);
  const show = (work: () => Promise<boolean>) => {
    if (outcome === "busy") return;
    setOutcome("busy");
    const { current } = doneTo;
    work().catch(() => false).then((ok) => {
      if (doneTo.current !== current) return setOutcome("ready");
      setOutcome(ok ? "done" : "failed");
      if (!ok) return;
      setLit(true);
      setFull(false);
      pop.impulse(POP);
    });
  };
  useEffect(() => {
    if (follow) show(follow);
  }, [follow !== undefined]);
  useEffect(() => {
    if (!lit || !full) return;
    const timer = setTimeout(() => setLit(false), LIT_MS);
    return () => clearTimeout(timer);
  }, [lit, full]);
  return (
    <Button
      col={col}
      icon={outcome === "done" ? "check" : icon}
      text={outcome === "done" ? done : outcome === "failed" ? "Failed" : text}
      lit={lit}
      onFull={() => setFull(true)}
      scale={pop.value}
      onClick={() => show(run)}
    />
  );
}

type ButtonProps = {
  col: number;
  icon: IconName;
  text: string;
  lit?: boolean;
  /** It has lit up all the way. */
  onFull?: () => void;
  /** Of what is on it. */
  scale?: ReturnType<typeof useSpringSignal>["value"];
  onClick: () => void;
  onPress?: (pressed: boolean) => void;
};

function Button({ col, icon, text, lit, onFull, scale, onClick, onPress }: ButtonProps) {
  return (
    <Cell col={col} row={0} surface="tile" onClick={onClick} onPress={onPress}>
      <Label icon={icon} text={text} lit={lit} onFull={onFull} scale={scale} />
    </Cell>
  );
}

/** Held for longer than a click, it closes all pictures. */
function CloseButton({ col, others, onClose, onCloseAll }: {
  col: number;
  /** There are more pictures than this one. */
  others: boolean;
  onClose: () => void;
  onCloseAll: () => void;
}) {
  const [pressed, setPressed] = useState(false);
  const [holding, setHolding] = useState(false);
  const closeAll = useRef(onCloseAll);
  closeAll.current = onCloseAll;
  useEffect(() => {
    if (!pressed) return;
    const timers = [
      setTimeout(() => setHolding(true), HOLD_SHOWN_MS),
      setTimeout(() => closeAll.current(), RAY_CLICK_MS),
    ];
    return () => {
      timers.forEach(clearTimeout);
      setHolding(false);
    };
  }, [pressed]);
  const all = holding && others;
  return (
    <Button
      col={col}
      icon="close"
      text={all ? "Close all" : "Close"}
      lit={all}
      onClick={onClose}
      onPress={setPressed}
    />
  );
}

function Label(
  { icon, text, lit, onFull, scale }: Omit<ButtonProps, "col" | "onClick" | "onPress">,
) {
  const cell = useCellRect();
  const [glow, setGlow] = useState(0);
  const steppedAt = useRef(0);
  useFrame(() => {
    const now = performance.now();
    const next = stepGlow(glow, lit === true, now - steppedAt.current);
    steppedAt.current = now;
    if (next === glow) return;
    setGlow(next);
    if (next === 1) onFull?.();
  });
  const ink = glowInk(glow);
  return (
    <>
      <Container
        pointerEvents="none"
        positionType="absolute"
        positionLeft={0}
        positionTop={0}
        width={cell?.width}
        height={cell?.height}
        borderRadius={cell?.radius}
        backgroundColor={COLOR.accent}
        backgroundOpacity={glowOpacity(glow)}
      />
      <Container
        pointerEvents="none"
        flexDirection="row"
        alignItems="center"
        gap={8}
        transformScaleX={scale}
        transformScaleY={scale}
      >
        <Icon name={icon} size={22} color={ink} />
        <Text color={ink} fontSize={TEXT_SIZE}>{text}</Text>
      </Container>
    </>
  );
}

const exposureText = (stops: number): string =>
  stops === 0 ? "0" : `${stops > 0 ? "+" : "-"}${Math.abs(stops).toFixed(1)}`;

/** The exposure is still being changed when it was changed this recently. */
const CHANGING_MS = 200;

/** The picture's file with an exposure, always the newest that is ready. */
function useExposed(id: number, path: string, exposure: number): string {
  const [shown, setShown] = useState(path);
  const wanted = useRef({ exposure, at: 0 });
  const working = useRef(false);
  useEffect(() => {
    if (wanted.current.exposure === exposure) return;
    wanted.current = { exposure, at: performance.now() };
    if (working.current) return;
    working.current = true;
    (async () => {
      // Small ones while it changes, one at a time, and then a sharp one.
      for (let sharp = false; !sharp;) {
        const { exposure, at } = wanted.current;
        const next = await askFor("EXPOSE", { id, exposure, draft: true });
        if (typeof next !== "string") return;
        setShown(next);
        while (wanted.current.at === at && !sharp) {
          const left = at + CHANGING_MS - performance.now();
          if (left > 0) await new Promise((done) => setTimeout(done, Math.min(left, 30)));
          else sharp = true;
        }
        if (!sharp) continue;
        const last = await askFor("EXPOSE", { id, exposure, draft: false });
        if (typeof last !== "string") return;
        sharp = wanted.current.at === at;
        if (sharp) setShown(last);
      }
    })().catch(() => {}).finally(() => {
      working.current = false;
    });
  }, [exposure]);
  return shown;
}

function ExposureRow({ width, height, value, onChange }: {
  width: number;
  height: number;
  value: number;
  onChange: (stops: number) => void;
}) {
  return (
    <Grid cols={1} rows={1} width={width} height={height} padding={0}>
      <Cell col={0} row={0} surface="tile">
        <Grid cols={1} rows={1} padding={4}>
          <Cell col={0} row={0}>
            <GridSlider
              label="Exposure"
              value={value}
              min={EXPOSURE.least}
              max={EXPOSURE.most}
              step={EXPOSURE.step}
              formatValue={exposureText}
              onChange={onChange}
            />
          </Cell>
        </Grid>
      </Cell>
    </Grid>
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

function PictureWindow({ picture, codes, others, onClose, onCloseAll }: {
  picture: ShownPicture;
  codes: readonly Code[];
  others: boolean;
  onClose: () => void;
  onCloseAll: () => void;
}) {
  const { id, path, place } = picture;
  const root = useRef<THREE.Group>(null);
  const [uncovered, setUncovered] = useState(false);
  const [exposure, setExposure] = useState(0);
  /** The exposure it was last copied with, by hand. */
  const [copied, setCopied] = useState(0);
  const saves = exposure === 0
    ? picture.saveAutomatically && uncovered
    : picture.savesEdited && copied === exposure;
  const file = useExposed(id, path, exposure);
  const layout = windowLayout(place, codes.length);
  const { pixelSize } = layout;

  // The sheet that waited for the window fades away over it.
  useEffect(() => endShot(picture.taken, performance.now()), []);
  const lower = useRef(layout.lower);
  useEffect(() => {
    const group = root.current;
    if (!group) return;
    group.quaternion.fromArray(place.quaternion);
    up.set(0, 1, 0).applyQuaternion(group.quaternion);
    group.position.fromArray(place.position).addScaledVector(up, layout.lower);
    group.visible = sheetIsUp(picture.taken, performance.now());
    group.updateMatrixWorld(true);
  }, []);
  // More rows go under the picture, which stays where it is.
  useEffect(() => {
    const group = root.current;
    if (!group || lower.current === layout.lower) return;
    up.set(0, 1, 0).applyQuaternion(group.quaternion);
    group.position.addScaledVector(up, (layout.lower - lower.current) * group.scale.y);
    lower.current = layout.lower;
  }, [layout.lower]);
  useFrame(() => {
    const group = root.current;
    if (group && !group.visible) group.visible = sheetIsUp(picture.taken, performance.now());
    if (!uncovered && sheetIsGone(picture.taken, performance.now())) setUncovered(true);
  });

  const width = layout.width * pixelSize, height = layout.height * pixelSize;
  return (
    <group ref={root} userData={{ blockGameInput: true, handsFramePicture: id }}>
      <GrabBox
        manipulationTargetRef={root}
        manipulationOptions={{ triggerResize: { carryWithController: true } }}
        width={width}
        height={height}
        depth={WINDOW_DEPTH}
        shellRayPickable={false}
        onDismiss={onClose}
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
            borderRadius={layout.radius}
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
                texture={`file:${file}`}
                width={layout.pictureWidth}
                height={layout.pictureHeight}
                radius={16}
                fit="stretch"
              />
            </Container>
            <ExposureRow
              width={layout.inner}
              height={layout.row}
              value={exposure}
              onChange={setExposure}
            />
            {codes.map((code, index) => (
              <CodeRow
                key={code.text}
                code={code}
                width={layout.inner}
                height={layout.row}
                onOpen={() => ask("USECODE", { id, index })}
              />
            ))}
            <Grid cols={3} rows={1} width={layout.inner} height={layout.row} padding={0} gap={8}>
              <Action
                col={0}
                icon="content_copy"
                text="Copy"
                done="Copied"
                of={exposure}
                run={() => {
                  setCopied(exposure);
                  return ask("COPY", { id, exposure });
                }}
                follow={picture.copyAutomatically && uncovered
                  ? () => ask("COPIED", id)
                  : undefined}
              />
              <Action
                col={1}
                icon="save"
                text="Save"
                done="Saved"
                of={exposure}
                run={() => ask("SAVE", { id, exposure })}
                follow={saves
                  ? () => exposure === 0 ? ask("SAVED", id) : ask("SAVE", { id, exposure })
                  : undefined}
              />
              <CloseButton col={2} others={others} onClose={onClose} onCloseAll={onCloseAll} />
            </Grid>
          </Container>
        </group>
        <mesh
          position={[0, 0, -WINDOW_DEPTH / 2 + GRABBOX_CHROME_THICKNESS]}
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
  const close = (ids: readonly number[]) => {
    setShown((all) => all.filter((one) => !ids.includes(one.picture.id)));
    for (const id of ids) void ask("CLOSE", id);
  };
  return (
    <>
      {shown.map(({ picture, codes }) => (
        <PictureWindow
          key={picture.id}
          picture={picture}
          codes={codes}
          others={shown.length > 1}
          onClose={() => close([picture.id])}
          onCloseAll={() => close(shown.map((one) => one.picture.id))}
        />
      ))}
    </>
  );
}
