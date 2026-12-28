/**
 * What hot reload (`--watch-webxr`) could not bring up to date, for one notice that stays up until
 * PetPlay is restarted: which actors, or the server itself, still run code from before a save.
 */
import type { HudMessage } from "./toasterTypes.ts";

export const RESTART_NOTICE_ID = "restart-needed";
const MAX_NAMES = 3;
/** stageforge's `HotReload`: "<files>: <actor id | main process> [has no ...; ]restart to apply: ..." */
const LINE = /: (main process|[\w-]+@[0-9a-f-]{36}) (?:has no __SNAPSHOT__; )?restart to apply: /;

export class RestartNeeded {
  private readonly stale = new Set<string>();

  /** Takes a line of hot reload's log. Whether it says that something needs a restart. */
  add(line: string): boolean {
    const who = LINE.exec(line)?.[1];
    if (who == null) return false;
    this.stale.add(who);
    return true;
  }

  /** The notice, or null once every actor in it is gone: its replacement runs the new code. */
  notice(isRunning: (actorId: string) => boolean): HudMessage | null {
    for (const who of this.stale) {
      if (who.includes("@") && !isRunning(who)) this.stale.delete(who);
    }
    if (this.stale.size === 0) return null;
    const names = [...new Set([...this.stale].map((who) => who.split("@")[0]!))];
    const more = names.length - MAX_NAMES;
    const list = names.slice(0, MAX_NAMES).join(", ") + (more > 0 ? ` and ${more} more` : "");
    return {
      id: RESTART_NOTICE_ID,
      kind: "warning",
      text: `Restart needed, old code in: ${list}`,
      stays: true,
    };
  }
}
