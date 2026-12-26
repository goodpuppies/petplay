/** What `toaster.ts` sends, without its actor imports (UI modules and the log use these). */

/** Picks the icon and the sound. The names are the notice types Garry's Mod has, plus `warning`. */
export type MessageKind = "generic" | "error" | "warning" | "undo" | "hint" | "cleanup";

/** How a message looks; also what a notice in the log may carry (`logNotice` in `logging.ts`). */
export type HudMessageOptions = {
  kind?: MessageKind;
  /** An emoji to show instead of the kind's icon. One that starts the text is used as well. */
  icon?: string;
  /** Time on screen; the user's setting by default. */
  seconds?: number;
  /**
   * A later message with the same id updates this one's progress and time. With another text, icon
   * or kind it is a new notice, and this one leaves.
   */
  id?: string;
  /** Shows a bar and keeps the message up until 1. `null` is "working on it", without an amount. */
  progress?: number | null;
  /**
   * `false` for no sound, or a sound of your own instead of the kind's: the `file:` URL of a WAV,
   * OGG or MP3, `new URL("./ding.ogg", import.meta.url).href`. Up to 10 seconds of it play.
   */
  sound?: boolean | string;
};

export type HudMessage = HudMessageOptions & { text: string };

/** What became of a saved file, for the developer. */
export function hotReloadNotice(ok: boolean, what: string): HudMessage {
  return ok
    ? { kind: "undo", icon: "🔥", text: `Hot reload: ${what}` }
    : { kind: "warning", text: `Not hot reloaded: ${what}`, seconds: 8 };
}

export type Vec3 = readonly [number, number, number];

/** Text at a place in the scene, facing the user. */
export type SpatialMessage = {
  /** A later message with the same id replaces this one; sending a new `position` moves it. */
  id: string;
  text: string;
  /** Metres in PetPlay's scene (its playspace frame, floor at y = 0), the bottom of the text. */
  position: Vec3;
  /**
   * `notice` (default) looks like a HUD message, `chat` is a speech line, `nameplate` a name to
   * keep above someone.
   */
  style?: "notice" | "chat" | "nameplate";
  /** Messages with the same group stack at one place: chat lines above their sender's nameplate. */
  group?: string;
  kind?: MessageKind;
  /** An emoji, as for HUD messages; the only icon `chat` can have. */
  icon?: string;
  /** Text colour, `#rrggbb`. */
  color?: string;
  /** Removed after this long; stays until `hideSpatialMessage` without it. */
  seconds?: number;
  /** Plays at `position` when it first appears: `true` for the kind's sound, or your own as above. */
  sound?: boolean | string;
};

/** The `modMessages.ts` channel the Toaster mod listens on, in `webxr`. */
export const TOASTER_CHANNEL = "toaster";

export type ToasterChannelData =
  | { op: "show"; message: HudMessage }
  | { op: "hide"; id: string }
  | { op: "showSpatial"; message: SpatialMessage }
  | { op: "hideSpatial"; id: string };
