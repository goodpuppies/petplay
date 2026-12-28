/** Runs in `webxr`: the lobby panel, and the wrist button's message to open and close it. */
import { sceneOverlays } from "@petplay/classes/mods/contributions.ts";
import { onModMessage } from "@petplay/classes/mods/modMessages.ts";
import { LobbyOverlay } from "./lobbyPanel.tsx";
import { LOBBY_CHANNEL, setLobbyOpen, toggleLobby } from "./lobbyStore.ts";

export default function inWebxr() {
  const removals = [
    onModMessage(LOBBY_CHANNEL, () => toggleLobby()),
    sceneOverlays.set({ id: "vrc-lobby", Component: LobbyOverlay }),
  ];
  return () => {
    setLobbyOpen(false);
    for (const remove of removals) remove();
  };
}
