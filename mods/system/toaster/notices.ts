/** The messages on the HUD: what is up, for how long, and what a new one does to the others. */
import type { HudMessage, MessageKind } from "@petplay/classes/toasterTypes.ts";

export type Notice = {
  /** Stays the same when the message is updated (see `show`). */
  key: number;
  id: string | null;
  text: string;
  kind: MessageKind;
  icon: string | undefined;
  /** How many times in a row this message came. */
  count: number;
  progress: number | null | undefined;
  /** When it is gone, in the clock `show` was given. */
  expiresAt: number;
};

export const MAX_NOTICES = 8;
/** The last part of a notice's time, in which it leaves (`motion.ts`). */
export const LEAVE_MS = 700;
/** How long a finished progress notice stays. */
const FINISHED_MS = 2_000;
/** A progress notice nobody updates or finishes goes away after this long. */
const STALE_PROGRESS_MS = 120_000;

function inProgress(progress: number | null | undefined): boolean {
  return progress === null || (progress !== undefined && progress < 1);
}

export class Notices {
  private list: readonly Notice[] = [];
  private nextKey = 1;
  private readonly listeners = new Set<() => void>();

  readonly get = (): readonly Notice[] => this.list;

  readonly subscribe = (listener: () => void): () => void => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * Whether it is new, rather than a repeat or an update of one that is up. A notice never turns
   * into another before one's eyes: with the same id but another look, the old one leaves and a
   * new one comes in. Only its bar and its time change in place.
   */
  show(message: HudMessage, defaultSeconds: number, now: number): boolean {
    const text = String(message.text ?? "").trim();
    if (text === "") return false;
    const kind = message.kind ?? "generic";
    const id = message.id ?? null;
    const ms = message.stays
      ? Infinity
      : inProgress(message.progress)
      ? STALE_PROGRESS_MS
      : message.progress !== undefined
      ? FINISHED_MS
      : Math.max(1, message.seconds ?? defaultSeconds) * 1000;
    const fields = {
      id,
      text,
      kind,
      icon: message.icon,
      progress: message.progress,
      expiresAt: now + ms,
    };
    const staying = (notice: Notice) => notice.expiresAt - now > LEAVE_MS;
    const same = this.list.find((notice) =>
      staying(notice) && notice.id === id && notice.text === text && notice.kind === kind &&
      notice.icon === message.icon
    );
    if (same) {
      const count = id == null ? same.count + 1 : 1;
      this.set(this.list.map((n) => n === same ? { ...fields, key: same.key, count } : n));
      return false;
    }
    if (id != null) this.hide(id, now);
    let list = [...this.list, { ...fields, key: this.nextKey++, count: 1 }];
    // Too many: the oldest leave, and go before their time is up if even those are too many.
    const surplus = list.filter((n) => staying(n) && n.expiresAt !== Infinity)
      .slice(0, -MAX_NOTICES);
    if (surplus.length > 0) {
      list = list.map((n) => surplus.includes(n) ? { ...n, expiresAt: now + LEAVE_MS } : n)
        .filter((n, i, all) => n.expiresAt === Infinity || i >= all.length - 2 * MAX_NOTICES);
    }
    this.set(list);
    return true;
  }

  hide(id: string, now: number): void {
    if (!this.list.some((notice) => notice.id === id)) return;
    this.set(
      this.list.map((notice) =>
        notice.id === id
          ? { ...notice, expiresAt: Math.min(notice.expiresAt, now + LEAVE_MS) }
          : notice
      ),
    );
  }

  /** Drops the ones whose time is up. */
  tick(now: number): void {
    if (this.list.some((notice) => notice.expiresAt <= now)) {
      this.set(this.list.filter((notice) => notice.expiresAt > now));
    }
  }

  clear(): void {
    if (this.list.length > 0) this.set([]);
  }

  private set(list: readonly Notice[]): void {
    this.list = list;
    for (const listener of [...this.listeners]) listener();
  }
}
