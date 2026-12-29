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
import { wait } from "@petplay/classes/utils.ts";
import { CHANNEL } from "./frame.ts";

initLogging({ actor: "handsFrame" });
const log = getPetplayLogger(["handsFrame"]);

const RENDERERS = ["overlay_renderer", "openxr_renderer"];
const PICTURE_TIMEOUT_MS = 5000;
const VIEW_TIMEOUT_MS = 20_000;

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

/** The headset's renderer writes raw pixels, so that it does not spend its time on a PNG. */
async function fromRenderer(target: string, camera: PictureCamera, path: string): Promise<void> {
  const raw = `${path}.rgba`;
  try {
    const request: PictureRequest = { ...camera, path: raw };
    const result = await Promise.race([
      ask<PictureResult>(target, "TAKEPICTURE", request),
      wait(PICTURE_TIMEOUT_MS).then((): PictureResult => ({ ok: false, error: "no answer" })),
    ]);
    if (!result?.ok) throw new Error(result?.error ?? "the renderer cannot take pictures");
    if (result.desktops === "missing") log.warning("the desktop's pixels did not come in time");
    const { width, height } = result;
    const pixels = await Deno.readFile(raw);
    const png = new PNG({ width, height });
    const stride = width * 4;
    for (let y = 0; y < height; y++) {
      png.data.set(pixels.subarray((height - 1 - y) * stride, (height - y) * stride), y * stride);
    }
    for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
    await Deno.writeFile(path, new Uint8Array(PNG.sync.write(png)));
  } finally {
    await Deno.remove(raw).catch(() => {});
  }
}

type ViewStatus = {
  actorId?: string | null;
  details?: { running?: boolean; payloadHeld?: boolean; lastError?: string | null } | null;
};

/** Without a headset, a hidden desktop view draws it, as for `client capture`. */
async function fromDesktopView(camera: PictureCamera, path: string): Promise<void> {
  const main = await PostMan.find("main");
  if (!main) throw new Error("nothing draws the scene");
  const status = () => ask<ViewStatus>(main, "DESKTOPVIEWSTATUS");
  const ours = !(await status()).details?.running;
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
      camera: { ...camera, bystander: false, withoutPointers: true },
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

async function takePicture(camera: PictureCamera): Promise<boolean> {
  const path = join(await Deno.makeTempDir({ prefix: "petplay-picture-" }), "petplay.png");
  try {
    const renderer = await findRenderer();
    if (renderer) await fromRenderer(renderer, camera, path);
    else await fromDesktopView(camera, path);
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
    /** While a frame is up: the renderer may need a moment to get the desktop's pixels. */
    PREPARE: async () => {
      const renderer = await findRenderer();
      if (renderer) PostMan.PostMessage({ target: renderer, type: "PREPAREPICTURE", payload: null });
      return renderer !== null;
    },
    TAKE: (camera: PictureCamera) => takePicture(camera),
  } as const,
);
