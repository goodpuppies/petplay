# PetPlay on Android (exploration)

Goal: PetPlay running by itself on Android phones and Quest, on our own build of Deno. First its
actors and networking, with the scene stream viewer drawing the UI; a native renderer later.

## Tools

`deno run -A --no-config utils/android-deno.ts <command>` (commands are listed in the file):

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
| `v8-archive-per-target` | the build uses two V8s, this machine's and Android's | Termux |

Termux's patches are under Deno's own licence (MIT), as its `LICENSE.md` says.

## Limits of the emulator

- `/proc/<pid>/stat` gives a different start time in every thread, so stageforge takes the workers
  of one process for separate ones: three `messageport` tests in its `transport.test.ts` fail in the
  emulator only.
- No Android framework: no Activity, OpenXR, GPU, permissions or background limits.

## Known gaps

- `deno compile` adds the program with 4 KB alignment (`PAGE` in the `libsui` crate). Quest has 4 KB
  pages; phones with 16 KB pages need that changed.

## An app needs

- Programs only start from the app's native library folder, and only files named `lib*.so` are put
  there (`useLegacyPackaging`): ship `denort` as such a file and start it from a foreground service.
- `HOME`, `DENO_DIR` and `TMPDIR` in the app's private storage.
- OpenXR needs the app's JavaVM and Activity, so a renderer there cannot be a separate program.
