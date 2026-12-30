# PetPlay on Android (exploration)

Goal: PetPlay running by itself on Android phones and Quest, on our own build of Deno.

Now: an app that runs PetPlay (`--novr`) in a foreground service and shows its scene with the
[scene stream](../../markdown/scene-stream/README.md) viewer in a WebView. Settings is open at start.
Not there yet: networking with other PetPlays (`petplay-media` is not
built for Android), sound from computers, a native renderer and OpenXR. The VRChat mod is off by default, as it
would find the VRChat of a PC on the same network.

## The app

`deno task android:apk` makes `dist/petplay-android-arm64.apk` (`utils/android-apk.ts`, sources in
`app/`). `--version=0.1.0` names a release; `--reuse` repacks the last compiled PetPlay.

- PetPlay is compiled into one program, shipped as `libpetplay.so`: Android only runs programs it
  unpacked itself, from files named `lib*.so`.
- The page is on loopback, on a random port, and needs a token (`PETPLAY_SCENE_STREAM_TOKEN`), since
  every app on a phone can reach loopback. The agent REPL, which mod pages send through, has a
  secret of its own in its address for the same reason (`PETPLAY_AGENT_REPL_TOKEN`).
- When PetPlay stops, the app shows its log, with a button to copy it.
- On a phone (`classes/phoneView.ts`) the simulated controllers point at nothing, and notices are in
  a corner of the page (`cornerNotices` in `wristMenu/hud.ts`).
- **Screens of your computers:** a computer running `petplay --remote-desktop` finds the phone over
  Tailscale (`petplay/remoteComputers.ts`, port 4558) and its screens become display feeds. The page
  receives the video from the computer itself (WebTransport, WebCodecs); `[scene stream]` in the log
  says how that went. Touches go back through PetPlay.
- Sound is raylib's, in PetPlay's process (`libraylib-gles.so`).
- **Updates:** the APK's big program is compressed in pieces cut by its contents, so what did not
  change has the same bytes in the next APK. PetPlay fetches the rest (`classes/androidUpdate.ts`,
  about 5 MB) and the app offers to install it (`Updates.java`). A new Deno changes most of it.
- **Signing key:** `~/.config/petplay/android/`, made by the first build. Updates only install over an
  app signed with the same key.
- Releases are GitHub pre-releases tagged `android-v…`, so desktop PetPlays are not offered them.
  They need three files from `dist/`: the APK, its `.chunks.json` and `SHA256SUMS`.

## Tools

`deno task android:deno <command>` (commands are listed in the file):

- **Build:** Deno's release source, a few patches (`patches/`), V8 from Termux's `librusty-v8`
  package of the same release, and the Android SDK's NDK 27. Everything lands in
  `_scratch/android/`; the results in `dist/native/aarch64-linux-android/`.
- **Emulator:** Android programs run here without a device, under `qemu-aarch64` with Android 9's
  real linker and C library (Termux's `aosp-libs`). `emulator.sh` gives them their own namespace
  where child processes start through qemu too; it needs no root.

`denort` is the runtime that `deno compile` puts a program into. Upstream has none for Android, and
no Android `--target` either (denoland/deno#34415 was closed). So the Android `deno` itself does the
compiling, in the emulator, with ours as `DENORT_BIN`: then npm packages with native parts are
Android's too.

## Patches

| Patch | Why | From |
| --- | --- | --- |
| `0001-prebuilt-snapshot` | the V8 startup snapshot has to be made on arm64, so the emulator makes it | ours |
| `0002-webgpu-surface-android` | does not compile otherwise | Termux |
| `0003-no-setuid-in-child` | Android kills apps that call `setgroups` | Termux |
| `0004-find-embedded-program` | a compiled program did not find itself on Android | ours |
| `libsui-16k-pages` | phones with 16 KB memory pages refuse a compiled program otherwise | ours |
| `v8-archive-per-target` | the build uses two V8s, this machine's and Android's | Termux |

Termux's patches are under Deno's own licence (MIT), as its `LICENSE.md` says.

## Drawing with OpenGL ES 3 (not in the app yet)

PetPlay's own renderer also runs on OpenGL ES 3.0, which every phone we support has. The scene viewer
in the WebView stays until the app can show what it draws.

- `deno task build:raylib --gles=android` builds raylib without windows; `--gles` builds the same for
  this PC. `classes/raylibGles.ts` sees from the library which kind it is, so
  `PETPLAY_RAYLIB_LIBRARY` is the only switch.
- The shaders stay `#version 330`: that raylib swaps the header while compiling
  (`utils/native/raylib/headless-gles.patch`). Wireframes are not drawn, as ES has none.
- `deno task gles:compare` draws saved scenes with both kinds and compares the pictures. Use
  `--angle=` too: Mesa accepts desktop OpenGL in an ES context, ANGLE does not.

## Limits of the emulator

- `/proc/<pid>/stat` gives a different start time in every thread, so stageforge takes the workers
  of one process for separate ones: three `messageport` tests in its `transport.test.ts` fail in the
  emulator only.
- No Android framework: no Activity, OpenXR, GPU, permissions or background limits.

## Later

- The app shows what the renderer draws: PetPlay's process draws into `AHardwareBuffer`s and sends
  them over a Unix socket; the app puts them on a `SurfaceView`.
- OpenXR needs the app's JavaVM and Activity, so the session belongs to the app, which copies the same
  buffers into its swapchains.
