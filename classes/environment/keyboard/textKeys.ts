/** The VR keyboard's keys as edits to a line of text in PetPlay's own UI. */
import type { KeyboardLogicEvent } from "./types.ts";

const MAX_LENGTH = 60;

export type TextKeyResult = { text: string } | { action: "submit" | "cancel" };

export function applyTextKey(
  text: string,
  event: KeyboardLogicEvent,
): TextKeyResult {
  if (event.kind === "text") {
    const { over = "" } = event;
    // Not there when the field was full.
    if (!text.endsWith(over)) return { text };
    const kept = text.slice(0, text.length - over.length);
    return { text: (kept + event.text).trimStart().slice(0, MAX_LENGTH) };
  }
  if (event.kind !== "key" || event.pressed === false) return { text };
  switch (event.scanCodeHex.toUpperCase()) {
    case "0E":
      return { text: text.slice(0, -1) };
    case "1C":
    case "E01C":
      return { action: "submit" };
    case "01":
      return { action: "cancel" };
    case "39":
      return { text: text === "" ? text : `${text} `.slice(0, MAX_LENGTH) };
  }
  const { char } = event;
  const printable = char != null && char.length === 1 && char >= " ";
  return { text: printable ? (text + char).slice(0, MAX_LENGTH) : text };
}
