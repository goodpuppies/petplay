/**
 * Copies a program embedded in a release out to disk, where it can run.
 *
 * Each build gets a file name of its own. Windows does not let a running program be replaced, and
 * a helper can outlive the PetPlay that started it: with one name for all builds, an update could
 * not unpack its helper, on any start, until that process was ended by hand.
 */
import { basename, dirname, join } from "@std/path";

/** Unpacking writes tens of megabytes and blocks its thread: not again right after it failed. */
const RETRY_MS = 60_000;
const failures = new Map<string, { at: number; error: unknown }>();

function sizeOf(path: string | URL): number | null {
  try {
    const info = Deno.statSync(path);
    return info.isFile ? info.size : null;
  } catch {
    return null;
  }
}

/**
 * @param name file name without extension, shared by all builds
 * @param build what tells this build's copy from others' (a commit)
 * @returns the path of the unpacked program
 */
export function unpackBinary(
  options: { source: URL | string; dir: string; name: string; build: string },
  now: number = Date.now(),
): string {
  const { source, dir, name, build } = options;
  const extension = Deno.build.os === "windows" ? ".exe" : "";
  const size = Deno.statSync(source).size;
  const path = join(dir, `${name}-${build}-${size}${extension}`);
  if (sizeOf(path) === size) return path;
  const failed = failures.get(path);
  if (failed && now - failed.at < RETRY_MS) throw failed.error;
  const staged = `${path}.${crypto.randomUUID()}.new`;
  try {
    Deno.mkdirSync(dir, { recursive: true });
    Deno.writeFileSync(staged, Deno.readFileSync(source));
    if (Deno.build.os !== "windows") Deno.chmodSync(staged, 0o755);
    try {
      Deno.renameSync(staged, path);
    } catch (error) {
      // Another worker unpacked the same one first, and it already runs.
      if (sizeOf(path) !== size) throw error;
    }
  } catch (error) {
    failures.set(path, { at: now, error });
    throw error;
  } finally {
    remove(staged);
  }
  removeOthers(path, name);
  return path;
}

function remove(path: string): void {
  try {
    Deno.removeSync(path);
  } catch {
    // Gone, or still running.
  }
}

/** Earlier builds' copies; those still running stay until a later start. */
function removeOthers(path: string, name: string): void {
  const other = new RegExp(`^${name}(-[0-9a-z]+-\\d+)?(\\.exe)?(\\.[0-9a-f-]+\\.new)?$`);
  for (const entry of [...Deno.readDirSync(dirname(path))]) {
    if (entry.name.startsWith(basename(path)) || !other.test(entry.name)) continue;
    remove(join(dirname(path), entry.name));
  }
}
