/**
 * Telling a mod's failing worker apart from PetPlay's own, so the host can keep running
 * (`petplay/petplayServer.ts` `onActorWorkerError`). Stageforge passes the module the worker was
 * created from; failing that, some errors name it in their message (`in worker "<module>"`).
 *
 * A mod's worker is a mod host (`petplay/modHost.ts`) or any worker whose module sits in a folder
 * with a `mod.json` (an actor the mod created). An actor created from source
 * (`petplay/sceneActors.ts`) counts as one too.
 */
/** Folder that `petplayServer.ts` has stageforge write actor sources to. */
export const ACTOR_SOURCES = "actor-sources";

const WORKER_NAME = /in worker "([^"]+)"/;

export function modWorkerModule(workerUrl: string | undefined, message: string): string | null {
  const name = workerUrl ?? WORKER_NAME.exec(message)?.[1];
  if (name == null) return null;
  if (/(^|\/)modHost\.ts$/.test(name) || name.includes(`/${ACTOR_SOURCES}/`)) return name;
  let url: URL;
  try {
    url = new URL(name);
  } catch {
    return null;
  }
  if (url.protocol !== "file:") return null;
  // Up from the module's folder: a mod's actor module may sit in a subfolder of the mod.
  for (let dir = new URL("./", url), depth = 0; depth < 6; depth++) {
    try {
      Deno.statSync(new URL("mod.json", dir));
      return name;
    } catch {
      // Not this folder.
    }
    const parent = new URL("../", dir);
    if (parent.href === dir.href) break;
    dir = parent;
  }
  return null;
}
