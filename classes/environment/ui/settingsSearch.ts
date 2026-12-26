/**
 * Search over the settings. Every `SettingCell` reports its title and hint here while it is
 * mounted (`settingsControls.tsx`), so a page, a mod's too, is searchable without doing anything.
 * One Settings window per worker, so one index.
 */
import { createContext } from "react";

export type SettingEntry = { page: string; title: string; hint: string };

/** `path` is where the page is, like "HUD Messages / Position". */
export type SearchablePage = { id: string; path: string };

export type SettingHit = {
  page: string;
  path: string;
  /** The setting's title, or null for the page itself. */
  title: string | null;
  hint: string;
};

/** How long a found setting stays outlined. */
const POINT_OUT_MS = 2500;

class SettingsIndex {
  private readonly cells = new Set<SettingEntry>();
  private readonly listeners = new Set<() => void>();
  private snapshot: readonly SettingEntry[] = [];
  private pointed: { page: string; title: string } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  readonly subscribe = (listener: () => void): () => void => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly entries = (): readonly SettingEntry[] => this.snapshot;

  add(entry: SettingEntry): () => void {
    this.cells.add(entry);
    this.changed();
    return () => {
      this.cells.delete(entry);
      this.changed();
    };
  }

  isPointedOut(page: string, title: string): boolean {
    return this.pointed?.page === page && this.pointed.title === title;
  }

  /** Outlines a setting for a moment. */
  pointOut(page: string, title: string): void {
    if (this.timer != null) clearTimeout(this.timer);
    this.pointed = { page, title };
    this.timer = setTimeout(() => {
      this.pointed = null;
      this.emit();
    }, POINT_OUT_MS);
    this.emit();
  }

  private changed(): void {
    this.snapshot = [...this.cells];
    this.emit();
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

export const settingsIndex = new SettingsIndex();

/** The id of the page a `SettingCell` is on; null outside the Settings window. */
export const SettingsPageContext = createContext<string | null>(null);

/** The settings and pages that have every word of `query`, those named like it first. */
export function searchSettings(
  query: string,
  pages: readonly SearchablePage[],
  entries: readonly SettingEntry[],
): SettingHit[] {
  const wanted = query.trim().toLowerCase();
  if (wanted === "") return [];
  const words = wanted.split(/\s+/);
  const ranked: { rank: number; hit: SettingHit }[] = [];
  const consider = (hit: SettingHit, name: string) => {
    const title = name.toLowerCase();
    const all = `${title} ${hit.hint} ${hit.path}`.toLowerCase();
    if (!words.every((word) => all.includes(word))) return;
    const rank = title.startsWith(wanted)
      ? 0
      : title.includes(wanted)
      ? 1
      : words.some((word) => title.includes(word))
      ? 2
      : 3;
    ranked.push({ rank, hit });
  };
  for (const { id, path } of pages) {
    consider({ page: id, path, title: null, hint: "" }, path.split(" / ").at(-1)!);
    for (const { page, title, hint } of entries) {
      if (page === id) consider({ page, path, title, hint }, title);
    }
  }
  return ranked.sort((a, b) => a.rank - b.rank).map(({ hit }) => hit);
}
