/**
 * The lab page's UI, rendered on the server (markdown/lab/README.md, "The page UI").
 *
 * Three parties:
 * - **the page** (`petplay_mediatransport/web/src/viewer.ts`): video, the 2D controller, WebXR.
 *   It owns everything that has to happen in the browser and exposes it as an {@link OverlayHost}.
 * - **the overlay** (`overlay.ts`, served at `/ui/overlay.js`): draws the UI's scene store on a
 *   transparent canvas over the video and sends pointer and key input that lands on UI to the
 *   server. Input elsewhere goes on to the video and the 2D controller as before.
 * - **the UI server** (`server.ts`, one `tab.tsx` worker per connection): runs the uikit app
 *   (`app.tsx`) in a headless tab (`rdp/classes/browserTab.ts`) and streams it as raythree
 *   deltas (`rdp/classes/sceneFeed.ts`).
 *
 * The page describes itself to the UI ({@link PageState}); the UI asks the page to act
 * ({@link PageAction}). An action that needs a user gesture (fullscreen, entering WebXR) still
 * has one: it answers a click within the page's transient activation.
 */
import type { TabDomEvent, TabViewport } from "../rdp/classes/tabProtocol.ts";

export type LabView = "right" | "left" | "stereo" | "full";
export type XrMode = "vr" | "ar";

/** What the page tells the UI about itself; sent whenever it changes. */
export type PageState = {
  /** The receiver's status line ("Live · received …"). */
  status: string;
  live: boolean;
  view: LabView;
  /** Views offered (none for a single-view source). */
  views: LabView[];
  xr: { vr: boolean; ar: boolean; active: XrMode | null; starting: boolean };
  /** The 2D controller's state ("2D control · VRChat"), empty without one. */
  control: string;
  /** Another browser has the controls. */
  takenOver: boolean;
  fullscreen: boolean;
};

export type PageAction =
  | { type: "view"; view: LabView }
  | { type: "fullscreen" }
  | { type: "xr"; mode: XrMode }
  | { type: "takeControl" }
  /** Text for VRChat: its clipboard (paste in VRChat's keyboard) or the chatbox. */
  | { type: "text"; text: string; to: "clipboard" | "chatbox" }
  /** Where keys go: the UI (a text field is open) or the video. */
  | { type: "keys"; to: "ui" | "video" };

/** Overlay → server. */
export type ToLabUi =
  | { viewport: TabViewport }
  | { dom: TabDomEvent }
  | { ack: number }
  | { resync: true }
  | { page: PageState }
  | { openText: true }
  | { paste: string }
  /** The result of a `pageEval` (the debug endpoint, `server.ts`). */
  | { pageEvalResult: { id: number; ok: boolean; value: string } };

/** Server → overlay, besides scene deltas (binary messages). */
export type FromLabUi =
  | { camera: { projection: number[]; world: number[] } }
  | { action: PageAction }
  /** The overlay build the server serves; a page running another one reloads it. */
  | { build: string }
  /**
   * Code for the page to run, from the debug endpoint (`server.ts`, loopback only): the body of
   * an async function with the page's globals and the overlay's `renderer`, `canvas`, `view`,
   * `camera` and `replica`. Its return value comes back JSON-encoded as `pageEvalResult`.
   */
  | { pageEval: { id: number; code: string } };

/** What the page gives the overlay. */
export type OverlayHost = {
  state(): PageState;
  act(action: PageAction): void;
  /** Show the page's own DOM chrome (the fallback while the UI server is unreachable). */
  showChrome(show: boolean): void;
  /** Swap in another overlay build. */
  reload(build: string): void;
};

export type Overlay = {
  /** Open the text field (the 2D controller's Tab); false when the UI can't. */
  openText(): boolean;
  detach(): void;
};
