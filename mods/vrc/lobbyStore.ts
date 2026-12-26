/** Whether the lobby panel is open, and its data while it is. Runs in `webxr`. */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { type ActorId, PostMan } from "@petplay/submodules/stageforge/mod.ts";
import type { PeerLink } from "@petplay/classes/peerLinks.ts";
import type { WorkspaceOutput } from "@petplay/classes/environment/workspaceDisplays.ts";
import { getSpatialGraph } from "@petplay/classes/environment/workspaceLayoutStore.ts";
import { getSetting } from "@petplay/classes/settings.ts";
import { buildLobby, type Lobby, type PeersStatus } from "./lobbyModel.ts";

/** `MODMESSAGE` channel of the wrist button. */
export const LOBBY_CHANNEL = "vrc-lobby";
export const LOBBY_BUTTON = "vrc-lobby";
const REFRESH_MS = 1_000;
const ANSWER_MS = 4_000;

let open = false;
const listeners = new Set<() => void>();

export function setLobbyOpen(next: boolean): void {
  if (open === next) return;
  open = next;
  for (const listener of listeners) listener();
  // The button is drawn by another actor; the shell's side of it is a message to this one.
  PostMan.PostMessage({
    target: PostMan.state.id as ActorId,
    type: "MODSETWRISTBUTTONACTIVE",
    payload: { id: LOBBY_BUTTON, active: next },
  });
}

export const toggleLobby = () => setLobbyOpen(!open);

export function useLobbyOpen(): boolean {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, () => open);
}

const actors = new Map<string, ActorId>();

/** Asks an actor by name; throws if it is not there or does not answer. */
async function ask<T>(actor: string, type: string, payload: unknown = null): Promise<T> {
  const target = actors.get(actor) ?? await PostMan.find(actor);
  if (!target) throw new Error(`no ${actor}`);
  actors.set(actor, target);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      PostMan.PostMessage({ target, type, payload }, true) as Promise<T>,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${type}: no answer`)), ANSWER_MS);
      }),
    ]);
  } catch (error) {
    // It may have been replaced by a new one: look it up again next time.
    actors.delete(actor);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export const askPeers = <T>(type: string, payload: unknown) => ask<T>("peers", type, payload);

async function load(): Promise<Lobby> {
  const [status, links, outputs] = await Promise.all([
    ask<PeersStatus>("peers", "STATUS").catch(() => null),
    ask<PeerLink[]>("peers", "PEERLINKS").catch(() => []),
    // Not there without SteamVR or the desktop view.
    ask<WorkspaceOutput[]>("householdDesktops", "LIST").catch(() => []),
  ]);
  return buildLobby({
    status,
    links,
    outputs,
    graph: getSpatialGraph(),
    multiplayer: getSetting("stageforgeNetworking"),
  });
}

const EMPTY = buildLobby({ status: null, links: [], outputs: [], graph: null, multiplayer: true });

/** The lobby, read again every second while `active`; `refresh` reads it now. */
export function useLobby(active: boolean): { lobby: Lobby; refresh: () => Promise<void> } {
  const [lobby, setLobby] = useState(EMPTY);
  const shown = useRef("");
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    const turn = ++latest.current;
    const next = await load();
    const key = JSON.stringify(next);
    // An answer from before the last action must not undo what it shows.
    if (turn !== latest.current || key === shown.current) return;
    shown.current = key;
    setLobby(next);
  }, []);
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const loop = async () => {
      await refresh();
      if (!stopped) timer = setTimeout(() => void loop(), REFRESH_MS);
    };
    void loop();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [active, refresh]);
  return { lobby, refresh };
}
