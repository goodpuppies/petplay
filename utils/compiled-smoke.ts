/**
 * Boot a compiled app outside its checkout and verify its bundled renderer and capture helper,
 * and that a user mod loads from the user mods folder: `mods/utilities/example/`, which is not one of the
 * built-in mods and so not embedded, with its `@petplay/` imports, TSX page, own actor, code in
 * `webxr` and patch. Also that features behind a flag (classes/featureFlags.ts) are hidden.
 */
import { fromFileUrl, join, resolve } from "@std/path";

/** Runs in `webxr` (`moduleUrl` is `petplay/webxr.ts` inside the binary). */
const USER_MOD_CHECK = `
  const example = globalThis.__exampleMod;
  if (!example) throw Error('the user mod has not run its code in webxr');
  if (example.from.startsWith(new URL('../', moduleUrl).href)) throw Error('the mod ran from inside the binary: ' + example.from);
  const toasts = await import(new URL('../classes/environment/toastStore.ts', moduleUrl).href);
  if (example.toastStore !== toasts) throw Error('@petplay/ gave the mod another instance of PetPlay\\'s modules');
  const probe = toasts.pushToast({ title: 'hooked?' });
  toasts.toastQueue.dismiss(probe.id);
  if (probe.title !== '[example] hooked?') throw Error('its patch on pushToast did not run: ' + probe.title);
  const { settingsCategories } = await import(new URL('../classes/mods/contributions.ts', moduleUrl).href);
  if (!settingsCategories.get().some((c) => c.label === 'Example')) throw Error('its TSX settings page is not registered');
  const pages = settingsCategories.get().map((c) => c.id);
  if (!pages.includes('osc')) throw Error('the VRChat mod has not added its OSC page');
  if (pages.includes('camera')) throw Error('the unfinished Camera page is shown');
  const { listMods } = await import(new URL('../classes/mods/catalog.ts', moduleUrl).href);
  if (listMods().some((mod) => mod.id === 'voice-typing')) throw Error('the unfinished Voice Typing mod is listed');
  // \`PostMan\` is in the eval's scope (webxr's own).
  const actor = await PostMan.find('mod_example');
  if (!actor) throw Error('its actor is not running');
  const reply = await PostMan.PostMessage({ target: actor, type: 'HELLO', payload: null }, true);
  if (reply !== 'hello from the example mod') throw Error('its actor answered ' + JSON.stringify(reply));
  return true;
`;

/** Copies a folder of plain files and folders. */
function copyDir(from: string, to: string): void {
  Deno.mkdirSync(to, { recursive: true });
  for (const entry of Deno.readDirSync(from)) {
    if (entry.isDirectory) copyDir(join(from, entry.name), join(to, entry.name));
    else if (entry.isFile) Deno.copyFileSync(join(from, entry.name), join(to, entry.name));
  }
}

const expectedMode = Deno.args.find((a) => a.startsWith("--expect-mode="))?.slice(
  "--expect-mode=".length,
);
if (
  Deno.args.length !== (expectedMode ? 2 : 1) ||
  (expectedMode && !["development", "production"].includes(expectedMode))
) {
  throw new Error(
    "usage: deno run -A utils/compiled-smoke.ts <executable> [--expect-mode=development|production]",
  );
}
const binary = resolve(Deno.args[0]!);
const scratch = fromFileUrl(new URL("../_scratch/", import.meta.url));
await Deno.mkdir(scratch, { recursive: true });
const work = await Deno.makeTempDir({ dir: scratch, prefix: "compiled-smoke-" });
const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
const port = (listener.addr as Deno.NetAddr).port;
listener.close();
const log = await Deno.open(`${work}/server.log`, { create: true, write: true });
// The user mods folder is `configDir()/mods` (classes/appPaths.ts): XDG_CONFIG_HOME/petplay on
// Linux and macOS, APPDATA/PetPlay on Windows.
const config = join(work, "config");
const userMod = fromFileUrl(new URL("../mods/utilities/example/", import.meta.url));
for (const app of ["petplay", "PetPlay"]) {
  copyDir(userMod, join(config, app, "mods", "example"));
}
// User mods load only with the `userMods` setting on (Settings → Mods → User mods).
Deno.writeTextFileSync(`${work}/settings.json`, `${JSON.stringify({ userMods: true })}\n`);
const environment = Deno.env.toObject();
delete environment.PETPLAY_RAYLIB_LIBRARY;
delete environment.PETPLAY_SCREEN_STREAMER;
// Verify embedded conditions rather than accidentally inheriting a matching shell override.
delete environment.NODE_ENV;
delete environment.DENO_CONDITIONS;
const child = new Deno.Command(binary, {
  // `--no-terminal`: a Linux release started without a terminal reopens itself in one
  // (classes/releaseLaunch.ts), which on a desktop opens a window and exits this process.
  args: ["--novr", "--agent-repl", `--agent-repl-port=${port}`, "--no-terminal"],
  cwd: work,
  clearEnv: true,
  env: {
    ...environment,
    PETPLAY_SPATIAL_LAYOUT_PATH: `${work}/layout.json`,
    PETPLAY_SETTINGS_PATH: `${work}/settings.json`,
    XDG_CONFIG_HOME: config,
    APPDATA: config,
  },
  stdin: "null",
  stdout: "piped",
  stderr: "piped",
}).spawn();
let exited = false;
const status = child.status.then((result) => {
  exited = true;
  return result;
});
const logging = Promise.all([child.stdout, child.stderr].map(async (stream) => {
  for await (const bytes of stream) await log.write(bytes);
}));
try {
  let ready = false;
  let lastError = "scene not ready";
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(`compiled process exited before readiness (${(await status).code})`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/eval`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({
          target: "webxr",
          timeoutMs: 8_000,
          code: `
          const expectedMode = ${JSON.stringify(expectedMode ?? null)};
          if (expectedMode) {
            const React = await import('react');
            const element = React.createElement('group');
            const development = Object.hasOwn(element, '_store');
            if (Deno.env.get('NODE_ENV') !== expectedMode || development !== (expectedMode === 'development'))
              throw Error('Embedded build mode/React mismatch: ' + JSON.stringify({ NODE_ENV: Deno.env.get('NODE_ENV'), development, expectedMode }));
          }
          let found = false;
          host.rootStore.getState().scene.traverse(o => {
            if (o.userData?.wristMenuActor !== undefined) found = true;
          });
          if (!found) throw Error('scene not ready');
          const { default: raylib } = await import(new URL('../submodules/raylib_ts_bindings_deno/raylib_bindings.ts', moduleUrl).href);
          const { getRaylibLibraryPath } = await import(new URL('../classes/nativeLibraryPaths.ts', moduleUrl).href);
          if (Deno.build.arch === 'aarch64' && !getRaylibLibraryPath().includes('dist/native/aarch64-unknown-linux-gnu/')) throw Error('raylib is not bundled');
          if (!raylib.isRaylibLoaded()) raylib.loadRaylib(getRaylibLibraryPath());
          const hadWindow = raylib.IsWindowReady();
          try {
            if (!hadWindow) {
              raylib.SetConfigFlags(raylib.ConfigFlags.FLAG_WINDOW_HIDDEN);
              raylib.H.InitWindow(64, 64, 'PetPlay bundled raylib probe');
            }
            if (!raylib.IsWindowReady()) throw Error('OpenGL window not ready');
            const texture = raylib.H.LoadRenderTexture(32, 32);
            try {
              if (!raylib.H.IsRenderTextureValid(texture)) throw Error('render texture invalid');
              raylib.H.BeginTextureMode(texture);
              raylib.H.ClearBackground({ r: 0, g: 0, b: 0, a: 255 });
              raylib.EndTextureMode();
            } finally { raylib.H.UnloadRenderTexture(texture); }
          } finally { if (!hadWindow && raylib.IsWindowReady()) raylib.CloseWindow(); }

          const { nativeBuildTarget, screenStreamerRelativePath, petplayMediaRelativePath } = await import(new URL('../classes/nativeBuildTarget.ts', moduleUrl).href);
          const path = Deno.makeTempFileSync({ prefix: 'capture-probe-' });
          try {
            Deno.writeFileSync(path, Deno.readFileSync(new URL('../' + screenStreamerRelativePath(nativeBuildTarget()), moduleUrl)));
            Deno.chmodSync(path, 0o755);
            const probe = await new Deno.Command(path, { args: ['--version'] }).output();
            if (!probe.success || !new TextDecoder().decode(probe.stdout).startsWith('screen-streamer ')) throw Error('capture helper startup failed');
          } finally { Deno.removeSync(path); }

          const mediaPath = Deno.makeTempFileSync({ prefix: 'media-probe-' });
          try {
            Deno.writeFileSync(mediaPath, Deno.readFileSync(new URL('../' + petplayMediaRelativePath(nativeBuildTarget()), moduleUrl)));
            Deno.chmodSync(mediaPath, 0o755);
            const probe = await new Deno.Command(mediaPath, { args: ['--help'] }).output();
            const mediaOut = new TextDecoder().decode(probe.stdout) + new TextDecoder().decode(probe.stderr);
            if (!mediaOut.includes('usage: petplay-media')) throw Error('media helper startup failed: ' + probe.code + ' ' + mediaOut.trim());
          } finally { Deno.removeSync(mediaPath); }

          const { resolveOverlayPresenterLibraryPath } = await import(new URL('../classes/overlayPresenterNative.ts', moduleUrl).href);
          const presenterPath = resolveOverlayPresenterLibraryPath();
          const presenterLib = Deno.dlopen(presenterPath, { pp_overlay_abi: { parameters: [], result: 'u32' } });
          try {
            if (presenterLib.symbols.pp_overlay_abi() !== 27) throw Error('overlay presenter ABI mismatch');
          } finally { presenterLib.close(); }
          return true;
        `,
        }),
      });
      const body = await response.json();
      if (response.ok && body.result?.ok === true) {
        ready = true;
        break;
      }
      lastError = JSON.stringify(body);
    } catch (error) {
      lastError = String(error);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!ready) throw new Error(`compiled readiness timed out: ${lastError}`);

  // The user mod starts after the scene: wait for each part of it.
  let modOk = false;
  const modDeadline = Date.now() + 30_000;
  while (Date.now() < modDeadline && !exited) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/eval`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ target: "webxr", timeoutMs: 8_000, code: USER_MOD_CHECK }),
      });
      const body = await response.json();
      if (response.ok && body.result?.ok === true) {
        modOk = true;
        break;
      }
      lastError = JSON.stringify(body);
    } catch (error) {
      lastError = String(error);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!modOk) throw new Error(`user mod check failed: ${lastError}`);
} catch (error) {
  console.error(`Compiled smoke failed; log: ${work}/server.log`);
  throw error;
} finally {
  if (!exited) child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (!exited) child.kill("SIGKILL");
  }, 20_000);
  const result = await status;
  clearTimeout(timer);
  await logging;
  log.close();
  const output = await Deno.readTextFile(`${work}/server.log`);
  if (!result.success || /SIGSEGV|segmentation fault/i.test(output)) {
    console.error(output);
    throw new Error(`compiled process failed during startup/shutdown (${result.code})`);
  }
}
console.log(
  `Compiled scene, bundled raylib, capture helper and user mod passed; log: ${work}/server.log`,
);
