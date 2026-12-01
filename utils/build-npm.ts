import { fromFileUrl } from "@std/path";

/** PetPlay installs its own IWER runtime and creates the XR store with emulate: false. */
const OPTIONAL_EMULATOR = new Set(["@iwer/sem", "@iwer/devui"]);

/** Code generators declared as runtime dependencies by SEM, but never imported by its JS. */
const BUILD_TOOLS = new Set([
  "ts-proto",
  "ts-poet",
  "ts-proto-descriptors",
  "case-anything",
  "dprint-node",
]);

type NpmPackage = { name: string; localPath: string; dependencies: string[] };

/** Resolve exact cache directories: Deno's compiler ignores exclusions of their parent dirs. */
export async function npmCompileExcludes(): Promise<string[]> {
  const result = await new Deno.Command(Deno.execPath(), {
    args: ["info", "--json", "--node-modules-dir=none", "./petplay/petplay.ts"],
    stdout: "piped",
    stderr: "inherit",
  }).output();
  if (!result.success) throw new Error(`npm package inspection failed (${result.code})`);
  const info: { npmPackages: Record<string, NpmPackage> } = JSON.parse(
    new TextDecoder().decode(result.stdout),
  );
  const packages = Object.entries(info.npmPackages);
  const closure = (roots: string[]): Set<string> => {
    const found = new Set<string>();
    const pending = [...roots];
    while (pending.length) {
      const id = pending.pop()!;
      if (found.has(id)) continue;
      found.add(id);
      pending.push(...info.npmPackages[id].dependencies);
    }
    return found;
  };
  const manifest: { dependencies: Record<string, string> } = JSON.parse(
    await Deno.readTextFile(new URL("../package.json", import.meta.url)),
  );
  // Keep dependencies shared with any other declared runtime package, including npm aliases.
  const runtimeNames = new Set(
    Object.entries(manifest.dependencies).map(([name, version]) =>
      version.match(/^npm:((?:@[^/]+\/)?[^@]+)/)?.[1] ?? name
    ).filter((name) => !OPTIONAL_EMULATOR.has(name)),
  );
  const retained = closure(
    packages.filter(([, pkg]) => runtimeNames.has(pkg.name)).map(([id]) => id),
  );
  const emulator = closure(
    packages.filter(([, pkg]) => OPTIONAL_EMULATOR.has(pkg.name)).map(([id]) => id),
  );
  const paths = packages
    .filter(([id, pkg]) => BUILD_TOOLS.has(pkg.name) || (emulator.has(id) && !retained.has(id)))
    .map(([, pkg]) => pkg.localPath);
  // This optional dynamic import is disabled by WebXRHost, including --novr sessions.
  paths.push(
    fromFileUrl(
      new URL(
        "../submodules/threewebxrwebgpudeno/submodules/xr/packages/xr/src/emulate.ts",
        import.meta.url,
      ),
    ),
  );
  for (const [, pkg] of packages.filter(([, pkg]) => pkg.name === "three")) {
    // examples/jsm contains addons, not just demos. Keep the loader/math/utility families used
    // by PetPlay, uikit and XR controller/hand models, including their relative imports.
    for (const entry of Deno.readDirSync(`${pkg.localPath}/examples/jsm`)) {
      if (!["loaders", "math", "utils"].includes(entry.name)) {
        paths.push(`${pkg.localPath}/examples/jsm/${entry.name}`);
      }
    }
    // The exported three/webgpu entry uses three.webgpu.js + three.tsl.js + three.core.js.
    // The alternative combined nodes build has no imports in PetPlay's runtime.
    paths.push(`${pkg.localPath}/build/three.webgpu.nodes.js`);
  }
  for (const path of paths) console.log(`Excluding unused compile input: ${path}`);
  return paths;
}
