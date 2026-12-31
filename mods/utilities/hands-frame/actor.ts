/** Has the picture taken by whoever draws the scene, and puts it on the clipboard. */
import { dirname, join } from "@std/path";
import { Buffer } from "node:buffer";
import { PNG } from "pngjs";
import { actorState, PostMan } from "@petplay/submodules/stageforge/mod.ts";
import { configDir } from "@petplay/classes/appPaths.ts";
import { copyImageToClipboard, copyTextToClipboard } from "@petplay/classes/clipboard.ts";
import { getPetplayLogger, initLogging } from "@petplay/classes/logging.ts";
import type {
  PictureCamera,
  PictureRequest,
  PictureResult,
} from "@petplay/classes/scenePicture.ts";
import { showHudMessage } from "@petplay/classes/toaster.ts";
import type { WindowFrame } from "@petplay/classes/watchWindow.ts";
import { wait } from "@petplay/classes/utils.ts";
import { CONFIG_CHANNEL, type HandsFrameConfig, sanitizeConfig } from "./config.ts";
import { type Code, findCodes } from "./codes.ts";
import { expose } from "./exposure.ts";
import type { Focus } from "./focus.ts";
import { CAMERA_CHANNEL, CHANNEL, type PicturePlace, PICTURES_CHANNEL } from "./frame.ts";
import { type Backdrop, type GameEye, putTogether } from "./game.ts";
import { GameWatch } from "./gameWatch.ts";
import {
  encodePng,
  openLink,
  type Pixels,
  readPng,
  savePicture,
  shrinkTo,
  writeShown,
} from "./pictures.ts";
import type { PictureMessage } from "./pictureWindows.tsx";
import { cropToFrame, type VrchatShot } from "./vrchatPhoto.ts";

initLogging({ actor: "handsFrame" });
const log = getPetplayLogger(["handsFrame"]);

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
  /** Where to show it. */
  place: PicturePlace;
  /** The frame stays: `ENDSERIES` says where to show it, once that is gone. */
  series: boolean;
  /** VRChat's camera takes it, instead of PetPlay. */
  vrchat?: VrchatShot;
};
/** The pictures of a series, by their `at`, in the order they were taken. */
export type SeriesEnd = { at: number; place: PicturePlace }[];
/** Of the VRChat mod's link (`mods/system/vrc/userCamera.ts`). */
type VrchatPhoto = { ok: true; path: string } | { ok: false; error: string };

const game = new GameWatch();
const configPath = join(configDir(), "hands-frame.json");

function loadConfig(): HandsFrameConfig {
  try {
    return sanitizeConfig(JSON.parse(Deno.readTextFileSync(configPath)));
  } catch {
    return sanitizeConfig(null);
  }
}

const state = actorState({
  name: "hands_frame",
  config: loadConfig(),
  last: null as string | null,
});

/** The pictures that VR shows, until their windows close. */
const pictures = new Map<number, Picture>();
type Picture = {
  dir: string;
  path: string;
  taken: Date;
  codes: Code[];
  written: Promise<void>;
  /** Whether it was copied, by itself or last with the button. */
  copied: Promise<boolean>;
  /** Where it was last saved, by itself or with the button; null if it was not. */
  saved: Promise<Saved | null>;
  /** What VR shows of it, by its longest side, as it was taken. */
  small: Map<number, Pixels>;
  /** Its files in VR with another exposure, the last few. */
  shown: string[];
  /** The whole picture with another exposure, by that. */
  exposed: Map<number, Promise<string>>;
};
type Saved = { at: string; exposure: number };
/** In VR while the exposure is being changed: small, as each is drawn only for a moment. */
const DRAFT_SIDE = 640;
/** The headset's renderer may not have got to the newest yet. */
const SHOWN_KEPT = 4;
let lastId = 0;

/** Pictures of a series wait for their frame to go; null when it went without telling. */
const waiting = new Map<number, (shown: { place: PicturePlace; last: boolean } | null) => void>();
function endSeries(end: SeriesEnd): void {
  end.forEach(({ at, place }, i) => {
    waiting.get(at)?.({ place, last: i === end.length - 1 });
    waiting.delete(at);
  });
  for (const drop of waiting.values()) drop(null);
  waiting.clear();
}

/** One at a time: that is all the renderer and VRChat's camera can do. */
let capturing: Promise<unknown> = Promise.resolve();
function inTurn<T>(capture: () => Promise<T>): Promise<T> {
  const result = capturing.then(capture);
  capturing = result.catch(() => {});
  return result;
}

/** Also one at a time, so that the files of a series are in the order they were taken. */
let saving: Promise<Saved | null> = Promise.resolve(null);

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
  { at: _at, place: _place, series: _series, vrchat: _vrchat, eye, ...camera }: Shot,
  frame: Promise<WindowFrame | null>,
  path: string,
): Promise<Pixels> {
  const raw = `${path}.rgba`;
  try {
    const result = await inTurn(async () => {
      const request: PictureRequest = {
        ...camera,
        background: [0, 0, 0, 0],
        path: raw,
        desktop: await shareDesktop(),
      };
      return await Promise.race([
        ask<PictureResult>(target, "TAKEPICTURE", request),
        wait(PICTURE_TIMEOUT_MS).then((): PictureResult => ({ ok: false, error: "no answer" })),
      ]);
    });
    if (!result?.ok) throw new Error(result?.error ?? "the renderer cannot take pictures");
    if (result.desktops === "missing") log.warning("the desktop's pixels did not come");
    const { width, height } = result;
    const pixels = await Deno.readFile(raw);
    const shown = await frame;
    const behind: Backdrop | null = shown && eye && { frame: shown, eye };
    const data = putTogether(pixels, camera, BACKGROUND, behind);
    return { data, width, height };
  } finally {
    await Deno.remove(raw).catch(() => {});
  }
}

type ViewStatus = {
  actorId?: string | null;
  details?: { running?: boolean; payloadHeld?: boolean; lastError?: string | null } | null;
};

/** Without a headset, a hidden desktop view draws it, as for `client capture`. */
async function fromDesktopView(shot: Shot, path: string): Promise<Pixels> {
  const main = await PostMan.find("main");
  if (!main) throw new Error("nothing draws the scene");
  const status = () => ask<ViewStatus>(main, "DESKTOPVIEWSTATUS");
  const ours = !(await status()).details?.running;
  const { at: _at, place: _place, eye: _eye, series: _series, vrchat: _vrchat, ...camera } = shot;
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
    const png = PNG.sync.read(Buffer.from(await Deno.readFile(path)));
    if (ours) return png;
    // Someone else's view keeps its shape: what it shows beside the frame is cut off.
    const wide = Math.min(png.width, Math.round(png.height * width / height));
    const out = new PNG({ width: wide, height: png.height });
    PNG.bitblt(png, out, (png.width - wide) >> 1, 0, wide, png.height, 0, 0);
    await Deno.writeFile(path, encodePng(out));
    return out;
  } finally {
    if (ours) await ask(main, "STOPDESKTOPVIEW");
  }
}

/** The focus of VRChat's camera; null while that is not open for photos. */
async function vrchatCamera(): Promise<Focus | null> {
  const link = await PostMan.find("vrchatLink");
  return link && await ask<Focus | null>(link, "USERCAMERAFOCUS").catch(() => null);
}

/** The shot that VRChat's camera is flying for, by its `at`. */
let flyingFor: number | null = null;
/** Tells the overlay, which keeps the sticks from VRChat until then. */
async function cameraIsFree(): Promise<void> {
  const at = flyingFor;
  flyingFor = null;
  if (at === null) return;
  const target = await PostMan.find("webxr");
  if (target) await ask(target, "MODMESSAGE", { channel: CAMERA_CHANNEL, data: at });
}

async function fromVrchat(shot: VrchatShot, at: number): Promise<Pixels> {
  const { pose, zoom, focus } = shot;
  let photo: VrchatPhoto;
  flyingFor = at;
  try {
    const link = await PostMan.find("vrchatLink");
    if (!link) throw new Error("the VRChat mod is off");
    const request = { pose, zoom, focus, tell: state.id };
    photo = await ask<VrchatPhoto>(link, "TAKEUSERCAMERAPHOTO", request);
  } finally {
    void cameraIsFree().catch(() => {});
  }
  if (!photo.ok) throw new Error(photo.error);
  return cropToFrame(PNG.sync.read(Buffer.from(await Deno.readFile(photo.path))), shot);
}

/** The overlay in `webxr` also asks for them when it starts. */
async function tellConfig(): Promise<void> {
  const target = await PostMan.find("webxr");
  if (target) await ask(target, "MODMESSAGE", { channel: CONFIG_CHANNEL, data: state.config });
}

async function showInVr(message: PictureMessage): Promise<boolean> {
  const target = await PostMan.find("webxr");
  if (!target) return false;
  return await ask<boolean>(target, "MODMESSAGE", { channel: PICTURES_CHANNEL, data: message });
}

async function close(id: number): Promise<boolean> {
  const picture = pictures.get(id);
  if (!picture) return false;
  pictures.delete(id);
  await Promise.all([picture.copied, picture.saved]);
  await Deno.remove(picture.dir, { recursive: true }).catch(() => {});
  return true;
}

async function takePicture(shot: Shot, frame: Promise<WindowFrame | null>): Promise<boolean> {
  const shown = shot.series
    ? new Promise<{ place: PicturePlace; last: boolean } | null>((resolve) =>
      waiting.set(shot.at, resolve)
    )
    : Promise.resolve({ place: shot.place, last: true });
  const id = ++lastId;
  const dir = await Deno.makeTempDir({ prefix: "petplay-picture-" });
  const path = join(dir, "petplay.png");
  let pixels: Pixels;
  try {
    const { vrchat } = shot;
    const renderer = vrchat ? null : await findRenderer();
    pixels = vrchat
      ? await inTurn(() => fromVrchat(vrchat, shot.at))
      : renderer
      ? await fromRenderer(renderer, shot, frame, path)
      : await inTurn(() => fromDesktopView(shot, path));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log.error("no picture: {reason}", { reason });
    await Deno.remove(dir, { recursive: true }).catch(() => {});
    await showHudMessage({ kind: "error", text: `No picture: ${reason}` });
    return false;
  }
  // Writing the files keeps this actor busy, so that comes after the last picture of a series.
  const window = await shown;
  // The windows would be in the pictures that are still to be taken.
  if (!shot.vrchat) await capturing;
  if (!window) {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
    return false;
  }
  const { width, height } = pixels;
  // Seen first: the full picture takes longer to write.
  const small = join(dir, "shown.png");
  // The clipboard has one picture: the last.
  const copyAutomatically = state.config.copyAutomatically && window.last;
  // VRChat has already saved its own photo.
  const saveAutomatically = state.config.saveAutomatically && !shot.vrchat;
  const picture = {
    id,
    taken: shot.at,
    copyAutomatically,
    saveAutomatically,
    savesEdited: state.config.saveAutomatically,
    path: small,
    width,
    height,
    place: window.place,
  };
  const seen = writeShown(pixels, small).then(() => showInVr({ kind: "picture", picture }));
  const written = seen.catch(() => {}).then(() =>
    Deno.writeFile(path, encodePng({ data: pixels.data, width, height }, true))
  );
  const copying = written.then(() => copyAutomatically && copyImageToClipboard(path))
    .catch(() => false);
  const taken = new Date(shot.at);
  const saved = saveAutomatically
    ? saving = saving.then(() => saveFile(written.then(() => path), taken, 0))
    : Promise.resolve(null);
  pictures.set(id, {
    dir,
    path,
    taken,
    codes: [],
    written,
    copied: copying,
    saved,
    small: new Map(),
    shown: [],
    exposed: new Map(),
  });
  const copied = await copying;
  state.last = copied ? "copied" : "not copied";
  if (!copyAutomatically) {
    await written.catch((error) =>
      log.warning("the picture could not be written: {error}", { error: String(error) })
    );
  } else if (copied) await showHudMessage({ icon: "📋", text: "Picture copied" });
  else {
    log.warning("the picture could not be copied");
    const hint = Deno.build.os === "linux" ? ": install wl-clipboard" : "";
    await showHudMessage({ kind: "warning", text: `Picture not copied${hint}` });
  }
  if (saveAutomatically && !await saved) {
    await showHudMessage({ kind: "warning", text: "Picture not saved" });
  }
  try {
    if (!await seen) await close(id);
    const codes = await findCodes(pixels.data, width, height);
    const kept = pictures.get(id);
    if (kept && codes.length > 0) {
      kept.codes = codes;
      await showInVr({ kind: "codes", id, codes });
    }
  } catch (error) {
    log.warning("the picture is not shown: {error}", { error: String(error) });
  }
  return true;
}

async function saveFile(
  path: Promise<string>,
  taken: Date,
  exposure: number,
): Promise<Saved | null> {
  try {
    return { at: await savePicture(await path, taken), exposure };
  } catch (error) {
    log.warning("the picture could not be saved: {error}", { error: String(error) });
    return null;
  }
}

/** The file of the whole picture with this exposure. */
async function wholePicture(picture: Picture, exposure: number): Promise<string> {
  await picture.written;
  if (exposure === 0) return picture.path;
  let file = picture.exposed.get(exposure);
  if (!file) {
    const path = join(picture.dir, `petplay ${exposure}.png`);
    file = readPng(picture.path).then((pixels) =>
      Deno.writeFile(path, encodePng(expose(pixels, exposure), true))
    ).then(() => path);
    file.catch(() => picture.exposed.delete(exposure));
    picture.exposed.set(exposure, file);
  }
  return await file;
}

/** What VR shows of the picture with this exposure: a file. `draft` while it is still changing. */
async function showExposed(
  { id, exposure, draft }: { id: number; exposure: number; draft: boolean },
): Promise<string | null> {
  const picture = pictures.get(id);
  if (!picture) return null;
  const original = join(picture.dir, "shown.png");
  if (exposure === 0 && !draft) return original;
  const side = draft ? DRAFT_SIDE : 0;
  let small = picture.small.get(side);
  if (!small) {
    small = await readPng(original);
    if (draft) small = shrinkTo(small, DRAFT_SIDE);
    picture.small.set(side, small);
  }
  // A new name each time: the renderer keeps what it has read.
  const path = join(picture.dir, `shown ${++lastShown}.png`);
  await Deno.writeFile(path, encodePng(expose(small, exposure), true));
  picture.shown.push(path);
  for (const old of picture.shown.splice(0, picture.shown.length - SHOWN_KEPT)) {
    void Deno.remove(old).catch(() => {});
  }
  return path;
}
let lastShown = 0;

/** A picture that is still where it was saved is not saved twice with the same exposure. */
async function save(id: number, exposure: number): Promise<boolean> {
  const picture = pictures.get(id);
  if (!picture) return false;
  picture.saved = picture.saved.then(async (saved) => {
    const there = saved?.exposure === exposure &&
      await Deno.stat(saved.at).then(() => true, () => false);
    return there ? saved : await saveFile(wholePicture(picture, exposure), picture.taken, exposure);
  });
  return await picture.saved !== null;
}

/** A picture as VR shows it now, in stops from how it was taken. */
type Exposed = { id: number; exposure: number };

new PostMan(
  state,
  {
    __INIT__: () => void tellConfig().catch(() => {}),
    /** The wrist tile. */
    TOGGLE: async () => {
      const target = await PostMan.find("webxr");
      if (!target) return false;
      return await ask<boolean>(target, "MODMESSAGE", { channel: CHANNEL, data: "toggle" });
    },
    /** The frame appeared, or went away without a picture. The focus of VRChat's camera, if ready. */
    FRAMEUP: async (up: boolean) => {
      game.set(up);
      if (up) endSeries([]);
      return up ? await vrchatCamera() : null;
    },
    TAKE: async (shot: Shot) => {
      const frame = game.at(shot.at);
      if (!shot.series) game.set(false);
      const taken = takePicture(shot, frame);
      return shot.series || await taken;
    },
    ENDSERIES: (end: SeriesEnd) => endSeries(end),
    /** From the VRChat mod's link. */
    USERCAMERAFREE: () => cameraIsFree(),
    /** The buttons under a picture; each returns whether it worked. */
    COPY: async ({ id, exposure }: Exposed) => {
      const picture = pictures.get(id);
      if (!picture) return false;
      const copied = wholePicture(picture, exposure).then(copyImageToClipboard).catch(() => false);
      // Closing the picture waits for both.
      picture.copied = copied;
      if (exposure !== 0 && state.config.saveAutomatically) void save(id, exposure);
      return await copied;
    },
    /** Resolves once the automatic copy is done. */
    COPIED: async (id: number) => await pictures.get(id)?.copied ?? false,
    SAVE: ({ id, exposure }: Exposed) => save(id, exposure),
    EXPOSE: (request: Exposed & { draft: boolean }) => showExposed(request),
    /** Resolves once the automatic save is done. */
    SAVED: async (id: number) => (await pictures.get(id)?.saved ?? null) !== null,
    CLOSE: (id: number) => close(id),
    /** Opens a code's link in the browser, or copies its text. */
    USECODE: async ({ id, index }: { id: number; index: number }) => {
      const code = pictures.get(id)?.codes[index];
      if (!code) return false;
      return await (code.link ? openLink(code.link) : copyTextToClipboard(code.text));
    },
    GETCONFIG: () => state.config,
    UPDATECONFIG: async (patch: Partial<HandsFrameConfig>) => {
      state.config = sanitizeConfig({ ...state.config, ...patch });
      void tellConfig().catch(() => {});
      await Deno.mkdir(dirname(configPath), { recursive: true });
      await Deno.writeTextFile(configPath, JSON.stringify(state.config, null, 2) + "\n");
      return state.config;
    },
    __SHUTDOWN__: async () => {
      game.set(false);
      await Promise.all([...pictures.keys()].map(close));
    },
  } as const,
);
