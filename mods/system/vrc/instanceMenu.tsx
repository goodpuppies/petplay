/**
 * The instance menu: who is in the user's VRChat world, who of them has PetPlay, how they
 * are connected, what is shared, and whether friends may run their code here. A window that the wrist menu's Instance button opens and closes.
 */
import React, { useEffect, useRef, useState } from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useThree } from "@react-three/fiber/webgpu";
import { PostMan, System } from "@petplay/submodules/stageforge/mod.ts";
import { Container } from "@petplay/submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { emojiTexture } from "@petplay/classes/emoji.ts";
import { GrabBox, GRABBOX_CHROME_THICKNESS } from "@petplay/classes/environment/grabbox.tsx";
import { placeInFrontOfGaze } from "@petplay/classes/environment/gazePlacement.ts";
import { peerTrustPromptStore } from "@petplay/classes/environment/peerTrustPromptStore.ts";
import {
  setSharedSoundVolume,
  useSharedSoundVolume,
} from "@petplay/classes/environment/sharedSound.ts";
import { setSpatialNodeSharing } from "@petplay/classes/environment/spatialGraph.ts";
import { pushToast } from "@petplay/classes/environment/toastStore.ts";
import { editSpatialGraph } from "@petplay/classes/environment/workspaceLayoutStore.ts";
import { Cell, Grid, useCellRect } from "@petplay/classes/environment/ui/grid.tsx";
import { drawableText } from "@petplay/classes/environment/ui/text.tsx";
import { Icon } from "@petplay/classes/environment/ui/icons.tsx";
import { UiImage } from "@petplay/classes/environment/ui/image.tsx";
import {
  Buttons,
  type ButtonSpec,
  CellText,
  FitText,
  HINT_SIZE,
  Slider,
  TITLE_SIZE,
  ToggleSetting,
} from "@petplay/classes/environment/ui/settingsControls.tsx";
import { measureMsdfTextNow } from "@petplay/submodules/threewebxrwebgpudeno/msdf-text.tsx";
import { COLOR, GAP, INNER_GAP, unitSpan } from "@petplay/classes/environment/ui/tokens.ts";
import { setFriendsCode } from "@petplay/classes/friendsCode.ts";
import { setSetting, useSetting } from "@petplay/classes/settings.ts";
import {
  type InstancePerson,
  type InstanceShare,
  menuLines,
  PLAIN_PER_LINE,
} from "./instanceMenuModel.ts";
import { ScrollList } from "@petplay/classes/environment/ui/scrollList.tsx";
import {
  askPeers,
  setInstanceMenuOpen,
  useInstanceMenu,
  useInstanceMenuOpen,
} from "./instanceMenuStore.ts";

/** Next to the names of people who have PetPlay. */
const PETPLAY_EMOJI = "🐕‍🦺";

const PIXEL_SIZE = 0.00085;
const COLS = 10;
const PEOPLE_COLS = 7;
/** Half units high: the header takes one. */
const ROWS = 10;
const WIDTH = unitSpan(COLS) + GAP * 2;
const HEIGHT = unitSpan(ROWS / 2) + GAP * 2;
const DEPTH_M = 0.025;
const SPAWN_DISTANCE_M = 1.15;
const SPAWN_DROP_M = -0.05;
const PEOPLE_ROWS = 11;
const SHARE_ROWS = 5;
/** Half units high, under the shares. */
const FRIENDS_CODE_ROWS = 2;
const TEXT_INSET = 12;

const headPosition = new THREE.Vector3();
const headRotation = new THREE.Quaternion();

const TONES = { dim: COLOR.inkDim, accent: COLOR.accent, danger: COLOR.dangerBright } as const;
type Tone = keyof typeof TONES;

/** Room for `text` on one line; an estimate before the font has loaded. */
const textWidth = (text: string, size: number) =>
  text === ""
    ? 0
    : (measureMsdfTextNow(drawableText(text), size)?.width ?? text.length * size * 0.55) + 1;

/** On one line: a name with PetPlay's mark, `note` and `detail` after it, cut to the cell. */
function LineText({ title, note = "", detail = "", petplay = false, tone = "dim" }: {
  title: string;
  note?: string;
  detail?: string;
  petplay?: boolean;
  tone?: Tone;
}) {
  const width = (useCellRect()?.width ?? 0) - TEXT_INSET * 2;
  const emoji = emojiTexture(PETPLAY_EMOJI, useSetting("emojiStyle"));
  const mark = petplay ? emoji : null;
  const size = TITLE_SIZE + 4;
  const noteWidth = textWidth(note, HINT_SIZE);
  const rest = width - (mark ? size + INNER_GAP : 0) - (note ? noteWidth + GAP : 0);
  // The name gives way to the detail, down to half of what they share.
  const detailWidth = textWidth(detail, HINT_SIZE) + (detail ? GAP : 0);
  const titleWidth = Math.min(
    textWidth(title, TITLE_SIZE),
    Math.max(rest - detailWidth, detail ? rest / 2 : rest),
  );
  return (
    <Container height={size} flexDirection="row" alignItems="center" gap={GAP}>
      <Container height={size} flexDirection="row" alignItems="center" gap={INNER_GAP}>
        <FitText width={titleWidth} fontSize={TITLE_SIZE}>{title}</FitText>
        {mark && (
          <UiImage texture={mark} width={size} height={size} positionType="relative" fit="contain" />
        )}
      </Container>
      {note !== "" && (
        <FitText width={noteWidth} fontSize={HINT_SIZE}>{note}</FitText>
      )}
      {detail !== "" && (
        <FitText width={rest - titleWidth - GAP} fontSize={HINT_SIZE} color={TONES[tone]}>
          {detail}
        </FitText>
      )}
    </Container>
  );
}

/** A line of the people list, with a control over `controlCols` of 10 columns. */
function Line({ row, controlCols = 0, children, ...text }: Parameters<typeof LineText>[0] & {
  row: number;
  controlCols?: number;
  children?: React.ReactNode;
}) {
  return (
    <Cell col={0} row={row} surface="tile" hoverGrow={false}>
      <Grid cols={10} rows={1} padding={INNER_GAP / 2} gap={INNER_GAP / 2}>
        <Cell
          col={0}
          row={0}
          colSpan={10 - controlCols}
          alignItems="flex-start"
          paddingX={TEXT_INSET}
        >
          <LineText {...text} />
        </Cell>
        {controlCols > 0 && <Cell col={10 - controlCols} row={0} colSpan={controlCols}>{children}</Cell>}
      </Grid>
    </Cell>
  );
}

/** People without PetPlay: names only, side by side. */
function PlainLine({ row, people }: { row: number; people: InstancePerson[] }) {
  return (
    <Cell col={0} row={row}>
      <Grid cols={PLAIN_PER_LINE} rows={1} padding={0} gap={INNER_GAP}>
        {people.map((person, col) => (
          <Cell
            key={col}
            col={col}
            row={0}
            surface="tile"
            hoverGrow={false}
            alignItems="flex-start"
            paddingX={TEXT_INSET + INNER_GAP / 2}
          >
            <CellText fontSize={HINT_SIZE + 2} inset={TEXT_INSET + INNER_GAP / 2}>
              {person.name}
            </CellText>
          </Cell>
        ))}
      </Grid>
    </Cell>
  );
}

function RowText({ title, detail, tone = "dim" }: { title: string; detail: string; tone?: Tone }) {
  const width = (useCellRect()?.width ?? 0) - TEXT_INSET * 2;
  return (
    <>
      <FitText width={width} fontSize={TITLE_SIZE}>{title}</FitText>
      <FitText width={width} fontSize={HINT_SIZE} color={TONES[tone]}>{detail}</FitText>
    </>
  );
}

/** One tile of a list: text on the left, and a control over `controlCols` of 10 columns. */
function Row({ row, controlCols = 0, children, ...text }: Parameters<typeof RowText>[0] & {
  row: number;
  controlCols?: number;
  children?: React.ReactNode;
}) {
  return (
    <Cell col={0} row={row} surface="tile" hoverGrow={false}>
      <Grid cols={10} rows={1} padding={INNER_GAP} gap={INNER_GAP / 2}>
        <Cell
          col={0}
          row={0}
          colSpan={10 - controlCols}
          alignItems="flex-start"
          paddingX={TEXT_INSET}
          gap={2}
        >
          <RowText {...text} />
        </Cell>
        {controlCols > 0 && <Cell col={10 - controlCols} row={0} colSpan={controlCols}>{children}</Cell>}
      </Grid>
    </Cell>
  );
}

type PersonActions = {
  trust: (person: InstancePerson) => void;
  untrust: (person: InstancePerson) => void;
  disconnect: (person: InstancePerson) => void;
  connect: (person: InstancePerson) => void;
};

function PersonRow({ row, person, asking, onAsk, busy, actions }: {
  row: number;
  person: InstancePerson;
  /** The row asks whether to untrust them, or to trust their new ID. */
  asking: boolean;
  onAsk: (ask: boolean) => void;
  busy: boolean;
  actions: PersonActions;
}) {
  const { kind, name } = person;
  if (asking && (kind === "trusted" || kind === "changed")) {
    const untrust = kind === "trusted";
    // Cancel is where the button that asked was, so a double click changes nothing.
    return (
      <Line
        row={row}
        title={untrust ? `Untrust ${name}?` : `Trust the new ID?`}
        detail={untrust ? "Drops the link to them" : "Only if they reinstalled PetPlay"}
        tone="danger"
        controlCols={3}
      >
        <Buttons
          buttons={[
            {
              label: untrust ? "Yes, Untrust" : "Yes, Trust",
              tone: "danger",
              disabled: busy,
              onClick: () => {
                onAsk(false);
                (untrust ? actions.untrust : actions.trust)(person);
              },
            },
            { label: "Cancel", onClick: () => onAsk(false) },
          ]}
        />
      </Line>
    );
  }
  const buttons: ButtonSpec[] = kind === "pending"
    ? [{ label: "Trust", tone: "accent", onClick: () => actions.trust(person) }]
    : kind === "changed"
    ? [{ label: "Trust New ID", onClick: () => onAsk(true) }]
    : kind === "trusted"
    ? [
      person.link === "disconnected"
        ? { label: "Connect", tone: "accent", onClick: () => actions.connect(person) }
        : { label: "Disconnect", onClick: () => actions.disconnect(person) },
      { label: "Untrust", onClick: () => onAsk(true) },
    ]
    : [];
  return (
    <Line
      row={row}
      title={name}
      note={person.about}
      detail={person.detail}
      petplay={person.hasPetPlay}
      tone={kind === "changed"
        ? "danger"
        : person.link === "direct" || person.link === "relay"
        ? "accent"
        : "dim"}
      controlCols={buttons.length === 0 ? 0 : buttons.length === 1 ? 2 : 3}
    >
      <Buttons buttons={buttons.map((button) => ({ ...button, disabled: busy }))} />
    </Line>
  );
}

function VolumeSlider({ provider, machine }: { provider: string; machine: string }) {
  const volume = useSharedSoundVolume(machine);
  return (
    <Slider
      value={volume}
      min={0}
      max={1}
      step={0.05}
      format={(v) => v === 0 ? "Muted" : `${Math.round(v * 100)}%`}
      onChange={(next) => setSharedSoundVolume(provider, machine, next)}
    />
  );
}

function ShareRow({ row, share, onStop }: {
  row: number;
  share: InstanceShare;
  onStop: (nodeId: string) => void;
}) {
  return (
    <Row
      row={row}
      title={share.name}
      detail={share.detail}
      tone={share.own ? "accent" : "dim"}
      controlCols={share.own ? 3 : share.sound ? 4 : 0}
    >
      {share.own
        ? <Buttons buttons={[{ label: "Stop", onClick: () => onStop(share.nodeId) }]} />
        : share.sound && <VolumeSlider {...share.sound} />}
    </Row>
  );
}

function turnMultiplayerOn(): void {
  setSetting("stageforgeNetworking", true);
  PostMan.PostMessage({ target: System, type: "SETNETWORKING", payload: { enabled: true } });
}

function InstanceMenuWindow({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { menu, refresh } = useInstanceMenu(open);
  const multiplayer = useSetting("stageforgeNetworking");
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    if (!open) setAsking(null);
  }, [open]);

  const act = async (person: InstancePerson, type: string, payload: unknown) => {
    setBusy(person.key);
    try {
      await askPeers(type, payload);
    } catch (error) {
      console.error(`[instance menu] ${type}:`, error);
      pushToast({
        source: "Instance",
        title: `That did not work for ${person.name}`,
        tone: "warning",
        hud: {},
      });
    }
    await refresh();
    setBusy(null);
  };
  const actions: PersonActions = {
    trust: (person) =>
      void act(person, "TRUST", { actorId: person.actorId, force: person.kind === "changed" }),
    untrust: (person) => {
      // Without trust they are someone new, whom the prompt would ask about right away.
      peerTrustPromptStore.dismiss(person.personId, person.fingerprint ?? "");
      void act(person, "UNTRUST", { userId: person.personId });
    },
    disconnect: (person) => void act(person, "DISCONNECTPEER", { personId: person.personId }),
    connect: (person) => void act(person, "CONNECTPEER", { personId: person.personId }),
  };
  const stopSharing = (nodeId: string) => {
    editSpatialGraph((graph) => setSpatialNodeSharing(graph, nodeId, { shared: false }));
    // The scene takes the edit with its next render.
    setTimeout(() => void refresh(), 50);
  };

  const { notice, shares } = menu;
  const lines = menuLines(menu.people);
  const noticeLines = notice ? 1 : 0;
  const personLine = (index: number, row: number) => {
    if (notice && index === 0) {
      return (
        <Line
          key="notice"
          row={row}
          title={notice.title}
          detail={notice.hint}
          controlCols={multiplayer ? 0 : 2}
        >
          <Buttons
            buttons={[{
              label: "Turn On",
              tone: "accent",
              onClick: () => {
                turnMultiplayerOn();
                void refresh();
              },
            }]}
          />
        </Line>
      );
    }
    const people = lines[index - noticeLines]!;
    const person = people[0]!;
    // Kept per row while scrolling: a new line takes a moment to draw. Lines with buttons are kept
    // per person instead, so a press cannot end on somebody else's.
    if (person.kind === "plain") return <PlainLine key={`plain-${row}`} row={row} people={people} />;
    return (
      <PersonRow
        key={person.key}
        row={row}
        person={person}
        asking={asking === person.key}
        onAsk={(ask) => setAsking(ask ? person.key : null)}
        busy={busy === person.key}
        actions={actions}
      />
    );
  };
  return (
    <Grid
      cols={COLS}
      rows={ROWS}
      width={WIDTH}
      height={HEIGHT}
      pixelSize={PIXEL_SIZE}
    >
      <Cell
        col={0}
        row={0}
        colSpan={COLS - 1}
        flexDirection="row"
        justifyContent="flex-start"
        paddingX={INNER_GAP + TEXT_INSET}
        gap={GAP}
      >
        <FitText width={unitSpan(PEOPLE_COLS - 2)} fontSize={30}>{menu.title}</FitText>
        {menu.subtitle !== "" && (
          <FitText width={unitSpan(3)} fontSize={18} color={COLOR.inkDim}>{menu.subtitle}</FitText>
        )}
      </Cell>
      <Cell col={COLS - 1} row={0} surface="tile" onClick={onClose}>
        <Icon name="close" size={32} color={COLOR.ink} />
      </Cell>
      <Cell col={0} row={1} colSpan={PEOPLE_COLS} rowSpan={ROWS - 1}>
        <ScrollList
          active={open}
          count={noticeLines + lines.length}
          rows={PEOPLE_ROWS}
          line={personLine}
        />
      </Cell>
      <Cell
        col={PEOPLE_COLS}
        row={1}
        colSpan={COLS - PEOPLE_COLS}
        rowSpan={ROWS - 1 - FRIENDS_CODE_ROWS}
      >
        <ScrollList
          active={open}
          count={Math.max(1, shares.length)}
          rows={SHARE_ROWS}
          line={(index, row) => {
            const share = shares[index];
            return share
              ? <ShareRow key={share.key} row={row} share={share} onStop={stopSharing} />
              : (
                <Row
                  key="none"
                  row={row}
                  title="Nothing is shared"
                  detail="Share a display from its menu"
                />
              );
          }}
        />
      </Cell>
      <Cell
        col={PEOPLE_COLS}
        row={ROWS - FRIENDS_CODE_ROWS}
        colSpan={COLS - PEOPLE_COLS}
        rowSpan={FRIENDS_CODE_ROWS}
      >
        <Grid cols={1} rows={1} padding={0}>
          <ToggleSetting
            row={0}
            span={1}
            title="Run Friends' Code"
            hint="Only for people you fully trust"
            value={menu.friendsCode === true}
            disabled={menu.friendsCode === null}
            onChange={(on) => void setFriendsCode(on).then(refresh)}
          />
        </Grid>
      </Cell>
    </Grid>
  );
}

/** Built when first opened and then kept, hidden: building it again would stall the view. */
export function InstanceMenuOverlay() {
  const open = useInstanceMenuOpen();
  const [built, setBuilt] = useState(open);
  useEffect(() => {
    if (open) setBuilt(true);
  }, [open]);
  const group = useRef<THREE.Group>(null);
  const camera = useThree((state) => state.camera);
  const renderer = useThree((state) => state.renderer);
  useEffect(() => {
    const node = group.current;
    if (!open || !built || !node) return;
    const { xr } = renderer as unknown as {
      xr?: { getCamera?: (camera: THREE.Camera) => THREE.Camera };
    };
    const head = Deno.args.includes("--desktop")
      ? camera
      : xr?.getCamera?.(camera as unknown as THREE.Camera) ?? camera;
    head.updateWorldMatrix(true, false);
    head.getWorldPosition(headPosition);
    head.getWorldQuaternion(headRotation);
    placeInFrontOfGaze(
      headPosition,
      headRotation,
      SPAWN_DISTANCE_M,
      SPAWN_DROP_M,
      node.position,
      node.quaternion,
    );
    node.scale.setScalar(1);
    node.updateMatrixWorld(true);
  }, [open, built, camera, renderer]);
  if (!built) return null;
  const close = () => setInstanceMenuOpen(false);
  const width = WIDTH * PIXEL_SIZE;
  const height = HEIGHT * PIXEL_SIZE;
  return (
    <group
      ref={group}
      visible={open}
      userData={{ vrcInstanceMenu: true, blockGameInput: open }}
      {...({ intersectChildren: open } as Record<string, unknown>)}
    >
      <GrabBox
        manipulationTargetRef={group}
        manipulationOptions={{ triggerResize: { carryWithController: true } }}
        width={width}
        height={height}
        depth={DEPTH_M}
        shellRayPickable={false}
        onDismiss={close}
        grabFilter={(event) => event.pointerType !== "ray" && event.pointerType !== "poker"}
      >
        <group
          userData={{ bridge: { kind: "skip" } }}
          {...({ pointerEventsType: { deny: "grab" } } as Record<string, unknown>)}
        >
          <InstanceMenuWindow open={open} onClose={close} />
        </group>
        {/* Writes depth only, so what is behind the window stays behind it. */}
        <mesh
          position={[0, 0, -DEPTH_M / 2 + GRABBOX_CHROME_THICKNESS]}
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
