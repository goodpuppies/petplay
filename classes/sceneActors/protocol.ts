/** Messages between `webxr` and actors that draw their own part of the scene (scene sources). */
import type { Settings } from "../settings.ts";

/** What a scene source needs from `webxr`; sent whole on every change (`SCENEHOST`). */
export type SceneHost = {
  /** The actor that merges and draws scenes, or null while there is none (SteamVR closed). */
  renderOwner: string | null;
  /** World → webxr's space (column-major 4×4), or null while no world position is known. */
  origin: number[] | null;
  headPose: { position: number[]; quaternion: number[] } | null;
  controllerModels: { left: string | null; right: string | null };
  settings: Partial<Settings>;
};

/** `ADDSCENESOURCE` on `webxr`; answered with a {@link SceneHost}. */
export type SceneSourceRequest = { sourceId: string; actor: string };

/** `START` on an object actor (`objectActor.tsx`), from `sceneActors`. */
export type StartObject = {
  webxr: string;
  sourceId: string;
  /** The owner's address, for a copy of someone else's; null when this actor owns the object. */
  owner: string | null;
};
/** What copies get as `owner`: another actor of the app than the app itself, which is the default. */
export type StartedObject = { delegate?: string | null } | null | undefined | void;
