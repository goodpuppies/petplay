/** Has the picture taken by whoever draws the scene, and puts it on the clipboard. */
import { join } from "@std/path";
import { Buffer } from "node:buffer";
import { PNG } from "pngjs";
import { actorState, PostMan } from "@petplay/submodules/stageforge/mod.ts";
import { copyImageToClipboard } from "@petplay/classes/clipboard.ts";
import { getPetplayLogger, initLogging } from "@petplay/classes/logging.ts";
import type {
  PictureCamera,
  PictureRequest,
  PictureResult,
} from "@petplay/classes/scenePicture.ts";
import { showHudMessage } from "@petplay/classes/toaster.ts";
import type { WindowFrame } from "@petplay/classes/watchWindow.ts";
import { wait } from "@petplay/classes/utils.ts";
import { CHANNEL } from "./frame.ts";
import { type Backdrop, type GameEye, putTogether } from "./game.ts";
import { GameWatch } from "./gameWatch.ts";

initLogging({ actor: "handsFrame" });
const log = getPetplayLogger(["handsFrame"]);

/** A game's picture takes seconds to compress well. */
const FAST = { deflateLevel: 1, filterType: 1 as const };
const RENDERERS = ["overlay_renderer", "openxr_renderer"];
const PICTURE_TIMEOUT_MS = 5000;
const DESKTOP_TIMEOUT_MS = 500;
const VIEW_TIMEOUT_MS = 20_000;

const BACKGROUND = [27, 29, 34, 255] as const;

/** What to take a picture of. */
export type Shot = Omit<PictureCamera, "background"> & {
  /** `Date.now()` then. */
  at: number;
  /** Null while the headset's lens is not known: no game then. */
  eye: GameEye | null;
};

const game = new GameWatch();
const state = actorState({ name: "hands_frame", last: null as string | null });

async function ask<T>(target: string, type: string, payload: unknown = null): Promise<T> {
  return await PostMan.PostMessage({ target, type, payload }, true) as T;
}

async function findRenderer(): Promise<string | null> {
  for (const name of RENDERERS) {
    const id = await PostMan.find(name);
    if (id) return id;
  }
  return null;
}

/** Has the desktop's pixels sent to the renderer. Whether they are coming. */
async function shareDesktop(): Promise<boolean> {
  const host = await PostMan.find("display_overlay_host");
  if (!host) return false;
  const shared = ask<boolean>(host, "SHAREDESKTOPPIXELS").catch(() => false);
  return await Promise.race([shared, wait(DESKTOP_TIMEOUT_MS).then(() => false)]) === true;
}

/** The headset's renderer writes raw pixels, so that it does not spend its time on a PNG. */
async function fromRenderer(
  target: string,
  { at: _at, eye, ...camera }: Shot,
  frame: Promise<WindowFrame | null>,
  path: string,
): Promise<void> {
  const raw = `${path}.rgba`;
  try {
    const request: PictureRequest = {
      ...camera,
      background: [0, 0, 0, 0],
      path: raw,
      desktop: await shareDesktop(),
    };
    const result = await Promise.race([
      ask<PictureResult>(target, "TAKEPICTURE", request),
      wait(PICTURE_TIMEOUT_MS).then((): PictureResult => ({ ok: false, error: "no answer" })),
    ]);
    if (!result?.ok) throw new Error(result?.error ?? "the renderer cannot take pictures");
    if (result.desktops === "missing") log.warning("the desktop's pixels did not come");
    const { width, height } = result;
    const pixels = await Deno.readFile(raw);
    const png = new PNG({ width, height });
    const shown = await frame;
    const behind: Backdrop | null = shown && eye && { frame: shown, eye };
    png.data.set(putTogether(pixels, camera, BACKGROUND, behind));
    await Deno.writeFile(path, new Uint8Array(PNG.sync.write(png, FAST)));
  } finally {
    await Deno.remove(raw).catch(() => {});
  }
}

type ViewStatus = {
  actorId?: string | null;
  details?: { running?: boolean; payloadHeld?: boolean; lastError?: string | null } | null;
};

/** Without a headset, a hidden desktop view draws it, as for `client capture`. */
async function fromDesktopView(shot: Shot, path: string): Promise<void> {
  const main = await PostMan.find("main");
  if (!main) throw new Error("nothing draws the scene");
  const status = () => ask<ViewStatus>(main, "DESKTOPVIEWSTATUS");
  const ours = !(await status()).details?.running;
  const { at: _at, eye: _eye, ...camera } = shot;
  const { width, height } = camera;
  if (ours) await ask(main, "STARTDESKTOPVIEW", { hidden: true, width, height });
  try {
    const deadline = Date.now() + VIEW_TIMEOUT_MS;
    let view: string | null = null;
    while (!view) {
      const { actorId, details } = await status();
      if (details?.running && details.payloadHeld) view = actorId ?? null;
      if (details?.lastError) throw new Error(details.lastError);
      if (Date.now() > deadline) throw new Error("the desktop view did not open");
      if (!view) await wait(50);
    }
    const result = await ask<{ ok: boolean; error?: string }>(view, "REQUESTCAPTURE", {
      path,
      camera: { ...camera, background: BACKGROUND, bystander: false, withoutPointers: true },
    });
    if (!result.ok) throw new Error(result.error);
    if (ours) return;
    // Someone else's view keeps its shape: what it shows beside the frame is cut off.
    const png = PNG.sync.read(Buffer.from(await Deno.readFile(path)));
    const wide = Math.min(png.width, Math.round(png.height * width / height));
    const out = new PNG({ width: wide, height: png.height });
    PNG.bitblt(png, out, (png.width - wide) >> 1, 0, wide, png.height, 0, 0);
    await Deno.writeFile(path, new Uint8Array(PNG.sync.write(out)));
  } finally {
    if (ours) await ask(main, "STOPDESKTOPVIEW");
  }
}

async function takePicture(shot: Shot, frame: Promise<WindowFrame | null>): Promise<boolean> {
  const path = join(await Deno.makeTempDir({ prefix: "petplay-picture-" }), "petplay.png");
  try {
    const renderer = await findRenderer();
    if (renderer) await fromRenderer(renderer, shot, frame, path);
    else await fromDesktopView(shot, path);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log.error("no picture: {reason}", { reason });
    await showHudMessage({ kind: "error", text: `No picture: ${reason}` });
    return false;
  }
  if (await copyImageToClipboard(path)) {
    await Deno.remove(join(path, ".."), { recursive: true }).catch(() => {});
    state.last = "copied";
    await showHudMessage({ icon: "📋", text: "Picture copied" });
    return true;
  }
  state.last = path;
  log.warning("the picture could not be copied; it is at {path}", { path });
  const hint = Deno.build.os === "linux" ? " (install wl-clipboard)" : "";
  await showHudMessage({ kind: "warning", text: `Not copied${hint}: ${path}`, seconds: 10 });
  return false;
}

new PostMan(
  state,
  {
    __INIT__: () => {},
    /** The wrist tile. */
    TOGGLE: async () => {
      const target = await PostMan.find("webxr");
      if (!target) return false;
      return await ask<boolean>(target, "MODMESSAGE", { channel: CHANNEL, data: "toggle" });
    },
    /** The frame appeared, or went away without a picture. */
    FRAMEUP: (up: boolean) => game.set(up),
    TAKE: async (shot: Shot) => {
      const frame = game.at(shot.at);
      game.set(false);
      return await takePicture(shot, frame);
    },
    __SHUTDOWN__: () => game.set(false),
  } as const,
);
