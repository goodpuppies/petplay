/**
 * Starts the VRChat mod's presence actor (`mods/system/vrc/vrchatPresence.ts`) beside a `peers` actor
 * and points it at a test log folder: what the mod does in PetPlay, for tests and peer nodes.
 */
import type { PostalService } from "../../submodules/stageforge/mod.ts";
import type { ActorId } from "../../submodules/stageforge/src/lib/types.ts";

export type PeersTestConfig = {
  logDir: string;
  identityPath?: string;
  trustPath?: string;
  pollIntervalMs?: number;
};

export async function configureWithPresence(
  postal: PostalService,
  peers: ActorId | string,
  { logDir, pollIntervalMs, ...rest }: PeersTestConfig,
): Promise<ActorId> {
  const call = (target: string, type: string, payload: unknown) =>
    postal.PostMessage({ target, type, payload } as never, true);
  await call(String(peers), "CONFIGURE", rest);
  const presence = await postal.add(
    new URL("../../mods/system/vrc/vrchatPresence.ts", import.meta.url).href,
  );
  await call(presence, "CONFIGURE", { logDir, pollIntervalMs, peers: String(peers) });
  return presence;
}
