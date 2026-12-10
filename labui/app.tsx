/**
 * The lab page's UI (`protocol.ts`), drawn over the video in CSS pixels: a small status pill in
 * the bottom-left corner that opens the menu (view, fullscreen, WebXR, controls), and the text
 * field for VRChat at the bottom centre while it is open. Everything else is transparent, and the
 * overlay lets input there through to the video.
 */
import React, { useState } from "react";
import { Container, Text } from "../submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { TabBody, useTabSize } from "../rdp/classes/browserTab.ts";
import type { LabView, PageAction, PageState } from "./protocol.ts";

const PANEL = "#101318";
const BUTTON = "#262b35";
const BUTTON_HOVER = "#343a47";
const SELECTED = "#3b4a63";
const TEXT = "#e8ebf1";
const DIM = "#9aa3b2";
const LIVE = "#5fd38a";
const WAITING = "#e8b04a";

const VIEW_LABELS: Record<LabView, string> = {
  right: "Single eye",
  left: "Left eye",
  stereo: "Stereo",
  full: "Full",
};

const HELP = [
  "Mouse: point · click trigger · Alt+click grab · right-drag look · wheel stick",
  "WASD move · Q/E down/up · G grip · Z/X A/B (Shift: left X/Y) · C stick click",
  "M dashboard · arrows left stick · H swap aiming hand",
  "Pull a held window close with the wheel and it fills the view",
  "In VRChat: WASD walk (Shift slower) · Q/E turn · Space jump",
  "R menu: tap for the quick menu; hold for the radial, mouse steers, click selects",
  "Tab: text for VRChat",
];

export type TextField = { open: boolean; value: string };

export type LabAppProps = {
  page: PageState | null;
  text: TextField;
  act(action: PageAction): void;
  /** The UI server lost the page's state (it is starting). */
  connecting?: boolean;
};

function Button(
  { label, onClick, selected = false, disabled = false }: {
    label: string;
    onClick(): void;
    selected?: boolean;
    disabled?: boolean;
  },
) {
  const [hovered, setHovered] = useState(false);
  return (
    <Container
      paddingX={10}
      paddingY={6}
      borderRadius={6}
      backgroundColor={selected ? SELECTED : hovered && !disabled ? BUTTON_HOVER : BUTTON}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onClick={(event) => {
        event.stopPropagation();
        if (!disabled) onClick();
      }}
    >
      <Text fontSize={13} color={disabled ? DIM : TEXT}>{label}</Text>
    </Container>
  );
}

function Menu({ page, act }: { page: PageState; act: LabAppProps["act"] }) {
  const [help, setHelp] = useState(false);
  const { xr } = page;
  const xrLabel = (mode: "vr" | "ar") =>
    `${xr.active === mode ? "Exit" : "Enter"} ${mode.toUpperCase()}`;
  return (
    <Container
      flexDirection="column"
      padding={12}
      gap={10}
      borderRadius={10}
      backgroundColor={PANEL}
      backgroundOpacity={0.92}
      onClick={(event) => event.stopPropagation()}
    >
      <Text fontSize={12} color={DIM}>{page.status}</Text>
      {page.control
        ? (
          <Container flexDirection="row" alignItems="center" gap={10}>
            <Text fontSize={12} color={page.takenOver ? WAITING : DIM}>{page.control}</Text>
            {page.takenOver
              ? <Button label="Take control" onClick={() => act({ type: "takeControl" })} />
              : null}
          </Container>
        )
        : null}
      {page.views.length > 1
        ? (
          <Container flexDirection="row" gap={6}>
            {page.views.map((view) => (
              <Button
                key={view}
                label={VIEW_LABELS[view]}
                selected={page.view === view}
                onClick={() => act({ type: "view", view })}
              />
            ))}
          </Container>
        )
        : null}
      <Container flexDirection="row" gap={6}>
        <Button
          label={page.fullscreen ? "Exit fullscreen" : "Fullscreen"}
          onClick={() => act({ type: "fullscreen" })}
        />
        {(["vr", "ar"] as const).filter((mode) => xr[mode]).map((mode) => (
          <Button
            key={mode}
            label={xrLabel(mode)}
            disabled={xr.starting || (xr.active != null && xr.active !== mode)}
            onClick={() => act({ type: "xr", mode })}
          />
        ))}
        <Button label="Controls" selected={help} onClick={() => setHelp(!help)} />
      </Container>
      {help
        ? (
          <Container flexDirection="column" gap={4}>
            {HELP.map((line) => <Text key={line} fontSize={12} color={DIM}>{line}</Text>)}
          </Container>
        )
        : null}
    </Container>
  );
}

function TextEntry({ text }: { text: TextField }) {
  const tab = useTabSize();
  const width = Math.min(900, tab.width - 32);
  return (
    <Container
      positionType="absolute"
      positionBottom={12}
      positionLeft={(tab.width - width) / 2}
      width={width}
      flexDirection="column"
      padding={10}
      gap={6}
      borderRadius={8}
      backgroundColor={PANEL}
      backgroundOpacity={0.94}
      onClick={(event) => event.stopPropagation()}
    >
      <Container
        paddingX={8}
        paddingY={6}
        borderRadius={5}
        backgroundColor="#1d222b"
        flexDirection="row"
      >
        <Text fontSize={16} color={TEXT}>{`${text.value.slice(-110)}▏`}</Text>
      </Container>
      <Text fontSize={12} color={DIM}>
        Text for VRChat · Enter: copy (paste in VRChat's keyboard) · Shift+Enter: chatbox · Esc or
        Tab closes
      </Text>
    </Container>
  );
}

export function LabApp({ page, text, act, connecting = false }: LabAppProps) {
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const live = page?.live ?? false;
  // Quiet while all is well, so the pill hides as little of the picture as it can.
  const quiet = live && !open && !hovered;
  return (
    <TabBody
      flexDirection="column"
      justifyContent="flex-end"
      alignItems="flex-start"
      padding={10}
      gap={8}
    >
      {open && page ? <Menu page={page} act={act} /> : null}
      <Container
        flexDirection="row"
        alignItems="center"
        gap={8}
        paddingX={10}
        paddingY={5}
        borderRadius={13}
        backgroundColor={PANEL}
        backgroundOpacity={quiet ? 0.35 : 0.9}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onClick={(event) => {
          event.stopPropagation();
          setOpen(!open);
        }}
      >
        <Container
          width={8}
          height={8}
          borderRadius={4}
          backgroundColor={live ? LIVE : WAITING}
        />
        <Text fontSize={13} color={quiet ? DIM : TEXT}>
          {connecting || !page ? "PetPlay" : live ? "PetPlay" : `PetPlay · ${page.status}`}
        </Text>
      </Container>
      {text.open ? <TextEntry text={text} /> : null}
    </TabBody>
  );
}
