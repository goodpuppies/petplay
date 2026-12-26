/** How loud other people's shared sound plays (`petplay/householdDesktops.ts`). */
import { PostMan } from "../../submodules/stageforge/mod.ts";
import { getSetting, setSetting, useSetting } from "../settings.ts";

export function useSharedSoundVolume(machine: string | undefined): number {
  const volumes = useSetting("sharedSoundVolumes");
  return machine === undefined ? 1 : volumes[machine] ?? 1;
}

export function setSharedSoundVolume(provider: string, machine: string, volume: number): void {
  setSetting("sharedSoundVolumes", { ...getSetting("sharedSoundVolumes"), [machine]: volume });
  PostMan.PostMessage({ target: provider, type: "SETVOLUME", payload: { machine, volume } });
}
