/**
 * Draws the same saved scenes with desktop OpenGL and with the OpenGL ES 3 raylib that Android uses,
 * both on this PC and without a window, and compares the pictures.
 *
 *   deno task build:raylib --gles
 *   deno task look shot all                                  # an instance to save scenes from
 *   deno task gles:compare save <look port> <scene.json>     # what its desktop view draws now
 *   deno task gles:compare <scene.json>...
 *
 * With `--angle=/usr/lib/electron43` (any folder with Chromium's `libEGL.so` and `libGLESv2.so`) the
 * ES side runs on ANGLE, which allows only what ES has; Mesa lets much of desktop OpenGL through.
 *
 * Pictures go to `_scratch/gles/`. It fails when a picture differs in more than `ALLOWED`.
 */
import { basename, fromFileUrl } from "@std/path";
import { nativeBuildTarget } from "../classes/nativeBuildTarget.ts";
import { GLES_LIBRARY } from "../classes/raylibGles.ts";
import type { PictureCamera } from "../classes/scenePicture.ts";

const root = fromFileUrl(new URL("../", import.meta.url));
const out = `${root}_scratch/gles`;
const APIS = ["desktop", "gles"] as const;
/** A pixel is different when a channel is off by more than this many of 255. */
const TOLERANCE = 8;
/** Share of different pixels. Edges may land on another side of a pixel. */
const ALLOWED = 0.002;

const SIZE = { width: 1280, height: 960, background: [122, 150, 187, 255] } as const;
const CAMERAS: Record<string, PictureCamera> = {
  eye: { ...SIZE, position: [0, 1.6, 0], quaternion: [0, 0, 0, 1], fovYDeg: 60 },
  // From the front right, 45 degrees to the side.
  side: { ...SIZE, position: [1.1, 1.7, 0.1], quaternion: [0, 0.3827, 0, 0.9239], fovYDeg: 70 },
  down: { ...SIZE, position: [0.1, 1.7, 0.5], quaternion: [-0.3827, 0, 0, 0.9239], fovYDeg: 70 },
};

type Picture = { width: number; height: number; data: Uint8Array };

/** In a process of its own: a process has one raylib. */
async function draw(api: string, scenes: string[]): Promise<void> {
  const { WebXROverlayRaylib } = await import("../classes/webxrOverlayRaylib.ts");
  const { decodeOverlayScene } = await import("../classes/overlaySceneWire.ts");
  const renderer = new WebXROverlayRaylib(1024);
  renderer.initialize("PetPlay GL comparison");
  const { glGetError } = Deno.dlopen(api === "gles" ? GLES_LIBRARY : "libGL.so.1", {
    glGetError: { parameters: [], result: "u32" },
  }).symbols;
  const checkError = (after: string) => {
    const errors = new Set<string>();
    for (let code = glGetError(); code !== 0 && errors.size < 8; code = glGetError()) {
      errors.add(`0x${code.toString(16)}`);
    }
    if (errors.size === 0) return;
    console.error(`${api}: OpenGL error ${[...errors].join(", ")} after ${after}`);
    Deno.exitCode = 1;
  };
  checkError("setting up");
  for (const scene of scenes) {
    const payload = decodeOverlayScene(JSON.parse(await Deno.readTextFile(scene)));
    renderer.resetSceneAssets();
    const save = (view: string, { width, height, data }: Picture) =>
      Deno.writeFileSync(
        `${out}/${basename(scene, ".json")}-${view}-${api}.rgba`,
        new Uint8Array([...new Uint8Array(new Uint32Array([width, height]).buffer), ...data]),
      );
    // The headset's own path first: both eyes and the panorama.
    renderer.renderRaythreeFrame(payload);
    checkError(`the headset's view of ${basename(scene)}`);
    for (const target of ["left", "right", "output"] as const) {
      save(target, renderer.readRenderTargetRgba(target) as Picture);
    }
    for (const [view, camera] of Object.entries(CAMERAS)) {
      save(view, renderer.renderPicture(payload, camera, false));
      checkError(`${view} of ${basename(scene)}`);
    }
  }
  renderer.cleanup();
}

function read(path: string): Picture {
  const bytes = Deno.readFileSync(path);
  const [width, height] = new Uint32Array(bytes.slice(0, 8).buffer);
  return { width: width!, height: height!, data: bytes.subarray(8) };
}

async function writePng(path: string, { width, height, data }: Picture): Promise<void> {
  const magick = new Deno.Command("magick", {
    args: ["-size", `${width}x${height}`, "-depth", "8", "rgba:-", "-flip", path],
    stdin: "piped",
  }).spawn();
  const writer = magick.stdin.getWriter();
  await writer.write(data as Uint8Array<ArrayBuffer>);
  await writer.close();
  if (!(await magick.status).success) throw new Error("magick failed");
}

/** Chromium's libraries under the names the system's have, for `LD_LIBRARY_PATH`. */
async function angleLibraries(folder: string): Promise<string> {
  const links = `${out}/angle`;
  await Deno.mkdir(links, { recursive: true });
  for (
    const [name, library] of [
      ["libEGL.so.1", "libEGL.so"],
      ["libGLESv2.so.2", "libGLESv2.so"],
      // How libEGL.so asks for the other.
      ["libGLESv2.so", "libGLESv2.so"],
      ["libvulkan.so.1", "libvulkan.so.1"],
    ]
  ) {
    await Deno.remove(`${links}/${name}`).catch(() => {});
    await Deno.symlink(`${folder}/${library}`, `${links}/${name}`);
  }
  return links;
}

async function compare(args: string[]): Promise<boolean> {
  const angle = args.find((arg) => arg.startsWith("--angle="))?.slice("--angle=".length);
  const scenes = args.filter((arg) => !arg.startsWith("--angle="));
  await Deno.mkdir(out, { recursive: true });
  const libraries = angle ? await angleLibraries(angle) : null;
  const runs = await Promise.all(APIS.map((api) =>
    new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", "--no-check", fromFileUrl(import.meta.url), "draw", api, ...scenes],
      cwd: root,
      env: {
        PETPLAY_XR_RUNTIME: "openxr", // No window for desktop OpenGL either.
        PETPLAY_EGL_HIGH_PRIORITY: "0",
        ...(api === "gles"
          ? {
            PETPLAY_RAYLIB_LIBRARY: `${root}dist/native/${nativeBuildTarget()}/libraylib-gles.so`,
            // On OpenGL, ANGLE would load itself as the system's EGL and hang.
            ...(libraries ? { LD_LIBRARY_PATH: libraries, ANGLE_DEFAULT_PLATFORM: "vulkan" } : {}),
          }
          : {}),
      },
      stdout: "inherit",
      stderr: "inherit",
    }).output()
  ));
  const failed = APIS.filter((_, i) => !runs[i]!.success);
  if (failed.length > 0) console.error(`Drawing with ${failed.join(" and ")} had errors`);

  let same = failed.length === 0;
  for (const scene of scenes) {
    for (const view of ["left", "right", "output", ...Object.keys(CAMERAS)]) {
      const name = `${out}/${basename(scene, ".json")}-${view}`;
      const [desktop, gles] = APIS.map((api) => read(`${name}-${api}.rgba`)) as [Picture, Picture];
      if (desktop.data.length !== gles.data.length) throw new Error(`${name}: other size`);
      const marked = new Uint8Array(desktop.data.length);
      let different = 0;
      let drawn = 0;
      let largest = 0;
      for (let i = 0; i < desktop.data.length; i += 4) {
        let off = 0;
        for (let c = 0; c < 4; c++) {
          off = Math.max(off, Math.abs(desktop.data[i + c]! - gles.data[i + c]!));
          if (desktop.data[i + c] !== desktop.data[c]) drawn += 0.25;
        }
        largest = Math.max(largest, off);
        if (off > TOLERANCE) different++;
        marked.set(off > TOLERANCE ? [255, 0, 0, 255] : [0, 0, 0, 255], i);
      }
      const pixels = desktop.data.length / 4;
      const ok = different / pixels <= ALLOWED;
      same &&= ok;
      await Promise.all([
        writePng(`${name}-desktop.png`, desktop),
        writePng(`${name}-gles.png`, gles),
        ...(different > 0
          ? [writePng(`${name}-difference.png`, { ...desktop, data: marked })]
          : []),
      ]);
      for (const api of APIS) Deno.removeSync(`${name}-${api}.rgba`);
      console.log(
        `${ok ? "same     " : "DIFFERENT"} ${basename(name)}: ${different} of ${pixels} pixels ` +
          `(largest ${largest}; ${Math.round(100 * drawn / pixels)}% drawn)`,
      );
    }
  }
  return same;
}

/** Saves the scene a `look` instance's desktop view draws, with all its assets. */
async function save(port: string, path: string): Promise<void> {
  const base = `http://127.0.0.1:${port}`;
  const classes = new URL("../classes/", import.meta.url).href;
  const file = await Deno.makeTempFile();
  const code = `return await (async () => {
    const { OverlaySceneMultiplexer } = await import("${classes}overlaySceneMerge.ts");
    const { OverlaySceneInbox } = await import("${classes}overlaySceneDelivery.ts");
    const { encodeOverlayScene } = await import("${classes}overlaySceneWire.ts");
    const scenes = OverlaySceneMultiplexer.prototype, inbox = OverlaySceneInbox.prototype;
    const { current } = scenes, inboxCurrent = inbox.current;
    try {
      // Assets the view already has are otherwise left out.
      inbox.current = function () { this.adopted = 0; return inboxCurrent.call(this); };
      const packet = await new Promise((resolve, reject) => {
        setTimeout(() => reject(new Error("the desktop view draws nothing")), 5000);
        scenes.current = function () {
          const scene = current.call(this);
          try {
            if (scene) resolve(encodeOverlayScene({ ...scene.payload, delivery: undefined }));
          } catch (error) {
            reject(error);
          }
          return scene;
        };
      });
      await Deno.writeTextFile(${JSON.stringify(file)}, JSON.stringify(packet));
    } finally {
      scenes.current = current;
      inbox.current = inboxCurrent;
    }
  })();`;
  const response = await fetch(`${base}/eval`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ target: "desktopView", timeoutMs: 9_000, code }),
    signal: AbortSignal.timeout(12_000),
  });
  const body = await response.json();
  if (body.result?.ok !== true) throw new Error(JSON.stringify(body.result?.error ?? body));
  await Deno.copyFile(file, path);
  await Deno.remove(file);
  console.log(`Saved ${path}`);
}

if (import.meta.main) {
  const [command, ...rest] = Deno.args;
  if (command === "draw") await draw(rest[0]!, rest.slice(1));
  else if (command === "save" && rest.length === 2) await save(rest[0]!, rest[1]!);
  else if (command && command !== "save") Deno.exit(await compare(Deno.args) ? 0 : 1);
  else {throw new Error(
      "usage: deno task gles:compare [--angle=<folder>] <scene.json>... | save <port> <scene.json>",
    );}
}
