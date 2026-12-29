/**
 * Builds the PetPlay app for Android (native/android/README.md): `deno task android:apk [--version=…] [--reuse]`
 *
 * Needs `utils/android-deno.ts build` once before, and the Android SDK (build-tools 36, platform 34).
 * `--reuse` keeps the PetPlay compiled last time, for changes to the app around it.
 *
 * The signing key is made on the first build, in ~/.config/petplay/android/. Android only updates an
 * app with one of the same key, so keep a copy of that folder.
 */
import { BUILTIN_MOD_DIRS } from "../classes/mods/builtinMods.ts";
import { chunkStream } from "../classes/updateChunks.ts";
import { emulate, fetchSources, root, run, TARGET } from "./android-deno.ts";
import { buildGlesRaylib } from "./build-raylib.ts";
import { constants, crc32, deflateRawSync } from "node:zlib";

const MIN_SDK = "29";
const TARGET_SDK = "34";
const home = Deno.env.get("HOME")!;
const sdk = Deno.env.get("ANDROID_HOME") ?? `${home}/Android/Sdk`;
const tools = `${sdk}/build-tools/36.0.0`;
const platform = `${sdk}/platforms/android-${TARGET_SDK}/android.jar`;
const app = `${root}native/android/app`;
const runtime = `${root}dist/native/${TARGET}`;
const work = `${root}_scratch/android/apk`;
const program = `${work}/lib/arm64-v8a/libpetplay.so`;

async function output(command: string, args: string[]): Promise<string> {
  const result = await new Deno.Command(command, { args, cwd: root, stderr: "inherit" }).output();
  if (!result.success) throw new Error(`${command} ${args[0]} failed (${result.code})`);
  return new TextDecoder().decode(result.stdout).trim();
}

const git = (...args: string[]) => output("git", args);
const describe = await git("describe", "--tags", "--always", "--match", "v[0-9]*");
const dirty = await git("status", "--porcelain", "--ignore-submodules=all", "--untracked-files=no");
const release = Deno.args.find((arg) => arg.startsWith("--version="))?.split("=")[1];
const version = release ?? `${describe.replace(/^v/, "")}${dirty ? "-dirty" : ""}`;
/** Android installs an update only when this is higher: minutes since 2026. */
const versionCode = String(Math.floor((Date.now() - Date.UTC(2026, 0, 1)) / 60_000));

/** PetPlay for Android as one program. The Android Deno compiles it, so it runs in the emulator. */
async function compilePetPlay() {
  await fetchSources();
  await run(Deno.execPath(), ["task", "scene-stream:build"], { cwd: root });
  await Deno.writeTextFile(
    `${root}dist/build-info.json`,
    JSON.stringify({
      version,
      commit: await git("rev-parse", "HEAD"),
      target: TARGET,
      built: new Date().toISOString(),
      mode: "production",
      channel: null,
      deno: Deno.version.deno,
    }) + "\n",
  );
  // As utils/build.ts, without what only a PC runs: capture and media helpers, OpenVR, raylib.
  const include = [
    "petplay/",
    "classes/",
    ...BUILTIN_MOD_DIRS.filter((dir) => dir !== "utilities/voice-typing").map((dir) =>
      `mods/${dir}/`
    ),
    "resources/",
    "rdp/desktopInput.ts",
    "rdp/desktopSource.ts",
    "submodules/threewebxrwebgpudeno/submodules/iwer/packages/iwer/build/",
    "submodules/threewebxrwebgpudeno/vendor/three-msdf-text-utils/demo/fonts/roboto/",
    "submodules/stageforge/src/",
    "web/scene-stream/index.html",
    "dist/scene-stream/viewer.js",
    "dist/build-info.json",
  ];
  const exclude = [...Deno.readDirSync(`${root}resources`)].map((entry) => entry.name)
    .filter((name) => /\.(exe|dll|so)(\.|$)/.test(name)).map((name) => `resources/${name}`);
  await emulate(`${runtime}/deno`, [
    "compile",
    "--node-modules-dir=none",
    "--exclude-unused-npm",
    "-A",
    "--no-check",
    "--env-file=release.env",
    ...include.flatMap((path) => ["--include", `./${path}`]),
    ...exclude.flatMap((path) => ["--exclude", `./${path}`]),
    "--output",
    program,
    "petplay/petplay.ts",
  ], {
    DENORT_BIN: `${runtime}/denort`,
    DENO_CONDITIONS: "production",
    NODE_ENV: "production",
  });
}

/**
 * Deflates `data` in pieces cut by its contents, each compressed by itself. What did not change since
 * the last version then has the same bytes in the APK, and an update can skip it
 * (`classes/androidUpdate.ts`). Costs about 4% in size.
 */
async function deflateInPieces(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array[]> {
  const pieces: Uint8Array[] = [];
  let start = 0;
  let end = 0;
  const cut = () => {
    pieces.push(deflateRawSync(data.subarray(start, end), {
      level: 9,
      finishFlush: constants.Z_FULL_FLUSH,
    }));
    start = end;
  };
  const whole = async function* () {
    yield data;
  };
  for await (const { length, hash } of chunkStream(whole())) {
    end += length;
    if (parseInt(hash.slice(0, 2), 16) % 4 === 0 || end - start > 2_000_000) cut();
  }
  if (end > start) cut();
  pieces.push(new Uint8Array([3, 0])); // An empty last block.
  return pieces;
}

/** Appends `data` to a zip without zip64 or a comment, as `zip` would. */
async function addToZip(path: string, name: string, data: Uint8Array<ArrayBuffer>): Promise<void> {
  const zip = await Deno.readFile(path);
  const end = zip.length - 22;
  const old = new DataView(zip.buffer, zip.byteOffset);
  if (old.getUint32(end, true) !== 0x06054b50) throw new Error(`${path}: a zip with a comment`);
  const count = old.getUint16(end + 10, true);
  const directorySize = old.getUint32(end + 12, true);
  const directoryAt = old.getUint32(end + 16, true);
  const pieces = await deflateInPieces(data);
  const size = pieces.reduce((sum, piece) => sum + piece.length, 0);
  const label = new TextEncoder().encode(name);
  // Version, flags, deflate, 1980-01-01 00:00, checksum, sizes, name length, no extra field.
  const common = new DataView(new ArrayBuffer(26));
  common.setUint16(0, 20, true);
  common.setUint16(4, 8, true);
  common.setUint16(8, 0x21, true);
  common.setUint32(10, crc32(data), true);
  common.setUint32(14, size, true);
  common.setUint32(18, data.length, true);
  common.setUint16(22, label.length, true);
  const shared = new Uint8Array(common.buffer);
  const signature = (kind: number) => new Uint8Array([0x50, 0x4b, kind, kind + 1]);
  const entry = new DataView(new ArrayBuffer(14));
  entry.setUint32(10, directoryAt, true);
  const local = [signature(3), shared, label, ...pieces];
  const directory = [
    zip.subarray(directoryAt, directoryAt + directorySize),
    signature(1),
    new Uint8Array([20, 0]),
    shared,
    new Uint8Array(entry.buffer),
    label,
  ];
  const length = (parts: Uint8Array[]) => parts.reduce((sum, part) => sum + part.length, 0);
  const tail = new DataView(new ArrayBuffer(22));
  tail.setUint32(0, 0x06054b50, true);
  tail.setUint16(8, count + 1, true);
  tail.setUint16(10, count + 1, true);
  tail.setUint32(12, length(directory), true);
  tail.setUint32(16, directoryAt + length(local), true);
  await Deno.writeFile(
    path,
    new Blob([zip.subarray(0, directoryAt), ...local, ...directory, tail] as BlobPart[]).stream(),
  );
}

async function signingKey(): Promise<{ store: string; password: string }> {
  const folder = `${home}/.config/petplay/android`;
  const store = `${folder}/signing.p12`;
  const password = `${folder}/password`;
  if (!await Deno.stat(store).then(() => true, () => false)) {
    await Deno.mkdir(folder, { recursive: true, mode: 0o700 });
    const secret = new Uint8Array(24);
    crypto.getRandomValues(secret);
    await Deno.writeTextFile(password, secret.toHex(), { mode: 0o600 });
    // deno-fmt-ignore
    await run("keytool", ["-genkeypair", "-keystore", store, "-storetype", "PKCS12",
      "-storepass:file", password, "-alias", "petplay", "-keyalg", "RSA", "-keysize", "4096",
      "-validity", "20000", "-dname", "CN=PetPlay"]);
    await Deno.chmod(store, 0o600);
    console.log(`New signing key in ${folder}: keep a copy, updates need it.`);
  }
  return { store, password };
}

async function pack() {
  for (const name of ["classes", "dex", "gen", "res.zip", "app.apk"]) {
    await Deno.remove(`${work}/${name}`, { recursive: true }).catch(() => {});
  }
  for (const name of ["classes", "dex", "gen"]) await Deno.mkdir(`${work}/${name}`);
  await run(`${tools}/aapt2`, ["compile", "--dir", `${app}/res`, "-o", `${work}/res.zip`]);
  // deno-fmt-ignore
  await run(`${tools}/aapt2`, ["link", "-I", platform, "--manifest", `${app}/AndroidManifest.xml`,
    "--java", `${work}/gen`, "--min-sdk-version", MIN_SDK, "--target-sdk-version", TARGET_SDK,
    "--version-code", versionCode, "--version-name", version, "-o", `${work}/app.apk`,
    `${work}/res.zip`]);
  const files = async (directory: string, suffix: string): Promise<string[]> =>
    (await output("find", [directory, "-name", `*${suffix}`])).split("\n");
  // deno-fmt-ignore
  await run("javac", ["-nowarn", "--release", "11", "-cp", platform, "-d", `${work}/classes`,
    ...await files(`${app}/src`, ".java"), ...await files(`${work}/gen`, ".java")]);
  // deno-fmt-ignore
  await run(`${tools}/d8`, ["--release", "--min-api", MIN_SDK, "--lib", platform, "--output",
    `${work}/dex`, ...await files(`${work}/classes`, ".class")]);
  await run("zip", ["-qj", `${work}/app.apk`, `${work}/dex/classes.dex`]);
  for (const library of [`${runtime}/libraylib-gles.so`, program]) {
    const name = `lib/arm64-v8a/${library.split("/").pop()}`;
    await addToZip(`${work}/app.apk`, name, await Deno.readFile(library));
  }

  const { store, password } = await signingKey();
  const apk = `${root}dist/petplay-android-arm64.apk`;
  await run(`${tools}/zipalign`, ["-f", "4", `${work}/app.apk`, `${work}/aligned.apk`]);
  // deno-fmt-ignore
  await run(`${tools}/apksigner`, ["sign", "--ks", store, "--ks-pass", `file:${password}`,
    "--out", apk, `${work}/aligned.apk`]);
  await run(`${tools}/apksigner`, ["verify", apk]);
  // deno-fmt-ignore
  await run(Deno.execPath(), ["run", "-A", "--no-config", "utils/release-assets.ts", "dist",
    "petplay-android-arm64.apk"], { cwd: root });
  console.log(`Built ${apk}: ${version} (${versionCode})`);
}

await Deno.mkdir(`${work}/lib/arm64-v8a`, { recursive: true });
if (!Deno.args.includes("--reuse")) {
  await Promise.all([compilePetPlay(), buildGlesRaylib("android")]);
}
await pack();
