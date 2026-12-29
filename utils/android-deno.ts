/**
 * Builds Deno for Android (arm64) and tests it without a device. See native/android/README.md.
 *
 *   deno run -A utils/android-deno.ts fetch          sources, prebuilt V8, emulator system files
 *   deno run -A utils/android-deno.ts snapshot       the startup snapshot, made in the emulator
 *   deno run -A utils/android-deno.ts build [bin..]  denort and deno, or one of them
 *   deno run -A utils/android-deno.ts test [binary]  native/android/tests in the emulator
 *   deno run -A utils/android-deno.ts run <binary> [args..]
 *
 * PETPLAY_ANDROID_JOBS limits the parallel jobs (default 10, and always low priority).
 */
const DENO_VERSION = "2.9.10";
const V8_CRATE = "158.0.0";
const LIBSUI_CRATE = "0.16.4";
const RUST = "1.95";
export const TARGET = "aarch64-linux-android";
/** Android 9: the newest whose system files the emulator has, and below every Quest's version. */
const API = 28;

const TERMUX = "https://packages.termux.dev/apt/termux-main/pool/main";
const DOWNLOADS = {
  deno: {
    url: `https://github.com/denoland/deno/releases/download/v${DENO_VERSION}/deno_src.tar.gz`,
    sha256: "f8ab66f54dd4f559e97223da758146e2a6223adc69cefa340f2345db7d345110",
  },
  v8Crate: {
    url: `https://static.crates.io/crates/v8/v8-${V8_CRATE}.crate`,
    sha256: "6a976a6e73f566493b20164fa222d2ffe27aace82aa4eb53031818312a3bc877",
  },
  /** Adds the compiled program to a `denort`. */
  libsui: {
    url: `https://static.crates.io/crates/libsui/libsui-${LIBSUI_CRATE}.crate`,
    sha256: "3cd44dd0a322ec9fb05619e59067d1c767718238677369d9c5f004ea26a1184b",
  },
  /** V8 built for Android by Termux, from the same release. */
  v8: {
    url: `${TERMUX}/libr/librusty-v8/librusty-v8_1:${DENO_VERSION}_aarch64.deb`,
    sha256: "92e0a9643f5f00e536592a0fedeb4afd27cdb6ca10e73bc2b0c6f2cb72de8d29",
  },
  /** Android 9's own linker and C library, so Android programs run in qemu. */
  system: {
    url: `${TERMUX}/a/aosp-libs/aosp-libs_9.0.0-r76-5_aarch64.deb`,
    sha256: "6370bfb9d02ff2d61a67e5384fb3d30707ba967bc0f871b5afc9ad8a0ea9b3ed",
  },
  /** The NDK's clang version. bindgen makes wrong struct sizes with a much newer one (23). */
  libclang: {
    url:
      "https://files.pythonhosted.org/packages/1d/fc/716c1e62e512ef1c160e7984a73a5fc7df45166f2ff3f254e71c58076f7c/libclang-18.1.1-py2.py3-none-manylinux2010_x86_64.whl",
    sha256: "c533091d8a3bbf7460a00cb6c1a71da93bffe148f172c7d03b1c31fbf8aa2a0b",
  },
};

export const root = `${import.meta.dirname!.replace(/utils$/, "")}`;
const native = `${root}native/android`;
const work = `${root}_scratch/android`;
const source = `${work}/deno`;
const v8Source = `${work}/v8-crate`;
const libsuiSource = `${work}/libsui-crate`;
const v8 = `${work}/v8/data/data/com.termux/files/usr`;
const system = `${work}/system`;
const snapshot = `${work}/snapshot`;
const target = `${work}/target`;
const cargoToolchain = TARGET.replaceAll("-", "_");
const jobs = Deno.env.get("PETPLAY_ANDROID_JOBS") ?? "10";
const ndk = Deno.env.get("ANDROID_NDK_ROOT") ??
  `${Deno.env.get("HOME")}/Android/Sdk/ndk/27.3.13750724`;
const llvm = `${ndk}/toolchains/llvm/prebuilt/linux-x86_64`;
const clang = `${llvm}/bin/${TARGET}${API}-clang`;

async function exists(path: string): Promise<boolean> {
  return await Deno.stat(path).then(() => true, () => false);
}

export async function run(command: string, args: string[], options: Deno.CommandOptions = {}) {
  const status = await new Deno.Command(command, {
    args,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    ...options,
  }).spawn().status;
  if (!status.success) throw new Error(`${command} ${args[0]} failed (${status.code})`);
}

async function download({ url, sha256 }: { url: string; sha256: string }): Promise<string> {
  const file = `${work}/downloads/${url.split("/").at(-1)!.replace(":", "_")}`;
  if (!await exists(file)) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: ${response.status}`);
    const bytes = await response.bytes();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
    if (digest !== sha256) throw new Error(`${url}: sha256 is ${digest}, expected ${sha256}`);
    await Deno.mkdir(`${work}/downloads`, { recursive: true });
    await Deno.writeFile(file, bytes);
  }
  return file;
}

/** Makes `directory` with `make`; a failed attempt leaves nothing that looks finished. */
async function once(directory: string, make: (directory: string) => Promise<void>) {
  if (await exists(directory)) return;
  const partial = `${directory}.partial`;
  if (await exists(partial)) await Deno.remove(partial, { recursive: true });
  await Deno.mkdir(partial, { recursive: true });
  await make(partial);
  await Deno.rename(partial, directory);
}

async function patch(directory: string, names: string[]) {
  for (const name of names) {
    await run("patch", ["-p1", "--forward", "-d", directory, "-i", `${native}/patches/${name}`]);
  }
}

async function unpackDeb(file: string, directory: string) {
  await run("bsdtar", ["-xf", file, "-C", directory]);
  await run("bsdtar", ["-xf", `${directory}/data.tar.xz`, "-C", directory]);
}

/**
 * Programs link to Android's framework library, which the emulator's system does not have: this one
 * has all its functions, and each ends the program.
 */
async function makeAndroidStub(output: string) {
  const { stdout } = await new Deno.Command(`${llvm}/bin/llvm-nm`, {
    args: ["-D", "--defined-only", "-j", `${llvm}/sysroot/usr/lib/${TARGET}/${API}/libandroid.so`],
  }).output();
  const names = new TextDecoder().decode(stdout).split("\n")
    .map((line) => line.split("@")[0]).filter((name) => /^A\w+$/.test(name));
  const code = `${work}/libandroid-stub.c`;
  await Deno.writeTextFile(
    code,
    names.map((name) => `void ${name}(void) { __builtin_trap(); }\n`).join(""),
  );
  await run(clang, ["-shared", "-w", "-Wl,-soname,libandroid.so", "-o", output, code]);
}

export async function fetchSources() {
  await once(source, async (directory) => {
    await run("tar", [
      "xf",
      await download(DOWNLOADS.deno),
      "-C",
      directory,
      "--strip-components=1",
    ]);
    const patches = [...Deno.readDirSync(`${native}/patches`)].map((entry) => entry.name);
    await patch(directory, patches.filter((name) => /^\d/.test(name)).sort());
    // Two patched crates: with this V8 crate, host and target can each use their own V8.
    await Deno.writeTextFile(
      `${directory}/Cargo.toml`,
      `\n[patch.crates-io]\nv8 = { path = "${v8Source}" }\nlibsui = { path = "${libsuiSource}" }\n`,
      { append: true },
    );
  });
  await once(v8Source, async (directory) => {
    const file = await download(DOWNLOADS.v8Crate);
    await run("tar", ["xzf", file, "-C", directory, "--strip-components=1"]);
    await patch(directory, ["v8-archive-per-target.patch"]);
  });
  await once(libsuiSource, async (directory) => {
    const file = await download(DOWNLOADS.libsui);
    await run("tar", ["xzf", file, "-C", directory, "--strip-components=1"]);
    await patch(directory, ["libsui-16k-pages.patch"]);
  });
  await once(`${work}/v8`, async (directory) => {
    await unpackDeb(await download(DOWNLOADS.v8), directory);
  });
  await once(`${work}/libclang`, async (directory) => {
    await run("bsdtar", ["-xf", await download(DOWNLOADS.libclang), "-C", directory]);
  });
  await once(system, async (directory) => {
    const unpacked = `${directory}/deb`;
    await Deno.mkdir(unpacked);
    await unpackDeb(await download(DOWNLOADS.system), unpacked);
    await Deno.rename(
      `${unpacked}/data/data/com.termux/files/usr/opt/aosp`,
      `${directory}/system`,
    );
    await Deno.remove(unpacked, { recursive: true });
    await makeAndroidStub(`${directory}/system/lib64/libandroid.so`);
  });
}

function buildEnv(): Record<string, string> {
  // Compiled programs would carry this machine's folder names. The last match counts.
  const hidePaths = `--remap-path-prefix=${Deno.env.get("HOME")}=/home ` +
    `--remap-path-prefix=${work}=/build`;
  const upper = cargoToolchain.toUpperCase();
  return {
    RUSTUP_TOOLCHAIN: RUST,
    CARGO_TARGET_DIR: target,
    ANDROID_NDK_ROOT: ndk,
    ANDROID_NDK: ndk,
    ANDROID_NDK_HOME: ndk,
    [`CC_${cargoToolchain}`]: clang,
    [`CXX_${cargoToolchain}`]: `${clang}++`,
    [`AR_${cargoToolchain}`]: `${llvm}/bin/llvm-ar`,
    [`RANLIB_${cargoToolchain}`]: `${llvm}/bin/llvm-ranlib`,
    [`CARGO_TARGET_${upper}_LINKER`]: clang,
    // libffi and V8 flush the instruction cache through compiler-rt's __clear_cache.
    [`CARGO_TARGET_${upper}_RUSTFLAGS`]:
      `${hidePaths} -C link-arg=${llvm}/lib/clang/18/lib/linux/libclang_rt.builtins-aarch64-android.a`,
    [`BINDGEN_EXTRA_CLANG_ARGS_${cargoToolchain}`]:
      `--target=${TARGET}${API} --sysroot=${llvm}/sysroot`,
    [`RUSTY_V8_ARCHIVE_${upper}`]: `${v8}/lib/librusty_v8.a`,
    [`RUSTY_V8_SRC_BINDING_PATH_${upper}`]: `${v8}/include/librusty_v8/src_binding.rs`,
    LIBCLANG_PATH: `${work}/libclang/libclang-18.1.1.data/platlib/clang/native`,
    CLANG_PATH: `${llvm}/bin/clang`,
    // Its reason, that the snapshot must be made on the target, is met by the emulator.
    DENO_SKIP_CROSS_BUILD_CHECK: "1",
    CMAKE_POLICY_VERSION_MINIMUM: "3.5",
    // Upstream's release settings optimise for size over hours of link time.
    CARGO_PROFILE_RELEASE_LTO: "thin",
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "16",
    CARGO_PROFILE_RELEASE_DEBUG: "false",
    CARGO_PROFILE_RELEASE_SPLIT_DEBUGINFO: "off",
    CARGO_PROFILE_RELEASE_STRIP: "symbols",
  };
}

async function cargo(command: string, args: string[], env: Record<string, string> = {}) {
  await run("nice", [
    "-n19",
    "cargo",
    command,
    "--release",
    "--target",
    TARGET,
    "-j",
    jobs,
    "--keep-going",
    ...args,
  ], {
    cwd: source,
    env: { ...buildEnv(), ...env },
  });
}

/** Runs an Android arm64 program, and the child processes it starts, on this machine. */
export async function emulate(binary: string, args: string[], env: Record<string, string> = {}) {
  const home = `${work}/home`;
  await Deno.mkdir(home, { recursive: true });
  await run("unshare", ["-Urm", `${native}/emulator.sh`, binary, ...args], {
    env: {
      QEMU_LD_PREFIX: system,
      ANDROID_ROOT: "/system",
      ANDROID_DATA: "/data",
      HOME: home,
      TMPDIR: home,
      DENO_DIR: `${work}/deno-dir`,
      ...env,
    },
  });
}

async function makeSnapshot() {
  await fetchSources();
  await cargo("build", ["-p", "deno_snapshot_generator"]);
  if (await exists(snapshot)) await Deno.remove(snapshot, { recursive: true });
  await once(snapshot, async (directory) => {
    await emulate(`${target}/${TARGET}/release/deno_snapshot_generator`, [], {
      OUT_DIR: directory,
      TARGET,
    });
  });
}

async function build(binaries: string[]) {
  if (!await exists(snapshot)) await makeSnapshot();
  for (const name of binaries.length ? binaries : ["denort", "deno"]) {
    await cargo("rustc", [
      "-p",
      name,
      "--bin",
      name,
      "--",
      "-C",
      // Phones with 16 KB memory pages refuse programs aligned to less.
      "link-arg=-Wl,-z,max-page-size=16384",
    ], { DENO_PREBUILT_SNAPSHOT_DIR: snapshot });
    const output = `${root}dist/native/${TARGET}/${name}`;
    await Deno.mkdir(`${root}dist/native/${TARGET}`, { recursive: true });
    // Renamed into place: writing over a running program crashes it.
    await Deno.copyFile(`${target}/${TARGET}/release/${name}`, `${output}.new`);
    await Deno.rename(`${output}.new`, output);
    console.log(`Built ${output}`);
  }
}

/** A `deno` runs the tests as they are; into a `denort` our Android `deno` compiles them. */
async function test(binary = `${root}dist/native/${TARGET}/denort`) {
  await fetchSources();
  const ffi = `${work}/libffitest.so`;
  await run(clang, ["-shared", "-fPIC", "-O2", "-o", ffi, `${native}/tests/ffi.c`]);
  const env = { PETPLAY_TEST_FFI: ffi };
  const tests = `${native}/tests/runtime.test.ts`;
  if (!binary.endsWith("denort")) {
    return await emulate(binary, ["run", "-A", "--no-config", tests], env);
  }
  const compiled = `${work}/runtime-test`;
  // `deno compile --target` has no Android; without it, it makes programs for its own system.
  await emulate(binary.replace(/denort$/, "deno"), [
    "compile",
    "-A",
    "--no-config",
    "--include",
    `${native}/tests/worker.ts`,
    "--output",
    compiled,
    tests,
  ], { DENORT_BIN: binary });
  await emulate(compiled, [], env);
}

if (import.meta.main) await main(Deno.args);

async function main([command, ...args]: string[]) {
  switch (command) {
    case "fetch":
      await fetchSources();
      break;
    case "snapshot":
      await makeSnapshot();
      break;
    case "build":
      await build(args);
      break;
    case "test":
      await test(args[0]);
      break;
    case "run":
      await emulate(args[0], args.slice(1));
      break;
    default:
      console.error(
        "Usage: android-deno.ts fetch | snapshot | build [bin..] | test [binary] | run <binary>",
      );
      Deno.exit(2);
  }
}
