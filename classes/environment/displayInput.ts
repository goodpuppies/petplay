/** Mouse and keyboard for a display that shows someone else's desktop, or one of this machine's windows. */
import React from "react";
import { PostMan } from "../../submodules/stageforge/mod.ts";
import type { DisplayMouseSink } from "./displayInstance/logic.tsx";
import { createDesktopInputSinks } from "./desktopInputSink.ts";
import { createDesktopInputRouting } from "./keyboard/desktopKeyboardRouting.ts";
import { focusKeyboard, releaseKeyboard } from "./keyboard/keyboardFocus.ts";
import type { WorkspaceOutput, WorkspaceRect } from "./workspaceDisplays.ts";

export type FeedInput = ReturnType<typeof createDesktopInputRouting> & {
  focusWindowId?: string;
  focusWindow?: () => Promise<void>;
};

/** The last window focused via `FOCUSWINDOW` and when, so clicks raise background windows first. */
let lastFocusedWindow: { id: string; at: number } | null = null;

/** Input to a household feed's desktopInput (`INPUTTARGET`); null while there is none. */
export function useFeedInput(
  id: string,
  household: WorkspaceOutput["household"],
  inputActor: string | undefined,
  feed: WorkspaceOutput | undefined,
): FeedInput | null {
  const [input, setInput] = React.useState<FeedInput | null>(null);
  React.useEffect(() => {
    setInput(null);
    if (!inputActor || !household) return;
    let cancelled = false;
    (PostMan.PostMessage({
      target: household.provider,
      type: "INPUTTARGET",
      payload: { desktop: household.desktop },
    }, true) as Promise<
      {
        actor: string;
        proof?: string;
        region?: { x: number; y: number; width: number; height: number };
        focusSource?: string;
        focusWindow?: string;
        focusProof?: string;
      } | null
    >).then((target) => {
      if (cancelled || !target || target.actor !== inputActor) return;
      const sinks = createDesktopInputSinks(target.actor, null, target.proof, target.region);
      const routing = createDesktopInputRouting(sinks.mouse, sinks.keyboard);
      const focusWindow = target.focusSource && target.focusWindow
        ? async () => {
          try {
            const msg = target.focusProof
              ? {
                target: target.focusSource!,
                type: "GUARDED",
                payload: {
                  proof: target.focusProof,
                  type: "FOCUSWINDOW",
                  payload: { window: target.focusWindow },
                },
              }
              : {
                target: target.focusSource!,
                type: "FOCUSWINDOW",
                payload: { window: target.focusWindow },
              };
            await Promise.race([
              PostMan.PostMessage(msg, true),
              new Promise((r) => setTimeout(r, 150)),
            ]);
            // Give KWin a frame to raise the window before the uinput click lands.
            await new Promise((r) => setTimeout(r, 25));
            lastFocusedWindow = target.focusWindow
              ? { id: target.focusWindow, at: Date.now() }
              : null;
          } catch { /* source shutting down */ }
        }
        : undefined;
      setInput({ ...routing, focusWindowId: target.focusWindow, focusWindow });
    }).catch(() => {});
    return () => {
      cancelled = true;
      releaseKeyboard(id);
    };
  }, [
    inputActor,
    household?.provider,
    household?.desktop,
    feed?.logicalX,
    feed?.logicalY,
    feed?.logicalWidth,
    feed?.logicalHeight,
    id,
  ]);
  return input;
}

/** Where a display's mouse events go: `input`, or `onMouse` (this machine's desktop) without it. */
export function useDisplayMouseSink(
  id: string,
  input: FeedInput | null,
  onMouse: DisplayMouseSink,
  crop: WorkspaceRect,
): DisplayMouseSink {
  const pending = React.useRef<Promise<void>>(Promise.resolve());
  return React.useMemo<DisplayMouseSink>(() => (event) => {
    const mapped = {
      ...event,
      x: crop.x + event.x * crop.width,
      y: crop.y + event.y * crop.height,
    };
    const sendMouse = input?.onMouse ?? onMouse;
    // Clicking or scrolling a display gives the keyboard to the desktop it shows, and raises a
    // background window BEFORE injecting the event so an overlapping window doesn't take it.
    // Hovering alone focuses nothing: the keyboard stays where the last click or scroll put it.
    if ((event.kind === "button" && event.pressed) || event.kind === "wheel") {
      focusKeyboard(id, input?.onKey ?? null);
      if (input?.focusWindow && input.focusWindowId) {
        const recentlyFocused = lastFocusedWindow?.id === input.focusWindowId &&
          Date.now() - lastFocusedWindow.at < 800;
        if (!recentlyFocused) {
          const raise = input.focusWindow();
          pending.current = raise.then(() => sendMouse(mapped));
          return;
        }
        lastFocusedWindow = { id: input.focusWindowId, at: Date.now() };
        if (event.kind === "wheel") {
          // Keep scrolls ordered after a raise that is still in flight.
          pending.current = pending.current.then(() => sendMouse(mapped));
          return;
        }
      } else {
        lastFocusedWindow = null;
      }
    } else if (event.kind === "button" && !event.pressed) {
      // Keep button-up ordered after any delayed focus-then-button-down.
      pending.current = pending.current.then(() => sendMouse(mapped));
      return;
    }
    sendMouse(mapped);
  }, [id, onMouse, input, crop.x, crop.y, crop.width, crop.height]);
}
