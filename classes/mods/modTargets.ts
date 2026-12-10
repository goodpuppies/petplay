/**
 * The receiving end of a mod's calls (`mod.ts`), for actors that accept mod code: spread
 * `modTargetHandlers` into the actor's `PostMan` handlers.
 *
 * Everything is kept per owner (the mod's id) in this worker, so `MODUNLOAD` undoes exactly what
 * that mod did here.
 */
import { settingsCategories } from "./contributions.ts";
import type { ModLoadRequest, ModSettingsPageRequest, ModUnloadRequest } from "./mod.ts";
import { getPetplayLogger } from "../logging.ts";

const log = getPetplayLogger(["mods"]);
const cleanups = new Map<string, (() => void)[]>();

function own(owner: string, cleanup: () => void) {
  const list = cleanups.get(owner) ?? [];
  list.push(cleanup);
  cleanups.set(owner, list);
}

/** Imports `url` here, calls its default export, and keeps the cleanup it returns. */
export async function loadModModule({ owner, url }: ModLoadRequest): Promise<void> {
  const module = await import(url) as { default?: unknown };
  if (typeof module.default !== "function") {
    throw new Error(`${url} has no default-exported function`);
  }
  const cleanup = await (module.default as () => unknown)();
  if (typeof cleanup === "function") own(owner, cleanup as () => void);
}

/** Imports the page's module here and adds it to this worker's settings window. */
export async function addModSettingsPage({ owner, spec }: ModSettingsPageRequest): Promise<void> {
  const module = await import(spec.page) as { default?: unknown };
  if (typeof module.default !== "function") {
    throw new Error(`settings page ${spec.page} has no default-exported component`);
  }
  const { page: _page, ...meta } = spec;
  own(
    owner,
    settingsCategories.set({
      ...meta,
      Page: module.default as Parameters<typeof settingsCategories.set>[0]["Page"],
    }),
  );
}

/** Runs `owner`'s cleanups in reverse order; one that throws does not stop the rest. */
export function unloadModOwner({ owner }: ModUnloadRequest): void {
  const list = cleanups.get(owner) ?? [];
  cleanups.delete(owner);
  for (const cleanup of list.reverse()) {
    try {
      cleanup();
    } catch (error) {
      log.error("mod {owner}: cleanup threw: {error}", { owner, error: String(error) });
    }
  }
}

// Each returns a value: stageforge sends no reply for `undefined`, and the mod's actor waits for
// one (`PostMessage(…, true)`).
export const modTargetHandlers = {
  MODLOAD: async (payload: ModLoadRequest) => {
    await loadModModule(payload);
    return true;
  },
  MODADDSETTINGSPAGE: async (payload: ModSettingsPageRequest) => {
    await addModSettingsPage(payload);
    return true;
  },
  MODUNLOAD: (payload: ModUnloadRequest) => {
    unloadModOwner(payload);
    return true;
  },
  /** What mods hold in this worker: owners with cleanups, and the settings pages added here. */
  MODSTATUS: () => ({
    owners: [...cleanups.keys()],
    settingsPages: settingsCategories.get().map((page) => page.id),
  }),
} as const;
