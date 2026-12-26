/**
 * Whether the avatar worn in VRChat tells where it is in the world: the PetPlay GPS on it (or
 * CustomObjectSync), whose parameters `origin/codec.ts` decodes. Content placed in the world needs
 * it. Says so once per connection, and again when a change of avatar changes the answer.
 */
import type { HudMessage } from "../../classes/hudMessageTypes.ts";

/** `silent`: the avatar has the parameters, but no position comes out of them. */
export type GpsAnswer = "works" | "silent" | "missing";

export const GPS_NOTICES: Record<GpsAnswer, Pick<HudMessage, "text" | "icon" | "kind">> = {
  works: { icon: "📍", text: "Avatar GPS works, following your place in the world" },
  silent: { icon: "📡", text: "Your avatar has a GPS, but it sends no position" },
  missing: { icon: "🧭", text: "This avatar has no PetPlay GPS, so your place in the world is unknown" },
};

/** What one look at the avatar found. */
export type GpsLook = {
  /** A position decodes from what the avatar sent. */
  position: boolean;
  /** Whether VRChat lists GPS parameters for the avatar; null while it lists none at all. */
  listed: boolean | null;
};

/** An avatar still loading can lack its parameters, and its GPS takes a moment to start. */
const MISSING_AFTER_MS = 5_000;
const SILENT_AFTER_MS = 12_000;

export class AvatarGps {
  private since: number | null = null;
  private told: GpsAnswer | null = null;
  /** When looks without GPS parameters began, in a row. */
  private missingSince: number | null = null;
  /** The answer for the avatar worn now; null while not known. */
  answer: GpsAnswer | null = null;

  /** VRChat was found. */
  connected(now: number): void {
    this.told = null;
    this.avatarChanged(now);
  }

  disconnected(): void {
    this.since = null;
    this.answer = null;
  }

  avatarChanged(now: number): void {
    this.since = now;
    this.missingSince = null;
    this.answer = null;
  }

  /** Whether another look can still change something. A GPS that works is left alone. */
  get looking(): boolean {
    return this.since != null && this.answer !== "works";
  }

  /** The answer if it is news. */
  look(now: number, { position, listed }: GpsLook): GpsAnswer | null {
    if (this.since == null) return null;
    if (listed === false) this.missingSince ??= now;
    else this.missingSince = null;
    if (position) this.answer = "works";
    else if (this.missingSince != null && now - this.missingSince >= MISSING_AFTER_MS) {
      this.answer = "missing";
    } else if (listed && now - this.since >= SILENT_AFTER_MS) this.answer = "silent";
    if (this.answer == null || this.answer === this.told) return null;
    return this.told = this.answer;
  }
}
