/** Watches VRChat's window while a frame is up, so that a picture has the game of that moment. */
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";
import {
  listWindows,
  watchWindow,
  type WindowFrame,
  type WindowWatch,
} from "@petplay/classes/watchWindow.ts";
import { wait } from "@petplay/classes/utils.ts";
import { listX11Windows } from "@petplay/classes/x11Windows.ts";
import { insideWindow } from "./game.ts";

const FPS = 30;
/** A frame arrives this long after VRChat drew it (measured on KDE Plasma). */
const DELAY_MS = 25;
const FRAME_TIMEOUT_MS = 400;
/** The first frame of a capture that has just begun. */
const FIRST_FRAME_TIMEOUT_MS = 1500;

/** What the window has inside its title bar and borders, where that can be asked. */
function insideSize(): { width: number; height: number } | null {
  if (Deno.build.os !== "linux") return null;
  try {
    const found = listX11Windows().find(({ name, cls }) => name === "VRChat" && /438100|vrchat/i.test(cls));
    return found ? { width: found.width, height: found.height } : null;
  } catch {
    return null;
  }
}

/** VRChat's window, when it is the game in the headset: other games show other parts of the view. */
async function vrchatWindow(): Promise<string | null> {
  const renderer = await PostMan.find("overlay_renderer");
  if (!renderer) return null;
  const pid = await PostMan.PostMessage(
    { target: renderer, type: "GETSCENEPROCESS", payload: null },
    true,
  ) as number;
  if (!pid) return null;
  const found = (await listWindows()).find((w) =>
    w.pid === pid && !w.minimized && /438100|vrchat/i.test(`${w.app} ${w.title}`)
  );
  return found?.id ?? null;
}

export class GameWatch {
  private on = false;
  private watch: WindowWatch | null = null;
  private starting: Promise<void> = Promise.resolve();
  /** Pictures that still need a frame. */
  private held = 0;
  private latest: (WindowFrame & { at: number }) | null = null;

  set(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    if (on) this.starting = this.start().catch(() => {});
    else this.end();
  }

  private async start(): Promise<void> {
    const window = await vrchatWindow();
    if (!window || this.watch || !(this.on || this.held > 0)) return;
    this.watch = watchWindow({
      window: window as string & Record<never, never>,
      fps: FPS,
      onFrame: ({ pixels, width, height }) => {
        // The memory is reused, here as there: no garbage at 30 frames a second.
        const mine = this.latest?.pixels.length === pixels.length
          ? this.latest.pixels
          : new Uint8Array(pixels.length);
        mine.set(pixels);
        this.latest = { pixels: mine, width, height, at: Date.now() };
      },
    });
  }

  /** The game as it was at `time` (`Date.now()`), or null without VRChat's window. */
  async at(time: number): Promise<WindowFrame | null> {
    this.held++;
    try {
      // The windows are not listed while the desktop asks for permission to capture the screen.
      await Promise.race([this.starting, wait(FIRST_FRAME_TIMEOUT_MS)]);
      if (!this.watch) return null;
      const from = time + DELAY_MS - 500 / FPS;
      const until = Date.now() + (this.latest ? FRAME_TIMEOUT_MS : FIRST_FRAME_TIMEOUT_MS);
      while ((this.latest?.at ?? 0) < from && Date.now() < until) await wait(4);
      if (!this.latest) return null;
      const { pixels, width, height } = this.latest;
      return insideWindow({ pixels: pixels.slice(), width, height }, insideSize());
    } finally {
      this.held--;
      this.end();
    }
  }

  /** Stops watching once the frame is gone and its picture has been taken. */
  private end(): void {
    if (this.on || this.held > 0) return;
    void this.watch?.stop();
    this.watch = null;
    this.latest = null;
  }
}
