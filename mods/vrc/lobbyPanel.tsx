/**
 * The lobby: who is in the user's VRChat world, who of them has PetPlay, how they are connected,
 * and what is shared. A window that the wrist menu's Lobby button opens and closes.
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
import { Icon } from "@petplay/classes/environment/ui/icons.tsx";
import { UiImage } from "@petplay/classes/environment/ui/image.tsx";
import {
  Buttons,
  type ButtonSpec,
  CellText,
  Cycler,
  FitText,
  HINT_SIZE,
  Slider,
  TITLE_SIZE,
} from "@petplay/classes/environment/ui/settingsControls.tsx";
import { measureMsdfTextNow } from "@petplay/submodules/threewebxrwebgpudeno/msdf-text.tsx";
import { COLOR, GAP, INNER_GAP, unitSpan } from "@petplay/classes/environment/ui/tokens.ts";
import { setSetting, useSetting } from "@petplay/classes/settings.ts";
import { type LobbyPerson, type LobbyShare, pageOf } from "./lobbyModel.ts";
import { askPeers, setLobbyOpen, useLobby, useLobbyOpen } from "./lobbyStore.ts";

/** Next to the names of people who have PetPlay. */
const PETPLAY_EMOJI = "🐕‍🦺";

const PIXEL_SIZE = 0.00085;
const COLS = 10;
const PEOPLE_COLS = 6;
const ROWS = 5;
const WIDTH = unitSpan(COLS) + GAP * 2;
const HEIGHT = unitSpan(ROWS) + GAP * 2;
const DEPTH_M = 0.025;
const SPAWN_DISTANCE_M = 1.15;
const SPAWN_DROP_M = -0.05;
const LIST_ROWS = 6;
const TEXT_INSET = 12;

const headPosition = new THREE.Vector3();
const headRotation = new THREE.Quaternion();

/** A name with PetPlay's mark and `note` after it, cut to the cell. */
function RowText({ title, note = "", detail, petplay = false, tone = "dim" }: {
  title: string;
  note?: string;
  detail: string;
  petplay?: boolean;
  tone?: "dim" | "accent" | "danger";
}) {
  const width = (useCellRect()?.width ?? 0) - TEXT_INSET * 2;
  const mark = emojiTexture(PETPLAY_EMOJI, useSetting("emojiStyle"));
  const size = TITLE_SIZE + 4;
  const noteWidth = note === ""
    ? 0
    : (measureMsdfTextNow(note, HINT_SIZE)?.width ?? note.length * HINT_SIZE * 0.55) + 1;
  return (
    <>
      <Container height={size} flexDirection="row" alignItems="center" gap={INNER_GAP}>
        <FitText
          width={width - (petplay ? size + INNER_GAP : 0) - (note ? noteWidth + INNER_GAP : 0)}
          fontSize={TITLE_SIZE}
        >
          {title}
        </FitText>
        {petplay && mark && (
          <UiImage texture={mark} width={size} height={size} positionType="relative" fit="contain" />
        )}
        {note !== "" && (
          <FitText width={noteWidth} fontSize={HINT_SIZE} color={COLOR.inkDim}>{note}</FitText>
        )}
      </Container>
      <Container height={HINT_SIZE + 4} flexDirection="row" alignItems="center">
        <FitText
          width={width}
          fontSize={HINT_SIZE}
          color={tone === "danger"
            ? COLOR.dangerBright
            : tone === "accent"
            ? COLOR.accent
            : COLOR.inkDim}
        >
          {detail}
        </FitText>
      </Container>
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

function List({ children }: { children: React.ReactNode }) {
  return <Grid cols={1} rows={LIST_ROWS} padding={0} gap={INNER_GAP}>{children}</Grid>;
}

function Pager({ page, pages, onPage }: {
  page: number;
  pages: number;
  onPage: (page: number) => void;
}) {
  if (pages <= 1) return null;
  return (
    <Cell col={0} row={LIST_ROWS - 1}>
      <Cycler
        label={`${page + 1} of ${pages}`}
        onPrevious={() => onPage((page + pages - 1) % pages)}
        onNext={() => onPage((page + 1) % pages)}
      />
    </Cell>
  );
}

type PersonActions = {
  trust: (person: LobbyPerson) => void;
  untrust: (person: LobbyPerson) => void;
  disconnect: (person: LobbyPerson) => void;
  connect: (person: LobbyPerson) => void;
};

function PersonRow({ row, person, asking, onAsk, busy, actions }: {
  row: number;
  person: LobbyPerson;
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
      <Row
        row={row}
        title={untrust ? `Untrust ${name}?` : `Trust the new ID?`}
        detail={untrust ? "Drops the link to them" : "Only if they reinstalled PetPlay"}
        tone="danger"
        controlCols={5}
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
      </Row>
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
    <Row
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
      controlCols={buttons.length === 0 ? 0 : buttons.length === 1 ? 3 : 5}
    >
      <Buttons buttons={buttons.map((button) => ({ ...button, disabled: busy }))} />
    </Row>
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
  share: LobbyShare;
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

function LobbyWindow({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { lobby, refresh } = useLobby(open);
  const multiplayer = useSetting("stageforgeNetworking");
  const [peoplePage, setPeoplePage] = useState(0);
  const [sharesPage, setSharesPage] = useState(0);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    if (open) return;
    setAsking(null);
    setPeoplePage(0);
    setSharesPage(0);
  }, [open]);

  const act = async (person: LobbyPerson, type: string, payload: unknown) => {
    setBusy(person.key);
    try {
      await askPeers(type, payload);
    } catch (error) {
      console.error(`[lobby] ${type}:`, error);
      pushToast({
        source: "Lobby",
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

  const noticeRows = lobby.notice ? 1 : 0;
  const people = pageOf(lobby.people, peoplePage, LIST_ROWS - noticeRows);
  const shares = pageOf(lobby.shares, sharesPage, LIST_ROWS);
  return (
    <Grid
      cols={COLS}
      rows={ROWS}
      width={WIDTH}
      height={HEIGHT}
      pixelSize={PIXEL_SIZE}
      pointerEventsOrder={20}
    >
      <Cell
        col={0}
        row={0}
        colSpan={COLS - 1}
        alignItems="flex-start"
        paddingX={INNER_GAP + TEXT_INSET}
        gap={GAP}
      >
        <CellText fontSize={36} inset={INNER_GAP + TEXT_INSET}>{lobby.title}</CellText>
        {lobby.subtitle !== "" && (
          <CellText fontSize={18} color={COLOR.inkDim} inset={INNER_GAP + TEXT_INSET}>
            {lobby.subtitle}
          </CellText>
        )}
      </Cell>
      <Cell col={COLS - 1} row={0} surface="tile" onClick={onClose}>
        <Icon name="close" size={40} color={COLOR.ink} />
      </Cell>
      <Cell col={0} row={1} colSpan={PEOPLE_COLS} rowSpan={4}>
        <List>
          {lobby.notice && (
            <Row
              row={0}
              title={lobby.notice.title}
              detail={lobby.notice.hint}
              controlCols={multiplayer ? 0 : 3}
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
            </Row>
          )}
          {people.items.map((person, index) => (
            <PersonRow
              key={person.key}
              row={index + noticeRows}
              person={person}
              asking={asking === person.key}
              onAsk={(ask) => setAsking(ask ? person.key : null)}
              busy={busy === person.key}
              actions={actions}
            />
          ))}
          <Pager
            page={people.page}
            pages={people.pages}
            onPage={(page) => {
              setAsking(null);
              setPeoplePage(page);
            }}
          />
        </List>
      </Cell>
      <Cell col={PEOPLE_COLS} row={1} colSpan={COLS - PEOPLE_COLS} rowSpan={4}>
        <List>
          {shares.items.map((share, index) => (
            <ShareRow key={share.key} row={index} share={share} onStop={stopSharing} />
          ))}
          {shares.items.length === 0 && (
            <Row
              row={0}
              title="Nothing is shared"
              detail="Share a display from its menu"
            />
          )}
          <Pager page={shares.page} pages={shares.pages} onPage={setSharesPage} />
        </List>
      </Cell>
    </Grid>
  );
}

/** Built when first opened and then kept, hidden: building it again would stall the view. */
export function LobbyOverlay() {
  const open = useLobbyOpen();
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
  const close = () => setLobbyOpen(false);
  const width = WIDTH * PIXEL_SIZE;
  const height = HEIGHT * PIXEL_SIZE;
  return (
    <group
      ref={group}
      visible={open}
      userData={{ vrcLobby: true, blockGameInput: open }}
      {...({ pointerEventsOrder: 20, intersectChildren: open } as Record<string, unknown>)}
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
          <LobbyWindow open={open} onClose={close} />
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
