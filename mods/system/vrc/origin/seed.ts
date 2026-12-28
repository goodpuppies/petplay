/**
 * VRChat sends an avatar parameter only when it changes, so a PetPlay started mid-session never
 * hears the origin rig's steady ones: the "sender inside" flags, and the height of a player who
 * walks on a flat floor. A pose decodes without that height, as 0, so a decode that succeeds does
 * not mean the values are complete. They are after one read of all of them from VRChat's own
 * OSCQuery server.
 */
import { decodeVrcOriginPose, isVrcOriginOscAddress } from "./codec.ts";

export class OriginSeed {
  private complete = false;

  /** VRChat was found, or another avatar put on: what is known has to be read again. */
  reset(): void {
    this.complete = false;
  }

  needed(values: Readonly<Record<string, number>>): boolean {
    return !this.complete || !decodeVrcOriginPose(values);
  }

  /** Adds what a read found to `values`, keeping those that came over OSC. Returns how many. */
  fill(
    values: Record<string, number>,
    parameters: readonly (readonly [path: string, value: number | null])[],
  ): number {
    let seeded = 0;
    for (const [path, value] of parameters) {
      if (value == null || !isVrcOriginOscAddress(path)) continue;
      this.complete = true;
      if (path in values) continue;
      values[path] = value;
      seeded++;
    }
    return seeded;
  }
}
