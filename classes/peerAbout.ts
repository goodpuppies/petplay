/**
 * What a linked PetPlay says about itself (`PEERABOUT` on `peers`), for the VRChat mod's instance menu: its
 * version, and whether the avatar its user wears has a working PetPlay GPS.
 */

/** As `mods/system/vrc/avatarGps.ts` answers; null while not known (VRChat not connected, say). */
export type PeerGps = "works" | "silent" | "missing" | null;

export type PeerAbout = {
  /** `git describe` (`classes/buildInfo.ts`); null for a PetPlay too old to say. */
  version: string | null;
  avatarGps: PeerGps;
};

const GPS: readonly unknown[] = ["works", "silent", "missing"];

/** Another PetPlay's answer, with only what is expected in it. */
export function readPeerAbout(answer: unknown): PeerAbout | null {
  if (answer == null || typeof answer !== "object") return null;
  const { version, avatarGps } = answer as Record<string, unknown>;
  if (typeof version !== "string" || !/^[\w.+-]{1,64}$/.test(version)) return null;
  return { version, avatarGps: GPS.includes(avatarGps) ? avatarGps as PeerGps : null };
}

/** `v0.0.88`, or `v0.0.88+3` for one 3 commits later. */
export function shortVersion(version: string): string {
  const [, tag, commits] = /^(v\d[\w.]*)(?:-(\d+)-g[0-9a-f]+)?(?:-dirty)?$/.exec(version) ?? [];
  if (!tag) return version.slice(0, 12);
  return commits ? `${tag}+${commits}` : tag;
}
