/**
 * The receiving end of a mod's calls (`mod.ts`), for actors that accept mod code: spread
 * `modTargetHandlers` into the actor's `PostMan` handlers.
 *
 * Everything is kept per owner (the mod's id) in this worker. The mod's host actor goes into this
 * actor's addressbook; when it leaves (the mod stopped, or its worker died), stageforge removes it
 * and the owner's cleanups run.
 */
import { PostMan } from "../../submodules/stageforge/mod.ts";
import type { ActorId } from "../../submodules/stageforge/src/lib/types.ts";
import { bumpModHotVersion, settingsCategories } from "./contributions.ts";
import { type ModStates, setModStates } from "./modStates.ts";
import { deliverModMessage, type ModMessage } from "./modMessages.ts";
import type { ModLoadRequest, ModSettingsPageRequest } from "./mod.ts";
import { getPetplayLogger } from "../logging.ts";

const log = getPetplayLogger(["mods"]);
const cleanups = new Map<string, (() => void)[]>();
/** Mod host actor → the mod's id. */
const hosts = new Map<string, string>();
const goneListeners = new Set<(owner: string) => void>();
let listening = false;

/** Calls `listener` with a mod's id after that mod's cleanups here have run. */
export function onModGone(listener: (owner: string) => void): () => void {
  goneListeners.add(listener);
  return () => goneListeners.delete(listener);
}

/** Watches `host`: when it leaves this actor's addressbook, `owner`'s cleanups run. */
export function watchHost(owner: string, host: string) {
  if (!listening) {
    listening = true;
    PostMan.onContactRemoved((contact) => {
      const gone = hosts.get(contact);
      if (gone === undefined) return;
      hosts.delete(contact);
      unloadModOwner(gone);
      for (const listener of [...goneListeners]) listener(gone);
    });
  }
  hosts.set(host, owner);
  PostMan.defaultInstance.state.addressBook.add(host as ActorId);
}

function own(owner: string, cleanup: () => void) {
  const list = cleanups.get(owner) ?? [];
  list.push(cleanup);
  cleanups.set(owner, list);
}

/** Imports `url` here, calls its default export, and keeps the cleanup it returns. */
export async function loadModModule({ owner, host, url }: ModLoadRequest): Promise<void> {
  watchHost(owner, host);
  const module = await import(url) as { default?: unknown };
  if (typeof module.default !== "function") {
    throw new Error(`${url} has no default-exported function`);
  }
  const cleanup = await (module.default as () => unknown)();
  if (typeof cleanup === "function") own(owner, cleanup as () => void);
}

/** Imports the page's module here and adds it to this worker's settings window. */
export async function addModSettingsPage(
  { owner, host, spec }: ModSettingsPageRequest,
): Promise<void> {
  watchHost(owner, host);
  const module = await import(spec.page) as { default?: unknown };
  if (typeof module.default !== "function") {
    throw new Error(`settings page ${spec.page} has no default-exported component`);
  }
  const { page: _page, ...meta } = spec;
  own(
    owner,
    settingsCategories.set({
      ...meta,
      mod: owner,
      Page: module.default as Parameters<typeof settingsCategories.set>[0]["Page"],
    }),
  );
}

/** Runs `owner`'s cleanups in reverse order; one that throws does not stop the rest. */
function unloadModOwner(owner: string): void {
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
  /** For code a mod loaded here (`modMessages.ts`). Answers whether anything took it. */
  MODMESSAGE: (payload: ModMessage) => deliverModMessage(payload),
  /** Which mods run, for the Mods page (`modStates.ts`). */
  MODSTATES: (payload: ModStates) => {
    setModStates(payload);
    return true;
  },
  /** Bumps mod UI mount keys after an in-place hot patch so patched components re-render. */
  MODHOTBUMP: () => bumpModHotVersion(),
  /** What mods hold in this worker: owners with cleanups, and the settings pages added here. */
  MODSTATUS: () => ({
    owners: [...cleanups.keys()],
    settingsPages: settingsCategories.get().map((page) => page.id),
  }),
} as const;
