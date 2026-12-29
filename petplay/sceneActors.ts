/**
 * Runs actors from a folder of source (`mods/apps/`, `deno task actor`) and shares them with trusted
 * people in the instance: they get the code, run it themselves, and their copy follows this one.
 *
 * - **Hot reload:** a save replaces the actor with the new version under the same id, keeping its
 *   state (stageforge `PostMan.replace`), here and at everyone it is shared with. A version that
 *   does not start leaves the previous one running, and the error comes back here.
 * - **Sharing** goes through the instance manager (`classes/instanceManager.ts`) as an object of
 *   kind `"actor"` whose delegate is this actor. Leaving the instance, untrusting or stopping it
 *   takes the copies away.
 * - **Permission:** someone else's code runs only while **Peer Code Patches** is on, and only from
 *   people trusted in the instance (the manager admits nobody else).
 */
import { Buffer } from "node:buffer";
import {
  type ActorId,
  type ActorSource,
  actorState,
  hashActorSource,
  type Message,
  PostMan,
  readActorSource,
  resolveActorId,
} from "../submodules/stageforge/mod.ts";
import type { InstanceObjectsUpdate, RemoteInstanceObject } from "../classes/instanceManager.ts";
import { requireLocalActor } from "../classes/sharedScene/localActor.ts";
import { peerPatchesAccepted } from "../classes/peerPatch.ts";
import { checkoutRoot } from "../classes/appPaths.ts";
import { getPetplayLogger, initLogging } from "../classes/logging.ts";
import { showHudMessage } from "../classes/toaster.ts";
import { hotReloadNotice } from "../classes/toasterTypes.ts";
import type { StartedObject, StartObject } from "../classes/sceneActors/protocol.ts";

initLogging({ actor: "sceneActors" });
const log = getPetplayLogger(["sceneActors"]);

const ENTRY = "actor.tsx";
const KIND = "actor";
const SAVE_SETTLE_MS = 180;
/** Base64 text per message; the link's frames hold 16 MB. */
const PIECE_BYTES = 1024 * 1024;
const RETRY_MS = 5000;
/**
 * How long an app waits for its mod to come back, and how often it then asks whether the mod is
 * still being restarted. Mods start one after another, so the last one can take longer than this.
 */
const MOD_RESTART_MS = 6000;
/** How soon copies stop once Peer Code Patches is turned off. */
const PERMISSION_CHECK_MS = 2000;

type LocalActor = {
  id: string;
  dir: string;
  source: ActorSource;
  actor: ActorId;
  delegate: string;
  shared: boolean;
  /** Why the last save is not running. */
  error: string | null;
  watcher: Deno.FsWatcher | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** Saves are applied one at a time. */
  work: Promise<void>;
};

/** What a viewer needs to run a copy; `files` are fetched with `FETCHACTOR`. */
type Description = {
  hash: string;
  entry: string;
  files: { path: string; bytes: number }[];
  owner: string;
};

/** An app with a wrist button (`Mod.addApp`), whose id is `button`; `host` is the mod's actor. */
type OfferedApp = { dir: string; button: string; host: string };

type RemoteCopy = {
  object: RemoteInstanceObject;
  sourceId: string;
  actor: ActorId | null;
  hash: string | null;
  owner: string | null;
  /** The version that did not start here, not to be tried again. */
  failed: string | null;
  /** The user was told that it needs their permission. */
  asked: boolean;
  /** The user made it go away here; it stays away until it is shared anew. */
  dismissed: boolean;
  error: string | null;
  gone: boolean;
  /** Something changed since the last look. */
  dirty: boolean;
  running: boolean;
};

const state = actorState({ name: "sceneActors" });
const local = new Map<string, LocalActor>();
const remote = new Map<string, RemoteCopy>();
/** By actor id. An app goes with the mod that offers it. */
const offered = new Map<string, OfferedApp>();
let toggling: Promise<void> = Promise.resolve();
let webxr: ActorId | null = null;
let manager: ActorId | null = null;
let instanceId: string | null = null;

const ask = <T>(target: string, type: string, payload: unknown = null) =>
  PostMan.PostMessage({ target, type, payload }, true) as Promise<T>;
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const notice = (ok: boolean, text: string) => void showHudMessage(hotReloadNotice(ok, text));

// This machine's actors.

/**
 * The app in `dir`. Release builds have no JSX settings for files outside the executable, so each
 * `.tsx` names the runtime itself, on its first line to keep the line numbers.
 */
async function readApp(dir: string): Promise<ActorSource> {
  const { entry, files } = await readActorSource(dir, ENTRY);
  for (const file of files) {
    if (!/\.[jt]sx$/.test(file.path)) continue;
    const text = new TextDecoder().decode(file.data);
    if (/@jsx/.test(text)) continue;
    file.data = new TextEncoder().encode(`/** @jsxImportSource react */ ${text}`);
  }
  return { entry, files, hash: await hashActorSource(entry, files) };
}

/** What an actor is called: its folder's name. */
const idOf = (path: string) => path.split(/[\\/]/).pop()!.replace(/[^\w.-]/g, "-");

/** Starts and shares it, or takes it away. */
async function toggle(dir: string): Promise<void> {
  const path = await Deno.realPath(dir);
  const id = idOf(path);
  const entry = local.get(id);
  if (entry) return await stop(entry);
  try {
    await run(path, true);
  } catch (error) {
    log.error("{id} did not start: {error}", { id, error: messageOf(error) });
    notice(false, `${id}: ${messageOf(error).split("\n")[0]}`);
  }
}

/** One at a time: a second press takes away what the first one starts. */
function inTurn(step: () => Promise<void>): Promise<void> {
  const turn = toggling.then(step);
  toggling = turn.catch(() => {});
  return turn;
}

/** Lights an app's wrist button while it runs. */
function showRunning(id: string): void {
  const button = offered.get(id)?.button;
  if (!button || !webxr) return;
  PostMan.PostMessage({
    target: webxr,
    type: "MODSETWRISTBUTTONACTIVE",
    payload: { id: button, active: local.has(id) },
  });
}

async function run(dir: string, shared: boolean): Promise<LocalActor> {
  if (!webxr) throw new Error("PetPlay's scene is not up yet");
  const path = await Deno.realPath(dir);
  const id = idOf(path);
  if (local.has(id)) throw new Error(`${id} is already running`);
  const source = await readApp(path);
  const actor = resolveActorId(await PostMan.create(source));
  try {
    const started = await ask<StartedObject>(
      actor,
      "START",
      { webxr, sourceId: `actor-${id}`, owner: null } satisfies StartObject,
    );
    const entry: LocalActor = {
      id,
      dir: path,
      source,
      actor,
      delegate: started?.delegate ?? actor,
      shared,
      error: null,
      watcher: null,
      timer: null,
      work: Promise.resolve(),
    };
    local.set(id, entry);
    watch(entry);
    publish(entry);
    showRunning(id);
    log.info("running {id} from {dir}", { id, dir: path });
    return entry;
  } catch (error) {
    await PostMan.shutdown(actor, { bestEffort: true }).catch(() => {});
    throw error;
  }
}

async function stop(entry: LocalActor): Promise<void> {
  if (!local.delete(entry.id)) return;
  entry.watcher?.close();
  if (entry.timer !== null) clearTimeout(entry.timer);
  unpublish(entry);
  showRunning(entry.id);
  await entry.work;
  await PostMan.shutdown(entry.actor, { bestEffort: true });
}

function watch(entry: LocalActor): void {
  const watcher = entry.watcher = Deno.watchFs(entry.dir, { recursive: true });
  void (async () => {
    try {
      for await (const event of watcher) {
        if (event.kind === "access") continue;
        if (entry.timer !== null) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          entry.timer = null;
          entry.work = entry.work.then(() => reload(entry));
        }, SAVE_SETTLE_MS);
      }
    } catch (error) {
      if (local.get(entry.id) === entry) {
        log.error("watching {id}: {error}", { id: entry.id, error });
      }
    }
  })();
}

/** Runs what is in the folder now, unless it is what already runs. */
async function reload(entry: LocalActor): Promise<void> {
  if (local.get(entry.id) !== entry) return;
  try {
    const source = await readApp(entry.dir);
    if (source.hash === entry.source.hash) {
      entry.error = null;
      return;
    }
    const problem = await typeCheck(entry.dir);
    if (problem) throw new Error(problem);
    try {
      await PostMan.replace(entry.actor, source);
      entry.source = source;
    } finally {
      // Also after a rollback: either way it restarted, and a delegate of its own is a new one.
      const status = await ask<StartedObject>(entry.actor, "STATUS");
      entry.delegate = status?.delegate ?? entry.actor;
      publish(entry);
    }
    entry.error = null;
    log.info("{id} reloaded", { id: entry.id });
    notice(true, `${entry.id}: reloaded`);
  } catch (error) {
    entry.error = messageOf(error);
    log.error("{id} not reloaded: {error}", { id: entry.id, error: messageOf(error) });
    notice(false, `${entry.id}: ${messageOf(error).split("\n")[0]}`);
  }
}

/** `deno task check` for folders in this checkout; other folders run as they are. */
async function typeCheck(dir: string): Promise<string | null> {
  const root = checkoutRoot();
  if (!root || !`${dir}/`.startsWith(await Deno.realPath(root))) return null;
  const { success, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["task", "check"],
    cwd: root,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (success) return null;
  const text = new TextDecoder();
  const output = `${text.decode(stdout)}\n${text.decode(stderr)}`;
  return output.split("\n").find((line) => /error/i.test(line))?.trim() ?? "type check failed";
}

function publish(entry: LocalActor): void {
  if (!entry.shared || !manager || !instanceId) return;
  void ask<boolean>(manager, "PUBLISH", {
    instanceId,
    object: { id: `${KIND}:${entry.id}`, kind: KIND, delegate: state.id },
  }).catch((error) => log.error("sharing {id}: {error}", { id: entry.id, error }));
}

function unpublish(entry: LocalActor): void {
  if (!entry.shared || !manager || !instanceId) return;
  PostMan.PostMessage({
    target: manager,
    type: "UNPUBLISH",
    payload: { instanceId, id: `${KIND}:${entry.id}` },
  });
}

/** One that is shared, for a peer's request. */
function sharedActor(id: unknown): LocalActor {
  const entry = typeof id === "string" ? local.get(id.replace(`${KIND}:`, "")) : undefined;
  if (!entry?.shared) throw new Error("no such shared actor");
  return entry;
}

// Copies of other people's.

function reconcile(objects: RemoteInstanceObject[]): void {
  const wanted = new Map(
    objects.filter((object) => object.kind === KIND).map((object) => [
      `${object.manager} ${object.id}`,
      object,
    ]),
  );
  for (const [key, copy] of remote) {
    if (wanted.has(key)) continue;
    remote.delete(key);
    copy.gone = true;
    void settle(copy);
  }
  for (const [key, object] of wanted) {
    let copy = remote.get(key);
    if (!copy) {
      copy = {
        object,
        sourceId: `peer-${crypto.randomUUID().slice(0, 8)}`,
        actor: null,
        hash: null,
        owner: null,
        failed: null,
        asked: false,
        dismissed: false,
        error: null,
        gone: false,
        dirty: false,
        running: false,
      };
      remote.set(key, copy);
    }
    copy.object = object;
    void settle(copy);
  }
}

/** Brings one copy in line with its owner, one step at a time however often it is asked. */
async function settle(copy: RemoteCopy): Promise<void> {
  copy.dirty = true;
  if (copy.running) return;
  copy.running = true;
  try {
    while (copy.dirty) {
      copy.dirty = false;
      try {
        await follow(copy);
        copy.error = null;
      } catch (error) {
        const text = messageOf(error);
        if (text !== copy.error) log.warn("{id}: {error}", { id: copy.object.id, error: text });
        copy.error = text;
        // The route to its owner may still be coming up.
        if (!copy.gone) setTimeout(() => void settle(copy), RETRY_MS);
      }
    }
  } finally {
    copy.running = false;
  }
}

async function stopCopy(copy: RemoteCopy): Promise<void> {
  const actor = copy.actor;
  copy.actor = copy.hash = copy.owner = null;
  if (actor) await PostMan.shutdown(actor, { bestEffort: true });
}

async function follow(copy: RemoteCopy): Promise<void> {
  if (copy.gone || copy.dismissed || !webxr) {
    await stopCopy(copy);
    return;
  }
  const { delegate: owner, id } = copy.object;
  if (!peerPatchesAccepted()) {
    if (copy.actor) {
      // Turned off just now, which needs no explaining.
      copy.asked = true;
      await stopCopy(copy);
    }
    if (!copy.asked) {
      copy.asked = true;
      const app = id.replace(`${KIND}:`, "").slice(0, 40);
      void showHudMessage({
        kind: "hint",
        text: `Someone here shares the app "${app}". To run it, turn on ` +
          "Settings → Install → Peer Code Patches",
        seconds: 12,
      });
    }
    throw new Error("someone shares an actor; Settings → Install → Peer Code Patches is off");
  }
  const description = await ask<Description>(owner, "DESCRIBEACTOR", { id });
  const { hash } = description;
  if (hash !== copy.hash && hash !== copy.failed) {
    const source = await fetchSource(owner, id, description);
    if (copy.gone) return void (copy.dirty = true);
    try {
      if (copy.actor) {
        await ask(copy.actor, "SETOWNER", { owner: description.owner, reconnect: false });
        copy.owner = description.owner;
        await PostMan.replace(copy.actor, source);
      } else {
        const actor = resolveActorId(await PostMan.create(source));
        try {
          await ask(
            actor,
            "START",
            { webxr, sourceId: copy.sourceId, owner: description.owner } satisfies StartObject,
          );
        } catch (error) {
          await PostMan.shutdown(actor, { bestEffort: true }).catch(() => {});
          throw error;
        }
        copy.actor = actor;
        copy.owner = description.owner;
      }
      copy.hash = hash;
      copy.failed = null;
      log.info("{id} runs here, version {hash}", { id, hash: hash.slice(0, 8) });
    } catch (error) {
      copy.failed = hash;
      PostMan.PostMessage({
        target: owner,
        type: "ACTORFAILED",
        payload: { id, hash, error: messageOf(error).slice(0, 2000) },
      });
      throw error;
    }
  } else if (copy.actor && description.owner !== copy.owner) {
    await ask(copy.actor, "SETOWNER", { owner: description.owner, reconnect: true });
    copy.owner = description.owner;
  }
}

/** The files' contents, checked against the hash when they are written (`writeActorSource`). */
async function fetchSource(
  owner: string,
  id: string,
  { hash, entry, files }: Description,
): Promise<ActorSource> {
  const total = files.reduce((sum, file) => sum + file.bytes, 0);
  if (files.length > 256 || !(total <= 64 * 1024 * 1024)) {
    throw new Error("shared actor is too large");
  }
  const fetched: ActorSource["files"] = [];
  for (const { path, bytes } of files) {
    const data = new Uint8Array(bytes);
    for (let offset = 0; offset < bytes;) {
      const piece = Buffer.from(
        await ask<string>(owner, "FETCHACTOR", { id, hash, path, offset }),
        "base64",
      );
      if (piece.length === 0 || offset + piece.length > bytes) {
        throw new Error(`${path} is not the size it was said to be`);
      }
      data.set(piece, offset);
      offset += piece.length;
    }
    fetched.push({ path, data });
  }
  return { entry, hash, files: fetched };
}

const status = () => ({
  instanceId,
  manager,
  local: [...local.values()].map(({ id, dir, actor, delegate, shared, source, error }) => ({
    id,
    dir,
    actor,
    delegate,
    shared,
    hash: source.hash,
    error,
  })),
  remote: [...remote.values()].map(({ object, actor, hash, dismissed, error }) => ({
    id: object.id,
    manager: object.manager,
    actor,
    hash,
    dismissed,
    error,
  })),
});

function localActor(id: string): LocalActor {
  const entry = local.get(id);
  if (!entry) throw new Error(`${id} is not running`);
  return entry;
}

const postman = new PostMan(state, {
  __INIT__: () => {},
  SETUP: async (payload: { webxr: ActorId; manager: ActorId | null }, message: Message) => {
    await requireLocalActor(message);
    webxr = payload.webxr;
    if (payload.manager !== manager) {
      if (manager) {
        PostMan.PostMessage({
          target: manager,
          type: "DETACH_CLIENT",
          payload: { actorId: state.id },
        });
      }
      manager = payload.manager;
      instanceId = null;
      reconcile([]);
      if (manager) await ask(manager, "ATTACH_CLIENT", { actorId: state.id });
    }
    return status();
  },
  RUN: async (payload: { dir: string; share?: boolean }, message: Message) => {
    await requireLocalActor(message);
    const { id, actor } = await run(payload.dir, payload.share === true);
    return { id, actor };
  },
  STOP: async (payload: { id: string }, message: Message) => {
    await requireLocalActor(message);
    await stop(localActor(payload.id));
    return true;
  },
  /** Answers whether it already runs. */
  OFFERAPP: async (payload: OfferedApp, message: Message) => {
    await requireLocalActor(message);
    const id = idOf(await Deno.realPath(payload.dir));
    offered.set(id, payload);
    state.addressBook.add(payload.host as ActorId);
    return local.has(id);
  },
  TOGGLE: async (payload: { dir: string }, message: Message) => {
    await requireLocalActor(message);
    await inTurn(() => toggle(payload.dir));
    return true;
  },
  SHARE: async (payload: { id: string; share: boolean }, message: Message) => {
    await requireLocalActor(message);
    const entry = localActor(payload.id);
    if (!payload.share) unpublish(entry);
    entry.shared = payload.share;
    publish(entry);
    return true;
  },
  BRING: async (payload: { id: string }, message: Message) => {
    await requireLocalActor(message);
    return await ask<boolean>(localActor(payload.id).actor, "BRING");
  },
  /** From an app itself (`classes/sceneActors/dismiss.ts`): the user shrank it away. */
  DISMISS: (_: null, message: Message) => {
    const from = message.address.fm;
    const entry = [...local.values()].find(({ actor }) => actor === from);
    if (entry) {
      // Not awaited: it ends the actor that waits for this answer.
      void inTurn(() => stop(entry)).catch((error) =>
        log.error("stopping {id}: {error}", { id: entry.id, error: messageOf(error) })
      );
      return true;
    }
    const copy = [...remote.values()].find(({ actor }) => actor === from);
    if (!copy) return false;
    copy.dismissed = true;
    void settle(copy);
    const app = copy.object.id.replace(`${KIND}:`, "").slice(0, 40);
    void showHudMessage({
      kind: "hint",
      text: `"${app}" is hidden for you. It comes back when its owner shares it again`,
      seconds: 6,
    });
    return true;
  },
  STATUS: async (_: null, message: Message) => {
    await requireLocalActor(message);
    return status();
  },
  INSTANCE_OBJECTS: (update: InstanceObjectsUpdate, message: Message) => {
    if (!manager || message.address.fm !== manager) return;
    if (update.instanceId !== instanceId) {
      instanceId = update.instanceId;
      for (const entry of local.values()) publish(entry);
    }
    reconcile(update.objects);
  },

  // Asked by a peer's sceneActors, for what is shared.
  DESCRIBEACTOR: async (payload: { id: string }, message: Message): Promise<Description> => {
    const { source, delegate } = sharedActor(payload?.id);
    // Its copy talks to our app, or its delegate, directly.
    await ask(message.address.fm, "ADDCONTACT", [delegate]);
    return {
      hash: source.hash,
      entry: source.entry,
      files: source.files.map(({ path, data }) => ({ path, bytes: data.byteLength })),
      owner: delegate,
    };
  },
  FETCHACTOR: (payload: { id: string; hash: string; path: string; offset: number }): string => {
    const { source } = sharedActor(payload?.id);
    const file = source.files.find((file) => file.path === payload.path);
    if (source.hash !== payload.hash || !file) throw new Error("that version is gone");
    return Buffer.from(file.data.subarray(payload.offset, payload.offset + PIECE_BYTES))
      .toString("base64");
  },
  ACTORFAILED: (payload: { id: string; hash: string; error: string }) => {
    const { id } = sharedActor(payload?.id);
    log.error("{id} does not run for someone it is shared with: {error}", {
      id,
      error: String(payload.error).slice(0, 2000),
    });
    notice(
      false,
      `${id} failed for a peer: ${String(payload.error).split("\n")[0]!.slice(0, 120)}`,
    );
  },
  __SHUTDOWN__: () => {
    for (const entry of local.values()) entry.watcher?.close();
  },
});

setInterval(() => {
  const running = [...remote.values()].filter((copy) => copy.actor);
  if (running.length === 0 || peerPatchesAccepted()) return;
  for (const copy of running) void settle(copy);
}, PERMISSION_CHECK_MS);

// The mod stopped, its worker died, or it is being restarted.
postman.onContactRemoved((contact) => {
  for (const [id, app] of offered) {
    if (app.host === contact) stopWithoutMod(id, app);
  }
});

/** Stops an app whose mod left, unless the mod comes back and offers it again. */
function stopWithoutMod(id: string, app: OfferedApp): void {
  setTimeout(async () => {
    if (offered.get(id) !== app) return;
    const restarting = await isRestarting(app.button);
    if (offered.get(id) !== app) return;
    if (restarting) return stopWithoutMod(id, app);
    offered.delete(id);
    void inTurn(async () => {
      const entry = local.get(id);
      if (entry) await stop(entry);
    });
  }, MOD_RESTART_MS);
}

/** A mod manager that does not answer is itself being reloaded, and starts its mods again. */
async function isRestarting(mod: string): Promise<boolean> {
  const manager = await PostMan.find("mod_manager");
  if (!manager) return false;
  return await Promise.race([
    ask<boolean>(manager, "ISRESTARTING", mod).catch(() => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(true), RETRY_MS)),
  ]);
}
