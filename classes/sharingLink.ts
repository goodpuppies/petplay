/**
 * Watches the scene's link to the instance manager and the desktop source. Both are handed to
 * `webxr` once, at launch; a scene that loses them shares nothing and shows nobody's screens, and
 * looks fine otherwise. `main` checks regularly: a lost link is handed over again, and if that
 * does not hold PetPlay restarts, once. The user is told each time.
 */
import { join } from "@std/path";
import { stateDir } from "./appPaths.ts";

export type SharingLink = { manager: string | null; source: string | null };
export type SharingLinkEvent = "reconnected" | "restarting" | "broken";

export const SHARING_LINK_CHECK_MS = 15_000;
/** A restart for this in the last half day did not help: another would not either. */
const RESTART_AGAIN_MS = 12 * 60 * 60_000;
const RESTART_MARK = "sharing-link-restart.json";

/** What the scene lacks that it should have. Another manager than ours is a test's, and fine. */
export function missingLinks(actual: SharingLink, expected: SharingLink): (keyof SharingLink)[] {
  return (["manager", "source"] as const).filter((key) => expected[key] && !actual[key]);
}

export class SharingLinkWatch {
  private repaired = false;
  private gaveUp = false;

  constructor(
    private readonly deps: {
      actual: () => Promise<SharingLink>;
      expected: () => Promise<SharingLink>;
      repair: (missing: (keyof SharingLink)[], expected: SharingLink) => Promise<void>;
      /** Starts a restart; false when this run cannot, or already did for this. */
      restart: () => boolean;
      report: (event: SharingLinkEvent, missing: (keyof SharingLink)[]) => void;
    },
  ) {}

  /** One check. Throws when an actor does not answer (busy, reloading): that says nothing. */
  async check(): Promise<void> {
    const { deps } = this;
    const expected = await deps.expected();
    const missing = missingLinks(await deps.actual(), expected);
    if (missing.length === 0) {
      this.repaired = this.gaveUp = false;
      return;
    }
    if (this.gaveUp) return;
    if (!this.repaired) {
      this.repaired = true;
      await deps.repair(missing, expected).catch(() => {});
      if (missingLinks(await deps.actual(), expected).length === 0) {
        // `repaired` stays until the next check finds it intact.
        deps.report("reconnected", missing);
        return;
      }
    }
    this.gaveUp = true;
    deps.report(deps.restart() ? "restarting" : "broken", missing);
  }
}

/** Whether to restart for this now; remembers it, so that the next run does not again. */
export function claimSharingRestart(dir: string = stateDir(), now: number = Date.now()): boolean {
  const path = join(dir, RESTART_MARK);
  try {
    const { at } = JSON.parse(Deno.readTextFileSync(path)) as { at: number };
    if (now - at < RESTART_AGAIN_MS) return false;
  } catch {
    // Never restarted for this.
  }
  try {
    Deno.mkdirSync(dir, { recursive: true });
    Deno.writeTextFileSync(path, JSON.stringify({ at: now }));
    return true;
  } catch {
    // Without the mark it could restart forever.
    return false;
  }
}
