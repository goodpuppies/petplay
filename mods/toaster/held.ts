/** Messages that came before the headset showed anything, for when it does. */
import type { HudMessage } from "@petplay/classes/toasterTypes.ts";

export class Held {
  private list: HudMessage[] = [];

  constructor(private readonly max: number) {}

  get waiting(): boolean {
    return this.list.length > 0;
  }

  /** An update replaces the message with its id; a repeat adds nothing; too many drop the oldest. */
  add(message: HudMessage): void {
    this.list = this.list.filter((held) =>
      message.id != null
        ? held.id !== message.id
        : held.id != null || held.text !== message.text || held.kind !== message.kind
    );
    this.list.push(message);
    if (this.list.length > this.max) this.list.shift();
  }

  remove(id: string): void {
    this.list = this.list.filter((held) => held.id !== id);
  }

  take(): HudMessage[] {
    const list = this.list;
    this.list = [];
    return list;
  }
}
