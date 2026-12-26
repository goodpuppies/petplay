/**
 * Which part of the desktop the user picked in the screen-sharing dialog (Linux). PetPlay takes the
 * full workspace or one display: `desktopSource` works out which it was, and the scene fits its
 * displays to it.
 */
import type { WorkspaceOutput } from "./workspaceDisplays.ts";

/** What the portal says about the picked source (`PickedSource` in screen-streamer's scap). */
export type PickedSource = {
  /** Logical coordinates, like `size`. */
  position?: [number, number] | null;
  size?: [number, number] | null;
  sourceType?: number | null;
  name?: string | null;
};

/** Neither field: the full workspace, or a portal that does not say. */
export type CaptureChoice = {
  /** The one captured display's `WorkspaceOutput.id`. */
  display?: string;
  /** The picture's size, when the desktop's displays are not known. */
  size?: [number, number];
};

const SOURCE_MONITOR = 1;
/** Fractional scales round a display's logical size differently here and there. */
const SAME_SIZE = 2;

const near = (a: number, b: number) => Math.abs(a - b) <= SAME_SIZE;

/** `outputs`: the desktop's displays, empty when unknown. Null: a window or a region. */
export function captureChoiceOf(
  picked: PickedSource,
  outputs: readonly WorkspaceOutput[],
): CaptureChoice | null {
  if (picked.sourceType != null && picked.sourceType !== SOURCE_MONITOR) return null;
  const { position, size } = picked;
  if (outputs.length === 0) return size ? { size } : {};

  const named = picked.name ? outputs.find((output) => output.name === picked.name) : undefined;
  if (named) return { display: named.id };
  if (!size) return {};

  const sameSize = outputs.filter((output) =>
    near(output.logicalWidth, size[0]) && near(output.logicalHeight, size[1])
  );
  if (position) {
    const there = sameSize.find((output) =>
      near(output.logicalX, position[0]) && near(output.logicalY, position[1])
    );
    if (there) return { display: there.id };
  }
  const left = Math.min(...outputs.map((output) => output.logicalX));
  const top = Math.min(...outputs.map((output) => output.logicalY));
  const right = Math.max(...outputs.map((output) => output.logicalX + output.logicalWidth));
  const bottom = Math.max(...outputs.map((output) => output.logicalY + output.logicalHeight));
  if (near(right - left, size[0]) && near(bottom - top, size[1])) return {};
  return sameSize.length === 1 ? { display: sameSize[0].id } : null;
}

/** The displays as the captured picture shows them. */
export function capturedOutputs(
  outputs: WorkspaceOutput[],
  choice: CaptureChoice,
): WorkspaceOutput[] {
  if (choice.size && outputs.length === 1) {
    const [logicalWidth, logicalHeight] = choice.size;
    return [{ ...outputs[0], logicalWidth, logicalHeight }];
  }
  // A display that is gone, or a layout read from another session: nothing to fit to.
  if (!outputs.some((output) => output.id === choice.display)) return outputs;
  return outputs.map((output) =>
    output.id === choice.display
      // The picture is this display alone, but the mouse still moves over the whole desktop.
      ? { ...output, crop: { x: 0, y: 0, width: 1, height: 1 }, desktopRegion: output.crop }
      : { ...output, notCaptured: true }
  );
}

let current: CaptureChoice = {};
const listeners = new Set<() => void>();

export function getCaptureChoice(): CaptureChoice {
  return current;
}

export function setCaptureChoice(choice: CaptureChoice): void {
  if (JSON.stringify(choice) === JSON.stringify(current)) return;
  current = choice;
  for (const listener of listeners) listener();
}

export function subscribeCaptureChoice(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
