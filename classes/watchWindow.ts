/**
 * Pictures of a desktop window, or of whatever game is running, the same on every platform. This is
 * the way for a mod to look at a window: it needs no OS calls of its own. PetPlay's capture
 * (`rdp/desktopSource.ts`) does the work: KWin on KDE Plasma, Windows Graphics Capture on Windows.
 *
 * Frames are copies in ordinary memory, for measuring and snapshots. To show a window in VR, use
 * PetPlay's window displays (`petplay/localWindows.ts`).
 */
import { type ActorId, PostMan } from "../submodules/stageforge/mod.ts";
import type { WindowInfo } from "../rdp/classes/windowCapture.ts";
import { getPetplayLogger } from "./logging.ts";
import { FrameReceiver } from "./ScreenCapturer/frameReceiver.ts";
import type { CapturedFrame } from "./ScreenCapturer/scclass.ts";

export type { WindowInfo };

export type WindowFrame = {
  /**
   * BGRA, 8 bits each, sRGB, rows top to bottom without padding. Without `maxWidth` the memory is
   * reused after `onFrame` returns: copy what you keep.
   */
  pixels: Uint8Array;
  width: number;
  height: number;
};

export type WindowStatus =
  | "starting"
  /** Frames arrive. A window that does not change sends none. */
  | "live"
  /** `window: "game"`, and SteamVR runs no game. */
  | "no-game"
  /** The window is closed or minimised, or the game has none. */
  | "no-window"
  /** Capture failed; it is tried again. */
  | "failed"
  /** No window capture on this system. */
  | "unsupported";

export type WatchWindowOptions = {
  /** `"game"` follows the game SteamVR runs, through restarts; else an `id` from `listWindows`. */
  window: "game" | (string & Record<never, never>);
  /** At most this many frames a second, 1..240. Default 1. */
  fps?: number;
  /** Shrinks wider frames to this width, keeping their shape. */
  maxWidth?: number;
  onFrame: (frame: WindowFrame) => void;
  /** Called when the status changes. */
  onStatus?: (status: WindowStatus) => void;
};

export type WindowWatch = {
  readonly status: WindowStatus;
  /** Ends the capture; no callback runs after this is called. */
  stop(): Promise<void>;
};

const CHECK_MS = 4_000;
/** Without frames for this long, the window may be gone. */
const QUIET_MS = 5_000;

const supported = () => Deno.build.os === "linux" || Deno.build.os === "windows";

async function requestWindows(source: ActorId): Promise<WindowInfo[]> {
  return await PostMan.PostMessage(
    { target: source, type: "LISTWINDOWS", payload: { regions: false } },
    true,
  ) as WindowInfo[];
}

/** This machine's desktop windows. */
export async function listWindows(): Promise<WindowInfo[]> {
  const source = supported() ? await PostMan.find("desktopSource") : null;
  return source ? await requestWindows(source) : [];
}

/** The largest shown window of process `pid`. */
export function gameWindow(windows: WindowInfo[], pid: number): WindowInfo | null {
  const area = (w: WindowInfo) => w.width * w.height;
  return windows
    .filter((w) => w.pid === pid && !w.minimized && w.width >= 64 && w.height >= 64)
    .reduce<WindowInfo | null>((best, w) => best && area(best) >= area(w) ? best : w, null);
}

/** Up to this many samples each way are averaged into one shrunk pixel. */
const SAMPLES = 4;

/** `frame` at most `maxWidth` wide, in memory of its own. */
export function shrinkFrame(frame: WindowFrame, maxWidth: number): WindowFrame {
  const scale = Math.max(1, frame.width / Math.max(1, Math.floor(maxWidth)));
  const width = Math.max(1, Math.round(frame.width / scale));
  const height = Math.max(1, Math.round(frame.height / scale));
  const pixels = new Uint8Array(width * height * 4);
  const each = Math.min(SAMPLES, Math.ceil(scale));
  const positions = (to: number, from: number) =>
    Int32Array.from({ length: to * each }, (_, i) => Math.floor((i + 0.5) * from / (to * each)));
  const xs = positions(width, frame.width), ys = positions(height, frame.height);
  const count = each * each;
  for (let y = 0, out = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let b = 0, g = 0, r = 0, a = 0;
      for (let j = 0; j < each; j++) {
        const row = ys[y * each + j]! * frame.width;
        for (let i = 0; i < each; i++) {
          const at = (row + xs[x * each + i]!) * 4;
          b += frame.pixels[at]!;
          g += frame.pixels[at + 1]!;
          r += frame.pixels[at + 2]!;
          a += frame.pixels[at + 3]!;
        }
      }
      pixels[out++] = Math.round(b / count);
      pixels[out++] = Math.round(g / count);
      pixels[out++] = Math.round(r / count);
      pixels[out++] = Math.round(a / count);
    }
  }
  return { pixels, width, height };
}

type Capture = { source: ActorId; window: string; pid: number };

class Watch implements WindowWatch {
  status: WindowStatus = "starting";
  #receiver: FrameReceiver | null = null;
  #capture: Capture | null = null;
  #lastFrameAt = 0;
  #stopped = false;
  #timer: ReturnType<typeof setInterval> | null = null;
  #checking: Promise<void> | null = null;
  readonly #log = getPetplayLogger(["watchWindow"]);

  constructor(readonly options: WatchWindowOptions) {
    if (!supported()) {
      queueMicrotask(() => this.#report("unsupported"));
      return;
    }
    this.#timer = setInterval(() => this.#check(), CHECK_MS);
    this.#check();
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    if (this.#timer !== null) clearInterval(this.#timer);
    await this.#checking;
    // Disposed first: should the request below fail, the capture ends for want of a receiver.
    const port = this.#receiver?.port;
    this.#receiver?.dispose();
    await this.#release(port).catch(() => {});
  }

  #report(status: WindowStatus): void {
    if (this.#stopped || status === this.status) return;
    this.status = status;
    this.#call(() => this.options.onStatus?.(status));
  }

  /** A callback that throws must not end the watch. */
  #call(callback: () => void): void {
    try {
      callback();
    } catch (error) {
      this.#log.error("callback failed: {error}", { error: String(error) });
    }
  }

  #check(): void {
    this.#checking ??= this.#follow().catch((error) => {
      if (this.status !== "failed") {
        this.#log.warning("window capture failed: {error}", { error: String(error) });
      }
      this.#report("failed");
    }).finally(() => {
      this.#checking = null;
    });
  }

  /** Makes sure the right window is captured. */
  async #follow(): Promise<void> {
    const { window: wanted, fps = 1 } = this.options;
    let pid = 0;
    if (wanted === "game") {
      const renderer = await PostMan.find("overlay_renderer");
      pid = renderer
        ? await PostMan.PostMessage(
          { target: renderer, type: "GETSCENEPROCESS", payload: null },
          true,
        ) as number
        : 0;
      if (!pid) {
        await this.#release();
        return this.#report("no-game");
      }
    }
    const current = this.#capture;
    const running = current?.pid === pid && this.#receiver?.connected === true;
    // Listing windows is not free, so only when something looks wrong.
    if (running && performance.now() - this.#lastFrameAt < QUIET_MS) return;

    const source = await PostMan.find("desktopSource");
    if (!source) return; // PetPlay is still starting
    const windows = await requestWindows(source);
    const kept = running ? windows.find((w) => w.id === current!.window) : undefined;
    if (kept) return kept.minimized ? this.#report("no-window") : undefined;
    const found = wanted === "game"
      ? gameWindow(windows, pid)
      : windows.find((w) => w.id === wanted && !w.minimized);
    await this.#release();
    if (!found) return this.#report("no-window");
    if (this.#stopped) return;

    if (!this.#receiver) {
      this.#receiver = await FrameReceiver.start();
      void this.#pump(this.#receiver);
    }
    this.#capture = { source, window: found.id, pid };
    this.#lastFrameAt = performance.now();
    await PostMan.PostMessage({
      target: source,
      type: "ADDWINDOWFRAMESINK",
      payload: { window: found.id, port: this.#receiver.port, fps },
    }, true);
  }

  async #release(port = this.#receiver?.port): Promise<void> {
    const capture = this.#capture;
    this.#capture = null;
    if (!capture) return;
    await PostMan.PostMessage({
      target: capture.source,
      type: "REMOVEWINDOWFRAMESINK",
      payload: { window: capture.window, port },
    }, true);
  }

  async #pump(receiver: FrameReceiver): Promise<void> {
    let last: CapturedFrame | null = null;
    while (!this.#stopped) {
      const frame = await receiver.nextFrame(last, QUIET_MS);
      if (!frame || frame === last) continue;
      last = frame;
      // Null: a late frame of a window no longer watched.
      if (this.#stopped || !this.#capture) continue;
      this.#lastFrameAt = performance.now();
      this.#report("live");
      const { width, height } = frame;
      const full = { pixels: frame.data as Uint8Array, width, height };
      const { maxWidth } = this.options;
      this.#call(() => this.options.onFrame(maxWidth ? shrinkFrame(full, maxWidth) : full));
    }
  }
}

/**
 * Watches a window until `stop`. Several watches, and PetPlay's own displays, can share a window.
 *
 * ```ts
 * const watch = watchWindow({
 *   window: "game",
 *   maxWidth: 48,
 *   onFrame: ({ pixels, width, height }) => {},
 *   onStatus: (status) => {},
 * });
 * await watch.stop();
 * ```
 */
export function watchWindow(options: WatchWindowOptions): WindowWatch {
  return new Watch(options);
}
