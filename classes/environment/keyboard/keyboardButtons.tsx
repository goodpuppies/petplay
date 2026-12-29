/**
 * Mods' buttons on the VR keyboard (`mod.shell.addKeyboardButton`): in the empty space above the
 * arrows, or in a strip between the keys and the window taskbar on a layout without that space.
 */
import React, { useEffect, useRef, useState } from "react";
import { Container } from "../../../submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { type KeyboardButtonContribution, keyboardButtons } from "../../mods/contributions.ts";
import { pulseForPointerEvent } from "../haptics.ts";
import { Icon } from "../ui/icons.tsx";
import { drawableText, Text } from "../ui/text.tsx";
import { COLOR, GAP, INNER_GAP, RADIUS } from "../ui/tokens.ts";
import { getKeyboardLayoutMode, KeyboardPanel, type KeyboardPanelProps } from "./keyboard.tsx";
import { KEYBOARD_TASKBAR_GAP } from "./keyboardTaskbar.tsx";

const STRIP_BUTTON_HEIGHT = 56;
const STRIP_BUTTON_WIDTH = 320;
const STRIP_HEIGHT = STRIP_BUTTON_HEIGHT + 2 * INNER_GAP;
/** From this height on, the icon stands above its label. */
const TALL = 120;
const TALL_ICON = 96;
const FILL_HEIGHT = 5;

function KeyboardButton(
  { button, width, height }: { button: KeyboardButtonContribution; width: number; height: number },
) {
  const [hovered, setHovered] = useState(false);
  const pressed = useRef(false);
  const onPress = useRef(button.onPress);
  onPress.current = button.onPress;
  const press = (down: boolean) => {
    if (pressed.current === down) return;
    pressed.current = down;
    onPress.current(down);
  };
  // The keyboard can close, or the mod stop, under a held button.
  useEffect(() => () => press(false), []);

  const ink = button.active ? COLOR.onAccent : COLOR.ink;
  const fill = button.fill == null ? null : Math.min(1, Math.max(0, button.fill));
  const tall = height >= TALL;
  const fillWidth = width - 2 * RADIUS.slot;
  return (
    <Container
      width={width}
      height={height}
      paddingTop={tall ? FILL_HEIGHT + RADIUS.slot : 0}
      flexShrink={0}
      flexDirection="column"
      borderRadius={RADIUS.slot}
      backgroundColor={button.active ? COLOR.accent : hovered ? COLOR.tileHi : COLOR.tile}
      backgroundOpacity={1}
      onPointerOver={(event: unknown) => {
        setHovered(true);
        pulseForPointerEvent(event, "hover");
      }}
      onPointerOut={() => {
        setHovered(false);
        press(false);
      }}
      onPointerDown={(event: unknown) => {
        pulseForPointerEvent(event, "click");
        press(true);
      }}
      onPointerUp={() => press(false)}
    >
      <Container
        flexGrow={1}
        flexDirection={tall ? "column" : "row"}
        alignItems="center"
        justifyContent="center"
        gap={INNER_GAP}
        backgroundOpacity={0}
      >
        <Icon name={button.icon} size={tall ? Math.min(TALL_ICON, height * 0.45) : 32} color={ink} />
        <Text color={ink} fontSize={24}>{drawableText(button.label ?? button.tooltip)}</Text>
      </Container>
      {fill == null && tall && (
        // The bar's place, so that nothing jumps when it appears.
        <Container height={FILL_HEIGHT} marginBottom={RADIUS.slot} backgroundOpacity={0} />
      )}
      {fill != null && (
        <Container
          width={fillWidth}
          height={FILL_HEIGHT}
          marginX={RADIUS.slot}
          marginBottom={tall ? RADIUS.slot : INNER_GAP / 2}
          flexDirection="row"
          backgroundOpacity={0}
        >
          <Container
            width={Math.max(1, fillWidth * fill)}
            height={FILL_HEIGHT}
            borderRadius={FILL_HEIGHT / 2}
            backgroundColor={ink}
            backgroundOpacity={1}
          />
        </Container>
      )}
    </Container>
  );
}

/** {@link KeyboardPanel} with mods' buttons. */
export function KeyboardPanelWithButtons(
  { topBar, topBarHeight = 0, topBarGap = KEYBOARD_TASKBAR_GAP, ...props }: KeyboardPanelProps,
) {
  const buttons = keyboardButtons.use();
  if (buttons.length === 0) {
    return (
      <KeyboardPanel {...props} topBar={topBar} topBarHeight={topBarHeight} topBarGap={topBarGap} />
    );
  }
  if ((props.layoutMode ?? getKeyboardLayoutMode()) === "arrows") {
    return (
      <KeyboardPanel
        {...props}
        topBar={topBar}
        topBarHeight={topBarHeight}
        topBarGap={topBarGap}
        aboveArrows={(width, height) => (
          <Container flexDirection="column" gap={INNER_GAP} backgroundOpacity={0}>
            {buttons.map((button) => (
              <KeyboardButton
                key={button.id}
                button={button}
                width={width}
                height={(height - (buttons.length - 1) * INNER_GAP) / buttons.length}
              />
            ))}
          </Container>
        )}
      />
    );
  }
  const below = topBar != null && topBarHeight > 0;
  return (
    <KeyboardPanel
      {...props}
      topBarGap={topBarGap}
      topBarHeight={STRIP_HEIGHT + (below ? topBarHeight + topBarGap : 0)}
      topBar={(widthUnits) => (
        <Container flexDirection="column" gap={topBarGap} backgroundOpacity={0}>
          <Container
            width={widthUnits}
            height={STRIP_HEIGHT}
            padding={INNER_GAP}
            gap={INNER_GAP}
            flexDirection="row"
            justifyContent="center"
            borderRadius={RADIUS.shell - GAP}
            backgroundColor={COLOR.ground}
            backgroundOpacity={1}
          >
            {buttons.map((button) => (
              <KeyboardButton
                key={button.id}
                button={button}
                width={STRIP_BUTTON_WIDTH}
                height={STRIP_BUTTON_HEIGHT}
              />
            ))}
          </Container>
          {below ? topBar(widthUnits) : null}
        </Container>
      )}
    />
  );
}
